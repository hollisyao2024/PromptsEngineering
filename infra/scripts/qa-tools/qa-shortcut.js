'use strict';

const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { primaryContext } = require('../agent-runner/autonomy-inspect');
const task = require('../agent-runner/agent-task');
const { resolveBusinessConfig } = require('./business-config');
const { runBusinessSuites } = require('./qa-run');
const { evaluateBusinessGate } = require('./qa-business-gate');
const { evaluateAssertionEvidence } = require('./qa-assertion-evidence');
const { hash } = require('./qa-shortcut-scope');

function pending(reason) {
  return { status: 'PENDING', mode: 'AGENT', reason, autoContinue: true, continuationAction: 'CONTINUE_CURRENT_TASK',
    summary: '需当前 Agent 继续处理，尚未通过验收', nextAction: '按 AgentRoles/Handbooks/AUTONOMY.md 在原范围执行并核验' };
}
function blocked(reason, extra = {}) {
  return { status: 'BLOCKED', reason, summary: '未通过检查或缺少必要条件',
    nextAction: '检查范围、配置与本轮证据，核实副作用后在授权范围内纠错和复验', ...extra };
}

// Reuse the existing task lock, repair limits, checkpoint history and command
// scope guard. A successful driver cycle still needs the independent QA gate.
async function cycle(cwd, args) {
  const qa = require('./qa-auto');
  const opts = qa.parseArgs(args.filter(x => x !== '--json'));
  const ctx = task.runtimeContext(cwd);
  ctx.worktree = path.resolve(ctx.worktree);
  if (!ctx.config.qa?.auto) return blocked('DRIVER_REQUIRED');
  const target = qa.resolveTarget(ctx.config.qa.auto, opts.scope);
  const result = await qa.executeConfigured(opts, ctx, target, { structured: true });
  const out = result.status === 'TESTS_PASSED' ? pending('FINAL_QA_REQUIRED') : blocked(result.status);
  return { ...out, sideEffects: 'CONFIGURED', testResult: result.status, repairs: result.repairs };
}

async function verify(repoRoot, domain, scope, snapshot) {
  const { config, root: mainRoot } = primaryContext(repoRoot);
  const qa = config.qa;
  const policy = resolveBusinessConfig(config);
  if (!policy.ok) return blocked('CONFIG_INVALID');
  if (!scope.targets.length || !policy.enabled) return pending('AGENT_VERIFICATION_REQUIRED');
  if (snapshot.dirty) return blocked('DIRTY_WORKTREE');
  const current = task.runtimeContext(repoRoot).config.qa;
  if (!isDeepStrictEqual(qa.business, current.business)
    || !isDeepStrictEqual(qa.shortcutSuites, current.shortcutSuites)) return blocked('CONFIG_CHANGED');

  let selected = config;
  if (domain) {
    const names = qa.shortcutSuites?.[domain];
    if (names === undefined) return pending('MODULE_SUITES_REQUIRED');
    if (!Array.isArray(names) || !names.length || new Set(names).size !== names.length) return blocked('INVALID_SUITES');
    const suites = qa.business.suites.filter(suite => names.includes(suite.name));
    if (suites.length !== names.length) return blocked('INVALID_SUITES');
    selected = { ...config, qa: { ...qa, business: { ...qa.business, suites } } };
  }
  const options = { repoRoot, mainRoot, config: selected };
  const run = await runBusinessSuites({ ...options, shortcutModule: domain });
  const fail = reason => blocked(reason, { sideEffects: 'CONFIGURED' });
  if (run.status !== 'OK' && !(domain && run.reason === 'AC_NOT_PROVEN'
      && run.acOpen.length && run.acOpen.every(row => scope.outside({ code: run.reason, subject: row.id })))) {
    return fail(run.reason || 'RUN_FAILED');
  }
  if (!run.worktreeClean || run.headSha !== snapshot.observedRevision) return fail('TARGET_CHANGED');
  // Read back the JUnit copies, labels, environment and revision. Never issue
  // a QA receipt or change the full gate verdict for a partial run.
  let gate;
  const proof = evaluateAssertionEvidence({ ...options, headSha: run.headSha, targets: scope.targets },
    input => (gate = evaluateBusinessGate(input)), domain);
  const verified = proof.rows.filter(row => row.verdict === 'VERIFIED');
  const outsideOnly = domain && gate?.blocks.length && gate.blocks.every(scope.outside);
  if (!proof.digest || proof.resultsDigest !== hash(run.results) || verified.length !== scope.targets.length
    || (proof.status !== 'PASS' && !outsideOnly)) return fail(proof.reason || 'UNVERIFIED');
  return { status: 'OK', sideEffects: 'CONFIGURED', acceptance: domain ? 'MODULE_VERIFIED' : 'PROJECT_VERIFIED',
    observedRevision: proof.headSha, evidenceDigest: proof.digest, verified,
    summary: '已复核本次范围内的本机业务证据，共 ' + verified.length + ' 项',
    nextAction: '交付仍须独立执行 qa verify，按项目要求补充真机或外部验收' };
}
module.exports = { pending, blocked, cycle, verify };
