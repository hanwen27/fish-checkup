import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import pkg from '../package.json' with { type: 'json' };
import { readJsonFile } from './deployment.mjs';
export interface DeepExecutor {
  /** Local inspection only: no model requests, secrets, user history or writes. */
  inspect(): {
    model: string;
    endpoint?: string;
    openCodeGo?: boolean;
    blockers?: string[];
    /** Must cover provider, model, effective prompts, pricing and adapter configuration. */
    fingerprint: string;
    contextWindow: number;
    capabilities: {
      isolated: true;
      noTools: true;
      noMemoryWrites: true;
      singleAttempt: true;
      hardLimits: true;
      usage: true;
      abort: true;
    };
    /** Complete, user-readable description including any adapter-added system prompts. */
    dataScope: string;
  };
  /** No network/model calls. Include all provider overhead; reject cases that cannot fit. */
  reserve(testCase: unknown): {
    inputTokens: number;
    outputTokens: number;
    maxCostCny: number;
    /** Optional latency estimate from matching real samples, never a fabricated default. */
    durationMs?: [number, number];
  };
  /** One billable attempt only. Honor caps, isolation and cancellation, including SDK retries. */
  execute(input: {
    runId: string;
    testCase: unknown;
    reservation: { inputTokens: number; outputTokens: number; maxCostCny: number };
    signal: AbortSignal;
  }): Promise<{
    text: string;
    toolCalls?: ToolCall[];
    inputTokens: number;
    outputTokens: number;
  costCny: number | null;
  costUsd: number | null;
  listCostUsd: number | null;
  allowanceUsd: number | null;
  estimatedCost?: boolean;
  billingSource: string | null;
    /** Include failed attempts in accounting. False means transport/provider failure, not a wrong answer. */
    ok: boolean;
    httpStatus?: number;
    /** Optional sanitized status/error summary when ok is false (never contains secrets or user data). */
    detail?: string;
  }>;
}

export function resolveCheckupHome(dataDir: string, homeDir?: string, botDir?: string): string {
  const hasCfg = (dir: string) => {
    try { return Boolean(dir) && existsSync(join(dir, 'companion', 'config.json')); } catch { return false; }
  };
  const walkUp = (start?: string): string | null => {
    if (!start) return null;
    for (let dir = resolve(start); ; dir = dirname(dir)) {
      if (hasCfg(dir)) return dir;
      const siblingHome = join(dirname(dir), 'home');
      if (siblingHome !== dir && hasCfg(siblingHome)) return siblingHome;
      if (dirname(dir) === dir) break;
    }
    return null;
  };
  if (homeDir && hasCfg(resolve(homeDir))) return resolve(homeDir);
  const fromLocal = walkUp(dataDir) || walkUp(botDir) || walkUp(process.cwd());
  if (fromLocal) return fromLocal;
  const envCandidates = [process.env.COO_HOME, process.env.CORTICO_HOME].filter((d): d is string => Boolean(d)).map((d) => resolve(d));
  const osCandidates = [
    join(homedir(), '.coo'),
    join(homedir(), '.cortico'),
    join(homedir(), 'Library', 'Application Support', 'Coopanion', 'home'),
    join(homedir(), 'Library', 'Application Support', 'Cortico', 'home'),
    join(homedir(), '.config', 'coopanion', 'home'),
    join(homedir(), '.local', 'share', 'coopanion', 'home'),
    ...(process.env.APPDATA ? [join(process.env.APPDATA, 'Coopanion', 'home'), join(process.env.APPDATA, 'Cortico', 'home')] : []),
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Coopanion', 'home')] : []),
  ];
  const found = [...envCandidates, ...osCandidates].find(hasCfg);
  if (found) return resolve(found);
  return resolve(homeDir || process.env.COO_HOME || process.env.CORTICO_HOME || dataDir);
}

type ToolCall = { name: string; arguments: Record<string, unknown> | string };

type IsolatedCase = {
  messages: Array<{ role: string; content: string }>;
  maxOutputTokens: number;
  tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  toolChoice?: 'auto' | 'required';
};

function sanitizeErrorDetail(status: number, raw?: unknown): string {
  // Providers may echo private paths, account details or arbitrary prompt text.
  const text = typeof raw === 'string' ? raw.slice(0, 1024) : '';
  const hint = /context.length|context.window|too many tokens/i.test(text) ? '请求长度可能超出模型窗口'
    : /insufficient.quota|insufficient.balance|credit balance/i.test(text) ? '请核对额度'
      : /unsupported.*tools?|tools?.*not supported/i.test(text) ? '当前通道可能不支持工具声明'
        : /model.not.found|unknown model/i.test(text) ? '请核对模型名称与权限' : '';
  return hint ? `HTTP ${status}（${hint}）` : `HTTP ${status}`;
}

export function createBuiltinIsolatedExecutor({ dataDir, homeDir, botDir }: { dataDir: string; homeDir?: string; botDir?: string }): DeepExecutor {
  const home = resolveCheckupHome(dataDir, homeDir, botDir);
  const capabilities = { isolated: true, noTools: true, noMemoryWrites: true, singleAttempt: true, hardLimits: true, usage: true, abort: true } as const;
  const dataScope = '仅发送本次合成测试消息及工具题的沙盒工具声明；无附加系统提示、工具执行、主会话或持久化记忆读写；单次请求，无重试。Token 按 UTF-8 字节保守预留；费用未知，0 仅为记账占位，不代表免费或费用上限。';
  function config() {
    let companion;
    try { companion = readJsonFile(join(home, 'companion', 'config.json')); } catch { throw Error('companion-config-unavailable'); }
    const provider = companion?.activeProvider;
    if (typeof provider !== 'string' || !provider || !/^[\w.-]+$/.test(provider) || provider === '.' || provider === '..') throw Error('provider-unavailable');
    const dir = join(home, 'providers', provider);
    let value;
    try { value = readJsonFile(join(dir, 'config.json')); } catch { throw Error('provider-config-unavailable'); }
    const model = value?.spec?.model;
    if (typeof model !== 'string' || !model.trim()) throw Error('provider-model-unavailable');
    let endpoint: URL;
    let openCodeGo = false;
    let protocol: 'openai' | 'anthropic' | 'gemini' = 'openai';
    try {
      endpoint = new URL(value.baseUrl);
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw Error();
      const rawPath = endpoint.pathname.replace(/\/+$/, '');
      const kind = String(value.kind ?? '').toLowerCase();
      if (kind === 'gemini-gateway' || /robinfrontend-pa\.googleapis\.com$/i.test(endpoint.hostname)) {
        throw Error('provider-protocol-unsupported');
      }
      // Only the official Go host and path get session metadata. Keep the user's
      // selected Go base, never retry using a metered Console route.
      const goPath = endpoint.hostname === 'opencode.ai' && /^\/(?:inference|zen)\/go(?:\/|$)/.test(rawPath);
      if (goPath) {
        if (endpoint.origin !== 'https://opencode.ai') throw Error('opencode-go-endpoint-unsupported');
        openCodeGo = true;
        const base = rawPath.startsWith('/zen/') ? '/zen/go' : '/inference/go';
        const suffix = rawPath.slice(base.length);
        if (['/anthropic', '/anthropic/v1', '/anthropic/v1/messages', '/v1/messages'].includes(suffix)
          || (kind === 'anthropic' && ['', '/v1'].includes(suffix))) {
          protocol = 'anthropic';
          endpoint.pathname = base + (base === '/zen/go' && !suffix.startsWith('/anthropic') ? '/v1/messages' : '/anthropic/v1/messages');
        } else if (['/google', '/google/v1beta', '/v1beta'].includes(suffix)
          || (['google', 'gemini'].includes(kind) && !suffix)) {
          protocol = 'gemini';
          endpoint.pathname = base + (base === '/zen/go' && !suffix.startsWith('/google') ? '' : '/google')
            + '/v1beta/models/' + encodeURIComponent(model.trim()) + ':generateContent';
        } else if (['', '/openai', '/openai/v1', '/openai/v1/chat/completions', '/v1', '/v1/chat/completions'].includes(suffix)) {
          endpoint.pathname = base + (base === '/zen/go' && !suffix.startsWith('/openai') ? '/v1/chat/completions' : '/openai/v1/chat/completions');
        } else throw Error('opencode-go-endpoint-unsupported');
      } else if (kind === 'anthropic' || /anthropic\.com$/i.test(endpoint.hostname)) {
        protocol = 'anthropic';
        endpoint.pathname = /\/messages$/.test(rawPath) ? rawPath : `${rawPath || '/v1'}/messages`;
      } else if ((kind === 'gemini' || kind === 'google' || /\/v1beta$/i.test(rawPath)) && !/openai/i.test(rawPath)) {
        protocol = 'gemini';
        const base = rawPath || '/v1beta';
        endpoint.pathname = /:generateContent$/i.test(base) ? base : `${base}/models/${encodeURIComponent(model.trim())}:generateContent`;
      } else {
        protocol = 'openai';
        endpoint.pathname = /\/chat\/completions$/.test(rawPath) ? rawPath : `${rawPath || '/v1'}/chat/completions`;
      }
    } catch (e) {
      if (e instanceof Error && ['provider-protocol-unsupported', 'opencode-go-endpoint-unsupported'].includes(e.message)) throw e;
      throw Error('provider-endpoint-unavailable');
    }
    let secret = typeof value.secret === 'string' ? value.secret.trim() : (typeof value.apiKey === 'string' ? value.apiKey.trim() : '');
    const readEnvKey = (filePath: string, keyName: string): string => {
      try {
        const env = readFileSync(filePath, 'utf8');
        const match = env.match(new RegExp(`^\\s*(?:export\\s+)?${keyName}\\s*=\\s*(.*)$`, 'm'));
        const raw = match?.[1]?.trim() ?? '';
        return (raw.startsWith('"') || raw.startsWith("'")) ? raw.match(/^(["'])(.*?)\1(?:\s*#.*)?$/)?.[2] ?? '' : raw.replace(/\s+#.*$/, '').trim();
      } catch { return ''; }
    };
    const resolveEnvName = (keyName: string): string =>
      readEnvKey(join(dir, '.env'), keyName)
      || readEnvKey(join(home, 'companion', '.env'), keyName)
      || readEnvKey(join(home, '.env'), keyName)
      || readEnvKey(join(dirname(home), '.env'), keyName)
      || (process.env[keyName]?.trim() ?? '');
    if (secret && /^[A-Za-z_][A-Za-z0-9_]{2,}$/.test(secret)) {
      const resolved = resolveEnvName(secret);
      if (resolved) secret = resolved;
      else if (openCodeGo && /(?:_KEY|_TOKEN|_SECRET)$/.test(secret)) throw Error('opencode-go-key-unavailable');
    }
    if (!secret && endpoint.hostname === 'opencode.ai') {
      secret = resolveEnvName('OPENCODE_API_KEY');
      if (!secret) throw Error(openCodeGo ? 'opencode-go-key-unavailable' : 'provider-key-unavailable');
    }
    if (!secret) {
      for (const key of ['API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
        secret = resolveEnvName(key);
        if (secret) break;
      }
    }
    if (!secret || /[\r\n]/.test(secret)) throw Error('provider-key-unavailable');
    const rawWindow = value.spec.contextWindow ?? companion?.context?.targetTokens ?? companion?.context?.maxTokens ?? companion?.context?.budget ?? 128000;
    const contextWindow = Number(rawWindow);
    const maxTokens = Number(value.spec.maxTokens ?? 8192);
    if (!Number.isSafeInteger(contextWindow) || contextWindow < 512) throw Error('context-window-unavailable');
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw Error('provider-output-limit-unavailable');
    const fingerprint = createHash('sha256').update(JSON.stringify({ provider, protocol, model, endpoint: endpoint.href, contextWindow, maxTokens, secret, dataScope })).digest('hex');
    return { model, protocol, endpoint, secret, contextWindow, maxTokens, fingerprint, openCodeGo };
  }
  function reserve(testCase: unknown, settings = config()) {
    const value = testCase as IsolatedCase;
    if (!Array.isArray(value?.messages) || !value.messages.length || value.messages.some((row) => !['system', 'user', 'assistant'].includes(row.role) || typeof row.content !== 'string')) throw Error('invalid-test-case');
    const outputTokens = value.maxOutputTokens;
    const toolBytes = value.tools?.length ? Buffer.byteLength(JSON.stringify(value.tools), 'utf8') : 0;
    const inputTokens = 256 + value.messages.reduce((total, row) => total + 16 + Buffer.byteLength(row.role + row.content, 'utf8'), 0) + toolBytes;
    if (!Number.isSafeInteger(outputTokens) || outputTokens < 1 || outputTokens > settings.maxTokens || inputTokens + outputTokens > settings.contextWindow) throw Error('reservation-or-context-unavailable');
    return { inputTokens, outputTokens, maxCostCny: 0 };
  }
  return {
    inspect() {
      try {
        const value = config();
        return { model: value.model, ...(value.openCodeGo ? { openCodeGo: true } : {}), endpoint: value.endpoint.hostname, contextWindow: value.contextWindow, fingerprint: value.fingerprint, capabilities, dataScope };
      } catch (error) {
        return { model: '', contextWindow: 0, fingerprint: '', capabilities, dataScope,
          blockers: [error instanceof Error ? error.message : 'provider-config-unavailable'] };
      }
    },
    reserve,
    async execute({ runId, testCase, reservation, signal }) {
      const settings = config();
      const required = reserve(testCase, settings);
      if (required.inputTokens > reservation.inputTokens || required.outputTokens !== reservation.outputTokens || reservation.maxCostCny < 0) throw Error('reservation-or-context-unavailable');
      signal.throwIfAborted();
      const tc = testCase as IsolatedCase;
      const tools = tc.tools ?? [];
      const hasTools = tools.length > 0;
      const msgs = tc.messages.map(({ role, content }) => ({ role, content }));
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      // Console Go uses Bearer auth across all three wire formats.
      if (settings.openCodeGo || settings.protocol === 'openai') headers.Authorization = `Bearer ${settings.secret}`;
      else if (settings.protocol === 'anthropic') headers['x-api-key'] = settings.secret;
      else headers['x-goog-api-key'] = settings.secret;
      let payload: Record<string, unknown>;
      if (settings.protocol === 'anthropic') {
        const sysText = msgs.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
        const turns = msgs.filter((m) => m.role !== 'system').map(({ role, content }) => ({ role: role === 'assistant' ? 'assistant' : 'user', content }));
        headers['anthropic-version'] = '2023-06-01';
        payload = { model: settings.model, max_tokens: required.outputTokens, ...(sysText ? { system: sysText } : {}), messages: turns };
        if (hasTools) payload.tools = tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters }));
      } else if (settings.protocol === 'gemini') {
        const sysText = msgs.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
        const contents = msgs.filter((m) => m.role !== 'system').map(({ role, content }) => ({ role: role === 'assistant' ? 'model' : 'user', parts: [{ text: content }] }));
        payload = { ...(sysText ? { systemInstruction: { parts: [{ text: sysText }] } } : {}), contents, generationConfig: { maxOutputTokens: required.outputTokens } };
        if (hasTools) payload.tools = [{ functionDeclarations: tools }];
      } else {
        const useCompletionCap = /^(?:o[134](?:-|$)|gpt-5)/i.test(settings.model.trim());
        payload = { model: settings.model, messages: msgs, stream: false };
        if (useCompletionCap) payload.max_completion_tokens = required.outputTokens;
        else payload.max_tokens = required.outputTokens;
        if (hasTools) {
          payload.tools = tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } }));
          if (tc.toolChoice === 'auto') payload.tool_choice = 'auto';
        }
      }
      if (settings.openCodeGo) {
        if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(runId)) throw Error('invalid-run-id');
        headers['User-Agent'] = pkg.name + '/' + pkg.version;
        headers['x-opencode-session'] = runId;
      }
      const response = await fetch(settings.endpoint, {
        method: 'POST', redirect: 'error', signal, headers, body: JSON.stringify(payload),
      });
      let value: any;
      let toolCalls: ToolCall[] = [];
      try { value = await response.json(); } catch {
        if (!response.ok) {
          return { ok: false, httpStatus: response.status, text: '', inputTokens: NaN, outputTokens: NaN, costCny: null, costUsd: null, listCostUsd: null, allowanceUsd: null, billingSource: null,
            detail: `HTTP ${response.status}（接口返回非 JSON 响应）`, ...(hasTools ? { toolCalls } : {}) };
        }
        throw Error('provider-response-invalid');
      }
      let text: unknown;
      let rawIn: unknown;
      let rawOut: unknown;
      if (settings.protocol === 'anthropic') {
        text = Array.isArray(value?.content) ? value.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('') : undefined;
        if (hasTools && Array.isArray(value?.content)) {
          toolCalls = value.content.filter((block: any) => block?.type === 'tool_use' && typeof block.name === 'string')
            .map((block: any) => ({ name: block.name, arguments: block.input ?? {} }));
        }
        rawIn = value?.usage?.input_tokens;
        rawOut = value?.usage?.output_tokens;
      } else if (settings.protocol === 'gemini') {
        const parts = value?.candidates?.[0]?.content?.parts;
        text = Array.isArray(parts) ? parts.map((p: any) => p?.text ?? '').join('') : undefined;
        if (hasTools && Array.isArray(parts)) {
          toolCalls = parts.filter((part: any) => typeof part?.functionCall?.name === 'string')
            .map(({ functionCall }: any) => ({ name: functionCall.name, arguments: functionCall.args ?? {} }));
        }
        rawIn = value?.usageMetadata?.promptTokenCount;
        rawOut = value?.usageMetadata?.candidatesTokenCount;
      } else {
        const message = value?.choices?.[0]?.message;
        text = message?.content;
        if (hasTools && Array.isArray(message?.tool_calls)) {
          toolCalls = message.tool_calls.filter((call: any) => typeof call?.function?.name === 'string')
            .map((call: any) => ({ name: call.function.name, arguments: call.function.arguments }));
        }
        rawIn = value?.usage?.prompt_tokens;
        rawOut = value?.usage?.completion_tokens;
      }
      const inTok = Number.isSafeInteger(rawIn) && (rawIn as number) >= 0 ? (rawIn as number) : NaN;
      const outTok = Number.isSafeInteger(rawOut) && (rawOut as number) >= 0 ? (rawOut as number) : NaN;
      // The meaning and currency of a generic provider's usage.cost are unspecified.
      const usage = settings.protocol === 'gemini' ? value?.usageMetadata : value?.usage;
      const receipt = settings.endpoint.origin === 'https://opencode.ai' ? usage : undefined;
      const meta = receipt?.opencode;
      const amount = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
      const estimatedCost = meta?.estimated === true;
      const costUsd = meta?.estimated === undefined || meta.estimated === false ? amount(receipt?.cost) : null;
      const listCostUsd = amount(meta?.list_cost);
      const allowanceUsd = settings.openCodeGo ? amount(meta?.allowance) : null;
      const rawBillingSource = meta?.billing_source;
      const billingSource = typeof rawBillingSource === 'string' && ['free', 'balance', 'go', 'go-plus', 'byok'].includes(rawBillingSource) ? rawBillingSource : null;
      const ok = response.ok && (typeof text === 'string' || (hasTools && toolCalls.length > 0));
      const errMsg = value?.error?.message ?? value?.message ?? (typeof value?.error === 'string' ? value.error : '');
      const detail = ok ? undefined : (!response.ok ? sanitizeErrorDetail(response.status, errMsg) : '响应缺少有效文本内容');
      return { ok, ...(!response.ok ? { httpStatus: response.status } : {}), text: typeof text === 'string' ? text : '', inputTokens: inTok, outputTokens: outTok,
        costCny: null, costUsd, listCostUsd, allowanceUsd, billingSource, ...(estimatedCost ? { estimatedCost } : {}),
        ...(detail ? { detail } : {}), ...(hasTools ? { toolCalls } : {}) };
    },
  };
}
