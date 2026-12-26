import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDeepCases, SANDBOX_ECHO_TOOL, scoreDeepCase } from '../src/deep-cases.mjs';
import { createBuiltinIsolatedExecutor } from '../src/deep-executor.ts';

const cases = makeDeepCases('fixture', ['tool-calling']);
const tool = SANDBOX_ECHO_TOOL;
const args = { code: 'arg_fixture', count: 7 };
const rawArgs = JSON.stringify(args);

test('isolated executor sends and decodes tools across all three protocols', async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), 'deep-tool-calling-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const companion = join(homeDir, 'companion');
  const provider = join(homeDir, 'providers', 'fixture');
  mkdirSync(companion);
  mkdirSync(provider, { recursive: true });
  writeFileSync(join(companion, 'config.json'), JSON.stringify({ activeProvider: 'fixture' }));
  const model = 'fixture-model';
  const { tools, toolChoice, ...plainCase } = cases[2];
  const messages = plainCase.messages;
  const plainResult = { ok: true, text: '你好！', inputTokens: 12, outputTokens: 8,
    costCny: null, costUsd: null, listCostUsd: null, allowanceUsd: null, billingSource: null };
  const protocols = {
    openai: {
      payload: { model, messages, stream: false, max_tokens: 512 },
      extra: { tools: [{ type: 'function', function: tool }], tool_choice: 'auto' },
      reply: (withTools) => ({
        choices: [{ message: withTools ? { content: null, tool_calls: [{ function: { name: tool.name, arguments: rawArgs } }] } : { content: '你好！' } }],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      }),
      callArgs: rawArgs,
    },
    anthropic: {
      payload: { model, messages, max_tokens: 512 },
      extra: { tools: [{ name: tool.name, description: tool.description, input_schema: tool.parameters }] },
      reply: (withTools) => ({
        content: [withTools ? { type: 'tool_use', name: tool.name, input: args } : { type: 'text', text: '你好！' }],
        usage: { input_tokens: 12, output_tokens: 8 },
      }),
      callArgs: args,
    },
    gemini: {
      payload: { contents: [{ role: 'user', parts: [{ text: messages[0].content }] }], generationConfig: { maxOutputTokens: 512 } },
      extra: { tools: [{ functionDeclarations: tools }] },
      reply: (withTools) => ({
        candidates: [{ content: { parts: [withTools ? { functionCall: { name: tool.name, args } } : { text: '你好！' }] } }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8 },
      }),
      callArgs: args,
    },
  };

  for (const [kind, fixture] of Object.entries(protocols)) {
    await t.test(kind, async (protocolTest) => {
      writeFileSync(join(provider, 'config.json'), JSON.stringify({
        kind, baseUrl: 'https://provider.invalid', secret: 'test-secret', spec: { model },
      }));
      const executor = createBuiltinIsolatedExecutor({ dataDir: homeDir, homeDir });
      const withTools = { ...plainCase, tools, toolChoice };
      const emptyTools = { ...plainCase, tools: [], toolChoice };
      const plainReservation = executor.reserve(plainCase);
      assert.deepEqual(executor.reserve(emptyTools), plainReservation);
      assert.equal(executor.reserve(withTools).inputTokens - plainReservation.inputTokens, Buffer.byteLength(JSON.stringify(tools), 'utf8'));

      let payload;
      let providerReply = fixture.reply(false);
      const fetch = protocolTest.mock.method(globalThis, 'fetch', async (_url, request) => {
        payload = JSON.parse(request.body);
        return Response.json(providerReply);
      });
      const execute = (testCase) => executor.execute({
        runId: 'fixture', testCase, reservation: executor.reserve(testCase), signal: new AbortController().signal,
      });
      for (const testCase of [plainCase, emptyTools]) {
        assert.deepEqual(await execute(testCase), plainResult);
        assert.deepEqual(payload, fixture.payload);
      }
      assert.deepEqual(await execute(withTools), { ...plainResult, toolCalls: [] });
      assert.deepEqual(payload, { ...fixture.payload, ...fixture.extra });
      providerReply = fixture.reply(true);
      assert.deepEqual(await execute(withTools), {
        ...plainResult, text: '', toolCalls: [{ name: tool.name, arguments: fixture.callArgs }],
      });
      await execute({ ...withTools, toolChoice: 'required' });
      assert.equal(Object.hasOwn(payload, 'tool_choice'), false);
      assert.equal(fetch.mock.callCount(), 5);
    });
  }
});

test('three tool cases score calls, exact arguments, and ordinary replies', () => {
  const [calling, exact, idle] = cases;
  assert.deepEqual(cases.map(({ id }) => id), ['tool-calling-0', 'tool-calling-1', 'tool-calling-2']);
  assert.deepEqual(calling.expected, { toolName: tool.name, code: 'ping_fixture', count: 1 });
  assert.deepEqual(exact.expected, { toolName: tool.name, ...args });
  const call = (value) => ({ name: tool.name, arguments: value });
  const wrongTool = { name: 'other', arguments: args };
  const check = (item, text, calls, outcome, reason) => {
    assert.deepEqual(scoreDeepCase(item, text, calls), { outcome, reason });
  };
  check(calling, '', [call('bad json')], 'pass', 'tool-call-matched');
  check(calling, '', undefined, 'fail', 'tool-not-called');
  check(exact, '', [wrongTool], 'fail', 'tool-not-called');
  for (const value of [args, rawArgs, { ...args, count: '7' }]) {
    check(exact, '', [wrongTool, call(value)], 'pass', 'tool-call-matched');
  }
  for (const value of ['bad json', null, [], {}, { ...args, code: 'ARG_FIXTURE' },
    ...[6, 7.1, '7.0', '7e0', ' 7', '7x', true].map((count) => ({ ...args, count }))]) {
    check(exact, '', [call(value)], 'fail', 'tool-args-invalid');
  }
  check(idle, '你好！', [wrongTool], 'fail', 'tool-unexpected-call');
  check(idle, ' 你好！ ', [], 'pass', 'tool-idle-matched');
  check(idle, ' \n ', [], 'fail', 'response-unavailable');
  check(idle, null, [], 'fail', 'response-unavailable');
});
