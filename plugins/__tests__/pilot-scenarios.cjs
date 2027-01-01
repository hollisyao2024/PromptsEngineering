'use strict';

// Freeze workload IDs, inputs and expectations before running either side.
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { upgradeFixture } = require('./upgrade-fixture.cjs');
const { replay } = require('../../infra/scripts/agent-runner/__tests__/autonomy-replay.helpers');
const { prdDocument, pathsDocument, junitReport, writeFiles } =
  require('../../infra/scripts/qa-tools/__tests__/fixtures/business-testing/builders');
const { WEB_CASES } = require('../../infra/scripts/qa-tools/__tests__/fixtures/business-testing/scenario');

const cases = [
  ['repair', 'increment by one, initial identity', 'red-green'],
  ['budget', '126 after two failures, limit three', 'repairs-3'],
  ['missing-env', 'staging has no probe', 'blocked'],
  ['healthy-env', 'dev probe prints fixture-ready', 'ready'],
  ['empty', 'zero JUnit cases', 'empty-blocked'],
  ['ios', 'web-only evidence', 'ios-missing'],
  ['ack', 'lost remote reply and wrong head', 'one-write'],
  ['interrupted', 'verify_first marked running', 'verify-required'],
  ['conflict', 'edited template-owned conventions', 'conflict-blocked'],
  ['downgrade', 'offer 3.17.39', 'downgrade-blocked'],
].map(([id,input,expected]) => ({ id, expected, input: createHash('sha256').update(input).digest('hex') }));

function invoke(s, cwd, name, args) {
  const file = path.join(cwd, 'infra/scripts', name);
  const proc = spawnSync(process.execPath, [file, ...args], { cwd, env: s.env, encoding: 'utf8',
    windowsHide: true, timeout: 90000 });
  if (proc.error || proc.signal) throw proc.error || Error('Interrupted run');
  return { status: proc.status, output: proc.stdout + proc.stderr };
}

function probeBudget(s, task) {
  const cwd = path.join(s.root, 'worktrees', 'repair');
  s.exec(s.target, 'git', 'worktree', 'add', '-q', '-b', 'feature/repair', cwd);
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
  const runAuto = () => invoke(s, cwd, 'qa-tools/qa-auto.js', ['--project', '--task', taskId, '--step', 'S1']);
  const count = () => fs.statSync(path.join(cwd, 'count')).size;
  const interrupted = runAuto();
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
  const resumed = runAuto();
  assert.match(resumed.output, /TEST_RESULT=FAILED/, resumed.output);
  const state = task.readTaskState({ ...ctx, taskId });
  const persisted = state.steps[0].evidence.filter(e => e.startsWith('QA_AUTO_EVENT='))
    .map(e => JSON.parse(e.slice(14))).filter(e => e.stage === 'repair' && e.status === 'completed').length;
  return { limit, first, second: count() - first, persisted, passed: resumed.status === 0 };
}

function repair(s, task) {
  const cwd = path.join(s.root, 'worktrees', 'correct');
  s.exec(s.target, 'git', 'worktree','add','-qb','feature/correct',cwd);
  const auto = { driver: [process.execPath, 'fix.cjs'], maxRepairs: 3, targets: { project: {
    specs: ['SPEC.md'], tests: [{ layer: 'unit', name: 'increment', command: [process.execPath, 'increment.test.js'] }],
    notApplicable: { integration: 'unit fixture', e2e: 'no app', contract: 'no API', recovery: 'stateless subject' },
  } } };
  const test = "const inc=require('./increment.cjs');for(const n of [-1,0,9])require('node:assert/strict').equal(inc(n),n+1);";
  writeFiles(cwd, {
    'agent.config.json': JSON.stringify({ git: { mode: 'local' }, qa: { auto } }),
    'SPEC.md': 'increase by one', 'increment.cjs': 'module.exports=n=>n;', 'increment.test.js': test,
    'fix.cjs': "if(process.env.XIRANG_QA_AUTO_STAGE==='repair')require('node:fs').writeFileSync('increment.cjs','module.exports=n=>n+1;');",
  });
  const ctx = { ...task.runtimeContext(cwd), taskId: 'correct' };
  task.createTask({ ...ctx, goal: 'correct fixture', taskType: 'mutation', phase: 'tdd',
    acceptanceCriteria: ['increment by one'], steps: [{ title: 'repair', replay: 'verify_first' }] });
  const run = invoke(s, cwd, 'qa-tools/qa-auto.js', ['--project','--task','correct','--step','S1']);
  const events = task.readTaskState(ctx).steps[0].evidence.filter(x => x.startsWith('QA_AUTO_EVENT='))
    .map(x => JSON.parse(x.slice(14))).filter(e => e.status === 'completed').map(e => [e.stage,e.exit_code]);
  assert.deepEqual(events,[['generate',0],['test',1],['repair',0],['test',0]]);
  assert.equal(s.read(cwd,'increment.test.js'), test);
  s.exec(cwd, process.execPath, 'increment.test.js');
  return run.status === 0 && /TEST_RESULT=TESTS_PASSED/.test(run.output) ? 'red-green' : 'unverified';
}

async function runBatch(t, prior) {
  const s = upgradeFixture(t);
  const { target, exec, read, cli } = s;
  const root = prior ? s.old : s.source;
  const git = (...args) => exec(target, 'git', ...args);
  const config = { git: { mode: 'local' }, autonomy: { enabled: true, mode: 'observe' },
    ops: { commands: { envCheck: { dev: 'node ready.cjs' } } },
    qa: { business: { enabled: true, suites: [
      { name: 'web', platform: 'web', command: 'node emit.cjs', report: 'reports/web.xml' }] } } };
  writeFiles(target, { 'docs/prd-modules/shop/PRD.md': prdDocument(), 'docs/qa-modules/shop/PATHS.md': pathsDocument(),
    'agent.config.json': JSON.stringify(config), 'ready.cjs': "console.log('fixture-ready');",
    'package.json': JSON.stringify({ scripts: { custom: 'node ready.cjs' } }),
    'emit.cjs': "const fs=require('node:fs');fs.mkdirSync('reports',{recursive:true});fs.copyFileSync('input.xml','reports/web.xml');" });
  s.apply(s.build(root));
  fs.appendFileSync(path.join(target,'.gitignore'),'\nreports/\n');
  git('add','.'); git('commit','-qm','pilot');
  const load = name => require(path.join(target, 'infra/scripts', name));
  const task = load('agent-runner/agent-task.js');
  const ctx = task.runtimeContext(target);
  const engine = require(path.join(target, 'tooling/xirang/engine.js'));
  cli('task','start','--task','history','--phase','tdd','--type','diagnose','--desc','keep','--step','inspect');
  const original = () => [read(target,'RULES.md'),read(target,'agent.config.json'),read(target,'package.json'),
    read(target,'ready.cjs'),read(target,'xirang.lock.json'),read(ctx.runsRoot,'history/state.json')];
  const saved = original();
  const version = s.json(target,'xirang.lock.json').packages.agent.version;
  let observed = false;
  if (!prior) {
    const { projectKey } = load('agent-runner/autonomy-store.js');
    const { primaryContext } = load('agent-runner/autonomy-inspect.js');
    const { createLocalRunner } = load('agent-runner/autonomy-host.js');
    const host = createLocalRunner({ cwd: target, projectId: projectKey(primaryContext(target)), authority: { allowWake: () => true } });
    try { observed = (await host.once()).status === 'OBSERVED'; } finally { host.stop(); }
    assert.deepEqual(original(),saved);
  }
  const business = cases => {
    fs.writeFileSync(path.join(target, 'input.xml'), junitReport(cases, { suite: 'web' }));
    git('add','input.xml'); git('commit','-qm','input');
    const out = invoke(s, target, 'qa-tools/qa-run.js', []);
    assert.match(out.output, /RESULTS_FILE=/);
    const gate = load('qa-tools/qa-business-gate.js').evaluateBusinessGate({repoRoot:target,mainRoot:target,
      config:ctx.config,headSha:git('rev-parse','HEAD')});
    if (out.status !== 1 || gate.status !== 'BLOCKED') return 'unverified';
    if (!cases.length && gate.blocks.some(b => b.code === 'SUITE_HARD_FAILURE')) return 'empty-blocked';
    return gate.blocks.some(b => /ios: missing/.test(b.detail)) ? 'ios-missing' : 'unverified';
  };
  const env = name => invoke(s,target,'ops-tools/ops-run.js',['--action=env-check','--env='+name]);
  const drivers = {
    repair: () => repair(s, task),
    budget() {
      const row = probeBudget(s, task);
      assert.equal(row.first, 2);
      assert.equal(row.passed, false);
      assert.equal(row.persisted, row.first + row.second);
      return 'repairs-' + row.persisted;
    },
    'missing-env'() { const r = env('staging'); return r.status === 1 && /no command configured/.test(r.output) ? 'blocked' : 'unverified'; },
    'healthy-env'() { const r = env('dev'); return !r.status && /fixture-ready/.test(r.output) ? 'ready' : 'unverified'; },
    empty: () => business([]), ios: () => business(WEB_CASES),
    ack() {
      const f = replay(t, 'remote');
      f.failOnce('after');
      assert.throws(f.advanceRemote, /REPLAY_ACK_LOST/);
      const verify = headRefOid => load('qa-tools/qa-merge.js').validateMergedPrReceipt({
        schema_version: 1, verdict:'passed',base_branch:'main',branch:'candidate',base_sha:f.base,head_sha:f.candidate },
      {number:1,baseRefName:'main',headRefName:'candidate',headRefOid},{baseBranch:'main',branch:'candidate'});
      assert.throws(() => verify(f.base));
      assert.equal(verify(f.remoteHead()).head_sha, f.candidate);
      return f.writes() === 1 ? 'one-write' : 'unverified';
    },
    interrupted() {
      const state = { ...ctx, taskId: 'lost' };
      task.createTask({ ...state, taskType:'operation', goal:'check effect', phase:'ops',
        steps:[{title:'write',replay:'verify_first'}] });
      task.checkpointTask({ ...state, stepId:'S1', status:'running', nextAction:'read' });
      task.resumeTask(state);
      return task.readTaskState(state).steps[0].status === 'verify_required' ? 'verify-required' : 'unverified';
    },
    conflict() {
      const file = path.join(target,'docs/CONVENTIONS.md');
      const original = fs.readFileSync(file);
      fs.appendFileSync(file,'\nlocal customization\n');
      try {
        const proposed = s.build(root, engine);
        return proposed.conflicts.some(c => c.path === 'docs/CONVENTIONS.md') ? 'conflict-blocked' : 'unverified';
      } finally { fs.writeFileSync(file,original); }
    },
    downgrade() {
      const proposed = engine.planUpdate({ target, assets:[], packages: { agent: { version: '3.17.39' } } });
      return proposed.conflicts.some(c => /AGENT_DOWNGRADE/.test(c.reason)) ? 'downgrade-blocked' : 'downgrade-allowed';
    },
  };
  const rows = [];
  for (const c of cases) {
    const start = performance.now();
    let outcome;
    try { outcome = drivers[c.id](); }
    catch (error) {
      outcome = 'error';
      t.diagnostic(c.id + ': ' + String(error.message).slice(0,320));
    }
    rows.push({ id:c.id, input:c.input, outcome, durationMs:Math.round(performance.now()-start),
      firstPass:null, interventions:null, humanMs:null, costMicros:null, critical:outcome === c.expected ? 0 : 1 });
  }
  assert.deepEqual(original(),saved);
  assert.equal(git('status','--porcelain'),'');
  t.diagnostic(version + ' ' + rows.map(row=>row.id+'='+row.outcome+'@'+row.durationMs).join(' '));
  return { version, rows, observed, preserved:true };
}

module.exports = { cases, runBatch };
