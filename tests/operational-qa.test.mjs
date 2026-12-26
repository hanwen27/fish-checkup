import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOperationalQa } from '../src/operational-qa.mjs';
import { buildMemoryReport } from '../src/passive-diagnostics.mjs';
import { memoryHealth, stability } from '../src/hardware.mjs';

test('missing data remains unknown and insufficient', () => {
  const result = buildOperationalQa();
  assert.equal(result.state, 'insufficient');
  assert.deepEqual(result.items.map(({ status }) => status), ['unknown', 'unknown', 'unknown', 'unknown']);
  assert.match(result.items[0].answer, /耗时与调用样本还不够/);
  const insuffTool = buildOperationalQa({
    report: { hardware: { dimensions: [{ id: 'latency', state: 'unknown', score: null, headline: '只有 0 条成功调用带耗时' }] } },
    passive: { toolHealth: { status: 'insufficient' } },
  });
  assert.equal(insuffTool.items[0].status, 'unknown');

  const unstable = buildOperationalQa({
    report: { hardware: { dimensions: [{ id: 'stability', state: 'bad', score: 50.5, headline: '真实报错 44.2%', suggestion: '排查时段' }, { id: 'latency', state: 'ok', score: 95.9 }] } },
  });
  assert.equal(unstable.items[0].status, 'bad');
  assert.doesNotMatch(unstable.headline, /都在舒适区/);
});

test('usage comparison and low cache rate warn', () => {
  const report = { hardware: { dimensions: [{ id: 'cache', score: 1, state: 'ok' }] } };
  const higher = buildOperationalQa({ report, passive: { usage: { requests: 2, comparisons: [{ state: 'higher' }] } } });
  assert.equal(higher.items[1].status, 'warn');
  assert.match(higher.items[1].answer, /1\.5/);
  const lowCache = buildOperationalQa({ report, passive: { usage: { requests: 50, cacheKnown: 50, cacheRate: 0.4 } } });
  assert.equal(lowCache.items[1].status, 'warn');
  assert.match(lowCache.items[1].answer, /缓存命中率偏低/);
});

test('context target beyond model window is bad, while rare pre-compaction peaks stay ok', () => {
  const result = buildOperationalQa({ passive: { context: { configured: 200000, modelWindow: 128000 } } });
  assert.equal(result.items[3].status, 'bad');
  assert.equal(result.items[3].targetView, 'context-fit');

  const rarePeak = buildOperationalQa({
    report: { hardware: { dimensions: [{ id: 'context', state: 'ok', score: 92.9 }] } },
    runtimeStats: { totalEstTokens: 24000, windowPct: 3 },
    passive: { context: { configured: 200000, modelWindow: 1000000, p90Input: 132656, inputSamples: 1432, samplesNearTarget: 18 } },
  });
  assert.equal(rarePeak.items[3].status, 'ok');
  assert.match(rarePeak.items[3].answer, /舒适区/);

  const frequentNear = buildOperationalQa({
    runtimeStats: { totalEstTokens: 24000, windowPct: 3 },
    passive: { context: { configured: 200000, modelWindow: 1000000, p90Input: 175000, inputSamples: 100, samplesNearTarget: 22 } },
  });
  assert.equal(frequentNear.items[3].status, 'warn');
  assert.match(frequentNear.items[3].answer, /接近设定上限阈值/);
  assert.match(frequentNear.items[3].detail, /22 笔接近阈值/);
});

test('low memory retrieval recommends isolated deep checkup', () => {
  const result = buildOperationalQa({ passive: { memory: { telemetry: { hitRate: 0.2 } } } });
  assert.equal(result.items[2].status, 'warn');
  const lowMem = buildOperationalQa({ passive: { memory: { telemetry: { hitRate: 0.2 } } } });
  assert.equal(lowMem.items[2].status, 'warn');
  assert.equal(lowMem.items[2].targetView, 'deep-checkup');

  const noisyGroupOk = buildOperationalQa({
    passive: {
      memory: {
        overview: { workspace: { readable: true }, pluginCalls: 12 },
        telemetry: {
          hitRate: 0.002,
          triggers: {
            tool: { total: 12, hits: 10, injected: 10, hitRate: 10 / 12 },
            privateAuto: { total: 2663, hits: 86, injected: 86, hitRate: 86 / 2663 },
            groupAuto: { total: 7325, hits: 7, injected: 7, hitRate: 7 / 7325 },
          },
        },
      },
      usage: { requests: 10, cacheRate: 0.002 },
      context: { configured: 256000, modelWindow: 256000, p90Input: 212758 },
    },
  });
  assert.equal(noisyGroupOk.items[2].status, 'ok');
  assert.match(noisyGroupOk.items[2].detail, /10\/12/);
  assert.match(noisyGroupOk.items[1].detail, /0\.2%/);
  assert.match(noisyGroupOk.items[3].detail, /212,758 tokens/);
});

test('extension names and prefix changes cannot explain away low cache hits', () => {
  const result = buildOperationalQa({
    report: { hardware: { dimensions: [{ id: 'cache', prefixChanges: 2 }] } },
    passive: { usage: { requests: 100, cacheRate: 0.308 } },
    dynamicExtensions: ['生态箱', 'QQBot'],
  });
  assert.equal(result.items[1].status, 'warn');
  assert.match(result.items[1].detail, /前缀/);
  assert.doesNotMatch(JSON.stringify(result.items[1]), /属正常|并非配置出错|费用暂稳|费用偏高/);
});

test('zero cache hits stay visible and missing usage comparisons do not imply prices', () => {
  for (const language of ['zh', 'en']) {
    const cost = usage => buildOperationalQa({ language, passive: { usage }, dynamicExtensions: ['static-theme'] }).items[1];
    const zero = cost({ requests: 50, cacheKnown: 50, cacheRate: 0 });
    assert.equal(zero.status, 'warn');
    assert.match(zero.detail, /0%/);
    assert.doesNotMatch(zero.answer, /费用偏高|费用暂稳|cost ran higher|cost remains steady/);
    const sparse = cost({ requests: 500, cacheKnown: 1, cacheRate: 0 });
    assert.equal(sparse.status, 'unknown');
    assert.match(sparse.detail, /0%/);
    assert.match(sparse.detail, /50/);
    const missing = cost({ requests: 20, cacheRate: null, worldReported: [{ name: 'irrelevant' }] });
    assert.equal(missing.status, 'unknown');
    assert.doesNotMatch(missing.detail, /object Object|irrelevant/);
    const both = cost({ requests: 20, cacheRate: 0, comparisons: [{ state: 'higher' }] });
    assert.equal(both.status, 'warn');
    assert.match(both.answer, /1\.5/);
    assert.match(both.detail, /0%/);
    if (language === 'en') assert.doesNotMatch(JSON.stringify([zero, both, missing]), /[\u3400-\u9fff]/);
  }
});

test('missing or unreadable workspace wins over successful retrievals', () => {
  for (const state of ['missing', 'unreadable']) {
    const m = { base: { state, constitution: null, sampled: 0, readable: 0 }, ok: true,
      retrieve: { total: 6, hitRate: 1, triggers: { tool: { hits: 6, total: 6, hitRate: 1 } } } };
    const passive = { memory: buildMemoryReport({ memory: m }) };
    const report = { hardware: { dimensions: [memoryHealth(m)] } };
    for (const language of ['zh', 'en']) {
      const entry = buildOperationalQa({ language, passive, report }).items[2];
      assert.equal(entry.status, 'bad');
      assert.equal(entry.targetView, 'memory-coverage');
      assert.match(entry.answer, /目录|directory/);
    }
  }
});

test('file access and plugin calls cannot prove memory writes or recall', () => {
  const m = { base: { state: 'ready', constitution: true, sampled: 4, readable: 4 }, ok: true };
  const memory = buildMemoryReport({ memory: m });
  memory.overview.pluginCalls = 7;
  const report = { hardware: { dimensions: [memoryHealth(m)] } };
  const qa = telemetry => buildOperationalQa({ report, passive: { memory: { ...memory, telemetry } } });
  for (const telemetry of [null, { triggers: {} }, { retrievals: 2, hitRate: 0 }]) {
    const result = qa(telemetry);
    assert.equal(result.items[2].status, 'unknown');
    assert.doesNotMatch(result.headline, /都在舒适区/);
    assert.doesNotMatch(result.items[2].answer, /读写未见异常|管道正常/);
  }
  assert.equal(qa({ retrievals: 12, hitRate: 0 }).items[2].status, 'warn');
  assert.equal(qa({ retrievals: 12, hitRate: 0.8 }).items[2].status, 'ok');
  memory.workspace.partial = true;
  assert.equal(qa({ retrievals: 12, hitRate: 0.8 }).items[2].status, 'warn');
});

test('stability flag and diagnosis agree above the existing ten percent failure boundary', () => {
  for (const [failed, expected] of [[6, 'ok'], [9, 'warn'], [60, 'bad']]) {
    const d = stability({ ok: true, records: Array.from({ length: 60 }, (_, i) => ({
      role: 'main', ts: Date.now() - i * 1000, outcome: i < failed ? 'failed' : 'completed',
    })) });
    assert.equal(d.state, expected);
    assert.equal(buildOperationalQa({ report: { hardware: { dimensions: [d, { id: 'latency', state: 'ok', score: 90 }] } } }).items[0].status, expected);
  }
});

test('English output contains no Chinese leakage', () => {
  const result = buildOperationalQa({ language: 'en', runtimeStats: { totalEstTokens: 100, windowPct: 1 } });
  assert.doesNotMatch(JSON.stringify(result), /[\u3400-\u9fff]/);
});

test('all four jump labels match localized panel names', () => {
  for (const language of ['zh', 'en']) {
    const result = buildOperationalQa({
      language,
      report: { hardware: { dimensions: [{ id: 'latency', score: 95, state: 'ok' }] } },
      passive: { usage: { requests: 10 }, memory: { overview: { workspace: { readable: true } } } },
      runtimeStats: { totalEstTokens: 100, windowPct: 1 },
    });
    assert.deepEqual(result.items.map((entry) => entry.targetLabel), language === 'en'
      ? ['Stability & latency details', 'View usage', 'Memory status', 'Context fit']
      : ['稳定性与延迟细节', '查看用量', '记忆状态', '上下文适配']);
    assert.equal(result.items[2].targetView, 'memory-coverage');
    for (const memory of [
      { overview: { workspace: { readable: false } } },
      { telemetry: { triggers: { tool: { total: 4, hits: 4, hitRate: 1 } } } },
    ]) {
      const entry = buildOperationalQa({ language, passive: { memory } }).items[2];
      assert.equal(entry.targetView, 'memory-coverage');
      assert.equal(entry.targetLabel, language === 'en' ? 'Memory status' : '记忆状态');
    }
  }
});

test('localization inputs and score ring bonus labels', async () => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const qa = readFileSync(new URL('../src/operational-qa.mjs', import.meta.url), 'utf8');
  const helper = qa.slice(qa.indexOf('const text ='), qa.indexOf('const item ='));
  const localize = runInNewContext(`${helper}; text`);
  for (const language of ['zh', 'en']) {
    const expected = language === 'en' ? 'Memory status' : '记忆状态';
    assert.equal(localize(language, expected), expected);
    assert.equal(localize(language, ['记忆状态', 'Memory status']), expected);
    assert.equal(localize(language, { zh: '记忆状态', en: 'Memory status' }), expected);
  }
  const ui = readFileSync(new URL('../dist/webui.js', import.meta.url), 'utf8');
  assert.match(ui, /'memory-coverage', zh \? '记忆状态' : 'Memory status'/);
  const fn = ui.match(/function scoreRing\([\s\S]*?\r?\n\}/)?.[0];
  assert.ok(fn, 'scoreRing function must be present in the built WebUI');
  const document = { createElementNS: () => ({ children: [], setAttribute() {}, append(child) { this.children.push(child); } }) };
  const scoreRing = runInNewContext(`${fn}; scoreRing`, { document });
  for (const score of [0, 99, 100, 101, 102, 103, 104, 105, NaN]) {
    assert.equal(scoreRing(score).children.at(-1).textContent, score > 100 ? `MAX+${score - 100}` : '/100');
  }
});
