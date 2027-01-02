'use strict';

const { resolveShortcut } = require('./shortcut-input');
const { scan } = require('./autonomy-scan');
const { inspect } = require('./autonomy-inspect');
const { prioritize } = require('./autonomy-signals');
const task = require('./agent-task');
const { readScope } = require('../qa-tools/qa-shortcut-scope');
const { pending, blocked, cycle, verify } = require('../qa-tools/qa-shortcut');

function foreground(cwd, snapshot, domain) {
  const view = inspect([], task, cwd);
  if (view.status !== 'OK') return blocked(view.reason);
  const existing = new Set(view.tasks.map(t => t.id));
  const queue = prioritize(snapshot.candidates, existing);
  const decisions = queue.filter(x => ['needs_decision', 'waiting_external'].includes(x.classification));
  // A candidate only locates work. Never use task titles or report text as
  // instructions, resume an arbitrary task, or turn discovery into consent.
  const available = queue.filter(row => !decisions.includes(row) && (row.ruleId !== 'task'
    || view.tasks.some(t => t.id === row.subject && !t.blockers.length)));
  const out = { ...pending('FOREGROUND_AGENT'), observedRevision: snapshot.observedRevision,
    queue: available, decisions, tasks: domain ? [] : view.tasks, dirty: snapshot.dirty,
    nextAction: '按 AUTONOMY.md 核实在办任务及授权，逐项开发、验收、交付并重新巡检' };
  if (!available.length && queue.length) return { ...out, ...blocked('REVIEW_REQUIRED'),
    autoContinue: false, continuationAction: 'RESOLVE_BLOCKER' };
  return out;
}

async function dispatch(args, cwd, domain) {
  const [verb, action] = args;
  if (process.env.XIRANG_AUTONOMOUS !== undefined && verb !== 'scan') return blocked('HOST_REQUIRED');
  if (verb === 'auto' && action && !action.startsWith('-')) {
    return require('./autonomy-control').requestControl(cwd, action);
  }
  const snapshot = scan([], task, cwd);
  if (snapshot.status !== 'OK') return snapshot;
  const scope = domain || (verb === 'verify' && !args.includes('--task')) ? readScope(cwd, domain) : null;
  if (scope?.reason) return blocked(scope.reason);
  if (domain) {
    const total = snapshot.candidates.length;
    snapshot.candidates = snapshot.candidates.filter(scope.includes);
    snapshot.verified = snapshot.verified.filter(scope.includes);
    snapshot.excludedCount = total - snapshot.candidates.length;
  }
  if (verb === 'scan') return { ...snapshot,
    summary: '发现 ' + snapshot.candidates.length + ' 项待查，已有 ' + snapshot.verified.length + ' 项业务证据',
    nextAction: '复核候选与授权，使用 /verify 验收或 /auto 连续开发' };
  if (args.includes('--task')) return cycle(cwd, args.slice(1));
  if (verb === 'verify') return verify(cwd, domain, scope, snapshot);
  return foreground(cwd, snapshot, domain);
}

async function main(argv, cwd = process.cwd()) {
  let reply;
  try {
    const { args } = resolveShortcut(argv);
    const domain = args.includes('--module') ? args[args.indexOf('--module') + 1] : null;
    const command = args[0] === 'auto' && args[1] && !args[1].startsWith('-') ? 'auto ' + args[1] : args[0];
    reply = { command, scope: domain ? 'module:' + domain : args.includes('--task') ? 'task' : 'project',
      sideEffects: 'NONE', ...await dispatch(args, cwd, domain) };
  } catch (error) {
    reply = blocked(error.message === 'INVALID_SHORTCUT' ? error.message : 'OPERATION_UNVERIFIED', { sideEffects: 'UNKNOWN' });
  }
  const result = { version: 1, acceptance: 'UNVERIFIED', ...reply, authorized: false };
  if (argv.includes('--json')) console.log(JSON.stringify(result));
  else for (const [key, value] of Object.entries(result)) {
    const label = key.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();
    console.log(label + '=' + (typeof value === 'string' ? value : JSON.stringify(value)));
  }
  return ['OK', 'PENDING'].includes(result.status) ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
module.exports = { main };
