'use strict';

// ADR-054. Both clones use a temporary file-only remote. No inherited tokens.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { replay } = require('./autonomy-replay.helpers');
const { createGitRunner } = require('../../ops-tools/deploy-guard-git');
const remote = require('../task-remote');
const task = require('../agent-task');
const { scan } = require('../autonomy-scan');
const budget = { maxConcurrent: 1, maxTasks: 2, maxMinutes: 5, maxCalls: 0, maxCostMicros: 0 };
const cfg = { enabled: true, mode: 'enforce', remote: 'origin', ttlSeconds: 120, remoteRetryDelaysMs: [] };
const autonomy = { enabled: true, mode: 'execute', actions: ['claim', 'coordinate', 'resume'], targets: ['local'], budget };

function project(t, mode = 'enforce') {
  const s = replay(t, 'remote');
  const cwd = s.projectRoot;
  const opts = { cwd, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 50000 };
  const git = (...args) => execFileSync('git', args, opts).trim();
  fs.writeFileSync(path.join(cwd, 'agent.config.json'), JSON.stringify({ task: { remote: { ...cfg, mode } }, autonomy }));
  git('commit', '-qam', 'agreed policy');
  const peer = path.join(s.root, 'peer', 'repo');
  git('clone', '--quiet', '--no-hardlinks', cwd, peer);
  git('-C', peer, 'remote', 'set-url', 'origin', s.bare);
  const query = (...args) => git('-C', s.bare, ...args);
  const key = dir => scan([], task, dir).candidates.find(x => x.failureKind === 'NO_ATOMIC_AC').key;
  async function claim(dir, machine, approve = true) {
    const script = `
      const { claimCandidate } = require(process.argv[1]);
      const authority = {
        confirmCoordination: input => input.taskId.startsWith('claim-') && input.remoteId.length === 64 && ${approve},
        readScopes(intent) {
          const s = { ...intent, isolated: true, actions: intent.effects, targets: ['local'],
            expiresAt: Date.now() + 30000, budget: ${JSON.stringify(budget)} };
          return { user: s, task: s, host: s };
        },
      };
      console.log(JSON.stringify(claimCandidate(process.cwd(), process.argv[2], authority)));`;
    const result = await promisify(execFile)(process.execPath, ['-e', script, require.resolve('../autonomy-claim'), key(dir)],
      { ...opts, cwd: dir, env: { ...s.env, XIRANG_MACHINE_ID: machine } });
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  }
  return { ...s, cwd, peer, git, key, query, claim };
}

test('X18 AC1.1: independent clones race for one issue, same machine id cannot duplicate it', async t => {
  const s = project(t);
  const key = s.key(s.cwd);
  assert.equal(s.key(s.peer), key);
  const results = await Promise.all([s.claim(s.cwd, 'desktop'), s.claim(s.peer, 'runner')]);
  assert.deepEqual(results.map(r => r.status).sort(), ['BLOCKED', 'CLAIMED']);
  const first = results[0].status === 'CLAIMED';
  const id = 'claim-' + key;
  const state = task.readTaskState({ ...task.runtimeContext(first ? s.cwd : s.peer), taskId: id });
  assert.equal(state.remote.epoch, 1);
  assert.equal(state.remote.machine_id, first ? 'desktop' : 'runner');
  const other = first ? s.peer : s.cwd;
  const ref = () => s.query('rev-parse', 'refs/xirang/task/' + id);
  const initial = ref();
  assert.equal((await s.claim(other, state.remote.machine_id)).status, 'BLOCKED');
  assert.equal(fs.existsSync(path.join(task.runtimeContext(other).runsRoot, id)), false);
  assert.equal(ref(), initial);
});

test('X18 AC1.2: no shared allowance, warn or divergent target leaves the registry empty', async t => {
  for (const mode of ['enforce', 'warn']) {
    const s = project(t, mode);
    assert.equal((await s.claim(s.cwd, 'desktop', mode === 'warn')).status, 'BLOCKED');
    s.git('remote', 'set-url', '--push', 'origin', s.peer);
    assert.equal((await s.claim(s.cwd, 'desktop')).status, 'BLOCKED');
    assert.equal(s.query('for-each-ref', 'refs/xirang/task'), '');
  }
});

function owner(t) {
  const s = replay(t, 'remote');
  const git = createGitRunner({ repoRoot: s.projectRoot, cwd: s.projectRoot, env: s.env });
  const now = Date.now();
  const options = { git, now, cfg, taskId: 'common', identity: { machineId: 'desk', host: 'a', user: 'a' } };
  const result = remote.registerTaskStart(options);
  assert.equal(result.status, 'REGISTERED');
  const binding = remote.remoteBindingOf(result, cfg);
  const query = (...args) => execFileSync('git', args, { cwd: s.bare, env: s.env, encoding: 'utf8', windowsHide: true }).trim();
  const ref = () => query('rev-parse', binding.ref);
  const check = overrides => remote.assertRemoteHolder({ ...options, autonomous: true, binding, ...overrides });
  return { ...s, options, now, binding, ref, query, check };
}

test('X18 AC1.3: expiry cannot self-renew, manual rules unchanged, time and ref drift fail closed', t => {
  const s = owner(t);
  const refresh = { state: 'review' };
  const initial = s.ref();
  assert.equal(s.check({}).blocked, false);
  for (const bad of [{ now: s.now + 120000 }, { now: s.now - 1 }, { cfg: { ...cfg, mode: 'warn' } },
    { binding: { ...s.binding, ref: 'refs/xirang/task/other' } }, { binding: { ...s.binding, remote: 'else' } }]) {
    assert.equal(s.check({ ...bad, refresh }).blocked, true);
    assert.equal(s.ref(), initial);
  }
  assert.equal(s.check({ autonomous: false, now: s.now + 121000 }).blocked, false);
});

test('X18 AC1.4: after takeover old push and merge fail, including epoch reuse by same machine', t => {
  const s = owner(t);
  const take = identity => remote.takeoverTask({ ...s.options, identity, reason: 'integration', force: true });
  assert.equal(take({ machineId: 'peer', host: 'b', user: 'b' }).epoch, 2);
  const context = { config: { task: { remote: cfg } }, projectRoot: s.projectRoot, worktree: s.projectRoot, branch: 'main' };
  const state = { task_id: 'common', remote: s.binding, project_root: s.projectRoot, worktree: s.projectRoot, status: 'running' };
  const verify = () => {
    const initial = s.ref();
    for (const refresh of [null, { state: 'review' }]) {
      const result = remote.enforceRemoteClaim({ context, refresh, autonomous: true, listStates: () => [state],
        identity: s.options.identity, gitFactory: () => s.options.git });
      assert.equal(result.blocked, true);
      assert.equal(s.ref(), initial);
    }
  };
  verify();
  assert.equal(take(s.options.identity).epoch, 3);
  verify();
});

test('X18 AC1.5: corrupt remote and partition never reuse a local mirror', t => {
  const s = owner(t);
  assert.equal(s.check({}).blocked, false);
  s.query('update-ref', s.binding.ref, s.base, s.ref());
  assert.equal(s.check({}).blocked, true);
  execFileSync('git', ['remote', 'set-url', 'origin', path.join(s.root, 'offline.git')],
    { cwd: s.projectRoot, env: s.env, windowsHide: true });
  assert.equal(s.check({}).status, 'UNKNOWN');
  assert.equal(s.check({}).blocked, true);
});
