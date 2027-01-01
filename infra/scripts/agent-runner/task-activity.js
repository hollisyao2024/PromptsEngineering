'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function stop(reason) {
  throw Object.assign(new Error(reason), { coordinationReason: reason });
}

// Serialize marker creation with isolated resume. Do not hold the task lock
// during the child: a nested QA command may itself need to checkpoint.
function beginExecution(taskDir) {
  if (!fs.lstatSync(taskDir).isDirectory()) throw Error('Invalid execution directory');
  const marker = path.join(taskDir, '.executing-' + randomUUID());
  const token = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  fs.writeFileSync(marker, token, { flag: 'wx' });
  return () => {
    // A killed parent cannot clear this marker. Do not guess whether its
    // children exited: only external verification can resolve such a marker.
    if (!fs.lstatSync(taskDir).isDirectory() || !fs.lstatSync(marker).isFile()
      || fs.readFileSync(marker, 'utf8') !== token) stop('EXEC_RECORD_CHANGED');
    fs.unlinkSync(marker);
  };
}

function requireStopped(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) stop('OWNER_UNKNOWN');
  try { process.kill(pid, 0); }
  catch (error) {
    if (error.code === 'ESRCH') return;
    stop('OWNER_UNKNOWN');
  }
  stop('ACTIVE_OWNER');
}

function checkActivity(taskDir, state) {
  if (fs.readdirSync(taskDir).some(name => name.startsWith('.executing-'))) stop('EXEC_IN_FLIGHT');
  for (const step of state.steps) {
    if (step.status === 'running') requireStopped(step.executor_pid);
  }
  if (state.autonomy_claim) requireStopped(state.autonomy_claim.pid);
  if (state.isolated_owner) requireStopped(state.isolated_owner.pid);
}

module.exports = { beginExecution, checkActivity, stop };
