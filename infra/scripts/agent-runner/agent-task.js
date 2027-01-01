#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { spawnSync } = require('child_process');
const { assertTestCommandScope } = require('./test-command-scope');
const { createWindowsSpawnInvocation } = require('../shared/toolchain-env');
const { orderedStepEvidence, appendStepEvidence } = require('../shared/task-evidence');
const { legacyPhaseError, normalizeLegacyPhase } = require('../shared/legacy-phase');
const {
  getMainRepoRoot,
  getWorktreeRoot,
  loadConfig,
  resolveContainerPath,
  resolveRuntimePath,
} = require('../shared/config');
const {
  acquireLock,
  getCurrentBranch,
  isPathInside,
  isSamePath,
  safeRemoveTreeNoFollow,
} = require('../worktree-tools/worktree-core');

const SCHEMA_VERSION = 2;
const LEGACY_SCHEMA_VERSION = 1;
const DEFAULT_CONTEXT_BYTES = 8192;
const DEFAULT_SUMMARY_BYTES = 8192;
const DEFAULT_SUMMARY_LINES = 80;
const TASK_STATUSES = new Set(['running', 'blocked', 'completed', 'cleanup_pending']);
const TASK_TYPES = new Set(['operation', 'mutation', 'diagnose', 'deploy', 'computer_use', 'research']);
const STEP_STATUSES = new Set(['pending', 'running', 'done', 'blocked', 'verify_required']);
const REPLAY_MODES = new Set(['safe', 'verify_first']);
const TASK_PHASES = new Set(['unspecified', 'prd', 'arch', 'task', 'tdd', 'qa', 'ops']);
const PHASE_ORDER = new Map([
  ['unspecified', -1], ['prd', 0], ['arch', 1], ['task', 2], ['tdd', 3], ['qa', 4], ['ops', 5],
]);
const PHASE_TRANSITIONS = new Map([
  ['unspecified', new Set(['prd', 'arch', 'task', 'tdd', 'qa', 'ops'])],
  ['prd', new Set(['arch'])],
  ['arch', new Set(['prd', 'task'])],
  ['task', new Set(['prd', 'arch', 'tdd'])],
  ['tdd', new Set(['prd', 'arch', 'task', 'qa'])],
  ['qa', new Set(['tdd', 'ops'])],
  ['ops', new Set(['arch', 'tdd', 'qa'])],
]);

function nowIso(value) {
  if (!value) return new Date().toISOString();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function safeTaskId(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (
    !/^[a-z0-9][a-z0-9._-]{0,79}$/u.test(normalized)
    || normalized.includes('..')
  ) {
    throw new Error('invalid task id; use 1-80 letters, numbers, dots, underscores, or hyphens');
  }
  return normalized;
}

function ensureRealDirectory(directoryPath) {
  fs.mkdirSync(directoryPath, { recursive: true });
  assertRealDirectory(directoryPath);
}

function assertRealDirectory(directoryPath) {
  const stat = fs.lstatSync(directoryPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`task state directory must be a real directory: ${directoryPath}`);
  }
}

function taskPaths(runsRoot, taskId, { createRoot = true } = {}) {
  if (!path.isAbsolute(runsRoot || '')) throw new Error('runsRoot must be an absolute path');
  if (createRoot) ensureRealDirectory(runsRoot);
  else assertRealDirectory(runsRoot);
  const id = safeTaskId(taskId);
  const taskDir = path.join(runsRoot, id);
  if (!isPathInside(runsRoot, taskDir)) throw new Error(`task path escapes runs root: ${id}`);
  return { id, taskDir, statePath: path.join(taskDir, 'state.json') };
}

function fsyncDirectory(directoryPath) {
  let descriptor;
  try {
    descriptor = fs.openSync(directoryPath, 'r');
    fs.fsyncSync(descriptor);
  } catch (error) {
    if (!error || !['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(error.code)) throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function normalizePhase(value) {
  const phase = String(value || 'unspecified').trim().toLowerCase();
  // Renamed phases are never aliased on input; the caller gets the migration hint.
  const renamed = legacyPhaseError(phase);
  if (renamed) throw new Error(`invalid task phase: ${renamed}`);
  if (!TASK_PHASES.has(phase)) throw new Error(`invalid task phase: ${phase}`);
  return phase;
}

// Persisted phases written before a rename are upgraded on read; the next atomic write persists them.
function renamePersistedPhases(state) {
  if (!Array.isArray(state.phase_history)) {
    return { ...state, current_phase: normalizeLegacyPhase(state.current_phase) };
  }
  return {
    ...state,
    current_phase: normalizeLegacyPhase(state.current_phase),
    phase_history: state.phase_history.map((entry) => (
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? { ...entry, phase: normalizeLegacyPhase(entry.phase), from_phase: normalizeLegacyPhase(entry.from_phase) }
        : entry
    )),
  };
}

function upgradeLegacyState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state;
  if (state.schema_version !== LEGACY_SCHEMA_VERSION) return renamePersistedPhases(state);
  return {
    ...state,
    schema_version: SCHEMA_VERSION,
    current_phase: 'unspecified',
    phase_history: [],
    plan_revision: 1,
    plan_history: [],
  };
}

function validateState(inputState, expectedTaskId) {
  const state = upgradeLegacyState(inputState);
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('invalid task state: expected an object');
  }
  if (state.schema_version !== SCHEMA_VERSION) {
    throw new Error(`invalid task state: unsupported schema_version ${state.schema_version}`);
  }
  if (safeTaskId(state.task_id) !== expectedTaskId) {
    throw new Error(`invalid task state: task id mismatch for ${expectedTaskId}`);
  }
  if (state.remote !== undefined && state.remote !== null
    && (typeof state.remote !== 'object' || Array.isArray(state.remote))) {
    throw new Error('invalid task state: remote binding must be an object');
  }
  if (state.delivery !== undefined) require('../shared/delivery-ledger').validateDelivery(state.delivery, expectedTaskId);
  if (state.external !== undefined) require('../shared/external-record').validateRecord(state.external, expectedTaskId);
  if (!TASK_STATUSES.has(state.status)) {
    throw new Error(`invalid task state: unsupported status ${state.status}`);
  }
  if (!TASK_TYPES.has(state.task_type)) {
    throw new Error(`invalid task state: unsupported task_type ${state.task_type}`);
  }
  if (!TASK_PHASES.has(state.current_phase)) {
    throw new Error(`invalid task state: unsupported current_phase ${state.current_phase}`);
  }
  if (!Array.isArray(state.phase_history)) {
    throw new Error('invalid task state: phase_history must be an array');
  }
  let historyPhase = 'unspecified';
  for (let index = 0; index < state.phase_history.length; index += 1) {
    const entry = state.phase_history[index];
    if (!entry || !TASK_PHASES.has(entry.phase) || !Array.isArray(entry.evidence)) {
      throw new Error('invalid task state: malformed phase history');
    }
    const establishesInitialPhase = index === 0 && entry.from_phase === '';
    if (!establishesInitialPhase && !TASK_PHASES.has(entry.from_phase)) {
      throw new Error(`invalid task state: unsupported phase history source ${entry.from_phase}`);
    }
    if (!establishesInitialPhase) {
      if (entry.from_phase !== historyPhase) {
        throw new Error(`invalid task state: discontinuous phase history at ${entry.phase}`);
      }
      const allowed = PHASE_TRANSITIONS.get(entry.from_phase) || new Set();
      if (!allowed.has(entry.phase)) {
        throw new Error(`invalid task state: impossible phase history ${entry.from_phase} -> ${entry.phase}`);
      }
    }
    historyPhase = entry.phase;
  }
  if (
    (state.phase_history.length === 0 && state.current_phase !== 'unspecified')
    || (state.phase_history.length > 0 && state.current_phase !== historyPhase)
  ) {
    throw new Error('invalid task state: current_phase does not match phase history');
  }
  if (!Number.isInteger(state.plan_revision) || state.plan_revision < 1) {
    throw new Error('invalid task state: plan_revision must be a positive integer');
  }
  if (!Array.isArray(state.plan_history)) {
    throw new Error('invalid task state: plan_history must be an array');
  }
  if (state.plan_history.length !== state.plan_revision - 1) {
    throw new Error('invalid task state: plan history does not match plan_revision');
  }
  for (let index = 0; index < state.plan_history.length; index += 1) {
    const entry = state.plan_history[index];
    if (
      !entry
      || entry.revision !== index + 2
      || !Array.isArray(entry.added_step_ids)
      || !Array.isArray(entry.added_acceptance_ids)
      || !String(entry.reason || '').trim()
    ) {
      throw new Error('invalid task state: malformed plan history');
    }
  }
  if (!path.isAbsolute(state.project_root || '')) {
    throw new Error('invalid task state: project_root must be absolute');
  }
  if (!Array.isArray(state.steps) || state.steps.length === 0) {
    throw new Error('invalid task state: at least one step is required');
  }
  const stepIds = new Set();
  for (const step of state.steps) {
    if (!step || typeof step.id !== 'string' || stepIds.has(step.id)) {
      throw new Error('invalid task state: step ids must be unique strings');
    }
    stepIds.add(step.id);
    if (!STEP_STATUSES.has(step.status) || !REPLAY_MODES.has(step.replay)) {
      throw new Error(`invalid task state: unsupported step state for ${step.id}`);
    }
    if (!String(step.title || '').trim() || !String(step.next_action || '').trim()) {
      throw new Error(`invalid task state: step ${step.id} requires title and next_action`);
    }
    if (!Array.isArray(step.evidence)) {
      throw new Error(`invalid task state: evidence must be an array for ${step.id}`);
    }
    const failures = step.failures === undefined ? [] : step.failures;
    const recoveries = step.recoveries === undefined ? [] : step.recoveries;
    if (!Array.isArray(failures) || !Array.isArray(recoveries)) {
      throw new Error('invalid task state: failure/recovery history must be arrays');
    }
    for (const failure of failures) {
      if (!failure || !['tool_error', 'policy_denied', 'unknown_result'].includes(failure.failure_kind)
        || !['not_started', 'started', 'unknown'].includes(failure.execution_state)
        || (failure.failure_kind === 'unknown_result' && failure.execution_state !== 'unknown')
        || !Array.isArray(failure.evidence) || !failure.evidence.length
        || !String(failure.next_action || '').trim() || !Number.isFinite(Date.parse(failure.at))) {
        throw new Error('invalid task state: malformed failure history');
      }
    }
    const recovered = new Set();
    for (const recovery of recoveries) {
      if (!recovery || !Number.isInteger(recovery.failure_index) || recovery.failure_index < 0
        || recovery.failure_index >= failures.length || recovered.has(recovery.failure_index)
        || !String(recovery.evidence || '').trim() || !Number.isFinite(Date.parse(recovery.at))) {
        throw new Error('invalid task state: malformed recovery history');
      }
      recovered.add(recovery.failure_index);
    }
  }
  orderedStepEvidence(state);
  for (const entry of state.phase_history) {
    if (entry.deferred_cleanup === undefined) continue;
    const deferred = entry.deferred_cleanup;
    const step = state.steps.find(item => item.id === deferred?.step_id);
    const failure = step?.failures?.[deferred?.failure_index];
    if (!['qa', 'ops'].includes(entry.phase) || !step
      || !Number.isInteger(deferred.failure_index) || deferred.failure_index < 0
      || failure?.execution_state !== 'not_started' || !String(deferred.evidence || '').trim()) {
      throw new Error('invalid task state: malformed deferred cleanup evidence');
    }
  }
  if (!Array.isArray(state.acceptance_criteria)) {
    throw new Error('invalid task state: acceptance_criteria must be an array');
  }
  const acceptanceIds = new Set();
  for (const criterion of state.acceptance_criteria) {
    if (!criterion || typeof criterion.id !== 'string' || acceptanceIds.has(criterion.id)) {
      throw new Error('invalid task state: acceptance ids must be unique strings');
    }
    acceptanceIds.add(criterion.id);
    if (!String(criterion.text || '').trim() || !['pending', 'done'].includes(criterion.status)) {
      throw new Error(`invalid task state: malformed acceptance criterion ${criterion.id}`);
    }
    if (!Array.isArray(criterion.evidence)) {
      throw new Error(`invalid task state: acceptance evidence must be an array for ${criterion.id}`);
    }
  }
  const plannedStepIds = new Set();
  const plannedAcceptanceIds = new Set();
  for (const entry of state.plan_history) {
    for (const stepId of entry.added_step_ids) {
      if (!stepIds.has(stepId) || plannedStepIds.has(stepId)) {
        throw new Error(`invalid task state: plan history references invalid step ${stepId}`);
      }
      plannedStepIds.add(stepId);
    }
    for (const acceptanceId of entry.added_acceptance_ids) {
      if (!acceptanceIds.has(acceptanceId) || plannedAcceptanceIds.has(acceptanceId)) {
        throw new Error(`invalid task state: plan history references invalid acceptance ${acceptanceId}`);
      }
      plannedAcceptanceIds.add(acceptanceId);
    }
  }
  const firstIncomplete = state.steps.find((step) => step.status !== 'done') || null;
  if (state.current_step !== (firstIncomplete ? firstIncomplete.id : '')) {
    throw new Error('invalid task state: current_step does not match step progress');
  }
  if (['completed', 'cleanup_pending'].includes(state.status) && firstIncomplete) {
    throw new Error(`invalid task state: ${state.status} task contains incomplete steps`);
  }
  if (!['completed', 'cleanup_pending'].includes(state.status)) {
    const expectedStatus = state.steps.some((step) => ['blocked', 'verify_required'].includes(step.status))
      ? 'blocked'
      : 'running';
    if (state.status !== expectedStatus) {
      throw new Error(`invalid task state: status ${state.status} does not match step progress`);
    }
  }
  return state;
}

function writeAtomicState({ runsRoot, taskId, state }) {
  const { id, taskDir, statePath } = taskPaths(runsRoot, taskId);
  ensureRealDirectory(taskDir);
  const validatedState = validateState(state, id);
  const temporaryPath = path.join(taskDir, `state.json.tmp-${process.pid}-${Date.now()}`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(validatedState, null, 2)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporaryPath, statePath);
    fsyncDirectory(taskDir);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (fs.existsSync(temporaryPath)) fs.rmSync(temporaryPath, { force: true });
  }
  return validatedState;
}

function readTaskState({ runsRoot, taskId }) {
  let paths;
  try {
    paths = taskPaths(runsRoot, taskId, { createRoot: false });
  } catch (error) {
    // 全新电脑尚无容器 tmp/agent-task-runs：只读路径不创建目录，按“任务不存在”处理，避免原样泄漏 ENOENT。
    if (error && error.code === 'ENOENT') throw new Error(`task state not found: ${safeTaskId(taskId)}`);
    throw error;
  }
  const { id, taskDir, statePath } = paths;
  let taskStat;
  let stateStat;
  try {
    taskStat = fs.lstatSync(taskDir);
    stateStat = fs.lstatSync(statePath);
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error(`task state not found: ${id}`);
    throw error;
  }
  if (taskStat.isSymbolicLink() || !taskStat.isDirectory() || stateStat.isSymbolicLink() || !stateStat.isFile()) {
    throw new Error(`invalid task state path: ${id}`);
  }
  try {
    return validateState(JSON.parse(fs.readFileSync(statePath, 'utf8')), id);
  } catch (error) {
    if (/^invalid task state/u.test(error.message)) throw error;
    throw new Error(`invalid task state for ${id}: ${error.message}`);
  }
}

function withTaskLock({ lockDir, taskId, strict = false }, action) {
  if (!path.isAbsolute(lockDir || '')) throw new Error('lockDir must be an absolute path');
  const release = acquireLock(lockDir, `agent-task-${safeTaskId(taskId)}`, 30000, { strict });
  try {
    return action();
  } finally {
    release();
  }
}

function normalizeTextList(values) {
  return (Array.isArray(values) ? values : [])
    .map((value) => String(value || '').trim())
    .filter(Boolean);
}

function createTask(options) {
  const {
    runsRoot,
    lockDir,
    projectRoot,
    worktree,
    branch = '',
    goal,
    taskType = 'mutation',
  } = options;
  const taskId = safeTaskId(options.taskId);
  const goalText = String(goal || '').trim();
  if (!goalText) throw new Error('--desc requires a non-empty task goal');
  if (!path.isAbsolute(projectRoot || '')) throw new Error('projectRoot must be absolute');
  if (worktree && !path.isAbsolute(worktree)) throw new Error('worktree must be absolute when provided');
  const sourceSteps = Array.isArray(options.steps) ? options.steps : [];
  if (sourceSteps.length === 0) throw new Error('at least one --step is required');

  return withTaskLock({ lockDir, taskId, strict: Boolean(options.claimSource) }, () => {
    const { taskDir } = taskPaths(runsRoot, taskId);
    if (fs.existsSync(taskDir)) throw new Error(`task already exists: ${taskId}`);
    const timestamp = nowIso(options.now);
    const normalizedTaskType = String(taskType || 'operation');
    if (!TASK_TYPES.has(normalizedTaskType)) throw new Error(`invalid task type: ${normalizedTaskType}`);
    const steps = sourceSteps.map((step, index) => {
      const title = String(typeof step === 'string' ? step : step.title || '').trim();
      const replay = typeof step === 'string' ? 'safe' : (step.replay || 'safe');
      if (!title) throw new Error(`step ${index + 1} requires a non-empty title`);
      if (!REPLAY_MODES.has(replay)) throw new Error(`invalid replay mode for step ${index + 1}: ${replay}`);
      return {
        id: `S${index + 1}`,
        title,
        status: 'pending',
        replay,
        evidence: [],
        next_action: title,
      };
    });
    const acceptance = normalizeTextList(options.acceptanceCriteria);
    if (normalizedTaskType === 'mutation' && acceptance.length === 0) {
      throw new Error('mutation tasks require at least one explicit --acceptance');
    }
    const currentPhase = normalizePhase(options.phase);
    const state = {
      schema_version: SCHEMA_VERSION,
      task_id: taskId,
      goal: goalText,
      task_type: normalizedTaskType,
      status: 'running',
      project_root: path.resolve(projectRoot),
      worktree: worktree ? path.resolve(worktree) : '',
      branch: String(branch || ''),
      acceptance_criteria: (acceptance.length > 0 ? acceptance : [goalText]).map((text, index) => ({
        id: `AC${index + 1}`,
        text,
        status: 'pending',
        evidence: [],
      })),
      constraints: normalizeTextList(options.constraints),
      current_phase: currentPhase,
      phase_history: currentPhase === 'unspecified' ? [] : [{
        phase: currentPhase,
        from_phase: '',
        evidence: [],
        entered_at: timestamp,
      }],
      plan_revision: 1,
      plan_history: [],
      current_step: steps[0].id,
      next_action: steps[0].title,
      last_error: null,
      evidence_order: [],
      steps,
      created_at: timestamp,
      updated_at: timestamp,
    };
    // 多机协作：本地状态全部校验通过后、落盘前才登记远端，避免为注定失败的 start 写远端。
    // 钩子返回 {ref, remote, epoch, machine_id} 时写入 state.remote，供推送/合并门禁比对。
    if (options.claimSource) state.autonomy_claim = options.claimSource();
    if (typeof options.registerRemote === 'function') {
      const binding = options.registerRemote(state);
      if (binding) state.remote = { ...binding, bound_at: timestamp };
    }
    return writeAtomicState({ runsRoot, taskId, state });
  });
}

// checkpoint/transition 按调用位置更新任务绑定：linked worktree 中的调用照常迁移绑定；
// 主 worktree 中的协调调用不得抢走仍存在的 linked worktree 绑定，只在该目录已被合并清理后回落到主 worktree。
function applyCallerLocation(state, options) {
  if (!options.projectRoot || !isSamePath(options.projectRoot, state.project_root) || !options.worktree) return;
  const worktree = path.resolve(options.worktree);
  const boundLinked = state.worktree && !isSamePath(state.worktree, state.project_root) ? state.worktree : '';
  if (isSamePath(worktree, state.project_root) && boundLinked && isRealDirectory(boundLinked)) return;
  state.worktree = worktree;
  if (options.branch) state.branch = String(options.branch);
}

function isRealDirectory(target) {
  try {
    const stat = fs.lstatSync(target);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

function bindTaskLocation(options) {
  const taskId = safeTaskId(options.taskId);
  if (!path.isAbsolute(options.projectRoot || '')) {
    throw new Error('projectRoot must be absolute');
  }
  if (!path.isAbsolute(options.worktree || '')) {
    throw new Error('worktree must be absolute');
  }
  const taskDir = path.join(options.runsRoot, taskId);
  if (!fs.existsSync(taskDir)) return { status: 'MISSING', taskId };

  return withTaskLock({ lockDir: options.lockDir, taskId }, () => {
    const state = readTaskState({ runsRoot: options.runsRoot, taskId });
    if (!isSamePath(state.project_root, options.projectRoot)) {
      throw new Error(`task ${taskId} belongs to a different project root`);
    }
    if (['completed', 'cleanup_pending'].includes(state.status)) {
      return { status: 'TERMINAL', taskId, taskStatus: state.status };
    }

    const worktree = path.resolve(options.worktree);
    const branch = String(options.branch || '');
    if (isSamePath(state.worktree, worktree) && state.branch === branch) {
      return { status: 'UNCHANGED', taskId };
    }
    state.worktree = worktree;
    state.branch = branch;
    state.updated_at = nowIso(options.now);
    writeAtomicState({ runsRoot: options.runsRoot, taskId, state });
    return { status: 'BOUND', taskId };
  });
}

function extendTask(options) {
  const taskId = safeTaskId(options.taskId);
  const sourceSteps = Array.isArray(options.steps) ? options.steps : [];
  const acceptance = normalizeTextList(options.acceptanceCriteria);
  const reason = String(options.reason || '').trim();
  if (sourceSteps.length === 0 && acceptance.length === 0) {
    throw new Error('extend requires --add-step, --add-verify-step, or --add-acceptance');
  }
  if (!reason) throw new Error('extend requires --reason');

  return withTaskLock({ lockDir: options.lockDir, taskId }, () => {
    const state = readTaskState({ runsRoot: options.runsRoot, taskId });
    if (['completed', 'cleanup_pending'].includes(state.status)) {
      throw new Error(`task is ${state.status}; plan extension is not allowed`);
    }
    const timestamp = nowIso(options.now);
    const addedSteps = sourceSteps.map((source, index) => {
      const title = String(typeof source === 'string' ? source : source.title || '').trim();
      const replay = typeof source === 'string' ? 'safe' : (source.replay || 'safe');
      if (!title) throw new Error(`added step ${index + 1} requires a non-empty title`);
      if (!REPLAY_MODES.has(replay)) throw new Error(`invalid replay mode for added step ${index + 1}: ${replay}`);
      return {
        id: `S${state.steps.length + index + 1}`,
        title,
        status: 'pending',
        replay,
        evidence: [],
        next_action: title,
      };
    });
    const addedAcceptance = acceptance.map((text, index) => ({
      id: `AC${state.acceptance_criteria.length + index + 1}`,
      text,
      status: 'pending',
      evidence: [],
    }));
    state.steps.push(...addedSteps);
    state.acceptance_criteria.push(...addedAcceptance);
    state.plan_revision += 1;
    state.plan_history.push({
      revision: state.plan_revision,
      reason,
      added_step_ids: addedSteps.map((step) => step.id),
      added_acceptance_ids: addedAcceptance.map((criterion) => criterion.id),
      changed_at: timestamp,
    });
    const current = firstIncompleteStep(state);
    state.current_step = current ? current.id : '';
    state.next_action = current
      ? String(current.next_action || current.title)
      : 'Verify acceptance criteria, then run finish gate';
    state.status = deriveTaskStatus(state);
    state.updated_at = timestamp;
    return writeAtomicState({ runsRoot: options.runsRoot, taskId, state });
  });
}

function transitionTaskPhase(options) {
  const taskId = safeTaskId(options.taskId);
  const targetPhase = normalizePhase(options.phase);
  const evidence = normalizeTextList(options.evidence);
  return withTaskLock({ lockDir: options.lockDir, taskId }, () => {
    const state = readTaskState({ runsRoot: options.runsRoot, taskId });
    if (['completed', 'cleanup_pending'].includes(state.status)) {
      throw new Error(`task is ${state.status}; phase transition is not allowed`);
    }
    if (state.current_phase === targetPhase) return state;
    if (evidence.length === 0) throw new Error('phase transition requires evidence');
    const allowed = PHASE_TRANSITIONS.get(state.current_phase) || new Set();
    if (!allowed.has(targetPhase)) {
      throw new Error(`invalid phase transition: ${state.current_phase} -> ${targetPhase}`);
    }
    const movesForward = PHASE_ORDER.get(targetPhase) > PHASE_ORDER.get(state.current_phase);
    let deferredCleanup;
    if (options.deferCleanupStep || options.cleanupEvidence) {
      if (!movesForward || !['qa', 'ops'].includes(targetPhase)) throw new Error('cleanup deferral only applies to forward QA or OPS transitions');
      if (!String(options.cleanupEvidence || '').trim()) throw new Error('cleanup deferral requires independence evidence');
      const step = state.steps.find(item => item.id === options.deferCleanupStep);
      const failureIndex = (step?.failures?.length || 0) - 1;
      if (!step || step.status !== 'blocked' || step.failures?.[failureIndex]?.execution_state !== 'not_started'
        || step.recoveries?.some(item => item.failure_index === failureIndex)) {
        throw new Error('cleanup step must have an unresolved failure proven not started');
      }
      deferredCleanup = { step_id: step.id, failure_index: failureIndex, evidence: options.cleanupEvidence.trim() };
    }
    const unresolvedEffect = state.steps.find((step) => ['blocked', 'verify_required'].includes(step.status)
      && step.id !== deferredCleanup?.step_id);
    if (movesForward && unresolvedEffect) {
      throw new Error(`phase transition blocked by unresolved step ${unresolvedEffect.id}: ${unresolvedEffect.status}`);
    }
    const timestamp = nowIso(options.now);
    state.phase_history.push({
      phase: targetPhase,
      from_phase: state.current_phase,
      evidence,
      entered_at: timestamp,
      ...(deferredCleanup ? { deferred_cleanup: deferredCleanup } : {}),
    });
    state.current_phase = targetPhase;
    applyCallerLocation(state, options);
    state.updated_at = timestamp;
    return writeAtomicState({ runsRoot: options.runsRoot, taskId, state });
  });
}

function firstIncompleteStep(state) {
  return state.steps.find((step) => step.status !== 'done') || null;
}

function deriveTaskStatus(state) {
  if (state.status === 'completed' || state.status === 'cleanup_pending') return state.status;
  return state.steps.some((step) => ['blocked', 'verify_required'].includes(step.status))
    ? 'blocked'
    : 'running';
}

// pending 只表示“尚未开始、等待用户”：不得借此抹掉已开始、结果未知或有结构化失败的步骤。
function assertStepCanWait(step, nextAction) {
  if (!String(nextAction || '').trim()) {
    throw new Error('pending checkpoint requires --next stating what the step waits for');
  }
  const correctable = step.status === 'blocked' && !step.started_at && !step.failures?.length;
  if (step.status !== 'pending' && !correctable) {
    throw new Error(`step ${step.id} is ${step.status}; only a not-started step can wait as pending`);
  }
}

function checkpointTask(options) {
  const taskId = safeTaskId(options.taskId);
  const evidence = normalizeTextList(options.evidence);
  const requestedStatus = String(options.status || '').trim();
  return withTaskLock({ lockDir: options.lockDir, taskId }, () => {
    const state = readTaskState({ runsRoot: options.runsRoot, taskId });
    if (['completed', 'cleanup_pending'].includes(state.status)) {
      throw new Error(`task is ${state.status}; checkpoint is not allowed`);
    }
    const timestamp = nowIso(options.now);
    const stepId = String(options.stepId || '').trim();
    // 一次 checkpoint 可以完成多条验收：CLI 重复 --acceptance-id 收集为 acceptanceIds，旧调用仍可传单个 acceptanceId。
    const acceptanceIds = [...new Set([
      ...(Array.isArray(options.acceptanceIds) ? options.acceptanceIds : []),
      options.acceptanceId,
    ].map((item) => String(item || '').trim()).filter(Boolean))];
    const acceptanceId = acceptanceIds.join(',');
    const failureKind = String(options.failureKind || '').trim();
    const executionState = String(options.executionState || '').trim();
    const recoveryEvidence = String(options.recoveryEvidence || '').trim();
    if (failureKind || executionState || options.callId) {
      if (!stepId || acceptanceId || recoveryEvidence) {
        throw new Error('failure checkpoint requires a step only and cannot include recovery');
      }
      if (!['tool_error', 'policy_denied', 'unknown_result'].includes(failureKind)) {
        throw new Error('invalid failure kind');
      }
      if (!['not_started', 'started', 'unknown'].includes(executionState)) {
        throw new Error('invalid execution state');
      }
      const requiredStatus = executionState === 'not_started' ? 'blocked' : 'verify_required';
      if (requestedStatus !== requiredStatus) throw new Error('failure requires status=' + requiredStatus);
      if (failureKind === 'unknown_result' && executionState !== 'unknown') {
        throw new Error('unknown_result requires execution-state=unknown');
      }
      if (!evidence.length || !String(options.nextAction || '').trim()) {
        throw new Error('failure checkpoint requires evidence and next action');
      }
    }
    if (recoveryEvidence && (!stepId || !['running', 'done'].includes(requestedStatus))) {
      throw new Error('recovery evidence requires a running or done step');
    }
    if (!stepId && !acceptanceId) {
      throw new Error('checkpoint requires --step, --acceptance-id, or both');
    }
    if (acceptanceIds.length > 0) {
      if (requestedStatus !== 'done') throw new Error('acceptance checkpoints only support status=done');
      if (evidence.length === 0) throw new Error('done checkpoints require evidence');
      // 先校验全部 ID 再写入，避免一个未知 ID 让前面的验收被部分标记。
      const criteria = acceptanceIds.map((id) => {
        const criterion = state.acceptance_criteria.find((item) => item.id === id);
        if (!criterion) throw new Error(`unknown acceptance criterion: ${id}`);
        return criterion;
      });
      for (const criterion of criteria) {
        criterion.status = 'done';
        criterion.evidence = [...criterion.evidence, ...evidence];
        criterion.completed_at = timestamp;
      }
    }
    if (stepId) {
      if (!STEP_STATUSES.has(requestedStatus)) {
        throw new Error(`invalid checkpoint status: ${requestedStatus || '(missing)'}`);
      }
      if (requestedStatus === 'done' && evidence.length === 0) {
        throw new Error('done checkpoints require evidence');
      }
      const step = state.steps.find((item) => item.id === stepId);
      if (!step) throw new Error(`unknown step: ${stepId}`);
      if (requestedStatus === 'pending') assertStepCanWait(step, options.nextAction);
      const failures = step.failures || [];
      const recoveries = step.recoveries || [];
      const failureIndex = failures.length - 1;
      const unresolvedFailure = failureIndex >= 0 &&
        !recoveries.some((item) => item.failure_index === failureIndex);
      if (unresolvedFailure && ['running', 'done'].includes(requestedStatus) && !recoveryEvidence) {
        throw new Error('structured failure requires recovery evidence before running or done');
      }
      if (recoveryEvidence) {
        if (!unresolvedFailure) throw new Error('no unresolved structured failure to recover');
        step.recoveries = [...recoveries, { failure_index: failureIndex, evidence: recoveryEvidence, at: timestamp }];
        appendStepEvidence(state, step, [recoveryEvidence]);
      }
      if (failureKind) {
        step.failures = [...failures, {
          failure_kind: failureKind, execution_state: executionState,
          call_id: String(options.callId || '').trim() || null,
          evidence, next_action: String(options.nextAction).trim(), at: timestamp,
        }];
      }
      if (options.replay && !REPLAY_MODES.has(options.replay)) {
        throw new Error(`invalid replay mode: ${options.replay}`);
      }
      if (options.replay) step.replay = options.replay;
      step.status = requestedStatus;
      if (requestedStatus === 'pending') step.awaiting_user = true;
      else delete step.awaiting_user;
      appendStepEvidence(state, step, evidence);
      step.next_action = String(options.nextAction || step.next_action || step.title);
      if (requestedStatus === 'running') {
        step.started_at = timestamp;
        step.executor_pid = process.pid;
      } else delete step.executor_pid;
      if (requestedStatus === 'done') step.completed_at = timestamp;
      if (['blocked', 'verify_required'].includes(requestedStatus)) {
        state.last_error = {
          step_id: step.id,
          message: String(options.error || `${step.id} is ${requestedStatus}`),
          at: timestamp,
          ...(failureKind ? {
            failure_kind: failureKind, execution_state: executionState,
            call_id: String(options.callId || '').trim() || null,
          } : {}),
        };
      } else if (['done', 'pending'].includes(requestedStatus) && state.last_error && state.last_error.step_id === step.id) {
        state.last_error = null;
      }
    }

    applyCallerLocation(state, options);
    const current = firstIncompleteStep(state);
    state.current_step = current ? current.id : '';
    state.next_action = String(options.nextAction || (current && (current.next_action || current.title)) || 'Run finish gate');
    state.status = deriveTaskStatus(state);
    state.updated_at = timestamp;
    return writeAtomicState({ runsRoot: options.runsRoot, taskId, state });
  });
}

function listTaskStates({ runsRoot }) {
  if (!fs.existsSync(runsRoot)) return [];
  const rootStat = fs.lstatSync(runsRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`task runs root must be a real directory: ${runsRoot}`);
  }
  const states = [];
  for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`invalid task state path: ${entry.name}`);
    if (!entry.isDirectory()) continue;
    states.push(readTaskState({ runsRoot, taskId: entry.name }));
  }
  return states;
}

function selectTaskState(states, context) {
  const projectMatches = states.filter((state) => (
    isSamePath(state.project_root, context.projectRoot)
    && !['completed'].includes(state.status)
  ));
  const exactMatches = projectMatches.filter((state) => (
    (state.worktree && context.worktree && isSamePath(state.worktree, context.worktree))
    || (state.branch && context.branch && state.branch === context.branch)
  ));
  const candidates = exactMatches.length > 0 ? exactMatches : projectMatches;
  if (candidates.length === 0) return null;
  if (candidates.length > 1) {
    const ids = candidates.map((state) => state.task_id).sort().join(',');
    const error = new Error(`ambiguous active tasks: ${ids}`);
    error.candidates = candidates.map((state) => state.task_id).sort();
    throw error;
  }
  return candidates[0];
}

function resumeTask(options) {
  let selected;
  if (options.taskId) {
    selected = readTaskState({ runsRoot: options.runsRoot, taskId: options.taskId });
  } else {
    selected = selectTaskState(listTaskStates({ runsRoot: options.runsRoot }), {
      projectRoot: options.projectRoot,
      worktree: options.worktree,
      branch: options.branch,
    });
    if (!selected) return null;
  }
  const taskId = selected.task_id;
  return withTaskLock({ lockDir: options.lockDir, taskId, strict: Boolean(options.isolate) }, () => {
    const state = readTaskState({ runsRoot: options.runsRoot, taskId });
    if (options.isolate) options.isolate(state);
    if (state.status === 'cleanup_pending') return state;
    const interrupted = state.steps.filter((step) => step.status === 'running');
    if (interrupted.length === 0) {
      return options.isolate ? writeAtomicState({ runsRoot: options.runsRoot, taskId, state }) : state;
    }
    const timestamp = nowIso(options.now);
    let verifyRequired = false;
    for (const step of interrupted) {
      delete step.executor_pid;
      if (step.replay === 'safe') {
        step.status = 'pending';
      } else {
        step.status = 'verify_required';
        verifyRequired = true;
      }
    }
    const current = firstIncompleteStep(state);
    state.current_step = current ? current.id : '';
    state.status = verifyRequired ? 'blocked' : deriveTaskStatus(state);
    state.last_error = {
      step_id: interrupted[0].id,
      message: 'interrupted running step detected during resume',
      at: timestamp,
    };
    state.next_action = verifyRequired
      ? `Verify external result before replaying ${current.id}: ${current.title}`
      : String((current && (current.next_action || current.title)) || 'Run finish gate');
    state.updated_at = timestamp;
    return writeAtomicState({ runsRoot: options.runsRoot, taskId, state });
  });
}

function runMutationCompletionGuard(state, dependencies = {}) {
  if (!state.task_id) {
    return { ok: false, output: 'STATUS=BLOCKED\nREASON=mutation completion guard requires task_id' };
  }
  const spawn = dependencies.spawnSync || spawnSync;
  const result = spawn(process.execPath, [
    'infra/scripts/tdd-tools/tdd-completion-guard.js',
    '--task',
    state.task_id,
  ], {
    cwd: state.project_root,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  return { ok: result.status === 0 && /(?:^|\n)STATUS=OK(?:\n|$)/u.test(output), output };
}

function completionBlockers(state) {
  const blockers = [];
  if (state.delivery && !require('../shared/delivery-ledger').complete(state)) blockers.push('delivery');
  if (state.external && require('../shared/external-record').validateRecord(state.external, state.task_id) !== 'VERIFIED') blockers.push('external');
  for (const step of state.steps) {
    if (step.status !== 'done') blockers.push(step.id);
    else if (!step.evidence.length) blockers.push(`${step.id}:evidence`);
  }
  for (const criterion of state.acceptance_criteria) {
    if (criterion.status !== 'done') blockers.push(criterion.id);
    else if (!criterion.evidence.length) blockers.push(`${criterion.id}:evidence`);
  }
  return blockers;
}

function removeOwnedTask({ runsRoot, taskId, removeTree = safeRemoveTreeNoFollow }) {
  const { id, taskDir } = taskPaths(runsRoot, taskId, { createRoot: false });
  const state = readTaskState({ runsRoot, taskId: id });
  if (state.task_id !== id) throw new Error(`task ownership mismatch: ${id}`);
  removeTree(taskDir, { allowedRoot: runsRoot });
  if (fs.existsSync(taskDir)) throw new Error(`task directory still exists after removal: ${id}`);
}

function incompleteTaskResult(taskId, blockers) {
  return {
    status: 'BLOCKED',
    taskId,
    blockers,
    nextAction: `Complete and verify: ${blockers.join(', ')}`,
  };
}

function finishTask(options) {
  const taskId = safeTaskId(options.taskId);
  // The completion guard subprocess rebinds lifecycle task locations, which takes
  // this task's lock; run it unlocked and re-validate the state once locked.
  const precheck = readTaskState({ runsRoot: options.runsRoot, taskId });
  let guardPassed = false;
  if (!['completed', 'cleanup_pending'].includes(precheck.status)) {
    const blockers = completionBlockers(precheck);
    if (blockers.length > 0) return incompleteTaskResult(taskId, blockers);
    if (precheck.task_type === 'mutation') {
      const guard = (options.completionGuard || runMutationCompletionGuard)(precheck);
      if (!guard.ok) {
        return {
          status: 'BLOCKED',
          taskId,
          guardOutput: guard.output,
          nextAction: 'Run the repository completion guard NEXT_COMMANDS, then retry finish.',
        };
      }
      guardPassed = true;
    }
  }
  return withTaskLock({ lockDir: options.lockDir, taskId }, () => {
    let state = readTaskState({ runsRoot: options.runsRoot, taskId });
    if (!['completed', 'cleanup_pending'].includes(state.status)) {
      const blockers = completionBlockers(state);
      if (blockers.length > 0) return incompleteTaskResult(taskId, blockers);
      if (state.task_type === 'mutation' && (!guardPassed
        || JSON.stringify(state.delivery) !== JSON.stringify(precheck.delivery)
        || !isSamePath(state.project_root, precheck.project_root))) {
        return {
          status: 'BLOCKED',
          taskId,
          nextAction: 'Task state changed while the completion guard ran; retry finish.',
        };
      }
      if (state.delivery) {
        state.delivery_summary = require('../shared/delivery-ledger').exportSummary(
          state, options.config || loadConfig({ repoRoot: state.project_root }), Date.parse(nowIso(options.now)));
      }
      state.status = 'completed';
      state.current_step = '';
      state.next_action = 'Delete completed task state';
      state.completed_at = nowIso(options.now);
      state.updated_at = state.completed_at;
      writeAtomicState({ runsRoot: options.runsRoot, taskId, state });
    }

    const summary = {
      taskId,
      goal: state.goal,
      stepCount: state.steps.length,
      acceptanceCount: state.acceptance_criteria.length,
      ...(state.delivery_summary ? { deliverySummary: state.delivery_summary } : {}),
    };
    try {
      removeOwnedTask({
        runsRoot: options.runsRoot,
        taskId,
        removeTree: options.removeTree || safeRemoveTreeNoFollow,
      });
      return { status: 'OK', ...summary };
    } catch (error) {
      state.status = 'cleanup_pending';
      state.next_action = 'Retry finish to remove completed task state';
      state.last_error = { message: error.message, at: nowIso(options.now) };
      state.updated_at = nowIso(options.now);
      writeAtomicState({ runsRoot: options.runsRoot, taskId, state });
      return { status: 'BLOCKED', ...summary, nextAction: state.next_action, reason: error.message };
    }
  });
}

function cancelTask(options) {
  const taskId = safeTaskId(options.taskId);
  if (!options.force) throw new Error('cancel requires --force');
  return withTaskLock({ lockDir: options.lockDir, taskId }, () => {
    removeOwnedTask({
      runsRoot: options.runsRoot,
      taskId,
      removeTree: options.removeTree || safeRemoveTreeNoFollow,
    });
    return { status: 'CANCELLED', taskId };
  });
}

function boundedInteger(value, fallback, { name, min, max }) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return number;
}

function clipText(value, maxChars = 600) {
  const text = String(value || '').replace(/\s+/gu, ' ').trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

function clipSummary(value, maxBytes, maxLines) {
  const text = String(value || '').replace(/\r/gu, '').replace(/\s+$/u, '');
  const selected = text.split('\n').slice(-maxLines).join('\n');
  const bytes = Buffer.from(selected, 'utf8');
  if (bytes.length <= maxBytes) return selected;
  return bytes.subarray(bytes.length - maxBytes).toString('utf8');
}

function readBoundedLineRange(filePath, { startLine = 1, endLine = null, maxBytes }) {
  const descriptor = fs.openSync(filePath, 'r');
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.allocUnsafe(16384);
  const selected = [];
  let pending = '';
  let currentLine = 1;
  let usedBytes = 0;
  let done = false;

  const consumeLine = (line) => {
    if (currentLine > (endLine || currentLine)) return false;
    if (currentLine >= startLine) {
      const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
      const lineBytes = Buffer.byteLength(normalized, 'utf8') + (selected.length > 0 ? 1 : 0);
      if (usedBytes + lineBytes > maxBytes) return false;
      selected.push(normalized);
      usedBytes += lineBytes;
    }
    currentLine += 1;
    return true;
  };

  try {
    while (!done) {
      const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        pending += decoder.end();
        if (pending) done = !consumeLine(pending);
        break;
      }
      pending += decoder.write(buffer.subarray(0, bytesRead));
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!consumeLine(line)) {
          done = true;
          break;
        }
      }
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return selected.join('\n');
}

function parseContextInclude(spec) {
  const value = String(spec || '').trim();
  const match = value.match(/^(.*?)(?:#L(\d+)(?:-L?(\d+))?)?$/u);
  if (!match || !match[1]) throw new Error(`invalid context include: ${value}`);
  const startLine = match[2] ? Number(match[2]) : 1;
  const endLine = match[3] ? Number(match[3]) : null;
  if (startLine < 1 || (endLine !== null && endLine < startLine)) {
    throw new Error(`invalid context line range: ${value}`);
  }
  return { path: match[1], startLine, endLine };
}

function buildTaskContext(options) {
  const taskId = safeTaskId(options.taskId);
  const maxBytes = boundedInteger(options.maxBytes, DEFAULT_CONTEXT_BYTES, {
    name: '--max-bytes', min: 512, max: 65536,
  });
  const state = readTaskState({ runsRoot: options.runsRoot, taskId });
  const statePath = path.join(options.runsRoot, taskId, 'state.json');
  const baseRoot = state.worktree && path.isAbsolute(state.worktree) ? state.worktree : state.project_root;
  const includes = normalizeTextList(options.includes);
  const lines = [];
  let truncated = false;
  const append = (line, maxChars = 1200) => {
    const normalized = clipText(line, maxChars);
    const candidate = [...lines, normalized].join('\n');
    if (Buffer.byteLength(candidate, 'utf8') > maxBytes - 64) {
      truncated = true;
      return false;
    }
    lines.push(normalized);
    return true;
  };

  append('STATUS=OK');
  append('SIDE_EFFECTS=NONE');
  append(`TASK_ID=${state.task_id}`);
  // Keep recovery routing before optional evidence, including in a 512-byte capsule.
  for (const line of continuationFields(state)) append(line);
  append(`TASK_STATUS=${state.status}`);
  append(`CURRENT_PHASE=${state.current_phase}`);
  append(`PLAN_REVISION=${state.plan_revision}`);
  append(`WORKTREE=${state.worktree}`);
  append(`BRANCH=${state.branch}`);
  append(`CURRENT_STEP=${state.current_step}`);
  append(`NEXT_ACTION=${state.next_action}`, 900);
  append(`CONTEXT_BUDGET_BYTES=${maxBytes}`);
  append(`STATE_PATH=${statePath}`);
  append(`HANDOFF_PROMPT=In WORKTREE read AGENTS.md and docs/CONVENTIONS.md completely with read-only UTF-8 tools before task resume; applied projects must also read RULES.md completely; files already injected to EOF need no re-read (@ paths do not count). Only when origin identifies the official PromptsEngineering template source and RULES.md is absent, skip that project-owned file. Complete truncated output to EOF; stop side effects on missing, empty, or unreadable required files. Explicit template application or update may initialize a missing RULES.md under existing task/worktree and ownership gates; fully read the created file before other project side effects. Existing empty or unreadable files are not exempt. Then run pnpm agent -- task resume --task ${state.task_id}, then task context --task ${state.task_id}. Follow CONTINUATION_ACTION; continue authorized work without repeated confirmation. A new executor must acknowledge takeover before the current one stops.`);
  append('CAPSULE_BEGIN');

  for (const include of includes) {
    const parsed = parseContextInclude(include);
    if (path.isAbsolute(parsed.path)) throw new Error(`context include must be repo-relative: ${include}`);
    const resolved = path.resolve(baseRoot, parsed.path);
    if (!isPathInside(baseRoot, resolved)) {
      throw new Error(`context include must stay inside the task worktree: ${include}`);
    }
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`context include must be a real file: ${include}`);
    }
    const excerpt = readBoundedLineRange(resolved, {
      startLine: parsed.startLine,
      endLine: parsed.endLine,
      maxBytes: Math.max(256, Math.min(2048, Math.floor(maxBytes / 4))),
    });
    append(`## Included: ${parsed.path}#L${parsed.startLine}${parsed.endLine ? `-L${parsed.endLine}` : ''}`, 300);
    for (const line of excerpt.split('\n')) {
      if (!append(`  ${line}`, 400)) break;
    }
  }

  append('## Goal', 80);
  append(`  ${state.goal}`, 800);
  append('## Acceptance', 80);
  for (const criterion of state.acceptance_criteria) {
    if (!append(`  [${criterion.status === 'done' ? 'x' : ' '}] ${criterion.id}: ${criterion.text}`, 320)) break;
  }
  const blockers = state.steps
    .filter((step) => ['blocked', 'verify_required', 'running'].includes(step.status))
    .map((step) => `${step.id}:${step.status}:${clipText(step.next_action, 180)}`);
  if (blockers.length > 0) {
    append('## Blockers', 80);
    append(`  ${blockers.join(' | ')}`, 900);
  }
  const evidenceIndex = [...state.steps, ...state.acceptance_criteria]
    .filter((item) => (item.evidence || []).length > 0)
    .map((item) => `${item.id}:${item.evidence.length}`);
  if (evidenceIndex.length > 0) {
    append('## Evidence Index', 80);
    append(`  ${evidenceIndex.join(' | ')}`, 900);
    append('  Read full entries from STATE_PATH before recovery or completion.', 120);
  }
  append('CAPSULE_END');
  if (truncated && Buffer.byteLength([...lines, 'TRUNCATED=true'].join('\n'), 'utf8') <= maxBytes) {
    lines.splice(lines.indexOf('CAPSULE_END'), 0, 'TRUNCATED=true');
  }
  const output = lines.join('\n');
  if (Buffer.byteLength(output, 'utf8') > maxBytes) {
    throw new Error('task context exceeded the requested byte budget');
  }
  return output;
}

function continuationFields(state) {
  const steps = state.steps || [];
  const unresolved = steps.filter(step => ['blocked', 'verify_required'].includes(step.status));
  // A recorded, verified-independent cleanup deferral permits QA, not task completion.
  const entry = (state.phase_history || []).at(-1);
  const deferred = entry?.phase === state.current_phase && ['qa', 'ops'].includes(state.current_phase)
    ? entry.deferred_cleanup : null;
  const isDeferredCleanup = step => deferred?.step_id === step.id
    && step.status === 'blocked'
    && step.failures?.[deferred.failure_index]?.execution_state === 'not_started';
  const blocking = unresolved.some(step => !isDeferredCleanup(step));
  let action = 'CONTINUE_CURRENT_TASK';
  if (state.status === 'completed') action = 'TASK_COMPLETE';
  else if (state.status === 'cleanup_pending') action = 'RESOLVE_BLOCKER';
  else if (blocking || (state.status === 'blocked' && !unresolved.length)) action = 'RESOLVE_BLOCKER';
  else if (steps.find(step => step.status !== 'done')?.awaiting_user) action = 'WAIT_FOR_USER';
  else if (steps.length && steps.every(step => step.status === 'done')
    && (state.acceptance_criteria || []).every(item => item.status === 'done')) action = 'RUN_COMPLETION_GUARD';
  return [
    `RESUME_COMMAND=pnpm agent -- task resume --task ${safeTaskId(state.task_id)}`,
    `AUTO_CONTINUE=${['CONTINUE_CURRENT_TASK', 'RUN_COMPLETION_GUARD'].includes(action)}`,
    `CONTINUATION_ACTION=${action}`,
  ];
}

function formatTransitionOutput(state) {
  return [
    'STATUS=TRANSITIONED',
    `TASK_ID=${state.task_id}`,
    `CURRENT_PHASE=${state.current_phase}`,
    `NEXT_ACTION=${state.next_action}`,
    ...continuationFields(state),
    'CONTEXT_REFRESH_REQUIRED=true',
    // Refresh the capsule at every boundary; a phase change alone does not require a new executor.
    'CONTEXT_HANDOFF_REQUIRED=false',
    `CONTEXT_COMMAND=pnpm agent -- task context --task ${state.task_id}`,
    `WORKTREE=${state.worktree || state.project_root || ''}`,
    `ACTIVATE_ROLE=${state.current_phase.toUpperCase()}`,
    'CONTINUATION_PROMPT=Refresh context, activate the current phase and execute the next authorized step in the current task. If a fresh executor is needed, wait for its takeover acknowledgement; otherwise continue inline within the context budget. Preserve blockers and completion gates.',
  ].join('\n');
}

function stripAnsi(value) {
  return String(value || '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '');
}

function readFileTail(filePath, maxBytes) {
  const descriptor = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(descriptor);
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    if (length === 0) return '';
    fs.readSync(descriptor, buffer, 0, length, stat.size - length);
    return buffer.toString('utf8');
  } finally {
    fs.closeSync(descriptor);
  }
}

function hashFile(filePath) {
  const descriptor = fs.openSync(filePath, 'r');
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(65536);
  try {
    while (true) {
      const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest('hex');
}

const MAX_EXEC_LOG_SUFFIX = 999;

function openUniqueLog(evidenceDir, name) {
  for (let suffix = 1; suffix <= MAX_EXEC_LOG_SUFFIX; suffix += 1) {
    const logPath = path.join(evidenceDir, suffix === 1 ? `${name}.log` : `${name}-${suffix}.log`);
    try {
      return { logPath, descriptor: fs.openSync(logPath, 'wx', 0o600) };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`task exec log names exhausted for ${name} (max ${MAX_EXEC_LOG_SUFFIX}); choose another --name`);
}

function executeTaskCommand(options) {
  const taskId = safeTaskId(options.taskId);
  const name = String(options.name || '').trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/u.test(name)) {
    throw new Error('exec name must use 1-80 lowercase letters, numbers, dots, underscores, or hyphens');
  }
  const command = Array.isArray(options.command) ? options.command.map((part) => String(part)) : [];
  if (command.length === 0 || !command[0]) throw new Error('exec requires a command after --');
  const maxSummaryBytes = boundedInteger(options.maxSummaryBytes, DEFAULT_SUMMARY_BYTES, {
    name: '--max-summary-bytes', min: 256, max: 65536,
  });
  const maxSummaryLines = boundedInteger(options.maxSummaryLines, DEFAULT_SUMMARY_LINES, {
    name: '--max-summary-lines', min: 1, max: 400,
  });
  const state = readTaskState({ runsRoot: options.runsRoot, taskId });
  // Only recorded repository roots are selectable; never accept arbitrary paths.
  // Explicit main execution must survive removal of the bound development tree.
  const execCwd = options.execCwd === undefined ? 'worktree' : options.execCwd;
  if (!['main', 'worktree'].includes(execCwd)) throw new Error('--cwd must be main or worktree');
  const cwd = path.resolve(execCwd === 'main' ? state.project_root : (state.worktree || state.project_root));
  const cwdStat = fs.lstatSync(cwd);
  if (cwdStat.isSymbolicLink() || !cwdStat.isDirectory()) throw new Error(`exec cwd must be a real directory: ${cwd}`);
  assertTestCommandScope(command, state, { registeredCommands: options.registeredCommands });
  const taskDir = path.join(options.runsRoot, taskId);
  const evidenceDir = path.join(taskDir, 'evidence');
  ensureRealDirectory(evidenceDir);
  if (!isPathInside(taskDir, evidenceDir)) throw new Error('task evidence path escapes the task directory');

  // 同名证据不覆盖也不报错：依次尝试 <name>.log、<name>-2.log …，以 wx 独占创建，旧日志保持原样。
  const { logPath, descriptor } = openUniqueLog(evidenceDir, name);
  const startedAt = Date.now();
  let endExecution;
  let result;
  try {
    endExecution = withTaskLock({ lockDir: options.lockDir, taskId }, () => {
      const current = readTaskState({ runsRoot: options.runsRoot, taskId });
      if (JSON.stringify(current) !== JSON.stringify(state)) {
        throw Error('Task changed before child launch');
      }
      return require('./task-activity').beginExecution(taskDir);
    });
    // Windows 上 shell:false 无法启动 pnpm/npx 等 .cmd shim（ENOENT/EINVAL）：与 targeted-test 共用受限引用的 cmd.exe 启动层。
    // 无法安全经 cmd.exe 传递的参数不启动子进程，按启动失败（exit 127）留痕，而不是抛出丢失已建日志。
    const invocation = createWindowsSpawnInvocation(command[0], command.slice(1), {
      cwd,
      env: options.env || process.env,
      shell: false,
      stdio: ['ignore', descriptor, descriptor],
      windowsHide: true,
    });
    result = spawnSync(invocation.bin, invocation.args, invocation.options);
  } catch (error) {
    result = { error };
  } finally {
    try { fs.closeSync(descriptor); } finally { endExecution?.(); }
  }
  const durationMs = Date.now() - startedAt;
  const exitCode = result.error ? 127 : (typeof result.status === 'number' ? result.status : 1);
  const rawTail = readFileTail(logPath, Math.max(65536, maxSummaryBytes * 8));
  const summary = clipSummary(stripAnsi(rawTail), maxSummaryBytes, maxSummaryLines);
  return {
    status: exitCode === 0 && !result.error ? 'OK' : 'FAILED',
    taskId,
    name,
    cwd,
    exitCode,
    durationMs,
    logPath,
    logBytes: fs.statSync(logPath).size,
    logSha256: hashFile(logPath),
    summary,
    spawnError: result.error ? result.error.message : '',
  };
}

function parseCliArgs(argv) {
  const normalizedArgv = argv[0] === '--' ? argv.slice(1) : argv;
  const options = {
    command: normalizedArgv[0] || '',
    steps: [],
    acceptanceCriteria: [],
    constraints: [],
    evidence: [],
    acceptanceIds: [],
    includes: [],
    execCommand: [],
    auto: false,
    force: false,
  };
  const valueKeys = new Map([
    ['task', 'taskId'], ['desc', 'goal'], ['type', 'taskType'], ['status', 'status'],
    ['step-id', 'stepId'], ['acceptance-id', 'acceptanceId'], ['acceptance', 'acceptance'],
    ['constraint', 'constraint'], ['evidence', 'evidenceItem'], ['next', 'nextAction'],
    ['error', 'error'], ['replay', 'replay'], ['phase', 'phase'], ['reason', 'reason'],
    ['failure-kind', 'failureKind'], ['execution-state', 'executionState'],
    ['call-id', 'callId'], ['recovery-evidence', 'recoveryEvidence'],
    ['defer-cleanup-step', 'deferCleanupStep'], ['cleanup-evidence', 'cleanupEvidence'],
    ['name', 'name'], ['max-bytes', 'maxBytes'], ['max-summary-bytes', 'maxSummaryBytes'],
    ['max-summary-lines', 'maxSummaryLines'], ['cwd', 'execCwd'],
  ]);
  for (let index = 1; index < normalizedArgv.length; index += 1) {
    const arg = normalizedArgv[index];
    if (arg === '--auto') options.auto = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--') {
      if (options.command !== 'exec') throw new Error('-- command separator is only valid for exec');
      options.execCommand = normalizedArgv.slice(index + 1);
      break;
    } else if (arg === '--include') {
      const value = normalizedArgv[++index];
      if (!value) throw new Error('--include requires a value');
      options.includes.push(value);
    }
    else if (arg === '--step' && options.command === 'checkpoint') {
      const value = normalizedArgv[++index];
      if (!value) throw new Error(`${arg} requires a value`);
      options.stepId = value;
    } else if (arg === '--step' || arg === '--verify-step' || arg === '--add-step' || arg === '--add-verify-step') {
      const value = normalizedArgv[++index];
      if (!value) throw new Error(`${arg} requires a value`);
      options.steps.push({
        title: value,
        replay: ['--verify-step', '--add-verify-step'].includes(arg) ? 'verify_first' : 'safe',
      });
    } else if (arg === '--add-acceptance') {
      const value = normalizedArgv[++index];
      if (!value) throw new Error(`${arg} requires a value`);
      options.acceptanceCriteria.push(value);
    } else if (arg.startsWith('--') && arg.includes('=')) {
      const [rawKey, ...parts] = arg.slice(2).split('=');
      if (['step', 'verify-step', 'add-step', 'add-verify-step'].includes(rawKey)) {
        const value = parts.join('=');
        if (!value) throw new Error(`--${rawKey} requires a value`);
        if (rawKey === 'step' && options.command === 'checkpoint') options.stepId = value;
        else options.steps.push({
          title: value,
          replay: ['verify-step', 'add-verify-step'].includes(rawKey) ? 'verify_first' : 'safe',
        });
        continue;
      }
      if (rawKey === 'add-acceptance') {
        const value = parts.join('=');
        if (!value) throw new Error('--add-acceptance requires a value');
        options.acceptanceCriteria.push(value);
        continue;
      }
      if (rawKey === 'include') {
        const value = parts.join('=');
        if (!value) throw new Error('--include requires a value');
        options.includes.push(value);
        continue;
      }
      const key = valueKeys.get(rawKey);
      if (!key) throw new Error(`unknown option: --${rawKey}`);
      const value = parts.join('=');
      if (key === 'acceptance') options.acceptanceCriteria.push(value);
      else if (key === 'constraint') options.constraints.push(value);
      else if (key === 'evidenceItem') options.evidence.push(value);
      else if (key === 'acceptanceId') {
        options.acceptanceIds.push(value);
        options[key] = value;
      } else options[key] = value;
    } else if (arg.startsWith('--')) {
      const rawKey = arg.slice(2);
      const key = valueKeys.get(rawKey);
      if (!key) throw new Error(`unknown option: ${arg}`);
      const value = normalizedArgv[++index];
      if (!value) throw new Error(`${arg} requires a value`);
      if (key === 'acceptance') options.acceptanceCriteria.push(value);
      else if (key === 'constraint') options.constraints.push(value);
      else if (key === 'evidenceItem') options.evidence.push(value);
      else if (key === 'acceptanceId') {
        options.acceptanceIds.push(value);
        options[key] = value;
      } else options[key] = value;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  return options;
}

function runtimeContext(cwd = process.cwd()) {
  const mainRoot = getMainRepoRoot(cwd);
  const worktree = getWorktreeRoot(cwd);
  const config = loadConfig({ repoRoot: worktree });
  const tmpRoot = resolveContainerPath(config, mainRoot, 'tmp');
  const lockDir = resolveRuntimePath(config, mainRoot, config.worktree && config.worktree.lockDir, 'agent-locks');
  return {
    runsRoot: path.join(tmpRoot, 'agent-task-runs'),
    lockDir,
    projectRoot: mainRoot,
    worktree,
    branch: getCurrentBranch(worktree),
    config,
  };
}

// task exec 的测试范围护栏放行与 qa.business.suites 登记一致的命令；业务测试模块只在 exec 时加载，其他子命令不受影响。
// 复用 runtimeContext 已加载的配置，避免同一次调用重复读取 agent.config.json。
function registeredSuiteCommandsOf(context) {
  const { registeredSuiteCommands } = require('../qa-tools/business-config');
  return registeredSuiteCommands(context.config || loadConfig({ repoRoot: context.worktree }));
}

// ---------------------------------------------------------------------------
// 多机协作：任务远端登记（task.remote，默认关闭）。协议实现在 task-remote.js，此处只做 CLI 胶水。
// 关闭时不加载远端模块之外的任何东西，也不访问远端。

const REMOTE_BINDING_STATUSES = new Set(['REGISTERED', 'TAKEN_OVER']);
// 远端字段来自其他电脑：输出前把控制字符、行分隔符与字段分隔符 | 替换为空格，防止伪造输出行或字段。
const UNSAFE_LIST_TEXT = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029|]', 'gu');

function remoteError(message, lines) {
  const error = new Error(message);
  error.outputLines = lines;
  return error;
}

/** 解析远端登记会话；关闭返回 enabled:false。strict=false 时配置/身份错误降级为 warning（finish/cancel 收尾用）。 */
function openRemoteSession(context, { strict = true, identity, gitFactory } = {}) {
  const remote = require('./task-remote');
  const cfg = remote.resolveRemoteConfig(context.config);
  if (!cfg.enabled) return { enabled: false };
  try {
    if (cfg.error) throw new Error(`invalid task.remote config: ${cfg.error}`);
    const who = identity || remote.resolveMachineIdentity();
    const root = context.worktree || context.projectRoot;
    const factory = gitFactory
      || ((dir) => require('../ops-tools/deploy-guard-git').createGitRunner({ repoRoot: dir, cwd: dir }));
    return { enabled: true, remote, cfg, identity: who, git: factory(root) };
  } catch (error) {
    if (strict) throw error;
    return { enabled: false, warning: error.message };
  }
}

/** 登记的分支：主干上开任务时尚未建功能分支，留空，避免把 base branch 当作任务分支广播。 */
function remoteBranchOf(context, branch) {
  const value = String(branch || '');
  const base = context.config && context.config.baseBranch;
  return value && value !== base ? value : '';
}

/**
 * task start + 远端登记。顺序：本地预检 → createTask 内校验 → registerTaskStart（CAS）→ 落盘；
 * 落盘失败且本次确实写过远端时，尽力把登记释放回 released，避免留下无本地状态的“幽灵持有”。
 */
function startTaskWithRemote(options) {
  const taskId = safeTaskId(options.taskId);
  const session = openRemoteSession(options, { identity: options.identity, gitFactory: options.gitFactory });
  if (!session.enabled) return { state: createTask(options), remoteLines: [] };
  if (fs.existsSync(path.join(options.runsRoot, taskId))) throw new Error(`task already exists: ${taskId}`);

  let result = null;
  let remoteLines = [];
  let state;
  try {
    state = createTask({
      ...options,
      registerRemote: (draft) => {
        result = session.remote.registerTaskStart({
          autonomous: Boolean(options.claimSource),
          git: session.git,
          cfg: session.cfg,
          taskId,
          identity: session.identity,
          branch: remoteBranchOf(options, draft.branch),
          phase: draft.current_phase === 'unspecified' ? '' : draft.current_phase,
          now: options.nowMs,
        });
        remoteLines = session.remote.formatRemoteLines(result);
        if (result.blocked) {
          throw remoteError(
            `task remote registration blocked (${result.status}): ${result.detail || 'task is held by another machine'}`,
            remoteLines,
          );
        }
        return session.remote.remoteBindingOf(result, session.cfg);
      },
    });
  } catch (error) {
    if (result && REMOTE_BINDING_STATUSES.has(result.status) && !error.outputLines) {
      let rollback;
      try {
        rollback = session.remote.finalizeRemoteTask({
          git: session.git,
          cfg: session.cfg,
          taskId,
          binding: session.remote.remoteBindingOf(result, session.cfg),
          identity: session.identity,
          state: 'released',
          now: options.nowMs,
        });
      } catch (rollbackError) {
        rollback = { status: 'UNKNOWN', detail: rollbackError.message };
      }
      error.outputLines = [...remoteLines, `TASK_REMOTE_ROLLBACK=${rollback.status}`];
    }
    throw error;
  }
  return { state, remoteLines };
}

/** task takeover：CAS 夺取远端登记（epoch+1），本地已有任务状态时同步更新 state.remote。 */
function takeoverTaskWithRemote(options) {
  const taskId = safeTaskId(options.taskId);
  const session = openRemoteSession(options, { identity: options.identity, gitFactory: options.gitFactory });
  if (!session.enabled) throw new Error('task takeover requires task.remote.enabled=true in agent.config.json');

  let local = null;
  try {
    local = readTaskState({ runsRoot: options.runsRoot, taskId });
  } catch (error) {
    if (!/^task state not found/u.test(error.message)) throw error;
  }
  const result = session.remote.takeoverTask({
    git: session.git,
    cfg: session.cfg,
    taskId,
    identity: session.identity,
    reason: options.reason,
    force: Boolean(options.force),
    branch: remoteBranchOf(options, local ? local.branch : options.branch),
    phase: local && local.current_phase !== 'unspecified' ? local.current_phase : '',
    now: options.nowMs,
  });
  const lines = session.remote.formatRemoteLines(result);
  if (result.blocked) {
    throw remoteError(`task takeover blocked (${result.status}): ${result.detail || 'remote registration unchanged'}`, lines);
  }
  const binding = session.remote.remoteBindingOf(result, session.cfg);
  let localUpdated = false;
  if (local && binding) {
    withTaskLock({ lockDir: options.lockDir, taskId }, () => {
      const state = readTaskState({ runsRoot: options.runsRoot, taskId });
      const timestamp = nowIso(options.now);
      state.remote = { ...binding, bound_at: timestamp };
      state.updated_at = timestamp;
      writeAtomicState({ runsRoot: options.runsRoot, taskId, state });
    });
    localUpdated = true;
  }
  return { result, lines, localUpdated, localExists: Boolean(local) };
}

/** task remote list：只读拉取远端登记并逐条输出；所有远端字段先净化再拼行。 */
function listRemoteTasksForCli(options) {
  const session = openRemoteSession(options, { identity: options.identity, gitFactory: options.gitFactory });
  if (!session.enabled) return { enabled: false, tasks: [] };
  const listed = session.remote.listRemoteTasks({ git: session.git, cfg: session.cfg, now: options.nowMs });
  if (!listed.ok) throw new Error(`task remote list failed: ${listed.error}`);
  return { enabled: true, tasks: listed.tasks, cfg: session.cfg };
}

/** task remote prune：清理 done/released 登记；默认预览，apply 时以快照 SHA 为 lease 逐条删除。 */
function pruneRemoteTasksForCli(options) {
  const session = openRemoteSession(options, { identity: options.identity, gitFactory: options.gitFactory });
  if (!session.enabled) return { enabled: false, entries: [] };
  const pruned = session.remote.pruneRemoteTasks({
    git: session.git, cfg: session.cfg, apply: Boolean(options.apply), now: options.nowMs,
  });
  if (!pruned.ok) throw new Error(`task remote prune failed: ${pruned.error}`);
  return { enabled: true, entries: pruned.entries, cfg: session.cfg };
}

function formatRemotePruneLine(entry) {
  const clean = (value, max = 120) => String(value === undefined || value === null ? '' : value)
    .replace(UNSAFE_LIST_TEXT, ' ')
    .slice(0, max);
  const fields = [clean(entry.taskId, 80), clean(entry.state, 20), clean(entry.epoch, 12), clean(entry.action, 20)];
  if (entry.detail) fields.push(clean(entry.detail, 200));
  return `TASK_REMOTE_PRUNE=${fields.join('|')}`;
}

function formatRemoteListLine(entry) {
  const clean = (value, max = 120) => String(value === undefined || value === null ? '' : value)
    .replace(UNSAFE_LIST_TEXT, ' ')
    .slice(0, max);
  if (!entry.record) return `TASK_REMOTE_INVALID=${clean(entry.taskId, 80)}|${clean(entry.invalid || 'unreadable', 200)}`;
  const { record } = entry;
  const holder = record.holder || {};
  const fields = [
    clean(entry.taskId, 80),
    clean(record.state, 20),
    clean(record.epoch, 12),
    `${clean(holder.host)}/${clean(holder.machineId, 64)}`,
    clean(record.branch),
    clean(record.heartbeatAt, 40),
    `stale=${Boolean(entry.stale)}`,
  ];
  return `TASK_REMOTE=${fields.join('|')}`;
}

/** finish/cancel 收尾：仅本机持有时把登记置为 done/released；任何远端异常只告警，不改变退出码。 */
function finalizeRemoteForCli(options, binding, finalState) {
  const session = openRemoteSession(options, { strict: false, identity: options.identity, gitFactory: options.gitFactory });
  if (!session.enabled) return session.warning ? [`TASK_REMOTE_WARNING=${session.warning}`] : [];
  if (!binding) {
    return ['TASK_REMOTE_STATUS=UNREGISTERED', `TASK_REMOTE_TASK=${safeTaskId(options.taskId)}`];
  }
  try {
    const result = session.remote.finalizeRemoteTask({
      git: session.git,
      cfg: session.cfg,
      taskId: safeTaskId(options.taskId),
      binding,
      identity: session.identity,
      state: finalState,
      now: options.nowMs,
    });
    return session.remote.formatRemoteLines(result);
  } catch (error) {
    return [`TASK_REMOTE_WARNING=remote ${finalState} failed: ${error.message}`];
  }
}

/**
 * worktree new/resume 绑定任务后把开发分支同步到远端登记，返回待打印的输出行。
 * task.remote 关闭、任务未绑定远端或分支就是主干时返回 []；任何远端问题只告警，从不阻断 worktree 生命周期。
 */
function syncRemoteBranchForCli(options) {
  const session = openRemoteSession(options, { strict: false, identity: options.identity, gitFactory: options.gitFactory });
  if (!session.enabled) return session.warning ? [`TASK_REMOTE_WARNING=${session.warning}`] : [];
  const taskId = safeTaskId(options.taskId);
  let state;
  try {
    state = readTaskState({ runsRoot: options.runsRoot, taskId });
  } catch {
    return [];
  }
  if (!state || !state.remote) return [];
  const branch = remoteBranchOf(options, options.branch);
  if (!branch) return [];
  try {
    const result = session.remote.syncRemoteBranch({
      git: session.git,
      cfg: session.cfg,
      taskId,
      binding: state.remote,
      identity: session.identity,
      branch,
      phase: state.current_phase && state.current_phase !== 'unspecified' ? state.current_phase : '',
      now: options.nowMs,
    });
    if (result.status === 'BRANCH_SYNCED' || result.status === 'BRANCH_UNCHANGED') {
      return [`TASK_REMOTE_STATUS=${result.status}`, `TASK_REMOTE_TASK=${taskId}`, `TASK_REMOTE_BRANCH=${branch}`];
    }
    return [
      ...session.remote.formatRemoteLines(result),
      // 细节已在 TASK_REMOTE_DETAIL 中净化输出，这里只说明 worktree 生命周期不受影响。
      `TASK_REMOTE_WARNING=remote branch sync skipped (${result.status}); worktree lifecycle continues`,
    ];
  } catch (error) {
    return [`TASK_REMOTE_WARNING=remote branch sync failed: ${String(error.message).replace(/[\r\n]+/gu, ' ')}`];
  }
}

/** finish/cancel 前读取本地绑定；状态缺失或损坏时返回 null，由本地命令自身报错。 */
function readRemoteBinding(options) {
  try {
    const state = readTaskState({ runsRoot: options.runsRoot, taskId: options.taskId });
    return state.remote || null;
  } catch {
    return null;
  }
}

function runRemotePruneCli(argv, context) {
  const extra = argv.slice(2);
  if (extra.some((arg) => arg !== '--apply')) throw new Error('usage: task remote prune [--apply]');
  const apply = extra.includes('--apply');
  const pruned = pruneRemoteTasksForCli({ ...context, apply });
  if (!pruned.enabled) {
    console.log('STATUS=SKIPPED');
    console.log('SUMMARY=task.remote is disabled; no remote access was made.');
    return 0;
  }
  const count = (action) => pruned.entries.filter((entry) => entry.action === action).length;
  const failed = count('rejected') + count('unknown');
  console.log(`STATUS=${!apply ? 'DRY_RUN' : (failed > 0 ? 'BLOCKED' : 'OK')}`);
  console.log(apply
    ? `SUMMARY=deleted ${count('deleted')} finished registration(s); kept ${count('keep_active')} active and ${count('keep_invalid')} invalid; ${failed} not deleted.`
    : `SUMMARY=${count('would_delete')} finished registration(s) can be deleted; ${count('keep_active')} active and ${count('keep_invalid')} invalid are kept.`);
  console.log(`TASK_REMOTE_REMOTE=${pruned.cfg.remote}`);
  for (const entry of pruned.entries) console.log(formatRemotePruneLine(entry));
  if (!apply) {
    console.log(count('would_delete') > 0
      ? 'NEXT_ACTION=Review the would_delete entries, then run task remote prune --apply.'
      : 'NEXT_ACTION=Nothing to prune.');
    return 0;
  }
  console.log(failed > 0
    ? 'NEXT_ACTION=Some registrations changed or the remote result is unknown; run task remote list, then re-run task remote prune.'
    : 'NEXT_ACTION=None.');
  return failed > 0 ? 1 : 0;
}

function runRemoteCli(argv, context) {
  const sub = argv[1] || '';
  if (sub === '--help' || sub === '-h') {
    console.log('Usage: node infra/scripts/agent-runner/agent-task.js remote list|prune [--apply]');
    return 0;
  }
  if (sub === 'prune') return runRemotePruneCli(argv, context);
  if (sub !== 'list' || argv.length > 2) throw new Error('usage: task remote list | task remote prune [--apply]');
  const listed = listRemoteTasksForCli(context);
  if (!listed.enabled) {
    console.log('STATUS=SKIPPED');
    console.log('SUMMARY=task.remote is disabled; no remote access was made.');
    return 0;
  }
  console.log('STATUS=OK');
  console.log(`TASK_REMOTE_REMOTE=${listed.cfg.remote}`);
  console.log(`TASK_REMOTE_COUNT=${listed.tasks.length}`);
  for (const entry of listed.tasks) console.log(formatRemoteListLine(entry));
  console.log('NEXT_ACTION=Coordinate with the listed holder before starting the same task; use task takeover only with a reason.');
  return 0;
}

function printHelp() {
  console.log(`Usage:
  node infra/scripts/agent-runner/agent-task.js inspect [--json] [--task <id> [--evidence]] (read-only; does not grant permission)
  node infra/scripts/agent-runner/agent-task.js scan [--json] (read-only; does not run suites)
  node infra/scripts/agent-runner/agent-task.js plan-action --task <id> [--action <name>] [--target <env>] [--json]
  node infra/scripts/agent-runner/agent-task.js paths [--task <id>] (read-only; does not evaluate permissions)
  node infra/scripts/agent-runner/agent-task.js context --task <id> [--max-bytes <bytes>] [--include <path#Lx-Ly>]...
  node infra/scripts/agent-runner/agent-task.js start --task <id> --desc <goal> [--phase <phase>] [--type <type>] [--acceptance <criterion>] --step <safe-step> [--verify-step <effect-step>]
  node infra/scripts/agent-runner/agent-task.js checkpoint --task <id> [--step <S1>] [--acceptance-id <AC1>]... --status <status> [--evidence <text>] [--next <action>]
    Failure: --failure-kind <tool_error|policy_denied|unknown_result> --execution-state <not_started|started|unknown> [--call-id <id>]
    Recovery: --recovery-evidence <verified external outcome or restored authorization>
    Waiting: --step <S1> --status pending --next <what it waits for> (not-started steps only; CONTINUATION_ACTION=WAIT_FOR_USER once it is first incomplete)
  node infra/scripts/agent-runner/agent-task.js exec --task <id> --name <evidence-name> [--cwd main|worktree] -- <command...>
  node infra/scripts/agent-runner/agent-task.js claim --candidate <key> [--json]
  node infra/scripts/agent-runner/agent-task.js resume --task <id> --isolated [--json]
  node infra/scripts/agent-runner/agent-task.js resume [--task <id>|--auto]
  node infra/scripts/agent-runner/agent-task.js extend --task <id> --reason <why> [--add-step <safe-step>] [--add-verify-step <effect-step>] [--add-acceptance <criterion>]
  node infra/scripts/agent-runner/agent-task.js transition --task <id> --phase <phase> --evidence <milestone>
    Independent cleanup only: --defer-cleanup-step <S1> --cleanup-evidence <why QA is independent and retained files are protected>
  node infra/scripts/agent-runner/agent-task.js finish --task <id>
  node infra/scripts/agent-runner/agent-task.js cancel --task <id> --force
  node infra/scripts/agent-runner/agent-task.js takeover --task <id> --reason <why> [--force]   (requires task.remote.enabled)
  node infra/scripts/agent-runner/agent-task.js remote list   (read-only; SKIPPED when task.remote is disabled)
  node infra/scripts/agent-runner/agent-task.js remote prune [--apply]   (previews done/released registrations; --apply deletes them by exact lease)

Repeat step, acceptance, constraint, and evidence options as needed.
Mutation tasks require at least one explicit --acceptance; diagnose, research, and operation tasks may use the goal by default.
Provide --step, --acceptance-id, or both. Repeat --acceptance-id to complete several criteria; a done step and acceptance can share one evidence checkpoint.
exec reuses an evidence name by writing <name>-2.log, <name>-3.log ...; LOG_PATH reports the file actually written.
Safe steps may be retried after interruption. Verify steps must be checked before replay.
New tasks default to type=mutation; use diagnose, research, or operation only for work without tracked-file changes.
diagnose, research, and operation are work classification types, not filesystem permission modes.
start, checkpoint, and resume can write task state and locks even for those types.
Single-session read-only investigations do not require start or resume; use paths only when recording locations need clarification.
With task.remote.enabled, start registers refs/xirang/task/<id> by CAS; takeover bumps the epoch and fences an active previous holder (REGISTERED when there was none).`);
}

function printResumeState(state, statePath) {
  console.log('STATUS=RESUMED');
  console.log(`TASK_ID=${state.task_id}`);
  console.log(`TASK_STATUS=${state.status}`);
  console.log(`CURRENT_PHASE=${state.current_phase}`);
  for (const line of continuationFields(state)) console.log(line);
  console.log(`PLAN_REVISION=${state.plan_revision}`);
  console.log(`STATE_PATH=${statePath}`);
  console.log(`GOAL=${state.goal}`);
  console.log(`CONSTRAINTS=${state.constraints.join(' | ')}`);
  console.log(`COMPLETED_STEPS=${state.steps.filter((step) => step.status === 'done').map((step) => step.id).join(',')}`);
  console.log(`CURRENT_STEP=${state.current_step}`);
  if (state.last_error) console.log(`LAST_ERROR=${state.last_error.message}`);
  console.log(`NEXT_ACTION=${state.next_action}`);
}

function main(argv = process.argv.slice(2)) {
  const rawArgv = argv[0] === '--' ? argv.slice(1) : argv;
  if (process.env.XIRANG_AUTONOMOUS !== undefined && !['inspect', 'scan', 'plan-action'].includes(rawArgv[0])) {
    console.error('STATUS=BLOCKED\nAUTONOMY_BLOCKED=HOST_REQUIRED\nNEXT_ACTION=Use a trusted supervisor.');
    return 1;
  }
  if ((rawArgv[0] === 'claim' || (rawArgv[0] === 'resume' && rawArgv.includes('--isolated')))
      && !rawArgv.some(arg => arg === '--help' || arg === '-h')) {
    return require('./autonomy-claim').runCoordination(rawArgv);
  }
  if (rawArgv[0] === 'plan-action' && !rawArgv.some(arg => arg === '--help' || arg === '-h')) {
    return require('./autonomy-action').runPlanAction(rawArgv.slice(1));
  }
  if (rawArgv[0] === 'scan' && !rawArgv.some(arg => arg === '--help' || arg === '-h')) {
    return require('./autonomy-scan').runScan(rawArgv.slice(1), { safeTaskId, readTaskState, listTaskStates });
  }
  if (rawArgv[0] === 'inspect' && !rawArgv.some(arg => arg === '--help' || arg === '-h')) {
    return require('./autonomy-inspect').runInspection(rawArgv.slice(1), { safeTaskId, readTaskState, listTaskStates });
  }
  if (rawArgv[0] === 'remote') return runRemoteCli(rawArgv, runtimeContext());
  const cli = parseCliArgs(argv);
  if (cli.help || !cli.command) {
    printHelp();
    return 0;
  }
  const context = runtimeContext();
  if (cli.command === 'context') {
    if (!cli.taskId) throw new Error('context requires --task <id>');
    console.log(buildTaskContext({ ...context, ...cli }));
    return 0;
  }
  if (cli.command === 'exec') {
    if (!cli.taskId) throw new Error('exec requires --task <id>');
    const result = executeTaskCommand({
      ...context, ...cli, command: cli.execCommand, registeredCommands: registeredSuiteCommandsOf(context),
    });
    console.log(`STATUS=${result.status}`);
    console.log(`TASK_ID=${result.taskId}`);
    console.log(`NAME=${result.name}`);
    console.log(`EXEC_CWD=${result.cwd}`);
    console.log(`EXIT_CODE=${result.exitCode}`);
    console.log(`DURATION_MS=${result.durationMs}`);
    console.log(`LOG_PATH=${result.logPath}`);
    console.log(`LOG_BYTES=${result.logBytes}`);
    console.log(`LOG_SHA256=${result.logSha256}`);
    if (result.spawnError) console.log(`SPAWN_ERROR=${result.spawnError}`);
    console.log('SUMMARY_BEGIN');
    if (result.summary) console.log(result.summary);
    console.log('SUMMARY_END');
    return result.exitCode;
  }
  if (cli.command === 'paths') {
    // Resolve only: even checking a task through taskPaths() can create its root.
    const statePath = cli.taskId === undefined ? null
      : path.join(context.runsRoot, safeTaskId(cli.taskId), 'state.json');
    console.log('STATUS=OK');
    console.log('SUMMARY=Task recording paths resolved without writes; permissions not evaluated.');
    console.log('SIDE_EFFECTS=NONE');
    console.log(`PROJECT_ROOT=${context.projectRoot}`);
    console.log(`TASK_RUNS_ROOT=${context.runsRoot}`);
    console.log(`TASK_LOCK_ROOT=${context.lockDir}`);
    if (statePath) console.log(`STATE_PATH=${statePath}`);
    console.log('PERMISSION_STATUS=NOT_EVALUATED');
    console.log('NEXT_ACTION=Compare these paths with the active writable roots before authorized task recording; this report grants no permission.');
    return 0;
  }
  if (cli.command === 'start') {
    const { state, remoteLines } = startTaskWithRemote({ ...context, ...cli });
    console.log('STATUS=STARTED');
    console.log(`TASK_ID=${state.task_id}`);
    console.log(`STATE_PATH=${path.join(context.runsRoot, state.task_id, 'state.json')}`);
    console.log(`CURRENT_PHASE=${state.current_phase}`);
    console.log(`PLAN_REVISION=${state.plan_revision}`);
    console.log(`CURRENT_STEP=${state.current_step}`);
    remoteLines.forEach((line) => console.log(line));
    console.log(`NEXT_ACTION=${state.next_action}`);
    return 0;
  }
  if (cli.command === 'takeover') {
    if (!cli.taskId) throw new Error('takeover requires --task <id>');
    const outcome = takeoverTaskWithRemote({ ...context, ...cli });
    console.log('STATUS=OK');
    console.log(`TASK_ID=${outcome.result.taskId}`);
    outcome.lines.forEach((line) => console.log(line));
    console.log(`TASK_LOCAL_STATE=${outcome.localExists ? (outcome.localUpdated ? 'REBOUND' : 'UNCHANGED') : 'MISSING'}`);
    // 只有替换了活跃持有者（TAKEN_OVER）才提示前任已被隔离；补登记（REGISTERED）没有前任可隔离。
    const continueHint = outcome.result.status === 'TAKEN_OVER'
      ? 'Continue in the task worktree; the previous holder is now fenced at push/merge.'
      : 'Continue in the task worktree; the remote registration is now bound to this machine.';
    console.log(outcome.localExists
      ? `NEXT_ACTION=${continueHint}`
      : `NEXT_ACTION=No local task state here: run task start --task ${outcome.result.taskId} ... then worktree resume to continue from the remote branch.`);
    return 0;
  }
  if (cli.command === 'checkpoint') {
    const state = checkpointTask({ ...context, ...cli });
    console.log('STATUS=CHECKPOINTED');
    console.log(`TASK_ID=${state.task_id}`);
    console.log(`TASK_STATUS=${state.status}`);
    console.log(`CURRENT_STEP=${state.current_step}`);
    console.log(`NEXT_ACTION=${state.next_action}`);
    return 0;
  }
  if (cli.command === 'extend') {
    if (!cli.taskId) throw new Error('extend requires --task <id>');
    const state = extendTask({ ...context, ...cli });
    console.log('STATUS=EXTENDED');
    console.log(`TASK_ID=${state.task_id}`);
    console.log(`PLAN_REVISION=${state.plan_revision}`);
    console.log(`CURRENT_STEP=${state.current_step}`);
    console.log(`NEXT_ACTION=${state.next_action}`);
    return 0;
  }
  if (cli.command === 'transition') {
    if (!cli.taskId) throw new Error('transition requires --task <id>');
    if (!cli.phase) throw new Error('transition requires --phase <phase>');
    const state = transitionTaskPhase({ ...context, ...cli });
    console.log(formatTransitionOutput(state));
    return 0;
  }
  if (cli.command === 'resume') {
    if (!cli.taskId && !cli.auto) throw new Error('resume requires --task <id> or --auto');
    const audit = require('../worktree-tools/worktree-audit').auditManagedWorktrees({
      mainRoot: context.projectRoot,
      cwd: context.worktree,
      apply: true,
      excludeBranch: context.branch,
      skipWorktreePath: context.worktree,
    });
    const state = resumeTask({ ...context, taskId: cli.taskId });
    if (!state) {
      console.log('STATUS=NONE');
      return 0;
    }
    printResumeState(state, path.join(context.runsRoot, state.task_id, 'state.json'));
    console.log(`WORKTREE_AUDIT_STATUS=${audit.status}`);
    const cleaned = audit.records.filter((record) => record.state === 'cleaned');
    if (cleaned.length > 0) console.log(`AUDIT_CLEANED=${cleaned.map((record) => record.branch).join(',')}`);
    const recovery = audit.records.filter((record) => record.state === 'recovery_required');
    if (recovery.length > 0) console.log(`AUDIT_RECOVERY_REQUIRED=${recovery.map((record) => record.branch).join(',')}`);
    return 0;
  }
  if (cli.command === 'finish') {
    if (!cli.taskId) throw new Error('finish requires --task <id>');
    const binding = readRemoteBinding({ ...context, taskId: cli.taskId });
    const result = finishTask({ ...context, taskId: cli.taskId });
    console.log(`STATUS=${result.status}`);
    console.log(`TASK_ID=${result.taskId}`);
    if (result.deliverySummary) console.log('DELIVERY_SUMMARY=' + JSON.stringify(result.deliverySummary));
    if (result.blockers) console.log(`BLOCKERS=${result.blockers.join(',')}`);
    if (result.guardOutput) console.log(`GUARD_OUTPUT=${result.guardOutput.replace(/\s+/gu, ' ').trim()}`);
    if (result.reason) console.log(`REASON=${result.reason}`);
    if (result.nextAction) console.log(`NEXT_ACTION=${result.nextAction}`);
    if (result.status === 'OK') {
      finalizeRemoteForCli({ ...context, taskId: cli.taskId }, binding, 'done').forEach((line) => console.log(line));
    }
    return result.status === 'OK' ? 0 : 1;
  }
  if (cli.command === 'cancel') {
    if (!cli.taskId) throw new Error('cancel requires --task <id>');
    const binding = cli.force ? readRemoteBinding({ ...context, taskId: cli.taskId }) : null;
    const result = cancelTask({ ...context, taskId: cli.taskId, force: cli.force });
    console.log(`STATUS=${result.status}`);
    console.log(`TASK_ID=${result.taskId}`);
    finalizeRemoteForCli({ ...context, taskId: cli.taskId }, binding, 'released').forEach((line) => console.log(line));
    return 0;
  }
  throw new Error(`unknown command: ${cli.command}`);
}

module.exports = {
  SCHEMA_VERSION,
  TASK_TYPES,
  TASK_PHASES,
  buildTaskContext,
  bindTaskLocation,
  cancelTask,
  checkpointTask,
  completionBlockers,
  continuationFields,
  createTask,
  executeTaskCommand,
  extendTask,
  finishTask,
  formatTransitionOutput,
  listRemoteTasksForCli,
  pruneRemoteTasksForCli,
  listTaskStates,
  parseCliArgs,
  readTaskState,
  startTaskWithRemote,
  syncRemoteBranchForCli,
  takeoverTaskWithRemote,
  runMutationCompletionGuard,
  resumeTask,
  runtimeContext,
  safeTaskId,
  selectTaskState,
  transitionTaskPhase,
  validateState,
  withTaskLock,
  writeAtomicState,
};

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error('STATUS=BLOCKED');
    if (error.candidates) console.error(`CANDIDATES=${error.candidates.join(',')}`);
    if (Array.isArray(error.outputLines)) error.outputLines.forEach((line) => console.error(line));
    console.error(`REASON=${error.message}`);
    process.exitCode = 1;
  }
}
