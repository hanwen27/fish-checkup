import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanFishBagu } from '../src/fish-bagu.mjs';

function workspace(run) {
  const dir = mkdtempSync(join(tmpdir(), 'fish-bagu-'));
  try { return run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function day(dir, date, filename, content) {
  const path = join(dir, 'memory', date);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, filename), content);
}

const now = Date.parse('2026-12-06T12:00:00Z');

test('matches all five rule groups and redacts and truncates snippets', () => workspace(dir => {
  day(dir, '2026-12-05', '日记.md', [
    '这条我认。',
    '不是安全，而是隐私。',
    '（轻轻摇摇尾巴）',
    '好，我认。',
    `值得一提的是${'很长的内容'.repeat(20)}，联系 alice@example.com。`,
  ].join('\n'));
  const result = scanFishBagu({ workspaceDir: dir, now });
  assert.equal(result.status, 'warn');
  assert.equal(result.rulesSummary.length, 5);
  assert.equal(result.hitCount, 5);
  assert.deepEqual(result.snippets.map(item => item.hit), ['这条我认', '不是安全，而是隐私', '（轻轻摇摇尾巴）']);
  for (const snippet of result.snippets) {
    assert.ok(snippet.quote.includes(snippet.hit));
    assert.doesNotMatch(snippet.hit, /[\\^$.*+?()[\]{}|]/);
  }
  assert.ok(result.snippets.every(item => item.quote.length <= 68));
  assert.ok(!result.snippets.some(item => item.quote.includes('alice@example.com')));
}));

test('prioritizes chat, diary and handoff before notes in snippets', () => workspace(dir => {
  day(dir, '2026-12-05', 'chat.md', '- 〔私聊〕 12:00:00 **Coo**：这条我认，聊过了。 ⟨src:x|spk:coo|nm:Coo⟩');
  day(dir, '2026-12-05', '日记.md', '我先记下了，日记内容。');
  mkdirSync(join(dir, 'notes'), { recursive: true });
  const notes = join(dir, 'notes', 'recent.md');
  writeFileSync(notes, '收到主人，笔记内容。');
  utimesSync(notes, new Date(now - 1000), new Date(now - 1000));
  const withNotes = scanFishBagu({ workspaceDir: dir, now });
  assert.equal(withNotes.scannedFiles, 3);
  assert.deepEqual(withNotes.snippets.map(item => item.source), ['chat', 'diary', 'notes']);
  writeFileSync(join(dir, 'HANDOFF.md'), '这话我记着，交接内容。');
  const withHandoff = scanFishBagu({ workspaceDir: dir, now });
  assert.equal(withHandoff.hitCount, 4);
  assert.deepEqual(withHandoff.snippets.map(item => item.source), ['chat', 'diary', 'handoff']);
}));

test('cleans Markdown before redacting and truncating quotes', () => workspace(dir => {
  const content = `**这条我认**，联系 alice@example.com，${'很长的内容'.repeat(20)}`;
  for (const [index, marker] of ['-', '*', '+', '1.'].entries()) {
    day(dir, '2026-12-05', `chat-${index}.md`, `- 〔私聊〕 12:00:00 **Coo**：${marker} ${content}${index} ⟨src:x|spk:coo|nm:Coo⟩`);
  }
  const result = scanFishBagu({ workspaceDir: dir, now });
  assert.equal(result.hitCount, 4);
  for (const snippet of result.snippets) {
    assert.equal(snippet.hit, '这条我认');
    assert.ok(snippet.quote.startsWith('这条我认，联系 '));
    assert.ok(snippet.quote.length <= 68);
    assert.ok(!snippet.quote.includes('alice@example.com'));
    assert.ok(!snippet.quote.includes('**'));
  }
}));

test('excludes lines attributed to known human senders', () => workspace(dir => {
  mkdirSync(join(dir, 'memory'), { recursive: true });
  writeFileSync(join(dir, 'memory', 'identities.jsonl'), `${JSON.stringify({ kind: 'human', qq: 'human-qq', name: 'Human' })}\n`);
  day(dir, '2026-12-05', '群-chat.md', [
    '- 〔群聊〕 12:00:00 **Human**：这条我认。 ⟨src:x|spk:human-qq|nm:Human⟩',
    '- 〔私聊〕 12:01:00 **Coo**：今天我们聊了天气。 ⟨src:x|spk:coo|nm:Coo⟩',
    '- 〔私聊〕 12:02:00 **Coo**：今天又聊了电影。 ⟨src:x|spk:coo|nm:Coo⟩',
    '- 〔私聊〕 12:03:00 **Coo**：今天还聊了音乐。 ⟨src:x|spk:coo|nm:Coo⟩',
  ].join('\n'));
  const result = scanFishBagu({ workspaceDir: dir, now });
  assert.equal(result.scannedSamples, 3);
  assert.equal(result.hitCount, 0);
}));

test('excludes rulebook notes to prevent false positives', () => workspace(dir => {
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'notes', '说话味道-鱼八股.md'), '这条我认。\n不是这里，而是规则。');
  const result = scanFishBagu({ workspaceDir: dir, now });
  assert.equal(result.scannedFiles, 0);
  assert.equal(result.status, 'insufficient');
}));

test('returns ok for clean sufficient samples and single isolated hit', () => workspace(dir => {
  day(dir, '2026-12-05', '日记.md', '今天记录了散步。\n晚饭吃了面条。\n天气晴朗，适合出门。');
  const result = scanFishBagu({ workspaceDir: dir, now });
  assert.equal(result.state, 'ready');
  assert.equal(result.status, 'ok');

  const filler = Array.from({ length: 24 }, (_, idx) => `今天散步看到了第 ${idx} 朵云。`).join('\n');
  day(dir, '2026-12-04', '日记.md', `${filler}\n好，我认。`);
  const isolated = scanFishBagu({ workspaceDir: dir, now });
  assert.equal(isolated.hitCount, 1);
  assert.equal(isolated.status, 'ok');
  assert.match(isolated.headline, /偶见 1 处/);
}));

test('returns insufficient for an empty workspace', () => workspace(dir => {
  const result = scanFishBagu({ workspaceDir: dir, now });
  assert.equal(result.state, 'insufficient');
  assert.equal(result.status, 'insufficient');
  assert.match(result.headline, /不足/);
}));
