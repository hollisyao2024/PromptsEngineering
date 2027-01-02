'use strict';

const { createHash } = require('node:crypto');
const { analyzeSpec } = require('./qa-paths');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Keep partial evidence outside the checkout's project-wide results, including
// the report copies which qa verify may need even after a failing partial run.
function moduleDirectory(base, domain) {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(domain)) throw Error('INVALID_MODULE');
  return base + '-module-' + hash(domain).slice(0, 20);
}

function readScope(repoRoot, domain) {
  const { status, spec } = analyzeSpec({ repoRoot });
  const acs = spec?.acs || [];
  const paths = (spec?.pathsDocs || []).flatMap(doc =>
    [...doc.transitions, ...doc.states].map(row => ({ id: row.id, domain: doc.domain })));
  const selected = row => !domain || row.domain === domain;
  const targets = acs.filter(selected).map(row => row.id);
  if (domain && !targets.length) return { reason: 'UNKNOWN_MODULE' };
  if (status !== 'OK' && (domain || acs.length)) return { reason: 'SPEC_INVALID' };

  const ids = new Set(targets);
  const ownPaths = new Set(paths.filter(selected).map(row => hash(row.id)));
  const includes = row => !domain || (row.ruleId === 'ac' && ids.has(row.subject))
    || (row.ruleId === 'path' && ownPaths.has(row.subject));
  // Ignore a gap only if the entire specification unambiguously locates it
  // outside this module. Unknown IDs, flaky tests and integrity failures block.
  const outside = block => {
    if (!domain) return false;
    const records = block.code === 'AC_NOT_PROVEN' ? acs : block.code === 'PATH_COVERAGE_GAP' ? paths : [];
    const matches = records.filter(row => row.id === block.subject);
    return matches.length > 0 && matches.every(row => row.domain && !selected(row));
  };
  return { targets, includes, outside };
}

module.exports = { moduleDirectory, readScope, hash };
