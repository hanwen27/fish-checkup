import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const cssFiles = [
  'dist/webui.css',
  'src/grouped-webui.css',
  'src/mental-webui.css',
  'src/passive-webui.css',
  'src/persona-showcase.css',
];

test('light-mode CSS hygiene: no dark-only fallback overrides, un-tokenized rgba, or low-contrast segments', () => {
  const distCss = readFileSync(join(ROOT, 'dist/webui.css'), 'utf8');

  assert.match(
    distCss,
    /\.sc-panel,\s*\.sc-deep-root,\s*\.sc-pass-root,\s*\.sc-group-shell\s*\{/,
    'dist/webui.css must define --sc-* root tokens for .sc-panel, .sc-deep-root, .sc-pass-root, and .sc-group-shell'
  );
  assert.equal((distCss.match(/\{/g) || []).length, (distCss.match(/\}/g) || []).length, 'dist/webui.css braces balanced');
  assert.equal((distCss.match(/\(/g) || []).length, (distCss.match(/\)/g) || []).length, 'dist/webui.css parens balanced');
  assert.match(distCss, /light-dark\(/, 'CSS must use light-dark() for dual theme support');
  assert.match(
    distCss,
    /@supports not \(color:\s*light-dark\(/,
    'dist/webui.css must include @supports fallback for older runtimes'
  );

  // `.sc-deep-root` layout block must not redefine --sc-fg / --sc-line / --sc-dim / --sc-accent
  const deepLayout = distCss.match(/\.sc-deep-root\s*\{[^}]*\}/);
  assert.ok(deepLayout, '.sc-deep-root block exists');
  assert.doesNotMatch(
    deepLayout[0],
    /--sc-(fg|line|dim|accent)\s*:/,
    '.sc-deep-root must not override root --sc-* tokens'
  );

  for (const forbidden of [
    '#363b39',
    '#f2f4f3',
    '#a5aba8',
    '#3fd5aa',
    '#1d201f',
    '#151817',
    'rgba(255, 255, 255, 0.025)',
    '#7fb0d4',
    '#e5ad74',
    '#d98d63',
  ]) {
    assert.equal(
      distCss.includes(forbidden),
      false,
      `dist/webui.css must not contain dark-only literal: ${forbidden}`
    );
  }

  for (const rel of cssFiles) {
    const css = readFileSync(join(ROOT, rel), 'utf8');
    // Verify no raw rgba(...) outside light-dark(...)
    const withoutLightDark = css.replace(/light-dark\([^;{}]+\)/g, '');
    assert.doesNotMatch(
      withoutLightDark,
      /\brgba?\(/i,
      `${rel} must not use raw rgb()/rgba() outside light-dark()`
    );

    const quoteMatch = css.match(/\.sc-showcase-quote\s*\{[^}]*\}/);
    if (quoteMatch) {
      assert.match(
        quoteMatch[0],
        /light-dark\(/,
        `${rel} .sc-showcase-quote must use light-dark() for both light and dark Coopanion themes`
      );
    }
    const orbStrain = css.match(/\.sc-mental-orb-strain\s*\{[^}]*\}/);
    if (orbStrain) {
      assert.match(orbStrain[0], /--sc-bad-bg/, `${rel} .sc-mental-orb-strain should use --sc-bad-bg`);
    }
    const pillBad = css.match(/\.sc-mental-pill-bad\s*\{[^}]*\}/);
    if (pillBad) {
      assert.match(pillBad[0], /--sc-bad-bg/, `${rel} .sc-mental-pill-bad should use --sc-bad-bg`);
    }
    for (let i = 0; i <= 5; i++) {
      const seg = css.match(new RegExp(`\\.sc-mental-seg-${i}\\s*\\{[^}]*\\}`));
      if (seg) {
        assert.match(
          seg[0],
          /light-dark\(/,
          `${rel} .sc-mental-seg-${i} must use light-dark() for accessible contrast`
        );
      }
    }
  }
});
