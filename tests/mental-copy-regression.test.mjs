import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';
import { buildWellbeingQa } from '../src/mental-checkup.mjs';
import { makeMentalCheckupPanel } from '../src/mental-webui.mjs';

const walk = (node) => [node, ...node.children.flatMap(walk)];

async function mount(t, { language = 'zh', clipboard } = {}) {
  const ctx = makeCtx({ language });
  const qa = buildWellbeingQa({
    language,
    runtimePrompts: { prompts: [
      { key: 'constitution', title: 'Private source', content: 'Never send mail to demo@example.org.' },
      { key: 'memory', title: 'Private memory', content: 'Never share this personal note.' },
    ] },
    runtimeStats: { windowPct: 24 },
  });
  const rules = qa.items.find((item) => item.id === 'rules');
  assert.ok(rules.snippets.length > 0);
  qa.items.find((item) => item.id === 'distress').snippets = [
    { source: 'Private diary', quote: 'Private thought', hit: 'thought' },
  ];

  for (const [key, value] of Object.entries({ document: new FakeDocument(), navigator: { clipboard } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  t.after(() => ctx._abort());
  ctx.invoke = async (method) => {
    if (method === 'mentalOverview') return {
      ok: true, companionName: 'Private name', wellbeingQa: qa, files: [],
      weight: { segments: [] }, deepCapability: { ready: false, blockers: [] },
    };
    return { ok: method === 'mentalStatus', busy: false, lastResult: null };
  };
  await makeMentalCheckupPanel().mount(ctx);
  const buttons = walk(ctx.root).filter((node) => node.className.includes('sc-mental-copy-rules'));
  return { buttons, rules, root: ctx.root };
}

test('only rules offer a prompt, even when a diary clue is present', async (t) => {
  const { buttons, root } = await mount(t);
  assert.match(root.textContent, /Private thought/);
  assert.equal(buttons.length, 1);
  assert.match(buttons[0].parentNode.textContent, /Never send/);
});

test('a failed legacy copy leaves no hidden prompt behind and retry clears the manual box', async (t) => {
  const { buttons: [button] } = await mount(t);
  document.execCommand = () => { throw Error('unsupported'); };
  await button.listeners.click[0]();
  assert.equal(document.body.children.length, 0);
  assert.match(button.parentNode.textContent, /手动复制/);
  document.execCommand = (command) => command === 'copy';
  await button.listeners.click[0]();
  assert.equal(document.body.children.length, 0);
  assert.equal(walk(button.parentNode).some((node) => node.tagName === 'TEXTAREA'), false);
  assert.match(button.textContent, /已复制/);
});

for (const language of ['zh', 'en']) {
  test(`copy advice includes the actual rule summary without private excerpts (${language})`, async (t) => {
    const copies = [];
    const { buttons: [button], rules } = await mount(t, { language, clipboard: {
      async writeText(value) { copies.push(value); },
    } });
    assert.equal(copies.length, 0);
    await button.listeners.click[0]();
    assert.equal(copies.length, 1);
    assert.ok(copies[0].includes(rules.detail));
    assert.ok(rules.tip && copies[0].includes(rules.tip));
    assert.doesNotMatch(copies[0], /Private|Never|personal note|demo@example|undefined/);
    if (language === 'en') assert.doesNotMatch(copies[0], /[\u4e00-\u9fff]/);
    assert.match(button.textContent, language === 'zh' ? /已复制/ : /Copied/);
  });
}

for (const language of ['zh', 'en']) {
  test(`clipboard ${language === 'zh' ? 'absent' : 'denied'} offers manual copy (${language})`, async (t) => {
    const clipboard = language === 'zh' ? undefined : { async writeText() { throw Error('denied'); } };
    const { buttons: [button], rules } = await mount(t, { language, clipboard });
    await button.listeners.click[0]();
    assert.doesNotMatch(button.textContent, /已复制|Copied/);
    const fallback = walk(button.parentNode).find((node) => node.tagName === 'TEXTAREA');
    assert.ok(fallback?.readOnly);
    assert.ok(fallback.value.includes(rules.detail));
    assert.doesNotMatch(fallback.value, /Private|personal note/);
    assert.match(button.parentNode.textContent, language === 'zh' ? /手动复制/ : /copy manually/i);
  });
}
