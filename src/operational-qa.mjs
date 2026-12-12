const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
export function formatPct(rate) {
  const percent = rate * 100;
  return `${percent > 0 && percent < 1 ? percent.toFixed(1) : Math.round(percent)}%`;
}
const countFormatter = new Intl.NumberFormat('en-US');
export function formatCount(value) {
  return countFormatter.format(value);
}
const stateOf = (dimension) => ['bad', 'warn'].includes(dimension?.state) ? dimension.state : 'ok';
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

export function buildOperationalQa({ report = null, passive = null, runtimeStats = null, dynamicExtensions = [], language = 'zh' } = {}) {
  const dimensions = report?.hardware?.dimensions ?? [];
  const dimension = (id) => dimensions.find((entry) => entry?.id === id) ?? null;
  const stability = dimension('stability');
  const latency = dimension('latency');
  const cache = dimension('cache');
  const memory = dimension('memory');
  const context = dimension('context');
  const usage = passive?.usage;
  const toolStatus = passive?.toolHealth?.status;
  const requests = isNum(usage?.requests) ? usage.requests : 0;
  const latencyKnown = latency?.score != null && latency?.state !== 'unknown';
  const stabilityKnown = stability?.score != null && stability?.state !== 'unknown';
  const stabilityBad = ['bad', 'warn'].includes(stability?.state);
  const toolBad = toolStatus === 'high-failure-rate';
  const slowStatus = stabilityBad
    ? stability.state
    : toolBad && stateOf(latency) === 'ok'
      ? 'warn'
      : stateOf(latency);
  const slow = !latencyKnown && !stabilityKnown && !toolBad
    ? item('slow', 'unknown', language, ['服务稳定和响应还顺吗？', 'Are service stability and latency healthy?'], ['耗时与调用样本还不够，暂时无法判断。', 'There are not enough call or timing samples to tell yet.'], latency?.headline ?? stability?.headline ?? '尚无可用稳定性或延迟证据。', latency?.headline ?? stability?.headline ?? 'No usable stability or latency evidence is available.')
    : item('slow', slowStatus, language,
      ['服务稳定和响应还顺吗？', 'Are service stability and latency healthy?'],
      stabilityBad
        ? [stability?.headline || '模型调用报错率偏高，影响实际响应体验。', 'Model-call failure rate is elevated and impacts reliability.']
        : toolBad
          ? ['工具调用失败和重试可能拖慢响应；请检查延迟细节。', 'Tool-call failures and retries may slow responses; review latency details.']
          : stateOf(latency) === 'ok'
            ? ['调用稳定且响应速度正常，未见明显拖慢。', 'Calls look stable and response latency is healthy.']
            : ['首字或完整回复耗时偏慢，可查看延迟细节。', 'First-token or full-reply latency is elevated; review latency details.'],
      [stabilityBad ? (stability?.suggestion ?? '') : '', latency?.headline ?? (toolStatus ? `工具健康状态：${toolStatus}` : '')].filter(Boolean).join(' ') || '已核查近期调用稳定与响应速度。',
      [stabilityBad ? 'Review failure trend by day or upstream model; aborted runs are excluded.' : '', latency?.headline ? `Latency: ${latency.headline}` : (toolStatus ? `Tool health: ${toolStatus}` : '')].filter(Boolean).join(' ') || 'Checked recent call stability and latency.',
      'deep-checkup', text(language, ['稳定性与延迟细节', 'Stability & latency details']));
  const comparisonHigh = usage?.comparisons?.some((comparison) => comparison?.state === 'higher');
  const rawLowCache = (usage?.cacheRate !== null && isNum(usage?.cacheRate) && usage.cacheRate < 0.6) || ['warn', 'bad'].includes(cache?.state);
  const costKnown = requests > 0 || cache?.score != null;
  const extensions = Array.isArray(dynamicExtensions) ? dynamicExtensions
    .filter((name) => typeof name === 'string')
    .map((name) => name.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, 80))
    .filter(Boolean).slice(0, 20) : [];
  const prefixChanges = cache?.evidence?.some((entry) => entry.label === '前缀哈希变化' && parseFloat(entry.value) > 0);
  const explainedPrefixChurn = Boolean(rawLowCache && !comparisonHigh && (extensions.length > 0 || prefixChanges));
  const lowCacheWarn = rawLowCache && !explainedPrefixChurn;
  const prefixHint = rawLowCache && (extensions.length > 0 || prefixChanges)
    ? text(language, '多个扩展实时刷新开头内容会降低前缀缓存命中，属正常预期，并非配置出错；目前单次均耗也未见异常暴涨。', 'Likely caused by extensions refreshing the prompt prefix, which is expected rather than a broken setup; average cost per request stays steady.') : '';
  const cost = !costKnown
    ? item('cost', 'unknown', language, ['这几天变贵了吗？', 'Has usage become more expensive?'], ['用量样本还不够，暂时无法判断。', 'There is not enough usage data to tell yet.'], '没有有效用量或缓存维度数据。', 'No valid usage or cache-dimension data is available.')
    : item('cost', comparisonHigh || lowCacheWarn ? 'warn' : 'ok', language, ['这几天变贵了吗？', 'Has usage become more expensive?'],
      lowCacheWarn
        ? ['这几天输入费用偏高，主要是缓存命中率偏低。', 'Input cost ran higher these days, mainly due to low cache hit rate.']
        : comparisonHigh
          ? ['单次平均消耗高出历史参考至少 1.5 倍。', 'Average consumption per request is at least 1.5× the historical reference.']
          : explainedPrefixChurn
            ? ['缓存命中偏低属多扩展动态刷新所致，目前费用暂稳。', 'Lower cache hit rate reflects live extension prefix refreshes; overall cost remains steady.']
            : ['暂未发现明显费用异常。', 'No clear cost issue is indicated.'],
      (usage?.cacheRate != null ? `缓存命中率 ${formatPct(usage.cacheRate)}。` : usage?.worldReported ?? '费用参考来自已有用量统计。') + prefixHint, (usage?.cacheRate != null ? `Cache hit rate: ${formatPct(usage.cacheRate)}.` : 'Based on available usage statistics.') + (prefixHint ? ` ${prefixHint}` : ''), 'tokens', text(language, ['查看用量', 'View usage']));
  const overview = passive?.memory?.overview;
  const telemetry = passive?.memory?.telemetry;
  let memoryItem;
  if (overview?.workspace?.readable === false) memoryItem = item('memory', 'bad', language, ['好像记不住事？', 'Does memory seem unreliable?'], ['本地工作区记忆目录未就绪。', 'The local workspace memory directory is not ready.'], '请检查记忆目录可读性与配置。', 'Check memory-directory access and configuration.', 'memory-coverage', text(language, ['记忆状态', 'Memory status']));
  else if (telemetry?.triggers) {
    const tool = telemetry.triggers.tool;
    const privateAuto = telemetry.triggers.privateAuto;
    const lowHit = tool?.total >= 3 && isNum(tool.hitRate) && tool.hitRate < 0.35;
    const active = (tool?.hits ?? 0) > 0 || (privateAuto?.injected ?? 0) > 0 || (overview?.pluginCalls ?? 0) > 0 || (telemetry.entriesRecent ?? 0) > 0;
    const status = lowHit ? 'warn' : active ? 'ok' : 'unknown';
    memoryItem = item('memory', status, language,
      ['好像记不住事？', 'Does memory seem unreliable?'],
      lowHit ? ['主动检索命中偏低，建议做隔离召回体测。', 'Active retrieval has a low hit rate; run an isolated recall test.']
        : active ? ['记忆写入与检索管道正常。', 'Memory writing and retrieval pipelines are working.']
          : ['尚无检索命中或条目写入证据，暂时无法判断。', 'No retrieval hits or memory writes are available to assess yet.'],
      `主动检索 ${formatCount(tool?.hits ?? 0)}/${formatCount(tool?.total ?? 0)} 命中 · 私聊/自动实注入 ${formatCount(privateAuto?.injected ?? 0)} 次；群聊背景扫描不计入好坏。`,
      `Active retrieval: ${formatCount(tool?.hits ?? 0)}/${formatCount(tool?.total ?? 0)} hits; private/automatic injections: ${formatCount(privateAuto?.injected ?? 0)}. Group background scans do not affect this assessment.`,
      lowHit ? 'deep-checkup' : 'memory-coverage', text(language, lowHit ? ['隔离召回体测', 'Isolated recall test'] : ['记忆状态', 'Memory status']));
  }
  else if (memory?.score == null && !overview && !telemetry) memoryItem = item('memory', 'unknown', language, ['好像记不住事？', 'Does memory seem unreliable?'], ['记忆诊断数据还不够，暂时无法判断。', 'There is not enough memory-diagnostic data to tell yet.'], '尚无记忆维度、概览或遥测数据。', 'No memory dimension, overview, or telemetry is available.');
  else {
    const lowHit = isNum(telemetry?.hitRate) && telemetry.hitRate < 0.35;
    const memoryWarn = lowHit || ['warn', 'bad'].includes(memory?.state);
    memoryItem = item('memory', memoryWarn ? 'warn' : 'ok', language, ['好像记不住事？', 'Does memory seem unreliable?'], memoryWarn ? [lowHit ? '记忆已录入但命中率偏低；建议做隔离召回体测。' : '记忆或提示词空间存在压力；建议做隔离召回体测。', lowHit ? 'Memory is recorded, but retrieval is low; run an isolated recall test.' : 'Memory or prompt space is under pressure; run an isolated recall test.'] : ['本地记忆与插件读写未见异常。', 'Local memory and plugin read/write show no clear issue.'], lowHit ? `命中率 ${formatPct(telemetry.hitRate)}。` : memory?.headline ?? '根据现有记忆诊断信息判断。', lowHit ? `Hit rate: ${formatPct(telemetry.hitRate)}.` : memory?.headline ?? 'Based on available memory diagnostics.', memoryWarn ? 'deep-checkup' : 'memory-coverage', text(language, memoryWarn ? ['隔离召回体测', 'Isolated recall test'] : ['记忆状态', 'Memory status']));
  }
  const passiveContext = passive?.context;
  const configured = passiveContext?.configured;
  const modelWindow = passiveContext?.modelWindow;
  const p90 = passiveContext?.p90Input;
  const inputSamples = isNum(passiveContext?.inputSamples) ? passiveContext.inputSamples : 0;
  const nearCount = isNum(passiveContext?.samplesNearTarget) ? passiveContext.samplesNearTarget : 0;
  const pct = runtimeStats?.windowPct;
  const hasRuntimeTok = isNum(runtimeStats?.totalEstTokens) && runtimeStats.totalEstTokens > 0;
  const contextKnown = hasRuntimeTok || isNum(p90) || context?.score != null;
  const exceeds = isNum(configured) && configured > 0 && isNum(modelWindow) && modelWindow > 0 && configured > modelWindow;
  const prefixHeavy = isNum(pct) && pct >= 18;
  const nearRatio = inputSamples > 0 ? nearCount / inputSamples : 0;
  const p90Near = isNum(configured) && configured > 0 && isNum(p90) && p90 >= configured * 0.85;
  const nearWarn = inputSamples >= 5 ? (nearRatio >= 0.15 || p90Near) : nearCount > 0;
  const configWarn = ['warn', 'bad'].includes(context?.state);
  const contextWarn = prefixHeavy || nearWarn || configWarn;
  const contextStatus = exceeds ? 'bad' : contextWarn ? 'warn' : 'ok';
  const contextAnswer = exceeds
    ? ['配置的上下文目标超出模型标称窗口。', 'The configured context target exceeds the model’s stated window.']
    : prefixHeavy
      ? ['常驻运行提示词占窗偏高，可按需精简大头模块。', 'Runtime prompts occupy a large share of the window; consider trimming heavy blocks.']
      : nearWarn
        ? ['近期较多对话输入接近设定上限阈值。', 'Recent conversation inputs frequently approach the configured target.']
        : configWarn
          ? ['上下文参数还有调优空间，当前占用不高。', 'Context parameters have room for tuning while current occupancy stays low.']
          : ['当前上下文设置合理，占用处在舒适区。', 'Context settings look balanced and usage stays comfortable.'];
  const nearNoteZh = nearWarn && inputSamples > 0
    ? `近 ${formatCount(inputSamples)} 笔中有 ${formatCount(nearCount)} 笔接近阈值（${formatPct(nearRatio)}）。`
    : '';
  const nearNoteEn = nearWarn && inputSamples > 0
    ? `${formatCount(nearCount)}/${formatCount(inputSamples)} requests neared target (${formatPct(nearRatio)}).`
    : '';
  const contextDetailZh = [
    isNum(pct) ? `运行提示词约占标称窗口 ${formatPct(pct / 100)}。` : '',
    isNum(p90) ? `P90 输入参考：${formatCount(p90)} tokens${isNum(configured) && configured > 0 ? `（上限 ${formatCount(configured)}）` : ''}。` : '',
    nearNoteZh,
  ].filter(Boolean).join(' ') || context?.headline || '根据现有上下文数据判断。';
  const contextDetailEn = [
    isNum(pct) ? `Runtime prompt uses about ${formatPct(pct / 100)} of the stated window.` : '',
    isNum(p90) ? `P90 input reference: ${formatCount(p90)} tokens${isNum(configured) && configured > 0 ? ` (target ${formatCount(configured)})` : ''}.` : '',
    nearNoteEn,
  ].filter(Boolean).join(' ') || context?.headline || 'Based on available context data.';
  const contextItem = !contextKnown && !exceeds
    ? item('context', 'unknown', language, ['上下文设置合适吗？', 'Is the context setting appropriate?'], ['上下文使用样本还不够，暂时无法判断。', 'There is not enough context-usage data to tell yet.'], '缺少运行体量、P90 或上下文维度数据。', 'Runtime size, P90, and context-dimension data are unavailable.')
    : item('context', contextStatus, language, ['上下文设置合适吗？', 'Is the context setting appropriate?'], contextAnswer, contextDetailZh, contextDetailEn, 'context-fit', text(language, ['上下文适配', 'Context fit']));
  const items = [slow, cost, memoryItem, contextItem];
  const flagged = items.filter((entry) => ['bad', 'warn'].includes(entry.status));
  const state = items.every((entry) => entry.status === 'unknown') ? 'insufficient' : 'ready';
  const shortLabel = {
    slow: text(language, '稳定与响应', 'stability and latency'),
    cost: text(language, '近期花费', 'usage cost'),
    memory: text(language, '记忆召回', 'memory recall'),
    context: text(language, '上下文设置', 'context window'),
  };
  const headline = flagged.length ? text(language, `先看${flagged.slice(0, 2).map((entry) => shortLabel[entry.id] ?? entry.id).join('与')}：${flagged[0].answer}`, `Check ${flagged.slice(0, 2).map((entry) => shortLabel[entry.id] ?? entry.id).join(' and ')} first: ${flagged[0].answer}`) : state === 'insufficient' ? text(language, '运行样本不足，暂不能判断四项健康情况。', 'There is not enough runtime data to assess the four areas.') : text(language, '四项基础运行指标都在舒适区。', 'All four baseline operational indicators are in a comfortable range.');
  return { state, headline, items, limitations: text(language, '结论仅基于当前提供的诊断样本；缺失数据不代表正常。', 'Conclusions use only the supplied diagnostic samples; missing data does not imply normal operation.') };
}
