'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { orderedStepEvidence } = require('../shared/task-evidence');

const PREFIX = 'QA_AUTO_EVENT=';
function unresolved() {
  const err = new Error('unknown or unresolved QA command outcome; verify before replay');
  err.code = 'QA_AUTO_UNKNOWN';
  throw err;
}

function verifyLog(dir, ref) {
  const match = /^evidence\/(qa-auto-[0-9a-f-]{36}\.log) sha256=([a-f0-9]{64})$/u.exec(ref);
  if (!match) return false;
  const file = path.join(dir, match[1]);
  try {
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) return false;
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') === match[2];
  } catch { return false; }
}

// Reconstruct the ledger from command pairs, never from summaries or the
// largest round number. Old invocations could start numbering at one again.
function restoreCycle(state, binding, checkLog) {
  if (state.task_id !== binding.task_id) throw new Error('QA history task mismatch');
  const history = { repairs: 0, generated: false, logs: [] };
  let pending;
  for (const [i, line] of orderedStepEvidence(state).entries()) {
    if (!line.startsWith(PREFIX)) continue;
    const event = JSON.parse(line.slice(PREFIX.length));
    if (event.task_id !== binding.task_id || event.step_id !== state.evidence_order?.[i]?.step_id
        || !['generate', 'repair', 'test'].includes(event.stage) || !event.name || !event.scope
        || !Number.isSafeInteger(event.round) || event.round < 0 || !Array.isArray(event.command)
        || !event.command.length) throw new Error('invalid QA history or step binding');
    const selected = event.step_id === binding.step_id && event.scope === binding.scope;
    const id = JSON.stringify([event.step_id, event.scope, event.config_digest, event.specs_digest,
      event.stage, event.round, event.name, event.command]);
    if (event.status === 'started') {
      if (pending) unresolved();
      pending = id;
      continue;
    }
    // A previous unknown command in this worktree can affect any scope.
    if (event.status !== 'completed' || pending !== id || !Number.isInteger(event.exit_code)) unresolved();
    pending = undefined;
    if (!selected) continue;
    if (event.config_digest !== binding.config_digest || event.specs_digest !== binding.specs_digest) {
      throw new Error('QA configuration/specification drift; re-plan before continuing');
    }
    if (!checkLog(event.evidence)) throw new Error('missing or altered QA command log');
    history.logs.push(event.evidence);
    if (event.stage === 'generate') history.generated = event.exit_code === 0;
    else if (!history.generated) throw new Error('missing successful QA generation');
    if (event.stage === 'repair') history.repairs++;
  }
  if (pending) unresolved();
  return history;
}

module.exports = { restoreCycle, verifyLog };
