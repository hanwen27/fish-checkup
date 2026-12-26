import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';
import { renderFishWatchSection } from '../src/fish-watch-webui.mjs';

const walk = (node) => [node, ...node.children.flatMap(walk)];
const matching = (node, cls) => walk(node).filter((item) => item.className.split(' ').includes(cls));
const rhythm = (pcts) => ['morning', 'day', 'evening', 'night'].map((key, i) => ({ key, label: key, pct: pcts[i] }));
function render(t, watch, language = 'zh') {
  const previous = globalThis.document;
  globalThis.document = new FakeDocument();
  const ctx = makeCtx({ language });
  t.after(() => {
    ctx._abort();
    if (previous) globalThis.document = previous;
    else delete globalThis.document;
  });
  return renderFishWatchSection(watch, ctx);
}

test('empty watch does not invent scores, an activity peak or a rhythm curve', (t) => {
  const ui = render(t, { habits: { sampleCount: 0, topBucket: 'day', rhythmBars: rhythm([null, null, null, null]) } });
  assert.deepEqual(matching(ui, 'sc-ed-vital-num').map((n) => n.textContent), ['—', '—', '—']);
  assert.equal(matching(ui, 'sc-ed-mini-fill').length, 0);
  assert.doesNotMatch(ui.textContent, /10:00|舒展平稳|自在不拘|紧绷|null|undefined|NaN/);
  assert.match(ui.textContent, /暂无|不足/);
  assert.equal(walk(ui).some((n) => n.tagName === 'SVG'), false);
});

test('mixed-window summaries do not claim a week or a successful copy after clipboard denial', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const clipboard = { async writeText() { throw Error('denied'); } };
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard }, configurable: true });
  t.after(() => previous ? Object.defineProperty(globalThis, 'navigator', previous) : delete globalThis.navigator);
  const ui = render(t, { weeklyReportText: 'Sample' }, 'en');
  const button = matching(ui, 'sc-ed-btn-primary')[0];
  assert.doesNotMatch(button.textContent, /weekly/i);
  await button.listeners.click[0]();
  assert.match(button.textContent, /failed|unavailable/i);
});

test('zero scores, zero change, and zero recent hits stay zero even with historical hits', (t) => {
  const ui = render(t, {
    gauges: { moodEase: 0, ruleEase: 0, ruleHits: 0 },
    scope: { recentDays: 14, olderDays: 45 },
    monthComparison: { recentAvgChars: 70, olderAvgChars: 70, recentDocs: 3, olderDocs: 4, deltaPct: 0 },
    favorites: [{ key: 'art', label: '绘画', recentHits: 0, totalHits: 30 }],
  });
  assert.deepEqual(matching(ui, 'sc-ed-mini-fill').map((n) => n.style.width), ['0%', '0%', '0%']);
  assert.equal(matching(ui, 'sc-ed-hair-cnt')[0].textContent, '0次');
  assert.equal(matching(ui, 'sc-ed-hair-fill')[0].style.width, '0%');
  assert.match(ui.textContent, /近 14 天.*3 份/);
  assert.match(ui.textContent, /15–45 天.*4 份/);
  assert.doesNotMatch(ui.textContent, /上月同期|跨月话量/);
});

for (const language of ['zh', 'en']) {
  test(`activity and mood report their own observation windows and sample counts (${language})`, (t) => {
    const ui = render(t, {
      gauges: { moodEase: 73, moodAvg: 0, ruleEase: null, ruleHits: null },
      scope: { moodDays: 21, moodSamples: 13, sampleDays: 7, sessionSamples: 8, recentDays: 14, olderDays: 45 },
      monthComparison: { recentDocs: 2, olderDocs: 0, recentAvgChars: 35, olderAvgChars: null, deltaPct: null },
      habits: { sampleCount: 8, topBucket: 'night', rhythmBars: rhythm([0, 25, 0, 75]) },
    }, language);
    assert.deepEqual(matching(ui, 'sc-ed-vital-num').map((n) => n.textContent), ['73', '—', '—']);
    assert.match(ui.textContent, /23:00–05:00/);
    assert.match(ui.textContent, /🌅 0%/);
    assert.doesNotMatch(ui.textContent, /30 天|30d|NaN|null|undefined|上月|Last month|Balanced constraints/);
    if (language === 'zh') {
      assert.match(ui.textContent, /近 21 天.*13 条/);
      assert.match(ui.textContent, /近 7 天.*8 (次|条).*请求/);
    } else {
      assert.match(ui.textContent, /21d.*13 (mood )?(records|samples)/i);
      assert.match(ui.textContent, /7d.*8 (main )?requests/i);
      assert.doesNotMatch(ui.textContent, /[\u4e00-\u9fff]/);
    }
  });
}
