'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { primaryContext, readLocalTasks, summarizeTask } = require('./autonomy-inspect');
const { scan } = require('./autonomy-scan');
const { checkActivity, stop } = require('./task-activity');
const { decide } = require('../shared/autonomy-policy');
const { resolveRuntimePath } = require('../shared/config');
const { isSamePath, getCurrentBranch } = require('../worktree-tools/worktree-core');
const task = require('./agent-task');
const { coordinated, requireOwner } = require('./autonomy-ownership');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validKey = key => typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key);
function result(status, taskId, reason, extra = {}) {
  return { version: 1, status, taskId, reason, authorized: false, acceptance: 'UNVERIFIED',
    autoContinue: false, summary: reason, nextAction: 'Review the task and its current authority before any action.', ...extra };
}
function blocked(error, id) {
  const reason = error.coordinationReason || 'COORDINATION_UNAVAILABLE';
  const action = reason === 'WAIT_FOR_USER' ? reason : 'RESOLVE_BLOCKER';
  return result('BLOCKED', id, reason, { continuationAction: action });
}

function context(cwd) {
  const ctx = primaryContext(cwd);
  const lockDir = resolveRuntimePath(ctx.config, ctx.root, ctx.config.worktree?.lockDir, 'agent-locks');
  return { ...ctx, projectRoot: ctx.root, worktree: ctx.root, lockDir,
    branch: getCurrentBranch(ctx.root), projectId: digest(['local', ctx.root]) };
}

function checkPolicy(ctx, action, taskId, stepId, reference, authority, state) {
  const project = ctx.config.autonomy;
  const manual = authority === undefined && process.env.XIRANG_AUTONOMOUS === undefined;
  // Manual isolated recovery narrows an existing command. New claims additionally
  // require explicit project opt-in. The unattended entry always needs live grants.
  if (manual && action === 'resume') return;
  const shared = coordinated(ctx.config, state);
  if (manual && shared) stop('REMOTE_COORDINATION_REQUIRED');
  if (!project?.enabled || project.mode !== 'execute' || !project.actions.includes(action)
      || !project.targets.includes('local') || !project.budget.maxTasks || !project.budget.maxConcurrent
      || !project.budget.maxMinutes) stop('PROJECT_SCOPE');
  if (manual) return;
  if (typeof authority?.readScopes !== 'function') stop('HOST_REQUIRED');
  const intentId = digest([ctx.projectId, taskId, stepId, action, reference, project, ctx.config.task?.remote]);
  const intent = { projectId: ctx.projectId, taskId, stepId, intentId, effects: shared ? [action, 'coordinate'] : [action], target: 'local' };
  const verdict = decide(intent, project, authority.readScopes(structuredClone(intent)));
  if (!verdict.allowed) stop(verdict.reasons[0]);
  if (shared) requireOwner(ctx, state || { task_id: taskId }, authority, action, action === 'claim');
}

function observe(cwd, key, authority) {
  const ctx = context(cwd);
  if (!isSamePath(ctx.root, cwd) || ctx.branch !== ctx.config.baseBranch) stop('PRIMARY_REQUIRED');
  const snapshot = scan([], task, cwd);
  if (snapshot.status !== 'OK' || snapshot.projectId !== ctx.projectId || snapshot.dirty) stop('UNVERIFIED_SNAPSHOT');
  const row = snapshot.candidates.find(item => item.key === key);
  if (!row) stop('CANDIDATE_STALE');
  if (row.ruleId === 'task') return { existing: row.subject };
  if (!['missing_evidence', 'deviation'].includes(row.classification)) stop('DECISION_REQUIRED');
  const id = 'claim-' + key;
  checkPolicy(ctx, 'claim', id, 'S1', row.evidenceId, authority);
  return { ctx, row };
}

function claimCandidate(cwd, key, authority) {
  let id;
  try {
    if (!validKey(key)) stop('INVALID_ARGUMENT');
    id = 'claim-' + key;
    const { ctx, row, existing } = observe(cwd, key, authority);
    if (existing) return result('OBSERVED', existing, 'TASK_EXISTS');
    const { state } = task.startTaskWithRemote({
      ...ctx, taskId: id, goal: 'Inspect local evidence for ' + key, phase: 'qa', taskType: 'diagnose',
      acceptanceCriteria: ['Record a reproducible observation or the exact missing prerequisite at ' + row.observedRevision],
      constraints: ['Diagnosis only. No project edits, external actions or delegated permissions.'],
      steps: [{ title: 'Recheck the candidate and collect local evidence', replay: 'safe' }],
      // createTask owns the same lock as start/checkpoint. It checks existence
      // before this second scan and atomically persists the binding with S1.
      claimSource() {
        const second = observe(cwd, key, authority);
        if (!second.row || second.row.evidenceId !== row.evidenceId
            || digest(second.ctx.config.autonomy) !== digest(ctx.config.autonomy)
            || digest(second.ctx.config.task?.remote || {}) !== digest(ctx.config.task?.remote || {})
            || second.ctx.lockDir !== ctx.lockDir || second.ctx.runsRoot !== ctx.runsRoot) stop('CANDIDATE_STALE');
        return { key, project_id: ctx.projectId, revision: row.observedRevision,
          evidence_id: row.evidenceId, generation: 1, pid: process.pid };
      },
    });
    return result('CLAIMED', state.task_id, 'DIAGNOSIS_ONLY', { generation: 1 });
  } catch (error) {
    if (error.coordinationReason === 'LOCK_UNCERTAIN') return result('OBSERVED', id, 'LOCK_UNCERTAIN');
    if (id && error.message === 'task already exists: ' + id) {
      try {
        const [state] = readLocalTasks(context(cwd), id, task);
        if (state?.autonomy_claim?.key === key) return result('OBSERVED', id, 'TASK_EXISTS');
      } catch { /* Do not treat unreadable task data as a valid claim. */ }
    }
    return blocked(error, id);
  }
}

function resumeIsolated(cwd, taskId, authority) {
  let id;
  try {
    id = task.safeTaskId(taskId);
    const ctx = context(cwd);
    const [prior] = readLocalTasks(ctx, id, task);
    if (!prior) stop('TASK_NOT_FOUND');
    if (prior.autonomy_claim !== undefined) {
      const claim = prior.autonomy_claim;
      if (!validKey(claim?.key) || id !== 'claim-' + claim.key || claim.project_id !== ctx.projectId
          || !validKey(claim.evidence_id) || !/^[0-9a-f]{40,64}$/u.test(claim.revision)) stop('PROJECT_MISMATCH');
    }
    const allowed = (current, state) => {
      if (!isSamePath(current.root, state.project_root) || current.runsRoot !== ctx.runsRoot
          || current.lockDir !== ctx.lockDir) stop('PROJECT_MISMATCH');
      const { blockers } = summarizeTask(state);
      if (blockers.includes('WAIT_FOR_USER')) stop('WAIT_FOR_USER');
      if (blockers.includes('policy_denied')) stop('POLICY_DENIED');
      if (blockers.length || state.status !== 'running') stop('RESOLVE_BLOCKER');
      checkPolicy(current, 'resume', id, state.current_step || 'finish', digest(state), authority, state);
    };
    allowed(ctx, prior);
    const state = task.resumeTask({ ...ctx, taskId: id, isolate(current) {
      if (digest(prior) !== digest(current)) stop('STATE_CHANGED');
      const fresh = context(cwd);
      if (digest(fresh.config.autonomy) !== digest(ctx.config.autonomy)) stop('STATE_CHANGED');
      allowed(fresh, current);
      checkActivity(path.join(ctx.runsRoot, id), current);
      // A checkpoint process can have exited while its supervisor or a
      // detached worker is still running. Require independent host evidence.
      if (authority !== undefined && authority?.confirmIdle?.({
        taskId: id, projectId: ctx.projectId, stateId: digest(current),
      }) !== true) stop('OWNER_UNKNOWN');
      const owner = current.autonomy_claim || current.isolated_owner;
      if (owner !== undefined && (!Number.isSafeInteger(owner?.generation) || owner.generation < 1)) stop('OWNER_UNKNOWN');
      const generation = (owner?.generation ?? 0) + 1;
      if (!Number.isSafeInteger(generation) || generation < 1) stop('OWNER_UNKNOWN');
      const update = { generation, pid: process.pid };
      if (current.autonomy_claim) Object.assign(current.autonomy_claim, update);
      else current.isolated_owner = update;
      current.updated_at = new Date().toISOString();
    } });
    const fields = Object.fromEntries(task.continuationFields(state).map(s => s.split('=')));
    return result('RESUMED', id, 'ISOLATED', { continuationAction: fields.CONTINUATION_ACTION,
      autoContinue: fields.AUTO_CONTINUE === 'true', generation: (state.autonomy_claim || state.isolated_owner).generation });
  } catch (error) { return blocked(error, id); }
}

function runCoordination(argv) {
  const [action, ...args] = argv;
  let out;
  try {
    const flags = new Set();
    let value;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (flags.has(arg)) stop('INVALID_ARGUMENT');
      flags.add(arg);
      if (arg === '--json' || (action === 'resume' && arg === '--isolated')) continue;
      if (arg !== (action === 'claim' ? '--candidate' : '--task') || !args[i + 1] || args[i + 1].startsWith('-')) stop('INVALID_ARGUMENT');
      value = args[++i];
    }
    if (!value || (action === 'resume' && !flags.has('--isolated'))) stop('INVALID_ARGUMENT');
    out = action === 'claim' ? claimCandidate(process.cwd(), value) : resumeIsolated(process.cwd(), value);
  } catch (error) { out = blocked(error); }
  if (args.includes('--json')) console.log(JSON.stringify(out));
  else {
    console.log('STATUS=' + out.status);
    if (out.taskId) console.log('TASK_ID=' + out.taskId);
    console.log('AUTO_CONTINUE=' + out.autoContinue);
    if (out.continuationAction) console.log('CONTINUATION_ACTION=' + out.continuationAction);
    console.log('SUMMARY=' + out.summary);
    console.log('NEXT_ACTION=' + out.nextAction);
  }
  return out.status === 'BLOCKED' ? 1 : 0;
}

function checkDiagnosis(cwd, state, authority) {
  const ctx = context(cwd);
  if (coordinated(ctx.config, state)) checkPolicy(ctx, 'diagnose', state.task_id, state.current_step, digest(state), authority, state);
}

module.exports = { claimCandidate, resumeIsolated, runCoordination, checkDiagnosis };
