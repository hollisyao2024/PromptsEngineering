'use strict';

// Independent acceptance windows for X11. The remote is always a disposable
// bare Git repository. The test never opens a real pull request.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { replay } = require('./autonomy-replay.helpers');
const task = require('../agent-task');

function setup(t, mode = 'remote') {
  const s = replay(t, mode);
  const cwd = s.projectRoot;
  const git = (args, dir = cwd) => execFileSync('git', args, {
    cwd: dir, env: s.env, stdio: 'pipe', windowsHide: true, timeout: 15000, encoding: 'utf8',
  }).trim();
  const ctx = { ...task.runtimeContext(cwd), taskId: 'private-task' };
  const branch = 'candidate';
  const baseBranch = 'main';
  git(['checkout', '-q', branch]);
  fs.writeFileSync(path.join(cwd, 'feature'), 'verified');
  git(['add', '.']);
  git(['commit', '-qm', 'candidate']);
  const head = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  task.createTask({ ...ctx, branch, goal: 'PRIVATE-GOAL', taskType: 'mutation', phase: 'qa',
    steps: [{ title: 'PRIVATE-STEP', replay: 'verify_first' }], acceptanceCriteria: ['PRIVATE-CRITERION'] });
  const point = fields => task.checkpointTask({ ...ctx, branch, stepId: 'S1', ...fields });
  point({ status: 'running', nextAction: 'deliver' });
  const state = () => task.readTaskState(ctx);
  const binding = { mode, head, tree, branch, baseBranch };
  const open = (authorize = () => true, idle = () => true) =>
    require('../../shared/delivery-ledger').openLedger(ctx, binding, authorize, idle);
  return { s, ctx, git, cwd, state, point, binding, head, tree, branch, baseBranch, open };
}

test('X11 AC1.1: verify feature and exact PR separately, including a lost acknowledgement', async t => {
  const p = setup(t);
  const { publishFeature } = require('../../shared/delivery-refs');
  const log = [];
  let pr = null;
  const options = { ...p.binding, git: p.git, find: async () => pr, push: () => {
    log.push('push');
    p.git(['push', 'origin', 'HEAD']);
    throw Error('lost push response');
  }, create: async () => {
    log.push('pr');
    pr = { number: 12, headRefOid: p.head, headRefName: p.branch, baseRefName: 'main' };
    throw Error('lost creation response');
  } };
  const first = await publishFeature(p.open(), options);
  assert.equal(first.pr.number, 12);
  await publishFeature(p.open(), options);
  assert.deepEqual(log, ['push', 'pr']);
  assert.deepEqual(p.state().delivery.events.map(e => e.status), ['INTENT','VERIFIED','INTENT','VERIFIED']);
  pr.headRefOid = p.s.base;
  await assert.rejects(publishFeature(p.open(), options), /DRIFT/);
  pr.headRefOid = p.head;
  pr.baseRefName = 'wrong';
  await assert.rejects(publishFeature(p.open(), options), /DRIFT/);
  assert.deepEqual(log, ['push', 'pr']);
});

test('X11 AC1.2: main already published, tag unknown, feature deleted. Only the missing tag may be sent', async t => {
  const p = setup(t);
  const { publishRefs } = require('../../shared/delivery-refs');
  const target = { sha: p.head, tree: p.tree, parent: p.s.base, tag: 'v1.2.3' };
  p.git(['tag', '-a', target.tag, '-m', 'local release']);
  p.git(['push', 'origin', 'HEAD:refs/heads/main']);
  p.git(['update-ref', '-d', 'refs/heads/candidate', p.s.candidate], p.s.bare);
  const writes = [];
  let offline = true;
  const git = args => {
    if (args[0] === 'ls-remote' && args.some(x => x.includes('refs/tags/')) && offline) throw Error('offline');
    if (args[0] === 'push') {
      writes.push(args.at(-1));
      p.git(args);
      throw Error('lost tag response');
    }
    return p.git(args);
  };
  const run = journal => publishRefs(journal, { ...p.binding, git, target });
  await assert.rejects(run(p.open()), /offline|UNKNOWN/);
  assert.deepEqual(writes, []);
  offline = false;
  await assert.rejects(run(p.open(() => false)), /DENIED/);
  assert.deepEqual(writes, []);
  await run(p.open());
  await run(p.open());
  assert.equal(writes.length, 1);
  assert.match(writes[0], /refs\/tags\/v1\.2\.3/);
  assert.equal(p.git(['rev-parse', 'v1.2.3^{}'], p.s.bare), p.head);
  assert.equal(p.s.remoteHead(), p.head);
  assert.equal(p.git(['ls-remote', 'origin', 'refs/heads/candidate']), '');
  t.diagnostic('recovery writes: main=0, tag=1, deletion=0, replay=0');
});

test('X11 AC1.2: never accept a changed tree, unexpected tag target, or a new feature head', async t => {
  const p = setup(t);
  const { publishRefs, removeFeature } = require('../../shared/delivery-refs');
  const target = { sha: p.head, tree: p.tree, parent: p.s.base, tag: 'v1.2.3' };
  p.git(['tag', target.tag]);
  p.git(['update-ref', 'refs/tags/v1.2.3', p.s.base], p.s.bare);
  const opts = { ...p.binding, git: p.git, target };
  await assert.rejects(publishRefs(p.open(), { ...opts, target: { ...target, tree: 'f'.repeat(40) } }), /DRIFT/);
  assert.equal(p.s.remoteHead(), p.s.base);
  p.git(['push','origin','HEAD:refs/heads/main']);
  await assert.rejects(publishRefs(p.open(), opts), /DRIFT/);
  await assert.rejects(removeFeature(p.open(), { ...opts, remove: () => assert.fail('new head must survive') }), /DRIFT/);
  assert.equal(p.git(['rev-parse', 'refs/heads/candidate'], p.s.bare), p.s.candidate);
  assert.equal(p.git(['rev-parse', 'refs/tags/v1.2.3'], p.s.bare), p.s.base);
});

test('X11 AC1.2: durable intent does not prove a write. Re-read PR number, fixed merge and its tree', async t => {
  const p = setup(t);
  const { recoverMerge, verifyMergedTree } = require('../../qa-tools/qa-recovery');
  const pr = { number: 8, headRefOid: p.head, headRefName: p.branch, baseRefName: 'main', baseRefOid: p.s.base };
  let merged;
  let calls = 0;
  const options = { ...p.binding, base: p.s.base, pr, findMerged: async () => merged,
    findOpen: async () => pr, merge: async () => { calls++; merged = { ...pr, mergeCommitSha: p.head }; throw Error('disconnect'); } };
  assert.equal((await recoverMerge(p.open(), options)).mergeCommitSha, p.head);
  await recoverMerge(p.open(), options);
  assert.equal(calls, 1);
  assert.doesNotThrow(() => verifyMergedTree(p.git, merged, p.tree));
  assert.throws(() => verifyMergedTree(p.git, merged, 'f'.repeat(40)), /DRIFT/);
  merged = { ...merged, number: 99 };
  await assert.rejects(recoverMerge(p.open(), options), /DRIFT/);
  assert.equal(calls, 1);
});

test('X11 AC1.2: unresolved write blocks completion and cannot be reissued while activity is unknown', async t => {
  const p = setup(t);
  let writes = 0;
  const run = j => j.perform('feature', { sha: p.head }, () => 'MISSING', () => { writes++; throw Error('uncertain'); });
  await assert.rejects(run(p.open()), /UNKNOWN/);
  assert.equal(p.state().steps[0].status, 'verify_required');
  assert.ok(task.completionBlockers(p.state()).includes('delivery'));
  p.point({ status: 'running', recoveryEvidence: 'remote state checked', nextAction: 'verify' });
  await assert.rejects(run(p.open(() => true, () => false)), /UNKNOWN/);
  assert.equal(writes, 1);
  assert.throws(() => require('../../shared/delivery-ledger').openLedger(p.ctx,
    { ...p.binding, head: p.s.base }, () => true), /DRIFT/);
});

test('X11 AC1.3: local fast-forward is recovered once, scoped guard and redacted export precede deletion', async t => {
  const p = setup(t, 'local');
  const { localForward } = require('../../qa-tools/qa-recovery');
  const { checkDelivery, exportSummary } = require('../../shared/delivery-ledger');
  const { evaluateCompletionGuard } = require('../../tdd-tools/tdd-completion-guard');
  const git = args => {
    assert.ok(!['push', 'fetch', 'ls-remote'].includes(args[0]));
    return p.git(args);
  };
  let writes = 0;
  p.git(['checkout','-q','main']);
  const run = () => localForward(p.open(), { ...p.binding, git, base: p.s.base, forward() {
    writes++;
    p.git(['merge','--ff-only',p.head]);
    throw Error('lost response');
  } });
  await run();
  await run();
  assert.equal(writes, 1);
  p.git(['branch', '-d', 'candidate']);
  const state = p.state();
  assert.equal(checkDelivery(state, p.ctx.config, git), true);
  assert.equal(checkDelivery(state, p.ctx.config, args => args[0] === 'rev-parse' ? p.s.base : git(args)), false);
  const base = { branch: 'main', baseBranch: 'main', localDelivery: true, lifecycleSessions: [] };
  assert.equal(evaluateCompletionGuard({ ...base, taskId: p.ctx.taskId, deliveryVerified: false }).ok, false);
  assert.equal(evaluateCompletionGuard({ ...base, taskId: p.ctx.taskId, deliveryVerified: true }).ok, true);
  assert.equal(evaluateCompletionGuard({ ...base, lifecycleSessions: [{ status: 'recovery_required', branch: 'other' }] }).ok, false);
  p.point({ status: 'done', acceptanceId: 'AC1', evidence: ['PRIVATE-EVIDENCE'] });
  const config = structuredClone(p.ctx.config);
  config.autonomy.evidence.retainDays = 0;
  const brief = exportSummary(p.state(), config, Date.now());
  assert.equal(brief.retained, false);
  assert.equal(brief.mode, 'local');
  assert.equal(brief.repositoryGuard, 'UNVERIFIED');
  assert.doesNotMatch(JSON.stringify(brief), /private|candidate|[\\/]repo/i);
  config.autonomy.evidence.retainDays = 2;
  const done = task.finishTask({ ...p.ctx, config, completionGuard: () => ({ ok: true }) });
  assert.equal(done.status, 'OK');
  assert.equal(done.deliverySummary.retained, true);
  assert.equal(done.deliverySummary.main, p.head);
  const folder = path.join(p.s.root, 'artifacts', 'delivery-summaries');
  const files = fs.readdirSync(folder);
  assert.equal(files.length, 1);
  const file = path.join(folder, files[0]);
  const contents = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(contents, /private|candidate|[\\/]repo/i);
  assert.deepEqual(JSON.parse(contents), done.deliverySummary);
  assert.ok(!fs.existsSync(path.join(p.ctx.runsRoot,p.ctx.taskId)));
});

test('X11 AC1.3: guard against drift and concurrent writers before the operation executes', async t => {
  const p = setup(t);
  const first = p.open();
  const second = p.open();
  let writes = 0;
  await first.perform('feature',{ sha:p.head }, () => 'MATCH', () => assert.fail());
  await assert.rejects(second.perform('feature',{ sha:p.head }, () => 'MISSING', () => { writes++; }), /CHANGED|DRIFT/);
  assert.equal(writes, 0);
});

test('X11 AC1.2: resume a prepared release without repeating merge or a successful delete. Finish rechecks every ref', async t => {
  const p = setup(t);
  const { publishRefs, removeFeature } = require('../../shared/delivery-refs');
  const { checkDelivery } = require('../../shared/delivery-ledger');
  const journal = p.open();
  const merge = { sha: p.head, base: p.s.base, pr: 7 };
  p.git(['push','origin','HEAD:refs/heads/main','HEAD:refs/heads/candidate']);
  await journal.perform('merge', merge, () => 'MATCH', () => assert.fail());
  journal.prepare({ sha: p.head, tree: p.tree, pr: 7 });
  assert.throws(() => p.open().prepare({ sha:p.head, tree:p.tree, pr:7 }), /UNKNOWN/);
  p.git(['checkout','-q','main']);
  p.git(['merge','--ff-only',p.head]);
  fs.writeFileSync(path.join(p.cwd,'VERSION'), 'v1.0.1');
  p.git(['add','VERSION']);
  p.git(['commit','-qm','release']);
  const target = { sha: p.git(['rev-parse','HEAD']), tree: p.git(['rev-parse','HEAD^{tree}']),
    parent: p.head, tag:'v1.0.1' };
  p.git(['tag','-a',target.tag,'-m','release']);
  journal.prepared(target);
  const opts = { ...p.binding, git:p.git, target };
  await publishRefs(p.open(), opts);
  assert.equal(p.s.remoteHead(), target.sha);
  let deletes = 0;
  const remove = () => {
    deletes++;
    p.git(['update-ref','-d','refs/heads/candidate',p.head], p.s.bare);
    throw Error('lost cleanup response');
  };
  await removeFeature(p.open(), { ...opts, remove });
  await removeFeature(p.open(), { ...opts, remove });
  assert.equal(deletes, 1);
  assert.equal(checkDelivery(p.state(), p.ctx.config, p.git), false, 'local branch still exists');
  p.git(['branch','-d','candidate']);
  assert.equal(checkDelivery(p.state(), p.ctx.config, p.git), true);
  p.git(['update-ref','refs/heads/candidate',p.s.base],p.s.bare);
  assert.equal(checkDelivery(p.state(), p.ctx.config, p.git), false, 'new remote branch must survive');
  await assert.rejects(removeFeature(p.open(), { ...opts, remove }), /DRIFT/);
  assert.equal(deletes, 1);
});

test('X11 AC1.1: GitHub query rejects incomplete or closed pull request history before a create', async () => {
  const { readPull } = require('../../shared/delivery-refs');
  const sha = '1'.repeat(40);
  const pr = { number: 42, head: { ref: 'a', sha }, state: 'open', base: { ref: 'main' } };
  const lookup = rows => readPull({ owner:'fixture', repo:'project', mode:'api',
    apiRequest: async (method, url) => { assert.equal(method,'GET'); assert.match(url,/state=all/); return rows; } }, 'a', sha);
  assert.equal((await lookup([pr])).number,42);
  assert.equal(await lookup([]),null);
  for (const invalid of [null, [{}], [pr,pr], [{ ...pr,state:'closed' }], Array(100).fill(pr)]) {
    await assert.rejects(lookup(invalid),/UNKNOWN|DRIFT/);
  }
});

test('X11 AC1.4: installed local consumer runs a real regression, QA, authorized fast-forward and scoped finish', t => {
  const { spawnSync } = require('node:child_process');
  const { buildAgentAssets } = require('../../../../tooling/xirang/template');
  const { planUpdate, applyPlan } = require('../../../../tooling/xirang/engine');
  const { designDoc, writeFiles, DIMENSIONS } = require('../../qa-tools/__tests__/qa-design.helpers');
  const { prdDocument, pathsDocument } = require('../../qa-tools/__tests__/fixtures/business-testing/builders');
  const s = replay(t, 'local');
  const target = s.projectRoot;
  const source = path.resolve(__dirname, '../../../..');
  function invoke(cwd, bin, args, expected = 0) {
    const out = spawnSync(bin, args, { cwd, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 90000 });
    assert.equal(out.status, expected, args[0] + ' ' + args[1] + '\n' + out.stdout.slice(-1900) + out.stderr.slice(-800));
    return out.stdout.trim();
  }
  const git = (cwd, ...args) => invoke(cwd, 'git', args);
  const cli = (cwd, ...args) => invoke(cwd, process.execPath, ['infra/scripts/agent-runner/agent-cli.js', ...args]);
  const config = { git: { mode: 'local' },
    autonomy: { enabled: true, mode: 'execute', actions: ['claim','commit','merge','cleanup'], targets: ['local'] },
    qa: { business: { enabled: true, suites: [{ name: 'unit', platform: 'node',
      command: 'node report.cjs', report: 'reports/unit.xml' }] }, design: { mode: 'enforce' } } };
  fs.writeFileSync(path.join(target,'agent.config.json'), JSON.stringify(config));
  const { assets, inputs, version } = buildAgentAssets(source, target);
  const plan = planUpdate({ target, assets, inputs, packages: { agent: { version } } });
  assert.equal(plan.conflicts.length, 0);
  applyPlan(plan, { runRoot: path.join(s.root, 'install') });
  const ac = 'AC-COUNT-001-01';
  const tc = 'TC-COUNT-001';
  const rule = 'RUL-COUNT-001';
  writeFiles(target, {
    'docs/prd-modules/count/PRD.md': prdDocument([{ id: ac, story: 'US-COUNT-001', platform: 'node', tc,
      given: 'a count', when: 'increment', then: 'one more' }], { intro: '# Count\n\n## AC\n' }),
    'docs/qa-modules/count/PATHS.md': pathsDocument({
      criterion: 'all-transitions', screens: [['SCR-COUNT-001','counter','node','integer']],
      states: [['STA-COUNT-001','SCR-COUNT-001','initial',''],['STA-COUNT-002','SCR-COUNT-001','incremented','']],
      transitions: [['TRN-COUNT-001','STA-COUNT-001','increment','integer','STA-COUNT-002',ac]],
      paths: [['PTH-COUNT-001','TRN-COUNT-001',tc,'one more']],
    }),
    'docs/qa-modules/count/QA.md': '# QA\n\n## Unit\n\nUS-COUNT-001 ' + tc + '\n',
    'docs/qa-modules/count/TEST-DESIGN.md': designDoc({
      rules: [[rule,'rule','increment by one',ac,'P0','example',tc]],
      advs: DIMENSIONS.map((d,i) => ['ADV-COUNT-00' + (i+1),rule,d,
        d === 'boundary' ? 'zero' : '不适用：无依赖的纯函数',d === 'boundary' ? 'one' : '-',d === 'boundary' ? tc : '-']),
    }),
    'docs/data/nfr-tracking.md': '| NFR | 指标 | 状态 |\n|---|---|---|\n| NFR-COUNT-001 | deterministic | 达标 |\n',
    'src/count.cjs': 'module.exports = n => n;\n',
    'count.test.cjs': "require('node:test')('AC-COUNT-001-01 TC-COUNT-001',() => {const inc = require('./src/count.cjs');for (const n of [0,1,7]) require('node:assert/strict').equal(inc(n), n+1);});\n",
    'report.cjs': "const fs=require('node:fs');fs.mkdirSync('reports',{recursive:true});const r=require('node:child_process').spawnSync(process.execPath,['--test','--test-reporter=junit','count.test.cjs']);if(r.error)throw r.error;fs.writeFileSync('reports/unit.xml',r.stdout);process.exitCode=r.status??1;\n",
  });
  fs.appendFileSync(path.join(target,'.gitignore'), '\nreports/\n');
  git(target,'add','.');
  git(target,'commit','-qm','consumer contract and failing example');
  const finding = JSON.parse(cli(target,'task','scan','--json')).candidates.find(row => row.subject === ac);
  assert.ok(finding, 'installed scan must locate the actual missing evidence');
  const claim = JSON.parse(cli(target,'task','claim','--candidate',finding.key,'--json'));
  assert.equal(claim.status, 'CLAIMED');
  const red = invoke(target,process.execPath,['--test','count.test.cjs'],1);
  assert.match(red,/ERR_ASSERTION/);
  cli(target,'task','checkpoint','--task',claim.taskId,'--step','S1','--status','done','--acceptance-id','AC1','--evidence','reproduced zero mismatch');
  cli(target,'task','finish','--task',claim.taskId);
  // A separate, explicitly authorized fixture mutation owns the repair.
  const id = 'repair-count';
  cli(target,'task','start','--task',id,'--phase','tdd','--desc','increment','--acceptance',ac,'--verify-step','delivery');
  const msg = cli(target,'worktree','new','--phase=tdd','--task',id);
  const wt = msg.match(/^NEXT_CWD=(.+)$/m)?.[1].trim();
  assert.ok(wt && path.dirname(path.resolve(wt)) === path.join(s.root,'worktrees'), msg);
  const ctx = { ...task.runtimeContext(wt), taskId: id };
  const point = evidence => task.checkpointTask({ ...ctx, stepId: 'S1', status: 'running', nextAction: 'verify', evidence });
  const command = 'node --test count.test.cjs';
  point(['TEST_SCOPE_DECISION=' + JSON.stringify({ version: 1, mode: 'targeted', impact_paths: ['src/count.cjs'],
    commands: [command], not_run: [], reason: 'single pure function' })]);
  fs.writeFileSync(path.join(wt, 'src/count.cjs'), 'module.exports = n => n + 1;\n');
  const testResult = task.executeTaskCommand({ ...ctx, name:'count', command:command.split(' '), env:s.env });
  assert.equal(testResult.exitCode, 0, testResult.summary);
  git(wt,'add','src/count.cjs');
  git(wt,'commit','-qm','increment once');
  const head = git(wt,'rev-parse','HEAD');
  const base = git(target,'rev-parse','HEAD');
  function host(kind, args) {
    const driver = [
      "const assert=require('node:assert/strict');const cwd=process.cwd();",
      "const policy=require('./infra/scripts/shared/autonomy-policy');",
      "const taskId='repair-count',kind=" + JSON.stringify(kind) + ",args=" + JSON.stringify(args) + ";",
      "const pinned=" + JSON.stringify([base,head]) + ";process.argv=['node','entry',...args];",
      "function readScopes(){const p=policy.planAction({taskId,kind,cwd,args});",
      "assert.equal(p.revision,pinned[1]);assert.ok(pinned.includes(p.baseRevision));",
      "const scope={projectId:p.projectId,stepId:'S1',taskId,intentId:p.intentId,actions:['commit','merge','cleanup'],targets:['local'],expiresAt:Date.now()+60000,budget:{maxConcurrent:1,maxTasks:1,maxMinutes:5,maxCostMicros:0,maxCalls:0}};",
      "return {user:scope,task:scope,host:{...scope,isolated:true}}}",
      "require(kind==='push'?'./infra/scripts/tdd-tools/tdd-push':'./infra/scripts/qa-tools/qa-merge').main({taskId,readScopes});",
    ].join('');
    return invoke(wt,process.execPath,['-e',driver]);
  }
  assert.match(host('push',['--base','main']), /PUSH_STATUS=LOCAL_ONLY/);
  point(['TEST_SCOPE_RESULT=' + JSON.stringify({ version: 1, head_sha: head, environment: 'node', dependencies: 'builtins',
    checks:[{ command, exit_code: 0, evidence: 'evidence/count.log sha256=' + testResult.logSha256 }] })]);
  task.transitionTaskPhase({ ...ctx, phase:'qa', evidence:['TDD passed'] });
  cli(wt,'qa','run');
  const proof = cli(wt,'qa','verify','--module','count');
  assert.match(proof,/QA_VERDICT=PASS\b/);
  assert.match(proof,/AUTONOMY_EVIDENCE=PASS/,proof);
  assert.match(host('merge',[]),/MERGE_STATUS=MERGED/);
  assert.equal(git(target,'rev-parse','HEAD'),head);
  cli(target,'worktree','audit','--apply');
  assert.equal(fs.existsSync(wt), false);
  cli(target,'task','checkpoint','--task',id,'--step','S1','--status','done','--acceptance-id','AC1','--evidence','test, QA and local ref confirmed');
  const end = cli(target,'task','finish','--task',id);
  assert.match(end, /STATUS=OK/);
  assert.match(end, /DELIVERY_SUMMARY=/);
  assert.equal(git(target,'status','--porcelain'), '');
  t.diagnostic('installed local consumer: claim, RED, authorized repair, business JUnit, QA, merge, cleanup, task finish');
});
