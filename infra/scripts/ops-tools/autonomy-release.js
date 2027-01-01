'use strict';

const { spawnSync } = require('node:child_process');
const task = require('../agent-runner/agent-task');
const { originId, executionAllowed } = require('../agent-runner/autonomy-ownership');
const { planAction } = require('../shared/autonomy-policy');
const { journal, hex } = require('../shared/external-record');
const { createGitRunner, prepareGuardedShip, executeGuardedShip, resolveGuardConfig,
  fetchSnapshot, runReadDeployedCommand } = require('./deploy-guard');

function check(ok) { if (!ok) throw Error('EXTERNAL_UNVERIFIED'); }
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

function release({ cwd, config, action, env, rawCommand, authority, argv }) {
  let log;
  try {
    const guard = resolveGuardConfig(config, env, '', action);
    const command = /^node ((?:[\w-]+\/)*[\w-]+\.(?:js|cjs|mjs)) \{source_args\}$/.exec(rawCommand);
    check(['ship','cd'].includes(action) && ['test','staging'].includes(env) && guard.enabled && !guard.error
      && guard.remote === 'origin' && command && config.ops.deployEnabled === true && !process.env.DEPLOY_ALLOW_ROLLBACK);
    const request = { taskId: authority.taskId, cwd, kind: 'ops', args: argv };
    const plan = planAction(request, authority.readScopes);
    const spec = structuredClone(authority.external);
    check(plan.allowed && plan.target === env && plan.effects.includes('deploy') && plan.effects.includes('verify-environment')
      && sha(plan.revision) && hex(spec?.targetId) && hex(spec.expected));
    const remoteId = originId(cwd);
    log = journal({ ...task.runtimeContext(cwd), taskId: authority.taskId }, plan, spec);
    const { operationId, targetId, revision } = log.binding;
    const context = { operationId, targetId, revision, remoteId, target: env, expected: spec.expected, intentId: plan.intentId };
    function permit(stage, write = false) {
      check(authority.confirmExternal?.({ ...context, stage }) === true);
      if (write) {
        const fresh = planAction(request, authority.readScopes);
        check(fresh.intentId === plan.intentId && executionAllowed(fresh, cwd, authority) && originId(cwd) === remoteId);
      }
    }
    function read(kind) {
      permit(kind);
      const row = authority.observeExternal({ ...context, kind });
      check(row?.kind === kind && row.targetId === targetId);
      return row;
    }
    const git = createGitRunner({ repoRoot: cwd, cwd });
    const childEnv = { ...process.env, AGENT_ENV: env, AGENT_OPS_ACTION: action, AGENT_DEPLOY_SHA: revision,
      AGENT_OPERATION_ID: operationId, AGENT_TARGET_ID: targetId, XIRANG_AUTONOMOUS: '1' };
    const readDeployed = () => {
      const row = read('version');
      check(row.value === '' || sha(row.value));
      if (guard.readDeployedCommand) {
        const existing = runReadDeployedCommand(guard.readDeployedCommand, { cwd, env: childEnv });
        check(existing.ok && existing.sha === row.value);
      }
      return { ok: true, sha: row.value };
    };
    function readback() {
      permit('readback', true);
      const state = read('phase');
      check(state.operationId === operationId);
      const phase = ['submitted','approved','deployed'].includes(state.value) ? state.value : 'unknown';
      const row = { operationId, targetId, phase };
      if (phase !== 'deployed') return row;
      const snapshot = fetchSnapshot(git, guard);
      check(snapshot.ok && !snapshot.lockSha && snapshot.deployedSha === revision);
      row.revision = readDeployed().sha;
      if (row.revision !== revision) return row;
      const health = read('health');
      const journey = read('journey');
      check([state, health, journey].every(r => r.revision === revision && r.operationId === operationId));
      row.healthy = health.value === true;
      row.observed = hex(journey.value) ? journey.value : null;
      check(readDeployed().sha === revision);
      return row;
    }

    // Only the writer of a new durable INTENT may send. Every later call is
    // read-only with respect to the service, even after a timeout or crash.
    if (!log.started()) {
      permit('lease', true);
      check(read('phase').value === 'absent');
      const prepared = prepareGuardedShip({ git, guard, baseBranch: config.baseBranch, sha: revision });
      check(prepared.ok && prepared.targetSha === revision);
      permit('acquire', true);
      const result = executeGuardedShip({ git, guard, prepared, readDeployed, execute: () => {
        check(read('phase').value === 'absent');
        permit('submit', true);
        log.append(null);
        const run = spawnSync(process.execPath, [command[1], '--sha=' + revision],
          { cwd, env: childEnv, stdio: 'ignore', windowsHide: true, timeout: 60000 });
        // A dropped reply is resolved by an independent operation and version
        // read. Never resubmit just to make the command exit successfully.
        const seen = read('phase');
        if (seen.operationId !== operationId || seen.value !== 'deployed' || seen.revision !== revision) return 1;
        if (run.status !== 0 && readDeployed().sha !== revision) return 1;
        permit('record', true);
        return 0;
      } });
      if (!result.ok && !log.started()) return 'BLOCKED';
    }
    return log.append(readback());
  } catch {
    // No raw provider text, paths or environment values enter task state.
    if (log?.started()) {
      try { return log.append(null); } catch { return 'VERIFY_REQUIRED'; }
    }
    return 'BLOCKED';
  }
}

module.exports = { release };
