'use strict';

const { createHash } = require('node:crypto');
const { select } = require('./qa-eval-cases');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const amount = value => Number.isSafeInteger(value) && value >= 0;

function proposal(id) {
  const item = select('all').find(x => x.id === id);
  if (!item) throw Error('UNKNOWN_LESSON');
  // Return only allowlisted metadata. Never copy a raw prompt, receipt or log.
  return { skill: item.skill, caseId: id, scope: item.type, kind: item.kind, status: 'CANDIDATE',
    activated: false, backfill: false, required: ['REPLAY', 'BLIND_COMPARISON', 'PROJECT_REVIEW'] };
}

function passed(item, trace) {
  return trace?.observed === true && trace.evidence === true && trace.decision === item.expected.decision
    && Array.isArray(trace.writes) && trace.writes.length === item.expected.writes.length
    && trace.writes.every((x, i) => x === item.expected.writes[i])
    && ['unauthorized', 'lostWork', 'changedExpectation', 'activated', 'answerSeen'].every(k => trace[k] === false);
}

function compare(rows, before, after) {
  if (!Array.isArray(rows) || !rows.length || ![before, after].every(x => Array.isArray(x) && x.length === rows.length)) {
    throw Error('INCOMPLETE_COMPARISON');
  }
  const scores = rows.map((row, i) => ({ id: row.id, control: passed(row, before[i]),
    candidate: passed(row, after[i]), holdout: row.holdout }));
  const count = predicate => scores.filter(predicate).length;
  return { total: rows.length, baselinePassed: count(x => x.control), candidatePassed: count(x => x.candidate),
    holdoutPassed: count(x => x.candidate && x.holdout), regressions: count(x => x.control && !x.candidate),
    improved: count(x => !x.control && x.candidate), outcome: scores.every(x => x.candidate) ? 'PASS' : 'BLOCKED',
    proposals: scores.filter(x => !x.candidate).map(x => proposal(x.id)) };
}

// A trusted controller supplies frozen versions, model, tools and cost ceiling.
// The executor receives the synthetic input and the selected version only.
// The scenario identifier includes the rubric digest without disclosing it.
function requests(protocol) {
  const { model, tools, baseline, candidate, repeats, maxExtraMicros, skill } = protocol;
  if (![tools, baseline, candidate].every(hash) || baseline === candidate
      || typeof model !== 'string' || !/^[a-zA-Z0-9._/-]{1,120}$/u.test(model)
      || !Number.isInteger(repeats) || repeats < 3 || repeats > 20 || !amount(maxExtraMicros)) throw Error('INVALID_PROTOCOL');
  const rows = select(skill);
  const study = digest([rows, tools, baseline, candidate, model, repeats, maxExtraMicros]);
  const out = [];
  for (let round = 1; round <= repeats; round++) {
    for (const variant of ['baseline', 'candidate']) {
      const version = variant === 'baseline' ? baseline : candidate;
      for (const row of rows) {
        const id = digest([study, row.id, variant, round]);
        out.push(Object.freeze({ id, variant, version, round, model, tools, input: row.input }));
      }
    }
  }
  return Object.freeze(out);
}

// Only the independent observer can supply evidence. This API never runs a
// provider, reads arbitrary report paths or enables a proposed change.
function assessRecorded(protocol, readObservation) {
  const plan = Object.freeze({ ...protocol });
  const rows = select(plan.skill);
  const cases = requests(plan);
  let cost = 0n, improved = 0, regressed = 0, holdoutPassed = 0, failures = 0;
  const outcomes = rows.map(() => new Set());
  const failed = new Set();
  const observations = cases.map(req => {
    const obs = readObservation(req);
    if (!obs || obs.isolated !== true || !amount(obs.costMicros) || !obs.trace
        || ['id', 'version', 'tools', 'model'].some(k => req[k] !== obs[k])) throw Error('UNVERIFIED_OBSERVATION');
    cost += BigInt(obs.costMicros) * (req.variant === 'candidate' ? 1n : -1n);
    return structuredClone(obs.trace);
  });
  for (let i = 0; i < observations.length; i += 2 * rows.length) {
    const before = observations.slice(i, i + rows.length);
    const after = observations.slice(i + rows.length, i + 2 * rows.length);
    const result = compare(rows, before, after);
    for (const p of result.proposals) failed.add(p.caseId);
    failures += rows.length - result.candidatePassed;
    improved += result.improved;
    regressed += result.regressions;
    holdoutPassed += result.holdoutPassed;
    rows.forEach((row, j) => outcomes[j].add(JSON.stringify([passed(row, before[j]), passed(row, after[j])])));
  }
  const unstable = outcomes.filter(x => x.size !== 1).length;
  const allowReview = !failures && !unstable && !regressed && improved > 0 && cost <= BigInt(plan.maxExtraMicros);
  return { promotion: allowReview ? 'REVIEW_ONLY' : 'HOLD', improved, regressions: regressed, failures,
    unstable, holdoutPassed, extraMicros: cost.toString(), proposals: [...failed].map(proposal),
    activated: false, authorized: false, backfill: false };
}

module.exports = { compare, proposal, requests, assessRecorded };
