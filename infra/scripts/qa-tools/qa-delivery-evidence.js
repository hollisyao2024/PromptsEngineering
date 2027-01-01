'use strict';

const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { isSamePath } = require('../worktree-tools/worktree-core');
const { primaryContext, readLocalTasks, summarizeTask } = require('../agent-runner/autonomy-inspect');
const { inspectScopeLogs, matchQaTasks } = require('./qa-test-scope');
const { inspectTaskEvidence } = require('./qa-assertion-evidence');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const blocked = reason => ({ status: 'BLOCKED', reason });

function cleanRevision(cwd, head) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, windowsHide: true, timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' },
  }).trim();
  return git('rev-parse', 'HEAD') === head && !git('status', '--porcelain', '--untracked-files=normal');
}

function collectProof({ repoRoot, mainRoot, config, headSha, templateSource, expectedTask }) {
  try {
    const api = require('../agent-runner/agent-task');
    const ctx = primaryContext(repoRoot);
    const context = api.runtimeContext(repoRoot);
    const source = ctx.config.template?.role === 'source';
    if (!isSamePath(ctx.root, mainRoot) || !isSamePath(context.runsRoot, ctx.runsRoot)
      || source !== templateSource || source !== (config.template?.role === 'source')) return blocked('ROLE_CHANGED');
    const states = readLocalTasks(ctx, undefined, api);
    const matches = matchQaTasks({ states, context });
    if (matches.length !== 1 || matches[0].task_type !== 'mutation') return blocked('TASK_NOT_UNIQUE');
    const state = matches[0];
    if ((expectedTask && state.task_id !== expectedTask) || state.current_phase !== 'qa'
        || summarizeTask(state).blockers.length || !state.acceptance_criteria.length) return blocked('TASK_NOT_READY');
    if (!cleanRevision(repoRoot, headSha)) return blocked('HEAD_CHANGED');
    const binding = [headSha, state.task_id, state.plan_revision, state.acceptance_criteria.map(x => [x.id, x.text])];
    if (!source) {
      const result = inspectTaskEvidence(ctx, state, repoRoot);
      if (result.status !== 'PASS' || result.headSha !== headSha || !result.digest || !result.rows.length) {
        return blocked(result.reason || 'ASSERTIONS_MISSING');
      }
      return { status: 'PASS', count: result.rows.length, headSha, digest: hash([binding, result.digest]) };
    }
    const logs = inspectScopeLogs(state, headSha, ctx.runsRoot);
    if (!logs.length) return blocked('SCOPE_UNPROVEN');
    const dist = require('./qa-distribution').probeDistribution(repoRoot);
    if (dist.status !== 'PASS' || dist.cleanup !== 'OK') return blocked(dist.reason || 'INSTALL_UNPROVEN');
    if (!cleanRevision(repoRoot, headSha)) return blocked('HEAD_CHANGED');
    return { status: 'PASS', count: dist.count + logs.reduce((n,x) => n + x.total, 0), headSha,
      digest: hash([binding, logs, dist.digest]), assets: dist.count, contracts: dist.contracts.length };
  } catch { return blocked('PROOF_UNAVAILABLE'); }
}

// Manual receipt decisions remain unchanged. The additional summary must
// never turn a missing assertion or an unresolved risk into permission.
function assessDelivery(receipt, proof) {
  if (!receipt || receipt.qa_verdict !== 'PASS') return blocked('QA_NOT_CLEAN');
  if (proof?.status !== 'PASS') return blocked(proof?.reason || 'PROOF_REQUIRED');
  const { count, digest, headSha } = proof;
  if (!Number.isSafeInteger(count) || count < 1 || !/^[a-f0-9]{64}$/.test(digest)
      || !headSha || headSha !== receipt.head_sha) return blocked('INVALID_PROOF');
  return { status: 'PASS', assertions: { count, digest, headSha } };
}

function assertCurrentProof(receipt, proof) {
  const current = assessDelivery(receipt, proof);
  const old = receipt?.assertions;
  if (current.status !== 'PASS' || !old || old.digest !== current.assertions.digest
    || old.count !== current.assertions.count || old.headSha !== current.assertions.headSha) {
    throw Error('AUTONOMY_EVIDENCE_BLOCKED: ' + (current.reason || 'MISSING_OR_CHANGED'));
  }
}

function compareDelivery(options, receipt) {
  const proof = collectProof({ ...options, headSha: receipt.head_sha });
  const result = assessDelivery(receipt, proof);
  if (result.status === 'PASS') receipt.assertions = result.assertions;
  console.log('AUTONOMY_EVIDENCE=' + result.status);
  if (result.reason) console.log('AUTONOMY_REASON=' + result.reason);
  if (proof.assets) console.log('AUTONOMY_INSTALLED=' + proof.assets + ' CONTRACTS=' + proof.contracts);
  return result;
}

function requireMergeProof({ repoRoot, mainRoot, config, expectedTask }) {
  const { readQaVerificationReceipt } = require('./qa-verification-state');
  const receipt = readQaVerificationReceipt(config, mainRoot, repoRoot);
  if (!expectedTask || !receipt?.assertions) throw Error('AUTONOMY_EVIDENCE_BLOCKED: RECEIPT_REQUIRED');
  const current = collectProof({ repoRoot, mainRoot, config, expectedTask, headSha: receipt.head_sha,
    templateSource: config.template?.role === 'source' });
  assertCurrentProof(receipt, current);
}

module.exports = { collectProof, assessDelivery, assertCurrentProof, compareDelivery, requireMergeProof };
