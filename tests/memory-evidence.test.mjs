import test from 'node:test';
import assert from 'node:assert/strict';
import * as diagnostics from '../src/passive-diagnostics.mjs';
import { makePassivePanel } from '../src/passive-webui.mjs';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';

test('only three or more active retrievals can trigger a low-hit warning with classified logs', () => {
  const signal = (total, hitRate) => diagnostics.memoryRetrievalSignal({
    triggers: { tool: { total, hitRate }, groupAuto: { total: 200, hitRate: 0 } },
    retrievals: 205, hitRate: 0.01,
  });
  assert.deepEqual(signal(3, 1 / 3), { source: 'tool', enough: true, lowHit: true, rate: 1 / 3 });
  assert.equal(signal(2, 0).lowHit, false);
  assert.equal(signal(3, 0.35).lowHit, false);
  assert.equal(signal(3, null).enough, false);
  assert.equal(signal(10, 0.9).lowHit, false);
  assert.equal(diagnostics.memoryRetrievalSignal({ triggers: {}, hitRate: 0, retrievals: 10 }).lowHit, false);
});

test('legacy hit rates remain usable unless explicitly undersampled or invalid', () => {
  const signal = diagnostics.memoryRetrievalSignal;
  assert.deepEqual(signal({ hitRate: 0.1 }), { source: 'aggregate', enough: true, lowHit: true, rate: 0.1 });
  for (const retrievals of [0, 1, 2]) assert.equal(signal({ hitRate: 0, retrievals }).lowHit, false);
  assert.equal(signal({ hitRate: 0, retrievals: 3 }).lowHit, true);
  for (const hitRate of [null, NaN, -0.1, 1.1, '0']) assert.equal(signal({ hitRate }).rate, null);
});

const ready = { state: 'ready', readable: 4, sampled: 4 };
const report = (base, retrieve, entries) => diagnostics.buildMemoryReport({
  memory: { ok: true, base, retrieve, entries },
});

test('directory access, partial file access and missing samples are separate evidence', () => {
  for (const [base, reason] of [
    [{ state: 'missing' }, /目录不存在/],
    [{ state: 'ready', sampled: 0, readable: 0 }, /暂无.*样本/],
    [{ ...ready, readable: 0 }, /0\/4/],
    [{ ...ready, readable: 2 }, /2\/4/],
    [{ ...ready, blockedDirs: 1 }, /子目录/],
    [{ ...ready, constitution: false }, /CONSTITUTION/],
  ]) {
    const data = report(base);
    assert.notEqual(data.overview.tone, 'ok');
    assert.match(data.overview.headline, reason);
    assert.doesNotMatch(JSON.stringify(data), /读写正常|运行正常|记忆状态正常/);
  }
  assert.equal(report({ ...ready, readable: 2 }).workspace.partial, true);
  assert.equal(report(ready).workspace.sampled, 4);
  assert.match(report(ready).overview.headline, /未测试写入/);
});

test('the memory overview names the relevant low-hit signal and separates it from file health', () => {
  const active = { tool: { total: 4, hits: 1, hitRate: 0.25 }, groupAuto: { total: 100, hitRate: 0 } };
  const poor = report(ready, { triggers: active, total: 104, hitRate: 0.01 }, { recent: 8 });
  assert.equal(poor.overview.tone, 'warn');
  assert.match(poor.overview.headline, /主动检索.*25%.*偏低/);
  assert.match(poor.overview.headline, /近期.*8 条/);
  assert.equal(poor.rows[0].status, 'observed');
  const legacy = report(ready, { total: 10, hitRate: 0.2 });
  assert.match(legacy.overview.headline, /综合检索.*20%.*偏低/);
  for (const tool of [{ total: 2, hitRate: 0 }, { total: 10, hitRate: 0.4 }]) {
    const classified = report(ready, { triggers: { ...active, tool }, hitRate: 0.01, total: 110 });
    assert.doesNotMatch(classified.overview.headline, /偏低/);
  }
});

test('the mounted memory card shows both partial access and low hits without promising writes', async (t) => {
  const previous = globalThis.document;
  globalThis.document = new FakeDocument();
  const ctx = makeCtx();
  t.after(() => {
    ctx._abort();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const memory = report({ ...ready, readable: 3 }, { triggers: { tool: { total: 4, hits: 0, hitRate: 0 } } });
  ctx.invoke = async () => ({ ok: true, report: { memory, usage: {}, sampleDays: 14, generatedAt: 0 } });
  await makePassivePanel('memory').mount(ctx);
  const text = ctx.root.textContent;
  assert.match(text, /部分不可读/);
  assert.match(text, /3\/4/);
  assert.match(text, /主动检索.*偏低/);
  assert.match(text, /未测试写入/);
  assert.doesNotMatch(text, /读写正常|运行正常|记忆状态正常|原生直读|0 启用 \/ 0 已装/);
});
