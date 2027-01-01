'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { createTask, checkpointTask, runtimeContext } = require('../agent-task');
const { lookup } = require('../command-contracts');
const { loadConfig } = require('../../shared/config');
const { replay, captureFiles } = require('./autonomy-replay.helpers');
const { startInput } = require('./agent-task.helpers');

const write = (dir, data) => fs.writeFileSync(path.join(dir, 'agent.config.json'), JSON.stringify(data));
function inspect(s, args = [], cwd = s.projectRoot, expected = 0, script = require.resolve('../agent-task')) {
  const before = captureFiles(s.root);
  const cli = script.endsWith('agent-cli.js') ? ['task'] : [];
  const result = spawnSync(process.execPath, [script, ...cli, 'inspect', '--json', ...args], {
    cwd, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  assert.equal(result.status, expected, result.stdout + result.stderr);
  assert.deepEqual(captureFiles(s.root), before);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE-FIXTURE/);
  const report = JSON.parse(result.stdout);
  assert.equal(report.version, 1);
  assert.equal(report.sideEffects, 'NONE');
  assert.equal(report.authorized, false);
  assert.equal(report.status, expected ? 'BLOCKED' : 'OK');
  assert.ok(report.summary && report.nextAction);
  return report;
}

function installRuntime(project) {
  const root = path.resolve(__dirname, '../../../..');
  for (const relative of ['infra/scripts', 'infra/templates/agent/config.example.json', 'tooling/xirang']) {
    fs.cpSync(path.join(root, relative), path.join(project, relative), {
      recursive: true, filter: file => path.basename(file) !== '__tests__',
    });
  }
}

test('X03 AC1.1: installed CLI reports an empty legacy project without initializing any runtime paths', t => {
  const s = replay(t, 'legacy');
  installRuntime(s.projectRoot);
  const cli = path.join(s.projectRoot, 'infra/scripts/agent-runner/agent-cli.js');
  const result = inspect(s, [], s.projectRoot, 0, cli);
  assert.deepEqual(inspect(s, [], s.projectRoot, 0, cli), result);
  assert.equal(result.autonomy.enabled, false);
  assert.equal(result.autonomy.mode, 'observe');
  assert.equal(result.acceptance, 'UNVERIFIED');
  assert.deepEqual(result.tasks, []);
  assert.equal(result.capabilities.inspect, true);
  assert.equal(result.capabilities.continuous, false);
  assert.equal(result.capabilities.qaDriver, false);
  assert.deepEqual(lookup('task inspect').effects, ['read']);
  assert.ok(!fs.existsSync(path.join(s.root, 'tmp')));
});

test('X03 AC1.2: inspect only requested task, report pending acceptance, preserve locks and legacy v1 bytes', t => {
  const s = replay(t, 'local');
  const ctx = runtimeContext(s.projectRoot);
  const taskId = 'sample';
  createTask(startInput(ctx, { taskId, goal: 'PRIVATE-FIXTURE', phase: 'tdd' }));
  createTask(startInput(ctx, { taskId: 'other' }));
  checkpointTask({ ...ctx, taskId, stepId: 'S1', status: 'blocked', nextAction: 'PRIVATE-FIXTURE',
    failureKind: 'policy_denied', executionState: 'not_started', evidence: ['PRIVATE-FIXTURE'] });
  const statePath = path.join(ctx.runsRoot, taskId, 'state.json');
  const legacy = JSON.parse(fs.readFileSync(statePath));
  legacy.schema_version = 1;
  for (const key of ['current_phase','phase_history','plan_revision','plan_history']) delete legacy[key];
  fs.writeFileSync(statePath, JSON.stringify(legacy));
  const receipts = path.join(path.dirname(ctx.runsRoot), 'qa-verification-receipts');
  fs.mkdirSync(receipts);
  fs.writeFileSync(path.join(receipts, 'example.json'), 'PRIVATE-FIXTURE');
  fs.writeFileSync(path.join(ctx.lockDir, 'unrelated.lock'), 'PRIVATE-FIXTURE');
  const r = inspect(s, ['--task', taskId]);
  assert.equal(r.tasks.length, 1);
  assert.equal(r.tasks[0].id, taskId);
  assert.equal(r.tasks[0].phase, 'unspecified');
  assert.equal(r.tasks[0].pendingAcceptance, 1);
  assert.ok(r.tasks[0].blockers.includes('policy_denied'));
  assert.equal(inspect(s).tasks.length, 2);
  assert.equal(inspect(s, ['--task', 'missing'], s.projectRoot, 1).reason, 'TASK_NOT_FOUND');
  fs.writeFileSync(statePath, '{PRIVATE-FIXTURE');
  assert.equal(inspect(s, [], s.projectRoot, 1).reason, 'INVALID_TASK_STATE');
});

test('X03 AC1.3: unknown actions, unchecked budgets, malformed values and extra flags fail closed', t => {
  const s = replay(t, 'local');
  for (const autonomy of [null, [], { enabled: 'yes' }, { enabled: true, extra: true }, { mode: 'unrestricted' },
    { actions: ['execute shell'] }, { targets: ['unknown'] }, { actions: ['repair','repair'] },
    { signals: { intervalMinutes: 0 } }, { budget: { maxConcurrent: -1 } },
    { budget: { maxMinutes: 1.5 } }, { budget: { maxCalls: Number.MAX_VALUE } },
    { evidence: { retainDays: -1 } }, { evidence: { rawLogs: true } }]) {
    write(s.projectRoot, { autonomy });
    assert.throws(() => loadConfig({ repoRoot: s.projectRoot, env: {}, cli: {} }), /autonomy/);
  }
  write(s.projectRoot, { autonomy: { budget: { maxCalls: -1 } } });
  const bad = inspect(s, [], s.projectRoot, 1);
  assert.equal(bad.reason, 'INVALID_CONFIG');
  assert.match(bad.summary, /budget.maxCalls/);
  write(s.projectRoot, {});
  for (const args of [['--apply'], ['--task', '../outside'], ['--task', 'x', '--task', 'y']]) {
    assert.equal(inspect(s, args, s.projectRoot, 1).reason, 'INVALID_ARGUMENT');
  }
});

test('X03 AC1.4: a linked checkout cannot replace primary policy or redirect task discovery', t => {
  const s = replay(t, 'local');
  const linked = path.join(s.root, 'worktrees', 'branch');
  execFileSync('git', ['worktree', 'add', '-q', linked, 'candidate'], { cwd: s.projectRoot, env: s.env });
  const ctx = runtimeContext(s.projectRoot);
  createTask(startInput(ctx, { taskId: 'primary' }));
  write(linked, { autonomy: { enabled: true, mode: 'execute', actions: ['merge'] },
    containerDirs: { tmp: '../foreign' } });
  assert.equal(loadConfig({ repoRoot: linked, env: {}, cli: {} }).autonomy.enabled, false);
  const report = inspect(s, [], linked);
  assert.equal(report.autonomy.enabled, false);
  assert.deepEqual(report.autonomy.actions, []);
  assert.deepEqual(report.tasks.map(x => x.id), ['primary']);
});

test('X03 AC1.4: a branch cannot enable execution by replacing its distributed defaults', t => {
  const s = replay(t, 'local');
  const linked = path.join(s.root, 'worktrees', 'other');
  execFileSync('git', ['worktree', 'add', '-q', linked, 'candidate'], { cwd: s.projectRoot, env: s.env });
  const primary = path.join(s.projectRoot, 'infra/templates/agent/config.example.json');
  fs.mkdirSync(path.dirname(primary), { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '../../../templates/agent/config.example.json'), primary);
  createTask(startInput(runtimeContext(s.projectRoot), { taskId: 'original' }));
  installRuntime(linked);
  const localDefaults = path.join(linked, 'infra/templates/agent/config.example.json');
  const data = JSON.parse(fs.readFileSync(localDefaults));
  Object.assign(data.autonomy, { enabled: true, mode: 'execute', actions: ['merge'] });
  data.containerDirs.tmp = '../redirected';
  fs.writeFileSync(localDefaults, JSON.stringify(data));
  const report = inspect(s, [], linked, 0, path.join(linked, 'infra/scripts/agent-runner/agent-cli.js'));
  assert.deepEqual(report.tasks.map(x => x.id), ['original']);
  assert.ok(!fs.existsSync(path.join(s.root, 'redirected')));
  assert.equal(report.autonomy.enabled, false);
  assert.deepEqual(report.autonomy.actions, []);
});

test('X03 AC1.5: explicit observe and execute remain declarations and preserve ordinary task paths', t => {
  const s = replay(t, 'local');
  for (const mode of ['observe','execute']) {
    write(s.projectRoot, { autonomy: { enabled: true, mode, actions: ['repair'], budget: { maxCalls: 2 } } });
    const report = inspect(s);
    assert.equal(report.autonomy.mode, mode);
    assert.equal(report.autonomy.enabled, true);
    assert.deepEqual(report.autonomy.actions, ['repair']);
    assert.equal(report.authorized, false);
    assert.equal(report.capabilities.continuous, false);
  }
  const output = execFileSync(process.execPath, [require.resolve('../agent-task'), 'paths'], {
    env: s.env, cwd: s.projectRoot, encoding: 'utf8',
  });
  assert.match(output, /SIDE_EFFECTS=NONE/);
  assert.ok(!fs.existsSync(path.join(s.root, 'tmp')));
});
