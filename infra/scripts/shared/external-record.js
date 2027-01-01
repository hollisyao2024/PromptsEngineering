'use strict';

const { createHash } = require('node:crypto');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hex = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
function check(ok) { if (!ok) throw Error('EXTERNAL_RECORD_INVALID'); }

// Provider acceptance, deployment, actual version and customer-visible
// behavior are independent observations. A command exit code proves none.
function classifyExternal(wants, row) {
  if (!row || row.operationId !== wants.operationId) return 'VERIFY_REQUIRED';
  if (row.targetId !== wants.targetId) return 'TARGET_CHANGED';
  if (row.phase === 'submitted') return 'WAITING_REVIEW';
  if (row.phase === 'approved') return 'WAITING_RELEASE';
  if (row.phase !== 'deployed') return 'VERIFY_REQUIRED';
  if (row.revision !== wants.revision) return 'VERSION_MISMATCH';
  if (row.healthy !== true) return 'UNHEALTHY';
  if (row.observed !== wants.expected) return 'PATH_FAILED';
  return 'VERIFIED';
}

function identity(record, taskId) {
  return hash([taskId, record.step, record.intent, record.target, record.targetId, record.expected, record.revision]);
}
function validateRecord(row, taskId) {
  check(row?.version === 1 && hex(row.intent) && hex(row.expected) && hex(row.targetId)
    && ['test','staging'].includes(row.target) && typeof row.revision === 'string' && /^[0-9a-f]{40}$/.test(row.revision)
    && /^S[1-9][0-9]*$/.test(row.step) && row.operationId === identity(row, taskId)
    && Array.isArray(row.events) && row.events.length > 0);
  row.events.forEach((event, index) => {
    check(Number.isSafeInteger(event?.at) && event.at > 0 && (index === 0
      ? event.status === 'INTENT' && event.observation === null
      : event.status === classifyExternal(row, event.observation)));
  });
  return row.events.at(-1).status;
}

// Write under the same lock as checkpoints. A second worker may observe a
// pending intent but cannot append another one, even across a process restart.
function journal(ctx, plan, spec) {
  const task = require('../agent-runner/agent-task');
  const binding = { version: 1, step: plan.stepId, intent: plan.intentId, target: plan.target,
    revision: plan.revision, targetId: spec.targetId, expected: spec.expected };
  binding.operationId = identity(binding, ctx.taskId);
  let saved = task.readTaskState(ctx).external;
  if (saved) check(validateRecord(saved, ctx.taskId) && saved.operationId === binding.operationId);
  function append(observation) {
    const status = saved ? classifyExternal(binding, observation) : 'INTENT';
    const next = { ...binding, events: [...(saved?.events || []), { status, observation, at: Date.now() }] };
    validateRecord(next, ctx.taskId);
    task.withTaskLock({ ...ctx, strict: true }, () => {
      const current = task.readTaskState(ctx);
      check(current.status === 'running' && current.current_phase === 'ops' && current.current_step === binding.step
        && current.steps.some(s => s.id === binding.step && s.status === 'running' && s.replay === 'verify_first')
        && JSON.stringify(current.external) === JSON.stringify(saved));
      current.external = next;
      current.updated_at = new Date().toISOString();
      task.writeAtomicState({ ...ctx, state: current });
    });
    saved = next;
    return status;
  }
  return { binding, started: () => Boolean(saved), append };
}
module.exports = { journal, classifyExternal, validateRecord, hex };
