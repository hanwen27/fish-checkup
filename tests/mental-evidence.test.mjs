import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';
import { makeMentalCheckupPanel } from '../src/mental-webui.mjs';
import { collectMentalOverview, buildWellbeingQa } from '../src/mental-checkup.mjs';
import { buildOperationalQa } from '../src/operational-qa.mjs';

const context = { configured: 8500, modelWindow: 10000, p90Input: 5000, inputSamples: 30 };
const walk = (el) => [el, ...el.children.flatMap(walk)];
const quick = (runtimeStats, data = context) => buildOperationalQa({ runtimeStats, passive: { context: data } }).items[3];
function overview(pct, heavyPromptPct, contextWindow = 10000, language = 'zh') {
  const runtimePrompts = { prompts: [{ key: 'constitution', content: 'a'.repeat(pct * 400) }] };
  return collectMentalOverview({ snapshot: {}, runtimePrompts, heavyPromptPct, contextWindow, language });
}
async function render(t, data, language = 'zh', lastResult = null) {
  const prev = globalThis.document;
  globalThis.document = new FakeDocument();
  const ctx = makeCtx({ language });
  t.after(() => { ctx._abort(); globalThis.document = prev; });
  ctx.invoke = async (method) => method === 'mentalOverview' ? data : { ok: true, busy: false, lastResult };
  await makeMentalCheckupPanel().mount(ctx);
  const find = (cls) => walk(ctx.root).find((n) => n.className.split(' ').includes(cls));
  return { hero: find('sc-hero'), find, root: ctx.root };
}

for (const [pct, limit, heavy] of [[15, undefined, true], [18, 30, false], [30, 30, true], [9, 8, true], [14, 0, false], [16, 99, true]]) {
  test(`runtime threshold ${limit ?? 'default'} agrees at ${pct}% across four views`, async (t) => {
    const data = overview(pct, limit);
    const { runtimeStats, wellbeingQa } = data;
    assert.equal(runtimeStats.windowPct, pct);
    assert.equal(runtimeStats.level === 'heavy', heavy);
    assert.equal(wellbeingQa.items[0].status, heavy ? 'warn' : 'ok');
    assert.equal(quick(runtimeStats).status, heavy ? 'warn' : 'ok');
    const { hero, find } = await render(t, data);
    assert.equal(hero.textContent.includes('较重'), heavy);
    assert.equal(find('sc-mental-win-fill').className.includes('-warn'), heavy);
    assert.equal(find('sc-mental-score-top').textContent.includes('较重'), heavy);
    assert.doesNotMatch(hero.textContent, /规则禁令偏紧|心境平稳|状态舒展/);
  });
}

test('a token count alone cannot confirm context fit or prompt load', async (t) => {
  const data = overview(18, 15, null);
  assert.equal(data.runtimeStats.level, 'unknown');
  assert.equal(quick(data.runtimeStats, {}).status, 'unknown');
  assert.equal(quick(null, { ...context, modelWindow: null }).status, 'unknown');
  assert.equal(quick(null, { ...context, inputSamples: 2 }).status, 'unknown');
  const { hero, find } = await render(t, data);
  assert.match(hero.textContent, /窗口未知/);
  assert.doesNotMatch(find('sc-mental-score-top').textContent, /较重|轻量|适中/);
  assert.equal(find('sc-mental-win-fill'), undefined);
});

for (const language of ['zh', 'en']) {
  test(`separate missing mood, rule and phrase evidence in ${language}`, async (t) => {
    const data = overview(11, 15, 10000, language);
    const partial = await render(t, data, language);
    const overclaim = /心境平稳|心境舒展|说话自然|无内耗|情绪平稳|状态舒展|规矩宽松|no distress|natural tone|calm|mood steady/i;
    assert.doesNotMatch(partial.hero.textContent, overclaim);
    assert.match(partial.hero.textContent, /待补充|待采样|pending|more samples/i);
    assert.ok(partial.find('sc-qa-head').children.at(-1).className.includes('-unknown'));
    data.wellbeingQa.items.forEach((item) => { item.status = 'ok'; });
    data.fishBagu = { status: 'ok', state: 'ready', scannedSamples: 8, hitCount: 0 };
    const full = await render(t, data, language);
    assert.doesNotMatch(full.hero.textContent, overclaim);
    assert.match(full.hero.textContent, /未命中|no .*hits/i);
    const past = await render(t, data, language, { ok: true, result: { moodLevel: 'attention', headline: 'Earlier finding' } });
    assert.match(past.hero.textContent, /上次深读|last review/i);
  });
}

test('prior reviews show a date, bounded conclusions, and unknown usage rather than invented zeroes', async t => {
  const data = overview(11, 15);
  const scan = (moodLevel, generatedAt, usage) => render(t, data, 'zh', {
    ok: true, generatedAt, usage, result: { moodLevel, headline: '材料有限' },
  });
  const old = await scan('healthy', '2026-12-01T05:00:00.000Z', { inputTokens: 87 });
  assert.match(old.hero.textContent, /上次深读.*2026/);
  const report = old.find('sc-mental-report-card').textContent;
  assert.match(report, /2026/);
  assert.match(report, /输入 87.*输出 未知/);
  assert.doesNotMatch(report, /状态舒展|零落盘|87 \/ 0/);
  const partial = await scan('other', 'bad-time', { outputTokens: 0 });
  const second = partial.find('sc-mental-report-card').textContent;
  assert.doesNotMatch(second, /Invalid Date|建议留意|建议多关心/);
  assert.match(second, /时间未知/);
  assert.match(second, /输入 未知.*输出 0/);
  assert.match(second, /未评级|无法判断|待确认/);
});

test('a diary cannot substitute for mood measurements, and a mean does not prove stability', () => {
  const snapshot = { memory: { emotions: { meanValence: 0.12, trend: -0.3 } } };
  const ask = (moodRecords) => buildWellbeingQa({ snapshot, rhythm: { notesActive: 3, moodRecords } }).items[2];
  assert.equal(ask(0).status, 'unknown');
  assert.doesNotMatch(ask(5).answer, /平稳|正常/);
});

test('review requires a new confirmation after file changes and after an attempt', async t => {
  const data = overview(11);
  data.deepCapability = { ready: true, openCodeGo: true };
  data.files = ['notes', 'rules'].map(id => ({ id, label: id, exists: true, defaultSelected: true, chars: 30, estTokens: 20 }));
  const { root } = await render(t, data);
  const controls = () => walk(root).filter(n => n.tagName === 'INPUT' && n.type === 'checkbox');
  const launch = () => walk(root).find(n => n.tagName === 'BUTTON' && n.textContent.includes('调用模型'));
  assert.match(root.textContent, /OpenCode Go.*未验证订阅/);
  assert.doesNotMatch(root.textContent, /少量 Token|绝不落盘/);
  const [confirm, file] = controls();
  confirm.checked = true; confirm.listeners.change[0]();
  assert.equal(launch().disabled, false);
  file.checked = false; file.listeners.change[0]();
  assert.equal(launch().disabled, true);
  assert.equal(confirm.checked, false);
  confirm.checked = true; confirm.listeners.change[0]();
  await launch().listeners.click[0]();
  assert.equal(controls()[0].checked, false);
  assert.equal(launch().disabled, true);
});
