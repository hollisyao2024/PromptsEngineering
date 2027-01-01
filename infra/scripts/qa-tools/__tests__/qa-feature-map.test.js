'use strict';

// X06 AC1. The independent expectation comes from the PRD, never the driver.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { shop, mapping } = require('./qa-feature.helpers');
const { captureFiles, replay } = require('../../agent-runner/__tests__/autonomy-replay.helpers');
const { analyzeSpec } = require('../qa-paths');

function cli(s, query, extra = []) {
  const before = captureFiles(s.root);
  const r = spawnSync(process.execPath, [require.resolve('../qa-paths'), '--find', query, '--json', ...extra],
    { cwd: s.projectRoot, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.deepEqual(captureFiles(s.root), before);
  const out = JSON.parse(r.stdout);
  assert.equal(out.sideEffects, 'NONE');
  assert.equal(out.authorized, false);
  assert.equal(r.status, out.status === 'OK' ? 0 : 1);
  return out;
}

test('X06 AC1.1: find an isolated checkout from user words and recover Given, When, Then and design source', t => {
  const s = shop(t);
  const found = cli(s, '帮我检查购物车结算');
  assert.equal(found.status, 'OK');
  assert.equal(found.matches.length, 1);
  const f = found.matches[0];
  for (const [k,v] of Object.entries(mapping)) assert.deepEqual(f[k], v);
  assert.equal(f.precondition, '购物车内有商品');
  assert.equal(f.operation, '点击结算');
  assert.equal(f.expected, '进入支付页');
  assert.deepEqual(f.transitions, ['TRN-SHOP-001']);
  assert.match(f.specDigest, /^[a-f0-9]{64}$/);
  assert.equal(cli(s, '前往收银台').matches[0].specDigest, f.specDigest);
  assert.equal(cli(s, '没有相应入口').reason, 'NO_MATCH');
  assert.equal(cli(s, '购物车结算', ['--apply']).reason, 'INVALID_ARGUMENT');
});

test('X06 AC1.2: old PATHS remains valid, missing driver differs from conflicting binding', t => {
  const { findFeatures } = require('../qa-feature-map');
  const s = shop(t, null);
  const repoRoot = s.projectRoot;
  assert.equal(analyzeSpec({ repoRoot }).status, 'OK');
  assert.equal(findFeatures(repoRoot, '点击结算').reason, 'DRIVER_MISSING');
  const file = path.join(repoRoot, 'docs/qa-modules/shop/DRIVERS.json');
  const write = features => fs.writeFileSync(file, JSON.stringify({ version: 1, features }));
  for (const item of [{ platform: 'ios' }, { tc: 'TC-SHOP-002' }, { ac: 'AC-SHOP-002-01' },
    { rule: 'RUL-SHOP-999' }, { pathId: 'PTH-SHOP-999' }, { expected: 'override' },
    { driver: '../driver' }, { forbidden: ['进入支付页'] }]) {
    write([{ ...mapping, ...item }]);
    assert.equal(findFeatures(repoRoot, '结算').reason, 'BINDING_INVALID', JSON.stringify(item));
  }
  write([mapping, { ...mapping, pathId: 'PTH-SHOP-002', tc: 'TC-SHOP-003' }]);
  assert.equal(findFeatures(repoRoot, '结算').status, 'BLOCKED');
  write([mapping, { ...mapping, environment: 'another' }]);
  const ambiguous = findFeatures(repoRoot, '结算');
  assert.equal(ambiguous.reason, 'AMBIGUOUS');
  assert.equal(ambiguous.matches.length, 2);
});

test('X06 AC1.3: missing adapter, entry drift, product failure, indeterminate readback and failed cleanup are distinct', async t => {
  const { runFeature } = require('../qa-feature-driver');
  const { findFeatures } = require('../qa-feature-map');
  const s = shop(t);
  const f = findFeatures(s.projectRoot, '购物车结算').matches[0];
  assert.equal((await runFeature(f, new Map())).verdict, 'DRIVER_MISSING');
  let cleanups = 0;
  for (const [observation, expected] of [[{ found: false }, 'ENTRY_DRIFT'], [{ found: true }, 'READBACK_MISSING'],
    [{ found: true, value: '已扣款' }, 'PRODUCT_FAILURE'], [{ found: true, value: '购物车' }, 'PRODUCT_FAILURE'],
    [{ found: true, value: '进入支付页' }, 'VERIFIED'], [null, 'DRIVER_ERROR']]) {
    const driver = { prepare: async () => ({ fresh: true }), operate: async context => {
      assert.equal(context.fresh, true);
      if (!observation) throw Error('PRIVATE-FIXTURE');
      return observation;
    }, cleanup() { cleanups++; return true; } };
    const out = await runFeature(f, new Map([[f.driver, driver]]));
    assert.equal(out.verdict, expected);
    assert.doesNotMatch(JSON.stringify(out), /PRIVATE-FIXTURE/);
  }
  assert.equal(cleanups, 6);
  const driver = { prepare: () => ({}), operate: () => ({ found: true, value: '进入支付页' }), cleanup: () => false };
  assert.equal((await runFeature(f, new Map([[f.driver, driver]]))).verdict, 'CLEANUP_FAILED');
});

test('X06 AC1.6: serialized features are rechecked against project inputs before invoking any adapter', async t => {
  const { runFeature } = require('../qa-feature-driver');
  const { findFeatures } = require('../qa-feature-map');
  const s = shop(t);
  const feature = findFeatures(s.projectRoot, '前往收银台').matches[0];
  const wire = JSON.parse(JSON.stringify(feature));
  const options = { repoRoot: s.projectRoot, phrase: '前往收银台' };
  const registry = new Map();
  assert.equal((await runFeature(wire, registry, options)).verdict, 'DRIVER_MISSING');
  assert.equal((await runFeature({ ...wire, expected: 'forged' }, registry, options)).verdict, 'BINDING_INVALID');
  fs.writeFileSync(path.join(s.projectRoot, 'docs/qa-modules/shop/DRIVERS.json'), '{}');
  assert.equal((await runFeature(feature, registry)).verdict, 'BINDING_INVALID');
});

test('X06 AC1.4: real CLI contract needs no UI document. A rejected invocation cannot prove success', async t => {
  const { runFeature } = require('../qa-feature-driver');
  const s = replay(t, 'local');
  const f = cli(s, 'task inspect', ['--cli']).matches[0];
  assert.equal(f.entry, 'task inspect');
  assert.equal(f.platform, 'cli');
  const before = captureFiles(s.root);
  for (const invalid of [true, false]) {
    const driver = { prepare: () => ({ cwd: s.projectRoot }), operate({ cwd }) {
      const result = spawnSync(process.execPath, [require.resolve('../../agent-runner/agent-task'),
        'inspect', '--json', ...(invalid ? ['--apply'] : [])], { cwd, env: s.env, encoding: 'utf8', windowsHide: true });
      const payload = JSON.parse(result.stdout);
      assert.equal(result.status, invalid ? 1 : 0);
      return { found: true, value: [payload.status, payload.sideEffects, payload.authorized, payload.acceptance].join('|') };
    }, cleanup: () => true };
    const out = await runFeature(f, new Map([[f.driver, driver]]));
    assert.equal(out.verdict, invalid ? 'PRODUCT_FAILURE' : 'VERIFIED');
  }
  assert.deepEqual(captureFiles(s.root), before);
  assert.equal(cli(s, 'qa merge', ['--cli']).reason, 'DRIVER_MISSING');
});
