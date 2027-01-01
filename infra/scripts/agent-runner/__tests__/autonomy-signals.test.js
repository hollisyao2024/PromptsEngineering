'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { localHost } = require('./autonomy-host.helpers');
const { pollSignals, prioritize, inputChange } = require('../autonomy-signals');
const { scan } = require('../autonomy-scan');
const task = require('../agent-task');

function setup(t, overrides) {
  const s = localHost(t, overrides);
  const first = scan([], task, s.cwd);
  const file = path.join(s.ctx.tmp, 'autonomy', first.projectId, 'signals.json');
  const poll = (options = {}) => pollSignals({ cwd: s.cwd, now: s.now(), authority: s.authority, ...options });
  return { ...s, poll, file, first, data: () => fs.readFileSync(file, 'utf8') };
}

test('X12 AC1.1: merge three notifications and missed periods, rebuild from the actual claim', t => {
  const s = setup(t);
  const key = s.first.candidates.find(x => x.failureKind === 'NO_ATOMIC_AC').key;
  const events = ['src/private1', 'src/private1', 'src/private1'];
  const first = s.poll({ events });
  assert.equal(first.status, 'CLAIMED');
  assert.equal(first.taskId, 'claim-' + key);
  assert.equal(first.acceptance, 'UNVERIFIED');
  assert.equal(first.authorized, false);
  assert.doesNotMatch(s.data(), /private1|NO_ATOMIC_AC/);
  assert.equal(s.poll({ events }).status, 'OBSERVED');
  s.advance(61 * 60 * 1000);
  assert.equal(s.poll().trigger, 'periodic');
  const checkpoint = s.data();
  assert.equal(s.poll().status, 'IDLE');
  assert.equal(s.data(), checkpoint);
  fs.unlinkSync(s.file);
  assert.equal(s.poll().status, 'OBSERVED');
  assert.ok(JSON.parse(s.data()).pending.some(row => row.key === key && row.taskId === first.taskId));
  assert.equal(s.tasks().length, 1);
  assert.equal(s.tasks()[0].autonomy_claim.generation, 1);
  const saved = s.data();
  assert.equal(scan([], task, s.cwd).status, 'OK');
  assert.equal(s.data(), saved);
});

test('X12 AC1.2: no self-wakeup, a new revision still exposes a regression', t => {
  const s = setup(t);
  const original = s.poll();
  const old = s.data();
  const noise = ['.git/index', '.git/logs/HEAD', 'cache/test-x', 'artifacts/a', 'reports/a.log',
    'tmp/agent-task-runs/t/state.json', 'tmp/autonomy/key/signals.json', 'node_modules\\x\\index.js',
    '../other/src', 'C:\\private', '/tmp', '.cache/data'];
  for (const file of noise) assert.equal(inputChange(file), false, file);
  assert.equal(s.poll({ events: noise }).status, 'IDLE');
  assert.equal(s.data(), old);
  assert.equal(inputChange('.git/refs/heads/main'), true);
  assert.equal(inputChange('src/store/cache/key.js'), true);
  s.git('commit', '--allow-empty', '-qm', 'fix introduces a new observation');
  const next = s.poll({ events: ['src/fix.js'] });
  assert.equal(next.trigger, 'change');
  assert.equal(next.status, 'OBSERVED');
  assert.ok(next.changed.includes(original.key));
  assert.equal(JSON.parse(s.data()).revision, s.git('rev-parse', 'HEAD'));
  assert.equal(s.tasks().length, 1);
});

test('X12 AC1.3: user first, then reproduced defects, missing evidence and optimizations', t => {
  const rows = [
    { key: 'a', ruleId: 'improve', classification: 'optimization' },
    { key: 'b', ruleId: 'ac', classification: 'missing_evidence' },
    { key: 'c', ruleId: 'ac', classification: 'deviation', failureKind: 'ASSERTION_FAILED' },
    { key: 'd', ruleId: 'task', subject: 'urgent', classification: 'missing_evidence' },
  ];
  assert.deepEqual(prioritize(rows, new Set(['urgent'])).map(x => x.key), ['d', 'c', 'b', 'a']);
  const s = setup(t);
  s.start('urgent');
  const result = s.poll();
  assert.equal(result.status, 'YIELDED');
  assert.equal(result.taskId, 'urgent');
  assert.equal(s.tasks().length, 1);
  assert.doesNotMatch(s.data(), /private goal/);
  assert.ok(JSON.parse(s.data()).pending.some(x => x.taskId === null));
});

test('X12 AC1.4: denied grant, corrupt state, dirty checkout and occupied lock do not advance', t => {
  const s = setup(t);
  assert.equal(s.poll({ authority: null }).status, 'BLOCKED');
  assert.equal(fs.existsSync(s.file), false);
  const deny = { readScopes: i => i.effects.includes('claim') ? {} : s.authority.readScopes(i) };
  assert.equal(s.poll({ authority: deny }).status, 'BLOCKED');
  assert.equal(fs.existsSync(s.file), false);
  assert.equal(s.tasks().length, 0);
  assert.equal(s.poll().status, 'CLAIMED');
  const old = s.data();
  const lock = path.join(path.dirname(s.file), 'signals.lock');
  fs.mkdirSync(lock);
  assert.equal(s.poll({ manual: true }).reason, 'LOCK_UNCERTAIN');
  assert.equal(s.data(), old);
  fs.rmdirSync(lock);
  const other = path.join(s.cwd, 'dirty');
  fs.writeFileSync(other, 'not a trigger command');
  assert.equal(s.poll({ manual: true }).status, 'BLOCKED');
  assert.equal(s.data(), old);
  fs.unlinkSync(other);
  fs.writeFileSync(s.file, '{}');
  assert.equal(s.poll({ manual: true }).status, 'BLOCKED');
  assert.equal(s.data(), '{}');
});

test('X12 AC1.5: observation and disabled settings cannot create a cursor or a task', t => {
  const o = setup(t, { mode: 'observe' });
  assert.equal(o.poll({ manual: true }).status, 'OBSERVED');
  assert.equal(fs.existsSync(o.file), false);
  assert.equal(o.tasks().length, 0);
  const d = setup(t, { enabled: false });
  assert.equal(d.poll({ manual: true }).status, 'DISABLED');
  assert.equal(fs.existsSync(d.file), false);
  const s = setup(t, { signals: { changes: false, intervalMinutes: 10 } });
  assert.equal(s.poll().status, 'CLAIMED');
  assert.equal(s.poll({ events: ['src/page.js'] }).status, 'IDLE');
  s.advance(600000);
  assert.equal(s.poll().trigger, 'periodic');
});
