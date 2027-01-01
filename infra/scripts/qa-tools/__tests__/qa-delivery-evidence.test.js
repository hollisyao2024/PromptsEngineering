'use strict';

// X08. The comparison must not alter manual QA verdicts or promote missing
// evidence. All installation checks use a disposable consumer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scenarioFor, sha256Hex } = require('./qa-business-gate.helpers');
const { startInput } = require('../../agent-runner/__tests__/agent-task.helpers');
const task = require('../../agent-runner/agent-task');

const root = path.resolve(__dirname, '../../../..');

test('X08 AC1.1: actually install current agent assets and run the installed CLI twice without reapplying changes', () => {
  const { probeDistribution } = require('../qa-distribution');
  const current = probeDistribution(root);
  assert.equal(current.status, 'PASS', JSON.stringify(current));
  assert.equal(current.converged, true);
  assert.ok(current.count >= 5);
  assert.ok(current.contracts.includes('task inspect') && current.contracts.includes('qa paths'));
  assert.ok(current.contracts.includes('task scan') && current.contracts.includes('task plan-action'));
  assert.match(current.digest, /^[0-9a-f]{64}$/);
  assert.equal(current.cleanup, 'OK');
  assert.deepEqual(probeDistribution(root), current);
});

test('X08 AC1.2: an incomplete distribution or missing routed script cannot pass even with green local tests', t => {
  const { checkInstalled, probeDistribution } = require('../qa-distribution');
  const { project } = scenarioFor(t);
  assert.throws(() => checkInstalled(project.repo), /missing|incomplete/i);
  const out = probeDistribution(project.repo);
  assert.equal(out.status, 'BLOCKED');
  assert.equal(out.cleanup, 'OK');
  assert.ok(!JSON.stringify(out).includes(project.root));
});

test('X08 AC1.3: manual QA and autonomy are distinct, no risk or incomplete assertion is silently accepted', () => {
  const { assessDelivery, assertCurrentProof } = require('../qa-delivery-evidence');
  const headSha = 'a'.repeat(40);
  const good = { status: 'PASS', count: 2, digest: 'c'.repeat(64), headSha };
  const expected = { count: 2, digest: good.digest, headSha };
  const receipt = { qa_verdict: 'PASS', head_sha: headSha };
  assert.deepEqual(assessDelivery(receipt, good).assertions, expected);
  assert.equal(assessDelivery(receipt, { ...good, count: 0 }).status, 'BLOCKED');
  assert.equal(assessDelivery(receipt, { ...good, status: 'BLOCKED' }).status, 'BLOCKED');
  assert.equal(assessDelivery(receipt, { ...good, headSha: 'b'.repeat(40) }).status, 'BLOCKED');
  assert.equal(assessDelivery({ ...receipt, qa_verdict: 'PASS_WITH_RISK' }, good).status, 'BLOCKED');
  assert.equal(assessDelivery({ ...receipt, qa_verdict: 'BLOCKED' }, good).status, 'BLOCKED');
  assert.ok(!receipt.assertions);
  assert.throws(() => assertCurrentProof(receipt, good), /AUTONOMY/);
  const signed = { ...receipt, assertions: expected };
  assert.doesNotThrow(() => assertCurrentProof(signed, good));
  for (const patch of [{ digest: 'f'.repeat(64) }, { count: 3 }, { status: 'BLOCKED' }]) {
    assert.throws(() => assertCurrentProof(signed, { ...good, ...patch }), /AUTONOMY/);
  }
  assert.equal(signed.qa_verdict, 'PASS');
});

test('X08 AC1.4: consumer proof requires matching task, assertion and log at the verified revision', t => {
  const { collectProof } = require('../qa-delivery-evidence');
  const s = scenarioFor(t).baseline();
  const repoRoot = s.project.repo;
  const ctx = task.runtimeContext(repoRoot);
  const taskId = 'delivery-compare';
  const options = { repoRoot, mainRoot: repoRoot, config: s.config(), headSha: s.head(), templateSource: false };
  assert.equal(collectProof(options).status, 'BLOCKED');
  task.createTask(startInput(ctx, { taskId, taskType: 'mutation', phase: 'qa', worktree: repoRoot, branch: 'main',
    acceptanceCriteria: ['AC-SHOP-001-01'] }));
  assert.equal(collectProof(options).status, 'BLOCKED');
  const log = path.join(ctx.runsRoot, taskId, 'evidence/check.log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const bytes = 'ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ skipped 0\n';
  fs.writeFileSync(log, bytes);
  const command = 'node --test check.test.js';
  const decision = { version: 1, mode: 'targeted', impact_paths: ['check.test.js'], commands: [command],
    not_run: [], reason: 'fixture' };
  const result = { version: 1, head_sha: s.head(), environment: 'node', dependencies: 'builtins',
    checks: [{ command, exit_code: 0, evidence: 'evidence/check.log sha256=' + sha256Hex(bytes) }] };
  task.checkpointTask({ ...ctx, taskId, stepId: 'S1', status: 'running', nextAction: 'verify',
    evidence: ['TEST_SCOPE_DECISION=' + JSON.stringify(decision), 'TEST_SCOPE_RESULT=' + JSON.stringify(result)] });
  const proof = collectProof(options);
  assert.equal(proof.status, 'PASS', JSON.stringify(proof));
  assert.equal(proof.count, 1);
  assert.equal(collectProof({ ...options, expectedTask: 'other' }).status, 'BLOCKED');
  assert.equal(collectProof({ ...options, templateSource: true }).status, 'BLOCKED');
  fs.appendFileSync(log, 'changed');
  assert.equal(collectProof(options).status, 'BLOCKED');
});
