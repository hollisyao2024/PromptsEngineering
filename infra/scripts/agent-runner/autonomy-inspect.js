'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { getMainRepoRoot, loadConfig, resolveContainerPath } = require('../shared/config');
const { isSamePath } = require('../worktree-tools/worktree-core');

function parseInspection(args, safeTaskId) {
  let evidence = false;
  let json = false;
  let taskId;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--evidence' && !evidence) evidence = true;
    else if (args[i] === '--task' && !taskId) taskId = safeTaskId(args[++i]);
    else throw Error('Invalid inspection argument');
  }
  if (evidence && !taskId) throw Error('Evidence requires one task');
  return { taskId, json, evidence };
}

// Require a verified main checkout. In particular, never accept a Git lookup
// failure followed by a fallback to the current script's directory as policy.
function primaryContext(cwd) {
  const root = path.resolve(getMainRepoRoot(cwd));
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10000, encoding: 'utf8',
  }).trim();
  if (!isSamePath(common, path.join(root, '.git')) || !fs.lstatSync(common).isDirectory()) {
    throw Error('Unverified primary checkout');
  }
  for (const name of ['agent.config.json', 'architecture.config.json']) {
    const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw Error('Invalid configuration file');
  }
  const config = loadConfig({ repoRoot: root, cli: {}, env: {}, primaryPolicy: true });
  const tmp = resolveContainerPath(config, root, 'tmp');
  return { config, root, tmp, runsRoot: path.join(tmp, 'agent-task-runs') };
}

function readLocalTasks(ctx, taskId, api) {
  // Check missing directories without invoking lifecycle initialization.
  for (const dir of [ctx.tmp, ctx.runsRoot]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return [];
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Invalid state directory');
  }
  if (taskId && !fs.lstatSync(path.join(ctx.runsRoot, taskId), { throwIfNoEntry: false })) return [];
  const states = taskId ? [api.readTaskState({ runsRoot: ctx.runsRoot, taskId })] : api.listTaskStates(ctx);
  if (states.some(state => typeof state.task_id !== 'string' || state.task_id !== api.safeTaskId(state.task_id))) {
    throw Error('Invalid task identifier');
  }
  return states.filter(state => isSamePath(state.project_root, ctx.root))
    .sort((a, b) => a.task_id.localeCompare(b.task_id));
}

function summarizeTask(state) {
  const blockers = new Set();
  for (const step of state.steps) {
    if (step.awaiting_user) blockers.add('WAIT_FOR_USER');
    if (['blocked', 'verify_required'].includes(step.status)) blockers.add(step.status);
    const recovered = new Set((step.recoveries || []).map(x => x.failure_index));
    for (const [index, failure] of (step.failures || []).entries()) {
      if (!recovered.has(index)) blockers.add(failure.failure_kind);
    }
  }
  return { id: state.task_id, phase: state.current_phase, status: state.status,
    pendingAcceptance: state.acceptance_criteria.filter(ac => ac.status !== 'done').length,
    missingEvidence: state.acceptance_criteria.filter(ac => !ac.evidence.length).length,
    blockers: [...blockers].sort() };
}

function inspect(args, api, cwd = process.cwd()) {
  const base = { version: 1, authorized: false, sideEffects: 'NONE', acceptance: 'UNVERIFIED' };
  let reason = 'INVALID_ARGUMENT';
  try {
    const { taskId, evidence } = parseInspection(args, api.safeTaskId);
    reason = 'INVALID_CONFIG';
    const ctx = primaryContext(cwd);
    reason = 'INVALID_TASK_STATE';
    const states = readLocalTasks(ctx, taskId, api);
    if (taskId && !states.length) {
      reason = 'TASK_NOT_FOUND';
      throw Error(reason);
    }
    const { autonomy, qa, git, task } = ctx.config;
    const tasks = states.map(summarizeTask);
    return { ...base, status: 'OK', summary: 'Local tasks: ' + tasks.length + '. Acceptance not evaluated.',
      nextAction: 'Review missing evidence and blockers before planning any action.',
      ...(evidence ? { evidence: require('../qa-tools/qa-assertion-evidence').inspectTaskEvidence(ctx, states[0], cwd) } : {}),
      autonomy, capabilities: { inspect: true, claim: true, isolatedResume: true, localHost: true, continuous: false, gitMode: git.mode,
        remoteRegistration: git.mode === 'remote' && task?.remote?.enabled === true,
        qaDriver: Array.isArray(qa?.auto?.driver) && qa.auto.driver.length > 0
          && qa.auto.driver.every(word => typeof word === 'string' && word.trim() && !/[\r\n\0]/.test(word)),
        businessGateConfigured: qa?.business?.enabled === true }, tasks };
  } catch (error) {
    // Config parse errors and task summaries can contain arbitrary user text.
    const field = error.code === 'INVALID_AUTONOMY' ? ' (' + error.field + ')' : '';
    return { ...base, status: 'BLOCKED', reason, summary: reason + field,
      nextAction: 'Check the requested id, primary configuration and task state.' };
  }
}

function runInspection(args, api) {
  const result = inspect(args, api);
  if (args.includes('--json')) console.log(JSON.stringify(result));
  else {
    console.log('STATUS=' + result.status);
    console.log('SUMMARY=' + result.summary);
    console.log('SIDE_EFFECTS=NONE');
    console.log('AUTHORIZED=false');
    if (result.reason) console.log('REASON=' + result.reason);
    if (result.evidence) console.log('EVIDENCE=' + JSON.stringify(result.evidence));
    if (result.autonomy) console.log('AUTONOMY=' + JSON.stringify(result.autonomy));
    if (result.capabilities) console.log('CAPABILITIES=' + JSON.stringify(result.capabilities));
    for (const row of result.tasks || []) console.log('TASK=' + JSON.stringify(row));
    console.log('NEXT_ACTION=' + result.nextAction);
  }
  return result.status === 'OK' ? 0 : 1;
}

module.exports = { primaryContext, readLocalTasks, summarizeTask, inspect, runInspection };
