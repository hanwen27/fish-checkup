import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildExtensionDiagnosis } from '../src/passive-diagnostics.mjs';
import { agentDiagnosticPack } from '../src/report.mjs';

test('buildExtensionDiagnosis flags multiple enabled memory plugins, high tool failure rate, and dynamic prefixes', () => {
  const diag = buildExtensionDiagnosis({
    inventory: {
      status: 'ready',
      rows: [
        { id: 'self-checkup', name: 'cortico-world-self-checkup', label: '体检报告', enabled: true },
        { id: 'mem-a', name: 'cortico-world-fishbrain', label: '鱼脑记忆', enabled: true },
        { id: 'mem-b', name: 'cortico-world-continuity', label: '连续记忆', enabled: true },
        { id: 'ext-c', name: 'weather-tool', label: '天气工具', enabled: true },
        { id: 'ext-off', name: 'unused-memory', label: '未启用记忆', enabled: false },
      ],
    },
    activity: {
      state: 'ready',
      rows: [
        { id: 'ext-c', calls: 10, failures: 4 },
      ],
    },
    dynamicExtensions: ['weather-tool'],
  });

  assert.equal(diag.status, 'warn');
  assert.equal(diag.inventoryReady, true);
  assert.equal(diag.totalExtensions, 5);
  assert.equal(diag.enabledExtensions, 4);
  assert.deepEqual(diag.memoryPlugins, ['鱼脑记忆', '连续记忆']);
  assert.equal(diag.conflicts.length, 1);
  assert.equal(diag.conflicts[0].code, 'multiple-memory-plugins');
  assert.equal(diag.warnings.length, 2);
  assert.equal(diag.failingPlugins[0].rate, 40);
  assert.match(diag.summaryZh, /2 个主记忆相关扩展/);
  assert.match(diag.summaryEn, /2 primary memory extensions enabled/);
});

test('buildExtensionDiagnosis treats primary memory + archive/specialized memory as complementary', () => {
  const diag = buildExtensionDiagnosis({
    inventory: {
      status: 'ready',
      rows: [
        { id: 'coo-memory', name: 'coo-memory', label: '星潮心海', description: '主长期记忆库', enabled: true },
        { id: 'coo-daily-archive', name: 'coo-daily-archive', label: '日常全量档案', description: '按天存聊天原文的附属记忆', enabled: true },
        { id: 'watch-memory', name: 'watch-memory', label: '看视频记忆', description: '看番/电影剧集卡记忆', enabled: true },
      ],
    },
    activity: { state: 'ready', rows: [] },
    dynamicExtensions: ['coo-daily-archive'],
  });
  assert.equal(diag.status, 'ok');
  assert.equal(diag.conflicts.length, 0);
  assert.match(diag.summaryZh, /1 个主记忆与 2 个归档\/专项记忆/);
});

test('buildExtensionDiagnosis returns ok when single memory plugin and healthy tools', () => {
  const diag = buildExtensionDiagnosis({
    inventory: {
      status: 'ready',
      rows: [
        { id: 'mem-a', name: 'cortico-world-fishbrain', label: '鱼脑记忆', enabled: true },
      ],
    },
    activity: { state: 'ready', rows: [{ id: 'mem-a', calls: 10, failures: 0 }] },
    dynamicExtensions: [],
  });
  assert.equal(diag.status, 'ok');
  assert.equal(diag.conflicts.length, 0);
  assert.equal(diag.warnings.length, 0);
});

test('agentDiagnosticPack outputs redacted zh/en diagnostic pack and webui wires copyAi & sc-ext-diag', () => {
  const sampleReport = {
    collectedAt: Date.UTC(2026, 11, 17, 8, 0, 0),
    sampleDays: 7,
    hardware: {
      overall: 92,
      bonus: 0,
      level: '良好',
      dimensions: [
        { id: 'stability', title: '稳定性', score: 96, state: 'ok', takeaway: '稳定' },
      ],
    },
    extensionDiagnosis: buildExtensionDiagnosis({
      inventory: { status: 'ready', rows: [{ id: 'm1', label: '鱼脑', enabled: true }, { id: 'm2', label: '记忆助手', enabled: true }] },
      activity: { state: 'ready', rows: [] },
    }),
  };
  const zhPack = agentDiagnosticPack(sampleReport, { context: { configured: 128000, modelWindow: 256000, p90Input: 82000 } }, null, 'zh');
  assert.match(zhPack, /外部 AI 问诊诊断包/);
  assert.match(zhPack, /2 个主记忆相关扩展/);
  assert.match(zhPack, /128000 \/ 256000 \/ 82000/);

  const enPack = agentDiagnosticPack(sampleReport, null, null, 'en');
  assert.match(enPack, /Redacted Diagnostic Pack for AI/);
  assert.match(enPack, /2 primary memory extensions enabled/);

  const ui = readFileSync(new URL('../dist/webui.js', import.meta.url), 'utf8');
  assert.match(ui, /copyAgentPack/);
  assert.match(ui, /sc-ext-diag/);
});
