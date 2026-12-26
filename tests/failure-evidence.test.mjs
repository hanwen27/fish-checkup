import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readUsage } from '../src/collect.mjs';
import { stability } from '../src/hardware.mjs';
import { buildExtensionDiagnosis, collectPassiveDiagnostics, passiveReportText } from '../src/passive-diagnostics.mjs';
import { buildOperationalQa } from '../src/operational-qa.mjs';

const ts = '2026-12-25T12:00:00Z';
function fixture(t, tools = [], usage = []) {
  const dataDir = mkdtempSync(join(tmpdir(), 'checkup-errors-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const runDir = join(dataDir, 'runs', 'r-20261225-120000-abcd');
  mkdirSync(runDir, { recursive: true });
  const lines = rows => rows.map(row => JSON.stringify({ ts, ...row })).join('\n') + '\n';
  writeFileSync(join(runDir, 'toolcalls.jsonl'), lines(tools.map(row => ({ mod: 'demo', ...row }))));
  writeFileSync(join(dataDir, 'usage.jsonl'), lines(usage));
  return { dataDir, ...collectPassiveDiagnostics({ dataDir, now: Date.parse(ts), snapshot: {}, timezone: 'Asia/Shanghai' }) };
}

test('a tool call is counted once, from the host flag or an explicit result, never its arguments or an excerpt', t => {
  const errors = [
    { failed: true, result: { failed: true }, receipt: '{"ok":false}' },
    { result: { failed: true } }, { output: { ok: false } },
    { ok: false, error: 'PRIVATE_TOOL_BODY' }, { receipt: '{"success":false}' },
    { receipt: { result: { output: { isError: true } } } },
    { receipt: '{"response":{"statusCode":503}}' }, { httpStatus: '429' },
    { output: { status: 401 } }, { receipt: '{"error":{"message":"PRIVATE_TOOL_BODY"}}' },
  ];
  const safe = [
    { args: { ok: false }, receipt: 'example: HTTP 500' }, { status: 'failed previously' },
    { result: { status: 200, error: null } }, { receipt: '{"ok":false,"tail":' },
    { receipt: '{"ok":false}', chars: 1000 }, { output: { failed: 'false' } },
    { receipt: '{"ok":true,"error":"old warning"}' }, { receipt: '[{"failed":true}]' },
    { result: { data: { status: 500 } } }, { output: { code: 401 } },
    { receipt: '{"message":"failed","error":false}' },
  ];
  const p = fixture(t, [...errors, ...safe]);
  const a = p.activity;
  assert.equal(a.totalCalls, errors.length + safe.length);
  assert.equal(a.totalFailures, errors.length);
  assert.equal(a.hostFailures, 1);
  assert.equal(a.resultFailures, errors.length - 1);
  assert.equal(a.rows[0].failures, errors.length);
  assert.doesNotMatch(JSON.stringify(a) + passiveReportText(p), /PRIVATE_TOOL_BODY/);
  assert.match(passiveReportText(p), /宿主标记 1 次.*回执.*9 次/);
});

test('a small plugin with failed calls stays visible beyond the display cap', t => {
  const many = Array.from({ length: 105 }, (_, i) => ({ mod: 'busy' + i, chars: 5000 }));
  const { activity } = fixture(t, [...many, ...Array.from({ length: 6 }, () => ({ chars: 0, receipt: '{"ok":false}' }))]);
  assert.equal(activity.rows.length, 100);
  assert.equal(activity.omittedGroups, 6);
  assert.equal(buildExtensionDiagnosis({ activity }).failingPlugins[0]?.id, 'demo');
});

test('HTTP codes distinguish auth, throttling and upstream errors without recounting aborted or diagnostic attempts', t => {
  const p = fixture(t, [], [
    { status: 429 }, { attempt: { status: '429', outcome: 'failed' } },
    { outcome: 'failed', status: 401 }, { attempt: { outcome: 'failed', status: 503 } },
    { outcome: 'failed', status: 200 }, { outcome: 'aborted', status: 401 },
    { role: 'other', status: 409 }, { attempt: { purpose: 'diagnostic', status: 502 } },
    { outcome: 'discarded', status: 403 }, { status: 200 }, { status: '500 PRIVATE' },
  ]);
  const dim = stability(readUsage(p.dataDir, { now: new Date(ts) }));
  assert.equal(dim.state, 'unknown');
  const codes = dim.evidence.find(v => v.label === '失败请求的 HTTP 状态');
  assert.match(codes.value, /429 × 2/);
  assert.match(codes.value, /401 × 1/);
  assert.match(codes.value, /503 × 1/);
  assert.doesNotMatch(codes.value, /500|502|409|403|200|PRIVATE/);
  assert.equal(p.usage.failedIncomplete, 9);
  const detail = buildOperationalQa({ report: { hardware: { dimensions: [dim] } }, passive: p }).items[0].detail;
  assert.match(detail, /429/);
  assert.match(detail, /不能确定故障根因/);
});
