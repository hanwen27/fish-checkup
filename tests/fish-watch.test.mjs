import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { buildFishWatch } from '../src/fish-watch.mjs';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';
import ui from '../dist/webui.js';

const nodes = (root) => [root, ...root.children.flatMap(nodes)];

test('buildFishWatch aggregates local topics, catchphrases, addressing, lingering thoughts, and separates facts from fun commentary', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fish-watch-'));
  t.after(() => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, 'notes'), { recursive: true });
  mkdirSync(join(dir, 'partner'), { recursive: true });

  const now = Date.UTC(2026, 11, 19, 12, 0, 0);
  const oldMs = now - 25 * 86_400_000;

  const oldNote = join(dir, 'notes', '2026-11-24.md');
  writeFileSync(oldNote, '今天和朋友一起调试代码，不过说真的有点累。');
  utimesSync(oldNote, new Date(oldMs), new Date(oldMs));

  writeFileSync(join(dir, 'PARTNER.md'), '对他的称呼是老大，老大记得早点睡。');
  writeFileSync(join(dir, 'notes', '2026-12-17.md'), '老大今天又在写代码和听歌，嘿嘿！记得周末一起去看电影，别忘了早点睡。');
  writeFileSync(join(dir, 'notes', '2026-12-18.md'), '嘿嘿，老大真棒！记得周末一起去看电影，还要继续调试代码，不过说真的别熬夜。');

  const snapshot = {
    usage: {
      records: [
        { ts: now - 3600_000, role: 'main', finishReason: 'end_turn' },
        { ts: now - 7200_000, role: 'main' },
        { ts: now - 86_400_000, role: 'main' },
      ],
    },
  };

  const watch = buildFishWatch({
    workspaceDir: dir,
    snapshot,
    companionName: '晞音',
    language: 'zh',
    now,
  });

  assert.equal(watch.zeroToken, true);
  assert.ok(watch.scope.scannedFiles >= 4);
  assert.ok(watch.favorites.some((f) => f.key === 'coding' && f.recentHits >= 2));
  assert.ok(watch.catchphrases.some((c) => c.phrase === '嘿嘿' && c.recent >= 2));
  assert.equal(watch.addressing[0].term, '老大');
  assert.ok(watch.lingering.some((l) => l.snippet.includes('记得周末一起去看电影')));
  assert.equal(watch.monthComparison.comparable, true);
  assert.match(watch.weeklyReportText, /📊 统计实锤/);
  assert.match(watch.weeklyReportText, /🎭 观察员趣味解读/);
});

test('persona grouped panel merges fish-watch into 画像与观察 tab without duplicate hero', async (t) => {
  const doc = new FakeDocument();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  t.after(() => { globalThis.document = prevDoc; });

  const ctx = makeCtx({});
  t.after(() => ctx._abort());
  ctx.invoke = async (method) => {
    if (method === 'fishWatch') {
      return {
        ok: true,
        watch: buildFishWatch({ workspaceDir: null, snapshot: null, companionName: '晞音', language: 'zh' }),
      };
    }
    return {
      ok: true,
      report: {
        hardware: {},
        personality: { profile: { name: '晞音', label: '一只边走边决定的小鱼', title: '测试标题', description: 'desc', tags: [], evidence: [], signals: [], recent: [] } },
      },
      qa: { items: [] },
    };
  };

  await ui.panels.persona.mount(ctx);
  const tabs = nodes(ctx.root).filter((n) => n.className === 'sc-group-tab').map((n) => n.textContent);
  assert.deepEqual(tabs, ['心理体检', '画像与观察']);
  const watchTab = nodes(ctx.root).find((n) => n.tagName === 'BUTTON' && n.textContent === '画像与观察');
  assert.ok(watchTab, '画像与观察 tab button exists');
  for (const fn of watchTab.listeners.click ?? []) await fn({ type: 'click', target: watchTab });
  await new Promise((r) => setTimeout(r, 20));
  const text = ctx.root.textContent;
  assert.match(text, /一只边走边决定的小鱼/);
  assert.match(text, /MOOD EASE|心境舒展/);
  assert.match(text, /24H 活跃波浪/);
});
