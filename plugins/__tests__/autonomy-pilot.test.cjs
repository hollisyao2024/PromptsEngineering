'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { comparePilot } = require('../../infra/scripts/qa-tools/qa-pilot');
const { cases, runBatch } = require('./pilot-scenarios.cjs');

test('X22 AC1.1 ten paired scenarios on two disposable installed versions, with every failure retained', async t => {
  const prior = await runBatch(t, true);
  const current = await runBatch(t, false);
  const result = comparePilot(cases, prior.rows, current.rows);
  t.diagnostic('PILOT_DATA=' + JSON.stringify({ prior, current, result }));
  assert.equal(prior.version, '3.17.40');
  assert.equal(result.pairs, 10);
  assert.equal(prior.rows[1].outcome, 'repairs-5');
  assert.equal(current.rows[1].outcome, 'repairs-3');
  assert.equal(prior.rows[9].outcome, 'downgrade-allowed');
  assert.equal(current.rows[9].outcome, 'downgrade-blocked');
  assert.equal(result.before.correct, 8);
  assert.equal(result.after.correct, 10);
  assert.equal(result.after.interventions, null);
  assert.equal(result.after.humanMedianMs, null);
  assert.equal(result.after.costMicros, null);
  assert.equal(result.decision, 'OBSERVE');
  assert.equal(result.authorized, false);
  assert.equal(current.observed, true);
  assert.equal(prior.preserved && current.preserved, true);
});

test('X22 AC1.2 require complete comparable evidence, no automatic approval, no benefit from dropping hard cases', () => {
  const make = n => cases.map(c => ({ id: c.id, input: c.input, outcome: c.expected, durationMs: 200,
    firstPass: true, interventions: n, humanMs: 100, costMicros: 10, critical: 0 }));
  const before = make(2);
  const after = make(1);
  const score = () => comparePilot(cases, before, after, { field: true, rollbackVerified: true });
  assert.equal(score().decision, 'REVIEW');
  assert.equal(score().authorized, false);
  assert.equal(score().reduction, 0.5);
  assert.equal(comparePilot(cases, before, after).decision, 'OBSERVE');
  for (const patch of [{ critical: 1 }, { outcome: 'unverified' }, { humanMs: null }, { costMicros: null },
    { interventions: null }, { firstPass: null }]) {
    const sample = after[0];
    after[0] = { ...sample, ...patch };
    assert.notEqual(score().decision, 'REVIEW');
    after[0] = sample;
  }
  for (const patch of [{ id: after[1].id }, { input: 'changed' }, { interventions: -1 }, { durationMs: NaN }]) {
    const sample = after[0];
    after[0] = { ...sample, ...patch };
    assert.throws(score, /PILOT/);
    after[0] = sample;
  }
  assert.equal(comparePilot(cases, make(0), after).reduction, null);
  after.pop();
  assert.throws(score, /PILOT/);
});

test('X22 AC1.3 keep exact boundary, cost, critical incidents and failed cohorts visible', () => {
  const options = { field: true, rollbackVerified: true };
  const make = n => cases.map(c => ({ id: c.id, input: c.input, outcome: c.expected, durationMs: 200,
    firstPass: true, interventions: n, humanMs: 100, costMicros: 10, critical: 0 }));
  const sample = patch => {
    const rows = make(7).reverse();
    Object.assign(rows[0], patch);
    return comparePilot(cases, make(10), rows, options);
  };
  assert.equal(sample({}).decision, 'REVIEW');
  assert.equal(sample({}).reduction, 0.30);
  assert.equal(sample({ critical: 1 }).decision, 'PAUSE');
  for (const patch of [{ firstPass: false }, { costMicros: 11 }, { interventions: 8 }]) {
    assert.equal(sample(patch).decision, 'OBSERVE');
  }
  assert.equal(comparePilot(cases, make(10), make(7), { field:true }).decision, 'OBSERVE');
  const short = make(7).slice(1);
  assert.equal(comparePilot(cases.slice(1), make(10).slice(1), short, options).decision, 'OBSERVE');
  const unresolved = make(7);
  const codes = ['failed','skipped','no-data','waiting-external','incomplete','not-applicable'];
  for (const [i, code] of codes.entries()) unresolved[i].outcome = code;
  const result = comparePilot(cases, make(10), unresolved, options);
  assert.equal(result.decision, 'OBSERVE');
  assert.equal(result.after.mismatches, 6);
  for (const code of codes) assert.equal(result.after.outcomes[code], 1);
  const zero = comparePilot(cases, make(0), make(1), options);
  assert.equal(zero.delta, -10);
  assert.equal(zero.decision, 'OBSERVE');
  assert.throws(() => sample({ costMicros: Number.MAX_SAFE_INTEGER }), /PILOT/);
});
