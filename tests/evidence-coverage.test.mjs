import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { buildExtensionDiagnosis, buildMemoryReport, collectPassiveDiagnostics, passiveReportText } from '../src/passive-diagnostics.mjs';
import { makePassivePanel } from '../src/passive-webui.mjs';
import { buildOperationalQa } from '../src/operational-qa.mjs';
import { handoffHealth } from '../src/hardware.mjs';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';

const inventory = { status: 'ready', rows: [{ id: 'memory', name: 'memory', enabled: true }] };
const fixture = t => {
  const dir = mkdtempSync(join(tmpdir(), 'fish-coverage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = join(dir, 'runs', 'r1');
  mkdirSync(run, { recursive: true });
  const ts = '2026-12-21T14:20:00Z';
  writeFileSync(join(dir, 'usage.jsonl'), (JSON.stringify({ ts, role: 'main', promptTokens: 500, completionTokens: 10 }) + '\n').repeat(25));
  return { ts, log: join(run, 'toolcalls.jsonl'), read: () => collectPassiveDiagnostics({ dataDir: dir, now: Date.parse(ts), inventory, snapshot: {} }) };
};
async function show(t, view, report) {
  const saved = globalThis.document;
  globalThis.document = new FakeDocument();
  const ctx = makeCtx({});
  t.after(() => { ctx._abort(); globalThis.document = saved; });
  ctx.invoke = async () => ({ ok: true, report });
  await makePassivePanel(view).mount(ctx);
  return ctx.root;
}
test('missing logs, unreadable time and measured zero are three different cases', async t => {
  const { read, log } = fixture(t);
  const missing = read();
  assert.equal(missing.toolHealth.status, 'insufficient');
  assert.equal(missing.memory.overview.pluginCalls, null);
  assert.doesNotMatch(passiveReportText(missing), /近窗口无工具调用记录|工具调用 0 次/);
  const ui = await show(t, 'memory', missing);
  assert.match(ui.textContent, /日志.*不足|调用.*未知/);
  assert.doesNotMatch(ui.textContent, /近窗口暂无工具调用/);
  writeFileSync(log, '{"mod":"memory","ts":"bad"}\n');
  assert.equal(read().toolHealth.status, 'insufficient');
  writeFileSync(log, '');
  assert.equal(read().toolHealth.status, 'no-tool-calls');
});

test('partial evidence retains known failing tools but cannot clear the rest', () => {
  for (const attr of [{limited:true}, {unreadable:1}, {bad:1}, {omittedGroups:1}, {invalidTime:1}, {state:'missing'}]) {
    const activity = { state: 'ready', files: 1, rows: [], ...attr };
    const mem = buildMemoryReport({}, { inventory, activity });
    assert.equal(mem.rows.find(r => r.id === 'memory').calls, null);
    assert.equal(buildExtensionDiagnosis({ inventory, activity }).status, 'unknown');
    activity.rows.push({ id: 'memory', calls: 8, failures: 5 });
    assert.equal(buildMemoryReport({}, { inventory, activity }).overview.pluginFailures, 5);
    assert.equal(buildExtensionDiagnosis({ inventory, activity }).status, 'warn');
  }
});

test('explicit nested tool failures survive successful wrappers without mining arguments or truncated receipts', t => {
  const { log, ts, read } = fixture(t);
  const cases = [
    { receipt: { ok: true, result: { failed: true } } },
    { success: true, response: { statusCode: 503 } },
    { failed: false, receipt: { success: false } },
    { result: { status: 'failed' } },
    { receipt: { failed: false, error: 'old error' } },
    { receipt: { error: { code: 0, message: '' } } },
    { receipt: { error: { code: '0' } } },
    { receipt: { error: { message: '  ' } } },
    { args: { error: true }, receipt: '{"ok":false}', chars: 1234 },
  ];
  writeFileSync(log, cases.map(v => JSON.stringify({ ts, mod: 'memory', ...v })).join('\n'));
  assert.equal(read().activity.resultFailures, 4);
});

test('same recorded minute counts, whereas duplicated file mtimes do not', () => {
  const notes = (timeSource) => ({ ok: true, files: [1,2,3,4].map(i => ({ ts: 100000, timeSource, sha1: String(i), size: 300 })) });
  for (const source of ['filename-utc', 'filename-local']) {
    const h = handoffHealth(notes(source));
    assert.equal(h.timing.verifiedGaps, 3);
    assert.match(JSON.stringify(h.evidence), /3\/3 段短于/);
    assert.doesNotMatch(JSON.stringify(h.evidence), /不到 1 秒/);
  }
  assert.equal(handoffHealth(notes('mtime')).score, null);
  assert.equal(handoffHealth(notes(undefined)).score, null);
});

for (const [fields, status, label] of [
  [{ modelWindow: null }, 'unknown', /窗口未知/],
  [{ configured: null }, 'unknown', /目标未知/],
  [{ inputSamples: 2 }, 'unknown', /样本不足/],
  [{ configured: 91000 }, 'warn', /余量偏紧/],
  [{ p90Input: 72000, samplesNearTarget: 2 }, 'warn', /接近/],
  [{ configured: 110000 }, 'bad', /配置超窗/],
  [{}, 'ok', /配置适配/],
]) {
  test(`context-fit and quick check agree with ${JSON.stringify(fields)}`, async t => {
    const report = fixture(t).read();
    Object.assign(report.context, { configured: 80000, modelWindow: 100000, inputSamples: 20, estimatedMedianInput: 20000, p90Input: 30000, samplesNearTarget: 0, ...fields });
    const root = await show(t, 'context', report);
    const walk = el => [el, ...el.children.flatMap(walk)];
    const hero = walk(root).find(el => el.className.split(' ').includes('sc-ctx-hero'));
    assert.ok(hero?.className.includes('sc-ctx-hero-' + status), hero?.textContent);
    assert.match(hero.textContent, label);
    assert.equal(buildOperationalQa({ passive: report }).items[3].status, status);
    if (status !== 'ok') assert.doesNotMatch(hero.textContent, /配置适配|日常够用/);
  });
}

test('today compares requests against closed days, not partial-day totals or estimates', async t => {
  const { read, log } = fixture(t);
  const usage = join(log, '..', '..', '..', 'usage.jsonl');
  const group = (day, input, size = 5, extra = {}) => Array.from({ length: size }, () => ({
    ts: '2026-12-' + day + 'T12:00:00Z', role: 'main', model: 'sample', promptTokens: input, completionTokens: 10, ...extra
  }));
  const history = [...group(17, 90, 30), ...group(18, 110), ...group(19, 90), ...group(20, 90)];
  const current = group(21, 140);
  const other = [...group(21, 90000, 9, { role: 'other' }), ...group(21, 1, 10, { model: 'other' })];
  const run = rows => { writeFileSync(usage, rows.map(x => JSON.stringify(x)).join('\n')); return read(); };
  const p = run([...history, ...current, ...other]);
  assert.equal(p.usage.comparisons[0].day, '2026-12-20');
  const [entry] = p.usage.todayComparisons;
  assert.equal(entry.day, '2026-12-21');
  assert.equal(entry.baseline, 100);
  assert.equal(entry.baselineDays, 4);
  assert.equal(entry.samples, 5);
  assert.equal(entry.ratio, 1.5);
  assert.equal(entry.state, 'higher');
  const q = buildOperationalQa({ passive: p }).items[1];
  assert.equal(q.status, 'warn');
  assert.match(q.answer, /今日.*1\.5/);
  assert.match(passiveReportText(p), /今日.*1\.5/);
  assert.match((await show(t, 'tokens', p)).textContent, /今日.*1\.5/);
  assert.equal(run([...history, ...current.slice(0, 4)]).usage.todayComparisons.length, 0);
  assert.equal(run([...history, ...current.slice(0, 4), ...group(21, 30000, 3, { version: 2, attempt: { meters: { input: 30000, output: 10, source: 'robin-local-estimate' } } })]).usage.todayComparisons.length, 0);
  assert.equal(run([...history.slice(0, 35), ...current]).usage.todayComparisons.length, 0);
});

test('both cancellation spellings stay separate from HTTP failures', async () => {
  const { usageResult } = await import('../src/usage-metrics.mjs');
  for (const outcome of ['aborted','canceled','cancelled']) {
    assert.equal(usageResult({ attempt: { outcome, status: 499 } }).outcome, 'aborted');
  }
  assert.equal(usageResult({ status: 200 }).outcome, '');
  assert.equal(usageResult({ status: 200, outcome: 'failed' }).outcome, 'failed');
});

test('a successful action lookup can report an unsuccessful operation', async t => {
  const { read, log, ts } = fixture(t);
  const receipt = JSON.stringify({ id: 'example', result: JSON.stringify({ success: false, message: 'private-result' }) });
  const calls = [{ failed: true }, { receipt, chars: receipt.length }, { receipt, chars: 900 }];
  writeFileSync(log, calls.map(data => JSON.stringify({ ts, mod: 'memory', ...data })).join('\n'));
  const report = read();
  const row = report.activity.rows[0];
  assert.deepEqual([row.hostFailures, row.resultFailures, report.activity.truncatedReceipts], [1, 1, 1]);
  const ui = await show(t, 'tokens', report);
  for (const text of [ui.textContent, passiveReportText(report)]) {
    assert.match(text, /宿主标记 1 次.*回执.*1 次/);
    assert.match(text, /截断.*1 (条|份)/);
    assert.doesNotMatch(text, /工具调用 3 次，失败 2 次|private-result/);
    assert.match(text, /memory.*1.*1/);
  }
});

test('one good measurement cannot clear the missing half of stability and latency', async t => {
  const { renderQaStrip } = await import('../src/grouped-webui.mjs');
  const previous = globalThis.document;
  globalThis.document = new FakeDocument();
  t.after(() => { globalThis.document = previous; });
  for (const id of ['stability', 'latency']) {
    const qa = buildOperationalQa({ report: { hardware: { dimensions: [{ id, score: 90, state: 'ok' }] } } });
    const slow = qa.items[0];
    assert.equal(slow.status, 'unknown');
    assert.match(slow.answer, /样本不足/);
    assert.doesNotMatch(slow.answer, /调用稳定且响应速度正常/);
    assert.equal(slow.targetLabel, '稳定性与延迟细节');
    const card = renderQaStrip({ items: [{ status: 'ok' }, { status: 'unknown' }] });
    assert.ok(card.className.includes('sc-qa-wrap-unknown'));
  }
  const alert = buildOperationalQa({ report: { hardware: { dimensions: [{ id: 'latency', score: 55, state: 'bad' }] } } });
  assert.equal(alert.items[0].status, 'bad');
});

test('a missing retrieval result is distinct from a measured miss', async t => {
  const { readMemory } = await import('../src/collect.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'fish-missing-retrieval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = '2026-12-21T14:20:00Z';
  const memory = rows => {
    writeFileSync(join(dir, 'retrieve.jsonl'), rows.map(x => JSON.stringify({ at, trigger: 'tool', ...x })).join('\n'));
    return readMemory(dir, { now: new Date(at) });
  };
  const mixed = memory([{ hits: ['one'] }, { hits: [] }, {}, { hits: null }]);
  assert.equal(mixed.retrieve.hitRate, 0.5);
  assert.equal(mixed.retrieve.injectedRate, null);
  const diagnostics = buildMemoryReport({ memory: mixed });
  assert.equal(buildOperationalQa({ passive: { memory: diagnostics } }).items[2].status, 'unknown');
  const onlyMissing = memory([{}, {}, {}]);
  assert.equal(onlyMissing.retrieve.hitRate, null);
  assert.equal(onlyMissing.retrieve.triggers.tool.hitRate, null);
  const misses = memory([{hits:[]}, {hits:[]}, {hits:[]}]);
  assert.equal(misses.retrieve.hitRate, 0);
  assert.equal(buildOperationalQa({ passive: { memory: buildMemoryReport({ memory: misses }) } }).items[2].status, 'warn');
  const ui = await show(t, 'memory', { memory: diagnostics, usage: {}, sampleDays: 7 });
  assert.match(ui.textContent, /1 \/ 2/);
  assert.doesNotMatch(ui.textContent, /1 \/ 4/);
});

test('historical P90 above the target is disclosed without diagnosing live truncation', async t => {
  const report = fixture(t).read();
  Object.assign(report.context, {
    configured: 160000, modelWindow: 160000, inputSamples: 20, p90Input: 190000, estimatedInputSamples: 9, samplesNearTarget: 8
  });
  const ui = await show(t, 'context', report);
  assert.match(ui.textContent, /历史输入 P90.*超过当前配置目标/);
  assert.match(ui.textContent, /9 条.*估算/);
  assert.doesNotMatch(ui.textContent, /已经截断|调低至|日常够用/);
  const q = buildOperationalQa({ passive: report }).items[3];
  assert.match(q.answer, /历史输入 P90.*超过当前配置目标/);
  assert.match(q.detail, /估算/);
});

test('daily trends use the deployment date and exclude probes and world sessions from main activity', async t => {
  const { stability, latency, cacheHealth } = await import('../src/hardware.mjs');
  const { readUsage } = await import('../src/collect.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'fish-clock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ts = '2026-12-21T02:23:00Z';
  const row = { ts, role: 'main', attempt: { outcome: 'completed', elapsedMs: 5000, meters: { input: 200, output: 10, cachedInput: 150 } } };
  const all = [...Array(60).fill(row), { ...row, purpose: 'probe' }, { ...row, sessionId: 'worlds.fixture' },
    { ...row, run: 'worlds.legacy' }, { ...row, world: 'fixture' },
    { ...row, attempt: { ...row.attempt, purpose: 'diagnostic' } }];
  writeFileSync(join(dir, 'usage.jsonl'), all.map(x => JSON.stringify(x)).join('\n'));
  const timezone = 'Pacific/Honolulu';
  const usage = readUsage(dir, { now: new Date(ts), timezone });
  for (const measure of [stability, latency, cacheHealth]) {
    const daily = measure(usage).series;
    assert.equal(daily[0].day, '2026-12-20');
    assert.equal(daily[0].n, measure === cacheHealth ? all.length : 60);
  }
  const report = collectPassiveDiagnostics({ dataDir: dir, snapshot: {}, timezone, now: Date.parse(ts) });
  assert.equal(report.context.inputSamples, 60);
  assert.equal(report.toolHealth.primaryCount, 60);
});

test('explicit main-memory metadata takes priority over history in an extension name', () => {
  const conflict = item => buildExtensionDiagnosis({
    inventory: { status: 'ready', rows: [...inventory.rows, { enabled: true, ...item }] }
  }).conflicts.length;
  assert.equal(conflict({ id: 'chat-history-memory', description: '桌宠主记忆，提供长期检索' }), 1);
  assert.equal(conflict({ id: 'history-memory', label: 'Primary memory' }), 1);
  assert.equal(conflict({ id: 'history-memory', description: '独立归档，辅助主记忆' }), 0);
  assert.equal(conflict({ id: 'watch-history-memory', description: 'Movie history archive' }), 0);
});
