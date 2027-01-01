'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { localHost } = require('./autonomy-host.helpers');
const { captureFiles } = require('./autonomy-replay.helpers');
const { projectKey } = require('../autonomy-store');
const { createBudget } = require('../autonomy-budget');
const { createLocalRunner } = require('../autonomy-host');
const { scan } = require('../autonomy-scan');
const { pollSignals } = require('../autonomy-signals');
const task = require('../agent-task');

function setup(t, overrides = {}) {
  const s = localHost(t, { actions: ['scan', 'claim', 'resume', 'diagnose'],
    signals: { changes: true, intervalMinutes: 1 }, ...overrides });
  const emitter = new EventEmitter();
  const projectId = projectKey(s.ctx);
  const cap = s.autonomy.budget;
  const budget = createBudget({ anchor: s.cwd, allowControl: () => true,
    readLimits: () => ({ foreground: cap, background: cap, total: cap }) });
  if (s.autonomy.mode === 'execute') assert.equal(budget.control('initialize').status, 'READY');
  const visits = [];
  const authority = { ...s.authority, confirmIdle: () => true, allowWake: id => id === projectId };
  const host = { cwd: s.cwd, projectId, authority, budget,
    onResult: result => emitter.emit('outcome', result),
    diagnose({ taskId, generation }) {
      const current = s.tasks().find(x => x.task_id === taskId);
      assert.equal(current.autonomy_claim.generation, generation);
      const proof = scan([], task, s.cwd);
      assert.equal(proof.status, 'OK');
      visits.push({ taskId, generation, revision: proof.observedRevision });
      return { taskId, generation, status: 'RECORDED', revision: proof.observedRevision };
    } };
  const open = patch => {
    const runner = createLocalRunner({ ...host, ...patch });
    t.after(() => runner.stop());
    return runner;
  };
  return { ...s, host, authority, open, visits, emitter };
}

test('X14 AC1.1: actual filesystem change, timer catch-up, no duplicate execution and active pause', async t => {
  const s = setup(t);
  fs.appendFileSync(path.join(s.cwd, '.git/info/exclude'), '\ninput.txt\n');
  const runner = s.open();
  const initial = await runner.once();
  assert.equal(initial.status, 'CLAIMED');
  assert.equal(initial.generation, 1);
  assert.equal(initial.diagnosis, 'RECORDED');
  assert.equal(s.visits.length, 1);
  assert.equal(runner.start().status, 'LISTENING');
  const next = () => once(s.emitter, 'outcome', { signal: AbortSignal.timeout(30000) });
  const change = next();
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(s.cwd, 'input.txt'), String(i));
  const [event] = await change;
  assert.equal(event.trigger, 'change');
  assert.equal(event.status, 'OBSERVED');
  assert.equal(s.visits.length, 1);
  assert.equal(runner.pause().status, 'PAUSED');
  fs.writeFileSync(path.join(s.cwd, 'input.txt'), 'pause');
  await sleep(350);
  assert.equal((await runner.once()).reason, 'PAUSED');
  assert.equal(s.open().releasePause().status, 'READY');
  assert.equal(runner.stop().status, 'STOPPED');
  assert.equal((await runner.once()).status, 'STOPPED');
  // Resume near the end of one missed minute. Use the real Node timer for
  // the remaining interval, not a call to the callback under test.
  const cursor = JSON.parse(fs.readFileSync(path.join(s.ctx.tmp, 'autonomy', s.host.projectId, 'signals.json'), 'utf8'));
  const offset = cursor.lastSuccess + 59600 - Date.now();
  const resumed = s.open({ clock: () => Date.now() + offset });
  const periodic = next();
  assert.equal(resumed.start().status, 'LISTENING');
  const [out] = await periodic;
  assert.equal(out.trigger, 'periodic');
  assert.equal(out.status, 'OBSERVED');
  assert.equal(resumed.stop().status, 'STOPPED');
  assert.equal(s.tasks().length, 1);
  assert.equal(s.visits.length, 1);
  t.diagnostic('file=1 timer=1 new-claims=1 diagnoses=1 extra-diagnoses=0 paid-calls=0');
});

test('X14 AC1.2: observation is read-only and missing or revoked host scopes cannot run', async t => {
  const o = setup(t, { mode: 'observe' });
  assert.equal(fs.existsSync(o.ctx.tmp), false);
  assert.equal((await o.open({ budget: undefined }).once()).status, 'OBSERVED');
  assert.equal(fs.existsSync(o.ctx.tmp), false);
  fs.mkdirSync(o.ctx.tmp);
  const before = captureFiles(o.ctx.tmp);
  const report = await o.open({ budget: undefined }).once();
  assert.equal(report.status, 'OBSERVED');
  assert.equal(o.visits.length, 0);
  assert.deepEqual(captureFiles(o.ctx.tmp), before);
  const s = setup(t);
  for (const patch of [{ projectId: 'other' }, { authority: null }, { budget: undefined },
    { authority: { ...s.authority, allowWake: () => false } }]) {
    const runner = s.open(patch);
    assert.equal(runner.start().status, 'UNAVAILABLE');
    assert.equal((await runner.once()).status, 'UNAVAILABLE');
  }
  const runner = s.open();
  assert.equal(runner.start().status, 'LISTENING');
  s.authority.readScopes = () => ({});
  assert.equal((await runner.once()).status, 'BLOCKED');
  assert.equal(runner.online(), false);
  assert.equal(s.tasks().length, 0);
  assert.equal(s.visits.length, 0);
});

test('X14 AC1.3: isolated restart after an actual exited owner, no repeated takeover', async t => {
  const s = setup(t);
  const key = scan([], task, s.cwd).candidates.find(x => x.failureKind === 'NO_ATOMIC_AC').key;
  const cli = (...args) => execFileSync(process.execPath, [require.resolve('../agent-task'), ...args],
    { cwd: s.cwd, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const claim = JSON.parse(cli('claim', '--candidate', key, '--json'));
  assert.equal(claim.status, 'CLAIMED');
  cli('checkpoint', '--task', claim.taskId, '--step', 'S1', '--status', 'running', '--next', 'verify');
  assert.equal(s.tasks()[0].steps[0].status, 'running');
  const runner = s.open();
  const result = await runner.recover(claim.taskId);
  assert.equal(result.status, 'RESUMED');
  assert.equal(result.diagnosis, 'RECORDED');
  assert.equal(s.visits[0].generation, 2);
  assert.equal(s.tasks()[0].steps[0].status, 'pending');
  assert.equal((await runner.recover(claim.taskId)).status, 'BLOCKED');
  assert.equal(s.visits.length, 1);
});

test('X14 AC1.4: discovery preview is side-effect free, stale expected key never substitutes another task', async t => {
  const s = setup(t);
  const before = captureFiles(s.ctx.tmp);
  const args = { cwd: s.cwd, authority: s.authority, manual: true };
  const plan = pollSignals({ ...args, preview: true });
  assert.equal(plan.status, 'READY');
  assert.match(plan.key, /^[a-f0-9]{64}$/u);
  assert.deepEqual(captureFiles(s.ctx.tmp), before);
  assert.equal(pollSignals({ ...args, expectedKey: '0'.repeat(64) }).status, 'BLOCKED');
  assert.equal(s.tasks().length, 0);
  const inFlight = s.open({ diagnose() { throw Error('private response'); } });
  const result = await inFlight.once();
  assert.equal(result.diagnosis, 'VERIFY_REQUIRED');
  assert.equal(inFlight.online(), false);
  assert.doesNotMatch(JSON.stringify(result), /private response/);
  assert.equal(s.tasks().length, 1);
});
