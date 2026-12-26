import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CheckupWorld } from '../src/world.ts';

test('three passive panels read the actual data path, refresh, export and fail closed on missing inventory', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'checkup-passive-world-'));
  t.after(() => { assert.ok(resolve(dir).startsWith(resolve(tmpdir()))); rmSync(dir, { recursive: true, force: true }); });
  let modelCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: dir, homeDir: dir, memoryDir: dir });
  await world.start({ modelFacts: { contextWindow: () => 256000, model: () => 'test-model' }, log: { info() {} }, cognition: { request() { modelCalls++; throw Error('must not run'); } } });
  t.after(() => world.stop());
  writeFileSync(join(dir, 'usage.jsonl'), JSON.stringify({ ts: new Date().toISOString(), model: 'test-model', role: 'main', promptTokens: 100, completionTokens: 20 }) + '\n');
  assert.deepEqual(world.webUi('zh').panels.map((p) => p.id), ['hardware', 'persona', 'deep-checkup']);
  for (const panel of ['tokens', 'memory-coverage', 'context-fit']) {
    const result = await world.invoke(panel, 'passiveReport', [true]); assert.equal(result.ok, true); assert.equal(result.report.usage.knownTotal, 120);
  }
  assert.equal((await world.invoke('hardware', 'passiveReport', [])).report.usage.knownTotal, 120);
  const inventory = await world.invoke('memory-coverage', 'passiveInventory', []); assert.equal(inventory.ok, false);
  assert.equal((await world.invoke('memory-coverage', 'passiveReport', [])).report.memory.inventoryState, 'unavailable');
  assert.match((await world.invoke('tokens', 'passiveText', [])).text, /120/);
  assert.equal(modelCalls, 0);
});

test('memory view automatically discovers localhost extensions and falls back to readonly manifests', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'checkup-inventory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'companion'));
  writeFileSync(join(dir, 'companion', 'config.json'), JSON.stringify({ web: { port: 18789 } }));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    assert.equal(url, 'http://127.0.0.1:18789/api/extensions');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.redirect, 'error');
    return new Response(JSON.stringify({ extensions: [
      { worldId: 'fish-brain', name: 'fishtools', version: '1.2.3', loaded: true, label: '鱼脑', kind: 'world', description: 'memory' },
      { name: 'cortico-bot-continuity', version: '2.0.0', loaded: false, kind: 'bot' },
    ] }));
  });
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: dir, homeDir: dir, memoryDir: dir });
  t.after(() => world.stop());
  const report = (await world.invoke('hardware', 'passiveReport', [])).report.memory;
  assert.equal(report.inventoryState, 'ready');
  assert.equal(report.rows.find((row) => row.id === 'fish-brain').name, '鱼脑');
  assert.equal(report.rows.find((row) => row.id === 'fish-brain').enabled, true);
  assert.equal(report.rows.find((row) => row.id === 'cortico-bot-continuity').enabled, false);
  await world.invoke('memory-coverage', 'passiveReport', []);
  assert.equal(calls, 1);
  assert.equal((await world.invoke('memory-coverage', 'passiveInventory', [])).ok, true);
  assert.equal(calls, 2);
  mkdirSync(join(dir, 'extensions'));
  writeFileSync(join(dir, 'extensions', 'package.json'), JSON.stringify({ dependencies: { fishtools: '^1.2.0', 'cortico-bot-continuity': '^2' } }));
  writeFileSync(join(dir, 'extensions', 'world-owners.json'), JSON.stringify({ 'fish-brain': 'fishtools' }));
  t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
  const fallback = await world.invoke('deep-checkup', 'cooperativeInventory', []);
  assert.equal(fallback.ok, true);
  assert.equal(fallback.inventory.rows.length, 2);
  assert.equal(fallback.inventory.rows[0].id, 'fish-brain');
  assert.equal(fallback.inventory.rows[0].enabled, null);
  assert.equal(fallback.inventory.rows[0].version, null);
  const { report: { extensionDiagnosis: offline } } = await world.invoke('hardware', 'report', ['zh']);
  assert.equal(offline.status, 'unknown');
  assert.equal(offline.inventoryReady, false);
  assert.doesNotMatch(offline.summaryZh, /启用 0|未发现明显/);
  const { report: { memory } } = await world.invoke('hardware', 'passiveReport', []);
  assert.equal(memory.inventoryState, 'partial');
  assert.ok(memory.rows.some(row => row.id === 'fish-brain' && row.enabled === null));
});

test('host load errors survive inventory projection without exporting the raw reason', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'checkup-inventory-state-'));
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: dir, homeDir: dir, memoryDir: dir });
  t.after(async () => { await world.stop(); rmSync(dir, { recursive: true, force: true }); });
  world.discoverWebPort = async () => ({ value: { extensions: [
    { name: 'theme', loaded: true, enabled: false, state: 'loaded' },
    { name: 'memory-example', loaded: false, state: 'failed', reason: 'PRIVATE HOST PATH' },
    { name: 'idle-example', loaded: false, state: 'idle' },
  ] } });
  const { inventory } = await world.invoke('deep-checkup', 'cooperativeInventory', []);
  assert.equal(inventory.rows[0].enabled, false);
  const { report: { extensionDiagnosis: check } } = await world.invoke('hardware', 'report', ['zh']);
  assert.equal(check.status, 'warn');
  assert.match(check.summaryZh, /加载失败/);
  assert.equal(check.warnings.filter(x => x.code === 'extension-load-failed').length, 1);
  assert.doesNotMatch(JSON.stringify([inventory, check]), /PRIVATE HOST PATH/);
  assert.doesNotMatch(check.summaryZh, /idle-example/);
  const { report: { memory } } = await world.invoke('hardware', 'passiveReport', []);
  assert.equal(memory.overview.tone, 'warn');
  assert.match(memory.overview.badge, /加载失败/);
  const { qa } = await world.invoke('hardware', 'operationalQa', ['zh']);
  assert.equal(qa.items[2].status, 'warn');
  assert.match(qa.items[2].answer, /加载失败/);
});

test('loaded World configured on but not mounted is distinct from disabled, failed and idle packages', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'checkup-mount-'));
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: dir, homeDir: dir, memoryDir: dir });
  t.after(async () => { await world.stop(); rmSync(dir, { recursive: true, force: true }); });
  const worlds = { town: { enabled: true, token: 'PRIVATE VALUE' }, off: { enabled: false },
    unused: { enabled: true }, waiting: { enabled: true }, pending: { enabled: true } };
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ worlds }));
  const row = id => ({ kind: 'world', worldId: id, name: id, state: 'loaded', loaded: true, enabled: false });
  let active = false;
  world.discoverWebPort = async () => ({ value: { extensions: [
    { ...row('town'), enabled: active }, row('off'), row('missing-config'),
    { ...row('unused'), kind: 'provider' }, { ...row('waiting'), state: 'idle', loaded: false },
    { ...row('pending'), state: 'pending-restart' },
  ] } });
  const diagnosis = async () => (await world.invoke('hardware', 'report', ['zh'])).report.extensionDiagnosis;
  const before = await diagnosis();
  assert.equal(before.enabledExtensions, 0);
  assert.equal(before.status, 'warn');
  assert.equal(before.warnings.length, 1);
  assert.equal(before.warnings[0].code, 'world-not-mounted');
  assert.match(before.summaryZh, /town/);
  assert.doesNotMatch(before.summaryZh, /加载失败|unused|waiting|pending|missing-config|off/);
  assert.doesNotMatch(JSON.stringify([before, world.passiveInventoryState]), /PRIVATE VALUE/);
  active = true;
  await world.invoke('hardware', 'refresh', []);
  const after = await diagnosis();
  assert.equal(after.enabledExtensions, 1);
  assert.equal(after.status, 'unknown');
  assert.match(after.summaryZh, /工具日志覆盖不足/);
  assert.deepEqual(after.warnings, []);
  mkdirSync(join(dir, 'runs', 'r1'), { recursive: true });
  const call = JSON.stringify({ mod: 'town', ts: new Date().toISOString(), failed: false });
  writeFileSync(join(dir, 'runs', 'r1', 'toolcalls.jsonl'), (call + '\n').repeat(5));
  await world.invoke('hardware', 'refresh', []);
  assert.equal((await diagnosis()).status, 'ok');
});

test('fallback port must not use a different installation with the same extension', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'checkup-foreign-'));
  const homeDir = join(dir, 'home'), botDir = join(homeDir, 'companion');
  mkdirSync(botDir, { recursive: true });
  writeFileSync(join(botDir, 'config.json'), JSON.stringify({ web: { port: 17788 } }));
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir, dataDir: botDir, homeDir, memoryDir: botDir });
  t.after(async () => { await world.stop(); rmSync(dir, { recursive: true, force: true }); });
  let local = false;
  t.mock.method(globalThis, 'fetch', async url => {
    if (!String(url).includes(':17790/')) throw Error('offline');
    return Response.json({ dir: local ? join(dir, 'extensions') : join(dir, 'other', 'extensions'),
      extensions: [{ name: 'cortico-world-self-checkup', enabled: true, loaded: true }] });
  });
  assert.equal((await world.discoverWebPort()).value, null);
  local = true;
  assert.equal((await world.discoverWebPort()).port, 17790);
});

test('runtime prompts never use a port reporting another installation, even after prior success', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'checkup-prompt-port-'));
  const homeDir = join(dir, 'home'), botDir = join(homeDir, 'companion');
  mkdirSync(botDir, { recursive: true });
  writeFileSync(join(botDir, 'config.json'), JSON.stringify({ web: { port: 17790 } }));
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir, dataDir: botDir, homeDir, memoryDir: botDir });
  t.after(async () => { await world.stop(); rmSync(dir, { recursive: true, force: true }); });
  let local = false;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const { port, pathname } = new URL(url);
    requests.push([port, pathname]);
    if (pathname === '/api/extensions') return Response.json({
      dir: local ? join(dir, 'extensions') : join(dir, 'other', 'extensions'),
      extensions: [{ name: 'cortico-world-self-checkup', enabled: true, loaded: true }],
    });
    return Response.json({ prompts: [], worlds: [] });
  });
  assert.equal(await world.readRuntimePrompts(), null);
  assert.deepEqual(requests, [['17790', '/api/extensions']]);
  local = true;
  await world.invoke('hardware', 'refresh', []);
  assert.deepEqual(await world.readRuntimePrompts(), { prompts: [], worlds: [] });
  assert.deepEqual(requests.slice(-2), [['17790', '/api/prompts'], ['17790', '/api/worlds']]);
  local = false;
  assert.equal(await world.readRuntimePrompts(), null);
  assert.equal(requests.filter(([, route]) => route === '/api/prompts').length, 1);
});

test('discoverWebPort skips sibling instance on 17788 and locks onto port hosting self-checkup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'checkup-dualport-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'companion'));
  writeFileSync(join(dir, 'companion', 'config.json'), JSON.stringify({ web: { port: 17788 } }));
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === 'http://127.0.0.1:17788/api/extensions') {
      return new Response(JSON.stringify({ extensions: [{ worldId: 'other', name: 'other', loaded: true }] }));
    }
    if (url === 'http://127.0.0.1:17789/api/extensions') {
      return new Response(JSON.stringify({
        extensions: [
          { worldId: 'self-checkup', name: 'cortico-world-self-checkup', loaded: true, label: '体检报告', kind: 'world' },
          { worldId: 'fishtools', name: 'cortico-world-fishtools', loaded: true, label: '鱼脑', kind: 'world', description: 'memory' },
        ],
      }));
    }
    throw Error('offline');
  });
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: dir, homeDir: dir, memoryDir: dir });
  t.after(() => world.stop());
  const report = (await world.invoke('hardware', 'passiveReport', [])).report.memory;
  assert.equal(report.rows.find((row) => row.id === 'fishtools')?.name, '鱼脑');
  assert.equal(report.rows.find((row) => row.id === 'fishtools')?.enabled, true);
});

test('a legacy inventory can list extensions but cannot establish who owns runtime prompts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'checkup-legacy-prompt-'));
  const homeDir = join(dir, 'home'), botDir = join(homeDir, 'companion');
  mkdirSync(botDir, { recursive: true });
  writeFileSync(join(botDir, 'config.json'), JSON.stringify({ web: { port: 17790 } }));
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir, dataDir: botDir, homeDir, memoryDir: botDir });
  t.after(async () => { await world.stop(); rmSync(dir, { recursive: true, force: true }); });
  const routes = [];
  let verified = true;
  t.mock.method(globalThis, 'fetch', async url => {
    const { pathname } = new URL(url);
    routes.push(pathname);
    if (pathname === '/api/extensions') return Response.json({
      ...(verified ? { dir: join(dir, 'extensions') } : {}),
      extensions: [{ name: 'cortico-world-self-checkup', enabled: true, loaded: true }],
    });
    return Response.json({ prompts: [], worlds: [] });
  });
  assert.ok(await world.readRuntimePrompts());
  verified = false;
  assert.equal(await world.readRuntimePrompts(), null);
  assert.equal(routes.filter(r => r === '/api/prompts').length, 1);
  assert.equal(world.passiveInventoryState.rows[0].enabled, true);
});

test('distinguish the running checkup from the copy on disk without reporting a load failure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'checkup-version-'));
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: dir, homeDir: dir, memoryDir: dir });
  t.after(async () => { await world.stop(); rmSync(dir, { recursive: true, force: true }); });
  const extension = { kind: 'world', name: 'cortico-world-self-checkup', worldId: 'self-checkup',
    state: 'pending-restart', enabled: true, loaded: true, version: '1.5.3', installedVersion: '1.5.4' };
  world.discoverWebPort = async () => ({ value: { extensions: [extension] } });
  const inspect = async () => {
    await world.invoke('hardware', 'refresh', []);
    return (await world.invoke('hardware', 'report', ['zh'])).report.extensionDiagnosis;
  };
  const diagnosis = await inspect();
  const pending = diagnosis.warnings.find(x => x.code === 'checkup-pending-restart');
  assert.match(pending?.zh ?? '', /运行.*1\.5\.3.*磁盘.*1\.5\.4.*启动/);
  assert.doesNotMatch(pending.zh, /加载失败|未挂载/);
  assert.match((await world.invoke('hardware', 'passiveText', [])).text, /运行.*1\.5\.3.*磁盘.*1\.5\.4/);
  extension.installedVersion = '1.5.4 PRIVATE-VALUE';
  assert.doesNotMatch(JSON.stringify(await inspect()), /PRIVATE-VALUE/);
  extension.state = 'loaded';
  extension.version = extension.installedVersion = '1.5.4';
  assert.ok(!(await inspect()).warnings.some(w => w.code === 'checkup-pending-restart'));
});
