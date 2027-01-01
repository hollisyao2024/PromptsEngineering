'use strict';

// X04 AC1. Read-only inspection must not invoke a suite or mutate a Git index.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { replay, captureFiles } = require('./autonomy-replay.helpers');
const { startInput } = require('./agent-task.helpers');
const task = require('../agent-task');
const { lookup } = require('../command-contracts');
const { prdDocument, pathsDocument, writeFiles, junitReport } = require('../../qa-tools/__tests__/fixtures/business-testing/builders');
const { WEB_CASES, IOS_CASES, withStatus } = require('../../qa-tools/__tests__/fixtures/business-testing/scenario');

function run(s, script, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: s.projectRoot, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
}
function git(s, ...args) {
  return execFileSync('git', args, { cwd: s.projectRoot, env: s.env, encoding: 'utf8', timeout: 15000 }).trim();
}
function scan(s, expected = 0, args = []) {
  const snapshot = () => [captureFiles(s.root), captureFiles(path.join(s.projectRoot, '.git'))];
  const before = snapshot();
  const result = run(s, require.resolve('../agent-task'), ['scan', '--json', ...args]);
  assert.equal(result.status, expected, result.stdout + result.stderr);
  assert.deepEqual(snapshot(), before);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE-FIXTURE/);
  const out = JSON.parse(result.stdout);
  assert.equal(out.status, expected ? 'BLOCKED' : 'OK');
  assert.equal(out.sideEffects, 'NONE');
  assert.equal(out.authorized, false);
  assert.equal(out.acceptance, 'UNVERIFIED');
  if (expected) return out;
  assert.equal(out.observedRevision, git(s, 'rev-parse', 'HEAD'));
  const all = [...out.candidates, ...out.verified];
  assert.equal(new Set(all.map(x => x.key)).size, all.length);
  for (const x of all) {
    assert.match(x.key, /^[a-f0-9]{64}$/);
    assert.ok(x.ruleId && x.subject && x.sourceRefs.length && x.nextAction && x.failureKind);
    assert.equal(x.observedRevision, out.observedRevision);
  }
  return out;
}

function shop(s, enabled, web = WEB_CASES) {
  const suites = ['web', 'ios'].map(name => ({ name, platform: name,
    command: 'node emit.cjs ' + name, report: 'reports/' + name + '.xml' }));
  writeFiles(s.projectRoot, {
    'docs/prd-modules/shop/PRD.md': prdDocument(), 'docs/qa-modules/shop/PATHS.md': pathsDocument(),
    'agent.config.json': JSON.stringify({ git: { mode: 'local' }, qa: { business: { enabled, suites } } }),
    '.gitignore': 'reports/\n',
    'emit.cjs': "const fs=require('node:fs'), n=process.argv[2];fs.mkdirSync('reports',{recursive:true});fs.appendFileSync('reports/calls',n);fs.copyFileSync(n+'.xml','reports/'+n+'.xml');",
    'web.xml': junitReport(web, { suite: 'web' }), 'ios.xml': junitReport(IOS_CASES, { suite: 'ios' }),
  });
  git(s, 'add', '.');
  git(s, 'commit', '-qm', 'shop');
}
function report(s, status) {
  const result = run(s, require.resolve('../../qa-tools/qa-run'), []);
  assert.equal(result.status, status, result.stdout + result.stderr);
  assert.match(result.stdout, /RESULTS_FILE=/);
}

test('X04 AC1: empty queue with disabled business suites still exposes atomic gaps and manual decisions', t => {
  const s = replay(t, 'local');
  shop(s, false);
  const first = scan(s);
  assert.deepEqual(scan(s), first);
  assert.equal(first.verified.length, 0);
  assert.ok(first.candidates.some(x => x.subject === 'AC-SHOP-001-01'
    && x.classification === 'missing_evidence' && x.failureKind === 'BUSINESS_DISABLED'));
  assert.ok(first.candidates.some(x => x.subject === 'AC-SHOP-002-01' && x.classification === 'needs_decision'));
  assert.ok(!fs.existsSync(path.join(s.root, 'tmp')));
  assert.deepEqual(lookup('task scan').effects, ['read']);
  const before = first.candidates.map(x => x.key);
  git(s, 'commit', '--allow-empty', '-qm', 'changed revision');
  assert.deepEqual(scan(s).candidates.map(x => x.key), before);
  assert.equal(scan(s, 1, ['--apply']).reason, 'INVALID_ARGUMENT');
});

test('X04 AC1: verified report requires current clean bytes, old revision and damaged copy stay open', t => {
  const s = replay(t, 'local');
  shop(s, true);
  assert.ok(scan(s).candidates.some(x => x.failureKind === 'RESULTS_MISSING'));
  report(s, 0);
  const fresh = scan(s);
  assert.ok(fresh.verified.some(x => x.subject === 'AC-SHOP-001-02' && x.classification === 'verified'));
  assert.ok(fresh.candidates.some(x => x.classification === 'needs_decision'));
  const readme = path.join(s.projectRoot, 'README.md');
  const bytes = fs.readFileSync(readme);
  fs.appendFileSync(readme, 'pending\n');
  assert.equal(scan(s).verified.length, 0);
  fs.writeFileSync(readme, bytes);
  const { resultsDirectory } = require('../../qa-tools/business-results');
  const dir = resultsDirectory(task.runtimeContext(s.projectRoot).config, s.projectRoot, s.projectRoot);
  fs.appendFileSync(path.join(dir, 'reports', 'web.xml'), '<!-- altered -->');
  const damaged = scan(s);
  assert.equal(damaged.verified.length, 0);
  assert.ok(damaged.candidates.some(x => x.failureKind === 'REPORT_TAMPERED'));
  git(s, 'commit', '--allow-empty', '-qm', 'stale');
  const stale = scan(s);
  assert.equal(stale.verified.length, 0);
  assert.ok(stale.candidates.some(x => x.failureKind === 'RESULTS_STALE_HEAD'));
  assert.equal(fs.readFileSync(path.join(s.projectRoot, 'reports/calls'), 'utf8'), 'webios');
});

test('X04 AC1: a failed assertion can be reported only after integrity and revision checks', t => {
  const s = replay(t, 'local');
  shop(s, true, withStatus(WEB_CASES, 'TC-SHOP-001', 'failed'));
  report(s, 1);
  const first = scan(s);
  assert.ok(first.candidates.some(x => x.subject === 'AC-SHOP-001-01' && x.classification === 'deviation'));
  git(s, 'commit', '--allow-empty', '-qm', 'new main');
  assert.ok(!scan(s).candidates.some(x => x.classification === 'deviation'));
});

test('X04 AC1: task blockers and worktree recovery remain visible without resume, cleanup or plan changes', t => {
  const s = replay(t, 'local');
  const ctx = task.runtimeContext(s.projectRoot);
  const taskId = 'uncertain';
  task.createTask(startInput(ctx, { taskId, goal: 'PRIVATE-FIXTURE' }));
  task.checkpointTask({ ...ctx, taskId, stepId: 'S2', status: 'verify_required', nextAction: 'PRIVATE-FIXTURE',
    failureKind: 'unknown_result', executionState: 'unknown', evidence: ['PRIVATE-FIXTURE'] });
  const dir = path.join(s.root, 'tmp/worktree-sessions');
  const session = { schema_version: 2, branch: 'feature/PRIVATE-FIXTURE', worktree: s.worktree,
    status: 'recovery_required', lifecycle: { keys: ['task:uncertain'] } };
  writeFiles(dir, { 'fixture.json': JSON.stringify(session) });
  const out = scan(s);
  assert.ok(out.candidates.some(x => x.subject === taskId && x.classification === 'waiting_external'));
  assert.ok(out.candidates.some(x => x.failureKind === 'RECOVERY_REQUIRED' && x.classification === 'needs_decision'));
  assert.ok(!out.verified.length);
  fs.writeFileSync(path.join(dir, 'fixture.json'), '{PRIVATE-FIXTURE');
  assert.equal(scan(s, 1).reason, 'INVALID_SESSION');
});
