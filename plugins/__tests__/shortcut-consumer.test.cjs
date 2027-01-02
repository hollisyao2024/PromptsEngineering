'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { upgradeFixture } = require('./upgrade-fixture.cjs');
const { SHOP_ACS, writeFiles, prdDocument, pathsDocument, junitReport } =
  require('../../infra/scripts/qa-tools/__tests__/fixtures/business-testing/builders');
const { WEB_CASES } = require('../../infra/scripts/qa-tools/__tests__/fixtures/business-testing/scenario');

function installed(t) {
  const s = upgradeFixture(t);
  const { target } = s;
  const git = (...args) => s.exec(target,'git',...args);
  const config = { git:{ mode:'local' }, autonomy:{enabled:true,mode:'observe',signals:{changes:true,intervalMinutes:1}},
    qa:{ shortcutSuites:{ shop:['shop'], books:['books'] },business:{ enabled:true,
      suites:['shop','books'].map(name=>({name,platform:'web',command:'node check.cjs '+name,report:'reports/'+name+'.xml'})) } } };
  const emit = "const fs=require('node:fs'), name=process.argv[2];fs.mkdirSync('reports',{recursive:true});"+
    "fs.appendFileSync('reports/calls',name+' ');fs.copyFileSync(fs.existsSync('reports/empty')?'empty.xml':name+'.xml','reports/'+name+'.xml');";
  const prd = prdDocument(SHOP_ACS.slice(0,3).map(row=>({...row,platform:'web'})));
  writeFiles(target,{ 'agent.config.json':JSON.stringify(config),'check.cjs':emit,'empty.xml':junitReport([]),
    'docs/prd-modules/shop/PRD.md':prd,'docs/qa-modules/shop/PATHS.md':pathsDocument(),
    'docs/prd-modules/books/PRD.md':prd.replaceAll('SHOP','BOOKS'),
    'docs/qa-modules/books/PATHS.md':pathsDocument().replaceAll('SHOP','BOOKS'),
    'shop.xml':junitReport(WEB_CASES),'books.xml':junitReport(WEB_CASES).replaceAll('SHOP','BOOKS') });
  s.apply(s.build(s.source));
  fs.appendFileSync(path.join(target,'.gitignore'),'\nreports/\n');
  git('add','.');git('commit','-qm','shortcuts');
  function run(args, expected = 0, cwd = target, patch = {}) {
    const proc = spawnSync(process.execPath,['infra/scripts/agent-runner/agent-cli.js',...args,'--json'],{
      cwd,env:{...s.env,...patch},encoding:'utf8',timeout:65000,windowsHide:true });
    assert.equal(proc.status,expected,JSON.stringify([args,proc.error?.message,proc.stdout,proc.stderr]).slice(0,900));
    const reply = JSON.parse(proc.stdout);
    assert.equal(reply.authorized,false);
    return reply;
  }
  return {...s,git,run};
}

test('AC1.1/2/4: consumer actually runs scoped verification, proves fresh reports, routes agent work and fails closed',t=>{
  const { target,root,run,read,git,exec,cli,env } = installed(t);
  const original = read(target,'agent.config.json');
  const snapshot = () => fs.existsSync(path.join(root,'tmp','agent-task-runs'));
  const before = snapshot();
  const scan = run(['/scan','--module','shop']);
  assert.deepEqual(run(['请检查 shop 模块的遗漏']),scan);
  assert.equal(scan.sideEffects,'NONE');
  assert.equal(scan.candidates.length,3);
  assert.ok(scan.candidates.every(x=>x.subject.startsWith('AC-SHOP-')));
  assert.equal(run(['检查遗漏']).candidates.length,6);
  assert.equal(run(['/scan','--module','missing'],1).reason,'UNKNOWN_MODULE');
  assert.equal(run(['/auto','--module','shop']).continuationAction,'CONTINUE_CURRENT_TASK');
  assert.equal(run(['连续开发 shop 模块']).status,'PENDING');
  assert.equal(snapshot(),before);
  assert.equal(fs.existsSync(path.join(target,'reports')),false);
  assert.equal(run(['自主验收','--module','missing'],1).reason,'UNKNOWN_MODULE');
  assert.equal(run(['连续开发','--module','missing'],1).reason,'UNKNOWN_MODULE');
  assert.equal(run(['/auto','--module','shop','--task','test','--step','S1'],1).reason,'DRIVER_REQUIRED');
  assert.equal(run(['/verify'],1,target,{XIRANG_AUTONOMOUS:'1'}).reason,'HOST_REQUIRED');
  assert.equal(run(['/scan'],0,target,{XIRANG_AUTONOMOUS:'1'}).sideEffects,'NONE');
  const full = run(['自主验收']);
  assert.equal(full.acceptance,'PROJECT_VERIFIED');
  assert.equal(full.verified.length,6);
  const project = run(['scan']);
  assert.equal(project.verified.length,6);
  const moduleResult = run(['/verify','--module','shop']);
  assert.equal(moduleResult.acceptance,'MODULE_VERIFIED');
  assert.equal(moduleResult.verified.length,3);
  assert.equal(read(target,'reports/calls'),'shop books shop ');
  assert.deepEqual(run(['检查遗漏']),project);
  fs.writeFileSync(path.join(target,'reports/empty'),'force zero cases');
  const empty = run(['自主验收 shop 模块'],1);
  assert.equal(empty.status,'BLOCKED');
  assert.equal(empty.acceptance,'UNVERIFIED');
  assert.equal(read(target,'reports/calls'),'shop books shop shop ');
  assert.equal(read(target,'agent.config.json'),original);
  assert.equal(git('status','--porcelain'),'');
  assert.match(read(target,'AGENTS.md'),/\/scan.*\/verify.*\/auto/);
  assert.match(read(target,'AgentRoles/Handbooks/AUTONOMY.md'),/\/auto report/);
  assert.match(cli('--help'),/\/auto/);
  const sparse = JSON.parse(original);
  delete sparse.qa.shortcutSuites.shop;
  writeFiles(target, { 'agent.config.json': JSON.stringify(sparse) });
  git('commit','-qam','no module mapping');
  const missing = run(['/verify','--module','shop']);
  assert.equal(missing.status,'PENDING');
  assert.equal(missing.reason,'MODULE_SUITES_REQUIRED');
  assert.equal(missing.acceptance,'UNVERIFIED');
  assert.equal(read(target,'reports/calls'),'shop books shop shop ');
  t.diagnostic('installed CLI: two domains, one scoped suite, empty report rejected; full proof retained');
});

test('AC1.2: an explicitly bound foreground cycle repairs and retests without claiming delivery',t=>{
  const s = installed(t);
  const cwd = path.join(s.root,'worktrees','fix');
  s.git('worktree','add','-qb','feature/fix',cwd);
  const target = { specs:['SPEC.md'],tests:[{layer:'unit',name:'value',command:[process.execPath,'value.test.js']}],
    notApplicable:{integration:'unit only',e2e:'no UI',contract:'no API',recovery:'stateless'} };
  const config = s.json(cwd,'agent.config.json');
  config.qa.auto = {driver:[process.execPath,'repair.cjs'],maxRepairs:2,targets:{'module:shop':target}};
  writeFiles(cwd,{'agent.config.json':JSON.stringify(config),'SPEC.md':'value is 2','value.cjs':'module.exports=1;',
    'value.test.js':"require('node:assert/strict').equal(require('./value.cjs'),2);",
    'repair.cjs':"if(process.env.XIRANG_QA_AUTO_STAGE==='repair')require('node:fs').writeFileSync('value.cjs','module.exports=2;');"});
  const task = require(path.join(cwd,'infra/scripts/agent-runner/agent-task.js'));
  const ctx = { ...task.runtimeContext(cwd),taskId:'fix' };
  task.createTask({...ctx,goal:'repair',taskType:'mutation',phase:'tdd',
    acceptanceCriteria:['value is 2'],steps:[{title:'repair',replay:'verify_first'}]});
  const result = s.run(['/auto','--module','shop','--task','fix','--step','S1'],0,cwd);
  assert.equal(result.testResult,'TESTS_PASSED');
  assert.equal(result.status,'PENDING');
  assert.equal(result.acceptance,'UNVERIFIED');
  assert.equal(result.repairs,1);
  s.exec(cwd,process.execPath,'value.test.js');
  const events = task.readTaskState(ctx).steps[0].evidence.filter(x=>x.startsWith('QA_AUTO_EVENT='))
    .map(x=>JSON.parse(x.slice(14))).filter(e=>e.status==='completed');
  assert.deepEqual(events.map(x=>[x.stage,x.exit_code]),[['generate',0],['test',1],['repair',0],['test',0]]);
  t.diagnostic('installed foreground driver: failed test, one repair, original test passed, QA still pending');
});

test('AC1.3: six controls across CLI processes operate on the same real local observer',async t=>{
  const s = installed(t);
  const control = (...args) => s.run(args);
  assert.equal(control('auto','status').state,'NOT_CONNECTED');
  try {
    const start = control('/auto','start');
    assert.equal(start.state,'LISTENING');
    assert.equal(start.mode,'observe');
    assert.equal(control('启动持续自主运行').instance,start.instance);
    assert.equal(control('查看自主运行状态').online,true);
    assert.equal(control('暂停自主运行').state,'PAUSED');
    assert.equal(control('/auto','status').online,false);
    assert.equal(s.run(['/auto','start'],1).reason,'PAUSED');
    assert.equal(control('恢复自主运行').state,'LISTENING');
    const report = control('/auto','report');
    assert.equal(report.instance,start.instance);
    assert.equal(report.findings,6);
    assert.ok(report.rounds>=1);
    assert.equal(report.acceptance,'UNVERIFIED');
    assert.equal(control('停止自主运行').state,'STOPPED');
  } finally {
    if (control('/auto','status').state !== 'NOT_CONNECTED') control('/auto','stop');
  }
  assert.equal(control('auto','status').state,'NOT_CONNECTED');
  assert.equal(s.git('status','--porcelain'),'');
  t.diagnostic('one observation host: start twice, live status, pause, resume, real report, drained stop and disconnection');
});
