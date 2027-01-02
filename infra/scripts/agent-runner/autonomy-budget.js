'use strict';

// Supervisor-only accounting. A reservation is never an execution grant.
// This module cannot call a provider, signal a child, accept QA or edit a task.
const { primaryContext } = require('./autonomy-inspect');
const { stop } = require('./task-activity');
const { digest, projectKey, readIndex, withIndex } = require('./autonomy-store');
const { decide } = require('../shared/autonomy-policy');
const { isSamePath } = require('../worktree-tools/worktree-core');

const hour = 3600000;
const number = n => Number.isSafeInteger(n) && n >= 0;
const token = s => typeof s === 'string' && s.length > 0 && s.length <= 256;
const hash = s => token(s) && /^[a-f0-9]{64}$/u.test(s);
const lanes = ['foreground', 'background'];
const limits = ['maxConcurrent', 'maxTasks', 'maxMinutes', 'maxCalls', 'maxCostMicros'];

function readLedger(data, now) {
  if (!data) stop('BUDGET_UNINITIALIZED');
  const { paused, updated, retryAt, entries } = data;
  if (typeof paused !== 'boolean' || !number(updated) || updated > now || !number(retryAt)
      || !Array.isArray(entries) || data.check !== digest([paused, updated, retryAt, entries])
      || new Set(entries.map(e => e.id)).size !== entries.length) stop('INVALID_BUDGET');
  for (const e of entries) {
    if (![e.id, e.project, e.task].every(hash) || !lanes.includes(e.lane)
        || ![e.started, e.durationMs, e.costMicros, e.calls].every(number) || e.started > updated
        || (e.ended !== null && (!number(e.ended) || e.ended > updated || e.ended < e.started))) stop('INVALID_BUDGET');
  }
  // Old active work survives a period boundary. Never guess its outcome.
  return { paused, retryAt, entries: entries.filter(e => e.ended === null || e.ended > now - hour) };
}

function check(entries, cap, row, scope, now) {
  if (!cap || !limits.every(k => number(cap[k]))) stop('LIMIT_UNKNOWN');
  const active = entries.filter(e => e.ended === null);
  if (active.length >= cap.maxConcurrent) stop(scope + '_CONCURRENT');
  if (new Set([...entries, row].map(e => e.task)).size > cap.maxTasks) stop(scope + '_TASKS');
  const total = field => [...entries, row].reduce((sum, e) => {
    const n = field === 'durationMs' && e.ended === null ? Math.max(e.durationMs, now - e.started) : e[field];
    return sum + BigInt(n);
  }, 0n);
  if (total('durationMs') > BigInt(cap.maxMinutes) * 60000n) stop(scope + '_TIME');
  if (total('calls') > BigInt(cap.maxCalls)) stop(scope + '_CALLS');
  if (total('costMicros') > BigInt(cap.maxCostMicros)) stop(scope + '_COST');
}

function quote(request) {
  const { cwd, action, stepId, taskId, operationId, authority, lane, calls, costMicros, durationMs } = request;
  if (![taskId, stepId, action, operationId].every(token) || !lanes.includes(lane)
      || ![calls, costMicros, durationMs].every(number) || !durationMs || (!calls !== !costMicros)) stop('INVALID_REQUEST');
  const ctx = primaryContext(cwd);
  if (!isSamePath(ctx.root, cwd)) stop('PRIMARY_REQUIRED');
  const project = projectKey(ctx);
  const task = digest([project, taskId]);
  const id = digest([task, stepId, action, operationId]);
  const intent = { taskId, stepId, projectId: project, effects: [action], target: 'local',
    intentId: digest([id, lane, durationMs, calls, costMicros, ctx.config.autonomy]) };
  const verdict = decide(intent, ctx.config.autonomy, authority?.readScopes?.(structuredClone(intent)));
  if (!verdict.allowed) stop(verdict.reasons[0]);
  return { budget: verdict.budget, row: { id, project, task, lane, calls, costMicros, durationMs, ended: null } };
}

function createBudget(host) {
  // The trusted supervisor fixes one anchor across all projects on this host.
  // Never accept the task checkout as an alternate storage selector.
  const ctx = primaryContext(host.anchor);
  if (!isSamePath(ctx.root, host.anchor)) stop('PRIMARY_REQUIRED');
  const execute = fn => {
    try { return fn(); }
    catch (error) { return { status: 'BLOCKED', reason: error.coordinationReason || 'BUDGET_UNAVAILABLE' }; }
  };
  function transaction(visit, initialize = false) {
    return withIndex(ctx, 'budget', (data, write) => {
      const now = host.clock?.() ?? Date.now();
      if (!number(now)) stop('INVALID_CLOCK');
      const ledger = initialize && !data ? { paused: false, retryAt: 0, entries: [] } : readLedger(data, now);
      const commit = () => write({ ...ledger, updated: now,
        check: digest([ledger.paused, now, ledger.retryAt, ledger.entries]) });
      return visit(ledger, now, commit);
    });
  }

  function control(action) {
    return execute(() => {
      if (!['initialize', 'pause', 'resume'].includes(action) || host.allowControl?.(action) !== true) stop('CONTROL_DENIED');
      return transaction((ledger, now, commit) => {
        if (action !== 'initialize') ledger.paused = action === 'pause';
        commit();
        return { status: ledger.paused ? 'PAUSED' : 'READY', active: ledger.entries.filter(e => e.ended === null).length };
      }, action === 'initialize');
    });
  }

  function backoff(ms) {
    return execute(() => transaction((ledger, now, commit) => {
      if (!number(ms) || !ms || !number(now + ms)) stop('INVALID_DELAY');
      ledger.retryAt = Math.max(ledger.retryAt, now + ms);
      commit();
      return { status: 'BACKOFF', retryAt: ledger.retryAt };
    }));
  }

  function reserve(request) {
    return execute(() => transaction((ledger, now, commit) => {
      const { entries } = ledger;
      const lane = request.lane;
      if (lane === 'background') {
        if (ledger.paused) stop('PAUSED');
        if (now < ledger.retryAt) stop('BACKOFF');
        const load = host.readLoad?.() || {};
        if (load.foregroundPending || entries.some(e => e.lane === 'foreground' && e.ended === null)) stop('FOREGROUND_ACTIVE');
        if (load.busy || load.rateLimited) {
          const delay = load.retryAfterMs ?? 60000;
          if (!number(delay) || !delay || !number(now + delay)) stop('INVALID_DELAY');
          ledger.retryAt = now + delay;
          commit();
          stop('HOST_BUSY');
        }
      }
      const { budget, row } = quote(request);
      row.started = now;
      if (entries.some(e => e.id === row.id)) stop('DUPLICATE_OPERATION');
      const caps = host.readLimits();
      check(entries.filter(e => e.project === row.project), budget, row, 'PROJECT', now);
      check(entries.filter(e => e.lane === lane), caps[lane], row, 'LANE', now);
      check(entries, caps.total, row, 'HOST', now);
      if (row.calls) {
        if (typeof host.readReceipt !== 'function') stop('METER_REQUIRED');
        // Only a trusted host which actively enforces this operation's cap may
        // supply this capability. A price estimate does not implement it.
        if (host.enforceCap?.({ ...row }) !== true) stop('HARD_CAP_REQUIRED');
      }
      entries.push(row);
      commit();
      return { status: 'RESERVED', id: row.id };
    }));
  }

  function settle(id, recovery) {
    return execute(() => transaction((ledger, now, commit) => {
      const row = ledger.entries.find(e => e.id === id);
      if (!row || row.ended !== null) stop('NOT_ACTIVE');
      if (recovery || row.calls) {
        const receipt = host.readReceipt?.(id);
        if (!receipt || receipt.id !== id || receipt.complete !== true
            || !number(receipt.calls) || !number(receipt.costMicros)
            || receipt.calls > row.calls || receipt.costMicros > row.costMicros) {
          return { status: 'VERIFY_REQUIRED', id };
        }
        row.calls = receipt.calls;
        row.costMicros = receipt.costMicros;
      }
      row.ended = now;
      row.durationMs = now - row.started;
      commit();
      return { status: 'SETTLED', id, elapsedMs: row.durationMs, calls: row.calls, costMicros: row.costMicros };
    }));
  }

  async function perform(request, run) {
    if (typeof run !== 'function') return { status: 'BLOCKED', reason: 'NO_RUNNER' };
    const ticket = reserve(request);
    if (ticket.status !== 'RESERVED') return ticket;
    try {
      // Outside the lock so other workers can pause intake or report pressure.
      // The runner must still apply all task, permission and QA gates.
      const value = await run(ticket.id);
      const outcome = settle(ticket.id, false);
      if (outcome.status === 'SETTLED') return { ...outcome, value };
    } catch { /* Do not release capacity on a lost response. */ }
    return { status: 'VERIFY_REQUIRED', id: ticket.id };
  }

  // Count every outstanding reservation on this shared host, including
  // previous processes. Use the same strict lock, without committing changes.
  function pauseSnapshot() {
    return execute(() => {
      if (host.allowControl?.('inspect') !== true) stop('CONTROL_DENIED');
      return transaction(ledger => ({
        status: ledger.paused ? 'PAUSED' : 'READY',
        active: ledger.entries.filter(e => e.ended === null).length,
        revision: digest(ledger),
      }));
    });
  }

  // A read-only view of the last atomic publication, never an authorization.
  // Active reservations survive the rolling hour. Do not expose other projects.
  function usage(project) {
    return execute(() => {
      if (!hash(project) || host.allowControl?.('inspect') !== true) stop('CONTROL_DENIED');
      const now = host.clock?.() ?? Date.now();
      if (!number(now)) stop('INVALID_CLOCK');
      const ledger = readLedger(readIndex(ctx, 'budget'), now);
      const rows = ledger.entries.filter(row => row.project === project);
      const sum = field => rows.reduce((total, row) => {
        const value = field === 'durationMs' && row.ended === null ? Math.max(row.durationMs, now - row.started) : row[field];
        if (!number(total + value)) stop('INVALID_BUDGET');
        return total + value;
      }, 0);
      return { status: ledger.paused ? 'PAUSED' : 'READY', active: rows.filter(row => row.ended === null).length,
        tasks: new Set(rows.map(row => row.task)).size, durationMs: sum('durationMs'),
        calls: sum('calls'), costMicros: sum('costMicros') };
    });
  }

  return { control, reserve, perform, recover: id => settle(id, true), backoff, pauseSnapshot, usage };
}

module.exports = { createBudget };
