'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync, execFile } = require('node:child_process');
const task = require('../../agent-runner/agent-task');
const { replay } = require('../../agent-runner/__tests__/autonomy-replay.helpers');
const { startInput } = require('../../agent-runner/__tests__/agent-task.helpers');
const { classifyExternal, validateRecord } = require('../../shared/external-record');
const { planAction } = require('../../shared/autonomy-policy');
const targetId = 'c'.repeat(64);
const expected = 'd'.repeat(64);
const revision = 'e'.repeat(40);
const operationId = 'f'.repeat(64);

test('X20 AC1.1 deployed SHA, target, acceptance, health and business must all match', () => {
  const wants = { targetId, expected, revision, operationId };
  const rows = { phase: 'deployed', targetId, revision, operationId, healthy: true, observed: expected };
  assert.equal(classifyExternal(wants, rows), 'VERIFIED');
  for (const [bad, verdict] of [
    [{ phase: 'submitted' }, 'WAITING_REVIEW'], [{ phase: 'approved' }, 'WAITING_RELEASE'],
    [{ phase: 'unknown' }, 'VERIFY_REQUIRED'], [{ targetId: expected }, 'TARGET_CHANGED'],
    [{ revision: 'a'.repeat(40) }, 'VERSION_MISMATCH'], [{ healthy: false }, 'UNHEALTHY'],
    [{ observed: targetId }, 'PATH_FAILED'], [{ operationId: targetId }, 'VERIFY_REQUIRED'],
  ]) assert.equal(classifyExternal(wants, { ...rows, ...bad }), verdict);
  assert.throws(() => validateRecord({ status: 'VERIFIED', operationId }, 'fake'), /EXTERNAL/);
});

async function service(t) {
  const current = { writes: 0, healthy: true, phase: 'absent', revision: '', operationId: '', observed: '0'.repeat(64) };
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/deploy') {
      current.writes++;
      current.revision = req.headers.revision;
      current.operationId = req.headers.operation;
      current.phase = 'deployed';
      req.socket.destroy(); // the service committed but the reply never arrived
      return;
    }
    const kind = req.url.slice(1);
    const value = { phase: current.phase, version: current.revision, health: current.healthy,
      journey: current.observed }[kind];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ kind, value, targetId, operationId: current.operationId, revision: current.revision }));
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  return { current, url: 'http://127.0.0.1:' + server.address().port };
}

test('X20 AC1.2 real guarded OPS to loopback, lost ACK, failed journey, read-only recovery, no repeated POST', async t => {
  const { current, url } = await service(t);
  const s = replay(t, 'remote');
  const cwd = s.projectRoot;
  const taskId = 'stage-probe';
  const git = (...args) => execFileSync('git', args, { cwd, env: s.env, encoding: 'utf8', windowsHide: true }).trim();
  const budget = { maxConcurrent: 1, maxTasks: 1, maxMinutes: 5, maxCalls: 0, maxCostMicros: 0 };
  const config = { autonomy: { enabled: true, mode: 'execute', actions: ['deploy','verify-environment'],
    targets: ['staging','production'], budget }, ops: { deployEnabled: true,
    commands: { ship: { staging: 'node deploy.cjs {source_args}', production: 'node deploy.cjs {source_args}' } },
    rollbackGuard: { enabled: true, environments: ['staging'], remoteRetryDelaysMs: [] } } };
  fs.writeFileSync(path.join(cwd, 'agent.config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(cwd, 'deploy.cjs'),
    "fetch('" + url + "/deploy',{method:'POST',headers:{revision:process.argv[2].slice(6),operation:process.env.AGENT_OPERATION_ID}}).catch(()=>{process.exitCode=2})");
  git('add', '.');
  git('commit','-qm','guarded fixture');
  const head = git('rev-parse','HEAD');
  const { createGitRunner } = require('../deploy-guard-git');
  const runner = createGitRunner({ repoRoot: cwd, cwd, env: s.env });
  assert.equal(runner(['push','origin','HEAD:main']).status, 0);
  const ctx = { ...task.runtimeContext(cwd), taskId };
  task.createTask(startInput(ctx, { taskId, taskType: 'operation', branch: 'main', worktree: cwd,
    phase: 'ops', steps: [{ title: 'staging', replay: 'verify_first' }] }));
  task.checkpointTask({ ...ctx, stepId:'S1', status:'running', nextAction:'read back' });
  const args = ['--action=ship','--env=staging'];
  const plan = planAction({ taskId, cwd, kind: 'ops', args });
  assert.ok(plan.effects.includes('verify-environment'));
  assert.equal(planAction({ taskId, cwd, kind:'ops', args: [args[0], '--env=production'] }).allowed, false);
  const scope = { projectId: plan.projectId, stepId: 'S1', taskId, intentId: plan.intentId, actions: plan.effects,
    targets: ['staging'], isolated: true, expiresAt: Date.now() + 400000, budget };
  function run(deny = false, change = false) {
    const source = `
      const { execFileSync } = require('node:child_process');
      const scope = ${JSON.stringify(scope)};
      const base = ${JSON.stringify(url)};
      const authority = {
        taskId:scope.taskId,
        readScopes:()=>({user:scope,task:scope,host:scope}),
        external:{targetId:${JSON.stringify(targetId)},expected:${JSON.stringify(expected)}},
        confirmExternal:({stage})=>!(stage === 'lease' && ${deny}),
        observeExternal({kind}) {
          const output = execFileSync(process.execPath,['-e',
            'fetch(process.argv[1]).then(x=>x.text()).then(x=>console.log(x))',base+'/'+kind],
            {encoding:'utf8',windowsHide:true,timeout:10000});
          const row = JSON.parse(output);
          if (${change}) row.targetId = '1'.repeat(64);
          return row;
        },
      };
      process.argv=['node','ops-run',...JSON.parse(process.argv[1])];
      require(${JSON.stringify(require.resolve('../ops-run'))}).main(authority);`;
    return new Promise((resolve, reject) => execFile(process.execPath, ['-e', source, JSON.stringify(args)],
      { cwd, env: { ...s.env, XIRANG_AUTONOMOUS: '1' }, windowsHide: true, encoding: 'utf8', timeout: 95000 },
      (err, stdout, stderr) => err?.killed ? reject(err) : resolve({ code: err?.code || 0, text: stdout + stderr })));
  }
  assert.equal((await run(true)).code, 1);
  assert.equal((await run(false, true)).code, 1);
  assert.equal(current.writes, 0);
  const first = await run();
  assert.equal(first.code, 1, first.text);
  assert.match(first.text, /EXTERNAL_STATUS=PATH_FAILED/, first.text);
  assert.equal(current.writes, 1);
  assert.ok(task.completionBlockers(task.readTaskState(ctx)).includes('external'));
  current.phase = 'unknown';
  const unknown = await run();
  assert.match(unknown.text, /EXTERNAL_STATUS=VERIFY_REQUIRED/, unknown.text);
  assert.equal(unknown.code, 1);
  assert.equal(current.writes, 1);
  current.phase = 'deployed';
  current.observed = expected;
  const completed = await run();
  assert.equal(completed.code, 0, completed.text);
  assert.match(completed.text, /EXTERNAL_STATUS=VERIFIED/);
  const state = task.readTaskState(ctx);
  assert.deepEqual(state.external.events.map(x => x.status), ['INTENT','PATH_FAILED','VERIFY_REQUIRED','VERIFIED']);
  assert.ok(!task.completionBlockers(state).includes('external'));
  assert.doesNotMatch(JSON.stringify(state.external), /127\.0\.0\.1|deploy\.cjs/);
  assert.equal(current.writes, 1);
  assert.equal(git('-C',s.bare,'rev-parse','refs/xirang/deploy/staging'), head);
  assert.equal(git('-C',s.bare,'for-each-ref','refs/xirang/deploy-lock'), '');
  t.diagnostic('loopback POST=1, lost reply, failed path then unknown then verified; extra submits=0');
});
