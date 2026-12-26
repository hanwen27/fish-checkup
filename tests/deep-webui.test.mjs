import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';
import { DeepCheckup, deepReportText } from '../src/deep-checkup.mjs';
import { makeDeepCheckupPanel } from '../src/deep-webui.mjs';
const panels = { panels: { 'deep-checkup': makeDeepCheckupPanel() } };

function all(node) { return [node, ...node.children.flatMap(all)]; }
function control(root, label) { return all(root).find((item) => item.tagName === 'BUTTON' && item.textContent === label); }
function setup(engine) {
  globalThis.document = new FakeDocument();
  const ctx = makeCtx({});
  ctx.invoke = async (method, args = []) => {
    if (method === 'deepStatus') return engine.status();
    if (method === 'deepPreflight') return engine.preflight(args[0]);
    if (method === 'deepStart') return engine.start(args[0]);
    if (method === 'deepStop') return engine.stop();
    throw Error(`unexpected: ${method}`);
  };
  return ctx;
}

test('unavailable native executor renders an honest blocker and disables model launch', async () => {
  const engine = new DeepCheckup({ model: () => 'native-model', save() {} });
  const ctx = setup(engine);
  await panels.panels['deep-checkup'].mount(ctx);
  assert.match(ctx.root.textContent, /无法检测|当前环境尚未就绪/);
  assert.match(ctx.root.textContent, /持久记忆/);
  assert.equal(control(ctx.root, '开始深度体检').disabled, true);
  await control(ctx.root, '结果报告').listeners.click[0]();
  assert.match(ctx.root.textContent, /尚无深度体检报告/);
  assert.doesNotMatch(ctx.root.textContent, /¥|费用|人民币|价格/);
  ctx._abort();
});

async function completedEngine(receipt = {}, options = {}) {
  const executor = {
    inspect: () => ({ model: 'fixture', fingerprint: 'v1', dataScope: '合成数据', contextWindow: 128000,
      capabilities: Object.fromEntries(['isolated', 'noTools', 'noMemoryWrites', 'singleAttempt', 'hardLimits', 'usage', 'abort'].map((key) => [key, true])) }),
    reserve: () => ({ inputTokens: 500, outputTokens: 512, maxCostCny: .001 }),
    execute: async ({ testCase }) => ({ ok: true, text: JSON.stringify(testCase.expected), inputTokens: 100, outputTokens: 10, costCny: null, costUsd: null, ...receipt }),
  };
  const engine = new DeepCheckup({ executor, save() {} });
  const plan = engine.preflight(options).plan;
  engine.start({ planId: plan.id, disclosureHash: plan.disclosureHash, accepted: true });
  await engine.task;
  return engine;
}

test('report explains results before evidence and never invents missing prices', async () => {
  const engine = await completedEngine();
  const ctx = setup(engine);
  await panels.panels['deep-checkup'].mount(ctx);
  for (const tab of ['启动前', '运行中', '结果报告']) {
    control(ctx.root, tab).listeners.click[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.doesNotMatch(ctx.root.textContent, /¥[0-9]|US\$[0-9]|实际费用为零/);
    if (tab === '运行中') assert.match(ctx.root.textContent, /服务端费用回报接口未回报完整金额，实际消费未知/);
    if (tab === '结果报告') assert.match(ctx.root.textContent, /费用金额：接口未回报完整金额，实际消费未知/);
  }
  assert.ok(ctx.root.textContent.indexOf('结果速读') < ctx.root.textContent.indexOf('分项结果与证据'));
  assert.match(ctx.root.textContent, /对你意味着什么/);
  assert.match(ctx.root.textContent, /记忆检测范围/);
  assert.match(ctx.root.textContent, /COO 原生记忆 · (?:未检测|隔离不写入)/);
  assert.match(ctx.root.textContent, /第三方记忆插件 · 未扫描 · 无法判定/);
  assert.match(ctx.root.textContent, /本轮覆盖/);
  assert.match(ctx.root.textContent, /建议下一步/);
  assert.match(ctx.root.textContent, /不代表所有复杂任务/);
  assert.match(ctx.root.textContent, /不能说明记忆插件/);
  assert.match(ctx.root.textContent, /证据强度/);
  assert.match(ctx.root.textContent, /无效请求/);
  ctx._abort();
});

test('progress, results and export agree on Go allowance, including a real zero charge', async () => {
  for (const receipt of [
    { costUsd: 0, listCostUsd: 0.0047, allowanceUsd: 0.0008, billingSource: 'go' },
    { allowanceUsd: 0.0008, billingSource: 'go' },
  ]) {
    const engine = await completedEngine(receipt, { groups: ['instructions'] });
    const line = engine.status().report.costSummary;
    assert.match(line, /服务端标记来源 go，套餐额度消耗 US\$0\.0032，未换算成人民币/);
    if (receipt.costUsd === 0) assert.match(line, /实际费用 US\$0，目录价 US\$0\.0188/);
    else assert.match(line, /实际费用未知/);
    assert.ok(deepReportText(engine.run).includes(line));
    const ctx = setup(engine);
    await panels.panels['deep-checkup'].mount(ctx);
    for (const tab of ['运行中', '结果报告']) {
      await control(ctx.root, tab).listeners.click[0]();
      assert.ok(ctx.root.textContent.includes(line), tab);
      assert.doesNotMatch(ctx.root.textContent, /¥|免费|undefined|NaN/);
    }
    ctx._abort();
  }
});

test('history identifies the original run and blocks an export after another run supersedes it', async t => {
  const engine = await completedEngine({}, { groups: ['instructions'] });
  engine.timezone = 'Asia/Shanghai';
  engine.run.startedAt = Date.parse('2026-12-04T09:04:23Z');
  const ctx = setup(engine);
  t.after(() => ctx._abort());
  const invoke = ctx.invoke;
  let exported;
  ctx.invoke = async (method, args) => {
    if (method !== 'deepText') return invoke(method, args);
    exported = args;
    return { ok: false, error: 'storage-changed' };
  };
  await panels.panels['deep-checkup'].mount(ctx);
  await control(ctx.root, '结果报告').listeners.click[0]();
  assert.match(ctx.root.textContent, /检测开始于 2026-12-04 17:04:23 GMT\+8/);
  assert.match(ctx.root.textContent, /成绩仅反映检测当时的模型、配置和所选题目/);
  assert.match(ctx.root.textContent, /Token 计量完整/);
  await control(ctx.root, '导出文字报告').listeners.click[0]();
  assert.deepEqual(exported, [engine.run.id]);
  assert.match(ctx.root.textContent, /检测记录已经更新，请刷新后再导出/);
});

test('quote enables consent, and changing a selected group invalidates it', async () => {
  const executor = {
    inspect: () => ({ model: 'fixture', fingerprint: 'v1', dataScope: '合成数据', contextWindow: 128000,
      capabilities: Object.fromEntries(['isolated', 'noTools', 'noMemoryWrites', 'singleAttempt', 'hardLimits', 'usage', 'abort'].map((key) => [key, true])) }),
    reserve: () => ({ inputTokens: 500, outputTokens: 512, maxCostCny: .001 }),
    execute: async () => { throw Error('not launched'); },
  };
  const engine = new DeepCheckup({ executor, save() {} });
  const ctx = setup(engine);
  await panels.panels['deep-checkup'].mount(ctx);
  const checks = all(ctx.root).filter((item) => item.tagName === 'INPUT' && item.type === 'checkbox');
  const consent = checks.at(-1);
  assert.equal(consent.disabled, false);
  assert.equal(control(ctx.root, '开始深度体检').disabled, true);
  consent.checked = true; consent.listeners.change[0]();
  assert.equal(control(ctx.root, '开始深度体检').disabled, false);
  checks[0].checked = false; checks[0].listeners.change[0]();
  assert.equal(control(ctx.root, '开始深度体检').disabled, true);
  assert.match(ctx.root.textContent, /待预检/);
  ctx._abort();
});

test('Go preflight warns that local protocol detection does not confirm usage eligibility', async t => {
  for (const missing of [true, false]) {
    const executor = {
      inspect: () => missing ? { blockers: ['opencode-go-key-unavailable'] }
        : { model: 'fixture', openCodeGo: true, fingerprint: 'v1', dataScope: '合成数据', contextWindow: 128000,
          capabilities: Object.fromEntries(['isolated', 'noTools', 'noMemoryWrites', 'singleAttempt', 'hardLimits', 'usage', 'abort'].map(key => [key, true])) },
      reserve: () => ({ inputTokens: 500, outputTokens: 512, maxCostCny: 0 }),
      execute: async () => assert.fail('must stay local'),
    };
    const ctx = setup(new DeepCheckup({ executor, save() {} }));
    t.after(() => ctx._abort());
    await panels.panels['deep-checkup'].mount(ctx);
    assert.match(ctx.root.textContent, missing ? /OpenCode Go 专用密钥/ : /OpenCode Go.*确认规则前不要发起真实请求/);
    assert.doesNotMatch(ctx.root.textContent, /少量 Token|已验证可用/);
    assert.equal(control(ctx.root, '开始深度体检').disabled, true);
  }
});
