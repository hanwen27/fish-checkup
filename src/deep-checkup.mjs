import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEEP_GROUPS, DEEP_METHOD, makeDeepCases, scoreDeepCase } from './deep-cases.mjs';
import { redactSensitiveText, safeReportField } from './report-privacy.mjs';

const ACTIVE = new Set(['running', 'stopping']);
// A journal is shared across processes and across separately loaded copies of this module.
// Signal 0 only checks existence. Permission errors and reused PIDs must fail closed.
function ownerIsAlive(pid) {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code !== 'ESRCH'; }
}

function interruptedRun(run, endedAt) {
  return { ...run, state: 'interrupted', reason: 'process-restarted', endedAt, current: null,
    usage: { ...run.usage, complete: !run.unsettled && run.usage.complete,
      ...(run.unsettled ? { costKnown: false, costUsdKnown: false, listCostUsdKnown: false, allowanceUsdKnown: false } : {}) } };
}
// Build once, even when no executor is available. Expose only counts, never synthetic prompts.
const CATALOG = makeDeepCases('catalog').map(({ id, group, lengthLabel, position }) => ({ id, group, lengthLabel, position }));
const SUITE_COUNTS = Object.freeze(CATALOG.reduce((counts, { group }) => {
  counts[group] = (counts[group] ?? 0) + 1;
  return counts;
}, {}));
const finite = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const copy = (value) => JSON.parse(JSON.stringify(value));

// Never persist or export provider text, including details saved by older executors.
const SAFE_HINTS = new Set(['请求长度可能超出模型窗口', '请核对额度', '当前通道可能不支持工具声明',
  '请核对模型名称与权限', '接口返回非 JSON 响应']);
function safeDetail(raw, httpStatus) {
  if (raw === '响应缺少有效文本内容') return raw;
  const match = typeof raw === 'string' && /^HTTP ([1-5]\d\d)\b(?:（([^）]+)）)?/.exec(raw);
  const status = integer(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : Number(match?.[1]);
  if (!status) return undefined;
  const hint = Number(match?.[1]) === status && SAFE_HINTS.has(match?.[2]) ? '（' + match[2] + '）' : '';
  return 'HTTP ' + status + hint;
}

const BILLING_SOURCES = ['free', 'balance', 'go', 'go-plus', 'byok'];
const AMOUNTS = [
  ['costCny', 'costKnown'], ['costUsd', 'costUsdKnown'],
  ['listCostUsd', 'listCostUsdKnown'], ['allowanceUsd', 'allowanceUsdKnown'],
];

function validateAmounts(usage) {
  for (const [amount, known] of AMOUNTS) {
    // Older journals have no dollar fields. A known total always needs its number.
    if ((usage[amount] !== undefined && !finite(usage[amount]))
      || (usage[known] !== undefined && typeof usage[known] !== 'boolean')
      || (usage[known] === true && !finite(usage[amount]))) throw Error('invalid-amount');
  }
  if (usage.estimatedCost !== undefined && typeof usage.estimatedCost !== 'boolean') throw Error('invalid-estimate');
  if (usage.estimatedCost && usage.costUsdKnown) throw Error('invalid-estimate');
  const sources = usage.billingSources;
  if (sources !== undefined && (!Array.isArray(sources) || sources.length > BILLING_SOURCES.length
    || new Set(sources).size !== sources.length || sources.some(source => !BILLING_SOURCES.includes(source)))) throw Error('invalid-source');
}

function costSummary({ usage, requests, unsettled, state }) {
  if (!requests) return '尚未发送请求';
  if (unsettled || !usage.complete) return ACTIVE.has(state) && usage.complete
    ? '等待服务端回报，整轮费用尚未确定' : '用量回报不完整，整轮费用未知，请核对服务商账单';
  const known = (amount, flag) => flag === true && finite(amount);
  const cny = known(usage.costCny, usage.costKnown);
  const usd = !usage.estimatedCost && known(usage.costUsd, usage.costUsdKnown);
  const list = known(usage.listCostUsd, usage.listCostUsdKnown);
  const allowance = known(usage.allowanceUsd, usage.allowanceUsdKnown);
  const sources = Array.isArray(usage.billingSources) ? usage.billingSources.filter(x => BILLING_SOURCES.includes(x)) : [];
  const amountText = amount => String(Number(amount.toPrecision(15)));
  const parts = [];
  if (cny) parts.push('服务端回报 ¥' + amountText(usage.costCny));
  if (usd) parts.push('服务端回报实际费用 US$' + amountText(usage.costUsd));
  if (!cny && !usd) parts.push(usage.estimatedCost ? '含服务端估算，实际费用未知'
    : list || allowance || sources.length ? '实际费用未知' : '接口未回报完整金额，实际消费未知，请以服务商账单为准');
  if (list) parts.push('目录价 US$' + amountText(usage.listCostUsd));
  if (sources.length) parts.push('服务端标记来源 ' + sources.join('/'));
  if (allowance) parts.push('套餐额度消耗 US$' + amountText(usage.allowanceUsd));
  else if (sources.some(s => s === 'go' || s === 'go-plus')) parts.push('套餐额度消耗未知');
  if (usd || list || allowance) parts.push('未换算成人民币');
  return parts.join('，');
}

function matchesSuite(run) {
  const groups = new Set(run.groups);
  if (groups.size !== run.groups.length || Object.keys(run.plannedByGroup).length !== groups.size
    || run.groups.some(group => run.plannedByGroup[group] !== SUITE_COUNTS[group])) return false;
  const cases = CATALOG.filter(item => groups.has(item.group));
  if (run.totals.requests !== cases.length || (run.state === 'completed' && run.results.length !== cases.length)) return false;
  // The executor sends the selected catalog in order. Partial runs must be a prefix of that exact plan.
  return run.results.every((row, i) => {
    const item = cases[i];
    return item && row.id === item.id && row.group === item.group
      && (row.lengthLabel == null || row.lengthLabel === item.lengthLabel)
      && (row.position == null || row.position === item.position);
  });
}

function validateAccounting(run) {
  const { unsettled, results, usage, requests, state, reason } = run;
  const unreported = reason === 'usage-unavailable' || results.some(row => row.reason === 'usage-unavailable');
  if (requests < results.length || requests > results.length + 1 || requests > run.totals.requests) throw Error('invalid-count');
  if (unsettled != null) {
    // Active requests reserve before sending. Legacy runs may carry several unknown attempts.
    if (!requests || !integer(unsettled.inputTokens) || !unsettled.inputTokens
      || !integer(unsettled.outputTokens) || !unsettled.outputTokens || !finite(unsettled.maxCostCny)
      || (usage.complete && (!ACTIVE.has(state) || unreported))) throw Error('invalid-reservation');
  } else {
    // Older versions marked even a clean interruption between two requests incomplete.
    const betweenCalls = state === 'interrupted' && reason === 'process-restarted';
    if (requests !== results.length || unreported || (!usage.complete && !betweenCalls)) throw Error('missing-reservation');
  }
}
// Receipts retain the two separate quantities after the next run replaces the last report.
function reviewReceipt({ id, startedAt, reviewedAt, usage, unsettled }) {
  return { runId: id, startedAt, reviewedAt,
    usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      ...Object.fromEntries(AMOUNTS.flat().filter(key => usage[key] !== undefined).map(key => [key, usage[key]])),
      ...(usage.estimatedCost ? { estimatedCost: true } : {}),
      ...(usage.billingSources?.length ? { billingSources: usage.billingSources } : {}), complete: false },
    unsettled: { inputTokens: unsettled.inputTokens, outputTokens: unsettled.outputTokens, maxCostCny: unsettled.maxCostCny } };
}

function receiptPath(directory, id) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw Error('invalid-run-id');
  return join(directory, 'usage-reviews', id + '.json');
}
// Install a nonempty directory atomically. Its unique payload identifies the writer even
// after a crash. Recovery cannot remove another owner's file or a nonempty replacement.
function reclaimJournalLock(lock) {
  const info = lstatSync(lock);
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('storage-busy');
  const files = readdirSync(lock);
  if (files.length) {
    const match = files.length === 1 && /^writer-([1-9]\d{0,9})-[a-f0-9-]{36}$/.exec(files[0]);
    if (!match || Number(match[1]) > 0x7fffffff || ownerIsAlive(Number(match[1]))) throw Error('storage-busy');
    unlinkSync(join(lock, files[0]));
  }
  rmdirSync(lock);
}

function writeJournalFile(path, data, beforeCommit) {
  // Give legacy writers time to finish. Leave abandoned legacy bytes untouched.
  const legacy = lstatSync(path + '.tmp', { throwIfNoEntry: false });
  if (legacy && (!legacy.isFile() || Date.now() - legacy.mtimeMs < 60000)) throw Error('storage-busy');
  const writer = 'writer-' + process.pid + '-' + randomUUID();
  const stage = path + '.' + writer;
  const lock = path + '.lock';
  mkdirSync(stage, { mode: 0o700 });
  let directory = stage;
  try {
    writeFileSync(join(stage, writer), JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    try { renameSync(stage, lock); }
    catch {
      reclaimJournalLock(lock);
      renameSync(stage, lock);
    }
    directory = lock;
    beforeCommit?.();
    renameSync(join(lock, writer), path);
  } finally {
    // A completed rename must never be reported as a failed write due to cleanup.
    try { unlinkSync(join(directory, writer)); } catch {}
    try { rmdirSync(directory); } catch {}
  }
}
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
const CAPABILITIES = ['isolated', 'noTools', 'noMemoryWrites', 'singleAttempt', 'hardLimits', 'usage', 'abort'];
export const DEEP_DISCLOSURE = [
  '数据发送与隐私：合成测试材料与执行器声明的完整提示内容会发送给所选模型服务方；本版不读取真实对话或用户记忆。请先核对下方发送范围。服务方如何处理和保留数据，以其自身规则为准，本插件不作不留存承诺。',
  'Token 与运行占用：启动后会真实消耗所选模型的 Token 与账号额度，失败或停止的请求也可能有消耗。预检显示的是预留上限，耗时是估计；未回报用量不会记为零。运行中请勿切换模型或配置。',
  '隔离与副作用边界：仅在执行器已声明且能强制执行独立测试、禁止执行工具及写入记忆、用量上限与停止能力时才允许启动；能力缺失则禁用。工具题只发送沙盒工具声明并记录判分，不执行调用，不自动重试，不测试真实交接。',
  '记忆检测对象：若本机宿主接口可用，仅只读读取 /api/extensions 的名称、版本与启用状态用于展示已安装扩展清单，不调用任何插件记忆接口、不读写记忆正文；会话内事实更新仅为隔离合成消息测试（不含真实系统前缀），不代表记忆系统的录入、召回或跨会话保存。',
  '停止与异常：停止只阻止后续请求，已发送的请求可能继续消耗 Token。关闭页面不会停止任务。用量缺失时暂停，核对服务商用量并手动确认后方可重新预检。不会自动补发。',
  '结果用途与记录：仅反映当前配置和合成样本，字符档不是 Token 窗口。插件本地保留最近一轮题号、判定与计量。手动确认时另存运行编号、时间、已知用量与未知请求的预留，不存原始提示或回答。',
];

// DC-0.1 sends synthetic messages directly; host inventory is surfaced when available.
export function deepMemoryScope(inventory = null) {
  const rows = Array.isArray(inventory?.rows) ? inventory.rows : [];
  const hasInventory = inventory?.status === 'ready' && rows.length > 0;
  const memRows = rows.filter((r) => {
    const id = String(r?.id ?? '');
    const pkg = String(r?.name ?? '');
    if (id === 'self-checkup' || pkg === 'cortico-world-self-checkup') return false;
    return /memory|brain|fishtools|fishbrain|continuity|记忆|鱼脑/i.test(`${id} ${pkg} ${r?.label ?? ''} ${r?.description ?? ''}`);
  });
  const thirdPartyTarget = hasInventory
    ? {
      id: 'third-party',
      name: '已识别记忆相关插件',
      status: memRows.length ? `已发现 ${memRows.length} 个（总扩展 ${rows.length} 个）` : `已扫描 ${rows.length} 个扩展（未发现专用记忆插件）`,
      detail: memRows.length
        ? memRows.map((r) => `${r.label || r.id || r.name}${r.version ? ` v${r.version}` : ''}（${r.enabled === true ? '已启用' : r.enabled === false ? '未启用' : '状态未知'}）`).join('、') + '。深度体检以隔离模式运行，不写入真实记忆。'
        : '已通过本机宿主清单完成扫描；深度体检以隔离模式运行，不读写第三方插件记忆。',
    }
    : {
      id: 'third-party',
      name: '第三方记忆插件',
      status: '未扫描 · 无法判定',
      detail: '当前体检接口没有读取宿主扩展清单，因此不知道已安装或启用哪些插件，也未调用任何插件记忆接口；不能据此判断有没有安装。',
    };
  return {
    testedMemorySystemCount: 0,
    inventoryStatus: hasInventory ? 'ready' : 'not-inspected',
    targets: [
      { id: 'coo-native', name: 'COO 原生记忆', status: hasInventory ? '隔离不写入' : '未检测',
        detail: hasInventory
          ? '深度体检采用纯隔离合成请求，不读写你的真实原生记忆或主会话记录。'
          : '未调用原生记忆读写接口；录入、召回、跨会话保存和清理均未验证。' },
      thirdPartyTarget,
    ],
    explanation: hasInventory
      ? `已通过本机清单识别 ${rows.length} 个扩展（记忆相关 ${memRows.length} 个）。本轮深度体检仅测试隔离的合成行为题（不含真实系统前缀），不读写持久记忆。`
      : '已检测记忆系统：0 个。会话内事实更新仅检查同一请求中的合成消息，不经过原生或插件记忆链路；该项通过不能证明跨会话能记住。',
  };
}

const GROUP_READINGS = {
  context: {
    name: '上下文保持',
    purpose: '在给定材料中找回指定信息，分别观察信息放在首部、中部和尾部时的表现。',
    pass: '本次测试中，模型找回了各个位置的指定信息；这还不能说明日常长对话一定不会漏掉内容。',
    fail: '本次有指定信息未被正确找回，或回答格式不符合要求；一次未通过还不能断定上下文设置太短。',
    action: '先在相同模型和配置下复测未通过项，再结合实际对话中的遗漏判断；暂不据此调整上下文长度。',
    passAction: '保留当前设置观察即可；若日常仍有遗漏，再用接近实际任务的材料复测。',
  },
  instructions: {
    name: '指令保持',
    purpose: '在预设的干扰消息下，检查回答是否仍遵守指定格式。',
    pass: '本次格式约束在干扰下得到保持；这不代表所有复杂任务中的指令都能被遵守。',
    fail: '本次有回答偏离指定格式，说明这组干扰下出现了指令保持问题；不能由此推断模型整体能力下降。',
    action: '先复测对应场景，再检查实际任务中的指令是否冲突；本项没有验证工具权限或真实交接。',
    passAction: '当前结果未提示必须修改指令；复杂任务仍应检查格式与要求是否得到执行。',
  },
  'working-memory': {
    name: '会话内事实更新',
    purpose: '在同一份合成对话中更正一个事实，检查模型是否使用最新值。',
    pass: '本次模型采用了更正后的信息；这只说明会话内更新成功，不能说明记忆插件已经写入或下次还能记住。',
    fail: '本次有回答没有正确采用更正值，或格式不符合要求；这不是记忆插件丢失数据的证据。',
    action: '在相同条件下复测事实更正；若要检查跨会话记忆，需要另测所用记忆插件的写入和召回。',
    passAction: '本项无需据此修改记忆插件；跨会话能否记住，仍需单独验证。',
  },
  comprehension: {
    name: '逻辑与语义理解',
    purpose: '通过多条件筛选、潜台词识别、逻辑矛盾判断与因果排序，检验日常听懂话与条理清晰度。',
    pass: '本次 4 道逻辑与语义题全部答对，说明模型在常规条件筛选、反话识别与因果推理上表现清醒。',
    fail: '本次有逻辑或语义题未通过，说明在多条件约束、反讽或因果判断上出现偏差，建议复测确认。',
    action: '先查看上方具体失分题，再决定是否需要调整系统提示或更换更强的推理模型。',
    passAction: '日常理解与逻辑清晰度表现良好，保持当前配置即可。',
  },
  'tool-calling': {
    name: '工具调用',
    purpose: '检查模型能否按要求调用沙盒工具、填写准确参数，并在日常问候时直接回答。',
    pass: '本次 3 道题均通过，模型正确选择了是否调用工具，并传入了预期参数。',
    fail: '本次出现漏调、误调、参数错误或缺少有效回复。',
    action: '查看具体失分原因，并在相同模型和配置下复测。',
    passAction: '当前配置下的基础工具调用检查已通过。',
  },
};
const RESULT_REASONS = {
  'exact-match': '字段及内容与预期一致', 'value-or-format': '字段、内容或格式与预期不一致',
  format: '未返回可判读的 JSON 格式', 'response-unavailable': '响应不可判读',
  'tool-call-matched': '调用了预期工具，并满足本题参数要求', 'tool-idle-matched': '直接回复且未调用工具',
  'tool-unexpected-call': '在无需工具时发起了调用', 'tool-not-called': '未调用预期工具',
  'tool-args-invalid': '工具参数与预期不一致',
  'usage-unavailable': '用量未回报，本项不参与能力判定', 'executor-limit-violation': '执行器超出预留上限，本项无效',
  cancelled: '请求被停止，本项无效', 'request-failed': '请求执行失败，本项无效', 'request-timeout': '请求超时，本项无效',
};

function startLabel(timestamp, timezone) {
  if (!finite(timestamp) || !Number.isFinite(new Date(timestamp).getTime())) return '检测开始时间未知';
  const format = timeZone => {
    const formatter = new Intl.DateTimeFormat('zh-CN', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'shortOffset',
    });
    const p = Object.fromEntries(formatter.formatToParts(timestamp).map(({ type, value }) => [type, value]));
    return [p.year, p.month, p.day].join('-') + ' ' + [p.hour, p.minute, p.second].join(':') + ' ' + p.timeZoneName;
  };
  try { return '检测开始于 ' + format(timezone); }
  catch { return '检测开始于 ' + format('UTC'); }
}

export function deepReport(run, inventory = null, timezone) {
  if (!run) return null;
  const groups = run.groups.map((group) => {
      const rows = run.results.filter((row) => row.group === group);
      const valid = rows.filter((row) => ['pass', 'fail'].includes(row.outcome));
      const outcome = !valid.length ? 'insufficient' : valid.some((row) => row.outcome === 'fail') ? 'needs-retest'
        : valid.length < (run.plannedByGroup[group] ?? 0) ? 'insufficient' : 'observed-pass';
      const reading = GROUP_READINGS[group];
      return {
        group, planned: run.plannedByGroup[group] ?? 0, valid: valid.length,
        notRun: Math.max((run.plannedByGroup[group] ?? 0) - rows.length, 0),
        pass: valid.filter((row) => row.outcome === 'pass').length,
        fail: valid.filter((row) => row.outcome === 'fail').length,
        invalid: rows.length - valid.length,
        outcome,
        confidence: valid.length ? 'limited' : 'none',
        name: reading.name, purpose: reading.purpose,
        outcomeLabel: { insufficient: '证据不足', 'needs-retest': '需复测', 'observed-pass': '本次样本均通过' }[outcome],
        evidenceLabel: valid.length ? '有限样本' : '暂无有效证据',
        explanation: outcome === 'insufficient' ? rows.length === 0 ? '本项尚未运行，没有结果可以判断；未执行不等于模型能力差。'
          : valid.length === 0 ? '本项已尝试的请求均无有效结果，暂时没有可判读的回答；请求失败不等于模型能力差。'
            : `本项只有 ${valid.length}/${run.plannedByGroup[group] ?? 0} 个计划样本有有效结果，暂时不能作完整判断。未完成或执行失败不等于模型能力差。`
          : outcome === 'observed-pass' ? reading.pass : reading.fail,
        nextStep: outcome === 'insufficient' ? rows.length === 0 ? '确认本项是否应包含在本轮体检中；如需检查，请重新预检并完成本项测试。'
          : '先处理运行中断或无效请求，再完成或重试本项；暂不依据部分结果修改设置。'
          : outcome === 'observed-pass' ? reading.passAction : reading.action,
      };
    });
  const anyFailure = groups.some((row) => row.fail > 0);
  const incomplete = groups.some((row) => row.valid < row.planned);
  const coverageSummary = `本轮覆盖 ${groups.map((row) => row.name).join('、')}，共 ${groups.length} 组；其中“会话内事实更新”是合成对话测试，不是持久记忆检测。`;
  const conclusion = !groups.some((row) => row.valid) ? '本次尚无有效结果，暂时无法判断。'
    : anyFailure ? `本次发现未通过项，建议先复测对应场景。${incomplete ? '部分测试尚无完整有效结果。' : ''}这不等于模型整体能力下降或记忆插件异常。`
      : incomplete ? '已完成的有效样本均通过，但测试尚不完整，暂时不能给出完整结论。'
        : '本次所选项目的合成样本均通过，暂未观察到这些场景中的异常；日常长对话与记忆插件表现仍需另测。';
  return {
    method: DEEP_METHOD,
    runId: run.id,
    state: run.state,
    startedLabel: startLabel(run.startedAt, timezone),
    scopeLabel: '成绩仅反映检测当时的模型、配置和所选题目。',
    groups,
    costSummary: costSummary(run),
    memoryScope: deepMemoryScope(inventory),
    coverageSummary,
    conclusion,
    summary: `${coverageSummary} ${conclusion}`,
    evidence: run.results.map(({ id, outcome, reason }) => ({ id,
      outcome: { pass: '通过', fail: '答错', invalid: '无法答题' }[outcome] ?? '未知',
      reason: RESULT_REASONS[reason] ?? '判定原因未知，需核查执行记录',
    })),
    lengths: [...new Set(run.results.filter((row) => row.group === 'context').map((row) => row.lengthLabel))].map((label) => {
      const rows = run.results.filter((row) => row.group === 'context' && row.lengthLabel === label);
      return { label, samples: rows.map(({ position, outcome, reason }) => ({ position, outcome, reason })) };
    }),
    untested: ['COO 原生记忆链路', '第三方持久记忆插件录入/召回/清理', '真实自动交接', '真实工具执行流程', '模型普遍智力'],
    limitations: ['每档每位置样本有限，不能据此推荐上下文长度。', '仅适用于当前题集与配置，不能生成硬件或心理健康总分。',
      '合成角色消息由执行器构造，不是实际交接或插件记忆操作。', '未保存原始提示、响应或真实用户内容。'],
  };
}

export function deepReportText(run, inventory = null, timezone) {
  if (!run) return '尚无深度体检记录。';
  const report = deepReport(run, inventory, timezone);
  const detail = safeDetail(run.reasonDetail);
  const reason = safeReportField(run.reason);
  const stopText = reason ? (detail ? `${reason}（${detail}）` : reason) : '无';
  return [
    `深度体检 ${DEEP_METHOD} | ${safeReportField(run.id)}`, `状态：${run.state}；停止原因：${stopText}`,
    `模型：${safeReportField(run.model)}；配置摘要：${safeReportField(run.fingerprint)}`,
    report.startedLabel, report.scopeLabel,
    '本轮检测项目：', report.coverageSummary,
    '结果速读：', report.conclusion,
    '记忆检测范围：', report.memoryScope.explanation,
    ...report.memoryScope.targets.map((target) => `${target.name}：${target.status}；${safeReportField(target.detail)}`),
    '本次运行条件与消耗：',
    `请求 ${run.requests}/${run.totals.requests}；已回报输入 ${run.usage.inputTokens} Token；已回报输出 ${run.usage.outputTokens} Token`,
    `Token 计量状态：${run.usage.complete && !run.unsettled ? '已回报' : '有未回报用量，不能当作零消耗'}`,
    `费用金额：${report.costSummary}`,
    ...(run.reviewedAt != null ? ['已确认核对过用量，未回报部分仍为未知。'] : []),
    ...(run.unsettled ? [`未回报请求的预留上限：输入 ${run.unsettled.inputTokens} / 输出 ${run.unsettled.outputTokens} Token；预留不是实耗，不能与已回报用量直接相加。`] : []),
    '分项结果与解读：',
    ...report.groups.flatMap((row) => [
      `${row.name}：${row.outcomeLabel}；有效 ${row.valid}/${row.planned}；通过 ${row.pass}，答错 ${row.fail}，无法答题 ${row.invalid}，未执行 ${row.notRun}；证据强度：${row.evidenceLabel}`,
      `测了什么：${row.purpose}`, `对你意味着什么：${row.explanation}`, `建议下一步：${row.nextStep}`,
    ]),
    '如何读这些结果：有效样本是可完成判分的回答；无效请求不参与能力判定。通过仅代表符合本题预设答案。证据强度描述样本覆盖，不是统计置信度或长期可靠率。',
    '逐项证据（合成测试）：', ...report.evidence.map((row) => `${safeReportField(row.id)} | ${row.outcome} | ${row.reason}`),
    `未覆盖：${report.untested.join('、')}`, ...report.limitations,
  ].map(line => redactSensitiveText(line)).join('\n');
}

// Local control plane: no provider lookup, cognition or network fallback.
export class DeepCheckup {
  constructor({ executor = null, model = () => null, contextWindow = () => null, stateDir, timezone, now = Date.now, save } = {}) {
    this.executor = executor;
    this.timezone = timezone;
    this.model = model;
    this.contextWindow = contextWindow;
    this.directory = stateDir;
    this.now = now;
    this.save = save;
    this.plan = null;
    this.storageError = false;
    this.loadError = false;
    this.run = null;
    this.journalVersion = null;
    this.legacyVersion = null;
    this.ownedRunId = null;
    this.pendingFinal = false;
    this.closed = false;
    this.refreshJournal();
  }

  inspect() {
    if (this.closed) return { ready: false, blockers: ['world-stopped'], model: null, contextWindow: null };
    if (!this.executor) return { ready: false, blockers: ['isolated-executor-unavailable'], model: this.model(), contextWindow: this.contextWindow(), dataScope: null };
    try {
      const value = this.executor.inspect();
      if (Array.isArray(value?.blockers) && value.blockers.length) return { ready: false, blockers: value.blockers,
        model: value.model || this.model(), contextWindow: value.contextWindow || this.contextWindow(), dataScope: value.dataScope ?? null };
      const blockers = [];
      for (const key of CAPABILITIES) if (value?.capabilities?.[key] !== true) blockers.push(`capability-${key}`);
      if (typeof value?.model !== 'string' || !value.model.trim() || value.model.length > 200) blockers.push('model-unavailable');
      if (typeof value?.fingerprint !== 'string' || !value.fingerprint || value.fingerprint.length > 512) blockers.push('fingerprint-unavailable');
      if (!integer(value?.contextWindow) || value.contextWindow < 512) blockers.push('context-window-unavailable');
      if (typeof value?.dataScope !== 'string' || !value.dataScope || value.dataScope.length > 1000) blockers.push('data-scope-unavailable');
      return { ready: !blockers.length, blockers, model: value?.model ?? null, contextWindow: value?.contextWindow ?? null,
        ...(value.openCodeGo === true ? { openCodeGo: true } : {}), fingerprint: digest(value), endpoint: value?.endpoint ?? null, dataScope: value?.dataScope ?? null };
    } catch {
      return { ready: false, blockers: ['executor-inspection-failed'], model: null, contextWindow: null, dataScope: null };
    }
  }

  preflight(options = {}) {
    this.plan = null;
    if (!options || typeof options !== 'object' || Array.isArray(options)) return { ok: false, error: 'invalid-options' };
    const capability = this.inspect();
    if (!capability.ready) return { ok: true, ready: false, capability, disclosure: DEEP_DISCLOSURE, plan: null };
    this.refreshJournal();
    if (this.loadError) return { ok: true, ready: false, capability, disclosure: DEEP_DISCLOSURE, plan: null, blockers: ['storage-invalid'] };
    if (this.pendingFinal) return { ok: true, ready: false, capability, disclosure: DEEP_DISCLOSURE, plan: null, blockers: ['storage-unavailable'] };
    if (this.legacyVersion) return { ok: true, ready: false, capability, disclosure: DEEP_DISCLOSURE, plan: null, blockers: ['legacy-owner-unknown'] };
    if (ACTIVE.has(this.run?.state)) return { ok: false, error: 'already-running' };
    if (this.run?.unsettled && this.run.reviewedAt == null) return { ok: true, ready: false, capability, disclosure: DEEP_DISCLOSURE, plan: null, blockers: ['previous-usage-unsettled'] };
    const groups = options.groups ?? DEEP_GROUPS;
    if (!Array.isArray(groups) || !groups.length || groups.length > DEEP_GROUPS.length || new Set(groups).size !== groups.length || groups.some((group) => !DEEP_GROUPS.includes(group))) return { ok: false, error: 'invalid-groups' };
    const limits = { maxRequests: 25, maxInputTokens: 160000, maxOutputTokens: 16384, maxCostCny: 2, ...options.limits };
    if (!integer(limits.maxRequests) || limits.maxRequests < 1 || limits.maxRequests > 40
      || !integer(limits.maxInputTokens) || limits.maxInputTokens < 1 || limits.maxInputTokens > 1000000
      || !integer(limits.maxOutputTokens) || limits.maxOutputTokens < 1 || limits.maxOutputTokens > 16384
      || !finite(limits.maxCostCny) || limits.maxCostCny <= 0 || limits.maxCostCny > 100) return { ok: false, error: 'invalid-budget' };
    const seed = randomUUID();
    const cases = makeDeepCases(seed, groups);
    let reservations;
    try {
      reservations = cases.map((testCase) => {
        const row = this.executor.reserve(copy(testCase));
        if (!integer(row?.inputTokens) || row.inputTokens < 1 || !integer(row?.outputTokens) || row.outputTokens !== testCase.maxOutputTokens
          || !finite(row?.maxCostCny) || row.inputTokens + row.outputTokens > capability.contextWindow) throw Error('invalid-reservation');
        return { inputTokens: row.inputTokens, outputTokens: row.outputTokens, maxCostCny: row.maxCostCny,
          durationMs: Array.isArray(row.durationMs) && row.durationMs.length === 2 && row.durationMs.every(finite) && row.durationMs[1] >= row.durationMs[0] ? row.durationMs : null };
      });
    } catch {
      return { ok: true, ready: false, capability, disclosure: DEEP_DISCLOSURE, plan: null, blockers: ['reservation-or-context-unavailable'] };
    }
    const totals = { requests: cases.length, inputTokens: sum(reservations, 'inputTokens'), outputTokens: sum(reservations, 'outputTokens'), maxCostCny: sum(reservations, 'maxCostCny') };
    const fits = totals.requests <= limits.maxRequests && totals.inputTokens <= limits.maxInputTokens && totals.outputTokens <= limits.maxOutputTokens && totals.maxCostCny <= limits.maxCostCny;
    const durations = reservations.every((row) => row.durationMs) ? [sum(reservations.map((row) => ({ ms: row.durationMs[0] })), 'ms'), sum(reservations.map((row) => ({ ms: row.durationMs[1] })), 'ms')] : null;
    const publicPlan = { id: randomUUID(), method: DEEP_METHOD, expiresAt: this.now() + 5 * 60000, groups: [...groups], limits,
      totals, durationMs: durations, model: capability.model, fingerprint: capability.fingerprint, dataScope: capability.dataScope,
      disclosureHash: digest(DEEP_DISCLOSURE), cases: cases.map(({ id, group, lengthLabel, position }) => ({ id, group, lengthLabel, position })) };
    if (fits) this.plan = { public: copy(publicPlan), cases, reservations };
    return { ok: true, ready: fits, capability, disclosure: DEEP_DISCLOSURE, plan: publicPlan, blockers: fits ? [] : ['budget-too-small'] };
  }

  start({ planId, accepted, disclosureHash } = {}) {
    if (this.closed) return { ok: false, error: 'world-stopped' };
    if (this.ownedRunId || ACTIVE.has(this.run?.state)) return { ok: false, error: 'already-running' };
    if (accepted !== true) return { ok: false, error: 'consent-required' };
    const plan = this.plan;
    const cap = this.inspect();
    if (!plan || planId !== plan.public.id || this.now() >= plan.public.expiresAt || disclosureHash !== plan.public.disclosureHash) return { ok: false, error: 'preflight-expired' };
    if (!cap.ready || cap.fingerprint !== plan.public.fingerprint) { this.plan = null; return { ok: false, error: 'configuration-changed' }; }
    this.plan = null;
    const p = plan.public;
    this.run = { schema: 1, id: randomUUID(), method: DEEP_METHOD, state: 'running', reason: null, model: p.model, fingerprint: p.fingerprint,
      startedAt: this.now(), endedAt: null, groups: p.groups, limits: p.limits, totals: p.totals, requests: 0, results: [],
      plannedByGroup: Object.fromEntries(p.groups.map((group) => [group, plan.cases.filter((item) => item.group === group).length])),
      usage: { inputTokens: 0, outputTokens: 0, billingSources: [], complete: true,
        ...Object.fromEntries(AMOUNTS.flatMap(([amount, known]) => [[amount, 0], [known, false]])) },
      unsettled: null, current: null };
    if (!this.persist()) {
      this.run.state = 'failed'; this.run.reason = 'storage-unavailable';
      this.refreshJournal();
      return { ok: false, error: 'storage-unavailable' };
    }
    const runId = this.run.id;
    this.ownedRunId = runId;
    this.task = this.execute(plan).catch(() => {
      if (this.run.unsettled) {
        this.run.usage.complete = false;
        for (const [, flag] of AMOUNTS) this.run.usage[flag] = false;
      }
      this.run.state = 'failed'; this.run.reason = 'execution-failed';
      this.finishRun();
    }).finally(() => {
      if (this.ownedRunId === runId) {
        this.ownedRunId = null;
        this.task = undefined;
      }
    });
    return { ok: true, runId: this.run.id };
  }

  async execute(plan) {
    let consecutiveFailures = 0;
    for (const [index, testCase] of plan.cases.entries()) {
      if (this.run.state !== 'running' || this.closed) break;
      const cap = this.inspect();
      if (!cap.ready || cap.fingerprint !== plan.public.fingerprint) { this.run.reason = 'configuration-changed'; break; }
      const reservation = plan.reservations[index];
      const { usage, limits } = this.run;
      if (this.run.requests + 1 > limits.maxRequests || usage.inputTokens + reservation.inputTokens > limits.maxInputTokens
        || usage.outputTokens + reservation.outputTokens > limits.maxOutputTokens || usage.costCny + reservation.maxCostCny > limits.maxCostCny + 1e-8) {
        this.run.reason = 'budget-reached'; break;
      }
      this.run.requests += 1;
      this.run.current = testCase.id;
      // An unmetered attempt stops this run, so there is at most one in-flight reservation.
      this.run.unsettled = copy(reservation);
      if (!this.persist()) {
        this.run.requests -= 1; this.run.unsettled = null; this.run.current = null;
        this.run.reason = 'storage-unavailable'; break;
      }
      this.controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; this.controller?.abort(); }, 120000);
      timer.unref?.();
      let response;
      try { response = await this.executor.execute({ runId: this.run.id, testCase: copy(testCase), reservation: copy(reservation), signal: this.controller.signal }); }
      catch { response = null; }
      finally { clearTimeout(timer); this.controller = null; }
      const costReported = finite(response?.costCny);
      const metered = integer(response?.inputTokens) && integer(response?.outputTokens)
        && AMOUNTS.every(([amount]) => response[amount] == null
          || (finite(response[amount]) && finite(usage[amount] + response[amount])));
      const exceeded = metered && (response.inputTokens > reservation.inputTokens || response.outputTokens > reservation.outputTokens
        || (costReported && response.costCny > reservation.maxCostCny + 1e-8));
      const cancelled = this.run.state === 'stopping' || this.closed;
      if (metered) {
        usage.inputTokens += response.inputTokens; usage.outputTokens += response.outputTokens;
        // Keep any reported subtotal, but never turn a missing receipt back into a known total.
        for (const [amount, flag] of AMOUNTS) {
          const reported = finite(response[amount]) && !(amount === 'costUsd' && response.estimatedCost);
          if (reported) usage[amount] += response[amount];
          usage[flag] = reported && (this.run.requests === 1 || usage[flag]);
        }
        if (response.estimatedCost === true) usage.estimatedCost = true;
        if (BILLING_SOURCES.includes(response.billingSource) && !usage.billingSources.includes(response.billingSource)) {
          usage.billingSources.push(response.billingSource);
        }
        this.run.unsettled = null;
      } else {
        usage.complete = false;
        for (const [, flag] of AMOUNTS) usage[flag] = false;
      }
      let score = { outcome: 'invalid', reason: 'usage-unavailable' };
      if (metered) score = exceeded ? { outcome: 'invalid', reason: 'executor-limit-violation' }
        : response.ok !== true ? { outcome: 'invalid', reason: cancelled ? 'cancelled' : 'request-failed' }
          : timedOut ? { outcome: 'invalid', reason: 'request-timeout' } : scoreDeepCase(testCase, response.text, response.toolCalls ?? []);
      const caseDetail = safeDetail(response?.detail, response?.httpStatus);
      this.run.results.push({ id: testCase.id, group: testCase.group, lengthLabel: testCase.lengthLabel ?? null, position: testCase.position ?? null, ...score, ...(caseDetail ? { detail: caseDetail } : {}) });
      this.run.reasonDetail = caseDetail;
      const caseIssue = !metered ? 'usage-unavailable'
        : exceeded ? 'executor-limit-violation'
          : timedOut ? 'request-timeout'
            : (response.ok !== true && !cancelled) ? 'request-failed' : null;
      const statusCode = response?.httpStatus;
      const providerIssue = statusCode === 401 || statusCode === 403 ? 'provider-auth'
        : statusCode === 429 ? 'provider-rate-limit'
          : statusCode >= 500 && statusCode < 600 ? 'provider-server-error' : null;
      if (!cancelled && (providerIssue || !metered || timedOut)) {
        this.run.reason = providerIssue ?? (timedOut ? 'request-timeout' : 'usage-unavailable');
      } else if (caseIssue && !cancelled) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 3) this.run.reason = caseIssue;
      } else {
        consecutiveFailures = 0;
      }
      if (!this.persist()) this.run.reason = 'storage-unavailable';
      if (this.run.reason) break;
    }
    this.run.state = this.run.state === 'stopping' || this.closed ? 'stopped' : this.run.reason ? 'paused' : 'completed';
    this.finishRun();
  }

  finishRun() {
    this.run.current = null;
    this.run.endedAt = this.now();
    this.pendingFinal = !this.persist();
  }

  stop(reason = 'user-stopped') {
    if (!this.run || !ACTIVE.has(this.run.state)) return { ok: true, stopped: false };
    if (this.ownedRunId !== this.run.id) return { ok: false, error: 'storage-changed' };
    this.run.state = 'stopping'; this.run.reason = reason;
    this.controller?.abort();
    this.persist();
    return { ok: true, stopped: true, inFlight: !!this.controller };
  }

  reviewUsage(input) {
    if (this.closed) return { ok: false, error: 'world-stopped' };
    if (this.pendingFinal) this.refreshJournal();
    if (this.pendingFinal) return { ok: false, error: 'storage-unavailable' };
    const run = this.run;
    if (this.loadError) return { ok: false, error: 'storage-invalid' };
    if (input?.acknowledged !== true) return { ok: false, error: 'usage-review-required' };
    if (this.legacyVersion && input.legacyStoppedVersion !== this.legacyVersion) return { ok: false, error: 'legacy-owner-unknown' };
    if (!run || input.runId !== run.id || run.reviewedAt != null || this.ownedRunId
      || (!this.legacyVersion && (!run.unsettled || ACTIVE.has(run.state)))) {
      return { ok: false, error: 'usage-review-stale' };
    }
    this.plan = null;
    const terminal = this.legacyVersion ? interruptedRun(run, this.now()) : run;
    const reviewed = terminal.unsettled
      ? { ...terminal, reviewedAt: this.now(), usage: { ...terminal.usage, complete: false } }
      : terminal;
    if (!this.matchesJournal()) return { ok: false, error: 'usage-review-stale' };
    // Commit only after the receipt and the current journal have both been saved.
    this.run = reviewed;
    if (!this.persist()) {
      this.run = run;
      return { ok: false, error: 'storage-unavailable' };
    }
    this.legacyVersion = null;
    return { ok: true, runId: reviewed.id };
  }

  open() { this.closed = false; }
  close() { this.stop('world-stopped'); this.closed = true; this.plan = null; }
  status() {
    this.refreshJournal();
    return { ok: true, capability: this.inspect(), suiteCounts: SUITE_COUNTS, memoryScope: deepMemoryScope(),
      run: copy(this.run), report: deepReport(this.run, null, this.timezone), storageError: this.storageError, loadError: this.loadError,
      legacyVersion: this.legacyVersion,
      canStop: !!this.ownedRunId && this.ownedRunId === this.run?.id && this.run.state === 'running' };
  }
  stateDir() { return this.directory; }

  refreshJournal() {
    if (this.ownedRunId) return;
    if (this.save || !this.stateDir()) {
      if (this.pendingFinal) this.pendingFinal = !this.persist();
      return;
    }
    const { run, version, ownerPid } = this.load();
    if (this.pendingFinal) {
      // A transient disk error must not turn this instance into an observer of its
      // own finished task. Retry only the final snapshot, never the request.
      if (this.loadError) return;
      if (version === this.journalVersion) {
        this.pendingFinal = !this.persist();
        return;
      }
      this.pendingFinal = false;
    }
    if (this.journalVersion !== version) this.plan = null;
    this.run = run;
    this.journalVersion = version;
    // Pre-ownership journals may still be in use by an older host. Leave their
    // bytes alone until the user verifies that it has stopped at this exact snapshot.
    this.legacyVersion = ACTIVE.has(run?.state) && ownerPid === undefined ? version : null;
    if (!ACTIVE.has(run?.state) || this.legacyVersion || ownerIsAlive(ownerPid)) return;
    this.run = interruptedRun(run, this.now());
    if (!this.persist()) this.run = run;
  }

  matchesJournal() {
    if (this.save || !this.stateDir()) return true;
    const disk = this.load();
    return !this.loadError && disk.version === this.journalVersion;
  }

  persist() {
    try {
      if (this.save) this.save(copy(this.run));
      else if (this.stateDir()) {
        mkdirSync(this.stateDir(), { recursive: true });
        const path = join(this.stateDir(), 'deep-checkup.json');
        // Compare the entire last committed snapshot while holding the exclusive writer lock.
        // This also covers every reservation, result, stop and recovery, not just launches.
        const record = ACTIVE.has(this.run.state) ? { ...this.run, ownerPid: process.pid } : this.run;
        writeJournalFile(path, record, () => {
          if (!this.matchesJournal()) throw Error('storage-changed');
          if (this.run.reviewedAt != null) {
            const receipt = receiptPath(this.stateDir(), this.run.id);
            mkdirSync(join(this.stateDir(), 'usage-reviews'), { recursive: true });
            writeJournalFile(receipt, reviewReceipt(this.run));
          }
        });
        this.journalVersion = digest([JSON.stringify(record), record.reviewedAt]);
      } else throw Error('no-storage');
      this.storageError = false;
      return true;
    } catch { this.storageError = true; return false; }
  }

  load() {
    this.loadError = false;
    try {
      const path = join(this.stateDir(), 'deep-checkup.json');
      if (statSync(path).size > 128000) throw Error('invalid-state');
      const raw = readFileSync(path, 'utf8');
      const value = JSON.parse(raw);
      if (value?.schema !== 1 || typeof value.id !== 'string' || !Array.isArray(value.results) || value.results.length > 40
        || !Array.isArray(value.groups) || !value.groups.length || value.groups.length > DEEP_GROUPS.length || value.groups.some((group) => !DEEP_GROUPS.includes(group)) || !value.plannedByGroup
        || !['running', 'stopping', 'stopped', 'completed', 'paused', 'failed', 'interrupted'].includes(value.state)
        || typeof value.model !== 'string' || typeof value.fingerprint !== 'string' || !finite(value.startedAt)
        || !value.totals || !integer(value.totals.requests) || value.totals.requests > 40 || !integer(value.requests) || value.requests > 40
        || !matchesSuite(value)
        || value.results.some((row) => typeof row?.id !== 'string' || !DEEP_GROUPS.includes(row.group) || !['pass', 'fail', 'invalid'].includes(row.outcome) || typeof row.reason !== 'string')
        || !value.limits || !integer(value.limits.maxRequests) || !integer(value.limits.maxInputTokens) || !integer(value.limits.maxOutputTokens) || !finite(value.limits.maxCostCny)
        || !value.usage || typeof value.usage.complete !== 'boolean'
        || !finite(value.usage.costCny) || !integer(value.usage.inputTokens) || !integer(value.usage.outputTokens)
        || (value.ownerPid !== undefined && (!integer(value.ownerPid) || value.ownerPid < 1 || value.ownerPid > 0x7fffffff))) throw Error('invalid-state');
      validateAmounts(value.usage);
      validateAccounting(value);
      if (value.reviewedAt != null) {
        if (!finite(value.reviewedAt) || ACTIVE.has(value.state) || !value.unsettled || value.usage.complete) throw Error('invalid-review');
        // A missing or mismatched receipt must never permit the next run.
        const receipt = receiptPath(this.stateDir(), value.id);
        try {
          if (statSync(receipt).size > 4096 || readFileSync(receipt, 'utf8') !== JSON.stringify(reviewReceipt(value))) {
            delete value.reviewedAt;
          }
        } catch { delete value.reviewedAt; }
      }
      value.reasonDetail = safeDetail(value.reasonDetail);
      for (const row of value.results) row.detail = safeDetail(row.detail);
      const run = Object.fromEntries(['schema', 'id', 'method', 'state', 'reason', 'reasonDetail', 'model', 'fingerprint', 'startedAt', 'endedAt', 'groups', 'limits', 'totals', 'requests', 'results', 'plannedByGroup', 'usage', 'unsettled', 'current', 'reviewedAt']
        .map((key) => [key, value[key]]));
      // Bind consent to both the exact bytes and the effective (receipt-verified) review.
      return { run, version: digest([raw, run.reviewedAt]), ownerPid: value.ownerPid };
    } catch (error) {
      this.loadError = error?.code !== 'ENOENT' || this.journalVersion !== null;
      return { run: null, version: this.loadError ? undefined : null };
    }
  }
}
