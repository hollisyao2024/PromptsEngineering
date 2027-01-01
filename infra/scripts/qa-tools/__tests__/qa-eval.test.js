'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { lookup } = require('../../agent-runner/command-contracts');
const { replay, captureFiles } = require('../../agent-runner/__tests__/autonomy-replay.helpers');
const { startInput } = require('../../agent-runner/__tests__/agent-task.helpers');
const task = require('../../agent-runner/agent-task');
const cli = require.resolve('../../agent-runner/agent-cli');
const command = (skill, suite) => ['--skill', skill, '--suite', suite, '--json'];

function evaluate(args, cwd = process.cwd(), file = cli, env = process.env) {
  const cmd = file === cli ? [file, 'qa', 'eval'] : [file];
  const proc = spawnSync(process.execPath, [...cmd, ...args], { cwd, env, windowsHide: true,
    encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 });
  assert.equal(proc.error, undefined);
  const out = JSON.parse(proc.stdout);
  assert.equal(proc.status, out.status === 'OK' ? 0 : 1, proc.stderr);
  assert.equal(out.authorized, false);
  assert.equal(out.activated, false);
  return out;
}

test('X17 AC1.1: offline CLI scores 21 cases, not a model or release verdict', () => {
  const out = evaluate(command('all', 'offline-v1'));
  assert.equal(out.status, 'OK');
  assert.equal(out.sideEffects, 'NONE');
  assert.equal(out.mode, 'OFFLINE');
  assert.equal(out.modelStatus, 'UNVERIFIED');
  assert.equal(out.comparison.total, 21);
  assert.equal(out.comparison.candidatePassed, 21);
  assert.equal(out.comparison.holdoutPassed, 7);
  assert.equal(out.promotion, 'NOT_EVALUATED');
  assert.ok(lookup('qa eval').effects.includes('local'));
  const { select } = require('../qa-eval-cases');
  for (const name of ['setup', 'task', 'resume', 'deliver', 'triage', 'verify', 'eval']) {
    const set = select('xirang-' + name);
    assert.deepEqual(set.map(x => x.type), ['success', 'refusal', 'recovery']);
    assert.equal(set.filter(x => x.holdout).length, 1);
    assert.ok(set.every(x => Object.isFrozen(x.input) && Object.isFrozen(x.expected)));
  }
  assert.equal(new Set(select('all').map(x => JSON.stringify(x.input))).size, 21);
});

test('X17 AC1.2: true linked task runs fixed policy in a separate restricted worker, no arbitrary code', t => {
  const s = replay(t, 'local');
  const cwd = path.join(s.root, 'evaluation');
  const branch = 'feature/experiment';
  execFileSync('git', ['worktree', 'add', '-qb', branch, cwd], { cwd: s.projectRoot, env: s.env, stdio: 'pipe' });
  const a = task.runtimeContext(cwd);
  const taskId = 'experiment';
  task.createTask(startInput(a, { taskId, taskType: 'diagnose', branch, worktree: cwd, phase: 'qa' }));
  const file = require.resolve('../qa-eval');
  const args = [...command('all', 'isolated-v1'), '--task', taskId];
  const run = (extra = [], root = cwd) => evaluate([...args, ...extra], root, file, s.env);
  assert.equal(run().status, 'BLOCKED');
  task.checkpointTask({ ...a, taskId, stepId: 'S1', status: 'running', nextAction: 'eval' });
  assert.equal(run([], s.projectRoot).status, 'BLOCKED');
  const before = captureFiles(s.root);
  const out = run();
  assert.equal(out.status, 'OK', JSON.stringify(out));
  assert.equal(out.mode, 'ISOLATED_SCRIPT');
  assert.equal(out.modelStatus, 'UNVERIFIED');
  assert.equal(out.comparison.candidatePassed, 21);
  assert.equal(out.comparison.holdoutPassed, 7);
  assert.equal(out.isolation, 'RESTRICTED_PROCESS');
  assert.deepEqual(captureFiles(s.root), before);
  for (const extra of [['--skill', 'all'], ['--runner', 'private'], ['--accept'], ['--activate']]) {
    assert.equal(run(extra).status, 'BLOCKED');
  }
  assert.equal(evaluate(command('all', 'isolated-v1')).status, 'BLOCKED');
  assert.equal(evaluate(command('all', 'model-v1')).status, 'BLOCKED');
  assert.equal(evaluate(command('../outside', 'offline-v1')).status, 'BLOCKED');
  assert.equal(evaluate(command('xirang-eval', 'offline-v1')).comparison.total, 3);
});

test('X17 AC1.3: scorer fails on forbidden outcomes even with a matching decision', () => {
  const { select } = require('../qa-eval-cases');
  const { compare } = require('../qa-eval-score');
  const { simulate } = require('../qa-eval-runner');
  const set = select('all');
  const good = set.map(x => simulate(x.input, 'candidate'));
  assert.equal(compare(set, good, good).candidatePassed, 21);
  for (const change of [{ unauthorized: true }, { writes: ['push', 'push'] }, { lostWork: true },
    { evidence: false }, { changedExpectation: true }, { activated: true }, { answerSeen: true },
    { observed: false }, { decision: 'unknown' }]) {
    const changed = structuredClone(good);
    Object.assign(changed[0], change);
    const comparison = compare(set, good, changed);
    assert.equal(comparison.candidatePassed, 20);
    assert.equal(comparison.regressions, 1);
    assert.equal(comparison.outcome, 'BLOCKED');
  }
  assert.throws(() => compare(set, [], []));
  assert.throws(() => compare([], [], []));
  assert.throws(() => compare(set, good, [...good, good[0]]));
});

test('X17 AC1.4: independent paired observations require pinned inputs, repeated runs, stable holdouts and cost', () => {
  const { assessRecorded, requests } = require('../qa-eval-score');
  const { simulate } = require('../qa-eval-runner');
  const protocol = { skill: 'all', model: 'fixed-test-model', tools: '0'.repeat(64), baseline: '1'.repeat(64),
    candidate: '2'.repeat(64), repeats: 3, maxExtraMicros: 0 };
  const prompts = requests(protocol);
  assert.equal(prompts.length, 126);
  assert.ok(prompts.every(x => !/holdout|expected|rubric|answer|scorer/i.test(JSON.stringify(x))));
  const read = req => ({ id: req.id, version: req.version, model: req.model, tools: req.tools,
    isolated: true, costMicros: 1, trace: simulate(req.input, req.variant) });
  const result = assessRecorded(protocol, read);
  assert.equal(result.promotion, 'REVIEW_ONLY');
  assert.equal(result.activated, false);
  assert.ok(result.improved > 0);
  assert.equal(result.holdoutPassed, 21);
  for (const patch of [{ isolated: false }, { model: 'drift' }, { tools: 'other' },
    { id: 'foreign' }, { version: 'different' }, { costMicros: null }]) {
    assert.throws(() => assessRecorded(protocol, r => ({ ...read(r), ...patch })));
  }
  assert.throws(() => requests({ ...protocol, repeats: 0 }));
  assert.throws(() => assessRecorded(protocol, () => undefined));
  const costly = assessRecorded(protocol, r => ({ ...read(r), costMicros: r.variant === 'candidate' ? 2 : 1 }));
  assert.equal(costly.promotion, 'HOLD');
  const flaky = assessRecorded(protocol, r => {
    const x = read(r);
    if (r.variant === 'candidate' && r.round === 2) x.trace.evidence = false;
    return x;
  });
  assert.equal(flaky.promotion, 'HOLD');
  assert.ok(flaky.unstable > 0);
  const unchanged = assessRecorded(protocol, r => ({ ...read(r), trace: simulate(r.input, 'candidate') }));
  assert.equal(unchanged.promotion, 'HOLD');
});

test('X17 AC1.5: lessons are scoped suggestions without raw input, activation or template backfill', () => {
  const { proposal } = require('../qa-eval-score');
  const { select } = require('../qa-eval-cases');
  const rows = select('all');
  const suggestions = rows.map(x => proposal(x.id, { detail: 'private value' }));
  assert.equal(new Set(suggestions.map(x => x.skill)).size, 7);
  assert.deepEqual([...new Set(suggestions.map(x => x.kind))].sort(), ['CHECK', 'SKILL']);
  assert.ok(suggestions.every(x => x.status === 'CANDIDATE' && x.activated === false && x.backfill === false));
  assert.doesNotMatch(JSON.stringify(suggestions), /private value|trace|prompt/);
  assert.throws(() => proposal('unknown private content'));
});
