'use strict';

// Local observations only. Never invoke QA runners, remote Git commands,
// recovery, worktree auditing/cleanup or a project-supplied command here.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { primaryContext, readLocalTasks, summarizeTask } = require('./autonomy-inspect');
const { resolveRuntimePath } = require('../shared/config');
const { isSamePath, readSessions } = require('../worktree-tools/worktree-core');
const { readQaVerificationReceipt, getQaVerificationReceiptPath } = require('../qa-tools/qa-verification-state');
const { collectAcceptance } = require('./autonomy-scan-qa');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hints = {
  missing_evidence: 'Verify the missing evidence against this revision.',
  needs_decision: 'Preserve state for a decision.',
  waiting_external: 'Check the external outcome before proceeding.',
  deviation: 'Reproduce the observed failure before proposing a change.',
  verified: 'No action for this observation.',
};

function localGit(cwd, args) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '' },
  }).trimEnd();
}

function observations(projectId, observedRevision) {
  const found = new Map();
  function add(ruleId, subject, failureKind, classification, sourceRefs, scope) {
    // The logical issue survives a new revision. Version and evidence are
    // separate, so future claimers must still revalidate their inputs.
    const key = digest([projectId, ruleId, subject, failureKind]);
    const refs = [...new Set([...(found.get(key)?.sourceRefs || []), ...sourceRefs])].sort();
    found.set(key, { key, ruleId, subject, failureKind, classification, sourceRefs: refs, scope,
      observedRevision, evidenceId: digest([key, observedRevision, refs]), nextAction: hints[classification] });
  }
  return { add, list: () => [...found.values()].sort((a, b) => a.key.localeCompare(b.key)) };
}

function collectTasks(states, add) {
  for (const state of states) {
    const row = summarizeTask(state);
    const refs = ['task:' + row.id];
    const record = (code, category) => add('task', row.id, code, category, refs, 'task');
    if (row.blockers.includes('WAIT_FOR_USER')) record('WAIT_FOR_USER', 'needs_decision');
    else if (row.blockers.includes('policy_denied')) record('POLICY_DENIED', 'waiting_external');
    else if (row.blockers.includes('verify_required')) record('VERIFY_REQUIRED', 'waiting_external');
    else if (row.blockers.includes('blocked')) record('BLOCKED', 'missing_evidence');
    else if (row.pendingAcceptance || row.missingEvidence) record('ACCEPTANCE_OPEN', 'missing_evidence');
    else if (!['completed', 'cleanup_pending'].includes(state.status)) record('COMPLETION_UNVERIFIED', 'missing_evidence');
  }
}

function collectSessions(ctx, add) {
  const dir = resolveRuntimePath(ctx.config, ctx.root, ctx.config.worktree?.sessionDir, 'worktree-sessions');
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (!stat.isDirectory()) throw Error('Invalid session root');
  const files = fs.readdirSync(dir, { withFileTypes: true }).filter(x => x.name.endsWith('.json'));
  if (!files.every(x => x.isFile())) throw Error('Invalid session entry');
  const sessions = readSessions(ctx.config, ctx.root);
  // The legacy listing tolerates malformed files. A scan must never silently
  // turn a partial read into an empty queue.
  if (sessions.length !== files.length) throw Error('Incomplete session snapshot');
  const entries = localGit(ctx.root, ['worktree', 'list', '--porcelain', '-z']).split('\0\0').map(item => {
    const lines = item.split('\0');
    return { dir: lines[0].slice(9), branch: lines.find(x => x.startsWith('branch refs/heads/'))?.slice(18),
      head: lines.find(x => x.startsWith('HEAD '))?.slice(5) };
  });
  for (const session of sessions) {
    if (!session.branch || typeof session.branch !== 'string' || typeof session.worktree !== 'string'
      || !path.isAbsolute(session.worktree) || typeof session.status !== 'string') throw Error('Invalid session');
    const subject = digest(session.branch).slice(0, 20);
    const addIssue = code => add('worktree', subject, code, 'needs_decision', ['session:' + subject], 'worktree');
    const entry = entries.find(x => isSamePath(x.dir, session.worktree));
    if (session.status === 'recovery_required') addIssue('RECOVERY_REQUIRED');
    else if (session.status === 'cleanup_pending') addIssue('CLEANUP_PENDING');
    else if (!entry || entry.branch !== session.branch) addIssue('WORKTREE_POINTER_DRIFT');
    else if (session.head && entry.head !== session.head) {
      add('worktree', subject, 'SESSION_HEAD_CHANGED', 'missing_evidence', ['session:' + subject], 'worktree');
    }
  }
  return sessions.length;
}

function checkReceipt(ctx, current, head, add) {
  const file = getQaVerificationReceiptPath(ctx.config, ctx.root, current);
  const dir = fs.lstatSync(path.dirname(file), { throwIfNoEntry: false });
  if (!dir) return;
  if (!dir.isDirectory()) throw Error('Invalid receipt directory');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw Error('Invalid receipt');
  const receipt = readQaVerificationReceipt(ctx.config, ctx.root, current);
  // A local receipt cannot establish remote base freshness or authorize merge.
  const local = ctx.config.git?.mode === 'local';
  const baseRef = (local ? 'refs/heads/' : 'refs/remotes/origin/') + ctx.config.baseBranch;
  let base;
  try { base = localGit(current, ['rev-parse', '--verify', baseRef + '^{commit}']); }
  catch { base = null; }
  if (!base || receipt?.base_sha !== base || (receipt.git_mode || 'remote') !== (local ? 'local' : 'remote')
    || receipt?.head_sha !== head || receipt.verdict !== 'passed' || receipt.base_branch !== ctx.config.baseBranch
    || receipt.branch !== localGit(current, ['branch', '--show-current'])) {
    add('receipt', 'current', 'RECEIPT_MISMATCH', 'missing_evidence', ['qa-receipt'], 'worktree');
  }
}

function scan(args, api, cwd = process.cwd()) {
  const base = { version: 1, authorized: false, sideEffects: 'NONE', acceptance: 'UNVERIFIED' };
  let reason = 'INVALID_ARGUMENT';
  try {
    if (args.length > 1 || (args.length && args[0] !== '--json')) throw Error(reason);
    reason = 'INVALID_CONFIG';
    const ctx = primaryContext(cwd);
    reason = 'REVISION_UNKNOWN';
    const root = path.resolve(localGit(cwd, ['rev-parse', '--show-toplevel']));
    const head = () => localGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const observedRevision = head();
    const projectId = digest(['local', ctx.root]);
    // The registry already scopes task IDs by origin. Paths differ across clones.
    const shared = ctx.config.git?.mode !== 'local' && ctx.config.task?.remote?.enabled
      && ctx.config.autonomy?.actions?.includes('coordinate');
    const { add, list } = observations(shared ? 'refs/xirang/task/v1' : projectId, observedRevision);
    reason = 'INVALID_TASK_STATE';
    const states = readLocalTasks(ctx, undefined, api);
    collectTasks(states, add);
    reason = 'INVALID_SESSION';
    const sessionCount = collectSessions(ctx, add);
    reason = 'INVALID_RECEIPT';
    checkReceipt(ctx, root, observedRevision, add);
    reason = 'INVALID_EVIDENCE';
    const dirty = () => !!localGit(root, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=all']);
    const changed = dirty();
    collectAcceptance(ctx, root, observedRevision, changed, add);
    reason = 'REVISION_CHANGED';
    if (head() !== observedRevision || dirty() !== changed) throw Error(reason);
    const rows = list();
    const candidates = rows.filter(row => row.classification !== 'verified');
    const verified = rows.filter(row => row.classification === 'verified');
    return { ...base, status: 'OK', projectId, observedRevision, dirty: changed, sessionCount,
      taskCount: states.length, candidates, verified,
      summary: 'Candidates: ' + candidates.length + '. Verified observations: ' + verified.length + '.',
      nextAction: 'Review observations. Scanning never claims a task or certifies delivery.' };
  } catch {
    return { ...base, status: 'BLOCKED', reason, summary: reason, nextAction: 'Resolve the incomplete snapshot before relying on it.' };
  }
}

function runScan(args, api) {
  const out = scan(args, api);
  if (args.includes('--json')) console.log(JSON.stringify(out));
  else {
    console.log('STATUS=' + out.status);
    console.log('SUMMARY=' + out.summary);
    console.log('SIDE_EFFECTS=NONE');
    if (out.reason) console.log('REASON=' + out.reason);
    for (const row of out.candidates || []) console.log('CANDIDATE=' + JSON.stringify(row));
    for (const row of out.verified || []) console.log('VERIFIED=' + JSON.stringify(row));
    console.log('NEXT_ACTION=' + out.nextAction);
  }
  return out.status === 'OK' ? 0 : 1;
}

module.exports = { scan, runScan };
