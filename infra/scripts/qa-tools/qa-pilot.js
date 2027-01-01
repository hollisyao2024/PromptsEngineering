'use strict';

// Compare every preregistered case. This pure function cannot authorize work.
// Field provenance, cohort selection and rollback evidence belong to the reviewer.
const validCount = n => Number.isSafeInteger(n) && n >= 0;
const requireValue = ok => { if (!ok) throw Error('PILOT_INVALID_SAMPLE'); };
const known = values => !values.includes(null);

function total(values) {
  if (!known(values)) return null;
  const sum = values.reduce((a,b) => a+b,0);
  requireValue(validCount(sum));
  return sum;
}

function median(values) {
  if (!known(values)) return null;
  const sorted = [...values].sort((a,b) => a-b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : sorted[mid-1] / 2 + sorted[mid] / 2;
}

function summarize(plan, rows) {
  requireValue(Array.isArray(rows) && rows.length === plan.size);
  const seen = new Set();
  let correct = 0;
  const outcomes = new Map();
  for (const row of rows) {
    const item = plan.get(row?.id);
    requireValue(item && !seen.has(row.id) && row.input === item.input
      && typeof row.outcome === 'string' && row.outcome.trim()
      && validCount(row.durationMs) && validCount(row.critical)
      && (row.firstPass === null || typeof row.firstPass === 'boolean')
      && [row.interventions, row.humanMs, row.costMicros].every(v => v === null || validCount(v)));
    seen.add(row.id);
    outcomes.set(row.outcome, (outcomes.get(row.outcome) || 0) + 1);
    if (row.outcome === item.expected) correct++;
  }
  const get = key => rows.map(row => row[key]);
  return {
    correct, mismatches: plan.size - correct, outcomes: Object.fromEntries(outcomes),
    critical: total(get('critical')), durationMs: total(get('durationMs')),
    durationMedianMs: median(get('durationMs')), interventions: total(get('interventions')),
    humanMedianMs: median(get('humanMs')), costMicros: total(get('costMicros')),
    firstPassRate: known(get('firstPass')) ? get('firstPass').filter(Boolean).length / plan.size : null,
  };
}

function comparePilot(cases, prior, current, { field = false, rollbackVerified = false } = {}) {
  requireValue(Array.isArray(cases) && cases.length > 0);
  const plan = new Map();
  for (const c of cases) {
    requireValue(typeof c?.id === 'string' && c.id.trim() && !plan.has(c.id)
      && typeof c.input === 'string' && /^[a-f0-9]{64}$/.test(c.input)
      && typeof c.expected === 'string' && c.expected.trim());
    plan.set(c.id, c);
  }
  const before = summarize(plan, prior);
  const after = summarize(plan, current);
  const pairs = plan.size;
  const delta = known([before.interventions, after.interventions])
    ? before.interventions - after.interventions : null;
  const reduction = delta !== null && before.interventions > 0 ? delta / before.interventions : null;
  const complete = [before, after].every(r => known([r.humanMedianMs, r.costMicros, r.firstPassRate]));
  const review = field === true && rollbackVerified === true && pairs >= 10 && after.mismatches === 0
    && complete && reduction !== null && reduction >= 0.30 && after.humanMedianMs <= before.humanMedianMs
    && after.firstPassRate >= before.firstPassRate && after.costMicros <= before.costMicros;
  return { pairs, before, after, delta, reduction, authorized: false,
    decision: after.critical ? 'PAUSE' : review ? 'REVIEW' : 'OBSERVE' };
}

module.exports = { comparePilot };
