'use strict';

// Independent expectations from ADR-043. No real GitHub or environment calls.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const task = require('../agent-task');
const { startInput } = require('./agent-task.helpers');
const { replay, captureFiles } = require('./autonomy-replay.helpers');
const { lookup } = require('../command-contracts');

const taskId = 'approved';
const budget = { maxConcurrent: 2, maxTasks: 5, maxMinutes: 10, maxCalls: 0, maxCostMicros: 0 };
const actions = ['inspect', 'scan', 'commit', 'push', 'pr', 'merge', 'cleanup', 'deploy', 'verify-environment'];
const targets = ['local', 'staging'];

function scenario(t, phase, settings = {}) {
  const s = replay(t, 'remote');
  const cwd = path.join(s.root, 'branch');
  const config = {
    autonomy: { enabled: true, mode: 'execute', actions, targets: [...targets], budget },
    release: { bumpVersion: true, createTag: true },
    ops: { deployEnabled: true, commands: { envCheck: { staging: 'node probe.js', production: 'node probe.js' },
      ship: { staging: 'node deploy.js', production: 'node deploy.js' } } },
    ...settings,
  };
  fs.writeFileSync(path.join(s.projectRoot, 'agent.config.json'), JSON.stringify(config));
  for (const name of ['probe', 'deploy']) fs.writeFileSync(path.join(s.projectRoot, name + '.js'), 'console.log("fixture");\n');
  const git = (...args) => execFileSync('git', args, { cwd: s.projectRoot, env: s.env, stdio: 'pipe', timeout: 15000 });
  git('add', '.');
  git('commit', '-qm', 'declaration');
  const branch = 'feature/approved';
  git('worktree', 'add', '-qb', branch, cwd);
  const ctx = task.runtimeContext(cwd);
  task.createTask(startInput(ctx, { taskId, taskType: 'mutation', branch, worktree: cwd, phase,
    goal: 'PRIVATE-FIXTURE', steps: [{ title: 'restricted step', replay: 'verify_first' }] }));
  task.checkpointTask({ ...ctx, taskId, stepId: 'S1', status: 'running', nextAction: 'PRIVATE-FIXTURE' });
  return { ...s, cwd, config, ctx };
}

function invoke(s, mod, args, extra = {}) {
  return spawnSync(process.execPath, [require.resolve(mod), ...args], { cwd: s.cwd,
    env: { ...s.env, ...extra }, encoding: 'utf8', windowsHide: true, timeout: 30000 });
}

function grants(plan) {
  const scope = { projectId: plan.projectId, taskId, stepId: 'S1', intentId: plan.intentId,
    expiresAt: Date.now() + 120000, actions, targets, budget };
  return { user: { ...scope }, host: { ...scope, isolated: true }, task: { ...scope } };
}

test('X05 AC1.1: read-only CLI exposes associated effects, never issues approval from a local declaration', t => {
  const s = scenario(t, 'qa');
  const before = captureFiles(s.root);
  const r = invoke(s, '../agent-task', ['plan-action', '--task', taskId, '--json', '--action', 'merge']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /PRIVATE-FIXTURE/);
  const result = JSON.parse(r.stdout);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.authorized, false);
  assert.ok(result.effects.includes('tag') && result.effects.includes('cleanup') && result.effects.includes('commit'));
  assert.ok(result.reasons.includes('PROJECT_SCOPE') && result.reasons.includes('HOST_REQUIRED'));
  assert.deepEqual(lookup('task plan-action').effects, ['read']);
  assert.deepEqual(captureFiles(s.root), before);
});

test('X05 AC1.2: all four scopes must match identity, action, step, intent, target, time and finite limits', () => {
  const { decide } = require('../../shared/autonomy-policy');
  const intent = { projectId: 'a'.repeat(64), taskId, stepId: 'S1', intentId: 'b'.repeat(64),
    effects: ['push', 'pr'], target: 'local' };
  const declared = { enabled: true, mode: 'execute', actions, targets, budget };
  const grant = grants(intent);
  grant.host.budget = { ...budget, maxTasks: 1 };
  const allowed = decide(intent, declared, grant);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.budget.maxTasks, 1);
  assert.equal(allowed.budget.maxCalls, 0);
  for (const source of ['host', 'user', 'task']) {
    assert.equal(decide(intent, declared, { ...grant, [source]: null }).allowed, false);
    for (const patch of [{ projectId: 'other' }, { taskId: 'other' }, { stepId: 'S2' }, { intentId: 'old' },
      { actions: ['push'] }, { targets: ['production'] }, { expiresAt: Date.now() - 1 },
      { budget: { ...budget, maxMinutes: 0 } }, { budget: { ...budget, maxTasks: Infinity } }]) {
      const bad = { ...grant, [source]: { ...grant[source], ...patch } };
      assert.equal(decide(intent, declared, bad).allowed, false, source + ' ' + JSON.stringify(patch));
    }
  }
  assert.equal(decide(intent, declared, { ...grant, host: { ...grant.host, isolated: false } }).allowed, false);
  for (const patch of [{ enabled: false }, { mode: 'observe' }, { actions: ['push'] }, { targets: [] }]) {
    assert.equal(decide(intent, { ...declared, ...patch }, grant).allowed, false);
  }
});

test('X05 AC1.3: valid push is reusable only while unchanged. Task scope and approval are read again', t => {
  const { planAction } = require('../../shared/autonomy-policy');
  const s = scenario(t, 'tdd');
  const request = { taskId, cwd: s.cwd, kind: 'push', args: ['--base', 'main', '--committed-only'] };
  const preview = planAction(request);
  assert.deepEqual(preview.effects, ['push', 'pr']);
  const approval = grants(preview);
  assert.equal(planAction(request, () => approval).allowed, true);
  assert.equal(planAction(request, () => approval).allowed, true);
  assert.equal(planAction(request, () => null).allowed, false);
  assert.equal(planAction({ ...request, args: ['--base', 'other'] }, () => approval).allowed, false);
  const changed = planAction({ ...request, args: ['--base', 'main'] }, () => approval);
  assert.ok(changed.effects.includes('commit'));
  assert.equal(changed.allowed, false);
  task.checkpointTask({ ...s.ctx, taskId, stepId: 'S1', status: 'verify_required', nextAction: 'Check real effects' });
  assert.equal(planAction(request, () => approval).allowed, false);
});

test('X05 AC1.4: unapproved target, rewritten script and branch policy are rejected', t => {
  const { planAction } = require('../../shared/autonomy-policy');
  const s = scenario(t, 'ops');
  const request = { taskId, cwd: s.cwd, kind: 'ops', args: ['--action=env-check', '--env=staging'] };
  const preview = planAction(request);
  assert.deepEqual(preview.effects, ['verify-environment']);
  const approval = grants(preview);
  assert.equal(planAction(request, () => approval).allowed, true);
  for (const args of [['--action=env-check', '--env=production'], ['--action=env-check', '--env=staging', '--env=production'],
    ['--action=ship', '--env=staging'], ['--action=env-check', '--env=staging', '--command=echo']]) {
    assert.equal(planAction({ ...request, args }, () => approval).allowed, false);
  }
  fs.writeFileSync(path.join(s.cwd, 'probe.js'), 'require("node:fs").writeFileSync("unexpected", "changed");\n');
  assert.equal(planAction(request, () => approval).allowed, false);
  fs.copyFileSync(path.join(s.projectRoot, 'probe.js'), path.join(s.cwd, 'probe.js'));
  s.config.autonomy.targets.push('production');
  fs.writeFileSync(path.join(s.cwd, 'agent.config.json'), JSON.stringify(s.config));
  assert.equal(planAction(request, () => approval).allowed, false);
  assert.equal(fs.existsSync(path.join(s.cwd, 'unexpected')), false);
});

test('X05 AC1.6: real OPS boundary rereads the grant. Only an unchanged, authorized fixture runs', t => {
  const { planAction } = require('../../shared/autonomy-policy');
  const s = scenario(t, 'ops');
  const args = ['--action=env-check', '--env=staging'];
  const plan = planAction({ taskId, cwd: s.cwd, kind: 'ops', args });
  const authority = grants(plan);
  const execute = grant => spawnSync(process.execPath, ['-e',
    'process.argv.splice(1,0,"ops-run.js");require(' + JSON.stringify(require.resolve('../../ops-tools/ops-run')) +
    ').main({taskId:"approved",readScopes:()=>JSON.parse(require("node:fs").readFileSync(0,"utf8"))})', '--', ...args], {
    cwd: s.cwd, env: { ...s.env, XIRANG_AUTONOMOUS: '1' }, input: JSON.stringify(grant),
    windowsHide: true, encoding: 'utf8', timeout: 30000,
  });
  const before = captureFiles(s.root);
  const revoked = execute({ ...authority, user: null });
  assert.equal(revoked.status, 1, revoked.stdout + revoked.stderr);
  assert.match(revoked.stderr, /AUTONOMY_BLOCKED=.*USER_SCOPE/);
  assert.deepEqual(captureFiles(s.root), before);
  const ok = execute(authority);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /^ENV=staging$/m);
  assert.match(ok.stdout, /^fixture$/m);
  assert.match(ok.stdout, /^STATUS=OK$/m);
  const ordinary = invoke(s, '../agent-cli', ['task', 'start', '--task', 'another'], { XIRANG_AUTONOMOUS: '1' });
  assert.equal(ordinary.status, 1);
  assert.match(ordinary.stderr, /AUTONOMY_BLOCKED=HOST_REQUIRED/);
});

test('X05 AC1.5: unbound autonomous entrypoints stop before any run directory, write or remote operation', t => {
  const { guardExecution } = require('../../shared/autonomy-policy');
  assert.equal(guardExecution('push'), true, 'manual paths retain their existing gates');
  const s = scenario(t, 'ops');
  const before = captureFiles(s.root);
  for (const [file, args] of [['../../tdd-tools/tdd-push', ['--base', 'main']],
    ['../../qa-tools/qa-merge', []], ['../../ops-tools/ops-run', ['--action=env-check', '--env=staging']]]) {
    const result = invoke(s, file, args, { XIRANG_AUTONOMOUS: '1', XIRANG_APPROVED: 'true' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /AUTONOMY_BLOCKED=HOST_REQUIRED/);
    assert.deepEqual(captureFiles(s.root), before);
    assert.equal(s.remoteHead(), s.base);
  }
});
