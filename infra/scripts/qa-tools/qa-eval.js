'use strict';

const { select } = require('./qa-eval-cases');
const { compare } = require('./qa-eval-score');
const { runExamples } = require('./qa-eval-runner');
const { primaryContext, readLocalTasks, summarizeTask } = require('../agent-runner/autonomy-inspect');
const { isSamePath, getCurrentBranch } = require('../worktree-tools/worktree-core');
const task = require('../agent-runner/agent-task');

function parse(args) {
  const fields = new Map();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (fields.has(key) || !['--skill', '--suite', '--task', '--json'].includes(key)) throw Error('INVALID_ARGUMENT');
    if (key === '--json') fields.set(key, true);
    else {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw Error('INVALID_ARGUMENT');
      fields.set(key, value);
    }
  }
  return { skill: fields.get('--skill'), suite: fields.get('--suite'), taskId: fields.get('--task') };
}

function verifyTask(cwd, id) {
  const ctx = primaryContext(cwd);
  const [state] = readLocalTasks(ctx, task.safeTaskId(id), task);
  if (!state || isSamePath(ctx.root, cwd) || !isSamePath(cwd, state.worktree)
      || state.branch !== getCurrentBranch(cwd) || state.branch === ctx.config.baseBranch
      || state.status !== 'running' || summarizeTask(state).blockers.length
      || !state.steps.some(x => x.id === state.current_step && x.status === 'running')) throw Error('ISOLATED_TASK_REQUIRED');
  return JSON.stringify([state.task_id, state.current_step, state.worktree, state.branch, state.updated_at]);
}

function evaluate(args, cwd = process.cwd()) {
  const base = { version: 1, authorized: false, sideEffects: 'NONE', activated: false, backfill: false,
    promotion: 'NOT_EVALUATED', modelStatus: 'UNVERIFIED', acceptance: 'UNVERIFIED' };
  let reason = 'INVALID_ARGUMENT';
  try {
    if (process.env.XIRANG_AUTONOMOUS !== undefined) throw Error('HOST_REQUIRED');
    const { skill, suite, taskId } = parse(args);
    const rows = select(skill);
    if (suite === 'model-v1') { reason = 'INDEPENDENT_OBSERVER_REQUIRED'; throw Error(reason); }
    const isolated = suite === 'isolated-v1';
    if (!isolated && (suite !== 'offline-v1' || taskId)) throw Error(reason);
    reason = 'ISOLATED_TASK_REQUIRED';
    const binding = isolated ? verifyTask(cwd, taskId) : null;
    const run = name => {
      reason = 'RUNNER_UNAVAILABLE';
      const observations = runExamples(rows, name, isolated);
      reason = 'TASK_CHANGED';
      if (isolated && binding !== verifyTask(cwd, taskId)) throw Error(reason);
      return observations;
    };
    const before = run('baseline');
    const after = run('candidate');
    reason = 'COMPARISON_INCOMPLETE';
    const comparison = compare(rows, before, after);
    return { ...base, status: comparison.outcome === 'PASS' ? 'OK' : 'BLOCKED',
      mode: isolated ? 'ISOLATED_SCRIPT' : 'OFFLINE', isolation: isolated ? 'RESTRICTED_PROCESS' : 'NONE',
      skill, suite, comparison, summary: 'Synthetic scorer exercise only. Model and task acceptance unverified.',
      nextAction: 'Obtain independent paired observations before reviewing a proposed change.' };
  } catch {
    return { ...base, status: 'BLOCKED', reason, summary: reason, nextAction: 'Verify the suite, task and observer.' };
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const out = evaluate(args);
  if (args.includes('--json')) console.log(JSON.stringify(out));
  else {
    console.log('STATUS=' + out.status);
    if (out.comparison) console.log('COMPARISON=' + JSON.stringify(out.comparison));
    console.log('MODEL_STATUS=' + out.modelStatus);
    console.log('SUMMARY=' + out.summary);
    console.log('NEXT_ACTION=' + out.nextAction);
  }
  process.exitCode = out.status === 'OK' ? 0 : 1;
}

module.exports = { evaluate };
