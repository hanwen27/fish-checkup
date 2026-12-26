import { memoryRetrievalSignal } from './passive-diagnostics.mjs';
import { assessContextFit } from './context-fit.mjs';
import { promptLevel } from './prompt-load.mjs';
import { MIN_USAGE_SAMPLE } from './usage-metrics.mjs';

const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
export function formatPct(rate) {
  const percent = rate * 100;
  return `${percent > 0 && percent < 1 ? percent.toFixed(1) : Math.round(percent)}%`;
}
const countFormatter = new Intl.NumberFormat('en-US');
export function formatCount(value) {
  return countFormatter.format(value);
}
const text = (language, value, en) => {
  if (Array.isArray(value)) return text(language, ...value);
  if (value && typeof value === 'object') return language === 'en' ? value.en : value.zh;
  return en === undefined ? value : language === 'en' ? en : value;
};
const item = (id, status, language, zh, en, detailZh, detailEn, targetView = null, targetLabel = null) => ({
  id, status,
  question: text(language, ...zh),
  answer: text(language, ...en),
  detail: text(language, detailZh, detailEn),
  targetView,
  targetLabel: targetLabel == null ? null : text(language, targetLabel),
});

function memoryAnswer(diagnostics, dimension, language) {
  const { overview, telemetry } = diagnostics ?? {};
  const ws = diagnostics?.workspace ?? overview?.workspace;
  const answer = (status, copy, zh, en, deep = false) => item('memory', status, language,
    ['好像记不住事？', 'Does memory seem unreliable?'], copy, zh, en,
    deep ? 'deep-checkup' : 'memory-coverage',
    text(language, deep ? ['隔离召回体测', 'Isolated recall test'] : ['记忆状态', 'Memory status']));
  if (ws?.readable === false && ws.state !== 'unknown') {
    return answer('bad', ['本地记忆目录缺失或无法读取。', 'The local memory directory is missing or unreadable.'],
      '请检查工作区路径和读取权限。', 'Check the workspace path and read permissions.');
  }
  if (ws?.fileProblem || ws?.partial || ['bad', 'warn'].includes(dimension?.state)) {
    return answer('warn', ['记忆文件检查发现异常。', 'The memory file check found an issue.'],
      '请查看记忆状态，核对文件和子目录是否可读。', 'Open Memory status to check file and subdirectory access.');
  }
  if (overview?.loadFailures > 0) {
    return answer('warn', ['有记忆插件加载失败。', 'A memory extension failed to load.'],
      '在宿主扩展页查看失败详情。', 'Check the Extensions page in the host for details.');
  }
  if (overview?.pluginFailures > 0) {
    return answer('warn', ['记忆插件的调用或回执有失败信号。', 'Memory plugin logs contain failure signals.'],
      `观察到 ${formatCount(overview.pluginFailures)} 条失败信号，建议查看插件记录。`,
      `Observed ${formatCount(overview.pluginFailures)} failure signals. Review the plugin logs.`);
  }
  const signal = memoryRetrievalSignal(telemetry);
  if (!signal.enough) {
    return answer('unknown', ['检索样本不足，暂时无法判断召回效果。', 'Not enough retrieval data to assess recall.'],
      '文件可读或插件有调用，都无法证明写入和召回成功。',
      'Readable files or plugin calls alone cannot confirm successful writes or recall.');
  }
  const tool = telemetry?.triggers?.tool;
  const counts = isNum(tool?.hits) ? `${formatCount(tool.hits)}/${formatCount(tool.hitSamples ?? tool.total)} · ` : '';
  const rate = counts + formatPct(signal.rate);
  return answer(signal.lowHit ? 'warn' : 'ok',
    signal.lowHit
      ? ['检索命中率偏低，建议做隔离召回体测。', 'Retrieval hit rate is low. Try an isolated recall test.']
      : ['本次样本的检索命中率未低于提示线。', 'The sampled retrieval hit rate is above or at the alert threshold.'],
    `${tool ? '主动检索' : '综合检索'}命中率 ${rate}，提示线 35%。未测试写入。`,
    `${tool ? 'Active' : 'Overall'} retrieval hit rate: ${rate}. Alert threshold: 35%. Writes were not tested.`,
    signal.lowHit);
}

export function buildOperationalQa({ report = null, passive = null, runtimeStats = null, language = 'zh' } = {}) {
  const dimensions = report?.hardware?.dimensions ?? [];
  const dimension = (id) => dimensions.find((entry) => entry?.id === id) ?? null;
  const stability = dimension('stability');
  const latency = dimension('latency');
  const cache = dimension('cache');
  const memory = dimension('memory');
  const context = dimension('context');
  const usage = passive?.usage;
  const toolStatus = passive?.toolHealth?.status;
  const latencyKnown = isNum(latency?.score) && latency?.state === 'ok';
  const stabilityKnown = isNum(stability?.score) && stability?.state === 'ok';
  const stabilityBad = ['bad', 'warn'].includes(stability?.state);
  const latencyBad = ['bad', 'warn'].includes(latency?.state);
  const toolBad = toolStatus === 'high-failure-rate';
  const slowStatus = [stability?.state, latency?.state].includes('bad') ? 'bad'
    : stabilityBad || latencyBad || toolBad ? 'warn'
    : latencyKnown && stabilityKnown ? 'ok' : 'unknown';
  let response = ['耗时与调用样本还不够，暂时无法判断。', 'There are not enough timing or call samples yet.'];
  if (stabilityBad) response = [stability?.headline || '模型调用报错率偏高。', 'The observed model-call failure rate is elevated.'];
  else if (latencyBad) response = ['回复耗时偏长，请核对延迟记录。', 'Response times are elevated. Check the latency records.'];
  else if (toolBad) response = ['工具调用或回执中失败信号较多，建议复核原始记录。', 'Tool records frequently contain failure signals. Review the original logs.'];
  else if (latencyKnown && stabilityKnown) response = ['调用失败率和响应耗时均未触发提醒。', 'No alerts for call failure rate or latency.'];
  else if (stabilityKnown) response = ['调用失败率未触发提醒，耗时样本不足。', 'No failure-rate alert. Latency samples are insufficient.'];
  else if (latencyKnown) response = ['响应耗时未触发提醒，稳定性样本不足。', 'No latency alert. Stability samples are insufficient.'];
  const slow = item('slow', slowStatus, language,
    ['服务稳定和响应还顺吗？', 'Are service stability and latency healthy?'], response,
    [stabilityBad ? stability.suggestion : '', latency?.headline, toolBad ? passive.toolHealth.message : ''].filter(Boolean).join(' ')
      || '分别根据有效模型调用和带耗时的成功请求判断。',
    'Stability uses calls with known outcomes. Latency uses timed successful calls.',
    'deep-checkup', text(language, ['稳定性与延迟细节', 'Stability & latency details']));
  if (stability?.httpErrors) {
    slow.detail += language === 'en'
      ? ` Failed main-session request codes reported in logs (${stability.httpErrors}). HTTP responses do not identify the failure cause.`
      : ` 主会话日志记录的失败 HTTP 状态（${stability.httpErrors}），状态码本身不能确定故障根因。`;
  }
  const todayHigh = usage?.todayComparisons?.some(row => row?.state === 'higher');
  const highUsage = todayHigh || usage?.comparisons?.some(row => row?.state === 'higher');
  const comparable = highUsage || usage?.comparisons?.some(row => row?.state === 'within-reference');
  const cacheSamples = usage?.cacheKnown ?? usage?.requests ?? 0;
  const paired = Number.isInteger(usage?.cacheKnown);
  const sparse = cacheSamples < MIN_USAGE_SAMPLE && (paired || !isNum(cache?.cacheRate));
  const rate = paired ? (cacheSamples > 0 ? usage.cacheRate : null)
    : usage?.cacheRate ?? cache?.cacheRate;
  const knownRate = isNum(rate) && rate >= 0 && rate <= 1;
  const lowCache = knownRate ? !sparse && rate < 0.6 : !paired && ['warn', 'bad'].includes(cache?.state);
  const prefixChanged = cache?.prefixChanges > 0;
  const costStatus = highUsage || lowCache ? 'warn' : comparable ? 'ok' : 'unknown';
  const costAnswer = todayHigh
    ? ['今日部分模型和角色的单次平均用量达到历史参考的 1.5 倍或以上，全天结果待确认。', 'Today so far, usage per call in some model and role groups is at least 1.5× the historical baseline.']
    : highUsage
      ? ['部分同模型、同角色的单次用量达到历史参考的 1.5 倍或以上。', 'Usage per call reached at least 1.5× the historical baseline in some model and role groups.']
      : lowCache
        ? ['缓存命中率偏低，建议核对模型缓存支持和请求前缀。', 'Cache hit rate is low. Check model caching support and request prefixes.']
        : comparable
          ? ['可比较的单次用量未达到历史参考的 1.5 倍。', 'Usage per call stayed below 1.5× the baseline in comparable groups.']
          : ['历史样本不足，暂时无法判断用量变化。', 'There is too little history to assess changes in usage.'];
  const cost = item('cost', costStatus, language,
    ['这几天用量变高了吗？', 'Has usage increased recently?'], costAnswer,
    [
      knownRate ? `缓存命中率 ${formatPct(rate)}。` : '缓存命中率未知。',
      sparse && knownRate ? `仅 ${cacheSamples} 条配对记录，未达到 ${MIN_USAGE_SAMPLE} 条提示门槛。` : '',
      lowCache && prefixChanged ? '检测到前缀变化，原因待查。' : '',
      '用量变化不能直接推算账单。',
    ].join(''),
    [
      knownRate ? `Cache hit rate: ${formatPct(rate)}.` : 'Cache hit rate is unknown.',
      sparse && knownRate ? `Only ${cacheSamples} paired records. Alerts require ${MIN_USAGE_SAMPLE}.` : '',
      lowCache && prefixChanged ? 'The prefix changed. The cause is unknown.' : '',
      'Usage alone does not determine the bill.',
    ].filter(Boolean).join(' '), 'tokens', text(language, ['查看用量', 'View usage']));
  const memoryItem = memoryAnswer(passive?.memory, memory, language);
  const passiveContext = passive?.context;
  const configured = passiveContext?.configured;
  const p90 = passiveContext?.p90Input;
  const inputSamples = isNum(passiveContext?.inputSamples) ? passiveContext.inputSamples : 0;
  const nearCount = isNum(passiveContext?.samplesNearTarget) ? passiveContext.samplesNearTarget : 0;
  const pct = runtimeStats?.windowPct;
  const { status: fitStatus, exceeds, tightHeadroom, frequentNear: nearWarn, nearRatio, p90OverTarget } = assessContextFit(passiveContext);
  const prefixHeavy = promptLevel(pct, runtimeStats?.heavyPromptPct) === 'heavy';
  const configWarn = ['warn', 'bad'].includes(context?.state);
  const contextWarn = prefixHeavy || fitStatus === 'warn' || configWarn;
  const contextStatus = exceeds ? 'bad' : contextWarn ? 'warn' : 'ok';
  const contextAnswer = exceeds
    ? ['配置的上下文目标超出模型标称窗口。', 'The configured context target exceeds the model’s stated window.']
    : prefixHeavy
      ? ['常驻运行提示词占窗偏高，可按需精简大头模块。', 'Runtime prompts occupy a large share of the window; consider trimming heavy blocks.']
      : p90OverTarget
        ? ['历史输入 P90 超过当前配置目标，请结合模型和配置变化核对。', 'Historical P90 input exceeds the current target. Check model and configuration changes.']
        : nearWarn
          ? ['近期较多对话输入接近设定上限阈值。', 'Recent conversation inputs frequently approach the configured target.']
          : tightHeadroom
            ? ['配置目标超过模型窗口的九成，输出余量偏紧。', 'The target leaves less than 10% headroom in the model window.']
            : configWarn
              ? ['上下文配置触发提醒，建议核对目标和模型窗口。', 'Review the context target and model window.']
              : ['已核对的配置和历史输入样本处在舒适区，实时占用未知。', 'The target and historical input sample are within range. Live occupancy is unknown.'];
  const nearNoteZh = nearWarn && nearRatio !== null
    ? `近 ${formatCount(inputSamples)} 笔中有 ${formatCount(nearCount)} 笔接近阈值（${formatPct(nearRatio)}）。`
    : '';
  const nearNoteEn = nearWarn && nearRatio !== null
    ? `${formatCount(nearCount)}/${formatCount(inputSamples)} requests neared target (${formatPct(nearRatio)}).`
    : '';
  const contextDetailZh = [
    isNum(pct) ? `运行提示词约占标称窗口 ${formatPct(pct / 100)}。` : '',
    isNum(p90) ? `P90 输入参考：${formatCount(p90)} tokens${isNum(configured) && configured > 0 ? `（当前目标 ${formatCount(configured)}）` : ''}。` : '',
    passiveContext?.estimatedInputSamples > 0 ? `含 ${formatCount(passiveContext.estimatedInputSamples)} 条输入估算。` : '',
    nearNoteZh,
  ].filter(Boolean).join(' ') || context?.headline || '根据现有上下文数据判断。';
  const contextDetailEn = [
    isNum(pct) ? `Runtime prompt uses about ${formatPct(pct / 100)} of the stated window.` : '',
    isNum(p90) ? `P90 input reference: ${formatCount(p90)} tokens${isNum(configured) && configured > 0 ? ` (target ${formatCount(configured)})` : ''}.` : '',
    passiveContext?.estimatedInputSamples > 0 ? `Includes ${formatCount(passiveContext.estimatedInputSamples)} estimated inputs.` : '',
    nearNoteEn,
  ].filter(Boolean).join(' ') || context?.headline || 'Based on available context data.';
  const contextItem = fitStatus === 'unknown' && !contextWarn
    ? item('context', 'unknown', language, ['上下文设置合适吗？', 'Is the context setting appropriate?'], ['模型窗口、配置或输入样本不足，暂不能判断适配性。', 'Model window, target or input samples are missing.'], contextDetailZh, contextDetailEn, 'context-fit', text(language, ['上下文适配', 'Context fit']))
    : item('context', contextStatus, language, ['上下文设置合适吗？', 'Is the context setting appropriate?'], contextAnswer, contextDetailZh, contextDetailEn, 'context-fit', text(language, ['上下文适配', 'Context fit']));
  const items = [slow, cost, memoryItem, contextItem];
  const flagged = items.filter((entry) => ['bad', 'warn'].includes(entry.status));
  const state = items.every((entry) => entry.status === 'unknown') ? 'insufficient' : 'ready';
  const shortLabel = {
    slow: text(language, '稳定与响应', 'stability and latency'),
    cost: text(language, '用量与缓存', 'usage and caching'),
    memory: text(language, '记忆状态', 'memory status'),
    context: text(language, '上下文设置', 'context window'),
  };
  const headline = flagged.length
    ? text(language, `先看${flagged.slice(0, 2).map(entry => shortLabel[entry.id]).join('与')}：${flagged[0].answer}`,
      `Check ${flagged.slice(0, 2).map(entry => shortLabel[entry.id]).join(' and ')} first: ${flagged[0].answer}`)
    : state === 'insufficient'
      ? text(language, '运行样本不足，暂不能判断四项健康情况。', 'There is not enough runtime data to assess the four areas.')
      : items.some(entry => entry.status === 'unknown')
        ? text(language, '已检查的项目未见明显异常，部分项目样本不足。', 'No alerts in assessed areas. Some areas lack sufficient data.')
        : text(language, '四项基础检查均未触发提醒。', 'None of the four checks triggered an alert.');
  return { state, headline, items, limitations: text(language, '结论仅基于当前提供的诊断样本；缺失数据不代表正常。', 'Conclusions use only the supplied diagnostic samples; missing data does not imply normal operation.') };
}
