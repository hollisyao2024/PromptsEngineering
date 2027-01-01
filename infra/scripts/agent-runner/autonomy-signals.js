'use strict';

const { primaryContext, readLocalTasks, summarizeTask } = require('./autonomy-inspect');
const { scan } = require('./autonomy-scan');
const { claimCandidate } = require('./autonomy-claim');
const { stop } = require('./task-activity');
const { digest, projectKey, readIndex, withIndex } = require('./autonomy-store');
const { decide } = require('../shared/autonomy-policy');
const { getCurrentBranch, isSamePath } = require('../worktree-tools/worktree-core');
const task = require('./agent-task');

// Event paths are hints, never commands, candidate IDs or evidence.
function inputChange(file) {
  if (typeof file !== 'string' || !file || /[:\0]/u.test(file)) return false;
  const path = file.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (path.split('/').some(s => !s || s === '..' || s === '.')) return false;
  if (/^\.git\//iu.test(path)) return /^\.git\/(?:HEAD|packed-refs|refs\/heads\/.+)$/u.test(path) && !path.endsWith('.lock');
  return !/^(?:tmp|cache|artifacts|worktrees|logs|agent-task-runs|worktree-sessions|agent-locks)(?:\/|$)/iu.test(path)
    && !/(?:^|\/)(?:node_modules|\.cache|\.git)(?:\/|$)|\.log(?:\.\d+)?$/iu.test(path);
}

function prioritize(rows, foreground) {
  const rank = row => row.ruleId === 'task' && foreground.has(row.subject) ? 0
    : row.failureKind === 'ASSERTION_FAILED' ? 1 : row.classification === 'deviation' ? 2
      : row.classification === 'missing_evidence' ? 3 : 4;
  return [...rows].sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));
}

function validate(cursor, now) {
  if (!cursor) return;
  const hex = s => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
  if (!Number.isSafeInteger(cursor.lastSuccess) || cursor.lastSuccess < 0 || cursor.lastSuccess > now
      || !hex(cursor.inputDigest) || !/^[a-f0-9]{40,64}$/u.test(cursor.revision) || !Array.isArray(cursor.pending)
      || cursor.pending.some(x => !hex(x?.key) || !hex(x.evidenceId)
        || (x.taskId !== null && task.safeTaskId(x.taskId) !== x.taskId))
      || cursor.inputDigest !== digest([cursor.revision, cursor.pending])) stop('INVALID_CURSOR');
}

function checkScan(ctx, authority) {
  const projectId = projectKey(ctx);
  const project = ctx.config.autonomy;
  const intent = { projectId, taskId: 'signals-' + projectId, stepId: 'scan',
    intentId: digest([projectId, 'scan', project]), effects: ['scan'], target: 'local' };
  const verdict = decide(intent, project, authority?.readScopes?.(structuredClone(intent)));
  if (!verdict.allowed) stop(verdict.reasons[0]);
}

function foregroundTasks(states) {
  return new Set(states.filter(s => !s.autonomy_claim && s.status === 'running'
    && !summarizeTask(s).blockers.length).map(s => s.task_id));
}

function pollSignals({ cwd, events = [], manual = false, now = Date.now(), authority, preview = false, expectedKey }) {
  const result = (status, data = {}) => ({ version: 1, status, authorized: false, acceptance: 'UNVERIFIED', ...data });
  try {
    if (!Number.isSafeInteger(now) || now < 0 || !Array.isArray(events) || typeof manual !== 'boolean') stop('INVALID_SIGNAL');
    const ctx = primaryContext(cwd);
    const policy = ctx.config.autonomy;
    if (!policy.enabled) return result('DISABLED');
    if (!isSamePath(ctx.root, cwd) || getCurrentBranch(ctx.root) !== ctx.config.baseBranch) stop('PRIMARY_REQUIRED');
    const wake = cursor => {
      validate(cursor, now);
      if (manual) return 'manual';
      if (policy.signals.changes && events.some(inputChange)) return 'change';
      return !cursor || now - cursor.lastSuccess >= policy.signals.intervalMinutes * 60000 ? 'periodic' : null;
    };
    const snapshot = () => {
      const current = scan([], task, cwd);
      if (current.status !== 'OK' || current.projectId !== projectKey(ctx)) stop(current.reason || 'UNVERIFIED_SNAPSHOT');
      return current;
    };
    // Observation needs neither a task nor a writable cursor. Its scheduler
    // tracks the next permitted observation in memory.
    if (policy.mode === 'observe') {
      if (!manual && events.length && !(policy.signals.changes && events.some(inputChange))) return result('IDLE');
      return result('OBSERVED', { candidates: snapshot().candidates });
    }
    if (!wake(readIndex(ctx, 'signals'))) return result('IDLE');
    const live = () => {
      const fresh = primaryContext(cwd);
      if (projectKey(fresh) !== projectKey(ctx) || fresh.tmp !== ctx.tmp
          || digest(fresh.config.autonomy) !== digest(policy)) stop('STATE_CHANGED');
      checkScan(fresh, authority);
    };
    live();
    const visit = (cursor, publish) => {
      const trigger = wake(cursor);
      if (!trigger) return result('IDLE');
      const current = snapshot();
      if (current.dirty) stop('UNVERIFIED_SNAPSHOT');
      const states = readLocalTasks(ctx, undefined, task);
      const owners = new Map();
      for (const s of states) {
        const c = s.autonomy_claim;
        if (c === undefined) continue;
        if (!c || c.project_id !== current.projectId || !/^[a-f0-9]{64}$/u.test(c.key)
            || s.task_id !== 'claim-' + c.key) stop('INVALID_CLAIM');
        owners.set(c.key, s.task_id);
      }
      const users = foregroundTasks(states);
      const prior = new Map(cursor?.pending.map(item => [item.key, item]));
      // A claim's own open acceptance must not generate a second task.
      const rows = prioritize(current.candidates.filter(x => x.ruleId !== 'task'
        || !states.some(s => s.task_id === x.subject && s.autonomy_claim)), users);
      const changed = rows.filter(r => prior.get(r.key)?.evidenceId !== r.evidenceId).map(r => r.key);
      const pending = rows.map(r => {
        const last = prior.get(r.key);
        const associated = last?.evidenceId === r.evidenceId && last.taskId === 'claim-' + r.key ? last.taskId : null;
        return { key: r.key, evidenceId: r.evidenceId,
          taskId: r.ruleId === 'task' ? r.subject : owners.get(r.key) || associated };
      });
      const next = rows.find((r, i) => !pending[i].taskId && ['missing_evidence', 'deviation'].includes(r.classification));
      // A budget reservation belongs to one exact candidate. The preview
      // does not acquire a lock and never establishes ownership or authority.
      const offered = !users.size && policy.actions.includes('claim') ? next?.key ?? null : null;
      if (preview) return result('READY', { trigger, key: offered, revision: current.observedRevision });
      if (expectedKey !== undefined && expectedKey !== offered) stop('CANDIDATE_STALE');
      let generation;
      let status = 'OBSERVED';
      let taskId = null;
      if (users.size) {
        status = 'YIELDED';
        taskId = rows.find(r => r.ruleId === 'task' && users.has(r.subject))?.subject || [...users][0];
      } else if (next && policy.actions.includes('claim')) {
        live();
        if (foregroundTasks(readLocalTasks(ctx, undefined, task)).size) stop('FOREGROUND_CHANGED');
        const outcome = claimCandidate(cwd, next.key, authority);
        if (outcome.status !== 'CLAIMED' && outcome.reason !== 'TASK_EXISTS') stop(outcome.reason);
        taskId = outcome.taskId;
        if (taskId !== 'claim-' + next.key) stop('INVALID_CLAIM');
        const [owner] = readLocalTasks(ctx, taskId, task);
        if (owner?.autonomy_claim?.key !== next.key || owner.autonomy_claim.project_id !== current.projectId
            || owner.autonomy_claim.evidence_id !== next.evidenceId) stop('CANDIDATE_STALE');
        pending.find(r => r.key === next.key).taskId = taskId;
        status = outcome.status;
        generation = outcome.generation;
      }
      live();
      const revision = current.observedRevision;
      publish({ revision, lastSuccess: now, pending, inputDigest: digest([revision, pending]) });
      return result(status, { trigger, taskId, generation, key: status === 'CLAIMED' ? next.key : null,
        revision, changed, count: pending.length });
    };
    return preview ? visit(readIndex(ctx, 'signals')) : withIndex(ctx, 'signals', visit);
  } catch (error) {
    return result('BLOCKED', { reason: error.coordinationReason || 'SIGNAL_UNAVAILABLE' });
  }
}

module.exports = { pollSignals, prioritize, inputChange };
