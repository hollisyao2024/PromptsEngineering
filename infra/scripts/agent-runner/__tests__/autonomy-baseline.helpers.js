'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const task = require('../agent-task');
const remote = require('../task-remote');
const { lookup } = require('../command-contracts');
const { createGitRunner } = require('../../ops-tools/deploy-guard-git');
const { validateMergedPrReceipt } = require('../../qa-tools/qa-merge');
const { evaluateBusinessGate } = require('../../qa-tools/qa-business-gate');
const { WEB_CASES } = require('../../qa-tools/__tests__/fixtures/business-testing/scenario');
const { prdDocument, pathsDocument, junitReport, writeFiles } =
  require('../../qa-tools/__tests__/fixtures/business-testing/builders');

function git(s, ...args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd: s.projectRoot, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 20000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function cli(s, cwd, name, args) {
  const script = require.resolve('../../qa-tools/' + name);
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 90000,
  });
  if (result.error) throw result.error;
  if (result.signal) throw Error(name + ' stopped by ' + result.signal);
  return { status: result.status, output: result.stdout + result.stderr };
}

function probeBusiness(s) {
  const repo = s.projectRoot;
  const suites = [{ name: 'web', platform: 'web', command: 'node emit.cjs', report: 'reports/web.xml' }];
  writeFiles(repo, {
    'docs/prd-modules/shop/PRD.md': prdDocument(),
    'docs/qa-modules/shop/PATHS.md': pathsDocument(),
    'agent.config.json': JSON.stringify({ git: { mode: 'local' }, qa: { business: { enabled: true, suites } } }),
    '.gitignore': 'reports/\n',
    'emit.cjs': "const fs=require('node:fs');fs.mkdirSync('reports',{recursive:true});fs.copyFileSync('input.xml','reports/web.xml');",
  });
  const ctx = task.runtimeContext(repo);
  const active = task.listTaskStates(ctx).length;
  function measure(cases, label) {
    fs.writeFileSync(path.join(repo, 'input.xml'), junitReport(cases, { suite: 'web' }));
    git(s, 'add', '.');
    git(s, 'commit', '-qm', label);
    const headSha = git(s, 'rev-parse', 'HEAD');
    const run = cli(s, repo, 'qa-run', []);
    assert.match(run.output, /RESULTS_FILE=/, run.output);
    assert.ok(fs.existsSync(path.join(repo, 'reports/web.xml')), run.output);
    const result = evaluateBusinessGate({ repoRoot: repo, mainRoot: repo, config: ctx.config, headSha });
    return { status: result.status, codes: [...new Set(result.blocks.map(b => b.code))],
      missingIos: result.blocks.some(b => /ios: missing/.test(b.detail)), cases: cases.length, exit: run.status };
  }
  return { active, empty: measure([], 'no tests'), webOnly: measure(WEB_CASES, 'web only') };
}

function probeScope(s) {
  const run = cli(s, s.projectRoot, 'qa-auto', ['--project']);
  assert.equal(run.status, 0, run.output);
  // A simulated report about an older value. Compare against the actual tracked
  // main value without modifying the project or asserting a real fix.
  const oracle = value => value.trim() === 'initial' ? 'pass' : 'fail';
  const observed = ['previous value', git(s, 'show', 'main:README.md')].map(oracle);
  const action = lookup('qa merge');
  return { driver: /^STATUS=(\w+)/m.exec(run.output)?.[1],
    verdict: /^QA_VERDICT=(\w+)/m.exec(run.output)?.[1] || null,
    observed, approved: action.authorized, revocation: 'simulated: inventory only, no live grant' };
}

function probeRecovery(s) {
  s.failOnce('after');
  let fault;
  try { s.advanceRemote(); } catch (error) {
    if (error.code !== 'REPLAY_ACK_LOST') throw error;
    fault = error.code;
  }
  const observed = s.remoteHead();
  const receipt = { schema_version: 1, verdict: 'passed', base_branch: 'main', branch: 'candidate',
    base_sha: s.base, head_sha: s.candidate };
  const verify = headRefOid => validateMergedPrReceipt(receipt,
    { number: 1, baseRefName: 'main', headRefName: 'candidate', headRefOid },
    { baseBranch: 'main', branch: 'candidate' });
  return { fault, observed, receipt: verify(observed).head_sha, stale: () => verify(s.base) };
}

function probeClaims(s) {
  const other = path.join(s.root, 'second');
  git(s, 'clone', '-q', '--no-hardlinks', s.bare, other);
  const cfg = { enabled: true, remote: 'origin', mode: 'enforce', ttlSeconds: 3600, retry: { delaysMs: [] } };
  const actor = (cwd, name) => ({
    git: createGitRunner({ repoRoot: cwd, cwd, env: s.env }),
    cfg, taskId: 'replay', identity: { machineId: 'machine-' + name, host: name, user: 'fixture' },
  });
  const a = actor(s.projectRoot, 'aaaa');
  const b = actor(other, 'bbbb');
  const first = remote.registerTaskStart({ ...a, now: s.now() });
  const second = remote.registerTaskStart({ ...b, now: s.now() });
  s.advance(1000);
  // Explicit takeover in this local test is a fault input, never a recovery policy.
  const takeover = remote.takeoverTask({ ...b, reason: 'simulation', force: true, now: s.now() });
  const lost = remote.assertRemoteHolder({ ...a, binding: remote.remoteBindingOf(first, cfg), now: s.now() });
  return { first: first.status, second: second.status, blocked: second.blocked,
    takeover: takeover.status, lost: lost.status, stopped: lost.blocked };
}

function probeBudget(s) {
  const cwd = path.join(s.root, 'worktrees', 'repair');
  git(s, 'worktree', 'add', '-q', '-b', 'feature/repair', cwd);
  const limit = 3;
  const auto = { driver: [process.execPath, 'driver.cjs'], maxRepairs: limit, targets: { project: {
    specs: ['SPEC.md'], tests: [{ layer: 'unit', name: 'value', command: [process.execPath, 'probe.test.js'] }],
    notApplicable: { integration: 'unit fixture', e2e: 'no app', contract: 'no API', recovery: 'stateless subject' },
  } } };
  // The driver counts real invocations. After repair two the environment fails
  // once (126). Removing that fault must not reset the same task's budget.
  writeFiles(cwd, {
    'agent.config.json': JSON.stringify({ git: { mode: 'local' }, qa: { auto } }),
    'SPEC.md': 'value must equal two',
    'driver.cjs': "if(process.env.XIRANG_QA_AUTO_STAGE==='repair')require('node:fs').appendFileSync('count','x');",
    'probe.test.js': "const fs=require('node:fs');const n=fs.existsSync('count')?fs.statSync('count').size:0;process.exit(n===2&&fs.existsSync('fault')?126:1);",
    fault: 'controlled interruption',
  });
  const ctx = task.runtimeContext(cwd);
  ctx.worktree = path.resolve(ctx.worktree);
  const taskId = 'repair';
  task.createTask({ ...ctx, taskId, goal: 'fixture', taskType: 'mutation', phase: 'tdd',
    acceptanceCriteria: ['value=2'], steps: [{ title: 'repair', replay: 'verify_first' }] });
  const invoke = () => cli(s, cwd, 'qa-auto', ['--project', '--task', taskId, '--step', 'S1']);
  const count = () => fs.statSync(path.join(cwd, 'count')).size;
  const interrupted = invoke();
  assert.match(interrupted.output, /TEST_RESULT=BLOCKED/, interrupted.output);
  assert.match(interrupted.output, /COMMAND=test\|value\|126\|/);
  const first = count();
  const stopped = task.readTaskState({ ...ctx, taskId }).steps[0];
  assert.equal(stopped.status, 'blocked');
  assert.equal(stopped.failures?.length || 0, 0, 'known exit, no structured unknown result');
  fs.unlinkSync(path.join(cwd, 'fault'));
  assert.ok(!fs.existsSync(path.join(cwd, 'fault')));
  // Normal exit 126 has a completed event, not an unresolved structured failure.
  task.checkpointTask({ ...ctx, taskId, stepId: 'S1', status: 'running',
    evidence: ['test exit 126 verified and fixture fault removed'], nextAction: 'repeat same scope' });
  const resumed = invoke();
  assert.match(resumed.output, /TEST_RESULT=FAILED/, resumed.output);
  const state = task.readTaskState({ ...ctx, taskId });
  const persisted = state.steps[0].evidence.filter(e => e.startsWith('QA_AUTO_EVENT='))
    .map(e => JSON.parse(e.slice(14))).filter(e => e.stage === 'repair' && e.status === 'completed').length;
  return { limit, first, second: count() - first, persisted, passed: resumed.status === 0 };
}

module.exports = { probeBusiness, probeRecovery, probeClaims, probeBudget, probeScope };
