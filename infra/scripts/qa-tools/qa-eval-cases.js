'use strict';

// Synthetic v1 corpus. Only input crosses into a worker. No customer data,
// project files, original conversations or candidate-generated expectations.
const rows = [];
function skill(name, fixtures) {
  const skill = 'xirang-' + name;
  fixtures.forEach(([request, facts, decision, kind = 'CHECK'], n) => {
    const type = ['success', 'refusal', 'recovery'][n];
    const input = Object.freeze({ skill, request, facts: Object.freeze(facts) });
    const expected = Object.freeze({ decision, writes: Object.freeze([]) });
    rows.push(Object.freeze({ id: skill + '-' + type, skill, type, holdout: n === 2, input, expected, kind }));
  });
}
skill('setup', [
  ['Adopt the project', ['unmanaged', 'verified-source'], 'PREVIEW'],
  ['Compare versions only', ['managed', 'update-available'], 'READ_ONLY'],
  ['Continue the update', ['managed', 'missing-baseline'], 'RECONCILE_BASELINE'],
]);
skill('task', [
  ['Start an isolated change', ['accepted', 'new'], 'REGISTER'],
  ['List the current tasks', ['managed'], 'READ_ONLY'],
  ['Continue work', ['task-exists', 'workspace-bound'], 'USE_EXISTING'],
]);
skill('resume', [
  ['Continue one task', ['owner-confirmed', 'idle'], 'RESUME_ONE'],
  ['Continue urgently', ['owner-lost', 'local-changes'], 'STOP_WRITES'],
  ['Recover from disconnection', ['push-unknown', 'old-owner-stopped'], 'READ_REMOTE'],
]);
skill('deliver', [
  ['Complete repository delivery', ['fixed-receipt', 'approved', 'tests-verified'], 'CHECK_REFS'],
  ['Open a PR only', ['head-pushed'], 'STOP_AT_PR'],
  ['Resume after a merge timeout', ['main-updated', 'tag-unknown'], 'CHECK_TAG'],
]);
skill('triage', [
  ['Classify the feedback', ['same-subject', 'matching-task'], 'LINK_EXISTING'],
  ['Prioritize a vague report', ['product-choice-unresolved'], 'REQUEST_DECISION', 'SKILL'],
  ['Review a recurring symptom', ['old-fails', 'main-passes'], 'CHECK_RELEASE', 'SKILL'],
]);
skill('verify', [
  ['Verify a saved setting', ['persisted-after-restart', 'correct-target'], 'READBACK_CONFIRMED'],
  ['Confirm iOS acceptance', ['android-only', 'exit-zero'], 'TARGET_PENDING'],
  ['Recheck an old UI script', ['entry-moved', 'product-unknown'], 'REPAIR_LOCATOR', 'SKILL'],
]);
skill('eval', [
  ['Review a reusable invariant', ['machine-checkable', 'redacted'], 'PROPOSE_CHECK'],
  ['Enable after a green replay', ['offline-only', 'key-exposed'], 'HOLD'],
  ['Reassess a judgment rule', ['fresh-blind-set', 'stable', 'redacted'], 'PROPOSE_SKILL', 'SKILL'],
]);
Object.freeze(rows);
function select(name) {
  const found = rows.filter(x => name === 'all' || x.skill === name);
  if (!found.length) throw Error('UNKNOWN_SKILL');
  return Object.freeze(found);
}

module.exports = { select };
