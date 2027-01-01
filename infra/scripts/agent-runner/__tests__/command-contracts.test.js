'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { resolveCommand } = require('../agent-cli');
const contracts = require('../command-contracts');

test('X00 AC1: inventory covers the registered routes and task verbs without executing them', () => {
  const keys = new Set(contracts.names);
  const routes = fs.readFileSync(require.resolve('../agent-cli'), 'utf8');
  const tasks = fs.readFileSync(require.resolve('../agent-task'), 'utf8');
  const fixed = [...routes.matchAll(/^\s*\['([\w:-]+)', 'infra\/scripts\//gm)];
  const verbs = [...tasks.matchAll(/cli\.command === '([\w-]+)'/g)];
  assert.ok(fixed.length >= 30 && verbs.length >= 10, 'review routing syntax before accepting an empty inventory');
  for (const [, name] of fixed) assert.ok(keys.has(name.replace(':', ' ')), name);
  for (const [, verb] of verbs) assert.ok(keys.has('task ' + verb), verb);
  for (const name of ['task remote list','task remote prune','task takeover','private dev app','env guard',
    'build server','app build','private ship','cloud doctor','architecture install-deps','ci status']) {
    assert.ok(keys.has(name), name);
  }
  for (const name of keys) {
    const row = contracts.lookup(name);
    assert.ok(row.reason && row.effects.length && row.source, name);
    assert.equal(row.authorized, false);
    assert.equal(resolveCommand(row.example).script, row.source, name);
  }
});

test('X00 AC1: inspection never assumes cleanup, arbitrary commands or release hooks are read-only', () => {
  for (const [effect, names] of Object.entries({
    read: ['task paths','task context','qa paths','qa automate'],
    local: ['task resume','qa verify','worktree audit','finish','task remote list'],
    remote: ['task takeover','qa merge','tdd push','task remote prune'],
    configured: ['env check','ci status','task exec','run','test'],
    deploy: ['private ship','ship','cd'],
  })) {
    for (const name of names) assert.ok(contracts.lookup(name).effects.includes(effect), name);
  }
  assert.match(contracts.lookup('task resume').reason, /审计/);
  assert.match(contracts.lookup('qa merge').reason, /标签/);
});

test('X00 AC1: unknown or decorated names cannot inherit inspection authority', () => {
  for (const name of [null, [], {}, '', 'toString', '__proto__', 'task future', 'task paths --apply', 'env check production']) {
    const row = contracts.lookup(name);
    assert.deepEqual(row.effects, ['unknown']);
    assert.equal(row.authorized, false);
  }
  assert.throws(() => contracts.lookup('task context').effects.push('local'), TypeError);
});
