'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveContainerPath } = require('./config');
const { isSamePath } = require('../worktree-tools/worktree-core');

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);
const actions = new Set(['commit','feature','pr','merge','release','main','tag','remove']);
const ref = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/u.test(value)
  && !value.includes('..') && !value.includes('//') && !value.endsWith('/');
const drift = () => { throw Error('DELIVERY_DRIFT'); };

function validateBinding(binding) {
  if (!binding || !['local','remote'].includes(binding.mode) || !oid(binding.head) || !oid(binding.tree)
      || !ref(binding.branch) || !ref(binding.baseBranch) || binding.branch === binding.baseBranch) drift();
}
function validateTarget(target) {
  if (!target || !oid(target.sha)) drift();
  for (const [key, value] of Object.entries(target)) {
    if (['sha','tree','parent','base'].includes(key) ? !oid(value)
      : key === 'pr' ? !Number.isSafeInteger(value) || value <= 0 : key !== 'tag' || (value !== '' && !ref(value))) drift();
  }
}
function validateDelivery(delivery, id) {
  validateBinding(delivery);
  if (delivery.version !== 1 || delivery.task !== digest(id) || !Array.isArray(delivery.events)) drift();
  const last = new Map();
  for (const e of delivery.events) {
    if (!e || !actions.has(e.action) || !['INTENT','VERIFIED'].includes(e.status)
        || !/^S[1-9]\d*$/u.test(e.step) || !Number.isSafeInteger(e.attempt) || e.attempt < 0
        || !Number.isFinite(Date.parse(e.at))) drift();
    validateTarget(e.target);
    if (e.action === 'pr' && e.status === 'VERIFIED' && (!Number.isSafeInteger(e.pr) || e.pr < 1)) drift();
    const prev = last.get(e.action);
    if (prev?.status === 'VERIFIED' || (prev && prev.id !== e.id)
        || e.attempt !== (prev?.attempt || 0) + Number(e.status === 'INTENT')
        || e.id !== digest([delivery.task, delivery.head, delivery.branch, e.step, e.action, e.target])) drift();
    last.set(e.action, e);
  }
  return last;
}

// Persist intent BEFORE calling the adapter. Read the actual resource both
// before and after each call, including when a successful reply is lost.
function openLedger(ctx, binding, authorize, idle) {
  const task = require('../agent-runner/agent-task');
  validateBinding(binding);
  const initial = task.readTaskState(ctx);
  const step = initial.current_step;
  const seed = { version: 1, task: digest(ctx.taskId), ...binding, events: [] };
  let saved = initial.delivery;
  let ledger = saved || seed;
  if (digest({ ...ledger, events: [] }) !== digest(seed)) drift();
  const events = validateDelivery(ledger, ctx.taskId);
  function permission() {
    if (authorize() !== true) throw Error('DELIVERY_DENIED');
  }
  function append(action, target, status, pr) {
    const prev = events.get(action);
    const event = { action, target, step, status, at: new Date().toISOString(),
      id: digest([ledger.task, ledger.head, ledger.branch, step, action, target]),
      attempt: (prev?.attempt || 0) + Number(status === 'INTENT') };
    if (pr !== undefined) event.pr = pr;
    const next = { ...ledger, events: [...ledger.events, event] };
    validateDelivery(next, ctx.taskId);
    task.withTaskLock({ ...ctx, strict: true }, () => {
      const current = task.readTaskState(ctx);
      if (current.status !== 'running' || current.task_type !== 'mutation' || current.current_step !== step
          || current.branch !== binding.branch || !isSamePath(current.project_root, ctx.projectRoot)
          || !current.steps.some(s => s.id === step && s.status === 'running' && s.replay === 'verify_first')
          || JSON.stringify(saved) !== JSON.stringify(current.delivery)) throw Error('DELIVERY_CHANGED');
      current.delivery = next;
      current.updated_at = event.at;
      task.writeAtomicState({ ...ctx, state: current });
    });
    saved = ledger = next;
    events.set(action, event);
  }
  function unknown(action) {
    const event = events.get(action);
    task.checkpointTask({ ...ctx, stepId: step, status: 'verify_required', executionState: 'unknown',
      failureKind: 'unknown_result', callId: event.id, evidence: ['DELIVERY_UNKNOWN=' + action],
      nextAction: 'Verify the recorded target and outstanding workers before recovery.' });
    throw Error('DELIVERY_UNKNOWN ' + action);
  }

  async function perform(action, target, read, write, pullNumber) {
    validateTarget(target);
    const previous = events.get(action);
    if (previous && digest(previous.target) !== digest(target)) drift();
    let seen;
    try { seen = await read(); }
    catch (error) {
      if (previous?.status === 'INTENT') unknown(action);
      throw error;
    }
    if (seen === 'MATCH') {
      if (previous?.status !== 'VERIFIED') append(action, target, 'VERIFIED', pullNumber?.());
      else if (previous.pr !== pullNumber?.()) drift();
      return;
    }
    if (seen !== 'MISSING' || previous?.status === 'VERIFIED' || typeof write !== 'function') drift();
    if (previous && idle?.(previous.id) !== true) throw Error('DELIVERY_UNKNOWN outstanding operation');
    permission();
    append(action, target, 'INTENT');
    permission();
    try { await write(); } catch { /* An exception alone says nothing about external effects. */ }
    let outcome;
    try { outcome = await read(); } catch { unknown(action); }
    if (outcome !== 'MATCH') unknown(action);
    append(action, target, 'VERIFIED', pullNumber?.());
  }
  return { perform, permission, get: action => events.get(action),
    // Local release preparation has no durable external reader until we
    // know the exact commit. An interrupted preparation needs manual proof.
    prepare(target) {
      if (events.has('release')) throw Error('DELIVERY_UNKNOWN release preparation');
      permission();
      append('release', target, 'INTENT');
    },
    prepared(target) {
      const previous = events.get('release');
      if (previous?.status !== 'INTENT') drift();
      validateTarget(target);
      append('release', previous.target, 'VERIFIED');
      append('commit', target, 'VERIFIED');
    },
  };
}

function beginDelivery(authority, kind, cwd, branch, baseBranch, git, mode) {
  if (authority === undefined) return null;
  const { runtimeContext } = require('../agent-runner/agent-task');
  const { planAction } = require('./autonomy-policy');
  const ctx = { ...runtimeContext(cwd), taskId: authority.taskId };
  const args = process.argv.slice(2);
  const head = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  const allow = () => {
    const plan = planAction({ taskId: ctx.taskId, cwd, kind, args }, authority.readScopes);
    return plan.revision === head && require('../agent-runner/autonomy-ownership').executionAllowed(plan, cwd, authority);
  };
  if (!allow()) throw Error('DELIVERY_DENIED');
  const binding = { mode, head, tree, branch, baseBranch };
  const journal = openLedger(ctx, binding, allow, id => authority.confirmIdle?.({ taskId: ctx.taskId, operationId: id }));
  return { journal, binding };
}

function complete(state) {
  if (!state.delivery) return true;
  const d = state.delivery;
  const events = validateDelivery(d, state.task_id);
  if ([...events.values()].some(e => e.status !== 'VERIFIED')) return false;
  const target = events.get('main')?.target;
  if (!target?.tree) return false;
  if (d.mode === 'local') return target.sha === d.head && target.tree === d.tree;
  const merge = events.get('merge')?.target;
  const pr = events.get('pr');
  const prepared = events.get('commit')?.target;
  if (!merge?.base || !merge.pr || merge.sha !== d.head || events.get('remove')?.target.sha !== d.head
      || (pr && (pr.pr !== merge.pr || pr.target.sha !== d.head))
      || (events.has('feature') && (!pr || events.get('feature').target.sha !== d.head))) return false;
  if (events.has('release')) {
    const source = events.get('release').target;
    if (source.tree !== d.tree || source.pr !== merge.pr || target.parent !== source.sha
        || !prepared || digest(prepared) !== digest(target)) return false;
  } else if (target.tree !== d.tree || target.sha !== target.parent || prepared) return false;
  const tag = events.get('tag')?.target;
  return target.tag ? tag?.sha === target.sha && tag.tag === target.tag : !tag;
}

function checkDelivery(state, config, git) {
  if (!state.delivery) return true;
  try {
    const d = state.delivery;
    const events = validateDelivery(d, state.task_id);
    if (!complete(state) || d.mode !== config.git.mode || config.baseBranch !== d.baseBranch) return false;
    const target = events.get('main').target;
    if (git(['branch','--show-current']) !== d.baseBranch || git(['rev-parse','HEAD']) !== target.sha
        || git(['rev-parse','HEAD^{tree}']) !== target.tree
        || git(['for-each-ref','--format=%(refname)','refs/heads/' + d.branch])) return false;
    if (d.mode === 'local') return true;
    const { remoteRef } = require('./delivery-refs');
    return remoteRef(git, 'refs/heads/' + d.baseBranch) === target.sha
      && remoteRef(git, 'refs/heads/' + d.branch) === ''
      && (!target.tag || remoteRef(git, 'refs/tags/' + target.tag) === target.sha);
  } catch { return false; }
}

function exportSummary(state, config, now) {
  const d = state.delivery;
  if (!complete(state) || !d) drift();
  const events = validateDelivery(d, state.task_id);
  const days = config.autonomy.evidence.retainDays;
  if (state.task_type !== 'mutation' || state.steps.some(s => s.status !== 'done' || !s.evidence?.length)
      || state.acceptance_criteria.some(x => x.status !== 'done' || !x.evidence?.length)) drift();
  if (!Number.isSafeInteger(days) || days < 0 || days > 36500) drift();
  const row = { version: 1, taskKey: digest(state.task_id), mode: d.mode, head: d.head,
    main: events.get('main').target.sha, tree: events.get('main').target.tree,
    acceptance: state.acceptance_criteria.map(x => ({ id: digest(x.id), verified: x.status === 'done' })),
    checks: [...events.values()].map(e => ({ action: e.action, attempts: e.attempt, evidenceId: digest(e) })),
    taskGuard: 'PASS', repositoryGuard: 'UNVERIFIED', retained: days > 0,
    expiresAt: days ? now + days * 86400000 : null };
  if (!days) return row;
  const root = resolveContainerPath(config, state.project_root, 'artifacts');
  const dir = path.join(root, 'delivery-summaries');
  for (const item of [root, dir]) {
    fs.mkdirSync(item, { recursive: true });
    if (!fs.lstatSync(item).isDirectory()) throw Error('Invalid delivery summary directory');
  }
  // This namespace owns only these content-addressed, expiring exports.
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/u.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (old.version === 1 && old.retained === true && Number.isSafeInteger(old.expiresAt)
        && old.expiresAt <= now && digest(old) + '.json' === entry.name) fs.unlinkSync(file);
  }
  const file = path.join(dir, digest(row) + '.json');
  const bytes = JSON.stringify(row, null, 2) + '\n';
  if (!fs.existsSync(file)) fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  if (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== bytes) drift();
  return row;
}

module.exports = { beginDelivery, openLedger, complete, checkDelivery, exportSummary, oid, drift, validateDelivery };
