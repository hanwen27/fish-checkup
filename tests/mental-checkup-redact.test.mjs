import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSensitiveText, buildMentalPack } from '../src/mental-checkup.mjs';

for (const language of ['zh', 'en']) {
  const replacement = language === 'en' ? '[redacted]' : '[已脱敏]';
  test(`redacts key assignments and inline labels (${language})`, () => {
    for (const label of ['SECRET_KEY', 'ACCESS_KEY', 'secret_key', 'access_key', 'API-KEY', 'api-key', 'Api-Key', 'AWS_SECRET_KEY', 'AWS_ACCESS_KEY']) {
      for (const separator of ['=', ': ']) {
        assert.equal(redactSensitiveText(`${label}${separator}private-value`, language), `${label}${separator}${replacement}`);
        assert.equal(redactSensitiveText(`value: ${label}${separator}"private value"; end`, language), `value: ${label}${separator}${replacement}; end`);
      }
      assert.equal(redactSensitiveText(`export ${label}=private value`, language), `export ${label}=${replacement}`);
    }
  });

  test(`redacts Chinese secret labels (${language})`, () => {
    for (const label of ['密钥', '令牌', '密码', '私钥', '访问密钥']) {
      for (const colon of [':', '：']) {
        for (const value of ['private-value', '"private value"', "'private value'", 'private value']) {
          assert.equal(redactSensitiveText(`${label}${colon} ${value}；下一项`, language), `${label}${colon} ${replacement}；下一项`);
        }
      }
    }
    assert.equal(redactSensitiveText('密码：first\n令牌：second', language), `密码：${replacement}\n令牌：${replacement}`);
  });

  test(`redacts short and truncated sk tokens (${language})`, () => {
    for (const value of ['sk-', 'sk-a', 'sk-abc123', 'sk-abc123...', 'sk-abc123…', 'sk-proj-abc_123...', 'SK-short', 'sk-abcdefghijklmnop']) {
      assert.equal(redactSensitiveText(`token (${value}) end`, language), `token (${replacement}) end`);
    }
    assert.equal(redactSensitiveText('ordinary text', language), 'ordinary text');
  });

  for (const [skipped, deduped] of [[0, 0], [1, 0], [0, 1], [2, 2]]) {
    test(`pack summary reports skipped=${skipped}, deduplicated=${deduped} (${language})`, () => {
      const pack = buildMentalPack({
        selectedIds: ['runtime-prompts', ...Array.from({ length: skipped }, (_, i) => `unknown-${i}`)],
        runtimePrompts: { prompts: Array.from({ length: deduped + 1 }, (_, i) => ({ key: `block-${i}`, title: `block-${i}`, content: 'Shared review evidence.' })) },
        language,
      });
      assert.equal(pack.ok, true);
      assert.equal(pack.skippedIds.length, skipped);
      assert.equal(pack.dedupedIds.length, deduped);
      const expected = language === 'en'
        ? `Review pack: 1 items; skipped ${skipped}; deduplicated ${deduped}.`
        : `排查包：1 份材料；已跳过 ${skipped} 条；已去重 ${deduped} 条。`;
      assert.equal(pack.summary, expected);
      assert.ok(pack.packText.includes(expected));
      assert.doesNotMatch(pack.summary, /完整排查包|full review pack|complete review pack/i);
    });
  }
}

test('redactSensitiveText masks quoted JSON credential keys and values', () => {
  const sample = JSON.stringify({
    api_key: 'demo-api-key-value-123',
    token: 'demo-token-value-456',
    password: 'demo-password-789',
    secretKey: 'demo-secret-000',
    '密钥': '中文秘密值',
    normalField: 'keep-visible',
  });
  const masked = redactSensitiveText(sample, 'zh');
  assert.doesNotMatch(masked, /demo-api-key-value-123|demo-token-value-456|demo-password-789|demo-secret-000|中文秘密值/);
  assert.match(masked, /"normalField":"keep-visible"/);
  assert.match(masked, /\[已脱敏\]/);
});
