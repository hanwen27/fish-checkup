import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CheckupWorld } from '../src/world.ts';
import { DeepCheckup } from '../src/deep-checkup.mjs';
import { makeDeepCases, scoreDeepCase } from '../src/deep-cases.mjs';
import { makeDeepCheckupPanel } from '../src/deep-webui.mjs';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';

function all(node) { return [node, ...node.children.flatMap(all)]; }
function button(ctx, label) { return all(ctx.root).find(n => n.tagName === 'BUTTON' && n.textContent === label); }
function useGlobal(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
}
async function mount(t, engine = new DeepCheckup({ save() {} })) {
  useGlobal(t, 'document', new FakeDocument());
  const ctx = makeCtx({});
  t.after(ctx._abort);
  ctx.invoke = async (method, args = []) => {
    if (method === 'deepStatus') return engine.status();
    if (method === 'deepPreflight') return engine.preflight(args[0]);
    if (method === 'deepReviewUsage') return engine.reviewUsage(args[0]);
    if (method === 'agentPack') return { ok: true, text: 'redacted' };
    return { ok: false, error: 'unavailable' };
  };
  await makeDeepCheckupPanel().mount(ctx);
  return ctx;
}

test('an observer shows progress without offering to stop or review a different instance’s run', async t => {
  const run = { state: 'running', id: 'other-run', requests: 1, totals: { requests: 3 },
    usage: { inputTokens: 0, outputTokens: 0, complete: true }, results: [],
    unsettled: { inputTokens: 500, outputTokens: 512 } };
  const ctx = await mount(t, { status: () => ({ ok: true, run, canStop: false }) });
  assert.equal(button(ctx, '停止测试').disabled, true);
  assert.match(ctx.root.textContent, /仅显示进度/);
  assert.equal(button(ctx, '去核对上次用量'), undefined);
});

test('legacy recovery binds the stopped-host confirmation to the displayed journal snapshot', async t => {
  let accepted;
  const run = { state: 'running', id: 'old-run', startedAt: Date.now(), usage: { inputTokens: 10, outputTokens: 2 } };
  const ctx = await mount(t, {
    status: () => ({ ok: true, run, legacyVersion: 'legacy-snapshot' }),
    preflight: () => ({ ok: true, ready: false, blockers: ['legacy-owner-unknown'] }),
    reviewUsage: input => { accepted = input; return { ok: true }; },
  });
  assert.match(ctx.root.textContent, /旧版实例均已退出/);
  const confirm = button(ctx, '确认核对并重新预检');
  assert.equal(confirm.disabled, true);
  const check = all(ctx.root).find(el => el.className === 'sc-usage-reviewed');
  check.checked = true;
  check.listeners.change[0]();
  await confirm.listeners.click[0]();
  assert.deepEqual(accepted, { runId: run.id, acknowledged: true, legacyStoppedVersion: 'legacy-snapshot' });
});

test('manual review requires an unchecked acknowledgement, then only prepares a new plan', async t => {
  const engine = new DeepCheckup({ save() {} });
  const pending = { inputTokens: 879, outputTokens: 512, maxCostCny: 0 };
  engine.run = { state: 'interrupted', startedAt: Date.now(), id: 'fixture-id', unsettled: pending,
    usage: { inputTokens: 20, outputTokens: 7, complete: false }, results: [], groups: ['instructions'],
    plannedByGroup: { instructions: 4 }, totals: { requests: 4 }, requests: 1 };
  const ctx = await mount(t, engine);
  const confirm = button(ctx, '确认核对并重新预检');
  assert.ok(confirm);
  assert.equal(confirm.disabled, true);
  assert.match(ctx.root.textContent, /879/);
  assert.match(ctx.root.textContent, /未回报.*未知/);
  const check = all(ctx.root).find(el => el.className === 'sc-usage-reviewed');
  assert.ok(!check.checked);
  check.checked = true;
  check.listeners.change[0]();
  assert.equal(confirm.disabled, false);
  await confirm.listeners.click[0]();
  assert.ok(engine.run.reviewedAt);
  assert.equal(engine.task, undefined);
  assert.equal(button(ctx, '确认核对并重新预检'), undefined);
  assert.equal(button(ctx, '开始深度体检').disabled, true);
  assert.match(ctx.root.textContent, /已确认.*未知/);
});

test('deep fallback can get the same diagnostic pack as hardware without opening ordinary report routes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fish-checkup-entry-'));
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: dir, homeDir: dir, memoryDir: dir });
  t.after(async () => { await world.stop(); rmSync(dir, { recursive: true, force: true }); });
  await world.start({ modelFacts: { model: () => 'fixture', contextWindow: () => 32000 }, log: { info() {} } });
  const pack = await world.invoke('deep-checkup', 'agentPack', ['zh']);
  assert.equal(pack.ok, true);
  assert.ok(pack.text.length);
  assert.deepEqual(pack, await world.invoke('hardware', 'agentPack', ['zh']));
  assert.equal((await world.invoke('deep-checkup', 'report', [])).error, 'unknown-deep-method');
});

test('deep alternatives open the mental checkup and hardware overview', async t => {
  const ctx = await mount(t);
  const views = [];
  ctx.navigate = view => views.push(view);
  for (const name of ['去心理体检 / 奇遇小测', '回运行健康总览']) await button(ctx, name).listeners.click[0]();
  assert.deepEqual(views, ['mental-checkup', 'hardware']);
});

test('copying the pack confirms a write only after clipboard success', async t => {
  const ctx = await mount(t);
  const copy = button(ctx, '复制 AI 排障包');
  const navigator = {};
  useGlobal(t, 'navigator', navigator);
  await copy.listeners.click[0]();
  assert.match(copy.textContent, /复制失败|剪贴板不可用/);
  navigator.clipboard = { writeText: async () => { throw Error('denied'); } };
  await copy.listeners.click[0]();
  assert.match(copy.textContent, /复制失败/);
  let written;
  navigator.clipboard.writeText = async text => { written = text; };
  await copy.listeners.click[0]();
  assert.equal(written, 'redacted');
  assert.match(copy.textContent, /已复制/);
  ctx.invoke = async () => ({ ok: false, error: 'pack-unavailable' });
  await copy.listeners.click[0]();
  assert.match(copy.textContent, /复制失败|生成失败/);
});

test('suite counts match the actual case bank even with no executor or after deselection', async t => {
  const ctx = await mount(t);
  const cases = makeDeepCases('fixture');
  const labels = { context: '上下文', instructions: '指令', 'working-memory': '事实', comprehension: '逻辑', 'tool-calling': '工具' };
  for (const [group, label] of Object.entries(labels)) {
    const count = cases.filter(row => row.group === group).length;
    assert.ok(ctx.root.textContent.includes(label + ' ' + count + '题'), group);
  }
  const checkbox = all(ctx.root).find(n => n.type === 'checkbox');
  checkbox.checked = false;
  checkbox.listeners.change[0]();
  const remaining = cases.filter(row => row.group !== 'context').length;
  assert.ok(ctx.root.textContent.includes('已选 ' + remaining + ' / ' + cases.length + ' 题'));
});

for (const kind of ['one-tool-fail', 'nearly-all-invalid', 'partial']) {
  test(`deep report never gives a general all-clear for ${kind}`, async t => {
    const engine = new DeepCheckup({ save() {} });
    const cases = makeDeepCases('report-test');
    const groups = [...new Set(cases.map(c => c.group))];
    const plannedByGroup = Object.fromEntries(groups.map(key => [key, cases.filter(c => c.group === key).length]));
    const results = (kind === 'partial' ? cases.slice(0, 1) : cases).map((c, index) => {
      const wrong = kind === 'one-tool-fail' && c === cases.find(x => x.group === 'tool-calling');
      const missing = kind === 'nearly-all-invalid' && index > 0;
      return { id: c.id, group: c.group, outcome: wrong ? 'fail' : missing ? 'invalid' : 'pass',
        reason: wrong ? 'tool-not-called' : missing ? 'request-failed' : 'match' };
    });
    engine.run = { id: 'report-id', state: kind === 'partial' ? 'paused' : 'completed', groups, plannedByGroup,
      usage: { inputTokens: 100, outputTokens: 20, complete: true }, results, totals: { requests: cases.length }, requests: results.length };
    const ctx = await mount(t, engine);
    await button(ctx, '结果报告').listeners.click[0]();
    const hero = all(ctx.root).find(n => n.className?.split(' ').includes('sc-deep-hero'));
    assert.doesNotMatch(hero.textContent, /状态正常|均正常|已测项正常/);
    assert.match(hero.textContent, kind === 'one-tool-fail' ? /需复测/ : /证据不足|未完成/);
    if (kind === 'partial') assert.ok(!all(ctx.root).some(n => n.className?.includes('sc-deep-kpi-ok')));
  });
}

test('deep report explains fenced JSON scoring and avoids stale pause progress', async t => {
  const first = makeDeepCases('fixture', ['instructions'])[0];
  const fenced = '```json\n' + JSON.stringify(first.expected) + '\n```';
  assert.equal(scoreDeepCase(first, fenced).outcome, 'pass');
  assert.equal(scoreDeepCase(first, 'extra ' + JSON.stringify(first.expected)).reason, 'format');
  const executor = {
    inspect: () => ({ model: 'fixture', fingerprint: 'v1', dataScope: 'synthetic', contextWindow: 128000,
      capabilities: Object.fromEntries(['isolated', 'noTools', 'noMemoryWrites', 'singleAttempt', 'hardLimits', 'usage', 'abort'].map(key => [key, true])) }),
    reserve: () => ({ inputTokens: 500, outputTokens: 512, maxCostCny: .001 }),
    execute: async () => ({ ok: true, text: 'extra {}', inputTokens: 100, outputTokens: 10, costCny: .001 }),
  };
  const engine = new DeepCheckup({ executor, save() {} });
  const { plan } = engine.preflight({ groups: ['instructions'] });
  engine.start({ planId: plan.id, disclosureHash: plan.disclosureHash, accepted: true });
  await engine.task;
  const ctx = await mount(t, engine);
  await button(ctx, '结果报告').listeners.click[0]();
  const text = ctx.root.textContent;
  assert.equal(text.includes('1/16'), false);
  assert.equal(text.includes('套了代码块'), false);
  assert.ok(/代码块.{0,14}(不会|不扣|允许|可以|不影响)|(?:剥离|去除|去掉).{0,10}代码块/.test(text));
});
