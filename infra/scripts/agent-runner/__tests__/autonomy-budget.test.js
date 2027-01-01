'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { localHost } = require('./autonomy-host.helpers');
const { createBudget } = require('../autonomy-budget');
const { projectKey } = require('../autonomy-store');

const cap = { maxConcurrent: 3, maxTasks: 5, maxMinutes: 5, maxCalls: 2, maxCostMicros: 50 };
function setup(t, overrides = {}) {
  const s = localHost(t, { budget: cap });
  const limits = { total: { ...cap }, foreground: { ...cap }, background: { ...cap } };
  const host = { anchor: s.cwd, clock: s.now, readLimits: () => limits, allowControl: () => true,
    readLoad: () => ({}), ...overrides };
  const open = () => createBudget(host);
  const controller = open();
  assert.equal(controller.control('initialize').status, 'READY');
  const job = (name, patch = {}) => ({ cwd: s.cwd, authority: s.authority,
    lane: 'background', action: 'scan', taskId: name, stepId: 'S1', operationId: name,
    durationMs: 20000, calls: 0, costMicros: 0, ...patch });
  const file = path.join(s.ctx.tmp, 'autonomy', projectKey(s.ctx), 'budget.json');
  return { ...s, controller, host, limits, open, job, file };
}

test('X13 AC1.1: rolling budget survives restart, pause does not interrupt a running action', async t => {
  const s = setup(t);
  s.limits.background.maxTasks = 1;
  let ran = 0;
  const first = await s.controller.perform(s.job('a'), async () => {
    ran++;
    s.advance(2700);
    assert.equal(s.open().control('pause').status, 'PAUSED');
    assert.equal(s.open().reserve(s.job('b')).reason, 'PAUSED');
    return 'QA_PENDING';
  });
  assert.equal(first.status, 'SETTLED');
  assert.equal(first.value, 'QA_PENDING');
  assert.equal(first.elapsedMs, 2700);
  assert.equal(s.open().control('initialize').status, 'PAUSED');
  assert.equal(s.open().control('resume').status, 'READY');
  for (let i = 0; i < 3; i++) {
    assert.equal((await s.open().perform(s.job('b'), () => ran++)).reason, 'LANE_TASKS');
  }
  assert.equal(ran, 1);
  assert.equal(s.open().reserve(s.job('a')).reason, 'DUPLICATE_OPERATION');
  assert.equal(s.open().reserve(s.job('b', { lane: 'foreground' })).status, 'RESERVED');
  s.advance(3600001);
  assert.equal(s.open().reserve(s.job('c')).reason, 'FOREGROUND_ACTIVE');
  // This foreground reservation has also exceeded its five-minute allowance.
  // Time does not free an active slot. Reconcile, then age out the actual use.
  assert.equal(s.open().reserve(s.job('d', { lane: 'foreground' })).reason, 'PROJECT_TIME');
  const pending = JSON.parse(fs.readFileSync(s.file, 'utf8')).entries.find(e => e.ended === null);
  s.host.readReceipt = id => ({ id, complete: true, calls: 0, costMicros: 0 });
  assert.equal(s.open().recover(pending.id).elapsedMs, 3600001);
  assert.equal(s.open().reserve(s.job('d', { lane: 'foreground' })).reason, 'PROJECT_TIME');
  s.advance(3600001);
  assert.equal(s.open().reserve(s.job('d', { lane: 'foreground' })).status, 'RESERVED');
});

test('X13 AC1.2: shared host totals across projects and distinct lane and project limits', t => {
  const s = setup(t);
  const second = localHost(t, { budget: cap });
  const other = name => s.job(name, { cwd: second.cwd, authority: second.authority });
  s.limits.background.maxConcurrent = 1;
  assert.equal(s.controller.reserve(s.job('a')).status, 'RESERVED');
  assert.equal(s.open().reserve(other('b')).reason, 'LANE_CONCURRENT');
  s.limits.background.maxConcurrent = 3;
  s.limits.total.maxConcurrent = 1;
  assert.equal(s.open().reserve(other('b')).reason, 'HOST_CONCURRENT');
  s.limits.total.maxConcurrent = 3;
  const grant = { readScopes(i) {
    const scopes = s.authority.readScopes(i);
    scopes.user = { ...scopes.user, budget: { ...cap, maxConcurrent: 1 } };
    return scopes;
  } };
  assert.equal(s.open().reserve(s.job('b', { authority: grant })).reason, 'PROJECT_CONCURRENT');
  assert.equal(s.open().reserve(other('b')).status, 'RESERVED');
  assert.equal(s.open().reserve(s.job('c', { authority: null })).status, 'BLOCKED');
});

test('X13 AC1.3: no hard price cap or no meter means no paid start, use actual receipts', async t => {
  const s = setup(t);
  const paid = name => s.job(name, { calls: 1, costMicros: 40 });
  let calls = 0;
  const run = name => s.open().perform(paid(name), () => ++calls);
  assert.equal((await run('a')).reason, 'METER_REQUIRED');
  s.host.readReceipt = id => ({ id, complete: true, calls: 1, costMicros: 10 });
  assert.equal((await run('a')).reason, 'HARD_CAP_REQUIRED');
  assert.equal(calls, 0);
  s.host.enforceCap = reservation => reservation.costMicros === 40 && reservation.calls === 1;
  assert.equal((await run('a')).costMicros, 10);
  assert.equal((await run('b')).status, 'SETTLED');
  assert.equal((await run('c')).reason, 'PROJECT_CALLS');
  assert.equal(calls, 2);
  assert.equal(s.open().reserve(s.job('bad', { calls: 0, costMicros: 1 })).status, 'BLOCKED');
});

test('X13 AC1.4: invalid receipt or interrupted run stays reserved until independent reconciliation', async t => {
  const s = setup(t, { enforceCap: () => true, readReceipt: () => null });
  const job = s.job('metered', { calls: 1, costMicros: 20 });
  const out = await s.open().perform(job, () => 'provider accepted');
  assert.equal(out.status, 'VERIFY_REQUIRED');
  assert.equal(s.open().reserve(job).reason, 'DUPLICATE_OPERATION');
  s.advance(4000000);
  assert.equal(s.open().recover(out.id).status, 'VERIFY_REQUIRED');
  s.host.readReceipt = id => ({ id, complete: true, calls: 1, costMicros: 21 });
  assert.equal(s.open().recover(out.id).status, 'VERIFY_REQUIRED');
  s.host.readReceipt = id => ({ id, complete: true, calls: 0, costMicros: 0 });
  assert.equal(s.open().recover(out.id).status, 'SETTLED');
  assert.equal(s.open().recover(out.id).status, 'BLOCKED');
  assert.equal(s.open().reserve(s.job('later')).reason, 'PROJECT_TIME');
  s.advance(3600001);
  const error = await s.open().perform(s.job('unknown'), () => { throw Error('private data'); });
  assert.equal(error.status, 'VERIFY_REQUIRED');
  assert.doesNotMatch(fs.readFileSync(s.file, 'utf8'), /private data|provider accepted|metered/);
});

test('X13 AC1.5: pressure, foreground and retry-after block new work, not the current process', async t => {
  const s = setup(t);
  const pressure = {};
  s.host.readLoad = () => pressure;
  pressure.foregroundPending = true;
  assert.equal(s.open().reserve(s.job('a')).reason, 'FOREGROUND_ACTIVE');
  pressure.foregroundPending = false;
  pressure.busy = true;
  assert.equal(s.open().reserve(s.job('a')).reason, 'HOST_BUSY');
  pressure.busy = false;
  assert.equal(s.open().reserve(s.job('a')).reason, 'BACKOFF');
  s.advance(60001);
  const out = await s.open().perform(s.job('a'), () => {
    assert.equal(s.open().backoff(120000).status, 'BACKOFF');
    s.advance(65000);
    return 17;
  });
  assert.equal(out.value, 17);
  assert.equal(s.open().reserve(s.job('b')).reason, 'BACKOFF');
  s.advance(55000);
  s.limits.total.maxMinutes = 1;
  assert.equal(s.open().reserve(s.job('b')).reason, 'HOST_TIME');
});

test('X13 AC1.6: no forged control, no implicit reset, corrupt or missing ledger fails closed', t => {
  const s = setup(t);
  s.host.allowControl = () => false;
  assert.equal(s.open().control('resume').status, 'BLOCKED');
  const saved = fs.readFileSync(s.file, 'utf8');
  assert.equal(s.open().reserve(s.job('a', { durationMs: Infinity })).status, 'BLOCKED');
  assert.equal(s.open().reserve(s.job('a', { action: 'deploy' })).status, 'BLOCKED');
  assert.equal(fs.readFileSync(s.file, 'utf8'), saved);
  const data = JSON.parse(saved);
  data.paused = !data.paused;
  fs.writeFileSync(s.file, JSON.stringify(data));
  assert.equal(s.open().reserve(s.job('a')).status, 'BLOCKED');
  fs.unlinkSync(s.file);
  assert.equal(s.open().reserve(s.job('a')).status, 'BLOCKED');
  assert.equal(fs.existsSync(s.file), false);
});
