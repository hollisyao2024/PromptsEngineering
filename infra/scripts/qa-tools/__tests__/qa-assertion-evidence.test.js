'use strict';

// Independent acceptance evidence: same report, different locators; no
// implicit approval from a suite summary or a task's completion marker.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { HEAD_FOREIGN, prepare, scenarioFor, sha256Hex, snapshot } = require('./qa-business-gate.helpers');
const { WEB_CASES } = require('./fixtures/business-testing/scenario');
const { evaluateAssertionEvidence } = require('../qa-business-gate');
const { buildQaVerificationReceipt, writeQaVerificationReceipt, readQaVerificationReceipt } = require('../qa-verification-state');

const ONE = 'AC-SHOP-001-01';
const TWO = 'AC-SHOP-001-02';
const THREE = 'AC-SHOP-001-03';
const HUMAN = 'AC-SHOP-002-01';
const IOS = [{ name: TWO + ' / TC-SHOP-002 ios success', status: 'passed' }];

function proof(s, targets, extra = {}) {
  const before = snapshot(s.project.root);
  const out = evaluateAssertionEvidence({ repoRoot: s.project.repo, mainRoot: s.project.repo,
    headSha: s.head(), config: s.config(), targets, ...extra });
  assert.deepEqual(snapshot(s.project.root), before);
  return out;
}

test('X07 AC1.1: multiple assertions can share verified bytes but have distinct case and platform references', t => {
  const s = scenarioFor(t);
  prepare(s, { ios: IOS });
  const result = proof(s, [ONE, TWO, THREE]);
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.equal(result.rows.length, 3);
  assert.match(result.digest, /^[0-9a-f]{64}$/);
  assert.equal(proof(s, [ONE, TWO, THREE]).digest, result.digest);
  const [a, b, c] = result.rows;
  assert.equal(a.id, ONE);
  assert.equal(a.verdict, 'VERIFIED');
  assert.equal(a.observations[0].tc, 'TC-SHOP-001');
  assert.equal(a.observations[0].value, 'passed');
  assert.equal(a.observations[0].reportDigest, c.observations[0].reportDigest);
  assert.notEqual(a.observations[0].index, c.observations[0].index);
  assert.deepEqual(b.observations.map(x => x.platform).sort(), ['ios', 'web']);
  assert.equal(result.headSha, s.head());
  assert.match(result.specDigest, /^[0-9a-f]{64}$/);
  assert.equal(result.environment.os, process.platform);
  assert.equal(result.environment.arch, process.arch);
  assert.ok(Number.isFinite(Date.parse(result.generatedAt)));
  assert.equal(s.markers().length, 2);
});

test('X07 AC1.2: old commit, foreign environment, changed specification, old schema and damaged bytes stay unproven', t => {
  const s = scenarioFor(t).baseline();
  assert.equal(proof(s, [ONE], { headSha: HEAD_FOREIGN }).status, 'BLOCKED');
  assert.equal(proof(s, [ONE], { expectedEnvironment: { os: 'elsewhere' } }).status, 'BLOCKED');
  const original = fs.readFileSync(s.resultsFile);
  s.editResults(x => { x.binding.specDigest = 'f'.repeat(64); });
  assert.equal(proof(s, [ONE]).reason, 'SPEC_CHANGED');
  fs.writeFileSync(s.resultsFile, original);
  s.editResults(x => { delete x.binding; });
  assert.equal(proof(s, [ONE]).reason, 'BINDING_MISSING');
  fs.writeFileSync(s.resultsFile, original);
  fs.appendFileSync(s.copyFile('web'), '<!-- altered -->');
  const damaged = proof(s, [ONE]);
  assert.equal(damaged.reason, 'REPORT_TAMPERED');
  assert.equal(damaged.rows.some(x => x.verdict === 'VERIFIED'), false);
});

test('X07 AC1.3: wrong platform, mismatched TC, zero cases and unknown targets never become proof', t => {
  const s = scenarioFor(t);
  prepare(s, { ios: null });
  assert.equal(proof(s, [TWO]).status, 'BLOCKED');
  assert.equal(proof(s, ['AC-SHOP-888-88']).status, 'BLOCKED');
  assert.equal(proof(s, []).status, 'BLOCKED');
  const other = scenarioFor(t);
  prepare(other, { web: [{ name: ONE + ' / TC-SHOP-002 wrong test', status: 'passed' }, ...WEB_CASES.slice(1)] });
  assert.equal(proof(other, [ONE]).status, 'BLOCKED');
  const empty = scenarioFor(t);
  prepare(empty, { web: [] });
  assert.equal(proof(empty, [ONE]).status, 'BLOCKED');
});

test('X07 AC1.4: manual AC remains open without an independent receipt bound to this specific rule', t => {
  const s = scenarioFor(t).baseline();
  const result = proof(s, [HUMAN]);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.rows[0].verdict, 'MANUAL_REQUIRED');
  assert.equal(proof(s, [HUMAN], { readAttestation: () => ({ verdict: 'passed' }) }).status, 'BLOCKED');
  const receipt = { id: HUMAN, headSha: s.head(), specDigest: result.specDigest,
    environment: result.environment, verdict: 'passed', digest: 'c'.repeat(64), verifiedAt: new Date().toISOString() };
  assert.equal(proof(s, [HUMAN], { readAttestation: () => receipt }).status, 'PASS');
  assert.equal(proof(s, [HUMAN], { readAttestation: () => ({ ...receipt, id: ONE }) }).status, 'BLOCKED');
});

test('X07 AC1.5: QA receipt retains only the checked assertion summary and rejects malformed summaries', t => {
  const s = scenarioFor(t).baseline();
  const args = { baseBranch: 'main', branch: 'feature/demo', baseSha: HEAD_FOREIGN, headSha: s.head() };
  const assertions = { count: 1, digest: proof(s, [ONE]).digest, headSha: s.head() };
  assert.ok(!Object.hasOwn(buildQaVerificationReceipt(args), 'assertions'));
  const r = buildQaVerificationReceipt({ ...args, assertions: { ...assertions, text: 'PRIVATE-FIXTURE' } });
  assert.deepEqual(r.assertions, assertions);
  writeQaVerificationReceipt(s.config(), s.project.repo, s.project.repo, r);
  assert.deepEqual(readQaVerificationReceipt(s.config(), s.project.repo, s.project.repo).assertions, assertions);
  for (const patch of [{ count: 0 }, { digest: 'text' }, { headSha: HEAD_FOREIGN }]) {
    assert.throws(() => buildQaVerificationReceipt({ ...args, assertions: { ...assertions, ...patch } }));
  }
});

test('X07 AC1.7: a requested packaged artifact requires an independent observation of those exact tested bytes', t => {
  const s = scenarioFor(t).baseline();
  const bytes = Buffer.from('fixture build A');
  const expectedArtifact = sha256Hex(bytes);
  const local = proof(s, [ONE]);
  const locator = local.rows[0].observations[0];
  const receipt = { id: ONE, headSha: s.head(), specDigest: local.specDigest, environment: local.environment,
    platform: 'web', caseDigest: locator.caseDigest, reportDigest: locator.reportDigest, bytes };
  for (const patch of [{ bytes: Buffer.from('other build') }, { platform: 'ios' }, { headSha: HEAD_FOREIGN },
    { caseDigest: 'a'.repeat(64) }, { reportDigest: 'd'.repeat(64) }]) {
    const out = proof(s, [ONE], { expectedArtifact, readArtifact: () => ({ ...receipt, ...patch }) });
    assert.equal(out.status, 'BLOCKED');
  }
  assert.equal(proof(s, [ONE], { expectedArtifact }).status, 'BLOCKED');
  const ok = proof(s, [ONE], { expectedArtifact, readArtifact: () => receipt });
  assert.equal(ok.status, 'PASS');
  assert.equal(ok.artifactDigest, expectedArtifact);
  assert.notEqual(ok.digest, local.digest);
  assert.doesNotMatch(JSON.stringify(ok), /fixture build/);
});

test('X07 AC1.6: task inspection rehashes the latest test logs, masks free text and keeps task state unchanged', t => {
  const api = require('../../agent-runner/agent-task');
  const { startInput } = require('../../agent-runner/__tests__/agent-task.helpers');
  const s = scenarioFor(t).baseline();
  const ctx = api.runtimeContext(s.project.repo);
  const taskId = 'inspect-proof';
  api.createTask(startInput(ctx, { taskId, taskType: 'mutation', phase: 'qa', worktree: s.project.repo, branch: 'main',
    acceptanceCriteria: ['PRIVATE-FIXTURE ' + ONE], goal: 'PRIVATE-FIXTURE' }));
  const log = path.join(ctx.runsRoot, taskId, 'evidence/scope.log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const command = 'node --test example.test.js';
  const decision = { version: 1, mode: 'targeted', impact_paths: ['example.test.js'], commands: [command],
    not_run: [], reason: 'fixture' };
  function checkpoint(text) {
    fs.writeFileSync(log, text);
    const result = { version: 1, head_sha: s.head(), environment: 'node', dependencies: 'builtins',
      checks: [{ command, exit_code: 0, evidence: 'evidence/scope.log sha256=' + sha256Hex(text) }] };
    api.checkpointTask({ ...ctx, taskId, stepId: 'S1', status: 'running', nextAction: 'inspect',
      evidence: ['TEST_SCOPE_DECISION=' + JSON.stringify(decision), 'TEST_SCOPE_RESULT=' + JSON.stringify(result)] });
  }
  function inspect() {
    const before = snapshot(s.project.root);
    const result = spawnSync(process.execPath, [require.resolve('../../agent-runner/agent-task'),
      'inspect', '--task', taskId, '--evidence', '--json'], { cwd: s.project.repo, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(snapshot(s.project.root), before);
    assert.doesNotMatch(result.stdout, /PRIVATE-FIXTURE/);
    const out = JSON.parse(result.stdout);
    assert.equal(out.authorized, false);
    assert.equal(out.acceptance, 'UNVERIFIED');
    return out.evidence;
  }
  assert.equal(inspect().status, 'BLOCKED');
  checkpoint('ℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0\n');
  assert.equal(inspect().status, 'BLOCKED');
  checkpoint('✔ sample\nℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ skipped 0\n');
  const passed = inspect();
  assert.equal(passed.status, 'PASS', JSON.stringify(passed));
  assert.equal(passed.rows[0].id, ONE);
  assert.equal(passed.logs.length, 1);
  fs.appendFileSync(log, 'PRIVATE-FIXTURE');
  assert.equal(inspect().status, 'BLOCKED');
});
