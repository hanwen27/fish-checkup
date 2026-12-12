import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHECKUP_DEFAULTS, CHECKUP_ID, CheckupWorld } from '../src/world.ts';

const defaultPrefs = {
  panelPalette: 'auto',
  critGridDefaultOpen: true,
  showFishBagu: true,
  scheduledReminder: false,
  heavyPromptPct: 15,
  qaTone: 'balanced',
};

const fieldsByGroup = [
  ['world:self-checkup:appearance', ['panelPalette', 'critGridDefaultOpen', 'showFishBagu']],
  ['world:self-checkup', ['sampleDays', 'quizEnabled', 'scheduledReminder']],
  ['world:self-checkup:sensitivity', ['heavyPromptPct', 'qaTone']],
];

const pathFor = (field) => `worlds.${CHECKUP_ID}.${field}`;

function fixture(t, cfg = { enabled: true }) {
  const directory = mkdtempSync(join(tmpdir(), 'checkup-config-groups-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const world = new CheckupWorld({ cfg, botDir: directory, dataDir: directory, memoryDir: directory });
  return { world, configFile: join(directory, 'config.json') };
}

test('world config groups share stable ids, paths, enums and hot defaults across locales', (t) => {
  const { world } = fixture(t);
  const zh = world.webUi('zh').config;
  const en = world.webUi('en').config;
  const ids = fieldsByGroup.map(([id]) => id);
  assert.deepEqual(zh.map(({ id }) => id), ids);
  assert.deepEqual(en.map(({ id }) => id), ids);
  assert.deepEqual(zh.map(({ schema }) => schema.title), ['外观与主题', '采样与测验', '体检提醒灵敏度']);
  assert.deepEqual(en.map(({ schema }) => schema.title), ['Appearance & Theme', 'Sampling & Quiz', 'Checkup Alert Sensitivity']);

  for (const [field, value] of Object.entries(defaultPrefs)) {
    assert.ok(Object.hasOwn(CHECKUP_DEFAULTS, field), field);
    assert.equal(CHECKUP_DEFAULTS[field], value, field);
  }

  for (const groups of [zh, en]) {
    for (const [index, [, fields]] of fieldsByGroup.entries()) {
      const { properties } = groups[index].schema;
      assert.deepEqual(Object.keys(properties).sort(), fields.map(pathFor).sort());
      for (const field of fields.filter((name) => Object.hasOwn(defaultPrefs, name))) {
        assert.equal(properties[pathFor(field)]['x-hot'], true, field);
        assert.equal(properties[pathFor(field)].default, defaultPrefs[field], field);
      }
    }

    const palette = groups[0].schema.properties[pathFor('panelPalette')];
    const sampleDays = groups[1].schema.properties[pathFor('sampleDays')];
    const reminder = groups[1].schema.properties[pathFor('scheduledReminder')];
    const heavyPromptPct = groups[2].schema.properties[pathFor('heavyPromptPct')];
    const qaTone = groups[2].schema.properties[pathFor('qaTone')];
    assert.deepEqual(palette.enum, ['auto', 'navigator-dark', 'mint-dark', 'mint-light', 'crab-daisy-light']);
    assert.deepEqual(qaTone.enum, ['balanced', 'gentle', 'strict']);
    assert.deepEqual([sampleDays.type, sampleDays.minimum, sampleDays.maximum], ['integer', 1, 90]);
    assert.ok(sampleDays['x-suffix']);
    assert.equal(reminder.type, 'boolean');
    assert.deepEqual([heavyPromptPct.type, heavyPromptPct.minimum, heavyPromptPct.maximum, heavyPromptPct['x-suffix']], ['integer', 8, 60, '%']);
  }
});

test('report and mental overview expose defaults and pick up saved preferences without a restart', async (t) => {
  const { world, configFile } = fixture(t);
  const assertPrefs = async (expected) => {
    const { report } = await world.invoke('hardware', 'report', ['zh']);
    const overview = await world.invoke('persona', 'mentalOverview', ['en']);
    assert.deepEqual(report.uiPrefs, expected);
    assert.deepEqual(overview.uiPrefs, expected);
  };
  await assertPrefs(defaultPrefs);

  const changed = {
    panelPalette: 'mint-light',
    critGridDefaultOpen: false,
    showFishBagu: false,
    scheduledReminder: true,
    heavyPromptPct: 30,
    qaTone: 'gentle',
  };
  writeFileSync(configFile, JSON.stringify({ worlds: { [CHECKUP_ID]: changed } }));
  await assertPrefs(changed);

  writeFileSync(configFile, JSON.stringify({ worlds: { [CHECKUP_ID]: { qaTone: 'strict' } } }));
  await assertPrefs({ ...defaultPrefs, qaTone: 'strict' });
});
