'use strict';

// Project text is data. Discovery never loads a project module, invokes a
// locator, opens a browser, constructs a shell command or approves a driver.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { linkedTransitions } = require('./business-spec-paths');
const { parseSources, loadDesignSpec } = require('./qa-design-spec');

const fields = ['ac', 'tc', 'rule', 'platform', 'pathId', 'driver', 'environment',
  'launch', 'entry', 'readback', 'cleanup', 'terms', 'forbidden'];
const text = s => typeof s === 'string' && s.length <= 512 && !!s.trim() && !/[\u0000-\u001f]/u.test(s);
const list = x => Array.isArray(x) && x.length > 0 && x.length <= 32 && x.every(text);
const normalize = x => x.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const origins = new WeakMap();

function seal(feature) {
  for (const value of Object.values(feature)) if (Array.isArray(value)) Object.freeze(value);
  return Object.freeze(feature);
}

function output(reason, matches = []) {
  // A location is a hint, never permission to execute a driver.
  return { version: 1, status: reason ? 'BLOCKED' : 'OK', reason, matches,
    authorized: false, sideEffects: 'NONE', acceptance: 'UNVERIFIED',
    summary: reason || 'One feature located. No verification performed.',
    nextAction: reason ? 'Resolve the feature or driver binding.' : 'Verify with an authorized project driver.' };
}

function related(query, values) {
  return values.some(value => {
    const term = normalize(value);
    return term && (term.includes(query) || query.includes(term));
  });
}

function bind(item, doc, spec, design) {
  if (!item || Object.keys(item).length !== fields.length
      || fields.some(k => !Object.hasOwn(item, k) || (['terms', 'forbidden'].includes(k) ? !list(item[k]) : !text(item[k])))
      || !/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/.test(item.driver)) throw Error('Invalid mapping');
  const ac = spec.acs.find(x => x.domain === doc.domain && x.id === item.ac);
  const rule = design?.rules.find(x => x.id === item.rule);
  const transitions = linkedTransitions(doc, item);
  if (!ac || ac.verification !== 'auto' || !ac.tcs.includes(item.tc)
      || (ac.platforms.length && !ac.platforms.includes(item.platform))
      || !transitions.length || !rule || !rule.tcs.includes(item.tc)
      || !parseSources(rule.source).items.some(x => x.kind === 'ac' && x.id === ac.id)
      || !text(ac.then) || item.forbidden.includes(ac.then)) throw Error('Invalid binding');
  return seal({ ...item, domain: doc.domain, transitions, precondition: ac.given, operation: ac.when,
    expected: ac.then, specDigest: digest([item, ac, doc, rule]) });
}

function commandFeatures(query) {
  const { lookup, names } = require('../agent-runner/command-contracts');
  const name = names.find(x => normalize(x) === query);
  if (!name) return output('NO_MATCH');
  const contract = lookup(name);
  if (!['task inspect', 'task scan'].includes(name) || contract.effects.join() !== 'read') return output('DRIVER_MISSING');
  // The outcome is specified by the command contract, independent of any run.
  const row = { entry: name, driver: 'xirang.cli', platform: 'cli', environment: 'isolated',
    launch: contract.source, precondition: 'Fresh isolated Git project', operation: name + ' --json',
    readback: 'status|sideEffects|authorized|acceptance', expected: 'OK|NONE|false|UNVERIFIED',
    forbidden: ['writes', 'network', 'granted authority'], cleanup: 'Compare the snapshot and dispose the fixture' };
  return output(null, [seal({ ...row, specDigest: digest([contract, row]) })]);
}

function findFeatures(repoRoot, phrase, options = {}) {
  if (!text(phrase)) return output('INVALID_ARGUMENT');
  const query = normalize(phrase);
  if (options.cli) return commandFeatures(query);
  try {
    const docs = path.join(repoRoot, 'docs');
    for (const dir of [docs, path.join(docs, 'prd-modules'), path.join(docs, 'qa-modules')]) {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) return output('SPEC_INVALID');
    }
    const { analyzeSpec } = require('./qa-paths');
    const { status, spec } = analyzeSpec({ repoRoot });
    if (status !== 'OK') return output('SPEC_INVALID');
    const design = loadDesignSpec({ repoRoot });
    if (design.violations.length) return output('DESIGN_INVALID');
    const matches = [];
    const seen = new Set();
    for (const doc of spec.pathsDocs) {
      const file = path.join(repoRoot, 'docs/qa-modules', doc.domain, 'DRIVERS.json');
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile() || stat.size > 1048576) return output('BINDING_INVALID');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data?.version !== 1 || Object.keys(data).length !== 2 || !Array.isArray(data.features)) return output('BINDING_INVALID');
      for (const item of data.features) {
        const f = bind(item, doc, spec, design.docs.find(x => x.domain === doc.domain));
        const key = digest([doc.domain, f.pathId, f.ac, f.tc, f.platform, f.environment]);
        if (seen.has(key)) return output('BINDING_INVALID');
        seen.add(key);
        if (related(query, [...f.terms, f.precondition, f.operation, f.expected, f.pathId, f.ac, f.tc, f.rule])) matches.push(f);
      }
    }
    if (!matches.length) {
      const declared = spec.acs.some(ac => related(query, [ac.id, ac.given, ac.when, ac.then, ...ac.tcs]));
      return output(declared ? 'DRIVER_MISSING' : 'NO_MATCH');
    }
    if (matches.length === 1) origins.set(matches[0], { repoRoot: path.resolve(repoRoot), phrase });
    return output(matches.length > 1 ? 'AMBIGUOUS' : null, matches);
  } catch {
    return output('BINDING_INVALID');
  }
}

function runLookup(repoRoot, argv) {
  const [flag, phrase, ...options] = argv;
  const valid = flag === '--find' && !phrase?.startsWith('--')
    && new Set(options).size === options.length && options.every(x => ['--json', '--cli'].includes(x));
  const result = valid ? findFeatures(repoRoot, phrase, { cli: options.includes('--cli') }) : output('INVALID_ARGUMENT');
  if (argv.includes('--json')) console.log(JSON.stringify(result));
  else {
    console.log('STATUS=' + result.status);
    console.log('SUMMARY=' + result.summary);
    console.log('SIDE_EFFECTS=NONE');
    for (const entry of result.matches) console.log('FEATURE=' + JSON.stringify(entry));
    console.log('NEXT_ACTION=' + result.nextAction);
  }
  return result.status === 'OK' ? 0 : 1;
}

// Resolve again after transport or a change to any linked input. Never trust a
// serialized expectation, or a stale in-process reference, by digest alone.
function refresh(feature, options = {}) {
  const { isDeepStrictEqual } = require('node:util');
  const source = origins.get(feature) || options;
  const cli = feature?.platform === 'cli';
  if (!cli && (!source.repoRoot || !source.phrase)) return null;
  const current = findFeatures(source.repoRoot, cli ? feature.entry : source.phrase, { cli });
  const fresh = current.matches[0];
  return current.status === 'OK' && isDeepStrictEqual(fresh, feature) ? fresh : null;
}

module.exports = { findFeatures, runLookup, refresh };
