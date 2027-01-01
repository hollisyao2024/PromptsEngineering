'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { replay, isolatedEnv } = require('./autonomy-replay.helpers');

test('X01 AC1: source, local, remote and legacy inputs are distinct, isolated and clean', t => {
  const parent = process.cwd();
  const original = fs.readFileSync(path.join(__dirname, '../../../templates/agent/config.example.json'));
  for (const profile of ['source', 'local', 'remote', 'legacy']) {
    const s = replay(t, profile);
    const config = JSON.parse(fs.readFileSync(path.join(s.projectRoot, 'agent.config.json')));
    assert.equal(config.template?.role === 'source', profile === 'source');
    assert.equal(config.git?.mode === 'local', profile === 'local');
    assert.equal('git' in config, profile !== 'legacy');
    assert.equal(fs.existsSync(path.join(s.projectRoot, 'RULES.md')), profile !== 'source');
    assert.equal(s.origin(), profile === 'local' ? '' : s.bare);
    assert.ok(!s.origin() || path.dirname(s.origin()) === s.root);
    assert.equal(s.status(), '');
    assert.equal(s.audit.state.calls.length, 0);
    assert.ok(s.input.projectRoot.startsWith(s.root + path.sep));
    assert.deepEqual(s.capture(), s.initial);
    assert.equal(s.initial.head, s.base);
    assert.notEqual(s.base, s.candidate);
    assert.equal(s.remoteHead(), profile === 'local' ? null : s.base);
  }
  assert.equal(process.cwd(), parent);
  assert.deepEqual(fs.readFileSync(path.join(__dirname, '../../../templates/agent/config.example.json')), original);
  assert.throws(() => replay(t, 'production'), /profile/);
});

test('X01 AC1: before-write interruption and lost acknowledgement have different observed outcomes', t => {
  const s = replay(t, 'remote');
  const before = s.capture();
  s.failOnce('before');
  assert.throws(s.advanceRemote, { code: 'REPLAY_BEFORE_WRITE' });
  assert.deepEqual(s.capture(), before);
  assert.equal(s.remoteHead(), s.base);
  s.failOnce('after');
  assert.throws(s.advanceRemote, { code: 'REPLAY_ACK_LOST' });
  assert.equal(s.remoteHead(), s.candidate);
  assert.equal(s.capture().head, s.base);
  assert.equal(s.writes(), 1);
  assert.throws(s.advanceRemote, /stale/i);
  assert.equal(s.writes(), 1);
  assert.deepEqual(s.capture().sibling, before.sibling);
  assert.throws(() => s.failOnce('other'), /fault/);
});

test('X01 AC1: clock and commits replay deterministically and do not leak across instances', t => {
  const a = replay(t, 'local');
  const b = replay(t, 'local');
  assert.notEqual(a.root, b.root);
  assert.equal(a.base, b.base);
  assert.equal(a.candidate, b.candidate);
  const time = Date.parse(a.input.now);
  assert.equal(b.now(), time);
  a.advance(1234);
  assert.equal(a.now(), time + 1234);
  assert.equal(b.now(), time);
  assert.throws(() => a.advance(-1), RangeError);
  assert.throws(a.advanceRemote, /local/);
  const file = path.join(a.projectRoot, 'README.md');
  fs.writeFileSync(file, 'changed\n');
  assert.notDeepEqual(a.capture().files, a.initial.files);
  assert.deepEqual(b.capture(), b.initial);
  assert.deepEqual(a.capture().sibling, a.initial.sibling);
});

test('X01 AC1: subprocess environment allows only local Git transport and no inherited credentials or hooks', () => {
  const env = isolatedEnv('/isolated', { PATH: 'bin', GIT_DIR: 'outside', GIT_CONFIG_COUNT: '1',
    NODE_OPTIONS: 'inherited', GH_TOKEN: 'not-used', GITHUB_TOKEN: 'not-used', HTTPS_PROXY: 'outside' });
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'file');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.HOME, '/isolated');
  for (const key of ['GH_TOKEN','GITHUB_TOKEN','HTTPS_PROXY','GIT_DIR','GIT_CONFIG_COUNT','NODE_OPTIONS']) {
    assert.equal(Object.hasOwn(env, key), false, key);
  }
});
