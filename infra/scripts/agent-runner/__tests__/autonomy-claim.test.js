'use strict';

// X10. Each CLI runs in a real, independent Git container with no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const task = require('../agent-task');
const { replay, captureFiles } = require('./autonomy-replay.helpers');
const { scan } = require('../autonomy-scan');
const { lookup } = require('../command-contracts');
const entry = require.resolve('../agent-task');
const budget = { maxConcurrent: 1, maxTasks: 2, maxMinutes: 5, maxCalls: 0, maxCostMicros: 0 };
const local = { enabled: true, mode: 'execute', actions: ['claim', 'resume'], targets: ['local'], budget };

function project(t, autonomy = local) {
  const s = replay(t, 'local');
  const cwd = s.projectRoot;
  const opts = { cwd, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 35000 };
  fs.writeFileSync(path.join(cwd, 'agent.config.json'), JSON.stringify({ git: { mode: 'local' }, autonomy }));
  execFileSync('git', ['commit', '-qam', 'eligibility'], opts);
  const ctx = task.runtimeContext(cwd);
  const cli = (...args) => spawnSync(process.execPath, [entry, ...args], opts);
  const key = () => scan([], task, cwd).candidates.find(x => x.failureKind === 'NO_ATOMIC_AC').key;
  const state = taskId => task.readTaskState({ ...ctx, taskId });
  const start = (taskId, replay = 'safe') => task.createTask({ ...ctx, taskId, taskType: 'diagnose',
    goal: 'private-fixture', phase: 'qa', steps: [{ title: 'step', replay }] });
  const mark = id => {
    const run = cli('checkpoint', '--task', id, '--step', 'S1', '--status', 'running', '--next', 'verify');
    assert.equal(run.status, 0, run.stderr);
  };
  return { ...s, cwd, opts, ctx, cli, key, state, start, mark };
}

function output(run, expected = 0) {
  assert.equal(run.status, expected, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout + run.stderr, /private-fixture/);
  const result = JSON.parse(run.stdout);
  assert.equal(result.authorized, false);
  assert.equal(result.acceptance, 'UNVERIFIED');
  return result;
}
const resume = id => ['resume', '--task', id, '--isolated', '--json'];

test('X10 AC1.1: two real processes claim one freshly observed local issue only once', async t => {
  const s = project(t);
  const key = s.key();
  const id = 'claim-' + key;
  const args = ['claim', '--candidate', key, '--json'];
  const invoke = async () => {
    const result = await promisify(execFile)(process.execPath, [entry, ...args], s.opts);
    return output({ ...result, status: 0 });
  };
  const rows = await Promise.all([invoke(), invoke()]);
  assert.deepEqual(rows.map(x => x.status).sort(), ['CLAIMED', 'OBSERVED']);
  assert.ok(rows.every(x => x.taskId === id));
  const created = s.state(id);
  assert.equal(created.task_type, 'diagnose');
  assert.equal(created.autonomy_claim.key, key);
  assert.notEqual(created.autonomy_claim.revision, s.initial.head);
  assert.equal(created.autonomy_claim.revision, execFileSync('git', ['rev-parse', 'HEAD'], s.opts).trim());
  assert.equal(created.autonomy_claim.generation, 1);
  assert.equal(created.worktree, s.cwd);
  assert.deepEqual(fs.readdirSync(s.ctx.runsRoot), [id]);
  const before = captureFiles(s.ctx.runsRoot);
  assert.equal(output(s.cli(...args)).status, 'OBSERVED');
  const taskKey = scan([], task, s.cwd).candidates.find(x => x.subject === id).key;
  assert.equal(output(s.cli('claim', '--candidate', taskKey, '--json')).taskId, id);
  assert.deepEqual(captureFiles(s.ctx.runsRoot), before);
  assert.deepEqual(s.capture().sibling, s.initial.sibling);
  assert.deepEqual(lookup('task claim').effects, ['local']);
  t.diagnostic('concurrent claim writes=1 observers=1; duplicate and self-observation writes=0');
});

test('X10 AC1.1: untrusted, revoked, stale, malformed or disabled claims cannot create a task', t => {
  const s = project(t);
  const { claimCandidate } = require('../autonomy-claim');
  const key = s.key();
  const grants = intent => {
    const scope = { ...local, ...intent, expiresAt: Date.now() + 60000 };
    return { user: scope, task: scope, host: { ...scope, isolated: true } };
  };
  let reads = 0;
  const revoked = claimCandidate(s.cwd, key, { readScopes(intent) {
    return ++reads === 1 ? grants(intent) : {};
  } });
  assert.equal(revoked.status, 'BLOCKED');
  assert.equal(reads, 2);
  assert.equal(claimCandidate(s.cwd, key, {}).status, 'BLOCKED');
  const marked = spawnSync(process.execPath, [entry, 'claim', '--candidate', key], {
    ...s.opts, env: { ...s.env, XIRANG_AUTONOMOUS: '1' },
  });
  assert.equal(marked.status, 1);
  assert.match(marked.stderr, /HOST_REQUIRED/);
  for (const bad of ['f'.repeat(64), '../../tmp', key + '|echo']) {
    assert.equal(output(s.cli('claim', '--candidate', bad, '--json'), 1).status, 'BLOCKED');
  }
  fs.writeFileSync(path.join(s.cwd, 'dirty'), 'unverified');
  assert.equal(output(s.cli('claim', '--candidate', key, '--json'), 1).status, 'BLOCKED');
  const disabled = project(t, { enabled: false });
  assert.equal(output(disabled.cli('claim', '--candidate', disabled.key(), '--json'), 1).status, 'BLOCKED');
  for (const p of [s, disabled]) assert.deepEqual(task.listTaskStates(p.ctx), []);
});

test('X10 AC1.2: no takeover of live owners, waiting steps, denied actions or uncertain locks', t => {
  const s = project(t);
  for (const id of ['active', 'waiting', 'denied', 'unknown']) s.start(id);
  const checkpoint = (taskId, fields) => task.checkpointTask({ ...s.ctx, taskId, stepId: 'S1', nextAction: 'hold', ...fields });
  checkpoint('active', { status: 'running' });
  checkpoint('waiting', { status: 'pending' });
  checkpoint('denied', { status: 'blocked', failureKind: 'policy_denied', executionState: 'not_started',
    callId: 'call-1', evidence: ['private-fixture'] });
  const lock = path.join(s.ctx.lockDir, 'agent-task-unknown.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner'), 'bad\n');
  fs.utimesSync(lock, new Date(0), new Date(0));
  const before = captureFiles(s.ctx.runsRoot);
  for (const [id, reason] of [['active','ACTIVE_OWNER'], ['waiting','WAIT_FOR_USER'], ['denied','POLICY_DENIED'], ['unknown','LOCK_UNCERTAIN']]) {
    const result = output(s.cli(...resume(id)), 1);
    assert.equal(result.reason, reason);
    assert.equal(result.autoContinue, false);
  }
  assert.equal(output(s.cli('resume', '--isolated', '--auto', '--json'), 1).reason, 'INVALID_ARGUMENT');
  assert.equal(fs.readFileSync(path.join(lock, 'owner'), 'utf8'), 'bad\n');
  assert.deepEqual(captureFiles(s.ctx.runsRoot), before);
});

test('X10 AC1.3: isolated recovery preserves siblings, distinguishes safe and uncertain work, never invokes audit', t => {
  const s = project(t);
  for (const [id, kind] of [['safe','safe'], ['write','verify_first']]) {
    s.start(id, kind);
    s.mark(id);
  }
  const audit = require('../../worktree-tools/worktree-audit');
  t.mock.method(audit, 'auditManagedWorktrees', () => assert.fail('global cleanup invoked'));
  const { resumeIsolated } = require('../autonomy-claim');
  const sibling = captureFiles(path.join(s.ctx.runsRoot, 'write'));
  assert.equal(resumeIsolated(s.cwd, 'safe').status, 'RESUMED');
  assert.equal(s.state('safe').steps[0].status, 'pending');
  assert.deepEqual(captureFiles(path.join(s.ctx.runsRoot, 'write')), sibling);
  const result = output(s.cli(...resume('write')));
  assert.equal(result.continuationAction, 'RESOLVE_BLOCKER');
  assert.equal(result.autoContinue, false);
  assert.equal(s.state('write').steps[0].status, 'verify_required');
  assert.deepEqual(s.capture().sibling, s.initial.sibling);
  assert.equal(audit.auditManagedWorktrees.mock.callCount(), 0);
});

test('X10 AC1.3: a live task exec child attempting isolated resume cannot interrupt its own parent', t => {
  const s = project(t);
  s.start('busy');
  s.mark('busy');
  const result = s.cli('exec', '--task', 'busy', '--name', 'child', '--', process.execPath, entry, ...resume('busy'));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /EXEC_IN_FLIGHT/);
  assert.equal(s.state('busy').steps[0].status, 'running');
  assert.equal(output(s.cli(...resume('busy'))).status, 'RESUMED');
  assert.equal(s.state('busy').steps[0].status, 'pending');
});

test('X10 AC1.2: an unverified external supervisor, abandoned child marker or missing owner cannot be resumed', t => {
  const s = project(t);
  const { resumeIsolated } = require('../autonomy-claim');
  s.start('external');
  s.mark('external');
  const grants = intent => {
    const scope = { ...local, ...intent, expiresAt: Date.now() + 60000 };
    return { user: scope, task: scope, host: { ...scope, isolated: true } };
  };
  const host = { readScopes: grants };
  const before = captureFiles(s.ctx.runsRoot);
  assert.equal(resumeIsolated(s.cwd, 'external', host).reason, 'OWNER_UNKNOWN');
  assert.deepEqual(captureFiles(s.ctx.runsRoot), before);
  const abandoned = path.join(s.ctx.runsRoot, 'external');
  execFileSync(process.execPath, ['-e',
    "require(process.argv[1]).beginExecution(process.argv[2]);process.exit(0)",
    require.resolve('../task-activity'), abandoned], s.opts);
  assert.equal(output(s.cli(...resume('external')), 1).reason, 'EXEC_IN_FLIGHT');
  assert.equal(s.state('external').steps[0].status, 'running');
  s.start('legacy');
  const state = s.state('legacy');
  state.steps[0].status = 'running';
  task.writeAtomicState({ ...s.ctx, taskId: 'legacy', state });
  assert.equal(output(s.cli(...resume('legacy')), 1).reason, 'OWNER_UNKNOWN');
});

test('X10 AC1.1: claimed revision is checked again after the first permission read', t => {
  const s = project(t);
  const { claimCandidate } = require('../autonomy-claim');
  let reads = 0;
  const host = { readScopes(intent) {
    if (++reads === 1) execFileSync('git', ['commit', '--allow-empty', '-qm', 'interleaved update'], s.opts);
    const scope = { ...local, ...intent, expiresAt: Date.now() + 60000 };
    return { user: scope, task: scope, host: { ...scope, isolated: true } };
  } };
  const result = claimCandidate(s.cwd, s.key(), host);
  assert.equal(result.reason, 'CANDIDATE_STALE');
  assert.deepEqual(task.listTaskStates(s.ctx), []);
});
