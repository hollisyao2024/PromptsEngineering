'use strict';

// Host API only. Packets are data, never commands, grants or portable QA.
const { createHash } = require('node:crypto');
const path = require('node:path');
const task = require('./agent-task');
const { summarizeTask, primaryContext } = require('./autonomy-inspect');
const { originId, requireOwner } = require('./autonomy-ownership');
const { decide } = require('../shared/autonomy-policy');
const { validateDelivery } = require('../shared/delivery-ledger');
const { createGitRunner, lsRemote } = require('../ops-tools/deploy-guard-git');
const core = require('../worktree-tools/worktree-core');
const { readQaVerificationReceipt } = require('../qa-tools/qa-verification-state');
const { requireMergeProof } = require('../qa-tools/qa-delivery-evidence');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hex = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const limits = ['maxTasks','maxConcurrent','maxMinutes','maxCalls','maxCostMicros'];
function check(ok, reason) { if (!ok) throw Error('HANDOFF_' + reason); }
function exact(value, fields) {
  return value && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === fields.length && fields.every(k => Object.hasOwn(value, k));
}

function validatePacket(p) {
  check(exact(p, ['version','projectId','taskId','branch','revision','fromEpoch','basis','scopeRef','remaining','gaps','verified'])
    && p.version === 1 && hex(p.projectId) && hex(p.scopeRef) && hex(p.basis)
    && typeof p.taskId === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(p.taskId)
    && typeof p.branch === 'string' && /^(feature|fix|qa|docs|ops)\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,150}$/.test(p.branch)
    && typeof p.revision === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(p.revision)
    && Number.isSafeInteger(p.fromEpoch) && p.fromEpoch > 0, 'INVALID_PACKET');
  check(exact(p.remaining, limits) && limits.every(k => Number.isSafeInteger(p.remaining[k]) && p.remaining[k] >= 0)
    && p.remaining.maxTasks > 0 && p.remaining.maxConcurrent > 0 && p.remaining.maxMinutes > 0, 'BUDGET');
  check(Array.isArray(p.gaps) && p.gaps.length <= 128 && new Set(p.gaps).size === p.gaps.length
    && p.gaps.every(g => typeof g === 'string' && /^(?:AC-|TC-|device-|environment-)[a-zA-Z0-9-]{1,70}$/.test(g)), 'GAPS');
  check(Array.isArray(p.verified) && p.verified.length <= 128
    && new Set(p.verified.map(v => v?.id)).size === p.verified.length
    && p.verified.every(v => exact(v, ['id','receiptId']) && hex(v.id) && hex(v.receiptId)), 'ACTIONS');
}

function checkReceipt(r, p, since) {
  const at = Date.parse(r?.verified_at);
  check(r?.verdict === 'passed' && r.qa_verdict === 'PASS' && r.head_sha === p.revision
    && r.assertions?.headSha === p.revision && at >= since && at <= Date.now(), 'RECEIPT');
}

function validateAccess(cwd, p, authority, stage) {
  const ctx = primaryContext(cwd);
  const state = task.readTaskState({ ...ctx, taskId: p.taskId });
  const sending = stage === 'prepare';
  const step = state.steps.find(s => s.id === state.current_step);
  check(state.task_type === 'mutation' && state.status === 'running' && !summarizeTask(state).blockers.length
    && step?.status === 'running' && step.replay === 'verify_first'
    && core.isSamePath(ctx.root, state.project_root) && state.task_id === p.taskId
    && p.branch !== ctx.config.baseBranch && p.projectId === originId(ctx.root), 'CONTEXT');
  if (state.external) {
    check(require('../shared/external-record').validateRecord(state.external, state.task_id) === 'VERIFIED'
      && p.verified.some(a => a.id === state.external.operationId), 'UNKNOWN_ACTION');
  }
  if (state.delivery) {
    for (const event of validateDelivery(state.delivery, p.taskId).values()) {
      check(event.status === 'VERIFIED' && p.verified.some(a => a.id === event.id), 'UNKNOWN_ACTION');
    }
  }
  const digest = hash(p);
  const intent = { projectId: hash(['local', ctx.root]), taskId: p.taskId, stepId: step.id,
    intentId: hash([digest, stage, state.remote, ctx.config, state.acceptance_criteria]),
    effects: sending ? ['coordinate','handoff'] : ['coordinate','handoff','test'], target: 'local' };
  const verdict = decide(intent, ctx.config.autonomy, authority?.readScopes?.(structuredClone(intent)));
  check(verdict.allowed && limits.every(k => p.remaining[k] <= verdict.budget[k]), 'SCOPE');
  // The host independently verifies the enrolled digest, prior stop, in-flight
  // operations, remaining reservations and approved bootstrap/test drivers.
  check(authority.confirmHandoff?.({ stage, digest, packet: structuredClone(p), intentId: intent.intentId }) === true, 'UNCONFIRMED');
  const record = requireOwner(ctx, state, authority, 'handoff');
  if (sending) {
    check(record?.epoch === p.fromEpoch && record.branch === p.branch
      && core.isSamePath(cwd, state.worktree) && state.branch === p.branch, 'SOURCE');
  } else {
    check(record?.event === 'takeover' && record.epoch === p.fromEpoch + 1
      && record.previousHolder?.epoch === p.fromEpoch && record.reason === 'handoff-' + p.basis
      && record.previousHolder.machineId !== record.holder.machineId, 'GENERATION');
  }
  const git = createGitRunner({ repoRoot: ctx.root, cwd: ctx.root });
  const tip = lsRemote(git, 'origin', 'refs/heads/' + p.branch);
  check(tip.ok && tip.sha === p.revision && originId(ctx.root) === p.projectId, 'REVISION_CHANGED');
  return { ctx, state };
}

function prepareHandoff({ cwd, taskId, basis, scopeRef, remaining, gaps, verified, authority }) {
  const ctx = primaryContext(cwd);
  const state = task.readTaskState({ ...ctx, taskId: task.safeTaskId(taskId) });
  const revision = core.runGit(['rev-parse', 'HEAD'], { cwd, capture: true }).trim();
  const packet = structuredClone({ version: 1, projectId: originId(ctx.root), taskId,
    branch: core.getCurrentBranch(cwd), revision, fromEpoch: state.remote?.epoch, basis, scopeRef, remaining, gaps, verified });
  validatePacket(packet);
  validateAccess(cwd, packet, authority, 'prepare');
  return packet;
}

function acceptHandoff({ cwd, packet, authority, runQA }) {
  const p = structuredClone(packet);
  validatePacket(p);
  const { ctx, state } = validateAccess(cwd, p, authority, 'mount');
  check(core.isSamePath(cwd, ctx.root) && core.isSamePath(state.worktree, cwd)
    && state.current_phase === 'tdd' && core.getCurrentBranch(cwd) === ctx.config.baseBranch
    && !core.hasUncommittedChanges(cwd) && typeof runQA === 'function', 'RECEIVER');
  const recheck = worktree => {
    const current = validateAccess(cwd, p, authority, worktree ? 'bootstrap' : 'mount');
    check(hash(current.ctx.config) === hash(ctx.config), 'DRIFT');
    if (worktree) {
      check(!readQaVerificationReceipt(ctx.config, cwd, worktree), 'OLD_RECEIPT');
      check(hash(task.runtimeContext(worktree).config) === hash(ctx.config), 'CONFIG_CHANGED');
    }
  };
  const result = core.createOrResumeWorktree({ cwd, taskIds: [p.taskId],
    cli: { branch: p.branch, task: p.taskId, phase: 'tdd', resumeRemote: true, bootstrap: 'auto' },
    pinnedHandoff: { revision: p.revision, recheck } });
  const worktree = path.resolve(result.worktreePath);
  check(result.resumedRemote && result.remoteHead === p.revision && result.bootstrap.mode === 'auto'
    && ['READY','SKIPPED'].includes(result.bootstrap.status), 'BOOTSTRAP');
  const verify = stage => {
    const current = validateAccess(cwd, p, authority, stage);
    check(core.isSamePath(current.state.worktree, worktree) && current.state.branch === p.branch
      && core.getCurrentBranch(worktree) === p.branch && !core.hasUncommittedChanges(worktree)
      && core.runGit(['rev-parse','HEAD'], { cwd: worktree, capture: true }).trim() === p.revision
      && hash(current.ctx.config) === hash(ctx.config), 'DRIFT');
  };
  verify('test');
  check(!readQaVerificationReceipt(ctx.config, cwd, worktree), 'OLD_RECEIPT');
  const since = Date.now();
  const run = runQA(Object.freeze({ worktree, taskId: p.taskId, revision: p.revision, remaining: structuredClone(p.remaining) }));
  check(!run?.then, 'SYNCHRONOUS_DRIVER_REQUIRED');
  verify('readback');
  const receipt = readQaVerificationReceipt(ctx.config, cwd, worktree);
  if (!receipt && p.gaps.length) return { status: 'WAITING_EXTERNAL', localQA: 'UNVERIFIED', gaps: p.gaps };
  checkReceipt(receipt, p, since);
  requireMergeProof({ repoRoot: worktree, mainRoot: cwd, config: ctx.config, expectedTask: p.taskId });
  return { status: p.gaps.length ? 'WAITING_EXTERNAL' : 'REVERIFIED', localQA: 'PASS', gaps: p.gaps, authorized: false };
}

module.exports = { prepareHandoff, acceptHandoff, validatePacket, checkReceipt };
