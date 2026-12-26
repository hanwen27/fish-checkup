export const MIN_USAGE_SAMPLE = 50;

const meter = v => Number.isFinite(v) && v >= 0 ? v : null;

export function httpStatus(value) {
  const code = typeof value === 'string' && /^[1-5]\d{2}$/.test(value) ? Number(value) : value;
  return Number.isInteger(code) && code >= 100 && code <= 599 ? code : null;
}

// A response code alone cannot establish success. A 200 may still end in a
// failed stream. Explicit aborts and discarded responses stay separate.
export function usageResult(row) {
  const status = httpStatus(row.attempt?.status) ?? httpStatus(row.status);
  const value = row.attempt?.outcome || row.outcome || '';
  const outcome = ['canceled', 'cancelled'].includes(value) ? 'aborted' : value;
  return { status, outcome: status >= 400 && !['discarded', 'aborted'].includes(outcome) ? 'failed' : outcome };
}

// The host writes compatibility zeros even when a v2 attempt has no meters.
export function usageMeters(row) {
  const m = row.attempt?.meters;
  const legacy = !Object.hasOwn(row.attempt ?? {}, 'meters') && row.version !== 2;
  const input = meter(legacy ? row.promptTokens : m?.input);
  const output = meter(legacy ? row.completionTokens : m?.output);
  // Robin's local estimator fills cachedInput with a synthetic zero. Keep
  // estimates for volume, but only form cache pairs from measured tokens.
  const estimated = m?.native?.estimated === true || m?.native?.source === 'robin-local-estimate' || m?.estimated === true || m?.source === 'robin-local-estimate';
  const hit = estimated ? null : meter(legacy ? row.cacheHitTokens : m?.cachedInput);
  const cached = hit !== null && (input === null || hit <= input) ? hit : null;
  return { input, output, cached, estimated, reasoning: meter(legacy ? row.reasoningTokens : m?.reasoning) };
}

export function duplicateUsage(row, seen) {
  const keys = [];
  if (typeof row.recordId === 'string' && row.recordId) keys.push('r:' + row.recordId);
  if (typeof row.attempt?.id === 'string' && row.attempt.id) keys.push('a:' + row.attempt.id);
  const duplicate = keys.some(key => seen.has(key));
  for (const key of keys) seen.add(key);
  return duplicate;
}

const MODEL_OUTCOMES = new Set(['completed', 'failed', 'aborted']);
const NON_MODEL_PURPOSES = new Set(['diagnostic', 'probe']);

// Some legacy records carry the session in run. Only an explicit worlds.<id>
// session is enough to assign tokens to a particular extension in the UI.
export function isWorldRequest(record) {
  const session = record.sessionId || record.session || record.run;
  return Boolean(record.world || record.worldRequest) || String(session ?? '').startsWith('worlds.');
}

export function mainRequest(record, allowLegacy = false) {
  return (record.role === 'main' || (allowLegacy && !record.role)) && !isWorldRequest(record)
    && !NON_MODEL_PURPOSES.has(String(record.purpose).toLowerCase());
}

export function modelCallRecords(usage) {
  return (usage?.records ?? []).filter((record) =>
    mainRequest(record, true)
    && MODEL_OUTCOMES.has(record.outcome));
}
