import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DeepCheckup, deepReport, deepReportText } from '../src/deep-checkup.mjs';
import { makeDeepCases, scoreDeepCase } from '../src/deep-cases.mjs';

function successfulResponse(testCase) {
  const response = { ok: true, text: JSON.stringify(testCase.expected), inputTokens: 100, outputTokens: 10, costCny: .001 };
  if (!testCase.toolCheck) return response;
  const { toolName, code, count } = testCase.expected;
  return testCase.toolCheck.expectCall
    ? { ...response, text: '', toolCalls: [{ name: toolName, arguments: { code, count } }] }
    : { ...response, text: '你好！', toolCalls: [] };
}

function fixture(overrides = {}) {
  let count = 0;
  let saved;
  const info = {
    model: 'fixture-model', fingerprint: 'fixture-v1', contextWindow: 128000,
    dataScope: '合成消息；固定隔离提示；无真实用户内容。',
    capabilities: Object.fromEntries(['isolated', 'noTools', 'noMemoryWrites', 'singleAttempt', 'hardLimits', 'usage', 'abort'].map((key) => [key, true])),
  };
  const executor = {
    inspect: () => structuredClone(info),
    reserve: (item) => ({ inputTokens: Buffer.byteLength(JSON.stringify(item.messages)) + 512, outputTokens: item.maxOutputTokens, maxCostCny: .005 }),
    execute: async ({ testCase }) => { count += 1; return successfulResponse(testCase); },
    ...overrides,
  };
  const engine = new DeepCheckup({ executor, save: (value) => { saved = value; } });
  return { engine, executor, info, count: () => count, saved: () => saved };
}
function launch(engine, options) {
  const preflight = engine.preflight(options);
  assert.equal(preflight.ready, true, JSON.stringify(preflight));
  return engine.start({ planId: preflight.plan.id, accepted: true, disclosureHash: preflight.plan.disclosureHash });
}

test('synthetic checks distinguish in-request facts from persistent memory and score exact JSON', () => {
  const cases = makeDeepCases('stable-test-seed');
  assert.equal(cases.length, 23);
  assert.equal(cases.filter((item) => item.group === 'context').length, 9);
  for (const item of cases) {
    const { text, toolCalls } = successfulResponse(item);
    assert.equal(scoreDeepCase(item, text, toolCalls).outcome, 'pass');
  }
  assert.equal(scoreDeepCase(cases[0], '```json\n{}\n```').outcome, 'fail');
  assert.equal(scoreDeepCase(cases[0], JSON.stringify({ ...cases[0].expected, extra: true })).outcome, 'fail');
  assert.equal(scoreDeepCase(cases[0], null).outcome, 'invalid');
});

test('native cognition alone never authorizes a paid request', () => {
  const engine = new DeepCheckup({ model: () => 'current-model', save: () => {} });
  const preflight = engine.preflight();
  assert.equal(preflight.ready, false);
  assert.equal(preflight.plan, null);
  assert.deepEqual(preflight.capability.blockers, ['isolated-executor-unavailable']);
  assert.equal(engine.start({ accepted: true }).ok, false);
});

test('missing hard cap, isolation or usage capability prevents startup', () => {
  const { engine, info, count } = fixture();
  for (const key of ['singleAttempt', 'usage', 'noMemoryWrites', 'hardLimits', 'abort']) {
    info.capabilities[key] = false;
    assert.equal(engine.preflight().ready, false);
    info.capabilities[key] = true;
  }
  assert.equal(count(), 0);
});

test('preflight is free, quotes only selected groups and never invents a duration', () => {
  const { engine, count } = fixture();
  const result = engine.preflight({ groups: ['instructions'] });
  assert.equal(result.ready, true);
  assert.equal(result.plan.totals.requests, 4);
  assert.equal(result.plan.durationMs, null);
  assert.equal(count(), 0);
});

test('invalid options, context fit and an insufficient budget cannot start', () => {
  const { engine, info, count } = fixture();
  assert.equal(engine.preflight({ groups: ['fishbrain'] }).ok, false);
  assert.equal(engine.preflight(null).ok, false);
  assert.equal(engine.preflight([]).ok, false);
  assert.equal(engine.preflight({ groups: [] }).ok, false);
  assert.equal(engine.preflight({ limits: { maxCostCny: -1 } }).ok, false);
  assert.equal(engine.preflight({ limits: { maxCostCny: '2' } }).ok, false);
  assert.equal(engine.preflight({ limits: { maxRequests: 2 } }).ready, false);
  info.contextWindow = 1000;
  assert.equal(engine.preflight().ready, false);
  assert.equal(count(), 0);
});

test('consent is tied to a fresh single-use quote and effective configuration', async () => {
  const { engine, info, count } = fixture();
  const p = engine.preflight().plan;
  assert.equal(engine.start({ planId: p.id, disclosureHash: p.disclosureHash }).error, 'consent-required');
  assert.equal(engine.start({ planId: p.id, disclosureHash: 'old', accepted: true }).error, 'preflight-expired');
  info.fingerprint = 'changed';
  assert.equal(engine.start({ planId: p.id, disclosureHash: p.disclosureHash, accepted: true }).error, 'configuration-changed');
  assert.equal(count(), 0);
  assert.equal(launch(engine).ok, true);
  await engine.task;
  assert.equal(engine.start({ planId: p.id, disclosureHash: p.disclosureHash, accepted: true }).ok, false);
});

test('quote expiry rejects without billing', () => {
  const { engine, count } = fixture();
  let now = 10;
  engine.now = () => now;
  const p = engine.preflight().plan;
  now = p.expiresAt;
  assert.equal(engine.start({ planId: p.id, disclosureHash: p.disclosureHash, accepted: true }).error, 'preflight-expired');
  assert.equal(count(), 0);
});

test('completed run persists only redacted evidence and keeps untested memory explicit', async () => {
  const { engine, count, saved } = fixture();
  assert.equal(launch(engine).ok, true);
  await engine.task;
  assert.equal(count(), 23);
  assert.equal(engine.run.state, 'completed');
  assert.equal(engine.run.usage.inputTokens, 2300);
  assert.equal(engine.run.usage.outputTokens, 230);
  assert.equal(engine.run.unsettled, null);
  const serialized = JSON.stringify(saved());
  assert.doesNotMatch(serialized, /archive_code|唯一有效记录|rule_fixture|messages|"text"/);
  const report = deepReport(engine.run);
  assert.equal(report.groups.length, 5);
  assert.ok(report.groups.every((item) => item.outcome === 'observed-pass' && item.confidence === 'limited'));
  assert.ok(report.untested.some((item) => item.includes('持久记忆')));
  assert.equal(report.memoryScope.testedMemorySystemCount, 0);
  assert.equal(report.memoryScope.inventoryStatus, 'not-inspected');
  assert.deepEqual(report.memoryScope.targets.map((item) => item.status), ['未检测', '未扫描 · 无法判定']);
  assert.match(report.coverageSummary, /上下文保持、指令保持、会话内事实更新/);
  assert.match(report.summary, /不是持久记忆检测/);
  assert.match(deepReportText(engine.run), /COO 原生记忆：未检测/);
  assert.match(deepReportText(engine.run), /第三方记忆插件：未扫描 · 无法判定/);
  assert.match(deepReportText(engine.run), /不.*总分/);
});

test('report explains observed failures and incomplete evidence without diagnosing configuration', async () => {
  const { engine } = fixture();
  launch(engine); await engine.task;
  engine.run.results.find((item) => item.id === 'context-16384-middle').outcome = 'fail';
  let report = deepReport(engine.run);
  assert.match(report.summary, /发现未通过项/);
  assert.match(report.groups[0].explanation, /不能断定上下文设置太短/);
  assert.match(report.groups[0].nextStep, /相同模型和配置/);
  assert.match(report.groups[2].explanation, /不能说明记忆插件/);
  assert.equal(engine.run.usage.costKnown, true);
  const text = deepReportText(engine.run);
  assert.match(text, /结果速读|对你意味着什么/);
  assert.match(text, /证据强度/);
  assert.match(text, /费用金额：服务端回报 ¥/);
  assert.doesNotMatch(text, /costCny|maxCostCny|置信度 limited/);

  engine.run.results = engine.run.results.filter((item) => item.group === 'context' && item.outcome === 'pass');
  engine.run.state = 'stopped';
  report = deepReport(engine.run);
  assert.match(report.summary, /尚不完整/);
  assert.ok(report.groups.every((item) => item.outcome === 'insufficient'));
  assert.match(report.groups[1].explanation, /尚未运行/);
  assert.equal(report.groups[1].notRun, 4);
  assert.match(report.groups[1].nextStep, /重新预检并完成/);
  engine.run.results = [];
  assert.match(deepReport(engine.run).summary, /尚无有效结果/);
});

test('text report separates unknown Token usage from reservation without leaking monetary fields', async () => {
  const { engine } = fixture();
  launch(engine); await engine.task;
  engine.run.usage.complete = false;
  engine.run.unsettled = { inputTokens: 456, outputTokens: 128, maxCostCny: 2 };
  const text = deepReportText(engine.run);
  assert.match(text, /有未回报用量，不能当作零消耗/);
  assert.match(text, /输入 456 \/ 输出 128 Token/);
  assert.match(text, /预留不是实耗/);
  assert.match(text, /费用金额：用量回报不完整，整轮费用未知/);
  assert.doesNotMatch(text, /¥|US\$/);
  assert.doesNotMatch(text, /costCny|maxCostCny/);
});

test('stop retains the in-flight reservation, accounts it, and never issues a second request', async () => {
  let settle;
  let attempts = 0;
  const { engine } = fixture({ execute: () => { attempts += 1; return new Promise((resolveResult) => { settle = resolveResult; }); } });
  launch(engine);
  assert.equal(attempts, 1);
  assert.equal(engine.stop().inFlight, true);
  assert.equal(engine.run.state, 'stopping');
  assert.ok(engine.status().run.unsettled);
  assert.equal(engine.start({ accepted: true }).error, 'already-running');
  settle({ ok: false, text: '', inputTokens: 71, outputTokens: 1, costCny: .002 });
  await engine.task;
  assert.equal(attempts, 1);
  assert.equal(engine.run.state, 'stopped');
  assert.equal(engine.run.reason, 'user-stopped');
  assert.equal(engine.run.usage.inputTokens, 71);
});

test('a single failed billable attempt does not abort remaining cases, while 3 consecutive failures circuit-break', async () => {
  let calls = 0;
  const { engine: single } = fixture({
    execute: async ({ testCase }) => {
      calls += 1;
      if (calls === 2) return { ok: false, text: 'private provider error', inputTokens: 80, outputTokens: 0, costCny: .002 };
      return successfulResponse(testCase);
    },
  });
  launch(single); await single.task;
  assert.equal(calls, 23);
  assert.equal(single.run.state, 'completed');
  assert.equal(single.run.results[1].outcome, 'invalid');
  assert.equal(single.run.results[2].outcome, 'pass');
  assert.doesNotMatch(deepReportText(single.run), /private provider error/);

  let streakCalls = 0;
  const { engine: streak } = fixture({ execute: async () => { streakCalls += 1; return { ok: false, text: 'private provider error', inputTokens: 80, outputTokens: 0, costCny: .002 }; } });
  launch(streak); await streak.task;
  assert.equal(streakCalls, 3);
  assert.equal(streak.run.state, 'paused');
  assert.equal(streak.run.usage.inputTokens, 240);
  assert.equal(streak.run.results[0].outcome, 'invalid');
});

test('unknown usage is not zero and the first unmetered request pauses the run', async () => {
  let calls = 0;
  const { engine } = fixture({ execute: async () => { calls += 1; throw Error('secret-token-in-provider-error'); } });
  launch(engine); await engine.task;
  assert.equal(calls, 1);
  assert.equal(engine.run.reason, 'usage-unavailable');
  assert.equal(engine.run.usage.complete, false);
  assert.ok(engine.run.unsettled.maxCostCny > 0);
  assert.equal(deepReport(engine.run).groups[0].outcome, 'insufficient');
  assert.equal(engine.preflight().ready, false);
  assert.doesNotMatch(JSON.stringify(engine.status()), /secret-token/);
});

test('config changes between requests pause before any additional charge', async () => {
  const f = fixture();
  f.executor.execute = async ({ testCase }) => {
    f.info.fingerprint = 'changed-during-run';
    return successfulResponse(testCase);
  };
  launch(f.engine); await f.engine.task;
  assert.equal(f.engine.run.requests, 1);
  assert.equal(f.engine.run.reason, 'configuration-changed');
});

test('single executor cap violation skips only that case unless total budget is exceeded or 3 consecutive fail', async () => {
  let calls = 0;
  const { engine: isolated } = fixture({
    execute: async ({ testCase }) => {
      calls += 1;
      if (calls === 1) return { ok: true, text: '{}', inputTokens: 100, outputTokens: 600, costCny: .001 };
      return successfulResponse(testCase);
    },
  });
  launch(isolated); await isolated.task;
  assert.equal(calls, 23);
  assert.equal(isolated.run.state, 'completed');
  assert.equal(isolated.run.results[0].outcome, 'invalid');
  assert.equal(isolated.run.results[0].reason, 'executor-limit-violation');
  assert.equal(isolated.run.results[1].outcome, 'pass');

  const { engine: overBudget } = fixture({ execute: async () => ({ ok: true, text: '{}', inputTokens: 1000000, outputTokens: 10, costCny: 10 }) });
  launch(overBudget); await overBudget.task;
  assert.equal(overBudget.run.requests, 1);
  assert.equal(overBudget.run.reason, 'budget-reached');
  assert.equal(overBudget.run.usage.costCny, 10);
  assert.equal(overBudget.run.results[0].outcome, 'invalid');
});

test('journal failure prevents any model request', () => {
  const { engine, count } = fixture();
  engine.save = () => { throw Error('disk full'); };
  assert.equal(launch(engine).error, 'storage-unavailable');
  assert.equal(count(), 0);
  assert.equal(engine.run.state, 'failed');
});

test('legacy ownerless activity stays untouched until the old host is confirmed stopped', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'coo-deep-test-'));
  t.after(() => { assert.ok(resolve(stateDir).startsWith(resolve(tmpdir()))); rmSync(stateDir, { recursive: true, force: true }); });
  const { engine } = fixture();
  launch(engine); await engine.task;
  const record = structuredClone(engine.run);
  record.state = 'running'; record.unsettled = { inputTokens: 999, outputTokens: 128, maxCostCny: .01 };
  writeFileSync(join(stateDir, 'deep-checkup.json'), JSON.stringify(record));
  const restored = new DeepCheckup({ stateDir });
  const { legacyVersion } = restored.status();
  assert.ok(legacyVersion);
  assert.equal(restored.run.state, 'running');
  assert.equal(readFileSync(join(stateDir, 'deep-checkup.json'), 'utf8'), JSON.stringify(record));
  const ack = { runId: record.id, acknowledged: true };
  assert.equal(restored.reviewUsage(ack).ok, false);
  assert.equal(restored.reviewUsage({ ...ack, legacyStoppedVersion: legacyVersion }).ok, true);
  assert.equal(restored.run.state, 'interrupted');
  assert.equal(restored.run.usage.complete, false);
  assert.ok(restored.run.unsettled);
  assert.equal(restored.task, undefined);
  assert.equal(JSON.parse(readFileSync(join(stateDir, 'deep-checkup.json'), 'utf8')).state, 'interrupted');
});

test('unreadable saved state blocks a new paid run instead of silently discarding old accounting', (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'coo-deep-corrupt-'));
  t.after(() => { assert.ok(resolve(stateDir).startsWith(resolve(tmpdir()))); rmSync(stateDir, { recursive: true, force: true }); });
  writeFileSync(join(stateDir, 'deep-checkup.json'), '{broken');
  const { executor, count } = fixture();
  const engine = new DeepCheckup({ executor, stateDir });
  assert.equal(engine.status().loadError, true);
  assert.equal(engine.preflight().ready, false);
  assert.deepEqual(engine.preflight().blockers, ['storage-invalid']);
  assert.equal(count(), 0);
});

test('deepMemoryScope excludes self-checkup itself and deepReportText avoids duplicate coverageSummary', async () => {
  const { deepMemoryScope, deepReportText, DEEP_DISCLOSURE } = await import('../src/deep-checkup.mjs');
  const scope = deepMemoryScope({
    status: 'ready',
    rows: [
      { id: 'self-checkup', name: 'cortico-world-self-checkup', label: '体检报告', description: '包含记忆状态体检', enabled: true },
      { id: 'fishtools', name: 'cortico-world-fishtools', label: '鱼脑', description: '记忆插件', enabled: true },
    ],
  });
  assert.match(scope.explanation, /记忆相关 1 个/);
  assert.match(scope.explanation, /不含真实系统前缀/);
  assert.match(DEEP_DISCLOSURE[3], /\/api\/extensions/);

  const { engine } = fixture();
  launch(engine); await engine.task;
  const txt = deepReportText(engine.run, null);
  const matches = txt.match(/本轮覆盖 /g) ?? [];
  assert.equal(matches.length, 1);
});

test('missing provider cost stays explicitly unknown while token accounting remains valid', async () => {
  const { engine } = fixture({ execute: async ({ testCase }) => ({ ...successfulResponse(testCase), costCny: null }) });
  launch(engine, { groups: ['instructions'] });
  await engine.task;
  assert.equal(engine.run.state, 'completed');
  assert.equal(engine.run.usage.complete, true);
  assert.equal(engine.run.usage.costKnown, false);
  assert.equal(engine.run.usage.costCny, 0);
  assert.equal(engine.run.usage.allowanceUsdKnown, false);
  const text = deepReportText(engine.run);
  assert.match(text, /Token 计量状态：已回报/);
  assert.match(text, /费用金额：接口未回报完整金额，实际消费未知/);
  assert.doesNotMatch(text, /¥|US\$/);
});

test('reported USD charges and list price remain separate with no guessed exchange rate', async () => {
  const { engine } = fixture({ execute: async ({ testCase }) => ({
    ...successfulResponse(testCase), costCny: null, costUsd: 0, listCostUsd: 0.0047, allowanceUsd: 0.0008, billingSource: 'go',
  }) });
  launch(engine, { groups: ['instructions'] });
  await engine.task;
  assert.equal(engine.run.usage.costKnown, false);
  assert.equal(engine.run.usage.costUsdKnown, true);
  assert.equal(engine.run.usage.costUsd, 0);
  assert.equal(engine.run.usage.listCostUsdKnown, true);
  assert.equal(engine.run.usage.listCostUsd, 0.0188);
  assert.equal(engine.run.usage.allowanceUsdKnown, true);
  assert.equal(engine.run.usage.allowanceUsd, 0.0032);
  assert.deepEqual(engine.run.usage.billingSources, ['go']);
  const text = deepReportText(engine.run);
  assert.match(text, /服务端回报实际费用 US\$0，目录价 US\$0\.0188，服务端标记来源 go，套餐额度消耗 US\$0\.0032/);
  assert.doesNotMatch(text, /¥0|转换成人民币/);
});

test('history timestamps handle invalid zones and unavailable times without inventing a date', async () => {
  const { engine } = fixture();
  launch(engine, { groups: ['instructions'] });
  await engine.task;
  const run = { ...engine.run, startedAt: Date.parse('2026-12-04T22:25:07Z') };
  assert.match(deepReportText(run, null, 'Bad/Zone'), /2026-12-04 22:25:07 GMT/);
  for (const startedAt of [null, NaN, Infinity, 1e20]) {
    const label = deepReport({ ...run, startedAt }).startedLabel;
    assert.equal(label, '检测开始时间未知');
  }
});

test('a pending attempt cannot claim zero charges or a settled allowance', async () => {
  let reply;
  const { engine } = fixture({ execute: () => new Promise(resolve => { reply = resolve; }) });
  launch(engine, { groups: ['instructions'] });
  const { run, report } = engine.status();
  assert.equal(run.requests, 1);
  assert.equal(run.usage.allowanceUsdKnown, false);
  assert.match(report.costSummary, /等待服务端回报/);
  assert.doesNotMatch(deepReportText(run), /¥|US\$/);
  engine.stop();
  reply({ ok: false, inputTokens: 1, outputTokens: 0, costCny: null, allowanceUsd: 0, billingSource: 'go' });
  await engine.task;
  assert.match(engine.status().report.costSummary, /实际费用未知，服务端标记来源 go，套餐额度消耗 US\$0/);
});

test('a missing allowance never becomes a known total after later receipts, even after reload', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'coo-deep-amounts-'));
  t.after(() => { assert.ok(resolve(stateDir).startsWith(resolve(tmpdir()))); rmSync(stateDir, { recursive: true, force: true }); });
  let n = 0;
  const { executor } = fixture({ execute: async ({ testCase }) => ({
    ...successfulResponse(testCase), costCny: null, costUsd: 0, billingSource: 'go',
    allowanceUsd: ++n === 2 ? null : 0.125, listCostUsd: 0.25,
  }) });
  const engine = new DeepCheckup({ executor, stateDir });
  launch(engine, { groups: ['instructions'] });
  await engine.task;
  const restored = new DeepCheckup({ executor, stateDir });
  assert.deepEqual(restored.run.usage, engine.run.usage);
  assert.equal(restored.run.usage.allowanceUsd, 0.375);
  assert.equal(restored.run.usage.allowanceUsdKnown, false);
  assert.match(restored.status().report.costSummary, /实际费用 US\$0，目录价 US\$1，服务端标记来源 go，套餐额度消耗未知/);
  assert.doesNotMatch(deepReportText(restored.run), /US\$0\.375/);
  const path = join(stateDir, 'deep-checkup.json');
  const record = structuredClone(restored.run);
  for (const patch of [{ allowanceUsd: -1 }, { allowanceUsdKnown: 'true' }, { allowanceUsd: undefined, allowanceUsdKnown: true },
    { costUsd: undefined }, { listCostUsd: undefined }, { billingSources: ['go', 'other'] }, { estimatedCost: true }]) {
    writeFileSync(path, JSON.stringify({ ...record, usage: { ...record.usage, ...patch } }));
    assert.equal(new DeepCheckup({ executor, stateDir }).loadError, true);
  }
  record.usage = { inputTokens: 400, outputTokens: 40, costCny: 0, complete: true };
  writeFileSync(path, JSON.stringify(record));
  const legacy = new DeepCheckup({ executor, stateDir });
  assert.equal(legacy.loadError, false);
  assert.match(legacy.status().report.costSummary, /实际消费未知/);
  assert.doesNotMatch(deepReportText(legacy.run), /¥0|US\$0/);
});

test('provider estimates and allowance-only receipts never imply a cash charge', async () => {
  for (const [receipt, expected] of [
    [{ allowanceUsd: 0.01, billingSource: 'go-plus' }, /实际费用未知，服务端标记来源 go-plus，套餐额度消耗 US\$0\.04/],
    [{ listCostUsd: 0.1, billingSource: 'byok', estimatedCost: true, costUsd: 0.1 }, /含服务端估算，实际费用未知，目录价 US\$0\.4，服务端标记来源 byok/],
    [{ listCostUsd: 0.2, allowanceUsd: 0.1 }, /实际费用未知，目录价 US\$0\.8，套餐额度消耗 US\$0\.4/],
    [{ billingSource: 'go' }, /实际费用未知，服务端标记来源 go，套餐额度消耗未知/],
  ]) {
    const { engine } = fixture({ execute: async ({ testCase }) => ({ ...successfulResponse(testCase), costCny: null, ...receipt }) });
    launch(engine, { groups: ['instructions'] });
    await engine.task;
    assert.equal(engine.run.usage.complete, true);
    assert.equal(engine.run.usage.costUsdKnown, false);
    assert.match(engine.status().report.costSummary, expected);
    assert.match(deepReportText(engine.run), expected);
    assert.doesNotMatch(deepReportText(engine.run), /实际费用 US\$|¥|仅回报目录价/);
  }
});

test('an unmetered case keeps the reservation and blocks further cases and preflight', async () => {
  let step = 0;
  const { engine } = fixture({
    async execute() {
      step += 1;
      if (step === 1) return { ok: true, text: '{"items":[]}' };
      return { ok: true, text: '{"items":[]}', inputTokens: 20, outputTokens: 10, costCny: 0 };
    },
  });
  launch(engine, { groups: ['working-memory'] });
  await engine.task;
  assert.equal(engine.run.usage.complete, false);
  assert.equal(engine.run.usage.costKnown, false);
  assert.ok(engine.run.unsettled);
  assert.equal(step, 1);
  const nextPreflight = engine.preflight({ groups: ['working-memory'] });
  assert.equal(nextPreflight.ready, false);
  assert.ok(nextPreflight.blockers.includes('previous-usage-unsettled'));
});

test('usage review is run-specific, persists across restart and never bills, resumes or forgets an unknown', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'coo-review-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let calls = 0;
  const { executor } = fixture({ execute: async ({ testCase }) => {
    calls++;
    return calls === 2 ? { ok: false, detail: 'HTTP 503', httpStatus: 503 }
      : { ...successfulResponse(testCase), costCny: null, costUsd: 0, allowanceUsd: 0.001, billingSource: 'go' };
  } });
  const engine = new DeepCheckup({ executor, stateDir });
  const old = engine.preflight({ groups: ['working-memory'] }).plan;
  const oldConsent = { accepted: true, planId: old.id, disclosureHash: old.disclosureHash };
  const { runId } = engine.start(oldConsent);
  const ack = { runId, acknowledged: true };
  assert.equal(engine.reviewUsage(ack).ok, false);
  await engine.task;
  assert.equal(calls, 2);
  const pending = structuredClone(engine.run.unsettled);
  assert.ok(pending.inputTokens > 0);
  assert.equal(engine.reviewUsage({ runId }).ok, false);
  assert.equal(engine.reviewUsage({ ...ack, runId: 'stale' }).ok, false);
  assert.equal(engine.preflight().ready, false);
  const stale = new DeepCheckup({ executor, stateDir });
  assert.equal(engine.reviewUsage(ack).ok, true);
  assert.equal(engine.reviewUsage(ack).ok, false);
  assert.ok(engine.run.reviewedAt);
  assert.equal(engine.run.usage.complete, false);
  assert.deepEqual(engine.run.unsettled, pending);
  assert.match(deepReportText(engine.run), /已确认.*未知/);
  const restored = new DeepCheckup({ executor, stateDir });
  assert.equal(restored.preflight().ready, true);
  assert.equal(restored.start(oldConsent).ok, false);
  assert.equal(calls, 2);
  assert.equal(launch(restored, { groups: ['instructions'] }).ok, true);
  await restored.task;
  const receipt = JSON.parse(readFileSync(join(stateDir, 'usage-reviews', runId + '.json'), 'utf8'));
  const { inputTokens, outputTokens, maxCostCny } = pending;
  assert.deepEqual(receipt.unsettled, { inputTokens, outputTokens, maxCostCny });
  assert.equal(receipt.usage.inputTokens, 100);
  assert.equal(receipt.usage.allowanceUsd, 0.001);
  assert.equal(receipt.usage.allowanceUsdKnown, false);
  assert.deepEqual(receipt.usage.billingSources, ['go']);
  assert.equal(receipt.usage.costUsdKnown, false);
  assert.equal(receipt.usage.complete, false);
  assert.ok(receipt.reviewedAt);
  assert.equal(receipt.results, undefined);
  assert.equal(stale.reviewUsage(ack).ok, false);
  assert.equal(new DeepCheckup({ executor, stateDir }).run.id, restored.run.id);
});

test('failed acknowledgement storage leaves a retryable lock and no usable plan', async () => {
  const { engine } = fixture({ execute: async () => ({ ok: false }) });
  launch(engine); await engine.task;
  const ack = { runId: engine.run.id, acknowledged: true };
  const save = engine.save;
  engine.save = () => { throw Error('disk full'); };
  assert.equal(engine.reviewUsage(ack).error, 'storage-unavailable');
  assert.equal(engine.run.reviewedAt, undefined);
  assert.equal(engine.preflight().ready, false);
  assert.ok(engine.run.unsettled);
  engine.save = save;
  assert.equal(engine.reviewUsage(ack).ok, true);
  assert.equal(engine.preflight().ready, true);
});

test('a stale plan cannot overwrite another instance’s pending journal', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'coo-stale-plan-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const { executor, count } = fixture();
  const old = new DeepCheckup({ executor, stateDir });
  const { plan } = old.preflight();
  const current = new DeepCheckup({ executor: { ...executor, execute: async () => ({ ok: false }) }, stateDir });
  launch(current); await current.task;
  const before = readFileSync(join(stateDir, 'deep-checkup.json'), 'utf8');
  assert.equal(old.start({ accepted: true, planId: plan.id, disclosureHash: plan.disclosureHash }).ok, false);
  assert.equal(count(), 0);
  assert.equal(old.preflight().ready, false);
  assert.equal(readFileSync(join(stateDir, 'deep-checkup.json'), 'utf8'), before);
});

test('legacy recovery requires review of the exact pending snapshot before a fresh preflight', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'coo-interrupt-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const { engine, executor, count } = fixture();
  launch(engine, { groups: ['working-memory'] });
  await engine.task;
  const sent = count();
  const saved = { ...engine.run, state: 'running', current: 'test', endedAt: null,
    unsettled: { inputTokens: 500, outputTokens: 512, maxCostCny: 0 } };
  writeFileSync(join(stateDir, 'deep-checkup.json'), JSON.stringify(saved));
  const restarted = new DeepCheckup({ executor, stateDir });
  assert.equal(restarted.run.state, 'running');
  assert.deepEqual(restarted.preflight().blockers, ['legacy-owner-unknown']);
  const ack = { runId: saved.id, acknowledged: true, legacyStoppedVersion: restarted.status().legacyVersion };
  saved.usage.outputTokens++;
  writeFileSync(join(stateDir, 'deep-checkup.json'), JSON.stringify(saved));
  assert.equal(restarted.reviewUsage(ack).ok, false);
  const current = restarted.status();
  assert.equal(restarted.reviewUsage(ack).ok, false);
  assert.equal(restarted.reviewUsage({ ...ack, legacyStoppedVersion: current.legacyVersion }).ok, true);
  assert.equal(restarted.run.state, 'interrupted');
  assert.equal(restarted.run.usage.complete, false);
  assert.equal(restarted.preflight().ready, true);
  assert.equal(count(), sent);
});

test('a missing or altered receipt reinstates the lock even for a previously prepared plan', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'coo-lost-receipt-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const { executor } = fixture({ execute: async () => ({ ok: false }) });
  const current = new DeepCheckup({ executor, stateDir });
  const { runId } = launch(current);
  await current.task;
  assert.ok(current.reviewUsage({ acknowledged: true, runId }).ok);
  const { plan } = current.preflight();
  writeFileSync(join(stateDir, 'usage-reviews', runId + '.json'), '{}');
  assert.equal(current.start({ accepted: true, planId: plan.id, disclosureHash: plan.disclosureHash }).ok, false);
  assert.equal(new DeepCheckup({ executor, stateDir }).preflight().ready, false);
});

function journalFixture(t, overrides) {
  const stateDir = mkdtempSync(join(tmpdir(), 'coo-deep-journal-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const { executor, count } = fixture(overrides);
  const open = () => new DeepCheckup({ executor, stateDir });
  const path = join(stateDir, 'deep-checkup.json');
  return { open, count, path, read: () => JSON.parse(readFileSync(path, 'utf8')),
    write: value => writeFileSync(path, JSON.stringify(value)) };
}

test('missing or contradictory metering evidence cannot be reviewed or replaced by a new run', async t => {
  const { open, read, write } = journalFixture(t, { execute: async () => ({ ok: false, httpStatus: 429 }) });
  const engine = open();
  launch(engine); await engine.task;
  const paused = read();
  for (const mutate of [
    r => { delete r.unsettled; },
    r => { r.unsettled = null; r.usage.complete = true; },
    r => { r.unsettled.inputTokens = 0; },
    r => { r.unsettled.outputTokens = 0; },
    r => { r.requests = 0; r.results = []; },
    r => { r.requests = 3; },
    r => { r.usage.complete = true; },
    r => { r.results = []; r.unsettled = null; r.state = 'running'; r.usage.complete = true; },
    r => { r.results[0].reason = 'request-failed'; r.unsettled = null; },
  ]) {
    const record = structuredClone(paused);
    mutate(record); write(record);
    const observer = open();
    assert.equal(observer.status().loadError, true);
    assert.deepEqual(observer.preflight().blockers, ['storage-invalid']);
    assert.equal(observer.reviewUsage({ acknowledged: true, runId: paused.id }).ok, false);
    assert.deepEqual(read(), record);
  }
});

test('legacy interruption between paid calls is distinct from an unreported attempt', async t => {
  const { open, read, write } = journalFixture(t);
  const engine = open();
  launch(engine, { groups: ['working-memory'] }); await engine.task;
  const old = { ...read(), state: 'interrupted', reason: 'process-restarted' };
  old.usage.complete = false;
  write(old);
  assert.equal(open().preflight().ready, true);
  old.requests++;
  write(old);
  assert.equal(open().status().loadError, true);
});

test('an ownerless legacy record between requests still needs a stopped-host confirmation but no usage receipt', async t => {
  const { open, read, write, count } = journalFixture(t);
  const old = open();
  launch(old, { groups: ['working-memory'] }); await old.task;
  const record = { ...read(), state: 'running', endedAt: null, current: null };
  record.results.pop();
  record.requests--;
  write(record);
  const before = count();
  const engine = open();
  assert.deepEqual(engine.preflight().blockers, ['legacy-owner-unknown']);
  const ack = { runId: record.id, acknowledged: true };
  assert.equal(engine.reviewUsage(ack).ok, false);
  assert.deepEqual(read(), record);
  assert.equal(engine.reviewUsage({ ...ack, legacyStoppedVersion: engine.status().legacyVersion }).ok, true);
  assert.equal(read().state, 'interrupted');
  assert.equal(read().usage.complete, true);
  assert.equal(read().reviewedAt, undefined);
  assert.equal(engine.preflight().ready, true);
  assert.equal(count(), before);
});

test('executor details and legacy journal details never expose free text to disk, status or export', async t => {
  const unsafe = 'HTTP 429: user@example.invalid API_KEY=FAKE';
  const { open, read, write } = journalFixture(t, { execute: async () => ({ ok: false, httpStatus: 429, detail: unsafe }) });
  const engine = open();
  launch(engine); await engine.task;
  const saved = read();
  assert.equal(saved.reasonDetail, 'HTTP 429');
  assert.doesNotMatch(JSON.stringify(saved), /example\.invalid|FAKE/);
  saved.reasonDetail = unsafe;
  saved.results[0].detail = unsafe;
  write(saved);
  const restored = open();
  assert.doesNotMatch(JSON.stringify(restored.status()), /example\.invalid|FAKE/);
  assert.doesNotMatch(deepReportText(saved), /example\.invalid|FAKE/);
  const inventory = { status: 'ready', rows: [{ id: 'memory', label: 'test@example.invalid', version: 'API_KEY=FAKE' }] };
  assert.doesNotMatch(deepReportText(saved, inventory), /example\.invalid|FAKE/);
  assert.equal(restored.reviewUsage({ runId: saved.id, acknowledged: true }).ok, true);
  assert.doesNotMatch(JSON.stringify(read()), /example\.invalid|FAKE/);
});

test('a returning request cannot replace a newer pending journal or issue a second request', async t => {
  const gate = Promise.withResolvers();
  let attempts = 0;
  const { open, read, write } = journalFixture(t, { execute: async ({ testCase }) => {
    attempts++;
    await gate.promise;
    return successfulResponse(testCase);
  } });
  const owner = open();
  launch(owner);
  assert.equal(owner.status().canStop, true);
  const replacement = { ...read(), id: '12345678-1234-1234-1234-123456789012',
    state: 'paused', reason: 'provider-rate-limit', current: null };
  delete replacement.ownerPid;
  replacement.usage.complete = false;
  replacement.results = [{ id: owner.run.current, group: owner.run.groups[0], outcome: 'invalid', reason: 'usage-unavailable' }];
  write(replacement);
  gate.resolve();
  await owner.task;
  assert.equal(attempts, 1);
  assert.deepEqual(read(), replacement);
  assert.equal(owner.status().run.id, replacement.id);
  assert.equal(owner.status().canStop, false);
  assert.deepEqual(owner.preflight().blockers, ['previous-usage-unsettled']);
});

test('a prepared plan cannot be rebound to a changed journal even after refreshing status', async t => {
  const { open, read, write, count } = journalFixture(t);
  const engine = open();
  launch(engine, { groups: ['instructions'] }); await engine.task;
  const previous = count();
  const { plan } = engine.preflight();
  const record = read();
  record.usage.outputTokens++;
  write(record);
  engine.status();
  assert.equal(engine.start({ planId: plan.id, disclosureHash: plan.disclosureHash, accepted: true }).ok, false);
  assert.equal(count(), previous);
  assert.deepEqual(read(), record);
});

test('a transient final write failure retries only the owner’s journal, never a model request', async t => {
  let attempts = 0;
  const { open, path, read } = journalFixture(t, { execute: async () => {
    attempts++;
    writeFileSync(path + '.tmp', 'busy', { flag: 'wx' });
    return { ok: false, httpStatus: 429 };
  } });
  const owner = open();
  const { runId } = launch(owner);
  await owner.task;
  assert.equal(read().state, 'running');
  const observer = open();
  assert.equal(observer.status().run.state, 'running');
  assert.equal(owner.status().storageError, true);
  assert.deepEqual(owner.preflight().blockers, ['storage-unavailable']);
  assert.equal(owner.reviewUsage({ runId, acknowledged: true }).ok, false);
  assert.equal(readFileSync(path + '.tmp', 'utf8'), 'busy');
  unlinkSync(path + '.tmp');
  assert.equal(owner.status().storageError, false);
  assert.equal(observer.status().run.state, 'paused');
  assert.deepEqual(owner.preflight().blockers, ['previous-usage-unsettled']);
  assert.equal(owner.reviewUsage({ runId, acknowledged: true }).ok, true);
  assert.equal(owner.preflight().ready, true);
  assert.equal(attempts, 1);
});

test('duplicate answers and foreign cases cannot stand in for a completed suite', async t => {
  const { open, read, write } = journalFixture(t);
  const owner = open();
  launch(owner, { groups: ['instructions'] }); await owner.task;
  const original = read();
  for (const edit of [
    r => { r.results.fill(r.results[0]); },
    r => { r.results[0].id = 'instructions-4'; },
    r => { r.results[0].group = 'context'; },
    r => { r.results[0].id = 'working-memory-0'; },
    r => { r.groups.push('instructions'); },
    r => { r.results.pop(); r.requests--; r.plannedByGroup.instructions--; r.totals.requests--; },
  ]) {
    const broken = structuredClone(original);
    edit(broken); write(broken);
    assert.equal(open().status().loadError, true);
    assert.deepEqual(open().preflight().blockers, ['storage-invalid']);
    assert.deepEqual(read(), broken);
  }
});

test('old legacy tmp survives recovery, and the new lock cannot be reclaimed from a live writer', async t => {
  const { open, path, read, count } = journalFixture(t);
  writeFileSync(path + '.tmp', 'old incomplete bytes');
  utimesSync(path + '.tmp', new Date(0), new Date(0));
  const lock = path + '.lock';
  mkdirSync(lock);
  const marker = pid => join(lock, 'writer-' + pid + '-23dbda31-f615-4061-8bd9-6accb42000af');
  writeFileSync(marker(process.pid), 'pending');
  const engine = open();
  const { plan } = engine.preflight();
  assert.equal(engine.start({ planId: plan.id, disclosureHash: plan.disclosureHash, accepted: true }).ok, false);
  assert.equal(count(), 0);
  assert.equal(readFileSync(marker(process.pid), 'utf8'), 'pending');
  unlinkSync(marker(process.pid));
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(child.status, 0);
  writeFileSync(marker(child.pid), 'orphaned pending write');
  const next = open();
  launch(next, { groups: ['instructions'] }); await next.task;
  assert.equal(count(), 4);
  assert.equal(read().state, 'completed');
  assert.equal(readFileSync(path + '.tmp', 'utf8'), 'old incomplete bytes');
});
