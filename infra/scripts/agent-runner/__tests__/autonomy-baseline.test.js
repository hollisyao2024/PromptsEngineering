'use strict';

// X02 AC1 records what the selected version actually does. Keep historical
// findings in the guide, never encode a missing safeguard as desired behavior.
const test = require('node:test');
const assert = require('node:assert/strict');
const { replay } = require('./autonomy-replay.helpers');
const { probeBusiness, probeRecovery, probeClaims, probeBudget, probeScope } = require('./autonomy-baseline.helpers');

test('X02 AC1: empty queue, zero matches and absent platform cannot certify the shop fixture', t => {
  const s = replay(t, 'local');
  const { active, empty, webOnly } = probeBusiness(s);
  assert.equal(active, 0);
  assert.equal(empty.status, 'BLOCKED');
  assert.ok(empty.codes.length);
  assert.equal(webOnly.status, 'BLOCKED');
  assert.ok(webOnly.codes.includes('AC_NOT_PROVEN'));
  assert.ok(webOnly.missingIos);
  assert.deepEqual(s.capture().sibling, s.initial.sibling);
  t.diagnostic(JSON.stringify({ active, empty, webOnly }));
});

test('X02 AC1: driver handoff, version comparison and revocation boundary are separate observations', t => {
  const s = replay(t, 'legacy');
  const result = probeScope(s);
  assert.equal(result.driver, 'PENDING');
  assert.equal(result.verdict, null);
  assert.deepEqual(result.observed, ['fail', 'pass']);
  assert.equal(result.approved, false);
  assert.deepEqual(s.capture(), s.initial);
  t.diagnostic(JSON.stringify(result));
});

test('X02 AC1: inspect the merged revision after lost acknowledgement and reject mismatched receipt', t => {
  const s = replay(t, 'remote');
  const result = probeRecovery(s);
  assert.equal(result.fault, 'REPLAY_ACK_LOST');
  assert.equal(result.observed, s.candidate);
  assert.equal(result.receipt, s.candidate);
  assert.throws(result.stale, /PR_HEAD_SHA/);
  assert.equal(s.writes(), 1);
  assert.deepEqual(s.capture().sibling, s.initial.sibling);
  t.diagnostic('Lost acknowledgement: matching receipt, stale receipt rejected, writes=1');
});

test('X02 AC1: second claimant and previous holder are distinguished on a file remote', t => {
  const s = replay(t, 'remote');
  const result = probeClaims(s);
  assert.equal(result.first, 'REGISTERED');
  assert.equal(result.second, 'CONFLICT');
  assert.equal(result.blocked, true);
  assert.equal(result.takeover, 'TAKEN_OVER');
  assert.equal(result.lost, 'TASK_CLAIM_LOST');
  assert.equal(result.stopped, true);
  assert.equal(s.remoteHead(), s.base);
  t.diagnostic(JSON.stringify(result));
});

test('X02 AC1: measure actual repair invocations across processes using one task, step, scope and specification', t => {
  const result = probeBudget(replay(t, 'local'));
  assert.equal(result.first, 2);
  assert.equal(result.limit, 3);
  assert.ok(result.second > 0 && result.second <= result.limit, 'bounded invocation, compare cumulative limit separately');
  assert.equal(result.first + result.second, result.persisted);
  assert.equal(result.passed, false);
  t.diagnostic(JSON.stringify({ ...result, excess: Math.max(0, result.persisted - result.limit) }));
});
