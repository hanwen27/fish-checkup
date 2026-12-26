import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectAll } from '../src/collect.mjs';
import { collectMentalOverview } from '../src/mental-checkup.mjs';
import { buildFishWatch } from '../src/fish-watch.mjs';
import { mainRequest } from '../src/usage-metrics.mjs';

const now = Date.UTC(2026, 10, 30, 12);
const day = 86400000;
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fish-watch-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('missing evidence produces no gauge, imitation zero or unsupported verdict', (t) => {
  const mentalOverview = collectMentalOverview({ workspaceDir: fixture(t), snapshot: {} });
  const watch = buildFishWatch({ mentalOverview, now });
  for (const key of ['moodEase', 'ruleEase', 'closeness', 'moodAvg', 'ruleHits']) {
    assert.equal(watch.gauges[key], null, key);
  }
  for (const key of ['quietTurns', 'topBucket', 'topBucketLabel', 'topShare', 'nightShare']) {
    assert.equal(watch.habits[key], null, key);
  }
  assert.ok(watch.habits.rhythmBars.every((bar) => bar.pct === null));
  assert.doesNotMatch(watch.gauges.verdict + watch.weeklyReportText, /心境平稳|整体心境很舒展|作息节律整体平稳/);
  assert.equal(mentalOverview.rules.hardConstraints, null);
  assert.equal(mentalOverview.rhythm.moodAvg, null);
});

test('real zeroes are distinguishable from missing mood, rule and quiet-turn evidence', (t) => {
  const snapshot = { memory: { emotions: { count: 2, meanValence: 0 } },
    activity: { turns: { totalRounds: 2, silentRounds: 0 } } };
  const runtimePrompts = { prompts: [{ key: 'constitution', title: 'Rules', content: 'Be concise.' }] };
  const mentalOverview = collectMentalOverview({ workspaceDir: fixture(t), snapshot, runtimePrompts });
  const watch = buildFishWatch({ mentalOverview, snapshot, now });
  assert.equal(watch.gauges.ruleHits, 0);
  assert.equal(watch.gauges.moodAvg, 0);
  assert.equal(watch.habits.quietTurns, 0);
  assert.ok(Number.isFinite(watch.gauges.ruleEase) && Number.isFinite(watch.gauges.moodEase));
  const missing = buildFishWatch({
    mentalOverview: { rules: { hardConstraints: null }, rhythm: { moodAvg: null } },
    snapshot: { activity: { turns: { totalRounds: 0, silentRounds: 0 } } }, now,
  });
  assert.equal(missing.gauges.ruleEase, null);
  assert.equal(missing.gauges.moodEase, null);
  assert.equal(missing.habits.quietTurns, null);
});

test('main request window follows configuration and usage records never imply silent rounds', () => {
  const snapshot = { sampleDays: 7, usage: { records: [
    { ts: now, role: 'main', finishReason: 'end_turn', endTurn: true },
    { ts: now, role: 'main', purpose: 'diagnostic' },
    { ts: now, role: 'main', purpose: 'probe' },
    { ts: now, role: 'main', sessionId: 'worlds.fixture' },
    { ts: now, role: 'main', world: 'fixture' },
    { ts: now, role: 'main', run: 'worlds.legacy' },
    { ts: now, role: 'main', outcome: 'discarded' },
    { ts: now, role: 'fork' },
    { ts: now - 8 * day, role: 'main' },
    { ts: now + day, role: 'main' },
  ] } };
  const selected = snapshot.usage.records.filter(row => mainRequest(row, row.sessionId === 'main') && row.outcome !== 'discarded' && Number.isFinite(row.ts) && row.ts <= now && row.ts >= now - 6 * day);
  assert.equal(selected.length, 1);

  const watch = buildFishWatch({ snapshot, now });
  assert.equal(watch.scope.sampleDays, 7);
  assert.equal(watch.habits.sampleCount, 1);
  assert.equal(watch.habits.quietTurns, null);
  assert.doesNotMatch(watch.habits.fact + watch.weeklyReportText + watch.scope.note, /30 天/);
});

test('summary uses the two document windows and excludes future and empty notes', (t) => {
  const workspaceDir = fixture(t);
  mkdirSync(join(workspaceDir, 'notes'));
  for (const [date, text] of [['2026-11-02', '代码'], ['2026-11-28', '写代码。'], ['2026-11-29', ''], ['2026-12-31', '写代码写代码']]) {
    writeFileSync(join(workspaceDir, 'notes', date + '.md'), text);
  }
  for (const language of ['zh', 'en']) {
    const watch = buildFishWatch({ workspaceDir, language, now });
    assert.equal(watch.monthComparison.recentDocs, 1);
    assert.equal(watch.monthComparison.olderDocs, 1);
    assert.equal(watch.monthComparison.deltaPct, 100);
    assert.equal(watch.favorites[0].recentHits, 1);
    assert.match(watch.monthComparison.summaryFact, /15–45/);
    assert.doesNotMatch(watch.weeklyReportText, /本周|上月|Weekly|last month/);
  }
});

test('COO v2 requests, tool rounds, emotions and rule hits flow into a single profile', (t) => {
  const dir = fixture(t);
  const jsonl = (path, rows) => writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const ts = new Date(now - day).toISOString();
  const run = 'r-20261129-120000-abc';
  const main = { run, role: 'main', ts };
  const attempt = { outcome: 'completed', startedAt: ts, meters: { input: 100, output: 10 } };
  jsonl(join(dir, 'usage.jsonl'), [
    { ...main, version: 2, attempt },
    { ...main, version: 2, attempt: { ...attempt, purpose: 'diagnostic' } },
  ]);
  mkdirSync(join(dir, 'runs', run), { recursive: true });
  jsonl(join(dir, 'runs', run, 'toolcalls.jsonl'), [
    { ...main, round: 1, tool: 'end_turn' }, { ...main, round: 1, tool: 'end_turn' },
    { ...main, round: 2, tool: 'end_turn' }, { ...main, round: 2, mod: 'console', tool: 'console_send' },
    { ...main, round: 3, tool: 'end_turn', failed: true },
  ]);
  jsonl(join(dir, 'emotions.jsonl'), [
    { at: ts, valence: -0.8, arousal: 0.3 }, { at: ts, valence: -0.2, arousal: 0.3 },
    { at: new Date(now - 20 * day).toISOString(), valence: 1, arousal: 0.6 },
  ]);
  const content = Array.from({ length: 8 }, (_, i) => `不要做第${i}件事，最多 2 次。`).join('\n');
  writeFileSync(join(dir, 'CONSTITUTION.md'), content);
  const runtimePrompts = { prompts: [{ key: 'constitution', title: 'Rules', content }] };
  const snapshot = collectAll({ botDir: dir, dataDir: dir, memoryDir: dir, now: new Date(now), sampleDays: 7 });
  const mentalOverview = collectMentalOverview({ workspaceDir: dir, snapshot, runtimePrompts });
  const watch = buildFishWatch({ workspaceDir: dir, mentalOverview, snapshot, now });
  assert.equal(mentalOverview.rules.hardConstraints, 16);
  assert.equal(mentalOverview.rhythm.moodAvg, -0.5);
  assert.equal(watch.gauges.ruleHits, 16);
  assert.equal(watch.gauges.moodAvg, -0.5);
  assert.equal(watch.scope.moodSamples, 2);
  assert.equal(watch.scope.moodDays, 14);
  assert.equal(watch.scope.activityDays, 14);
  assert.equal(watch.habits.sampleCount, 1);
  assert.equal(watch.habits.quietTurns, 1);
  assert.doesNotMatch(watch.gauges.verdict, /心境平稳|整体心境很舒展/);
});
