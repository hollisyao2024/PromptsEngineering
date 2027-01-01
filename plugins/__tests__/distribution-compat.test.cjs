'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { upgradeFixture } = require('./upgrade-fixture.cjs');
const { buildAgentAssets } = require('../../tooling/xirang/template');
const { planUpdate, applyPlan } = require('../../tooling/xirang/engine');
const { replay } = require('../../infra/scripts/agent-runner/__tests__/autonomy-replay.helpers');

test('X21 AC1.1 the two manifests agree, protected assets ship, the independent plugin stays out', t => {
  const s = replay(t, 'local');
  const root = path.resolve(__dirname, '../..');
  const m = require('../../agent/manifest.json');
  const { assets, version } = buildAgentAssets(root, s.projectRoot);
  assert.equal(version, m.version);
  assert.equal(version, require('../../package.json').version);
  for (const file of ['AgentRoles/Handbooks/AUTONOMY.md','infra/scripts/agent-runner/autonomy-host.js',
    'infra/scripts/agent-runner/autonomy-handoff.js','infra/scripts/ops-tools/autonomy-release.js',
    'infra/scripts/qa-tools/qa-eval.js','infra/scripts/shared/external-record.js']) {
    assert.equal(assets.find(row => row.path === file)?.strategy, 'overwrite', file);
  }
  assert.ok(!assets.some(row => row.path.startsWith('plugins/')));
  const settings = require('../../infra/templates/agent/config.example.json').autonomy;
  assert.equal(settings.enabled, false);
  assert.deepEqual(settings.actions, []);
  assert.deepEqual(settings.targets, []);
});

test('X21 AC1.2 install 3.17.40 then upgrade, run both plugins on both releases, keep consumer and history', t => {
  const s = upgradeFixture(t);
  const { source, target, old, read, json, cli, build, apply, plugin } = s;
  const user = ['RULES.md','agent.config.json','README.md'];
  const original = user.map(name => read(target, name));
  const pkg = path.join(target, 'package.json');
  fs.writeFileSync(pkg, JSON.stringify({ scripts: { custom: 'node custom.cjs' } }));
  const initial = build(old);
  assert.deepEqual(initial.conflicts, []);
  assert.ok(initial.changes.length);
  apply(initial);
  assert.equal(build(old).changes.length, 0);
  assert.equal(plugin(old).status, 'READY');
  const prior = plugin(source);
  assert.equal(prior.status, 'READY');
  for (const capability of ['inspect','scan','claim','eval']) assert.equal(prior.hints[capability], false);
  assert.equal(prior.boundary.authorized, false);
  cli('task','start','--task','unfinished','--phase','tdd','--type','diagnose','--desc','keep','--step','look');
  const state = path.join(s.root,'tmp','agent-task-runs','unfinished','state.json');
  const before = fs.readFileSync(state);
  const managed = path.join(target, 'docs/CONVENTIONS.md');
  const bytes = fs.readFileSync(managed);
  fs.appendFileSync(managed, '\nINTENTIONAL LOCAL EDIT\n');
  const conflict = build(source);
  assert.ok(conflict.conflicts.some(x => x.path === 'docs/CONVENTIONS.md'));
  assert.throws(() => apply(conflict), /conflict/);
  assert.match(fs.readFileSync(managed, 'utf8'), /INTENTIONAL LOCAL EDIT/);
  assert.equal(json(target, 'xirang.lock.json').packages.agent.version, '3.17.40');
  fs.writeFileSync(managed, bytes); // restore only this synthetic drift
  const proposed = build(source);
  assert.deepEqual(proposed.conflicts, []);
  assert.ok(proposed.changes.length);
  apply(proposed);
  const again = build(source);
  assert.deepEqual(again.changes, []);
  assert.deepEqual(again.conflicts, []);
  assert.equal(plugin(old).status, 'READY');
  const now = plugin(source);
  assert.equal(now.status, 'READY');
  for (const capability of ['inspect','scan','claim','eval']) assert.equal(now.hints[capability], true);
  assert.equal(now.hints.continuous, false);
  assert.equal(now.boundary.authorized, false);
  assert.equal(JSON.parse(cli('task','inspect','--json')).autonomy.enabled, false);
  assert.equal(json(target, 'package.json').scripts.custom, 'node custom.cjs');
  assert.deepEqual(user.map(name => read(target, name)), original);
  assert.deepEqual(fs.readFileSync(state), before);
  const installed = read(target, 'xirang.lock.json');
  const downgrade = build(old);
  assert.ok(downgrade.conflicts.some(c => /AGENT_DOWNGRADE/.test(c.reason)));
  assert.throws(() => apply(downgrade), /conflict|AGENT_DOWNGRADE/);
  // A plan frozen by the earlier updater must also fail the new executor.
  const legacy = build(old, require(path.join(old, 'tooling/xirang/engine.js')));
  assert.throws(() => apply(legacy), /AGENT_DOWNGRADE/);
  assert.equal(read(target, 'xirang.lock.json'), installed);
  assert.deepEqual(fs.readFileSync(state), before);
  t.diagnostic('template 3.17.40 -> ' + json(source,'agent/manifest.json').version +
    ', plugin 0.1.3 and ' + json(source,'plugins/xirang/plugin.json').version + ', four probes, zero drift');
});

test('X21 AC1.3 version guard compares numbers, keeps architecture-only plans independent', t => {
  const s = replay(t, 'local');
  const target = s.projectRoot;
  const make = packages => planUpdate({ target, assets: [], packages });
  applyPlan(make({ agent: { version: '3.17.99' } }), { runRoot: path.join(s.root,'runs') });
  assert.equal(make({ agent: { version: '3.17.100' } }).conflicts.length, 0);
  assert.equal(make({ architecture: { version: '1.0.0' } }).conflicts.length, 0);
  for (const version of ['3.17.9','3.16.100','unknown']) {
    assert.ok(make({ agent: { version } }).conflicts.some(c => /AGENT_DOWNGRADE/.test(c.reason)));
  }
});
