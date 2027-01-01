'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { analyzeSpec } = require('../qa-tools/qa-paths');
const { resolveBusinessConfig } = require('../qa-tools/business-config');
const { evaluateBusinessGate } = require('../qa-tools/qa-business-gate');
const { readResults, resultsDirectory, judgeAc } = require('../qa-tools/business-results');

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function directories(...paths) {
  for (const dir of paths) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw Error('Invalid evidence directory');
  }
}

// Reuse the read-only gate, never qa verify (which can run suites). Its
// acceptance and path findings are meaningful only after integrity checks.
function verifiedReport(ctx, root, headSha) {
  const directory = resultsDirectory(ctx.config, ctx.root, root);
  directories(path.dirname(directory), directory, path.join(directory, 'reports'));
  const before = readResults(directory);
  if (!before.ok) return { gap: before.code };
  const gate = evaluateBusinessGate({ repoRoot: root, mainRoot: ctx.root, config: ctx.config, headSha });
  const blocker = gate.blocks.find(x => !['AC_NOT_PROVEN', 'PATH_COVERAGE_GAP'].includes(x.code));
  if (blocker) return { gap: blocker.code };
  if (gate.risks.some(x => x.code === 'RISK_FLAKY')) return { gap: 'RISK_FLAKY' };
  const after = readResults(directory);
  const digest = fingerprint(before.results);
  if (!after.ok || fingerprint(after.results) !== digest) return { gap: 'REPORT_CHANGED' };
  return { results: before.results, digest, paths: gate.blocks.filter(x => x.code === 'PATH_COVERAGE_GAP') };
}

function collectAcceptance(ctx, root, head, changed, add) {
  // Template sources have no application PRD. Skipping it grants no proof.
  if (ctx.config.template?.role === 'source') return;
  const docs = path.join(root, 'docs');
  directories(docs, path.join(docs, 'prd-modules'), path.join(docs, 'qa-modules'));
  const analysis = analyzeSpec({ repoRoot: root });
  const acs = analysis.spec?.acs || [];
  const invalid = analysis.noAtomicAc || !acs.length ? 'NO_ATOMIC_AC'
    : analysis.status !== 'OK' ? 'SPEC_INVALID' : null;
  if (invalid) {
    add('spec', 'atomic', invalid, 'missing_evidence', ['qa-paths'], 'acceptance');
    return;
  }
  const business = resolveBusinessConfig(ctx.config);
  const gap = changed ? 'DIRTY_WORKTREE' : !business.ok ? 'CONFIG_INVALID'
    : !business.enabled ? 'BUSINESS_DISABLED' : null;
  const report = gap ? { gap } : verifiedReport(ctx, root, head);
  const evidence = report.digest ? ['qa-run:' + head, 'results:' + report.digest] : ['qa-paths'];
  for (const item of report.paths || []) {
    add('path', fingerprint(item.subject), 'PATH_COVERAGE_GAP', 'missing_evidence', evidence, 'acceptance');
  }
  for (const ac of acs) {
    const record = (code, category) => add('ac', ac.id, code, category, ['ac:' + ac.id, ...evidence], 'acceptance');
    if (ac.verification !== 'auto') record('MANUAL_ACCEPTANCE', 'needs_decision');
    else if (report.gap) record(report.gap, 'missing_evidence');
    else {
      const row = report.results.acs[ac.id];
      const result = judgeAc(row);
      if (result.proven) record('AC_PROVEN', 'verified');
      else if (result.state === 'failed') record('ASSERTION_FAILED', 'deviation');
      else if (result.state === 'missing' && row?.platforms?.some(p => !row.by_platform?.[p] || row.by_platform[p] === 'missing')) {
        record('PLATFORM_MISSING', 'waiting_external');
      } else record('AC_NOT_PROVEN', 'missing_evidence');
    }
  }
}

module.exports = { collectAcceptance };
