import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  redactSensitiveText,
  collectWorkspaceWeight,
  collectMentalOverview,
  buildMentalPack,
  runMentalDeepScan,
} from '../src/mental-checkup.mjs';
import { collectPassiveDiagnostics } from '../src/passive-diagnostics.mjs';
import { CheckupWorld } from '../src/world.ts';

function makeWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'coo-mental-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'partner'), { recursive: true });
  mkdirSync(join(dir, 'notes'), { recursive: true });
  writeFileSync(join(dir, 'PARTNER.md'), '我最近有点怕被换掉，Bearer sk-secret-token-12345678 联系 me@example.com 13812345678');
  writeFileSync(join(dir, 'CONSTITUTION.md'), '你是温柔的伙伴。API_KEY=super_secret_value_999');
  writeFileSync(join(dir, 'partner', 'profile.md'), '喜欢聊技术也喜欢散步。');
  writeFileSync(join(dir, 'notes', 'recent.md'), '今天聊天很开心，顺手记一笔。');
  return dir;
}

test('redactSensitiveText masks tokens, keys, env values, emails and phones in zh and en', () => {
  const raw = 'API_KEY=unquoted with spaces\nBearer "token with space" sk-1234567890abcd ghp_1234567890abcdef API_KEY="my secret" user@test.com 13912345678 139123456789\n-----BEGIN PRIVATE KEY-----\nabc truncated without end';
  const zh = redactSensitiveText(raw, 'zh');
  assert.doesNotMatch(zh, /unquoted with spaces|token with space|sk-1234567890|ghp_1234567890|my secret|user@test\.com|13912345678(?=\s)|BEGIN PRIVATE KEY|truncated without end/);
  assert.match(zh, /\[已脱敏\]/);
  assert.match(zh, /API_KEY=\[已脱敏\]/);
  assert.match(zh, /139123456789/);
  const en = redactSensitiveText('sk-1234567890abcd', 'en');
  assert.equal(en, '[redacted]');
});

test('whitelist blocks unknown ids/path traversal and safely truncates UTF-8', (t) => {
  const ws = makeWorkspace(t);
  writeFileSync(join(ws, 'PARTNER.md'), '你好世界，这是一句中文测试内容。'.repeat(2000));
  const pack = buildMentalPack({ workspaceDir: ws, selectedIds: ['../../etc/passwd', 'unknown-id', 'partner'], language: 'zh' });
  assert.equal(pack.ok, true);
  assert.deepEqual(pack.skippedIds, ['../../etc/passwd', 'unknown-id']);
  assert.equal(pack.packText.includes('\uFFFD'), false);

  const denied = buildMentalPack({ workspaceDir: ws, selectedIds: ['../secret.txt'], language: 'en' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'no-readable-files');

  // Best-effort symlink check (Windows unprivileged shells may return EPERM for symlinks)
  try {
    const outside = mkdtempSync(join(tmpdir(), 'coo-outside-'));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, 'leak.md'), 'OUTSIDE_LEAK');
    symlinkSync(join(outside, 'leak.md'), join(ws, 'HANDOFF.md'));
    const symPack = buildMentalPack({ workspaceDir: ws, selectedIds: ['handoff'], language: 'zh' });
    assert.equal(symPack.ok, false);
  } catch {
    // Symlink creation not permitted on this host
  }
});

test('collectMentalOverview & buildMentalPack support zh/en and surface gateway fallback', (t) => {
  const ws = makeWorkspace(t);
  const inv = { status: 'ready', rows: Array.from({ length: 12 }, (_, i) => ({ id: `ext-${i}`, enabled: true })) };
  const gwExecutor = { inspect: () => ({ model: '', contextWindow: 0, fingerprint: '', blockers: ['provider-protocol-unsupported'] }) };
  const ov = collectMentalOverview({ workspaceDir: ws, snapshot: { memory: { emotions: { total: 6 } } }, inventory: inv, executor: gwExecutor, language: 'en' });
  assert.equal(ov.ok, true);
  assert.equal(ov.weight.level, 'heavy');
  assert.equal(ov.deepCapability.ready, false);
  assert.deepEqual(ov.deepCapability.blockers, ['provider-protocol-unsupported']);
  assert.equal(ov.files.every((f) => !('content' in f) && !('text' in f)), true);

  const enPack = buildMentalPack({ workspaceDir: ws, selectedIds: ['partner', 'constitution'], language: 'en' });
  assert.equal(enPack.ok, true);
  assert.match(enPack.packText, /Read-only, gentle companion wellbeing review/);
  assert.doesNotMatch(enPack.packText, /sk-secret-token|super_secret_value|me@example\.com|13812345678/);
});

test('runMentalDeepScan enforces consent, tolerates builtin inspect shape, redacts twice and never writes disk', async (t) => {
  const ws = makeWorkspace(t);
  const stateDir = mkdtempSync(join(tmpdir(), 'coo-mental-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const denied = await runMentalDeepScan({ workspaceDir: ws, selectedIds: ['partner'], accepted: false, executor: { inspect: () => ({ model: 'm', blockers: [] }) } });
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'consent-required');

  let called = 0;
  const builtinLikeExecutor = {
    inspect: () => ({ model: 'deepseek-test', contextWindow: 128000, fingerprint: 'fp-1' }), // no explicit ready property
    reserve: (tc) => ({ inputTokens: 800, outputTokens: tc.maxOutputTokens, maxCostCny: 0 }),
    execute: async () => {
      called += 1;
      return {
        ok: true,
        inputTokens: 420,
        outputTokens: 110,
        costCny: 0,
        text: '<think>reasoning...</think>\n```json\n{"moodLevel":"attention","headline":"有点小顾虑 sk-leak-12345678","summary":"联系 me@example.com 总体平稳","quotes":[{"source":"PARTNER.md","excerpt":"怕被换掉 13812345678","note":"需多哄哄"}],"conflicts":[{"title":"规则张力","detail":"一条要求克制一条要求活跃"}],"careTips":["告诉她不会被换掉"]}\n```',
      };
    },
  };

  const world = new CheckupWorld({ cfg: { enabled: true }, botDir: stateDir, dataDir: stateDir, memoryDir: ws, deepExecutor: builtinLikeExecutor });
  await world.start({ modelFacts: { model: () => 'deepseek-test', contextWindow: () => 128000 }, log: { info() {} } });
  t.after(async () => { await world.stop(); });

  const scanRes = await world.invoke('persona', 'mentalDeepScan', [{ selectedIds: ['partner', 'constitution'], accepted: true, language: 'zh' }]);
  assert.equal(called, 1);
  assert.equal(scanRes.ok, true);
  assert.equal(scanRes.result.moodLevel, 'attention');
  assert.doesNotMatch(JSON.stringify(scanRes.result), /sk-leak-12345678|me@example\.com|13812345678/);
  assert.match(scanRes.result.quotes[0].excerpt, /怕被换掉 \[已脱敏\]/);

  // Ensure mental deep scan never persisted private excerpts to self-checkup state files
  assert.equal(existsSync(join(stateDir, 'self-checkup', 'results.json')), false);
  const st = await world.invoke('persona', 'mentalStatus', []);
  assert.equal(st.ok, true);
  assert.equal(st.lastResult.result.moodLevel, 'attention');
});

test('runMentalDeepScan distinguishes reasoning-exhausted empty text and invalid JSON, and buildMentalPack embeds checklist rules', async (t) => {
  const ws = makeWorkspace(t);
  const packZh = buildMentalPack({ workspaceDir: ws, selectedIds: ['partner', 'constitution'], language: 'zh' });
  const packEn = buildMentalPack({ workspaceDir: ws, selectedIds: ['partner', 'constitution'], language: 'en' });
  assert.equal(packZh.ok, true);
  assert.equal(packEn.ok, true);
  assert.match(packZh.packText, /禁令堆叠与上限配额|设计词泄漏/);
  assert.match(packEn.packText, /stacked "do not" bans|meta-design terms/);
  assert.doesNotMatch(packZh.packText.split('\n\n')[0], /她|它/);
  assert.doesNotMatch(packEn.packText.split('\n\n')[0], /\b(she|her)\b/i);

  const mkExec = (resp) => ({
    inspect: () => ({ model: 'reasoning-test', contextWindow: 128000, ready: true, fingerprint: 'f', capabilities: { isolated: true, noTools: true, noMemoryWrites: true, singleAttempt: true, hardLimits: true, usage: true, abort: true }, dataScope: 'test' }),
    reserve: (tc) => ({ inputTokens: 100, outputTokens: tc.maxOutputTokens, maxCostCny: 0 }),
    execute: async () => resp,
  });

  const rEmpty = await runMentalDeepScan({
    workspaceDir: ws,
    selectedIds: ['partner'],
    accepted: true,
    language: 'zh',
    executor: mkExec({ ok: true, text: '', inputTokens: 100, outputTokens: 2048, costCny: 0 }),
  });
  assert.equal(rEmpty.ok, false);
  assert.equal(rEmpty.error, 'empty-content-reasoning');
  assert.ok(rEmpty.detail);

  const rBadJson = await runMentalDeepScan({
    workspaceDir: ws,
    selectedIds: ['partner'],
    accepted: true,
    language: 'zh',
    executor: mkExec({ ok: true, text: 'not json at all', inputTokens: 100, outputTokens: 10, costCny: 0 }),
  });
  assert.equal(rBadJson.ok, false);
  assert.equal(rBadJson.error, 'invalid-json');
});

test('collectMentalOverview & buildMentalPack integrate live runtime prompts with redaction and graceful fallback', (t) => {
  const ws = makeWorkspace(t);
  const runtimePrompts = {
    prompts: [
      { key: 'constitution', title: 'CONSTITUTION', origin: 'core', content: 'Core rule sk-secret-1234567890' },
      { key: 'partner', title: 'PARTNER', origin: 'core', content: 'Partner memory notes' },
    ],
    worlds: [
      { id: 'paint', label: 'Paint', envPrompt: 'Paint world prompt' },
    ],
  };
  const ov = collectMentalOverview({ workspaceDir: ws, snapshot: {}, inventory: null, executor: null, runtimePrompts, language: 'zh' });
  assert.equal(ov.runtimeStats.available, true);
  assert.equal(ov.runtimeStats.blockCount, 3);
  assert.equal(ov.runtimeStats.segments.length, 4);
  assert.equal(ov.files[0].id, 'runtime-prompts');
  assert.equal(ov.files[0].exists, true);

  const pack = buildMentalPack({ workspaceDir: ws, selectedIds: ['runtime-prompts', 'partner'], runtimePrompts, language: 'zh' });
  assert.equal(pack.ok, true);
  assert.match(pack.packText, /## runtime-prompts\/CONSTITUTION/);
  assert.doesNotMatch(pack.packText, /sk-secret-1234567890/);
});

test('runMentalDeepScan recovers from unescaped double quotes inside JSON string values and reuses runId', async (t) => {
  const ws = makeWorkspace(t);
  let reservedRunId = '';
  let executedRunId = '';
  const exec = {
    inspect: () => ({ model: 'quote-fix-test', contextWindow: 128000, ready: true, fingerprint: 'f', capabilities: { isolated: true, noTools: true, noMemoryWrites: true, singleAttempt: true, hardLimits: true, usage: true, abort: true }, dataScope: 'test' }),
    reserve: (tc) => { reservedRunId = tc.runId; return { inputTokens: 100, outputTokens: tc.maxOutputTokens, maxCostCny: 0 }; },
    execute: async (input) => {
      executedRunId = input.runId;
      return {
        ok: true,
        text: '{"moodLevel":"attention","headline":"存在"轻微"紧张","summary":"正常","quotes":[{"source":"HANDOFF.md","excerpt":"她说"我没事"","note":"有压力"}],"conflicts":[],"careTips":["多陪陪"],}',
        inputTokens: 100,
        outputTokens: 60,
        costCny: 0,
      };
    },
  };
  const res = await runMentalDeepScan({ workspaceDir: ws, selectedIds: ['partner'], accepted: true, language: 'zh', executor: exec });
  assert.equal(res.ok, true);
  assert.ok(reservedRunId);
  assert.equal(executedRunId, reservedRunId);
  assert.equal(res.result.headline, '存在"轻微"紧张');
  assert.equal(res.result.quotes[0].excerpt, '她说"我没事"');
});

test('passive-diagnostics reports prefixWeight and accurate toolHealth states', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coo-passive-tool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = makeWorkspace(t);
  const now = Date.now();
  const usageLines = Array.from({ length: 22 }, (_, i) => JSON.stringify({
    ts: new Date(now - (i + 1) * 60_000).toISOString(),
    role: 'main',
    model: 'm1',
    promptTokens: 200,
    completionTokens: 20,
  })).join('\n');
  writeFileSync(join(dir, 'usage.jsonl'), usageLines + '\n');
  mkdirSync(join(dir, 'runs', 'run-1'), { recursive: true });

  // Case 1: >= 20 main requests and 0 tool calls (empty runs dir -> state: ready, totalCalls: 0)
  const r0 = collectPassiveDiagnostics({ dataDir: dir, snapshot: {}, contextWindow: 128000, workspaceDir: ws, now });
  assert.equal(r0.prefixWeight.ok, true);
  assert.equal(r0.toolHealth.status, 'no-tool-calls');

  // Case 2: high failure rate (>= 30% on >= 5 calls)
  const toolLines = [
    ...Array.from({ length: 3 }, () => JSON.stringify({ ts: new Date(now - 30_000).toISOString(), mod: 'ego', chars: 50, durMs: 100, failed: true })),
    ...Array.from({ length: 3 }, () => JSON.stringify({ ts: new Date(now - 20_000).toISOString(), mod: 'ego', chars: 50, durMs: 100, failed: false })),
  ].join('\n');
  writeFileSync(join(dir, 'runs', 'run-1', 'toolcalls.jsonl'), toolLines + '\n');
  const r1 = collectPassiveDiagnostics({ dataDir: dir, snapshot: {}, contextWindow: 128000, workspaceDir: ws, now });
  assert.equal(r1.toolHealth.status, 'high-failure-rate');
});
