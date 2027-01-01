'use strict';

// Shape and limits only. Defaults live in the distributed config.example.json.
// A valid declaration never constitutes approval to run an action.
const ACTIONS = new Set(['inspect', 'scan', 'claim', 'coordinate', 'handoff', 'resume', 'diagnose', 'test', 'repair',
  'commit', 'push', 'pr', 'merge', 'tag', 'cleanup', 'deploy', 'verify-environment']);
const TARGETS = new Set(['local', 'test', 'staging', 'production']);

function invalid(field) {
  const error = new Error('Invalid autonomy setting: ' + field);
  error.code = 'INVALID_AUTONOMY';
  error.field = field;
  throw error;
}

function shape(value, keys, field) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype
      || Object.keys(value).some(key => !keys.includes(key))) invalid(field);
}

function bounded(value, field, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(field);
}

function validateAutonomy(value) {
  shape(value, ['enabled', 'mode', 'signals', 'actions', 'targets', 'budget', 'evidence'], 'autonomy');
  if (typeof value.enabled !== 'boolean') invalid('autonomy.enabled');
  if (!['observe', 'execute'].includes(value.mode)) invalid('autonomy.mode');
  for (const [field, allowed] of [['actions', ACTIONS], ['targets', TARGETS]]) {
    const list = value[field];
    if (!Array.isArray(list) || list.length !== new Set(list).size || list.some(x => !allowed.has(x))) {
      invalid('autonomy.' + field);
    }
  }
  shape(value.signals, ['changes', 'intervalMinutes'], 'autonomy.signals');
  if (typeof value.signals.changes !== 'boolean') invalid('autonomy.signals.changes');
  bounded(value.signals.intervalMinutes, 'autonomy.signals.intervalMinutes', 1, 525600);
  shape(value.budget, ['maxConcurrent', 'maxTasks', 'maxMinutes', 'maxCalls', 'maxCostMicros'], 'autonomy.budget');
  for (const key of ['maxConcurrent', 'maxTasks', 'maxMinutes', 'maxCalls', 'maxCostMicros']) {
    bounded(value.budget[key], 'autonomy.budget.' + key, 0, Number.MAX_SAFE_INTEGER);
  }
  shape(value.evidence, ['retainDays'], 'autonomy.evidence');
  bounded(value.evidence.retainDays, 'autonomy.evidence.retainDays', 0, 36500);
  return value;
}

module.exports = { validateAutonomy };
