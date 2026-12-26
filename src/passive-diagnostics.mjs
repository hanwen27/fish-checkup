/** Read-only operational diagnostics. Only aggregate, whitelisted fields leave this module. */
import { openSync, closeSync, fstatSync, readSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { collectWorkspaceWeight } from './mental-checkup.mjs';
import { MIN_USAGE_SAMPLE, duplicateUsage, isWorldRequest, usageMeters, usageResult, httpStatus, mainRequest } from './usage-metrics.mjs';
import pkg from '../package.json' with { type: 'json' };

const DAY = 86400000;
const LIMITS = { bytes: 8 * 1024 * 1024, lines: 20000, runs: 512, toolLines: 10000, toolBytes: 4 * 1024 * 1024,
  totalToolBytes: 64 * 1024 * 1024, totalToolLines: 256000 };
const num = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const label = (v, fallback = '未上报') => typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100) : fallback;
const median = (a) => {
  const s = a.filter(Number.isFinite).sort((x, y) => x - y), mid = Math.floor(s.length / 2);
  return s.length ? (s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2) : null;
};
const percentile = (a, p) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))] : null; };

export function readBoundedJsonl(file, { bytes = LIMITS.bytes, lines = LIMITS.lines } = {}) {
  let fd;
  try {
    // Do not follow a symlink supplied by a data file.
    if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) return { state: 'unsupported', rows: [], limited: false, bad: 0 };
    fd = openSync(file, 'r'); const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    // One byte of lookbehind distinguishes a line boundary from a partial record.
    const offset = Math.max(0, start - 1), buffer = Buffer.alloc(size - offset);
    const read = readSync(fd, buffer, 0, buffer.length, offset);
    const data = buffer.subarray(0, read);
    const newline = start ? data.indexOf(10) : -1;
    const text = start && newline < 0 ? '' : data.toString('utf8', newline + 1);
    let all = text.split(/\r?\n/).filter((x) => x.trim());
    const limited = start > 0 || all.length > lines; all = all.slice(-lines);
    const rows = []; let bad = 0;
    for (const line of all) { try { const row = JSON.parse(line); if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row); else bad++; } catch { bad++; } }
    return { state: 'ready', rows, limited: limited || read < buffer.length, bad, bytesRead: size - start };
  } catch (error) { return { state: error.code === 'ENOENT' ? 'missing' : 'unreadable', rows: [], limited: false, bad: 0 }; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function clock(timezone) {
  let tz = timezone;
  try { new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(); } catch { tz = 'UTC'; }
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  return { timezone: formatter.resolvedOptions().timeZone, at(ts) { const p = Object.fromEntries(formatter.formatToParts(ts).map((x) => [x.type, x.value])); return { day: `${p.year}-${p.month}-${p.day}`, hour: p.hour }; } };
}


export function normalizeUsage(rows, { since, until }) {
  const records = []; const seen = new Set(); let duplicates = 0, invalidTime = 0, excludedTime = 0;
  for (const row of rows) {
    const attempt = row.attempt;
    const time = row.ts ?? attempt?.startedAt;
    const ts = typeof time === 'string' ? Date.parse(time) : NaN;
    if (!Number.isFinite(ts)) { invalidTime++; continue; }
    if (ts < since || ts > until) { excludedTime++; continue; }
    if (duplicateUsage(row, seen)) { duplicates++; continue; }
    const { input, output, cached, reasoning, estimated } = usageMeters(row);
    const session = label(row.sessionId, '未上报');
    const world = session.startsWith('worlds.') ? session.slice(7) : null;
    records.push({ ts, input, output, cached, reasoning, estimated,
      model: label(attempt?.origin?.model ?? row.model), role: label(row.role), session,
      world, ...(isWorldRequest(row) ? { worldRequest: true } : {}), run: typeof row.run === 'string' ? row.run : null,
      purpose: label(attempt?.purpose ?? row.purpose, '未标注'), outcome: label(usageResult(row).outcome, '未标注'),
      complete: input !== null && output !== null, total: (input ?? 0) + (output ?? 0) });
  }
  return { records, duplicates, invalidTime, excludedTime };
}

function bucket() {
  return { requests: 0, complete: 0, estimatedRecords: 0, input: 0, output: 0,
    cached: 0, cacheKnown: 0, cacheComparableInput: 0, reasoning: 0, reasoningKnown: 0,
    inputKnown: 0, outputKnown: 0, failedKnown: 0, failedWithVolume: 0, failedIncomplete: 0 };
}
function add(to, row) {
  to.requests++; if (row.complete) to.complete++;
  const hasVolume = row.input !== null || row.output !== null;
  if (row.estimated && hasVolume) to.estimatedRecords++;
  if (row.input !== null) { to.input += row.input; to.inputKnown++; }
  if (row.output !== null) { to.output += row.output; to.outputKnown++; }
  if (!row.estimated && row.cached !== null && row.input > 0) { to.cached += row.cached; to.cacheKnown++; to.cacheComparableInput += row.input; }
  if (row.reasoning !== null) { to.reasoning += row.reasoning; to.reasoningKnown++; }
  if (['failed', 'aborted', 'discarded'].includes(row.outcome)) {
    if (!row.complete) to.failedIncomplete++;
    if (hasVolume) { to.failedWithVolume++; to.failedKnown += row.total; }
  }
}
const finish = (b) => ({ ...b, knownTotal: b.inputKnown + b.outputKnown ? b.input + b.output : null, missingInput: b.requests - b.inputKnown, missingOutput: b.requests - b.outputKnown,
  failedKnown: b.failedIncomplete && !b.failedWithVolume ? null : b.failedKnown,
  uncachedPaired: b.cacheKnown ? b.cacheComparableInput - b.cached : null, cacheRate: b.cacheComparableInput > 0 ? b.cached / b.cacheComparableInput : null });
function grouped(records, key) {
  const map = new Map(); for (const row of records) { const id = key(row); if (!map.has(id)) map.set(id, bucket()); add(map.get(id), row); }
  return [...map].map(([name, value]) => ({ name, ...finish(value) })).sort((a, b) => b.knownTotal - a.knownTotal);
}

export function buildTokenReport(records, { timezone, since, until, source = {} } = {}) {
  const c = clock(timezone); const sum = bucket(); for (const row of records) add(sum, row);
  const days = grouped(records, (r) => c.at(r.ts).day).sort((a, b) => a.name.localeCompare(b.name));
  const hours = grouped(records, (r) => `${c.at(r.ts).hour}:00`);
  const worlds = records.filter((r) => r.world !== null);
  const comparisons = [], todayComparisons = [];
  const today = c.at(until).day;
  // The start of a rolling window and a bounded log tail can both cut a day in half.
  // Subtract one millisecond so a window starting exactly at midnight keeps that day.
  const earliest = source.limited && records.length ? records.reduce((ts, r) => Math.min(ts, r.ts), until) : since;
  const boundary = Number.isFinite(earliest) ? c.at(earliest - 1).day : '';
  const perGroup = new Map();
  for (const row of records) {
    if (!row.complete || row.estimated || !row.model || !row.role || row.model === '未上报' || row.role === '未上报') continue;
    const day = c.at(row.ts).day;
    if (day <= boundary || day > today) continue;
    const key = JSON.stringify([row.model, row.role]);
    if (!perGroup.has(key)) perGroup.set(key, { name: `${row.model} · ${row.role}`, days: new Map() });
    const byDay = perGroup.get(key).days;
    if (!byDay.has(day)) byDay.set(day, { day, total: 0, samples: 0 });
    const value = byDay.get(day);
    value.total += row.total;
    value.samples++;
  }
  function compare(target, history, name, output) {
    if (!target || history.length < 3) return;
    const sorted = history.map(r => r.total / r.samples).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const baseline = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    if (!(baseline > 0)) return;
    const average = target.total / target.samples;
    output.push({ name, day: target.day, average, baseline, ratio: average / baseline,
      state: average / baseline >= 1.5 ? 'higher' : 'within-reference', baselineDays: history.length, samples: target.samples });
  }
  for (const { name, days: byDay } of perGroup.values()) {
    const qualified = [...byDay.values()].filter(r => r.samples >= 5).sort((a, b) => a.day.localeCompare(b.day));
    const current = qualified.at(-1)?.day === today ? qualified.pop() : null;
    compare(current, qualified, name, todayComparisons);
    compare(qualified.at(-1), qualified.slice(0, -1), name, comparisons);
  }
  for (const rows of [comparisons, todayComparisons]) {
    rows.sort((a, b) => b.ratio - a.ratio);
    if (rows.length > 30) rows.length = 30;
  }
  const currentHigh = todayComparisons.filter(r => r.state === 'higher');
  const todayNote = currentHigh.length
    ? `今日有 ${currentHigh.length} 组单次平均用量达到历史参考的 1.5 倍或以上。当天尚未结束，请结合任务变化复核。`
    : '';
  const volumeSummary = !records.length ? '本期没有可用用量记录，无法判断消耗。'
    : sum.complete < sum.requests ? `本期 ${sum.requests} 条用量记录中，${sum.requests - sum.complete} 条输入或输出未完整上报。合计只包含有记录的部分。`
      : comparisons.some((x) => x.state === 'higher') ? '上个合格日期的部分模型和角色单次用量较历史参考升高。请结合任务变化复核。'
        : comparisons.length ? '上个合格日期的可比较组单次用量未达到历史参考的 1.5 倍。'
          : '上个完整日期缺少可比较的历史样本。';
  const summary = todayNote + (sum.estimatedRecords
    ? `有 ${sum.estimatedRecords} 条记录使用估算量，已计入用量参考，未用于计算缓存命中率或比较历史用量。实际扣费请以账单为准。${volumeSummary}`
    : volumeSummary);
  return { ...finish(sum), cacheSampleMin: MIN_USAGE_SAMPLE, state: source.state, source, since, until, timezone: c.timezone, summary, days, hours,
    byModel: grouped(records, (r) => r.model), byRole: grouped(records, (r) => r.role), byPurpose: grouped(records, (r) => r.purpose),
    worldReported: grouped(worlds, (r) => r.world), shared: finish(records.filter((r) => r.world === null).reduce((b, r) => { add(b, r); return b; }, bucket())), comparisons, todayComparisons,
    limits: '仅本机 usage.jsonl 中可读窗口；失败、取消、丢弃、诊断与非主会话的已知用量均计入。插件绕过 COO 的调用可能缺失。推理 Token 通常是输出子集，不与输入/输出重复相加。缓存只在有输入与缓存计量的配对样本计算。' };
}

// Host receipts can be truncated. Inspect only bounded, complete result
// envelopes. Never match excerpts, user arguments, message text or data lists.
function resultFailed(value, depth = 0) {
  if (depth > 3 || !value) return false;
  if (typeof value === 'string') {
    if (value.length > 8192 || !/^\s*\{/.test(value)) return false;
    try { value = JSON.parse(value); } catch { return false; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.failed === true || value.isError === true || value.ok === false || value.success === false) return true;
  if ([value.httpStatus, value.statusCode, value.status].some(code => httpStatus(code) >= 400)) return true;
  if (['failed', 'error'].includes(value.status)) return true;
  // An outer transport can succeed while the operation it wraps explicitly fails.
  // On a successful object, ignore an optional error field at that level only.
  if (value.ok !== true && value.success !== true && value.failed !== false && value.isError !== false) {
    const err = value.error;
    const nonempty = s => typeof s === 'string' && s.trim() !== '';
    if (err === true || nonempty(err)) return true;
    if (err && typeof err === 'object' && !Array.isArray(err) && (nonempty(err.message)
      || (Number.isFinite(err.code) && err.code !== 0) || (nonempty(err.code) && err.code.trim() !== '0'))) return true;
  }
  return ['result', 'output', 'response'].some(key => resultFailed(value[key], depth + 1));
}

function truncatedReceipt(row) {
  return typeof row.receipt === 'string' && row.chars > row.receipt.length;
}

function failureSource(row) {
  if (row.failed === true) return 'host';
  if (resultFailed(row)) return 'result';
  if (truncatedReceipt(row)) return null;
  return resultFailed(row.receipt) ? 'result' : null;
}

const highToolFailure = r => Number(r?.calls) >= 5 && Number(r?.failures) / Number(r.calls) >= 0.25;

function toolCoverageComplete(activity) {
  return Array.isArray(activity?.rows) && (activity.state === 'ready' || (!activity.state && activity.rows.length > 0))
    && activity.files !== 0 && !activity.limited && !activity.unreadable && !activity.bad
    && !activity.invalidTime && !activity.omittedGroups;
}

export function collectToolActivity(dataDir, { since, until }) {
  const items = []; let files = 0, limited = false, unreadable = 0, bad = 0, invalidTime = 0, truncatedReceipts = 0;
  try {
    const directory = join(dataDir, 'runs');
    if (lstatSync(directory).isSymbolicLink()) return { state: 'unsupported', rows: [], files: 0, limited: false };
    const dirs = readdirSync(directory, { withFileTypes: true }).filter(e => e.isDirectory() && !e.isSymbolicLink())
      .sort((a, b) => b.name.localeCompare(a.name));
    limited = dirs.length > LIMITS.runs;
    // Let long sessions use more of the same overall I/O budget. Date filtering uses log timestamps.
    let bytesLeft = LIMITS.totalToolBytes, linesLeft = LIMITS.totalToolLines;
    for (const entry of dirs.slice(0, LIMITS.runs)) {
      if (!bytesLeft || !linesLeft) { limited = true; break; }
      const result = readBoundedJsonl(join(directory, entry.name, 'toolcalls.jsonl'), {
        bytes: Math.min(bytesLeft, LIMITS.toolBytes), lines: Math.min(linesLeft, LIMITS.toolLines),
      });
      bytesLeft -= result.bytesRead ?? 0;
      linesLeft -= result.rows.length + result.bad;
      if (result.state === 'missing') continue; files++; if (result.state !== 'ready') unreadable++;
      limited ||= result.limited; bad += result.bad;
      for (const row of result.rows) {
        const ts = typeof row.ts === 'string' ? Date.parse(row.ts) : NaN;
        if (!Number.isFinite(ts)) { invalidTime++; continue; }
        if (ts < since || ts > until) continue;
        if (truncatedReceipt(row)) truncatedReceipts++;
        items.push({ ts, mod: label(row.mod, 'Persona／归属未上报'), chars: num(row.chars), ms: num(row.durMs), failure: failureSource(row) });
      }
    }
  } catch (e) { return { state: e.code === 'ENOENT' ? 'missing' : 'unreadable', rows: [], files, limited, unreadable, bad }; }
  const groups = new Map();
  let hostFailures = 0, resultFailures = 0;
  for (const row of items) {
    if (!groups.has(row.mod)) groups.set(row.mod, { id: row.mod, calls: 0, chars: 0, charsKnown: 0, failures: 0, hostFailures: 0, resultFailures: 0, durations: [], hours: new Map() });
    const g = groups.get(row.mod); g.calls++;
    if (row.failure) g.failures++;
    if (row.failure === 'host') { hostFailures++; g.hostFailures++; }
    if (row.failure === 'result') { resultFailures++; g.resultFailures++; }
    if (row.chars !== null) { g.chars += row.chars; g.charsKnown++; } if (row.ms !== null) g.durations.push(row.ms);
    g.hours.set(Math.floor(row.ts / 3600000) * 3600000, (g.hours.get(Math.floor(row.ts / 3600000) * 3600000) ?? 0) + 1);
  }
  return { state: !files ? 'missing' : unreadable >= files ? 'unreadable' : 'ready', files, limited, unreadable, bad, invalidTime, totalCalls: items.length,
    totalFailures: hostFailures + resultFailures, hostFailures, resultFailures, truncatedReceipts, omittedGroups: Math.max(0, groups.size - 100),
    rows: [...groups.values()].map((g) => ({ id: g.id, calls: g.calls, chars: g.chars, charsKnown: g.charsKnown, failures: g.failures,
      hostFailures: g.hostFailures, resultFailures: g.resultFailures,
      medianMs: median(g.durations), peakAt: [...g.hours].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null }))
      .sort((a, b) => Number(highToolFailure(b)) - Number(highToolFailure(a)) || b.chars - a.chars)
      .slice(0, 100).sort((a, b) => b.chars - a.chars) };
}

export function buildContextReport(records, snapshot, { contextWindow = null, since, until } = {}) {
  const cfg = snapshot?.config?.context ?? {};
  const configured = num(cfg.maxTokens); const window = num(contextWindow);
  const softRatio = num(cfg.softRatio); const keepRatio = num(cfg.keepRatio);
  // Input usage includes request overhead and is not a live context gauge or an effective input limit.
  const primary = records.filter(r => mainRequest(r));
  const validInputs = primary.filter(r => Number.isFinite(r.input) && r.input >= 0);
  const inputs = validInputs.map(r => r.input);
  const estimatedInputSamples = validInputs.filter(r => r.estimated).length;
  const estimateNote = estimatedInputSamples ? '输入样本含估算值。' : '';
  const estimatedMedianInput = median(inputs), p90Input = percentile(inputs, .9);
  const scaleMax = Math.max(configured || 0, window || 0, inputs.length ? Math.max(...inputs) : 0) || null;
  const medianToConfigured = configured > 0 && estimatedMedianInput !== null ? estimatedMedianInput / configured : null;
  const p90ToConfigured = configured > 0 && p90Input !== null ? p90Input / configured : null;
  const medianToWindow = window > 0 && estimatedMedianInput !== null ? estimatedMedianInput / window : null;
  const p90ToWindow = window > 0 && p90Input !== null ? p90Input / window : null;
  const handoffs = snapshot?.handoffs;
  const files = Array.isArray(handoffs?.files) ? handoffs.files.filter((f) => f.timeSource && f.timeSource !== 'mtime' && Number.isFinite(f.ts) && f.ts >= since && f.ts <= until) : [];
  const runs = new Set(primary.map((r) => r.run).filter(Boolean)).size;
  const incompatible = configured > 0 && window > 0 && configured > window;
  const headline = incompatible ? '配置的上下文目标超过当前模型标称窗口，建议先核对配置与提供方限制。'
    : inputs.length
      ? (files.length > 0
        ? '已有请求输入和交接记录，可观察运行负担；这些数据不能证明是否忘事或注意力下降。'
        : '已有请求输入记录（暂未读到可核验的带日期交接笔记），可观察运行负担；这些数据不能证明是否忘事或注意力下降。')
      : '缺少主会话输入计量，暂不能判断上下文在日常使用中是否够用。';
  const reference = medianToConfigured !== null
    ? `平时中位约占目标 ${(medianToConfigured * 100).toFixed(1)}%、P90 达 ${(p90ToConfigured * 100).toFixed(1)}%。`
    : medianToWindow !== null ? `平时中位约占当前模型标称窗口 ${(medianToWindow * 100).toFixed(1)}%、P90 达 ${(p90ToWindow * 100).toFixed(1)}%。` : '';
  return { configured, modelWindow: window, softRatio, keepRatio, softTarget: configured && softRatio !== null ? Math.round(configured * softRatio) : null,
    estimatedMedianInput, p90Input, maxObservedInput: inputs.length ? Math.max(...inputs) : null, inputSamples: inputs.length, estimatedInputSamples,
    scaleMax, medianToConfigured, p90ToConfigured, medianToWindow, p90ToWindow,
    currentOccupancy: null, effectiveInputLimit: null, samplesNearTarget: configured > 0 ? inputs.filter((x) => x >= configured * .85).length : null,
    handoffs: files.length, handoffSource: handoffs?.ok ? 'ready' : 'unavailable', handoffLimited: files.length >= 30,
    activeRuns: runs, handoffsPer100Runs: null,
    summary: `${headline}${reference}${estimateNote}历史样本参考，不代表单一模型实时占用。`, source: '主会话请求输入计量 + 有日期的交接笔记（最多 30 份） + 配置目标',
    limitations: ['请求输入并非实时上下文占用，含系统提示、工具、记忆和历史，当前无法拆分。', '没有可关联的完整交接事件与轮次，不能将笔记数除以运行次数冒充交接率；前后 Token、触发原因与交接开销尚不可核验。', '当前模型窗口是本次宿主信息；历史输入可能来自不同模型或旧配置，比值仅为历史样本参考，不代表单一模型实时占用。', '上下文短不等于必然忘事，长不等于必然降智。长度、任务、记忆召回和模型利用需主动检测及真实日常证据。'],
    advice: incompatible
      ? '先核对上下文目标、模型窗口与输出预留；页面不自动修改设置。'
      : '先看输入高位与交接是否伴随实际任务中断；没有任务失败证据时，不建议仅凭预设上下文上限数字盲目调大或调小。' };
}

export function memoryRetrievalSignal(telemetry) {
  // A classified log must never fall back to the aggregate of automatic scans.
  const classified = telemetry?.triggers != null;
  const tool = telemetry?.triggers?.tool;
  const total = classified ? tool?.hitSamples ?? tool?.total : telemetry?.hitSamples ?? telemetry?.retrievals;
  const value = num(classified ? tool?.hitRate : telemetry?.hitRate);
  const rate = value !== null && value <= 1 ? value : null;
  const enough = rate !== null && ((!classified && total == null) || (Number.isInteger(total) && total >= 3));
  return { lowHit: enough && rate < 0.35, rate, source: classified ? 'tool' : 'aggregate', enough };
}

function checkupVersionNotice(inventory) {
  if (!['read', 'ready', 'partial'].includes(inventory?.status) || !Array.isArray(inventory.rows)) return null;
  const self = inventory.rows.find(r => r?.id === 'self-checkup' || r?.name === 'cortico-world-self-checkup');
  if (!self?.pendingRestart) return null;
  const version = v => typeof v === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(v) ? v : null;
  const running = version(self.version), installed = version(self.installedVersion);
  return {
    code: 'checkup-pending-restart',
    zh: `宿主报告鱼鱼体检运行版 ${running ?? '未知'}，磁盘版 ${installed ?? '未知'}。待宿主下次启动后核对生效版本。`,
    en: `Host reports running checkup version ${running ?? 'unknown'} and installed version ${installed ?? 'unknown'}. Verify after the next startup.`,
  };
}

function inventorySnapshot(inventory) {
  const available = ['read', 'ready', 'partial'].includes(inventory?.status) && Array.isArray(inventory.rows);
  const allExtensions = available ? inventory.rows.slice(0, 100) : [];
  const partial = available && (inventory.status === 'partial' || inventory.rows.length > allExtensions.length
    || allExtensions.some(row => typeof row?.enabled !== 'boolean'));
  return { allExtensions, partial, inventoryReady: available && !partial };
}

export function buildMemoryReport(snapshot, { inventory = null, activity = null } = {}) {
  const base = snapshot?.memory?.base;
  const workspaceReady = base?.state === 'ready';
  const files = num(base?.readable) ?? 0;
  const sampled = num(base?.sampled);
  const blockedDirs = num(base?.blockedDirs) ?? 0;
  const partial = workspaceReady && files > 0 && (sampled > files || blockedDirs > 0 || base.constitution === false);
  const issues = [];
  if (blockedDirs) issues.push(`${blockedDirs} 个子目录不可读`);
  if (base?.constitution === false) issues.push('CONSTITUTION.md 不可读');
  const fileProblem = workspaceReady && (sampled > files || issues.length > 0);
  const directoryIssue = { missing: '工作区目录不存在', unreadable: '工作区目录不可读', 'not-directory': '工作区路径不是目录' }[base?.state];
  const fileStatus = !workspaceReady ? base?.state ?? 'unknown'
    : partial ? 'partial' : fileProblem ? 'unreadable' : files > 0 ? 'observed' : 'empty';
  const fileLabel = !workspaceReady ? (directoryIssue ? '目录异常' : '目录状态未知')
    : partial ? '部分不可读' : fileProblem ? '读取受限' : files > 0 ? '抽查可读' : '暂无样本';
  const sampleText = sampled > 0 ? `抽查 ${files}/${sampled} 份文件可读`
    : files > 0 ? `${files} 份文件可读` : '目录可列出，暂无文件样本';
  const evidence = workspaceReady
    ? [sampleText, ...issues, base.limited ? '已达采样上限' : ''].filter(Boolean).join('，')
    : directoryIssue ?? '工作区目录状态未知';
  const rows = [];
  rows.push({ id: 'workspace-storage', name: '本地工作区记忆文件', kind: '原生存储', installed: true, enabled: workspaceReady, active: null, tested: false,
    status: fileStatus, badge: fileLabel, evidence,
    detail: fileProblem || directoryIssue ? '请核对工作区路径及读取权限。' : '仅核验文件可读性，未测试写入和召回效果。' });
  const { inventoryReady, allExtensions, partial: incompleteInventory } = inventorySnapshot(inventory);
  const memoryRe = /memory|brain|fishtools|fishbrain|continuity|记忆|鱼脑/i;
  const memExtensions = allExtensions.filter((item) => {
    const id = String(item.id ?? '');
    const pkg = String(item.name ?? '');
    if (id === 'self-checkup' || pkg === 'cortico-world-self-checkup') return false;
    return memoryRe.test(`${id} ${pkg} ${item.label ?? ''} ${item.description ?? ''}`);
  });
  const cleanDesc = (raw, fallback) => {
    const t = String(raw ?? '').split(/\s*\/\s*Fish-brain:/i)[0].replace(/\s+/g, ' ').trim();
    if (!t) return fallback;
    return t.length > 56 ? `${t.slice(0, 56)}…` : t;
  };
  const completeActivity = toolCoverageComplete(activity);
  let pluginCalls = 0, pluginFailures = 0;
  for (const item of memExtensions) {
    const id = label(item.id, 'unknown');
    const found = activity?.rows?.find((r) => r.id === id);
    const calls = found?.calls ?? (completeActivity ? 0 : null);
    const failures = found?.failures ?? (completeActivity ? 0 : null);
    if (item.enabled === true) { pluginCalls += calls ?? 0; pluginFailures += failures ?? 0; }
    rows.push({ id, name: label(item.label, label(item.name, id)), packageName: label(item.name, id), description: label(item.description, ''), kind: label(item.kind, '记忆插件'), version: label(item.version), installed: true,
      enabled: typeof item.enabled === 'boolean' ? item.enabled : null, active: null, tested: false, status: item.loadFailed ? 'load-failed' : 'listed', calls, failures, medianMs: found?.medianMs ?? null,
      evidence: found ? `近窗口调用 ${found.calls} 次${found.failures ? `（${found.failures} 条含失败信号）` : ''}` : completeActivity ? '近窗口无工具调用记录' : '工具日志覆盖不足，调用次数未知',
      detail: cleanDesc(item.description, '已从本机宿主扩展清单识别。') });
  }
  const m = snapshot?.memory;
  const compatible = m?.ok && (m.entries || m.retrieve);
  const memoryDays = m?.profileDays ?? Math.max(14, snapshot?.sampleDays ?? 7);
  const telemetry = compatible ? { name: '记忆检索日志统计', sourceVerified: false, count: m.entries?.total ?? null,
    hitSamples: m.retrieve?.hitSamples ?? null, injectedSamples: m.retrieve?.injectedSamples ?? null,
    retrievals: m.retrieve?.total ?? null, hitRate: m.retrieve?.hitRate ?? null, injectedRate: m.retrieve?.injectedRate ?? null, avgMs: m.retrieve?.avgMs ?? null,
    triggers: m.retrieve?.triggers ?? null, entriesRecent: m.entries?.recent ?? null,
    detail: '条目样本为日志中读取的总数。近期新增和检索统计取近 ' + memoryDays + ' 天，支持区分主动检索、私聊注入与群聊背景扫描。'
      + (m.retrieve?.triggers?.unknown?.total ? '另有 ' + m.retrieve.triggers.unknown.total + ' 次来源未知，仅计入综合统计。' : '') } : null;
  const enabledMem = memExtensions.filter((item) => item.enabled === true);
  const enabledMemCount = enabledMem.length;
  const enabledNames = enabledMem.map((item) => label(item.label, label(item.name, item.id)));
  const handoffFiles = Array.isArray(snapshot?.handoffs?.files) ? snapshot.handoffs.files : [];
  const modeLabel = enabledNames.length ? `原生记忆 + ${enabledNames.join(' / ')}` : 'Coo 原生工作区记忆';
  const signal = memoryRetrievalSignal(telemetry);
  const retrievalName = signal.source === 'tool' ? '主动检索' : '综合检索';
  const retrievalCount = signal.source === 'tool' ? telemetry.triggers.tool?.hitSamples ?? telemetry.triggers.tool?.total : telemetry?.hitSamples ?? telemetry?.retrievals;
  const retrievalText = signal.enough
    ? `${retrievalName}命中率 ${Number((signal.rate * 100).toFixed(1))}%${signal.lowHit ? '，命中偏低，建议做隔离召回体测' : ''}。`
    : `${retrievalName}${retrievalCount > 0 ? '样本或命中数据不足' : '暂无可用样本'}。`;
  const recentText = num(telemetry?.entriesRecent) === null ? '' : `近期记录 ${telemetry.entriesRecent} 条，`;
  const loadFailures = memExtensions.filter(item => item.loadFailed).length;
  const pluginIssue = loadFailures ? `${loadFailures} 个记忆插件加载失败` : pluginFailures ? `记忆插件有 ${pluginFailures} 条失败信号` : '';
  const headline = `${evidence}。${pluginIssue ? pluginIssue + '。' : ''}${retrievalText}${recentText}未测试写入。`;
  return { inventoryState: inventoryReady ? 'ready' : incompleteInventory ? 'partial' : 'unavailable', rows, telemetry, sampleDays: memoryDays,
    workspace: { readable: workspaceReady, state: base?.state ?? 'unknown', files, sampled, partial, fileProblem, blockedDirs, limited: Boolean(base?.limited) },
    overview: {
      tone: directoryIssue || fileProblem || pluginIssue || signal.lowHit ? 'warn' : fileStatus === 'observed' ? 'ok' : 'muted',
      badge: directoryIssue || fileProblem ? fileLabel : pluginIssue || (signal.lowHit ? `${retrievalName}命中偏低` : fileLabel),
      loadFailures,
      headline,
      modeLabel,
      totalExtensions: allExtensions.length,
      memPluginCount: memExtensions.length,
      enabledPluginCount: enabledMemCount,
      enabledNames,
      pluginCalls: completeActivity || pluginCalls ? pluginCalls : null,
      pluginFailures: completeActivity || pluginFailures ? pluginFailures : null,
      pluginCallsPartial: !completeActivity || !inventoryReady,
      handoffsCount: handoffFiles.length,
      entriesTotal: m?.entries?.total ?? null,
    },
    summary: incompleteInventory ? '仅有部分安装或启用信息，无法核实全部记忆插件状态。' : inventoryReady
      ? `已扫描 ${allExtensions.length} 个扩展，识别到 ${memExtensions.length} 个记忆相关插件（已启用 ${enabledMemCount} 个）。`
      : '宿主清单尚未提供，无法确认已安装的记忆插件；当前仅展示本地工作区记忆文件与兼容日志。',
    testedImplementations: 0, limitations: ['此页为只读观察，不写入测试记忆、不额外调用模型。'] };
}

export function buildExtensionDiagnosis({ inventory = null, activity = null, dynamicExtensions = [] } = {}) {
  const { inventoryReady, allExtensions, partial } = inventorySnapshot(inventory);
  const loadFailures = allExtensions.filter(row => row?.loadFailed === true);
  const unmounted = allExtensions.filter(row => row?.configuredButUnmounted === true
    && row.kind === 'world' && row.enabled === false && !row.loadFailed);
  const enabledList = allExtensions.filter((item) => item?.enabled === true);
  const memoryRe = /memory|brain|fishtools|fishbrain|continuity|记忆|鱼脑/i;
  const specializedMemoryRe = /(?:^|[^a-z0-9])(?:archive|watch-memory|video|bili(?:bili)?|movie|book|reading|music|game|history|diary)(?=$|[^a-z0-9])|全量档案|归档|看视频|观影|读书|看书|追番|听歌|日记/i;
  const memEnabled = enabledList.filter((item) => {
    const id = String(item?.id ?? '');
    const pkg = String(item?.name ?? '');
    if (id === 'self-checkup' || pkg === 'cortico-world-self-checkup') return false;
    return memoryRe.test(`${id} ${pkg} ${item?.label ?? ''} ${item?.description ?? ''}`);
  });
  const memoryPlugins = memEnabled.map((item) => label(item?.label, label(item?.name, item?.id ?? 'unknown')));
  const primaryMem = memEnabled.filter(item => {
    const identity = `${item.id ?? ''} ${item.name ?? ''} ${item.label ?? ''}`;
    const role = `${item.label ?? ''} ${item.description ?? ''}`;
    const auxiliary = /(?:专用|辅助|附属|归档|备份|非主记忆|archive|backup|supplement|auxiliary|secondary|not (?:a )?primary)/i.test(role);
    const explicitMain = /主(?:长期)?记忆|primary[ -]memory|main[ -]memory/i.test(role);
    if (explicitMain && !auxiliary) return true;
    return !specializedMemoryRe.test(identity) && !auxiliary;
  });
  const primaryMemoryPlugins = primaryMem.map((item) => label(item?.label, label(item?.name, item?.id ?? 'unknown')));
  const specializedCount = memoryPlugins.length - primaryMemoryPlugins.length;
  const activityRows = Array.isArray(activity?.rows) ? activity.rows : [];
  const labelMap = new Map();
  for (const row of allExtensions) {
    if (row?.id) labelMap.set(String(row.id), label(row.label, label(row.name, row.id)));
    if (row?.name) labelMap.set(String(row.name), label(row.label, String(row.name)));
  }
  const failingPlugins = activityRows
    .filter(highToolFailure)
    .map((r) => ({
      id: String(r.id),
      label: labelMap.get(String(r.id)) ?? String(r.id),
      calls: Number(r.calls),
      failures: Number(r.failures),
      rate: Math.round((Number(r.failures) / Number(r.calls)) * 100),
    }));
  const dynamicList = Array.isArray(dynamicExtensions) ? [...new Set(dynamicExtensions.map((x) => String(x)).filter(Boolean))] : [];
  const conflicts = [];
  const warnings = [];
  if (primaryMemoryPlugins.length >= 2) {
    conflicts.push({
      code: 'multiple-memory-plugins',
      zh: `已同时启用 ${primaryMemoryPlugins.length} 个主记忆相关扩展（${primaryMemoryPlugins.join('、')}），可能存在重复注入或检索重叠。`,
      en: `${primaryMemoryPlugins.length} primary memory extensions enabled simultaneously (${primaryMemoryPlugins.join(', ')}); check for duplicate injection or retrieval overlap.`,
    });
  }
  for (const fp of failingPlugins) {
    warnings.push({
      code: 'high-tool-failure',
      zh: `「${fp.label}」近期工具记录中失败信号占比较高（${fp.failures}/${fp.calls}，${fp.rate}%）。`,
      en: `${fp.label} has a high share of tool records with failure signals (${fp.failures}/${fp.calls}, ${fp.rate}%).`,
    });
  }
  if (loadFailures.length) {
    const names = loadFailures.slice(0, 5).map(row => label(row.label, label(row.name, row.id)));
    warnings.push({
      code: 'extension-load-failed',
      zh: `宿主报告 ${loadFailures.length} 个扩展加载失败（${names.join('、')}）。请查看宿主扩展页。`,
      en: `The host reported ${loadFailures.length} extension load failure(s) (${names.join(', ')}). Check the Extensions page.`,
    });
  }
  if (unmounted.length) {
    const names = unmounted.slice(0, 5).map(row => label(row.label, label(row.name, row.id)));
    warnings.push({
      code: 'world-not-mounted',
      zh: `${unmounted.length} 个扩展已在配置中开启，宿主已加载扩展包，但当前未运行（${names.join('、')}）。请查看宿主启动日志。`,
      en: `${unmounted.length} configured extension(s) have loaded packages but are not running (${names.join(', ')}). Check the host startup log.`,
    });
  }
  const versionNotice = checkupVersionNotice(inventory);
  if (versionNotice) warnings.push(versionNotice);
  if (dynamicList.length > 0) {
    const preview = dynamicList.slice(0, 5).join('、');
    const tailZh = dynamicList.length > 5 ? ` 等 ${dynamicList.length} 个` : '';
    const previewEn = dynamicList.slice(0, 5).join(', ');
    const tailEn = dynamicList.length > 5 ? `, +${dynamicList.length - 5} more` : '';
    warnings.push({
      code: 'dynamic-prefix-refresh',
      zh: `检测到 ${dynamicList.length} 个实时刷新前缀的动态扩展（${preview}${tailZh}），可能影响前缀缓存命中率。`,
      en: `${dynamicList.length} dynamic prefix-refreshing extension(s) (${previewEn}${tailEn}) active; this can affect prefix caching.`,
    });
  }
  const actionable = conflicts.length || failingPlugins.length || loadFailures.length || unmounted.length;
  const toolsCovered = toolCoverageComplete(activity);
  const status = actionable ? 'warn' : inventoryReady && toolsCovered ? 'ok' : 'unknown';
  const memNoteZh = specializedCount > 0 ? `（含 ${primaryMemoryPlugins.length} 个主记忆与 ${specializedCount} 个归档/专项记忆，通常分工互补）` : '';
  const memNoteEn = specializedCount > 0 ? ` (${primaryMemoryPlugins.length} primary + ${specializedCount} archive/specialized memory)` : '';
  const summaryZh = status === 'unknown'
    ? inventoryReady ? '已读取扩展清单，工具日志覆盖不足，暂不能排除调用异常。' : partial ? '清单或启用状态不完整，暂不能排除扩展冲突。' : '尚未读取到宿主扩展清单，仅可确认本地工作区与记录。'
    : conflicts.length
      ? conflicts[0].zh
      : actionable
        ? warnings[0].zh
        : dynamicList.length
          ? `已启用 ${enabledList.length} 个扩展，未触发记忆冲突或工具失败占比提醒${memNoteZh}（含 ${dynamicList.length} 个动态前缀扩展）。`
          : `已扫描 ${allExtensions.length} 个扩展（启用 ${enabledList.length} 个），本次未触发冲突或工具失败占比提醒${memNoteZh}。`;
  const summaryEn = status === 'unknown'
    ? inventoryReady ? 'Inventory loaded. Tool logs are incomplete, so failures cannot be ruled out.' : partial ? 'Inventory or activation data is incomplete. Conflicts cannot be ruled out.' : 'Host extension inventory unavailable. Only observed logs can be checked.'
    : conflicts.length
      ? conflicts[0].en
      : actionable
        ? warnings[0].en
        : dynamicList.length
          ? `${enabledList.length} extension(s) enabled with no memory conflict or tool error-rate alerts${memNoteEn} (${dynamicList.length} dynamic prefix).`
          : `Scanned ${allExtensions.length} extension(s) (${enabledList.length} enabled); no conflict or tool error-rate alerts${memNoteEn}.`;
  return {
    status,
    inventoryReady,
    totalExtensions: allExtensions.length,
    enabledExtensions: enabledList.length,
    memoryPlugins,
    dynamicExtensions: dynamicList,
    failingPlugins,
    conflicts,
    warnings,
    summaryZh,
    summaryEn,
  };
}

export function collectPassiveDiagnostics({ dataDir, snapshot, contextWindow, inventory, timezone, workspaceDir = null, now = Date.now(), sampleDays = 7 }) {
  const until = now; const since = until - Math.min(90, Math.max(1, sampleDays)) * DAY;
  const source = readBoundedJsonl(join(dataDir, 'usage.jsonl'));
  const { records, ...quality } = normalizeUsage(source.rows, { since, until });
  const activity = collectToolActivity(dataDir, { since, until });
  const usage = buildTokenReport(records, { timezone, since, until, source: { state: source.state, limited: source.limited, bad: source.bad, ...quality } });
  const primaryCount = records.filter(r => mainRequest(r)).length;
  const totalCalls = activity.totalCalls ?? 0;
  const totalFailures = activity.totalFailures ?? 0;
  const toolHealth = primaryCount < 20 || activity.state !== 'ready'
    || (!toolCoverageComplete(activity) && !(totalCalls >= 5 && totalFailures / totalCalls >= 0.3))
    ? { status: 'insufficient', primaryCount, totalCalls, totalFailures, message: '主会话样本或工具活动记录不足，暂不评价工具稳定性。' }
    : totalCalls === 0 ? { status: 'no-tool-calls', primaryCount, totalCalls, totalFailures, message: '尚无工具调用记录；可自愿进行深度体检中的工具调用沙盒体测。' }
      : totalCalls >= 5 && totalFailures / totalCalls >= 0.3 ? { status: 'high-failure-rate', primaryCount, totalCalls, totalFailures, message: '近期工具记录中失败信号占比较高，可检查失败记录并进行沙盒体测。' }
        : { status: 'ok', primaryCount, totalCalls, totalFailures, message: '现有工具活动记录未显示明显高失败比例。' };
  const pluginLabels = {};
  if (['read', 'ready'].includes(inventory?.status) && Array.isArray(inventory?.rows)) {
    for (const row of inventory.rows) {
      if (row?.id && row?.label) pluginLabels[String(row.id)] = String(row.label);
      if (row?.name && row?.label) pluginLabels[String(row.name)] = String(row.label);
    }
  }
  return { version: pkg.version, method: 'passive-1', versionNotice: checkupVersionNotice(inventory), generatedAt: now, sampleDays, usage, activity, pluginLabels,
    memory: buildMemoryReport(snapshot, { inventory, activity }), context: buildContextReport(records, snapshot, { contextWindow, since, until }),
    prefixWeight: workspaceDir ? collectWorkspaceWeight(workspaceDir, inventory, 'zh') : null, toolHealth,
    disclosure: '本页只读本机已有记录，不额外调用模型，不写入正式记忆。所展示的是采样范围内的已知统计；缺报、读取失败和范围上限均披露，页面不自动调整配置。' };
}

export function passiveReportText(report) {
  const { usage: u, context: c, memory: m, activity: a } = report;
  const volume = row => `${row.knownTotal ?? '未知'} Token${row.estimatedRecords ? '（含估算）' : ''}`;
  return ['鱼鱼体检 ' + report.version + ' · 日常被动诊断', report.disclosure,
    ...(report.versionNotice?.zh ? [report.versionNotice.zh] : []),
    `窗口：${new Date(u.since).toISOString()} — ${new Date(u.until).toISOString()}；时区 ${u.timezone}`,
    `Token 用量  ${u.summary}`, `输入 ${u.inputKnown ? u.input : '未知'}，输出 ${u.outputKnown ? u.output : '未知'}，合计 ${volume(u)}。共 ${u.requests} 条，其中 ${u.complete} 条有输入和输出。`,
    `配对缓存命中率 ${Number.isFinite(u.cacheRate) ? (u.cacheRate * 100).toFixed(2) + '%' : '未知'}，可用样本 ${u.cacheKnown} 条。失败、取消或丢弃记录中有 ${u.failedIncomplete ?? 0} 条计量不完整。`,
    ...(u.todayComparisons ?? []).filter(r => r.state === 'higher').map(r =>
      `今日临时观察 ${r.name} · ${r.samples} 笔，单次平均 ${Math.round(r.average)} Token，约为 ${r.baselineDays} 个历史日参考的 ${r.ratio.toFixed(2)} 倍。`),
    `读取状态 ${u.state}；采样截断 ${u.source.limited ? '是' : '否'}；坏行 ${u.source.bad}；时间无效 ${u.source.invalidTime}；去重 ${u.source.duplicates}`, u.limits,
    '按日统计输入和输出', ...u.days.map((d) => `${d.name}  ${volume(d)} / ${d.requests} 条，其中 ${d.complete} 条有输入和输出`),
    '插件独立上报（只统计 worlds.<id> 仪表项）', ...u.worldReported.map((r) => `${r.name}  ${volume(r)} / ${r.requests} 条`),
    `共享或未归因用量 ${volume(u.shared)}。工具调用和回执字符不等于 Token 账单。`,
    a.state === 'ready'
      ? `工具调用 ${a.totalCalls} 次。宿主标记 ${a.hostFailures ?? '未知'} 次调用失败，另有回执报告失败 ${a.resultFailures ?? '未知'} 次。`
        + '后者可能是被查询的动作失败。' + `截断回执 ${a.truncatedReceipts ?? 0} 条，不解析其内容。`
        + (!toolCoverageComplete(a) ? '日志或分组展示不完整，仅代表已读样本。' : '')
      : '工具活动来源不可用。',
    '工具活动：', ...a.rows.map((r) => `${r.id}：${r.calls} 次、${r.charsKnown ? r.chars : '未知'} 回执字符、宿主标记 ${r.hostFailures ?? '未知'} 次、回执报告失败 ${r.resultFailures ?? '未知'} 次`),
    `上下文：${c.summary}`, `配置目标 ${c.configured ?? '未知'}；当前模型窗口 ${c.modelWindow ?? '未知'}；主会话输入 P90 ${c.p90Input ?? '未知'}；实时占用／有效输入上限未知。`,
    `有日期交接笔记 ${c.handoffs}，来源 ${c.handoffSource}；达到 30 份 ${c.handoffLimited ? '是' : '否'}；不作为完整交接次数或频率。`, c.advice, ...c.limitations,
    `记忆：${m.summary}`, ...m.rows.map((r) => `${r.name}：${r.status}；启用 ${r.enabled === null ? '未知' : r.enabled ? '是' : '否'}；当前使用未知；主动测试未执行。${r.evidence}。${r.detail}`),
    ...(m.telemetry ? [`${m.telemetry.name}：条目 ${m.telemetry.count ?? '未知'}，检索 ${m.telemetry.retrievals ?? '未知'}，命中比 ${m.telemetry.hitRate ?? '未知'}；${m.telemetry.detail}`] : []), ...m.limitations].join('\n');
}
