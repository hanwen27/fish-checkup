import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createBuiltinIsolatedExecutor } from '../src/deep-executor.ts';
import { DeepCheckup } from '../src/deep-checkup.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CheckupWorld } from '../src/world.ts';

test('World deep endpoints stay isolated from cognition and ordinary report routes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'coo-deep-world-'));
  t.after(() => { assert.ok(resolve(dir).startsWith(resolve(tmpdir()))); rmSync(dir, { recursive: true, force: true }); });
  let invoked = 0;
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: dir, homeDir: dir, memoryDir: dir });
  await world.start({
    modelFacts: { model: () => 'active-model', contextWindow: () => 32000 }, log: { info() {} },
    cognition: { request() { invoked += 1; throw Error('must not run'); } },
    pushEvent() { invoked += 1; throw Error('must not run'); },
  });
  const result = await world.invoke('deep-checkup', 'deepPreflight', [{}]);
  assert.equal(result.ready, false);
  assert.equal(result.capability.model, 'active-model');
  assert.equal((await world.invoke('deep-checkup', 'deepStatus', [])).run, null);
  assert.equal((await world.invoke('deep-checkup', 'deepStart', [{ accepted: true }])).ok, false);
  assert.equal((await world.invoke('deep-checkup', 'report', [])).error, 'unknown-deep-method');
  assert.match((await world.invoke('deep-checkup', 'deepText', [])).text, /尚无/);
  const cooperative = await world.invoke('deep-checkup', 'cooperativeStatus', []);
  assert.equal(cooperative.capability.ready, false);
  assert.equal(cooperative.capability.blocker, 'cooperative-host-unavailable');
  assert.equal((await world.invoke('deep-checkup', 'cooperativePreflight', [{ mode: 'mechanism' }])).ready, false);
  assert.equal((await world.invoke('deep-checkup', 'cooperativeStart', [{ accepted: true }])).ok, false);
  assert.match((await world.invoke('deep-checkup', 'cooperativeText', [])).text, /尚无/);
  assert.equal(invoked, 0);
  await world.stop();
});

function providerFixture(t, baseUrl) {
  const dir = mkdtempSync(join(tmpdir(), 'coo-builtin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'companion'));
  mkdirSync(join(dir, 'providers', 'fixture'), { recursive: true });
  writeFileSync(join(dir, 'companion', 'config.json'), JSON.stringify({ activeProvider: 'fixture' }));
  const config = { baseUrl, secret: 'fixture-secret', spec: { model: 'fixture-model', contextWindow: 128000, maxTokens: 1024 } };
  const save = () => writeFileSync(join(dir, 'providers', 'fixture', 'config.json'), JSON.stringify(config));
  save();
  return { dir, config, save, executor: createBuiltinIsolatedExecutor({ dataDir: dir, homeDir: dir }) };
}

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('builtin executor performs one isolated HTTP request and preserves actual usage', async (t) => {
  const requests = [];
  const url = await listen(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 23, completion_tokens: 7 } }));
  });
  const { executor, dir } = providerFixture(t, url);
  const inspection = executor.inspect();
  assert.equal(inspection.endpoint, '127.0.0.1');
  assert.doesNotMatch(JSON.stringify(inspection), /fixture-secret/);
  const testCase = { messages: [{ role: 'user', content: '合成数据' }], maxOutputTokens: 128 };
  const reservation = executor.reserve(testCase);
  const result = await executor.execute({ runId: 'fixture', testCase, reservation, signal: new AbortController().signal });
  assert.deepEqual(result, { ok: true, text: '{"ok":true}', inputTokens: 23, outputTokens: 7, costCny: null, costUsd: null, listCostUsd: null, allowanceUsd: null, billingSource: null });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].headers.authorization, 'Bearer fixture-secret');
  assert.deepEqual(Object.keys(requests[0].body).sort(), ['max_tokens', 'messages', 'model', 'stream']);
  assert.deepEqual(requests[0].body.messages, testCase.messages);
  const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: join(dir, 'bots', 'test', 'data'), memoryDir: dir });
  const plan = await world.invoke('deep-checkup', 'deepPreflight', [{ groups: ['instructions'] }]);
  assert.equal(plan.ready, true);
  assert.equal((await world.invoke('deep-checkup', 'deepStart', [{ planId: plan.plan.id, disclosureHash: plan.plan.disclosureHash, accepted: true }])).ok, true);
  await world.deep.task;
  assert.equal((await world.invoke('deep-checkup', 'deepStatus', [])).run.state, 'completed');
  assert.equal(requests.length, 5);
  await world.stop();
});

test('deep history uses the host timezone and refuses to export a replacement run under the old ID', async t => {
  const { dir, executor } = providerFixture(t, 'https://example.invalid/v1');
  const makeWorld = () => {
    const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: dir, homeDir: dir, memoryDir: dir,
      stateDirOverride: dir, deepExecutor: executor, timezone: 'Asia/Shanghai' });
    world.passiveInventoryState = { status: 'ready', rows: [] };
    t.after(() => world.stop());
    return world;
  };
  executor.execute = async ({ testCase }) => ({ ok: true, text: JSON.stringify(testCase.expected),
    inputTokens: 100, outputTokens: 10, costCny: null });
  const writer = makeWorld();
  const complete = async when => {
    writer.deep.now = () => Date.parse(when);
    const { plan } = writer.deep.preflight({ groups: ['instructions'] });
    const result = writer.deep.start({ planId: plan.id, disclosureHash: plan.disclosureHash, accepted: true });
    assert.equal(result.ok, true);
    await writer.deep.task;
    assert.equal(writer.deep.run.state, 'completed');
    return result.runId;
  };
  const before = await complete('2026-12-03T16:04:23Z');
  const reader = makeWorld();
  const get = (method, ...args) => reader.invoke('deep-checkup', method, args);
  const { report } = await get('deepStatus');
  assert.match(report.startedLabel, /2026-12-04 00:04:23 GMT\+8/);
  const exported = (await get('deepText', before)).text;
  assert.ok(exported.includes(report.startedLabel));
  assert.ok(exported.includes(report.scopeLabel));
  const after = await complete('2026-12-07T11:13:23Z');
  assert.notEqual(before, after);
  assert.deepEqual(await get('deepText', before), { ok: false, error: 'storage-changed' });
  const latest = (await get('deepText', after)).text;
  assert.match(latest, /2026-12-07 19:13:23 GMT\+8/);
  assert.equal((await get('deepText')).text, latest);
  writeFileSync(join(dir, 'deep-checkup.json'), '{');
  assert.deepEqual(await get('deepText', after), { ok: false, error: 'storage-invalid' });
});

test('builtin inspection handles env keys, configuration changes and hard local caps', async (t) => {
  const { executor, config, save, dir } = providerFixture(t, 'https://example.invalid/v1/');
  const first = executor.inspect().fingerprint;
  config.secret = ''; save();
  assert.deepEqual(executor.inspect().blockers, ['provider-key-unavailable']);
  writeFileSync(join(dir, 'providers', 'fixture', '.env'), 'OPENAI_API_KEY="env-secret"\n');
  assert.ok(executor.inspect().fingerprint);
  assert.notEqual(executor.inspect().fingerprint, first);
  assert.doesNotMatch(JSON.stringify(executor.inspect()), /env-secret/);
  const testCase = { messages: [{ role: 'user', content: 'hello' }], maxOutputTokens: 128 };
  assert.throws(() => executor.reserve({ ...testCase, maxOutputTokens: 1025 }));
  assert.throws(() => executor.reserve({ ...testCase, messages: [{ role: 'user', content: 'x'.repeat(128000) }] }));
  const engine = new DeepCheckup({ executor, save() {} });
  const preflight = engine.preflight();
  assert.equal(preflight.ready, true);
  config.spec.model = 'changed-model'; save();
  assert.equal(engine.start({ accepted: true, planId: preflight.plan.id, disclosureHash: preflight.plan.disclosureHash }).error, 'configuration-changed');
});

for (const [httpStatus, json, metered, reason] of [
  [401, true, false, 'provider-auth'],
  [403, false, false, 'provider-auth'],
  [429, true, false, 'provider-rate-limit'],
  [429, false, false, 'provider-rate-limit'],
  [500, false, false, 'provider-server-error'],
  [503, true, true, 'provider-server-error'],
]) {
  test(`HTTP ${httpStatus} (${json ? 'json' : 'html'}) pauses on the first request without automatic retries`, async t => {
    const { executor, dir } = providerFixture(t, 'https://example.invalid/v1');
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      return new Response(json ? JSON.stringify({
        error: { message: 'private-proxy-detail Bearer secret-value-123' },
        ...(metered ? { usage: { prompt_tokens: 20, completion_tokens: 3 } } : {}),
      }) : '<html>private-proxy-detail</html>', { status: httpStatus });
    });
    const world = new CheckupWorld({ cfg: { enabled: true }, botDir: dir, dataDir: dir, memoryDir: dir,
      homeDir: dir, deepExecutor: executor, stateDirOverride: dir });
    t.after(() => world.stop());
    world.passiveInventoryState = { status: 'ready', rows: [] };
    const invoke = (method, body) => world.invoke('deep-checkup', method, [body]);
    const { plan } = await invoke('deepPreflight', { groups: ['instructions'] });
    const result = await invoke('deepStart', { accepted: true, planId: plan.id, disclosureHash: plan.disclosureHash });
    assert.equal(result.ok, true);
    await world.deep.task;
    const { run } = await invoke('deepStatus');
    assert.equal(calls, 1);
    assert.equal(run.state, 'paused');
    assert.equal(run.reason, reason);
    assert.match(run.reasonDetail, new RegExp('HTTP ' + httpStatus));
    assert.doesNotMatch(JSON.stringify(run), /private-proxy-detail|secret-value/);
    const requiresReview = !metered;
    assert.equal(!!run.unsettled, requiresReview);
    assert.equal(run.usage.complete, !requiresReview);
    if (metered) assert.equal(run.usage.inputTokens, 20);
    assert.equal((await invoke('deepPreflight', {})).ready, !requiresReview);
    const review = await invoke('deepReviewUsage', { runId: run.id, acknowledged: true });
    assert.equal(review.ok, requiresReview);
    assert.equal((await invoke('deepPreflight', {})).ready, true);
    assert.equal(calls, 1);
  });
}

test('builtin transport normalizes endpoints, does not retry and keeps absent usage unknown', async (t) => {
  let calls = 0;
  const { executor, config, save } = providerFixture(t, 'https://example.invalid/v1/');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    assert.equal(url.href, 'https://example.invalid/v1/chat/completions');
    assert.equal(options.redirect, 'error');
    return new Response(JSON.stringify({ error: { message: 'rejected' } }), { status: 429 });
  });
  const testCase = { messages: [{ role: 'user', content: 'hello' }], maxOutputTokens: 128 };
  for (const baseUrl of ['https://example.invalid/v1/', 'https://example.invalid/v1/chat/completions/']) {
    config.baseUrl = baseUrl; save();
    const result = await executor.execute({ testCase, reservation: executor.reserve(testCase), signal: new AbortController().signal });
    assert.equal(result.ok, false);
    assert.equal(Number.isNaN(result.inputTokens), true);
  }
  assert.equal(calls, 2);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(executor.execute({ testCase, reservation: executor.reserve(testCase), signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 2);
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  const active = new AbortController();
  const pending = executor.execute({ testCase, reservation: executor.reserve(testCase), signal: active.signal });
  active.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('OpenCode Go uses the extension identity and actual checkup run, without crossing into pay-as-you-go', async t => {
  const { config, save, executor } = providerFixture(t, 'https://opencode.ai/inference/go');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), headers: init.headers });
    if (url.pathname.endsWith('/messages')) {
      return Response.json({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 3, output_tokens: 1, cost: 0, opencode: { list_cost: 0.0047, allowance: 0.0008, billing_source: 'go' } } });
    }
    if (url.pathname.endsWith(':generateContent')) {
      return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, cost: 0, opencode: { list_cost: 0.0047, allowance: 0.0008, billing_source: 'go' } } });
    }
    return Response.json({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0, opencode: { list_cost: 0.0047, allowance: 0.0008, billing_source: 'go' } } });
  });
  const engine = new DeepCheckup({ executor, save() {} });
  const initial = engine.preflight();
  assert.equal(initial.ready, true);
  assert.equal(initial.capability.openCodeGo, true);
  assert.equal(calls.length, 0);
  const testCase = { messages: [{ role: 'user', content: 'fixture' }], maxOutputTokens: 32 };
  const run = runId => executor.execute({ runId, testCase, reservation: executor.reserve(testCase), signal: new AbortController().signal });
  for (const [base, target] of [
    ['/inference/go', '/inference/go/openai/v1/chat/completions'],
    ['/inference/go/openai/v1/', '/inference/go/openai/v1/chat/completions'],
    ['/inference/go/anthropic', '/inference/go/anthropic/v1/messages'],
    ['/inference/go/google/v1beta', '/inference/go/google/v1beta/models/fixture-model:generateContent'],
    ['/zen/go/v1', '/zen/go/v1/chat/completions'],
    ['/zen/go/anthropic', '/zen/go/anthropic/v1/messages'],
    ['/zen/go/google', '/zen/go/google/v1beta/models/fixture-model:generateContent'],
  ]) {
    config.baseUrl = 'https://opencode.ai' + base; save();
    const result = await run('checkup-run-1');
    assert.deepEqual([result.ok, result.text, result.inputTokens, result.outputTokens, result.costUsd, result.listCostUsd, result.allowanceUsd, result.billingSource], [true, 'ok', 3, 1, 0, 0.0047, 0.0008, 'go']);
    const last = calls.at(-1);
    assert.equal(last.url, 'https://opencode.ai' + target);
    assert.equal(last.headers.Authorization, 'Bearer fixture-secret');
    assert.equal(last.headers['x-api-key'], undefined);
    assert.equal(last.headers['x-goog-api-key'], undefined);
    assert.match(last.headers['User-Agent'], /^cortico-world-self-checkup\/\d+\./);
    assert.equal(last.headers['x-opencode-session'], 'checkup-run-1');
  }
  await run('checkup-run-2');
  assert.equal(calls.at(-1).headers['x-opencode-session'], 'checkup-run-2');
  for (const base of ['https://opencode.ai/inference/openai/v1', 'https://opencode.ai.example.invalid/inference/go', 'https://example.invalid/zen/go/v1', 'https://opencode.ai/inference/goose']) {
    config.baseUrl = base; save();
    assert.notEqual(executor.inspect().openCodeGo, true);
    const other = await run('other');
    assert.equal(other.allowanceUsd, null);
    if (new URL(base).origin !== 'https://opencode.ai') {
      assert.deepEqual([other.costUsd, other.listCostUsd, other.billingSource], [null, null, null]);
    }
    assert.equal(calls.at(-1).headers['x-opencode-session'], undefined);
  }
  for (const [kind, key] of [['anthropic', 'x-api-key'], ['gemini', 'x-goog-api-key']]) {
    config.baseUrl = 'https://example.invalid';
    config.kind = kind; save();
    await run('native');
    const { headers } = calls.at(-1);
    assert.equal(headers[key], 'fixture-secret');
    assert.equal(headers.Authorization, undefined);
    assert.equal(headers['x-opencode-session'], undefined);
  }
});

test('OpenCode BYOK estimates and malformed monetary fields do not become actual USD charges', async t => {
  const { executor } = providerFixture(t, 'https://opencode.ai/inference/openai/v1');
  const testCase = { messages: [{ role: 'user', content: 'fixture' }], maxOutputTokens: 32 };
  const run = () => executor.execute({ runId: 'estimates', testCase, reservation: executor.reserve(testCase), signal: new AbortController().signal });
  const usage = { prompt_tokens: 3, completion_tokens: 1, cost: 0.025, opencode: { estimated: true, billing_source: 'byok', list_cost: 0.025 } };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: 'ok' } }], usage }));
  const a = await run();
  assert.deepEqual([a.costUsd, a.estimatedCost, a.listCostUsd, a.billingSource], [null, true, 0.025, 'byok']);
  usage.opencode = { list_cost: -1, estimated: 'no', billing_source: 'not-a-billing-source', allowance: -1 };
  const b = await run();
  assert.deepEqual([b.costUsd, b.listCostUsd, b.allowanceUsd, b.billingSource], [null, null, null, null]);
  assert.equal(b.inputTokens, 3);
});

test('Go preflight refuses missing Go credentials and unsupported endpoints locally', async t => {
  const { dir, config, save, executor } = providerFixture(t, 'https://opencode.ai/inference/go/openai/v1');
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('no network allowed'); });
  config.secret = ''; save();
  const env = join(dir, 'providers', 'fixture', '.env');
  writeFileSync(env, 'OPENAI_API_KEY=unrelated\n');
  assert.deepEqual(executor.inspect().blockers, ['opencode-go-key-unavailable']);
  writeFileSync(env, 'OPENCODE_API_KEY=fixture-opencode\n');
  const info = executor.inspect();
  assert.equal(info.openCodeGo, true);
  assert.ok(info.fingerprint);
  assert.doesNotMatch(JSON.stringify(info), /fixture-opencode|unrelated/);
  config.baseUrl = 'https://opencode.ai/inference/go/openai/v1/responses'; save();
  assert.deepEqual(executor.inspect().blockers, ['opencode-go-endpoint-unsupported']);
  config.baseUrl = 'http://opencode.ai/inference/go'; save();
  assert.deepEqual(executor.inspect().blockers, ['opencode-go-endpoint-unsupported']);
  assert.equal(fetch.mock.callCount(), 0);
});
