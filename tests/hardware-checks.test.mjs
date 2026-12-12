import assert from 'node:assert/strict';
import test from 'node:test';
import { contextConfig } from '../src/hardware.mjs';

const config = {
  ok: true,
  context: { maxTokens: 80000, softRatio: 0.8, keepRatio: 0.25, firstTurn: false },
  rounds: { soft: 20, hard: 40 },
};

test('unknown window excludes maxTokens from passed/total while retaining evidence', () => {
  const result = contextConfig(config, null);
  assert.deepEqual(result.checks, { passed: 4, sampled: 4, total: 4 });
  assert.equal(result.score, 100);
  assert.equal(result.evidence.length, 5);
  assert.match(result.evidence[0].hint, /缺值未计/);
});

test('unknown fields are excluded but near and bad checks remain in total', () => {
  const result = contextConfig({
    ...config,
    context: { ...config.context, softRatio: 0.65, keepRatio: 0.8, firstTurn: null },
  }, null);
  assert.deepEqual(result.checks, { passed: 1, sampled: 3, total: 3 });
});

test('fully known checks preserve the five-item contract', () => {
  const result = contextConfig(config, 128000);
  assert.deepEqual(result.checks, { passed: 5, sampled: 5, total: 5 });
});

test('all unknown checks preserve the skipped dimension contract', () => {
  const result = contextConfig({ ok: true, context: {}, rounds: {} }, null);
  assert.equal(result.state, 'unknown');
  assert.equal(result.score, null);
  assert.equal(result.checks, undefined);
  assert.equal(result.evidence.length, 5);
});
