'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');
const { upgradeFixture } = require('./upgrade-fixture.cjs');
const { localHost } = require('../../infra/scripts/agent-runner/__tests__/autonomy-host.helpers');
const { createBudget } = require('../../infra/scripts/agent-runner/autonomy-budget');
const { createLocalRunner } = require('../../infra/scripts/agent-runner/autonomy-host');
const { projectKey } = require('../../infra/scripts/agent-runner/autonomy-store');

const actions = ['scan','claim','resume','diagnose'];
const idle = request => ({ ...request, intakeFrozen: true, workersIdle: true, effectsVerified: true });
function limits(anchor, cap) {
  return { anchor, allowControl: () => true,
    readLimits: () => ({ foreground: cap, background: cap, total: cap }) };
}

test('X23 AC1.1 installed watcher freezes intake, drains work, disables and restores manual entry without replay', async t => {
  const s = upgradeFixture(t);
  const { target, read, cli } = s;
  const file = path.join(target, 'agent.config.json');
  const cap = { maxConcurrent: 2, maxTasks: 5, maxMinutes: 5, maxCalls: 0, maxCostMicros: 0 };
  const policy = { enabled: true, mode: 'execute', actions, targets: ['local'], budget: cap,
    signals: { changes: true, intervalMinutes: 1 } };
  const config = enabled => fs.writeFileSync(file, JSON.stringify({ git:{ mode:'local' }, autonomy:{ ...policy, enabled } }));
  const git = (...args) => s.exec(target, 'git', ...args);
  config(true);
  s.apply(s.build(s.source));
  fs.appendFileSync(path.join(target,'.git/info/exclude'),'\nprobe.txt\n');
  git('add','.'); git('commit','-qm','enable in disposable consumer');
  const load = name => require(path.join(target, 'infra/scripts/agent-runner', name));
  const projectId = JSON.parse(cli('task','scan','--json')).projectId;
  const budget = load('autonomy-budget').createBudget(limits(target, cap));
  assert.equal(budget.control('initialize').status, 'READY');
  const authority = {
    allowWake: id => id === projectId,
    readScopes(intent) {
      const scope = { ...policy, ...intent, expiresAt: Date.now() + 60000 };
      return { user:scope, task:scope, host:{ ...scope, isolated:true } };
    },
  };
  let diagnoses = 0, notifications = 0;
  const entered = Promise.withResolvers();
  const exit = Promise.withResolvers();
  const open = () => {
    const runner = load('autonomy-host').createLocalRunner({ cwd:target, projectId, budget, authority,
      onResult() { notifications++; },
      async diagnose(request) {
        diagnoses++;
        entered.resolve(request);
        await exit.promise;
        return { ...request, status:'RECORDED' };
      } });
    t.after(() => { exit.resolve(); runner.stop(); });
    return runner;
  };
  const runner = open();
  assert.equal(runner.start().status, 'LISTENING');
  const inFlight = runner.once();
  const started = await Promise.race([entered.promise, inFlight]);
  assert.match(started.taskId || '', /^claim-/, JSON.stringify(started));
  const pause = runner.pause();
  assert.equal(pause.status, 'PAUSED');
  assert.equal(pause.active, 1);
  assert.equal(runner.online(), false);
  assert.equal(runner.shutdownStatus().status, 'DRAINING');
  fs.writeFileSync(path.join(target,'probe.txt'),'wake');
  await sleep(350);
  assert.equal(notifications, 0);
  assert.equal((await runner.once()).reason, 'PAUSED');
  assert.equal((await open().once()).reason, 'PAUSED');
  exit.resolve();
  const result = await inFlight;
  assert.equal(result.diagnosis, 'RECORDED');
  assert.equal(runner.shutdownStatus().status, 'VERIFY_REQUIRED');
  authority.confirmDrained = idle;
  const done = runner.shutdownStatus();
  assert.equal(done.status, 'DRAINED');
  assert.equal(done.active, 0);
  assert.equal(done.authorized, false);
  assert.equal(done.acceptance, 'UNVERIFIED');
  const state = () => read(s.root, 'tmp/agent-task-runs/' + result.taskId + '/state.json');
  const before = state();
  runner.stop();
  config(false); git('commit','-qam','turn off in fixture');
  assert.equal(JSON.parse(cli('task','inspect','--json')).autonomy.enabled, false);
  assert.equal(open().start().status, 'UNAVAILABLE');
  assert.match(cli('task','context','--task',result.taskId), /STATUS=OK/);
  assert.equal(state(), before);
  config(true); git('commit','-qam','explicit fixture re-enable');
  const next = open();
  assert.equal((await next.once()).reason, 'PAUSED');
  assert.equal(next.releasePause().status, 'READY');
  assert.equal((await next.once()).status, 'OBSERVED');
  assert.equal(diagnoses, 1);
  assert.equal(state(), before);
  assert.equal(git('status','--porcelain'), '');
  t.diagnostic('installed: watcher detached, one active diagnosis settled, manual context intact, extra diagnoses=0');
});

function fixture(t) {
  const s = localHost(t, { actions });
  const projectId = projectKey(s.ctx);
  const host = limits(s.cwd, s.autonomy.budget);
  const budget = createBudget(host);
  assert.equal(budget.control('initialize').status, 'READY');
  const authority = { ...s.authority, allowWake: () => true, confirmDrained: idle };
  const runner = createLocalRunner({ cwd:s.cwd, projectId, budget, authority,
    diagnose() { throw Error('lost reply'); } });
  t.after(() => runner.stop());
  return { ...s, host, authority, budget, runner, projectId };
}

test('X23 AC1.2 lost results survive pause and restart until independently settled', async t => {
  const { runner, host, budget, ctx, projectId } = fixture(t);
  const result = await runner.once();
  assert.equal(result.diagnosis, 'VERIFY_REQUIRED');
  runner.pause();
  const ledger = () => fs.readFileSync(path.join(ctx.tmp,'autonomy',projectId,'budget.json'));
  const current = ledger();
  const check = runner.shutdownStatus();
  assert.equal(check.status, 'DRAINING');
  assert.equal(check.active, 1);
  assert.deepEqual(ledger(), current);
  assert.equal(createBudget(host).pauseSnapshot().active, 1);
  assert.equal(budget.recover(result.reservation).status, 'VERIFY_REQUIRED');
  assert.equal(runner.shutdownStatus().status, 'DRAINING');
  host.readReceipt = id => ({ id, complete:true, calls:0, costMicros:0 });
  assert.equal(budget.recover(result.reservation).status, 'SETTLED');
  assert.equal(runner.shutdownStatus().status, 'DRAINED');
  assert.equal(budget.recover(result.reservation).status, 'BLOCKED');
});

test('X23 AC1.3 no stale acknowledgements, self-approval, policy drift or silent restart after a failed pause', async t => {
  const { runner, authority, host, budget, config, autonomy } = fixture(t);
  assert.equal(runner.shutdownStatus().status, 'VERIFY_REQUIRED');
  host.allowControl = () => false;
  assert.equal(runner.pause().status, 'BLOCKED');
  assert.equal((await runner.once()).reason, 'PAUSED');
  assert.equal(runner.shutdownStatus().status, 'VERIFY_REQUIRED');
  host.allowControl = () => true;
  assert.equal(runner.pause().status, 'PAUSED');
  let saved;
  authority.confirmDrained = request => saved = idle(request);
  assert.equal(runner.shutdownStatus().status, 'DRAINED');
  for (const confirm of [() => saved, () => true, req => ({ ...idle(req), projectId: 'other' }),
    req => ({ ...idle(req), workersIdle: false }), req => ({ ...idle(req), intakeFrozen: false }),
    req => ({ ...idle(req), effectsVerified: false }), () => { throw Error('not independently known'); }]) {
    authority.confirmDrained = confirm;
    assert.equal(runner.shutdownStatus().status, 'VERIFY_REQUIRED');
  }
  authority.confirmDrained = req => { budget.control('resume'); return idle(req); };
  assert.equal(runner.shutdownStatus().status, 'VERIFY_REQUIRED');
  assert.equal(runner.pause().status, 'PAUSED');
  authority.confirmDrained = req => {
    fs.writeFileSync(config,JSON.stringify({ git:{ mode:'local' }, autonomy:{ ...autonomy, enabled:false } }));
    return idle(req);
  };
  assert.equal(runner.shutdownStatus().status, 'VERIFY_REQUIRED');
});

test('X23 AC1.4 observation stays read-only and the stop protocol is discoverable in operator material', async t => {
  const s = localHost(t, { mode: 'observe' });
  const runner = createLocalRunner({ cwd:s.cwd, projectId:projectKey(s.ctx),
    authority:{ allowWake:() => true, confirmDrained:idle } });
  t.after(() => runner.stop());
  assert.equal((await runner.once()).status, 'OBSERVED');
  assert.equal(runner.pause().status, 'PAUSED');
  assert.equal(runner.shutdownStatus().status, 'DRAINED');
  assert.equal(fs.existsSync(s.ctx.tmp), false);
  const root = path.resolve(__dirname, '../..');
  const read = file => fs.readFileSync(path.join(root, file),'utf8');
  assert.match(read('AGENTS.md'), /AgentRoles\/Handbooks\/AUTONOMY\.md/);
  for (const f of ['docs/CONVENTIONS.md','AgentRoles/Handbooks/AUTONOMY.md','docs/guides/commands.md',
    'docs/guides/autonomy-rollout.md','plugins/README.md','docs/guides/plugin-quickstart.md',
    ...['TDD-PROGRAMMING','QA-TESTING','OPS-ENGINEERING'].map(x => 'AgentRoles/Handbooks/' + x + '-EXPERT.playbook.md')]) {
    assert.match(read(f), /shutdownStatus/, f);
  }
  for (const m of read('docs/guides/autonomy-rollout.md').matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
    assert.ok(fs.statSync(path.resolve(root,'docs/guides',m[1])).isFile(),m[1]);
  }
});
