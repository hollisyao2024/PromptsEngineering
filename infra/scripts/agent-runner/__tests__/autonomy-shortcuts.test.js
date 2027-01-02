'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { resolveCommand } = require('../agent-cli');
const { localHost } = require('./autonomy-host.helpers');
const { createBudget } = require('../autonomy-budget');
const { projectKey } = require('../autonomy-store');

test('AC1.1: exact Chinese requests, slash commands and CLI spellings share one strict route', () => {
  const cases = [
    ['scan','检查遗漏'], ['verify','自主验收'], ['auto','连续开发'],
    ['auto start','启动持续自主运行'], ['auto status','查看自主运行状态'],
    ['auto pause','暂停自主运行'], ['auto resume','恢复自主运行'],
    ['auto stop','停止自主运行'], ['auto report','汇总自主运行成果'],
  ];
  for (const [command, phrase] of cases) {
    const expected = { script: 'infra/scripts/agent-runner/autonomy-shortcuts.js', args: command.split(' ') };
    for (const args of [command.split(' '), ('/'+command).split(' '), ['/'+command], [phrase], ['请'+phrase+'。']]) {
      assert.deepEqual(resolveCommand(args), expected);
    }
    const contract = require('../command-contracts').lookup(command);
    assert.equal(contract.authorized, false);
    assert.ok(!contract.effects.includes('unknown'));
  }
  for (const [verb, phrase] of [['scan','请检查 learning 模块的遗漏'],['verify','自主验收 learning 模块'],['auto','连续开发 learning 模块']]) {
    const result = resolveCommand([verb, '--module','learning','--json']);
    assert.deepEqual(resolveCommand([phrase,'--json']),result);
    assert.deepEqual(resolveCommand(['/'+verb, '--module=learning','--json']),result);
    assert.deepEqual(result.args,[verb,'--module','learning','--json']);
  }
  for (const [phrase, command] of [['帮我检查一下遗漏','scan'],['检查 learning 模块有没有遗漏','scan --module learning'],
    ['请帮我自主验收一下 learning 模块','verify --module learning'],['查看当前任务、进度、阻塞和预算','auto status'],
    ['汇总自主执行成果和待决策事项','auto report'],['核实在途任务后安全停止','auto stop']]) {
    assert.deepEqual(resolveCommand([phrase]).args, command.split(' '));
  }
  assert.equal(resolveCommand(['qa','verify']).script,'infra/scripts/qa-tools/qa-verify.js');
  assert.equal(resolveCommand(['qa','auto']).script,'infra/scripts/qa-tools/qa-auto.js');
  assert.equal(resolveCommand(['task','scan']).args[0],'scan');
  for (const args of [['/auto','restart'],['/scan','--module','../x'],['/auto','stop','--module','learning'],
    ['不要启动持续自主运行'],['/auto','start','stop'],['自主验收并发布'],['/verify','--module','x','--module','y'],
    ['查看自主运行状态并暂停'],['/auto','--step','S1'],['/scan','--force'],['/scan','--module',''],['/scan\n/auto start']]) {
    assert.throws(() => resolveCommand(args), Error, args.join(' '));
  }
});

test('AC1.3: execute requires a registered controller, scope and fresh readback, not a local config flag', async t => {
  const { serveControl, requestControl } = require('../autonomy-control');
  const s = localHost(t, { actions: ['scan','claim','diagnose'] });
  const projectId = projectKey(s.ctx);
  const control = action => requestControl(s.cwd,action);
  assert.equal((await control('start')).reason,'HOST_REQUIRED');
  const cap = s.autonomy.budget;
  const budget = createBudget({anchor:s.cwd,allowControl:()=>true,readLimits:()=>({ total:cap,background:cap,foreground:cap })});
  assert.equal(budget.control('initialize').status,'READY');
  let permitted = false;
  let externalKnown = false;
  const entered = Promise.withResolvers();
  const exit = Promise.withResolvers();
  const server = await serveControl({cwd:s.cwd,projectId,budget,
    authority: { ...s.authority,allowWake:id=>id===projectId,allowControl:action=>permitted && action !== 'invalid',
      confirmDrained: req => ({...req,intakeFrozen:true,workersIdle:true,effectsVerified:externalKnown}) },
    async diagnose(req) { entered.resolve();await exit.promise;return {...req,status:'RECORDED'}; } });
  t.after(() => {exit.resolve();server.close();});
  assert.equal((await control('start')).reason,'CONTROL_DENIED');
  permitted = true;
  assert.equal((await control('start')).state,'LISTENING');
  const deadline = setTimeout(() => entered.reject(Error('diagnosis did not start')), 30000);
  try { await entered.promise; } finally { clearTimeout(deadline); }
  const reading = await control('status');
  assert.equal(reading.budget.metered.active, 1);
  assert.equal(reading.budget.metered.tasks, 1);
  assert.equal(reading.busy, true);
  assert.equal((await control('stop')).state,'DRAINING');
  assert.equal((await control('resume')).reason, 'STOP_PENDING');
  assert.equal(s.tasks().length,1);
  exit.resolve();
  await server.idle();
  assert.equal((await control('stop')).state,'VERIFY_REQUIRED');
  const summary = await control('report');
  assert.equal(summary.budget.metered.active, 0);
  assert.equal(summary.budget.metered.status, 'PAUSED');
  assert.equal(summary.claims, 1);
  assert.equal(summary.diagnoses, 1);
  assert.equal(summary.tasks.length, 1);
  externalKnown = true;
  assert.equal((await control('stop')).state,'STOPPED');
  assert.equal(s.tasks().length,1);
  assert.equal(fs.existsSync(s.config),true);
});

test('AC1.3: a changed or disabled configuration cannot self-authorize a background listener', async t => {
  const { requestControl } = require('../autonomy-control');
  const s = localHost(t,{ enabled:false, mode:'observe' });
  assert.equal((await requestControl(s.cwd,'start')).reason,'AUTONOMY_DISABLED');
  assert.equal((await requestControl(s.cwd,'status')).state,'NOT_CONNECTED');
  assert.equal(fs.existsSync(s.ctx.tmp),false);
});
