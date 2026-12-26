import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DeepCheckup } from '../src/deep-checkup.mjs';

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'coo-deep-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const journal = dir => readFileSync(join(dir, 'deep-checkup.json'), 'utf8');
const capabilities = Object.fromEntries(
  ['isolated', 'noTools', 'noMemoryWrites', 'singleAttempt', 'hardLimits', 'usage', 'abort'].map(k => [k, true]));

function fixture(stateDir, firstRequest) {
  let calls = 0;
  const executor = {
    inspect: () => ({ model: 'local-fake', contextWindow: 128000, fingerprint: 'fixture', dataScope: 'synthetic', capabilities }),
    reserve: item => ({ inputTokens: 500, outputTokens: item.maxOutputTokens, maxCostCny: 0 }),
    async execute({ runId, testCase }) {
      if (++calls === 1) await firstRequest?.(runId);
      return { ok: true, text: JSON.stringify(testCase.expected), inputTokens: 10, outputTokens: 2, costCny: 0 };
    },
  };
  return { engine: new DeepCheckup({ stateDir, executor }), calls: () => calls };
}

function quote(engine) {
  const { ready, plan } = engine.preflight({ groups: ['working-memory'] });
  assert.equal(ready, true);
  return { accepted: true, planId: plan.id, disclosureHash: plan.disclosureHash };
}

// The child waits for an explicit message after its reservation has reached disk.
// An abandoned promise alone does not keep Node alive after IPC disconnects.
async function whileRunning(dir, command, inspect) {
  const child = fork(fileURLToPath(import.meta.url), ['--deep-owner-fixture', dir], { execArgv: [] });
  const exited = once(child, 'close');
  const [runId] = await Promise.race([
    once(child, 'message'),
    exited.then(([code]) => { throw Error('Owner exited before first request: ' + code); }),
  ]);
  try {
    return inspect(runId);
  } finally {
    child.send(command);
    assert.deepEqual(await exited, [0, null]);
  }
}

if (process.argv[2] === '--deep-owner-fixture' && process.send) {
  const { engine } = fixture(process.argv[3], runId => new Promise(resolve => {
    process.once('message', command => {
      if (command === 'finish') resolve();
      process.disconnect();
    });
    process.send(runId);
  }));
  assert.equal(engine.start(quote(engine)).ok, true);
} else {
  test('a live owner in another process cannot be interrupted, reviewed or replaced', async t => {
    const dir = directory(t);
    const observer = await whileRunning(dir, 'finish', runId => {
      const before = journal(dir);
      const { engine, calls } = fixture(dir);
      assert.equal(engine.status().run.state, 'running');
      assert.equal(engine.reviewUsage({ runId, acknowledged: true }).ok, false);
      assert.notEqual(engine.preflight().ready, true);
      assert.notEqual(engine.stop().stopped, true);
      assert.equal(journal(dir), before);
      assert.equal(calls(), 0);
      return engine;
    });
    const { run } = observer.status();
    assert.equal(run.state, 'completed');
    assert.equal(run.requests, run.totals.requests);
    assert.equal(observer.preflight().ready, true);
  });

  for (const mode of ['existing', 'new']) test(mode + ' observer can recover after the owner exits', async t => {
    const dir = directory(t);
    const prior = await whileRunning(dir, 'abandon', () => {
      if (mode === 'new') return null;
      const observer = fixture(dir);
      assert.equal(observer.engine.status().run.state, 'running');
      return observer;
    });
    const { engine, calls } = prior ?? fixture(dir);
    const { run } = engine.status();
    assert.equal(run.state, 'interrupted');
    assert.ok(run.unsettled);
    assert.equal(run.usage.complete, false);
    assert.deepEqual(engine.preflight().blockers, ['previous-usage-unsettled']);
    assert.equal(engine.reviewUsage({ runId: run.id, acknowledged: true }).ok, true);
    assert.equal(engine.preflight().ready, true);
    assert.equal(calls(), 0);
  });

  test('a stale launch cannot use an old finished task to stop the current owner', async t => {
    const dir = directory(t);
    const { engine: old } = fixture(dir);
    assert.equal(old.start(quote(old)).ok, true);
    await old.task;
    const stale = quote(old);
    const gate = Promise.withResolvers();
    const { engine: owner, calls } = fixture(dir, () => gate.promise);
    assert.equal(owner.start(quote(owner)).ok, true);
    try {
      assert.equal(calls(), 1);
      const before = journal(dir);
      assert.equal(old.start(stale).ok, false);
      assert.notEqual(old.stop().stopped, true);
      assert.equal(journal(dir), before);
    } finally {
      gate.resolve();
      await owner.task;
    }
    assert.equal(owner.status().run.state, 'completed');
    assert.equal(calls(), owner.run.totals.requests);
    assert.equal(old.status().run.state, 'completed');
  });
}
