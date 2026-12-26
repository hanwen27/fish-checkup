// Use the same percentage shown on screen for every prompt-load decision.
export const DEFAULT_HEAVY_PROMPT_PCT = 15;
export function promptThreshold(value) {
  const pct = typeof value === 'string' ? Number(value.trim()) : value;
  return Number.isInteger(pct) && pct >= 8 && pct <= 60 ? pct : DEFAULT_HEAVY_PROMPT_PCT;
}

export function promptLevel(windowPct, threshold) {
  if (!Number.isFinite(windowPct) || windowPct < 0) return 'unknown';
  if (windowPct >= promptThreshold(threshold)) return 'heavy';
  return windowPct >= 10 ? 'moderate' : 'light';
}
