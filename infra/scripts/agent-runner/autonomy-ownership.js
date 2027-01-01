'use strict';

// The task ref lives in the project's own remote namespace. Authorization is
// still local to one clone, one task and one explicit shared budget reservation.
const { createHash } = require('node:crypto');
const { createGitRunner } = require('../ops-tools/deploy-guard-git');
const { resolveRemoteConfig, resolveMachineIdentity, assertRemoteHolder } = require('./task-remote');
const { stop } = require('./task-activity');

function coordinated(config, state) {
  return Boolean(state?.remote || (config.git?.mode !== 'local' && config.task?.remote?.enabled));
}

function originId(root) {
  const git = createGitRunner({ repoRoot: root, cwd: root });
  const url = flags => {
    const result = git(['remote', 'get-url', ...flags, '--all', 'origin']);
    const value = result.stdout.trim();
    if (result.status !== 0 || !value || /[\r\n]/.test(value)) stop('REMOTE_TARGET');
    return value;
  };
  const pull = url([]);
  if (pull !== url(['--push'])) stop('REMOTE_TARGET');
  return createHash('sha256').update(pull).digest('hex');
}

function requireOwner(ctx, state, authority, action, claiming = false) {
  if (!coordinated(ctx.config, state)) return;
  const cfg = resolveRemoteConfig(ctx.config);
  if (!cfg.enabled || cfg.error || cfg.mode !== 'enforce' || cfg.remote !== 'origin'
      || !ctx.config.autonomy?.actions?.includes('coordinate')) stop('REMOTE_COORDINATION_REQUIRED');
  const root = ctx.root || ctx.projectRoot;
  const remoteId = originId(root);
  const taskId = state.task_id;
  // A local spending ledger cannot account for another machine. The trusted
  // host must confirm this exact reservation, including any previous usage.
  if (authority?.confirmCoordination?.({ taskId, remoteId, action, epoch: state.remote?.epoch ?? null }) !== true
      || originId(root) !== remoteId) stop('SHARED_BUDGET_REQUIRED');
  if (claiming) return; // the CAS inside createTask is the first owner check
  const result = assertRemoteHolder({ git: createGitRunner({ repoRoot: root, cwd: root }), cfg, taskId,
    binding: state.remote, identity: resolveMachineIdentity(), autonomous: true });
  if (result.status !== 'OK' || result.blocked) stop('REMOTE_' + result.status);
  return result.record;
}

// Read the task again for every journal write. A prior preview cannot be reused.
function executionAllowed(plan, cwd, authority) {
  if (!plan.allowed) return false;
  try {
    const { primaryContext, readLocalTasks } = require('./autonomy-inspect');
    const ctx = primaryContext(cwd);
    const [state] = readLocalTasks(ctx, plan.taskId, require('./agent-task'));
    if (!state || coordinated(ctx.config, state) !== plan.effects.includes('coordinate')) return false;
    requireOwner(ctx, state, authority, plan.action);
    return true;
  } catch { return false; }
}

module.exports = { coordinated, originId, requireOwner, executionAllowed };
