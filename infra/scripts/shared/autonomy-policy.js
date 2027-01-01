'use strict';

// The trusted supervisor supplies separate, live scopes. A project setting,
// command-line option, environment flag or earlier preview can never grant one.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { loadConfig } = require('./config');
const { primaryContext, readLocalTasks, summarizeTask } = require('../agent-runner/autonomy-inspect');
const { isSamePath } = require('../worktree-tools/worktree-core');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keys = ['maxConcurrent', 'maxTasks', 'maxMinutes', 'maxCalls', 'maxCostMicros'];
const validLimit = n => Number.isSafeInteger(n) && n >= 0;
const validScope = (s, intent) => Array.isArray(s?.actions) && Array.isArray(s.targets)
  && s.targets.includes(intent.target) && intent.effects.every(effect => s.actions.includes(effect));

function decide(intent, project, grants, now = Date.now()) {
  const reasons = [];
  if (!project?.enabled || project.mode !== 'execute') reasons.push('NOT_EXECUTABLE');
  if (!intent.effects?.length || !validScope(project, intent)) reasons.push('PROJECT_SCOPE');
  const limits = [project?.budget];
  const effective = [project];
  if (!grants?.host) reasons.push('HOST_REQUIRED');
  else if (grants.host.isolated !== true) reasons.push('ISOLATION_REQUIRED');
  for (const name of ['user', 'task', 'host']) {
    const scope = grants?.[name];
    const fields = ['projectId', 'taskId', 'stepId', 'intentId'];
    if (!scope || fields.some(k => !intent[k] || scope[k] !== intent[k])
        || !validScope(scope, intent) || !Number.isSafeInteger(scope.expiresAt) || scope.expiresAt <= now) {
      reasons.push(name.toUpperCase() + '_SCOPE');
    }
    limits.push(scope?.budget);
    effective.push(scope);
  }
  const budget = {};
  for (const key of keys) {
    const values = limits.map(x => x?.[key]);
    if (values.every(validLimit)) budget[key] = Math.min(...values);
    else { budget[key] = 0; reasons.push('LIMIT_UNKNOWN'); }
  }
  // These actions require a worker, a task slot and time. No implicit paid
  // calls: maxCalls and maxCostMicros remain zero unless separately approved.
  if (!budget.maxConcurrent || !budget.maxTasks || !budget.maxMinutes) reasons.push('NO_BUDGET');
  const allowed = !reasons.length;
  const intersection = key => allowed ? project[key].filter(x => effective.every(s => s[key].includes(x))) : [];
  return { allowed, reasons: [...new Set(reasons)], budget, actions: intersection('actions'), targets: intersection('targets') };
}

function git(cwd, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function fileHash(root, relative) {
  let file = root;
  const parts = relative.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') throw Error('Invalid input path');
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink() || !(stat.isFile() || stat.isDirectory())) throw Error('Invalid input file');
  }
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function resolveInvocation(kind, args, config, cwd) {
  const local = config.git?.mode === 'local';
  const base = config.baseBranch;
  if (kind === 'inspect' || kind === 'scan') {
    if (args.length) throw Error('Unknown options');
    return { effects: [kind], target: 'local' };
  }
  if (kind === 'push') {
    if (args[0] !== '--base' || args[1] !== base || (args.length !== 2 &&
        !(args.length === 3 && args[2] === '--committed-only'))) throw Error('Unknown push');
    const effects = args.length === 2 ? ['commit'] : [];
    if (!local) effects.push('push', 'pr');
    if (!effects.length) throw Error('No local action');
    return { effects, target: 'local' };
  }
  if (kind === 'merge') {
    const flags = new Set(['--bump-version', '--no-version-bump', '--tag', '--no-tag']);
    if (args.some(arg => !flags.has(arg)) || new Set(args).size !== args.length
      || (args.includes('--tag') && args.includes('--no-tag'))
      || (args.includes('--bump-version') && args.includes('--no-version-bump'))) throw Error('Unknown merge');
    const effects = ['merge', 'cleanup'];
    if (!local) {
      // Include the local squash fallback, remote base update and PR closure.
      effects.push('commit', 'push', 'pr');
      if (args.includes('--tag') || (config.release?.createTag && !args.includes('--no-tag'))) effects.push('tag');
    } else if (args.length) throw Error('No release flags in local mode');
    return { effects, target: 'local' };
  }
  if (kind !== 'ops' || args.length !== 2 || !/^--action=(env-check|ship|cd)$/.test(args[0])
      || !/^--env=(test|staging|production)$/.test(args[1])) throw Error('Unknown OPS target');
  const action = args[0].slice(9);
  const target = args[1].slice(6);
  const deploy = action !== 'env-check';
  const { commandForAction } = require('../ops-tools/ops-run');
  const raw = commandForAction(config, {}, action, target);
  if (deploy && (!['test','staging'].includes(target) || !raw.endsWith(' {source_args}')
    || config.git?.mode === 'local')) throw Error('Unpinned destination');
  const command = deploy ? raw.slice(0, -' {source_args}'.length) : raw;
  // Only a pinned, single entry file. No shell expansion, wrappers, extra
  // arguments or unclassified project commands in autonomous mode.
  const match = /^node ((?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:js|cjs|mjs))$/.exec(command);
  if (!match || (deploy && config.ops?.deployEnabled !== true)) throw Error('Unknown command');
  const script = fileHash(cwd, match[1]);
  if (!script || git(cwd, 'ls-files', '--error-unmatch', '--', match[1]) !== match[1]) throw Error('Untracked command');
  return { effects: deploy ? ['deploy','verify-environment'] : ['verify-environment'], target, script: digest([raw, script]) };
}

function result(intent, decision) {
  const summary = decision.allowed ? 'Eligible for a fresh execution check.' : decision.reasons.join(',');
  return { version: 1, authorized: false, sideEffects: 'NONE', acceptance: 'UNVERIFIED',
    ...intent, ...decision, status: decision.allowed ? 'OK' : 'BLOCKED', summary,
    nextAction: decision.allowed ? 'Recheck at the trusted entrypoint.' : 'Resolve the denied scope before execution.' };
}
function denied(reason, intent = {}) {
  return result(intent, { allowed: false, reasons: [reason], actions: [], targets: [], budget: {} });
}

function planAction({ taskId, cwd = process.cwd(), kind, args }, readScopes) {
  let reason = 'INVALID_TASK';
  try {
    const api = require('../agent-runner/agent-task');
    if (!taskId || api.safeTaskId(taskId) !== taskId) return denied(reason);
    const ctx = primaryContext(cwd);
    const [state] = readLocalTasks(ctx, taskId, api);
    if (!state || state.task_id !== taskId) return denied('TASK_NOT_FOUND');
    const step = state.steps.find(s => s.id === state.current_step);
    const phase = state.current_phase;
    kind ??= ({ tdd: 'push', qa: 'merge' })[phase] || 'inspect';
    args ??= kind === 'push' ? ['--base', ctx.config.baseBranch] : [];
    const readOnly = ['inspect', 'scan'].includes(kind);
    if (!readOnly && (!step || state.status !== 'running' || step.status !== 'running'
        || step.replay !== 'verify_first' || summarizeTask(state).blockers.length
        || phase !== ({ push: 'tdd', merge: 'qa', ops: 'ops' })[kind]
        || !(kind === 'ops' ? ['mutation', 'operation', 'deploy'] : ['mutation']).includes(state.task_type))) {
      return denied('TASK_RESTRICTED');
    }
    reason = 'IDENTITY_CHANGED';
    const root = path.resolve(git(cwd, 'rev-parse', '--show-toplevel'));
    const branch = git(root, 'branch', '--show-current');
    if (!readOnly && (!state.worktree || !isSamePath(root, state.worktree) || !branch || branch !== state.branch
      || (kind !== 'ops' && (isSamePath(root, ctx.root) || branch === ctx.config.baseBranch)))) return denied(reason);
    const revision = git(root, 'rev-parse', '--verify', 'HEAD^{commit}');
    const baseRevision = git(ctx.root, 'rev-parse', '--verify', 'refs/heads/' + ctx.config.baseBranch + '^{commit}');
    const remote = ctx.config.git?.mode === 'local' ? '' : digest([
      git(root, 'remote', 'get-url', '--all', 'origin'), git(root, 'remote', 'get-url', '--push', '--all', 'origin'),
    ]);
    reason = 'POLICY_DRIFT';
    const files = ['agent.config.json', 'architecture.config.json', 'infra/templates/agent/config.example.json'];
    if (files.some(file => fileHash(root, file) !== fileHash(ctx.root, file))) return denied(reason);
    const effective = loadConfig({ repoRoot: root, cli: {} });
    if (digest(effective) !== digest(ctx.config)) return denied(reason);
    reason = 'UNKNOWN_EFFECTS';
    const route = resolveInvocation(kind, args, effective, root);
    if (!readOnly && require('../agent-runner/autonomy-ownership').coordinated(effective, state)) {
      if (!state.remote || effective.git?.mode === 'local' || !effective.task?.remote?.enabled
          || effective.task.remote.mode !== 'enforce' || effective.task.remote.remote !== 'origin') return denied('REMOTE_COORDINATION_REQUIRED');
      route.effects.push('coordinate');
    }
    const projectId = digest(['local', ctx.root]);
    const stepId = state.current_step;
    const intentId = digest([projectId, taskId, stepId, phase, state.plan_revision, state.constraints,
      state.acceptance_criteria, state.remote, root, branch, revision, baseRevision, remote, effective, kind, args, route]);
    const intent = { projectId, taskId, stepId, intentId, action: kind, effects: route.effects,
      target: route.target, revision, baseRevision };
    if (!readOnly && git(root, 'status', '--porcelain', '--untracked-files=normal')) return denied('UNFROZEN_WORKTREE', intent);
    reason = 'HOST_UNAVAILABLE';
    const grants = readScopes?.();
    return result(intent, decide(intent, ctx.config.autonomy, grants));
  } catch {
    // Paths, Git stderr, project commands and approval payloads are private.
    return denied(reason);
  }
}

// The marker can only restrict. The host calls main(authority) in an isolated
// process with a trusted reader. It must not expose a manual shell to workers.
function guardExecution(kind, authority, cwd = process.cwd(), args = process.argv.slice(2)) {
  if (authority === undefined && process.env.XIRANG_AUTONOMOUS === undefined) return true;
  const status = typeof authority?.readScopes === 'function'
    ? planAction({ taskId: authority.taskId, cwd, kind, args }, authority.readScopes) : denied('HOST_REQUIRED');
  if (require('../agent-runner/autonomy-ownership').executionAllowed(status, cwd, authority)) return true;
  if (status.allowed) status.summary = 'REMOTE_COORDINATION_REQUIRED';
  console.error('STATUS=BLOCKED\nAUTONOMY_BLOCKED=' + status.summary + '\nNEXT_ACTION=' + status.nextAction);
  process.exitCode = 1;
  return false;
}

module.exports = { decide, planAction, guardExecution, denied };
