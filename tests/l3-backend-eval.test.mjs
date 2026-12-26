import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stability, latency, contextConfig, summarize } from '../src/hardware.mjs';
import { readBoundedJsonl, normalizeUsage, buildTokenReport, buildContextReport, buildExtensionDiagnosis } from '../src/passive-diagnostics.mjs';
import { redactSensitiveText, collectMentalOverview, buildMentalPack } from '../src/mental-checkup.mjs';
import { buildFishWatch } from '../src/fish-watch.mjs';

const now = Date.now();
const dayMs = 86400000;

test('L3-HW-01: all-aborted calls yield unknown stability; mixed aborts excluded from failure denominator', () => {
  const onlyAborts = Array.from({ length: 60 }, (_, i) => ({
    ts: now - i * 60000, role: 'main', purpose: 'chat', outcome: 'aborted', elapsedMs: 200,
  }));
  const resOnly = stability({ ok: true, records: onlyAborts });
  assert.equal(resOnly.state, 'unknown');
  assert.equal(resOnly.score, null);

  const mixed = [
    ...Array.from({ length: 50 }, (_, i) => ({ ts: now - i * 60000, role: 'main', purpose: 'chat', outcome: 'aborted', elapsedMs: 100 })),
    ...Array.from({ length: 42 }, (_, i) => ({ ts: now - (i + 50) * 60000, role: 'main', purpose: 'chat', outcome: 'completed', elapsedMs: 500 })),
    ...Array.from({ length: 28 }, (_, i) => ({ ts: now - (i + 92) * 60000, role: 'main', purpose: 'chat', outcome: 'failed', elapsedMs: 800 })),
  ];
  const resMixed = stability({ ok: true, records: mixed });
  assert.notEqual(resMixed.state, 'unknown');
  assert.ok(resMixed.evidence.some((e) => e.label === '主动/中途打断' && e.value === '50'));
});

test('L3-HW-02: negative/NaN durations and zero-window config never produce NaN or crash', () => {
  const dirty = [
    { ts: now - 1000, role: 'main', outcome: 'ok', durationMs: -50 },
    { ts: now - 2000, role: 'main', outcome: 'ok', durationMs: Number.NaN },
    { ts: now - 3000, role: 'main', outcome: 'ok', durationMs: 1200 },
  ];
  const lat = latency(dirty);
  assert.equal(Number.isNaN(lat.score), false);
  const cfgZero = contextConfig({ targetTokens: 128000, softRatio: 0.85 }, 0);
  assert.equal(cfgZero.state, 'unknown');
  assert.equal(Number.isNaN(cfgZero.score), false);
});

test('L3-HW-03: 100-105 peak bonus only triggers when all 6 dims >= 90 and weighted avg >= 98.5', () => {
  const six99 = Array.from({ length: 6 }, (_, i) => ({
    id: ['stability', 'latency', 'cache', 'context', 'handoff', 'memory'][i],
    state: 'ok',
    score: 99,
    weight: 1,
    checks: { ok: 2, total: 2 },
  }));
  const peak = summarize(six99);
  assert.ok(peak.overall >= 100 && peak.overall <= 105, `expected 100..105, got ${peak.overall}`);

  const one89 = six99.map((d, i) => (i === 0 ? { ...d, score: 89.5 } : { ...d, score: 100 }));
  const capped = summarize(one89);
  assert.ok(capped.overall <= 99, `expected <= 99 when one dim < 90, got ${capped.overall}`);
});

test('L3-PASSIVE-01: corrupt JSONL lines and truncated last line do not crash bounded reader', () => {
  const dir = mkdtempSync(join(tmpdir(), 'l3-jsonl-'));
  try {
    const file = join(dir, 'usage.jsonl');
    writeFileSync(file, [
      JSON.stringify({ ts: new Date(now - 1000).toISOString(), role: 'main', attempt: { outcome: 'ok', meters: { input: 100, output: 50, cachedInput: 0 } } }),
      '{bad json line',
      JSON.stringify({ ts: new Date(now - 500).toISOString(), role: 'main', attempt: { outcome: 'ok', meters: { input: 200, output: 80, cachedInput: null } } }),
      '{"ts": "2026-12-21T00:00:00Z"', // truncated tail
    ].join('\n'), 'utf8');
    const read = readBoundedJsonl(file);
    assert.equal(read.rows.length, 2);
    assert.ok(read.bad >= 1);
    const norm = normalizeUsage(read.rows, { since: now - dayMs, until: now + 60000 });
    const tok = buildTokenReport(norm.records, { timezone: 'Asia/Shanghai', since: now - dayMs, until: now + 60000 });
    assert.equal(tok.knownTotal, 430);
    assert.equal(tok.cacheKnown, 1, 'explicit cachedInput:0 counts, cachedInput:null excluded');
    assert.equal(tok.cacheRate, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L3-PASSIVE-02: extension diagnosis catches dual-memory conflict and tolerates dynamic prefix churn', () => {
  const dualMem = buildExtensionDiagnosis({
    inventory: {
      status: 'ready',
      rows: [
        { id: 'fishtools', label: '鱼脑', enabled: true },
        { id: 'continuity', label: 'Continuity Memory', enabled: true },
      ],
    },
    activity: { rows: [] },
    dynamicExtensions: ['ext-a', 'ext-b', 'ext-c', 'ext-d', 'ext-e', 'ext-f'],
  });
  assert.equal(dualMem.status, 'warn');
  assert.ok(dualMem.conflicts.length >= 1);
  assert.ok(dualMem.warnings[0].zh.includes('等 6 个'), 'long dynamic extension list must be truncated');

  const singleMem = buildExtensionDiagnosis({
    inventory: { status: 'ready', rows: [{ id: 'fishtools', label: '鱼脑', enabled: true }] },
    activity: { rows: [{ id: 'fishtools', calls: 100, failures: 1 }] },
    dynamicExtensions: ['ext-a'],
  });
  assert.equal(singleMem.status, 'ok');
});

test('L3-PASSIVE-03: context report handles null/zero modelWindow without NaN and detects over-target P90', () => {
  const recs = Array.from({ length: 10 }, (_, i) => ({
    ts: now - i * 1000, role: 'main', purpose: 'chat', world: null, input: 210000, output: 500, total: 210500, complete: true, outcome: 'ok',
  }));
  const ctx = buildContextReport(recs, { config: { context: { maxTokens: 196000 } }, handoffs: {} }, { contextWindow: 1000000, since: now - dayMs, until: now + 60000 });
  assert.ok(ctx.p90Input >= 200000);
  assert.equal(ctx.samplesNearTarget, 10);

  const ctxNoWin = buildContextReport(recs, { config: { context: { maxTokens: 196000 } }, handoffs: {} }, { contextWindow: null, since: now - dayMs, until: now + 60000 });
  assert.equal(ctxNoWin.p90ToWindow, null);
});

test('L3-MENTAL-01: redaction masks JSON quoted keys, Bearer, Chinese keys, and skips already-redacted tokens', () => {
  const raw = '{"api_key":"sk-proj-1234567890abcdef","token":"tok-secret-999999","password":"pw_secret_val","note":"密钥：my_cn_secret_123","safe":"[已脱敏]"}';
  const redacted = redactSensitiveText(raw, 'zh');
  assert.equal(redacted.includes('1234567890abcdef'), false);
  assert.equal(redacted.includes('tok-secret-999999'), false);
  assert.equal(redacted.includes('pw_secret_val'), false);
  assert.equal(redacted.includes('my_cn_secret_123'), false);
  assert.equal(redacted.includes('[已脱敏][已脱敏]'), false);
});

test('L3-MENTAL-02: empty workspace returns insufficient cleanly without fabricated mood/rule hits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'l3-empty-ws-'));
  try {
    const overview = collectMentalOverview({
      workspaceDir: dir,
      snapshot: { moodRecords: [], decisions: [] },
      inventory: { status: 'missing', rows: [] },
      companionName: 'TestFish',
      language: 'zh',
    });
    assert.equal(overview.ok, true);
    assert.equal(overview.rhythm.state, 'insufficient');
    assert.ok(!overview.emotions?.dailyPoints || overview.emotions.dailyPoints.length === 0);

    const pack = buildMentalPack({ workspaceDir: dir, selectedIds: ['persona-core'], language: 'zh' });
    assert.equal(pack.ok, false, 'empty workspace without packable materials fails closed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L3-WATCH-01: Fish Watch excludes CONSTITUTION.md, handles empty data, and detects night-owl + spike', () => {
  const dir = mkdtempSync(join(tmpdir(), 'l3-watch-'));
  try {
    writeFileSync(join(dir, 'CONSTITUTION.md'), '绝不许说“宝宝”或“老大”。', 'utf8');
    const emptyWatch = buildFishWatch({ workspaceDir: dir, snapshot: { moodRecords: [], decisions: [] }, companionName: 'Coo', now });
    assert.equal(emptyWatch.catchphrases.length, 0);
    assert.equal(emptyWatch.favorites.length, 0);

    const dThis = new Date(now - dayMs); dThis.setHours(2, 15, 0, 0);
    const dPrev = new Date(now - 25 * dayMs); dPrev.setHours(14, 0, 0, 0);
    const records = [
      ...Array.from({ length: 12 }, (_, i) => ({
        ts: dThis.getTime() - i * 1000,
        sender: 'Coo',
        reply: '老大晚安，今天写代码折腾项目好开心，来点夜宵吧，宝宝！'.repeat(4),
        emotion: 'happy',
        valence: 0.7,
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        ts: dPrev.getTime() - i * 1000,
        sender: 'Coo',
        reply: '今天天气不错。',
        emotion: 'calm',
        valence: 0.1,
      })),
    ];
    mkdirSync(join(dir, 'notes'), { recursive: true });
    const fmtDay = (ms) => new Date(ms).toISOString().slice(0, 10);
    writeFileSync(join(dir, 'notes', `${fmtDay(now - 2 * dayMs)}.md`), '写代码折腾项目好开心，来点夜宵吧！'.repeat(12), 'utf8');
    writeFileSync(join(dir, 'notes', `${fmtDay(now - 5 * dayMs)}.md`), '今天继续写代码，开心！'.repeat(12), 'utf8');
    writeFileSync(join(dir, 'notes', `${fmtDay(now - 25 * dayMs)}.md`), '今天天气不错。', 'utf8');
    writeFileSync(join(dir, 'notes', `${fmtDay(now - 30 * dayMs)}.md`), '普通的一天。', 'utf8');
    const decisions = records.map((r) => ({ ts: r.ts, decision: 'send', text: r.reply, sender: r.sender }));
    const usage = { ok: true, records: records.map((r) => ({ ts: r.ts, role: 'main', purpose: 'chat' })) };
    const richWatch = buildFishWatch({ workspaceDir: dir, snapshot: { moodRecords: records, decisions, usage }, companionName: 'Coo', now });
    assert.ok(richWatch.habits.nightShare >= 50, `expected night owl >=50%, got ${richWatch.habits.nightShare}`);
    assert.equal(richWatch.monthComparison.comparable, true);
    assert.ok(richWatch.monthComparison.deltaPct > 50, `expected positive deltaPct, got ${richWatch.monthComparison.deltaPct}`);
    assert.ok(richWatch.badges.some((b) => b.title.includes('夜游小鲸鱼')));
    assert.ok(richWatch.badges.some((b) => b.title.includes('话匣子全开')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
