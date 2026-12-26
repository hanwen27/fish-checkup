import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readUsage, readMemory } from '../src/collect.mjs';
import { collectPassiveDiagnostics, buildExtensionDiagnosis, buildMemoryReport, memoryRetrievalSignal, passiveReportText, readBoundedJsonl } from '../src/passive-diagnostics.mjs';
import { buildOperationalQa } from '../src/operational-qa.mjs';
import { cacheHealth } from '../src/hardware.mjs';
import { buildFishWatch } from '../src/fish-watch.mjs';
import { makePassivePanel } from '../src/passive-webui.mjs';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';

const now = new Date('2026-12-24T12:00:00Z');
const ts = now.toISOString();
const temp = t => {
  const dir = mkdtempSync(join(tmpdir(), 'checkup-parity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const jsonl = (file, rows) => writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const passive = dataDir => collectPassiveDiagnostics({ dataDir, now: +now, snapshot: {}, timezone: 'Asia/Shanghai' });

test('seven rolling days can cross eight dates without inventing an eighth day or measured cache', async t => {
  const dir = temp(t);
  const rows = Array.from({ length: 8 }, (_, day) => ({
    ts: new Date(+now - day * 86400000).toISOString(), sessionId: 'worlds.example',
    attempt: { outcome: 'completed', meters: { input: 100, output: 2, cachedInput: 0, native: { estimated: true } } },
  }));
  jsonl(join(dir, 'usage.jsonl'), rows);
  const report = passive(dir);
  assert.equal(report.usage.days.length, 8);
  const previous = globalThis.document;
  globalThis.document = new FakeDocument();
  const ctx = makeCtx();
  t.after(() => {
    ctx._abort();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  ctx.invoke = async () => ({ ok: true, report });
  await makePassivePanel('tokens').mount(ctx);
  const text = ctx.root.textContent;
  assert.match(text, /Token 消耗总览 · 近 7 天/);
  assert.match(text, /配对缓存命中 未知/);
  assert.match(text, /816 含估算/);
  assert.doesNotMatch(text, /计量完整|816 实报|近 8 天|命中 0\.0%|NaN|undefined/);
  assert.match(passiveReportText(report), /配对缓存命中率 未知/);
});

test('local estimates keep token volumes but cannot establish a cache rate or penalty', t => {
  const dir = temp(t);
  const rows = Array.from({ length: 50 }, (_, i) => ({
    version: 2, ts, role: 'main', recordId: 'r' + i, cacheHitTokens: 0,
    attempt: { outcome: 'completed', meters: { input: 100, output: 5, cachedInput: 0,
      native: { estimated: true, source: 'robin-local-estimate', cachedContentTokenCount: 0 } } },
  }));
  jsonl(join(dir, 'usage.jsonl'), rows);
  const p = passive(dir);
  const cache = cacheHealth(readUsage(dir, { now }));
  assert.equal(cache.score, null);
  assert.match(cache.headline, /估算/);
  assert.equal(p.usage.estimatedRecords, 50);
  assert.equal(p.usage.knownTotal, 5250);
  assert.equal(p.usage.cacheKnown, 0);
  assert.equal(p.usage.cacheRate, null);
  assert.equal(p.usage.days[0].cacheRate, null);
  assert.equal(p.usage.uncachedPaired, null);
  assert.match(p.context.summary, /估算/);
  assert.match(passiveReportText(p), /50 条.*估算/);
  assert.equal(buildOperationalQa({ report: { hardware: { dimensions: [cache] } }, passive: p }).items[1].status, 'unknown');
});

test('real zero, missing and estimated meters remain distinct in mixed batches', t => {
  const dir = temp(t);
  const row = (input, cachedInput, native, output = 1) => ({
    ts, role: 'main', attempt: { outcome: input === null ? 'failed' : 'completed', meters: { input, output, cachedInput, native } },
  });
  const rows = [
    row(1000, 0, { source: 'robin-local-estimate' }),
    row(500, 200, { estimated: true }),
    row(100, 0, { estimated: false }), row(100, 80), row(100, null),
    row(null, null, undefined, null),
  ];
  jsonl(join(dir, 'usage.jsonl'), rows);
  const u = passive(dir).usage;
  assert.equal(u.estimatedRecords, 2);
  assert.equal(u.cacheKnown, 2);
  assert.equal(u.cacheComparableInput, 200);
  assert.equal(u.cacheRate, 0.4);
  assert.equal(u.failedKnown, null);
  assert.equal(u.failedIncomplete, 1);
  assert.deepEqual(readUsage(dir, { now }).records.map(r => r.cachedInput), [null, null, 0, 80, null, null]);
  jsonl(join(dir, 'usage.jsonl'), [row(100, 0), row(null, null, undefined, 0)]);
  assert.equal(passive(dir).usage.cacheRate, 0);
  assert.equal(passive(dir).usage.failedKnown, 0);
});

test('legacy retrievals remain unclassified and retain aggregate evidence', t => {
  const dir = temp(t);
  jsonl(join(dir, 'retrieve.jsonl'), Array.from({ length: 10 }, (_, i) => ({ at: ts, hits: i < 2 ? ['hit'] : [] })));
  const memory = readMemory(dir, { now });
  const telemetry = buildMemoryReport({ memory }).telemetry;
  assert.equal(telemetry.triggers, null);
  assert.deepEqual(memoryRetrievalSignal(telemetry), { source: 'aggregate', rate: .2, enough: true, lowHit: true });
});

test('stability is not a video memory identifier', () => {
  const check = id => buildExtensionDiagnosis({ inventory: { status: 'ready',
    rows: [id, 'coo-memory'].map(k => ({ id: k, name: k, enabled: true })) } })
    .conflicts.some(w => w.code === 'multiple-memory-plugins');
  assert.equal(check('memory-stability'), true);
  assert.equal(check('bilibili-memory'), false);
});

test('seven calendar days exclude the eighth date and respect the deployment time zone', () => {
  const at = Date.parse('2026-12-24T17:30:00Z');
  const records = Array.from({ length: 8 }, (_, n) => ({ ts: at - n * 86400000, role: 'main' }));
  const result = buildFishWatch({ snapshot: { sampleDays: 7, usage: { records } }, now: at, timezone: 'Pacific/Honolulu' });
  assert.equal(result.habits.activeDays, 7);
  assert.equal(result.habits.sampleCount, 7);
  assert.equal(result.habits.buckets.morning, 7);
});

test('mood chart and trend use the same daily means, including the first high-volume day', t => {
  const dir = temp(t);
  jsonl(join(dir, 'emotions.jsonl'), Array.from({ length: 28 }, (_, i) => ({
    at: new Date(+now - (i < 14 ? 86400000 : 0) - (28 - i) * 1000).toISOString(),
    valence: i < 14 ? -1 : (28 - i) / 20, arousal: .5,
  })));
  const v = readMemory(dir, { now, timezone: 'Asia/Shanghai' }).emotions;
  assert.equal(v.count, 28);
  assert.deepEqual(v.dailyPoints, [-1, .38]);
  assert.equal(v.trend, v.dailyPoints[1] - v.dailyPoints[0]);
});

test('tool count covers long runs and includes quiet plugins beyond the ranking', t => {
  const dir = temp(t);
  const run = join(dir, 'runs', 'one');
  mkdirSync(run, { recursive: true });
  jsonl(join(run, 'toolcalls.jsonl'), Array.from({ length: 1300 }, (_, index) => ({
    ts, mod: 'mod-' + index % 32, chars: index, failed: index < 15, ignored: 'x'.repeat(320),
  })));
  const report = passive(dir);
  assert.equal(report.toolHealth.totalCalls, 1300);
  assert.equal(report.toolHealth.totalFailures, 15);
  assert.equal(report.activity.limited, false);
  assert.match(passiveReportText(report), /1300 次.*15 次/);
});

test('a byte boundary on the first byte of a complete line does not drop it', t => {
  const file = join(temp(t), 'tail.jsonl');
  const line = JSON.stringify({ ts, chars: 9 }) + '\n';
  writeFileSync(file, '{}\n' + line);
  assert.equal(readBoundedJsonl(file, { bytes: Buffer.byteLength(line) }).rows.length, 1);
});

test('usage sampling shares meter validity, attempt identity and top-level outcomes', t => {
  const dir = temp(t);
  const rows = Array.from({ length: 50 }, (_, i) => ({
    ts, recordId: 'r' + i, outcome: 'completed', cacheHitTokens: 0,
    attempt: { id: 'a' + i, meters: { input: 100, output: 3 } },
  }));
  rows.push(rows[0], { ...rows[0], recordId: 'retry' },
    { ts, outcome: 'discarded', promptTokens: 0, completionTokens: 0, attempt: { meters: { input: null, output: null } } });
  jsonl(join(dir, 'usage.jsonl'), rows);
  const usage = readUsage(dir, { now });
  const p = passive(dir);
  assert.equal(usage.records.length, p.usage.requests);
  assert.equal(usage.records.length, 51);
  assert.equal(usage.records.at(-1).outcome, 'discarded');
  assert.equal(usage.records.at(-1).input, null);
  assert.equal(usage.records.at(-1).output, null);
  assert.equal(cacheHealth(usage).score, null);
  assert.equal(p.usage.cacheKnown, 0);
  const report = { hardware: { dimensions: [{ id: 'cache', state: 'bad', cacheRate: 0 }] } };
  for (const known of [0, 1]) {
    const passive = { usage: { requests: 50, cacheKnown: known, cacheRate: known ? 0 : null } };
    const qa = buildOperationalQa({ report, passive }).items[1];
    assert.equal(qa.status, 'unknown');
  }
});
