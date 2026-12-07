import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';
import { collectPassiveDiagnostics } from '../src/passive-diagnostics.mjs';
import panels from '../dist/webui.js';

for (const [panel, headline] of [['tokens', 'Token 消耗'], ['memory-coverage', '记忆状态'], ['context-fit', '上下文适配']]) {
  test(`${panel} mounts unknown states without invented measurements or plugin claims`, async () => {
    globalThis.document = new FakeDocument(); const ctx = makeCtx({});
    const empty = collectPassiveDiagnostics({ dataDir: 'a-path-that-does-not-exist', snapshot: {}, now: Date.parse('2026-11-27T10:00:00Z') });
    ctx.invoke = async (method) => method === 'passiveReport' ? { ok: true, report: empty } : { ok: false, error: 'unavailable' };
    await panels.panels[panel].mount(ctx);
    assert.match(ctx.root.textContent, new RegExp(headline)); assert.match(ctx.root.textContent, /未知|未核实|不可测/);
    assert.doesNotMatch(ctx.root.textContent, /已检测.*鱼脑|记忆准确率|总体健康.*100/); ctx._abort();
  });
}

test('context-fit distinguishes tight target headroom from healthy P90 compaction range and avoids green/blue typo', async () => {
  globalThis.document = new FakeDocument(); const ctx = makeCtx({});
  const rep = collectPassiveDiagnostics({ dataDir: 'missing', snapshot: {} });
  rep.context = {
    ...rep.context,
    configured: 256000, modelWindow: 256577, softRatio: 0.85, keepRatio: 0.25, softTarget: 217600,
    estimatedMedianInput: 174600, p90Input: 213400, maxObservedInput: 281300, inputSamples: 2407,
    scaleMax: 281300, samplesNearTarget: 180, handoffs: 26, handoffSource: 'ready',
    medianToWindow: 174600 / 256577, p90ToWindow: 213400 / 256577, p90ToConfigured: 213400 / 256000,
  };
  ctx.invoke = async (method) => method === 'passiveReport' ? { ok: true, report: rep } : { ok: false };
  await panels.panels['context-fit'].mount(ctx);
  assert.match(ctx.root.textContent, /输出余量偏紧/);
  assert.match(ctx.root.textContent, /≤ 230\.9K/);
  assert.match(ctx.root.textContent, /蓝段为 0 → 中位 P50/);
  assert.doesNotMatch(ctx.root.textContent, /绿段/);
  ctx._abort();
});
