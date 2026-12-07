import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeDocument, makeCtx } from './_fake-dom.mjs';
import { makeMentalCheckupPanel } from '../src/mental-webui.mjs';

const walk = (root) => [root, ...root.children.flatMap(walk)];

test('makeMentalCheckupPanel renders symmetric wellbeingQa, underlined fishBagu hits, and navigates to persona', async (t) => {
  globalThis.document = new FakeDocument();
  const ctx = makeCtx({});
  t.after(() => ctx._abort());
  const navigated = [];
  ctx.navigate = (view) => navigated.push(view);
  ctx.invoke = async (method) => {
    if (method === 'mentalOverview') {
      return {
        ok: true,
        language: 'zh',
        companionName: '晞音',
        weight: { totalEstTokens: 8000, level: 'moderate', levelLabel: '适中', segments: [] },
        runtimeStats: { hasRuntime: true, blockCount: 8, totalEstTokens: 29601, contextWindow: 200000, windowPct: 14.8, level: 'moderate', levelLabel: '较重', segments: [], localExtraTokens: 1200 },
        rhythm: { state: 'ready', moodRecords: 73, decisionRecords: 63, notesActive: 5 },
        files: [],
        deepCapability: { ready: false, blockers: [] },
        wellbeingQa: {
          state: 'ready',
          headline: '说话发现 1 处套话，情绪平稳。',
          items: [
            { id: 'rules', status: 'ok', question: '规矩写得太紧绷了吗？', answer: '规矩整体宽松。', detail: '已扫 3 份规则 · 命中 2 处', targetView: null, targetLabel: null },
            { id: 'distress', status: 'warn', question: '交接和日记里有内耗委屈吗？', answer: '发现 1 处自我怀疑', detail: '已核查 2 份笔记', targetView: null, targetLabel: null, snippets: [{ label: '自我怀疑信号', source: 'HANDOFF.md', hit: '怕被换掉', quote: '最近有点怕被换掉' }] },
            { id: 'mood', status: 'ok', question: '最近情绪和状态还稳吗？', answer: '情绪整体平稳。', detail: '均值 0.1', targetView: 'persona', targetLabel: '去性格侧写看详情 →' },
            { id: 'consistency', status: 'ok', question: '还像平时那个 晞音 吗？', answer: '核心底色稳定。', detail: '锚点一致 100%', targetView: 'persona', targetLabel: '去性格侧写看详情 →' },
          ],
        },
        fishBagu: {
          state: 'ready',
          status: 'warn',
          scannedSamples: 16,
          hitCount: 1,
          headline: '近期记录发现 1 处表达模式命中，建议结合上下文查看示例。',
          snippets: [
            { ruleId: 'parallel-contrast', label: '工整对仗', hit: '不是记性差，是没人替我记嘴上的话', quote: '以后我少说这种话——不是记性差，是没人替我记嘴上的话', source: 'chat', date: '2026-12-04' },
          ],
          limitations: '仅扫描近期本地记录（0 Token）。',
        },
      };
    }
    if (method === 'mentalStatus') return { ok: true, busy: false, lastResult: null };
    return { ok: false };
  };

  await makeMentalCheckupPanel().mount(ctx);
  const text = ctx.root.textContent;
  const hero = walk(ctx.root).find((n) => String(n.className).includes('sc-hero'));
  assert.ok(hero, 'expected top .sc-hero overview card');
  assert.ok(walk(hero).some((n) => String(n.className).includes('sc-mental-orb')), 'expected warm orb emblem rather than numeric score ring');
  assert.equal(walk(hero).some((n) => String(n.className).includes('sc-ring')), false, 'mental hero should not mimic engineering score ring');
  assert.equal(walk(hero).some((n) => String(n.className).includes('sc-hw-tile')), false, 'mental hero should not duplicate 4-question progress tiles');
  assert.doesNotMatch(hero.textContent, /\b3\/5\b/);
  assert.match(hero.textContent, /心绪与内耗/);
  assert.match(hero.textContent, /约束与表达/);
  assert.match(hero.textContent, /前级脑容量/);
  assert.match(text, /心理健康 · 4 问快诊/);
  assert.match(text, /说话味道 · 本地鱼八股/);
  assert.match(text, /命中 1 \/ 样本 16/);
  assert.match(text, /切到外部 AI 开新对话粘贴/);
  assert.doesNotMatch(text, /本地初筛已就绪/);
  const underlined = walk(ctx.root).filter((n) => n.tagName === 'U').map((n) => n.textContent);
  assert.ok(underlined.includes('不是记性差，是没人替我记嘴上的话'));
  const goBtn = walk(ctx.root).find((n) => n.tagName === 'BUTTON' && n.textContent.includes('去性格侧写看详情'));
  assert.ok(goBtn);
  goBtn.fire('click');
  assert.deepEqual(navigated, ['persona']);
});

test('makeMentalCheckupPanel renders English wellbeingQa and fishBagu without Chinese leakage', async (t) => {
  globalThis.document = new FakeDocument();
  const ctx = makeCtx({});
  ctx.language = 'en';
  t.after(() => ctx._abort());
  ctx.invoke = async (method) => {
    if (method === 'mentalOverview') {
      return {
        ok: true,
        language: 'en',
        companionName: 'Coo',
        weight: { totalEstTokens: 4000, level: 'light', levelLabel: 'Light', segments: [] },
        runtimeStats: { hasRuntime: false },
        rhythm: { state: 'insufficient', moodRecords: 0, decisionRecords: 0, notesActive: 0 },
        files: [],
        deepCapability: { ready: false, blockers: [] },
        wellbeingQa: {
          state: 'insufficient',
          headline: 'Not enough local logs yet.',
          items: [
            { id: 'quiet', status: 'unknown', question: 'Talking less lately?', answer: 'Not enough decision logs.', detail: '0 decisions', targetView: null, targetLabel: null },
          ],
        },
        fishBagu: {
          state: 'insufficient',
          status: 'insufficient',
          scannedSamples: 1,
          headline: 'Not enough recent local records to assess Coo (1 samples).',
          snippets: [],
          limitations: 'Scans only recent local saved records (0 tokens).',
        },
      };
    }
    if (method === 'mentalStatus') return { ok: true, busy: false, lastResult: null };
    return { ok: false };
  };
  await makeMentalCheckupPanel().mount(ctx);
  assert.match(ctx.root.textContent, /Wellbeing · Four quick questions/);
  assert.match(ctx.root.textContent, /Speech tone · Formulaic check/);
  assert.match(ctx.root.textContent, /Paste in an external AI new chat/);
  assert.doesNotMatch(ctx.root.textContent, /[\u4e00-\u9fff]/);
});

test('makeMentalCheckupPanel renders 5 prompt buckets and topBlocks breakdown', async (t) => {
  globalThis.document = new FakeDocument();
  const ctx = makeCtx({});
  t.after(() => ctx._abort());
  ctx.invoke = async (method) => {
    if (method === 'mentalOverview') {
      return {
        ok: true,
        language: 'zh',
        companionName: '晞音',
        weight: { totalEstTokens: 8000, level: 'light', levelLabel: '轻量', segments: [] },
        runtimeStats: {
          available: true,
          blockCount: 21,
          totalEstTokens: 24254,
          contextWindow: 256577,
          windowPct: 9.5,
          level: 'light',
          levelLabel: '轻量',
          localExtraTokens: 15876,
          segments: [
            { key: 'system', label: '系统与框架', estTokens: 425, pct: 2 },
            { key: 'persona', label: '人设与约定', estTokens: 895, pct: 4 },
            { key: 'worldLife', label: '养成与日常', estTokens: 10500, pct: 43 },
            { key: 'worldSocial', label: '社交与通讯', estTokens: 8600, pct: 35 },
            { key: 'worldTools', label: '工具与其他', estTokens: 3834, pct: 16 },
          ],
          topBlocks: [
            { title: '桌宠', bucket: 'worldLife', bucketLabel: '养成与日常', estTokens: 4914, pct: 20 },
            { title: '小鲸鱼爱冲浪', bucket: 'worldSocial', bucketLabel: '社交与通讯', estTokens: 4098, pct: 17 },
            { title: '星邮', bucket: 'worldSocial', bucketLabel: '社交与通讯', estTokens: 2571, pct: 11 },
            { title: 'QQ 群聊', bucket: 'worldSocial', bucketLabel: '社交与通讯', estTokens: 1708, pct: 7 },
          ],
        },
        rhythm: { state: 'ready', moodRecords: 73, decisionRecords: 63, notesActive: 5 },
        files: [],
        deepCapability: { ready: false, blockers: [] },
      };
    }
    if (method === 'mentalStatus') return { ok: true, busy: false, lastResult: null };
    return { ok: false };
  };
  await makeMentalCheckupPanel().mount(ctx);
  const text = ctx.root.textContent;
  for (const label of ['占比构成', '谁占得最多', '系统与框架', '人设与约定', '养成与日常', '社交与通讯', '工具与其他', '桌宠', '其余前列：QQ 群聊 1,708 tok']) {
    assert.ok(text.includes(label), `missing ${label}`);
  }
});

test('makeMentalCheckupPanel renders upgraded deep report card with copy button, severity/sources/action conflicts, and checkable careTips', async (t) => {
  globalThis.document = new FakeDocument();
  const ctx = makeCtx({});
  t.after(() => ctx._abort());
  const scanPayload = {
    ok: true,
    scannedFiles: 6,
    usage: { inputTokens: 1200, outputTokens: 280 },
    generatedAt: '2026-12-07T09:40:00.000Z',
    result: {
      moodLevel: 'attention',
      headline: '心境平稳，称呼与工具规则有 2 处小打架',
      summary: '情绪整体安稳；建议梳理称呼规则和图片工具口径。',
      quotes: [
        { source: 'notes/2026-12-05.md', excerpt: '最近忙起来有点怕没接住主人的节奏', note: '偏轻量自我提醒' },
      ],
      conflicts: [
        { severity: 'high', title: '称呼规则未互通', sources: 'PARTNER.md ↔ CONSTITUTION', detail: '双方称呼层级未对齐。', action: '在 CONSTITUTION 补充接纳 PARTNER 专属称呼' },
      ],
      careTips: ['核对称呼条款并精简多余禁令'],
    },
  };
  ctx.invoke = async (method) => {
    if (method === 'mentalOverview') {
      return { ok: true, language: 'zh', companionName: '晞音', weight: { totalEstTokens: 4000, level: 'light', levelLabel: '轻量', segments: [] }, runtimeStats: { available: false }, rhythm: { state: 'ready', moodRecords: 10, notesActive: 3 }, files: [], deepCapability: { ready: true, blockers: [] } };
    }
    if (method === 'mentalStatus') return { ok: true, busy: false, lastResult: scanPayload };
    return { ok: false };
  };
  await makeMentalCheckupPanel().mount(ctx);
  const report = walk(ctx.root).find((n) => String(n.className).includes('sc-mental-report-card'));
  assert.ok(report);
  assert.match(report.textContent, /复制体检单/);
  assert.match(report.textContent, /PARTNER\.md ↔ CONSTITUTION/);
  assert.match(report.textContent, /改法建议 → 在 CONSTITUTION 补充接纳 PARTNER 专属称呼/);
  const tipCb = walk(report).find((n) => n.tagName === 'INPUT' && n.type === 'checkbox');
  assert.ok(tipCb);
  tipCb.checked = true;
  tipCb.fire('change');
  assert.ok(walk(ctx.root).some((n) => String(n.className).includes('sc-mental-tip-done')));
});
