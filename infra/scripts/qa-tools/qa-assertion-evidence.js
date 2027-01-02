'use strict';

// Independent, read-only review of existing first-round JUnit copies.
// The business gate additionally rechecks repeat runs and consistency.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { analyzeSpec } = require('./qa-paths');
const { readCopy, sha256 } = require('./qa-business-gate-integrity');
const { resolveBusinessConfig } = require('./business-config');
const { readResults, resultsDirectory, reportCopyPath, parseJunitReport,
  extractCaseLabels, judgeAc, MAX_REPORT_BYTES } = require('./business-results');
const { isSamePath } = require('../worktree-tools/worktree-core');

const hash = data => sha256(JSON.stringify(data));
const environment = () => ({ kind: 'local', os: process.platform, arch: process.arch, node: process.version });
const blocked = reason => ({ status: 'BLOCKED', reason, rows: [] });
const hex = /^[a-f0-9]{64}$/;

function businessBinding(spec) {
  // IDs alone are insufficient: changing Given/When/Then invalidates evidence.
  return { version: 1, specDigest: hash([spec.acs, spec.pathsDocs]), environment: environment() };
}

function localGit(repoRoot, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: repoRoot, windowsHide: true, timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function caseIndex(results, directory) {
  const cases = [];
  for (const suite of results.suites) {
    const copy = readCopy(path.join(directory, reportCopyPath(suite.name)));
    if (copy.error || sha256(copy.buffer) !== suite.report?.sha256) throw Error('Report changed');
    const parsed = parseJunitReport(copy.buffer, { maxBytes: MAX_REPORT_BYTES });
    if (!parsed.ok || !parsed.cases.length) throw Error('No cases');
    parsed.cases.forEach((row, index) => {
      const labels = extractCaseLabels(row);
      cases.push({ ...labels, location: { suite: suite.name, platform: suite.platform, index,
        value: row.status, reportDigest: suite.report.sha256, caseDigest: hash([row.classname, row.name]) } });
    });
  }
  return cases;
}

function machineRow(ac, results, cases) {
  const row = { id: ac.id, verdict: 'NOT_PROVEN', observations: [] };
  if (!judgeAc(results.acs[ac.id]).proven) return row;
  // Require exact declared test IDs on every requested platform. A test
  // citing a different rule cannot be silently reassigned via the TC alone.
  for (const platform of ac.platforms.length ? ac.platforms : [null]) {
    for (const tc of ac.tcs.length ? ac.tcs : [null]) {
      const hits = cases.filter(x => (!platform || x.location.platform === platform)
        && (tc ? x.tcs.includes(tc) : x.acs.includes(ac.id))
        && (!x.acs.length || x.acs.includes(ac.id)));
      if (!hits.length || hits.some(x => x.location.value !== 'passed')) return row;
      for (const hit of hits) row.observations.push({ ...hit.location, tc });
    }
  }
  if (row.observations.length) row.verdict = 'VERIFIED';
  return row;
}

function manualRow(ac, facts, readAttestation) {
  const row = { id: ac.id, verdict: 'MANUAL_REQUIRED', observations: [] };
  // Only an independent verifier may supply a receipt. Task text and CLI
  // parameters are never treated as attestations.
  const att = readAttestation?.(ac.id);
  if (att?.id !== ac.id || att.headSha !== facts.headSha || att.specDigest !== facts.specDigest
    || !isDeepStrictEqual(att.environment, facts.environment) || att.verdict !== 'passed'
    || !hex.test(att.digest) || !Number.isFinite(Date.parse(att.verifiedAt)) || Date.parse(att.verifiedAt) > Date.now()) return row;
  row.observations.push({ value: 'passed', receiptDigest: att.digest, verifiedAt: att.verifiedAt });
  row.verdict = 'VERIFIED';
  return row;
}

function evaluateAssertionEvidence(options, evaluateBusinessGate, shortcutModule = null) {
  try {
    const { repoRoot, mainRoot = repoRoot, config, headSha, targets, expectedEnvironment = environment() } = options;
    if (!Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length) return blocked('TARGETS_REQUIRED');
    if (!resolveBusinessConfig(config).enabled) return blocked('BUSINESS_DISABLED');
    const base = resultsDirectory(config, mainRoot, repoRoot);
    const directory = shortcutModule ? require('./qa-shortcut-scope').moduleDirectory(base, shortcutModule) : base;
    const docs = path.join(repoRoot, 'docs');
    for (const dir of [docs, path.join(docs, 'prd-modules'), path.join(docs, 'qa-modules'),
      path.dirname(path.dirname(directory)), path.dirname(directory), directory, path.join(directory, 'reports')]) {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) return blocked('INVALID_DIRECTORY');
    }
    const before = readResults(directory);
    if (!before.ok) return blocked(before.code);
    const { results } = before;
    const { spec, status } = analyzeSpec({ repoRoot });
    if (status !== 'OK') return blocked('SPEC_INVALID');
    if (!results.binding || results.binding.version !== 1) return blocked('BINDING_MISSING');
    if (businessBinding(spec).specDigest !== results.binding.specDigest) return blocked('SPEC_CHANGED');
    if (!isDeepStrictEqual(results.binding.environment, expectedEnvironment)
        || !isDeepStrictEqual(results.binding.environment, environment())) return blocked('ENVIRONMENT_CHANGED');
    const entries = targets.map(id => spec.acs.find(x => x.id === id));
    if (entries.some(x => !x)) return blocked('UNKNOWN_TARGET');
    const clean = () => localGit(repoRoot, 'rev-parse', 'HEAD') === headSha
      && !localGit(repoRoot, 'status', '--porcelain', '--untracked-files=normal');
    if (!clean()) return blocked('TARGET_CHANGED');
    const gate = evaluateBusinessGate({ repoRoot, mainRoot, config, headSha, directory });
    const fatal = gate.blocks.find(x => !['AC_NOT_PROVEN', 'PATH_COVERAGE_GAP'].includes(x.code));
    if (fatal) return blocked(fatal.code);
    if (gate.risks.some(x => x.code === 'RISK_FLAKY')) return blocked('FLAKY');
    const cases = caseIndex(results, directory);
    const facts = { headSha, environment: results.binding.environment, generatedAt: results.generated_at,
      specDigest: results.binding.specDigest, configDigest: results.config_digest, resultsDigest: hash(results) };
    const rows = entries.map(ac => ac.verification === 'auto' ? machineRow(ac, results, cases)
      : manualRow(ac, facts, options.readAttestation));
    if (options.expectedArtifact !== undefined) {
      // Only a trusted driver can establish which package was tested. Never
      // infer it from a filename, an asserted checksum or the Git revision.
      const expected = options.expectedArtifact;
      if (typeof expected !== 'string' || !hex.test(expected) || typeof options.readArtifact !== 'function') {
        return blocked('ARTIFACT_REQUIRED');
      }
      for (const row of rows) {
        if (!row.observations.length) return blocked('ARTIFACT_REQUIRED');
        for (const obs of row.observations) {
          const att = options.readArtifact(row.id, obs.caseDigest, obs.platform);
          if (!obs.caseDigest || att?.id !== row.id || att.headSha !== headSha
            || att.specDigest !== facts.specDigest || !isDeepStrictEqual(att.environment, facts.environment)
            || att.platform !== obs.platform || att.reportDigest !== obs.reportDigest
            || att.caseDigest !== obs.caseDigest || !Buffer.isBuffer(att.bytes)
            || !att.bytes.length || sha256(att.bytes) !== expected) return blocked('ARTIFACT_MISMATCH');
        }
      }
      facts.artifactDigest = expected;
    }
    const after = readResults(directory);
    if (!after.ok || hash(after.results) !== facts.resultsDigest || !clean()) return blocked('INPUT_CHANGED');
    const passed = rows.every(x => x.verdict === 'VERIFIED') && gate.status === 'PASS';
    return { ...facts, rows, status: passed ? 'PASS' : 'BLOCKED', digest: hash([facts, rows]),
      reason: passed ? null : gate.blocks[0]?.code || 'ASSERTION_OPEN' };
  } catch {
    return blocked('UNREADABLE_EVIDENCE');
  }
}

function inspectTaskEvidence(ctx, state, cwd) {
  try {
    const repoRoot = path.resolve(localGit(cwd, 'rev-parse', '--show-toplevel'));
    const branch = localGit(repoRoot, 'branch', '--show-current');
    if (!isSamePath(repoRoot, state.worktree) || branch !== state.branch) return blocked('TASK_LOCATION_CHANGED');
    const headSha = localGit(repoRoot, 'rev-parse', '--verify', 'HEAD^{commit}');
    const groups = state.acceptance_criteria.map(x => extractCaseLabels({ name: x.text }).acs);
    if (!groups.length || groups.some(group => !group.length)) return blocked('UNBOUND_ACCEPTANCE');
    const targets = [...new Set(groups.flat())];
    // The local inspection CLI has no independently trusted artifact reader.
    if (state.acceptance_criteria.some(x => /artifact-sha256=/i.test(x.text))) return blocked('ARTIFACT_REQUIRED');
    const proof = require('./qa-business-gate').evaluateAssertionEvidence({
      repoRoot, mainRoot: ctx.root, headSha, config: ctx.config, targets,
    });
    const logs = require('./qa-test-scope').inspectScopeLogs(state, headSha, ctx.runsRoot);
    if (!logs.length) return { ...proof, logs, digest: null, status: 'BLOCKED', reason: 'SCOPE_UNPROVEN' };
    return { ...proof, logs, digest: proof.digest ? hash([proof.digest, logs]) : null };
  } catch {
    return blocked('TASK_EVIDENCE_INVALID');
  }
}

module.exports = { businessBinding, evaluateAssertionEvidence, inspectTaskEvidence };
