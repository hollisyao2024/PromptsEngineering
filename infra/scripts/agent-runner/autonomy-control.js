'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { primaryContext, inspect } = require('./autonomy-inspect');
const { createLocalRunner } = require('./autonomy-host');
const { projectKey } = require('./autonomy-store');
const { isSamePath, getCurrentBranch } = require('../worktree-tools/worktree-core');
const ipc = require('./autonomy-ipc');

const builtInObserver = Symbol('local observation only');
const readOnly = action => action === 'status' || action === 'report';
const blocked = (reason, state = 'UNVERIFIED') => ({ status: 'BLOCKED', state, reason,
  summary: '未确认操作完成', nextAction: '核对本机宿主、权限和在途活动，结果不明时禁止重放' });

async function serveControl(options) {
  const { cwd, projectId, authority, budget } = options;
  const ctx = primaryContext(cwd);
  if (!isSamePath(ctx.root, cwd) || projectKey(ctx) !== projectId || !ctx.config.autonomy.enabled
    || getCurrentBranch(cwd) !== ctx.config.baseBranch) throw Error('PRIMARY_REQUIRED');
  const mode = ctx.config.autonomy.mode;
  const instance = randomUUID();
  const stats = { rounds: 0, findings: null, claims: 0, diagnoses: 0, lastStatus: null, decisions: [] };
  let paused = false, closed = false, stopping = false;
  const runner = createLocalRunner({ ...options, onResult(result) {
    stats.lastStatus = result.diagnosis || result.status;
    stats.rounds++;
    if (result.status === 'CLAIMED') stats.claims++;
    if (result.diagnosis === 'RECORDED') stats.diagnoses++;
    stats.findings = result.candidates?.length ?? result.count ?? stats.findings;
    if (result.candidates) stats.decisions = result.candidates
      .filter(x => ['needs_decision', 'waiting_external'].includes(x.classification))
      .map(x => ({ key: x.key, reason: x.failureKind }));
    options.onResult?.(result);
  } });
  function close() {
    if (closed) return;
    closed = true;
    runner.stop();
    detach();
  }
  function handle(action) {
    if (closed || authority?.allowControl?.(action) !== true) return blocked('CONTROL_DENIED');
    if (stopping && ['start', 'resume'].includes(action)) return blocked('STOP_PENDING');
    if (readOnly(action)) {
      const view = inspect([], require('./agent-task'), cwd);
      if (view.status !== 'OK') return blocked(view.reason);
      const state = stopping ? 'STOP_PENDING' : paused ? 'PAUSED' : runner.online() ? 'LISTENING' : 'IDLE';
      return { status: 'OK', state, ...stats, busy: runner.busy(), tasks: view.tasks,
        budget: { configured: view.autonomy.budget, metered: mode === 'execute' ? budget?.usage?.(projectId) ?? null : null },
        summary: '本机状态 ' + state + '，已巡检 ' + stats.rounds + ' 轮',
        nextAction: '核实待决策项和任务证据，预算上限不代表剩余额度' };
    }
    if (action === 'stop' || action === 'pause') {
      if (action === 'stop') stopping = true;
      const freeze = runner.pause();
      paused = true;
      // Revoking observation must not strand a detached watcher. This path
      // is private to the built-in read-only process, never an execute host.
      if (freeze.status !== 'PAUSED' && options[builtInObserver] && mode === 'observe'
        && action === 'stop' && !runner.online() && !runner.busy()) {
        close();
        return { status: 'OK', state: 'STOPPED', summary: '只读观察已停用', nextAction: '保留任务证据' };
      }
      if (freeze.status !== 'PAUSED') return blocked(freeze.reason || 'UNCONFIRMED_PAUSE', 'VERIFY_REQUIRED');
      if (action === 'pause') return { status: 'OK', state: 'PAUSED', summary: '已暂停新领取', nextAction: '核对在途任务' };
      const drained = runner.shutdownStatus();
      if (drained.status !== 'DRAINED') return { ...blocked(drained.reason, drained.status), active: drained.active };
      close();
      return { status: 'OK', state: 'STOPPED', summary: '已确认在途结果并停止本机实例', nextAction: '保留任务证据' };
    }
    if (action === 'resume') {
      if (!paused || runner.busy()) return blocked('NOT_READY');
      const release = runner.releasePause();
      if (release.status !== 'READY') return blocked(release.reason || 'RESUME_DENIED');
      paused = false;
    }
    if (paused) return blocked('PAUSED', 'PAUSED');
    const result = runner.start();
    if (result.status !== 'LISTENING') return blocked(result.reason || 'START_FAILED');
    return { status: 'OK', state: result.status, summary: '本机监听已启动', nextAction: '用 /auto report 核对巡检结果' };
  }

  const detach = await ipc.listen(ctx, action => {
    const result = handle(action);
    return { ...result, mode, instance, online: runner.online() };
  });
  return { close, online: runner.online, async idle() {
    const deadline = Date.now() + ipc.timeout;
    while (runner.busy() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    if (runner.busy()) throw Error('STILL_RUNNING');
  } };
}

// The detached built-in worker can only observe. It has no budget, diagnosis
// callback, shell entry point or execution authority, even after config drift.
async function observe() {
  const ctx = primaryContext(process.cwd());
  const projectId = projectKey(ctx);
  if (ctx.config.autonomy.mode !== 'observe' || !process.send) throw Error('OBSERVE_ONLY');
  const server = await serveControl({ cwd: process.cwd(), projectId, [builtInObserver]: true, authority: {
    allowControl: action => ipc.actions.has(action),
    allowWake: id => id === projectId,
    confirmDrained: req => ({ ...req, intakeFrozen: true, workersIdle: true, effectsVerified: true }),
  } });
  try {
    const result = await ipc.send(ctx, 'start');
    if (!result || !process.connected) throw Error('NO_LAUNCH_REPLY');
    if (result.status !== 'OK') server.close();
    process.send({ projectId, result }, error => { if (error) server.close(); });
  } catch (error) { server.close(); throw error; }
}

function launch(ctx) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(path|systemroot|windir|comspec|pathext|systemdrive|home|userprofile|temp|tmp|tmpdir|lang)$/i.test(name)));
  Object.assign(env, { GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, '--observe'], {
      cwd: ctx.root, env, windowsHide: true, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const timer = setTimeout(() => {
      if (child.connected) child.disconnect();
      reject(Error('LAUNCH_TIMEOUT'));
    }, ipc.timeout);
    const failed = () => { clearTimeout(timer); reject(Error('LAUNCH_FAILED')); };
    child.once('error', failed);
    child.once('exit', failed);
    child.once('message', data => {
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      if (data?.projectId !== projectKey(ctx) || !data.result) return failed();
      resolve(data.result);
    });
    child.unref();
  });
}

async function requestControl(cwd, action) {
  if (!ipc.actions.has(action) || process.env.XIRANG_AUTONOMOUS !== undefined) return blocked('CONTROL_DENIED');
  const ctx = primaryContext(cwd);
  if (!isSamePath(ctx.root, cwd)) return blocked('PRIMARY_REQUIRED');
  const { enabled, mode } = ctx.config.autonomy;
  if (['start', 'resume'].includes(action) && !enabled) return blocked('AUTONOMY_DISABLED');
  const effects = readOnly(action) ? 'NONE' : 'LOCAL';
  try {
    let result = await ipc.send(ctx, action);
    if (!result && action === 'start') {
      if (mode !== 'observe') return blocked('HOST_REQUIRED');
      result = await launch(ctx);
    }
    if (result) return { ...result, sideEffects: effects, authorized: false, acceptance: 'UNVERIFIED' };
    if (!readOnly(action)) return blocked('NOT_CONNECTED', 'NOT_CONNECTED');
    return { status: 'OK', online: false, state: 'NOT_CONNECTED', mode, sideEffects: 'NONE',
      summary: '未连接本项目的本机控制端', nextAction: '先查证宿主，不据此判断其他机器或已有任务' };
  } catch {
    return { ...blocked('CONTROL_UNVERIFIED', 'VERIFY_REQUIRED'), sideEffects: readOnly(action) ? 'NONE' : 'UNKNOWN' };
  }
}

if (require.main === module && process.argv[2] === '--observe' && process.send
  && process.env.XIRANG_AUTONOMOUS === undefined) observe().catch(() => { process.exitCode = 1; });

module.exports = { requestControl, serveControl };
