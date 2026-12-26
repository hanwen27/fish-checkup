// Self-contained so the browser bundle and the local quick check use the same rules.
export function assessContextFit(context) {
  const { configured, modelWindow, inputSamples, samplesNearTarget, p90Input } = context ?? {};
  const target = Number.isFinite(configured) && configured > 0;
  const windowKnown = Number.isFinite(modelWindow) && modelWindow > 0;
  const comparable = target && windowKnown;
  const enough = Number.isSafeInteger(inputSamples) && inputSamples >= 5
    && Number.isFinite(p90Input) && p90Input >= 0;
  const exceeds = comparable && configured > modelWindow;
  const tightHeadroom = comparable && !exceeds && configured > modelWindow * 0.9;
  const nearRatio = enough && target && Number.isSafeInteger(samplesNearTarget)
    && samplesNearTarget >= 0 && samplesNearTarget <= inputSamples ? samplesNearTarget / inputSamples : null;
  const p90OverTarget = enough && target && p90Input > configured;
  const frequentNear = enough && target && (nearRatio >= 0.15 || p90Input >= configured * 0.85);
  const status = exceeds ? 'bad' : tightHeadroom || frequentNear ? 'warn'
    : comparable && enough ? 'ok' : 'unknown';
  return { status, exceeds, tightHeadroom, frequentNear, nearRatio, enough, p90OverTarget };
}
