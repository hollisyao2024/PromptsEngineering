'use strict';

// Process-bound adapter. No startup hook, daemon, credential lookup, project
// command evaluator or implicit model connection is installed by this file.
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { primaryContext, readLocalTasks, summarizeTask } = require('./autonomy-inspect');
const { pollSignals, inputChange } = require('./autonomy-signals');
const { resumeIsolated } = require('./autonomy-claim');
const { digest, projectKey, readIndex } = require('./autonomy-store');
const { scan } = require('./autonomy-scan');
const { stop } = require('./task-activity');
const { getCurrentBranch, isSamePath } = require('../worktree-tools/worktree-core');
const task = require('./agent-task');

const outcome = (status, reason, extra = {}) => ({ status, reason, authorized: false, acceptance: 'UNVERIFIED', ...extra });

function createLocalRunner(options) {
  const { cwd, projectId, authority, budget, diagnose, onResult, clock = Date.now } = options;
  let closed = false, paused = false, listening = false, active = false;
  let watcher, timer, debounce, queued = false, lastObserved;
  let boundPolicy;

  function context() {
    const ctx = primaryContext(cwd);
    const policy = ctx.config.autonomy;
    if (!isSamePath(ctx.root, cwd) || projectId !== projectKey(ctx)
        || getCurrentBranch(cwd) !== ctx.config.baseBranch) stop('PROJECT_MISMATCH');
    if (!policy.enabled || authority?.allowWake?.(projectId) !== true) stop('WAKE_DENIED');
    if (policy.mode === 'execute' && (typeof budget?.perform !== 'function'
        || typeof budget.control !== 'function' || typeof authority.readScopes !== 'function')) stop('HOST_REQUIRED');
    const current = digest([ctx.tmp, policy, ctx.config.git, ctx.config.task?.remote, ctx.config.baseBranch]);
    if (boundPolicy && current !== boundPolicy) stop('POLICY_CHANGED');
    boundPolicy = current;
    return ctx;
  }

  function detach() {
    listening = queued = false;
    clearTimeout(timer);
    clearTimeout(debounce);
    watcher?.close();
    watcher = undefined;
  }
  function notify(result) {
    try { onResult?.(result); } catch { detach(); }
  }

  async function local(action, taskId, operationId, execute) {
    // All adapter actions are unmetered local work. No paid executor may be
    // exposed to this callback. The inner operation still verifies ownership.
    const ticket = await budget.perform({ cwd, authority, taskId, stepId: 'S1', action, operationId,
      lane: 'background', durationMs: 10000, calls: 0, costMicros: 0 }, () => {
      if (closed || paused) return outcome('BLOCKED', 'STOPPED');
      context();
      return execute();
    });
    if (ticket.status !== 'SETTLED') return outcome(ticket.status, ticket.reason, { reservation: ticket.id });
    return ticket.value;
  }

  function owner(ctx, taskId) {
    const [state] = readLocalTasks(ctx, taskId, task);
    const claim = state?.autonomy_claim;
    if (!claim || taskId !== 'claim-' + claim.key || claim.project_id !== projectId
        || state.task_type !== 'diagnose' || state.status !== 'running' || summarizeTask(state).blockers.length) {
      stop('UNVERIFIED_TASK');
    }
    require('./autonomy-claim').checkDiagnosis(cwd, state, authority);
    return claim;
  }

  async function dispatch(result) {
    if (!['CLAIMED', 'RESUMED'].includes(result.status)) return result;
    if (result.status === 'RESUMED' && result.continuationAction !== 'CONTINUE_CURRENT_TASK') return result;
    const { taskId, generation } = result;
    if (typeof diagnose !== 'function') return { ...result, diagnosis: 'UNAVAILABLE' };
    const check = () => {
      const current = owner(context(), taskId);
      const proof = scan([], task, cwd);
      if (current.pid !== process.pid || current.generation !== generation || proof.dirty
          || proof.status !== 'OK' || current.revision !== proof.observedRevision
          || !proof.candidates.some(x => x.key === current.key && x.evidenceId === current.evidence_id)) stop('STATE_CHANGED');
      return current.revision;
    };
    const observation = await local('diagnose', taskId, 'diagnose-' + generation, async () => {
      const revision = check();
      const reply = await diagnose(Object.freeze({ projectId, taskId, generation, revision }));
      if (reply?.status !== 'RECORDED' || reply.taskId !== taskId || reply.generation !== generation
          || reply.revision !== revision || check() !== revision) stop('UNVERIFIED_RESULT');
      return { status: 'RECORDED' };
    });
    return { ...result, diagnosis: observation.status, diagnosisReason: observation.reason, reservation: observation.reservation };
  }

  async function round(input) {
    if (closed) return outcome('STOPPED');
    if (paused) return outcome('BLOCKED', 'PAUSED');
    if (active) return outcome('BUSY');
    active = true;
    try {
      const ctx = context();
      const policy = ctx.config.autonomy;
      let result;
      if (input.taskId !== undefined) {
        if (policy.mode !== 'execute') stop('OBSERVE_ONLY');
        const id = task.safeTaskId(input.taskId);
        const claim = owner(ctx, id);
        result = await local('resume', id, 'resume-' + claim.generation, () => resumeIsolated(cwd, id, authority));
      } else {
        const args = { cwd, authority, now: clock(), ...input };
        const proposal = pollSignals({ ...args, preview: true });
        if (proposal.status === 'OBSERVED') lastObserved = args.now;
        if (proposal.status !== 'READY') result = proposal;
        else {
          const id = proposal.key ? 'claim-' + proposal.key : 'signals-' + projectId;
          // The nonce distinguishes local scans only. Task identity, lock and
          // generation still control any claim or resumption across wakeups.
          result = await local(proposal.key ? 'claim' : 'scan', id, randomUUID(),
            () => pollSignals({ ...args, expectedKey: proposal.key }));
        }
      }
      result = await dispatch(result);
      if (['BLOCKED', 'VERIFY_REQUIRED'].includes(result.status)
          || ['BLOCKED', 'VERIFY_REQUIRED'].includes(result.diagnosis)) detach();
      return result;
    } catch (error) {
      detach();
      return outcome('UNAVAILABLE', error.coordinationReason || 'HOST_UNAVAILABLE');
    } finally { active = false; }
  }

  function schedule() {
    if (!listening) return;
    clearTimeout(timer);
    const ctx = context();
    const policy = ctx.config.autonomy;
    const previous = policy.mode === 'observe' ? lastObserved : readIndex(ctx, 'signals')?.lastSuccess;
    const remaining = previous === undefined ? 0 : previous + policy.signals.intervalMinutes * 60000 - clock();
    if (!Number.isSafeInteger(remaining)) stop('INVALID_CURSOR');
    // Long intervals can exceed Node's timeout range. Recompute the remainder.
    const max = 2147483647;
    timer = setTimeout(() => {
      if (remaining > max) rearm();
      else wake(false);
    }, Math.min(max, Math.max(0, remaining)));
  }
  function rearm() {
    try { schedule(); }
    catch { detach(); notify(outcome('UNAVAILABLE', 'SCHEDULER_STOPPED')); }
  }
  function change() {
    clearTimeout(debounce);
    debounce = setTimeout(() => wake(true), 175);
  }
  async function wake(changed) {
    if (!listening) return;
    if (active) { queued ||= changed; timer = setTimeout(() => wake(queued), 500); return; }
    queued = false;
    const result = await round({ events: changed ? ['change'] : [] });
    notify(result);
    if (listening) rearm();
  }
  function start() {
    if (closed) return outcome('STOPPED');
    if (paused) return outcome('BLOCKED', 'PAUSED');
    if (listening) return outcome('LISTENING');
    try {
      const ctx = context();
      if (ctx.config.autonomy.signals.changes) {
        watcher = fs.watch(cwd, { recursive: true }, (_, name) => {
          if (listening && inputChange(name)) change();
        });
        watcher.on('error', () => { detach(); notify(outcome('UNAVAILABLE', 'WATCH_FAILED')); });
      }
      listening = true;
      schedule();
      return outcome('LISTENING');
    } catch (error) { detach(); return outcome('UNAVAILABLE', error.coordinationReason || 'HOST_UNAVAILABLE'); }
  }

  function control(value) {
    if (closed) return outcome('STOPPED');
    if (value) detach();
    let result;
    try {
      const ctx = context();
      result = ctx.config.autonomy.mode === 'observe' ? outcome(value ? 'PAUSED' : 'READY')
        : budget.control(value ? 'pause' : 'resume');
      if (['READY', 'PAUSED'].includes(result.status)) paused = value;
    } catch { result = outcome('UNAVAILABLE', 'CONTROL_UNAVAILABLE'); }
    return result;
  }

  return { start, online: () => listening, once: () => round({ manual: true }),
    recover: taskId => round({ taskId }), pause: () => control(true), releasePause: () => control(false),
    stop() { closed = true; detach(); return outcome('STOPPED'); } };
}

module.exports = { createLocalRunner };
