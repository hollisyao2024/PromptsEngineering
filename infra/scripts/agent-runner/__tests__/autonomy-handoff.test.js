'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { consumer } = require('./autonomy-consumer.helpers');
const { replay } = require('./autonomy-replay.helpers');
const task = require('../agent-task');
const core = require('../../worktree-tools/worktree-core');
const { prepareHandoff, acceptHandoff, validatePacket, checkReceipt } = require('../autonomy-handoff');
const budget = { maxConcurrent: 1, maxTasks: 2, maxMinutes: 10, maxCalls: 0, maxCostMicros: 0 };
const brief = { taskId: 'count-fix', scopeRef: 'a'.repeat(64), basis: 'b'.repeat(64),
  remaining: { ...budget, maxTasks: 1 }, gaps: ['device-ios'], verified: [] };

test('X19 AC1.1 minimal packet rejects unknown outcomes, receipts, paths and duplicated fields', () => {
  const valid = { ...brief, version: 1, projectId: 'c'.repeat(64), branch: 'feature/COUNT-FIX',
    revision: 'd'.repeat(40), fromEpoch: 1 };
  assert.doesNotThrow(() => validatePacket(valid));
  for (const bad of [{ revision: 'main' }, { branch: 'main' }, { branch: 'feature/../secret' },
    { receipt: {} }, { gaps: ['device-ios', 'device-ios'] }, { scopeRef: 'local/path' }, { fromEpoch: 0 },
    { remaining: { ...budget, maxCalls: -1 } }, { verified: [{ kind: 'deploy', status: 'UNKNOWN' }] }]) {
    assert.throws(() => validatePacket({ ...valid, ...bad }), /HANDOFF/);
  }
  assert.throws(() => checkReceipt({ verified_at: new Date(1).toISOString(), head_sha: valid.revision,
    qa_verdict: 'PASS', verdict: 'passed' }, valid, Date.now()), /HANDOFF/);
});

test('X19 AC1.2 missing branch, changed head and existing local branch cannot remount from main', t => {
  const s = replay(t, 'remote');
  const before = core.listWorktrees(s.projectRoot);
  const mount = (branch, revision) => core.createOrResumeWorktree({ cwd: s.projectRoot,
    cli: { branch, resumeRemote: true, phase: 'tdd', task: brief.taskId },
    pinnedHandoff: { revision, recheck() {} } });
  assert.throws(() => mount('feature/COUNT-FIX', s.base), /HANDOFF/);
  assert.throws(() => mount('candidate', s.base), /HANDOFF/);
  assert.throws(() => mount('candidate', s.candidate), /HANDOFF/);
  assert.deepEqual(core.listWorktrees(s.projectRoot), before);
});

test('X19 AC1.3 accepted transfer installs a private dependency and redoes QA, keeps source edits and device gap', t => {
  const { target, s, git, cli, ac } = consumer(t, config => {
    config.git.mode = 'remote';
    config.task = { remote: { enabled: true, mode: 'enforce', remoteRetryDelaysMs: [] } };
    config.autonomy = { ...config.autonomy, actions: ['handoff','test','coordinate'], budget };
    config.worktree = { envSymlinks: [], sharedConfigSymlinks: [],
      bootstrap: { mode: 'auto', command: 'node install.cjs', checkCommand: 'node -e "require(\'count-dep\')"' } };
  });
  const former = process.env;
  t.after(() => { process.env = former; });
  process.env = s.env;
  const id = brief.taskId;
  const branch = 'feature/COUNT-FIX';
  const upstream = path.join(s.root, 'upstream.git');
  const peer = path.join(s.root, 'second', 'repo');
  fs.writeFileSync(path.join(target, 'install.cjs'),
    "const fs=require('node:fs');fs.mkdirSync('node_modules/count-dep',{recursive:true});fs.copyFileSync('dep.cjs','node_modules/count-dep/index.js');");
  fs.writeFileSync(path.join(target, 'dep.cjs'), 'module.exports = 1;');
  git(target, 'add', '.');
  git(target, 'commit', '-qm', 'dependency contract');
  const base = git(target, 'rev-parse', 'HEAD');
  git(target, 'switch', '-qc', branch);
  fs.writeFileSync(path.join(target, 'src/count.cjs'), "module.exports = n => n + require('count-dep');\n");
  git(target, 'commit', '-qam', 'pinned increment');
  const revision = git(target, 'rev-parse', 'HEAD');
  git(target, 'clone', '-q', '--bare', '--no-hardlinks', target, upstream);
  git(target, 'remote', 'add', 'origin', upstream);
  git(target, 'clone', '-q', '-b', 'main', '--no-hardlinks', upstream, peer);
  const start = cwd => {
    cli(cwd,'task','start','--task',id,'--phase','tdd','--desc','increment','--acceptance',ac,'--verify-step','transfer');
    cli(cwd,'task','checkpoint','--task',id,'--step','S1','--status','running','--next','verify');
  };
  s.env.XIRANG_MACHINE_ID = 'desk';
  start(target);
  fs.writeFileSync(path.join(target, 'src/count.cjs'), 'source-only');
  let approved;
  let idle = true;
  let maxTasks = 1;
  const authority = {
    readScopes(intent) {
      const row = { ...intent, actions: intent.effects, targets: ['local'], expiresAt: Date.now() + 60000,
        isolated: true, budget: { ...budget, maxTasks } };
      return { user: row, host: row, task: row };
    },
    confirmCoordination: () => true,
    confirmHandoff({ digest, stage }) { return idle && (stage === 'prepare' || approved === digest); },
  };
  const packet = prepareHandoff({ ...brief, cwd: target, authority });
  assert.equal(packet.revision, revision);
  assert.doesNotMatch(JSON.stringify(packet), /source-only|desk|node_modules/);
  approved = require('node:crypto').createHash('sha256').update(JSON.stringify(packet)).digest('hex');
  s.env.XIRANG_MACHINE_ID = 'peer';
  assert.match(cli(peer,'task','takeover','--task',id,'--reason','handoff-' + brief.basis,'--force'),/TAKEN_OVER/);
  start(peer);
  const receive = (p, runQA) => acceptHandoff({ cwd: peer, packet: p, authority, runQA });
  assert.throws(() => receive({ ...packet, gaps: [] }, () => {}), /HANDOFF/);
  idle = false;
  assert.throws(() => receive(packet, () => {}), /HANDOFF/);
  idle = true;
  maxTasks = 0;
  assert.throws(() => receive(packet, () => {}), /HANDOFF/);
  maxTasks = 1;
  assert.equal(core.listWorktrees(peer).length, 1);
  let work;
  const result = receive(packet, ({ worktree }) => {
    work = worktree;
    assert.equal(git(work, 'rev-parse', 'HEAD'), revision);
    assert.equal(git(peer, 'rev-parse', 'HEAD'), base);
    assert.equal(fs.lstatSync(path.join(work, 'node_modules')).isDirectory(), true);
    assert.ok(fs.existsSync(path.join(work, 'node_modules/count-dep/index.js')));
    assert.equal(fs.existsSync(path.join(target, 'node_modules/count-dep')), false);
    const ctx = { ...task.runtimeContext(work), taskId: id };
    const point = evidence => task.checkpointTask({ ...ctx, stepId: 'S1', status: 'running', nextAction: 'verify', evidence });
    const command = 'node --test count.test.cjs';
    point(['TEST_SCOPE_DECISION=' + JSON.stringify({ version: 1, mode: 'targeted', impact_paths: ['src/count.cjs'],
      commands: [command], not_run: [], reason: 'repeat on receiver' })]);
    const ran = task.executeTaskCommand({ ...ctx, name:'count', command:command.split(' '), env:s.env });
    assert.equal(ran.exitCode, 0, ran.summary);
    point(['TEST_SCOPE_RESULT=' + JSON.stringify({ version: 1, head_sha: revision, environment: 'node', dependencies: 'count-dep',
      checks:[{ command, exit_code: 0, evidence: 'evidence/count.log sha256=' + ran.logSha256 }] })]);
    task.transitionTaskPhase({ ...ctx, phase:'qa', evidence:['target checks passed'] });
    cli(work,'qa','run');
    assert.match(cli(work,'qa','verify','--module','count'),/AUTONOMY_EVIDENCE=PASS/);
  });
  assert.equal(result.localQA, 'PASS');
  assert.equal(result.status, 'WAITING_EXTERNAL');
  assert.deepEqual(result.gaps, brief.gaps);
  assert.ok(work && !fs.existsSync(path.join(peer, 'node_modules/count-dep')));
  assert.equal(fs.readFileSync(path.join(target, 'src/count.cjs'), 'utf8'), 'source-only');
  assert.throws(() => receive(packet, () => {}), /HANDOFF/);
  s.env.XIRANG_MACHINE_ID = 'desk';
  assert.throws(() => prepareHandoff({ ...brief, cwd: target, authority }), /HANDOFF|REMOTE/);
  assert.equal(git(upstream, 'rev-parse', 'refs/heads/' + branch), revision);
  t.diagnostic('two clones, private dependency, fresh Node/JUnit and receipt, one outstanding device');
});
