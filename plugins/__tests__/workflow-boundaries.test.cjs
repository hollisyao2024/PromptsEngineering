'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const entry = require.resolve('../xirang/scripts/inspect-project.cjs');
const { collectFiles } = require('../pack.cjs');

function project(t, ready = true, gitMode = 'remote') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xirang skills-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (name, value) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), value);
  };
  const script = "require('node:fs').writeFileSync('executed','bad');throw Error('project code ran');";
  if (ready) {
    assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root }).status, 0);
    for (const name of ['AGENTS.md', 'RULES.md', 'docs/CONVENTIONS.md']) file(name, 'rules');
    file('agent.config.json', JSON.stringify({ git: { mode: gitMode }, autonomy: { enabled: true } }));
    file('xirang.lock.json', '{}');
    file('.xirang/baselines.json', '{"schemaVersion":1,"blobs":{}}');
    file('package.json', '{"scripts":{"agent":"node infra/scripts/agent-runner/agent-cli.js"}}');
    file('infra/scripts/agent-runner/agent-cli.js', script);
    file('.env.local', 'PRIVATE_SENTINEL');
  }
  const snapshot = () => fs.readdirSync(root, { recursive: true }).sort().map(name => {
    const p = path.join(root, name);
    return [name, fs.statSync(p).isFile() ? fs.readFileSync(p, 'hex') : 'dir'];
  });
  const invoke = (...args) => {
    const before = snapshot();
    const r = spawnSync(process.execPath, [entry, '--project', root, ...args],
      { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.deepEqual(snapshot(), before);
    assert.doesNotMatch(r.stdout + r.stderr, /PRIVATE_SENTINEL|project code ran/u);
    return r;
  };
  const probe = (intent, ...extra) => {
    const r = invoke('--intent', intent, ...extra);
    assert.equal(r.status, 0, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.boundary.authorized, false);
    assert.equal(report.boundary.sideEffects, 'NONE');
    return report;
  };
  return { file, script, invoke, probe };
}

test('X15 AC1.1: first adoption offers a scoped preview only for setup', t => {
  const f = project(t, false);
  assert.equal(f.probe('setup').boundary.next, 'PREVIEW_INITIALIZATION');
  assert.equal(f.probe('task').boundary.next, 'NEEDS_SETUP');
  assert.equal(f.probe('resume').boundary.next, 'NEEDS_SETUP');
});
test('X15 AC1.2: old and current projects expose only static capability hints, no project code runs', t => {
  const f = project(t);
  const old = f.probe('setup');
  assert.equal(old.boundary.next, 'VERIFY_UPDATE_SCOPE');
  assert.equal(old.hints.inspect, false);
  assert.equal(old.hints.localHost, false);
  f.file('infra/scripts/agent-runner/autonomy-inspect.js', f.script);
  f.file('infra/scripts/agent-runner/autonomy-host.js', f.script);
  const row = f.probe('task');
  assert.equal(row.boundary.next, 'CHECK_EXISTING_TASK');
  assert.equal(row.hints.inspect, true);
  assert.equal(row.hints.localHost, true);
  assert.equal(row.hints.continuous, false);
  assert.equal(JSON.parse(f.invoke().stdout).status, 'READY');
});
test('X15 AC1.3: compare cannot become update even when the target is uninitialized', t => {
  for (const ready of [true, false]) assert.equal(project(t, ready).probe('compare').boundary.next, 'READ_ONLY');
});
test('X15 AC1.4: a PR-only request never becomes merge or switches local mode', t => {
  assert.equal(project(t).probe('pr-only').boundary.stopAt, 'PR');
  assert.equal(project(t, true, 'local').probe('pr-only').boundary.next, 'REMOTE_UNAVAILABLE');
});
test('X15 AC1.5: loss of ownership stops both resume and delivery, unknown inputs fail closed', t => {
  const f = project(t);
  for (const intent of ['resume', 'pr-only', 'deliver', 'task']) {
    assert.equal(f.probe(intent, '--lost').boundary.next, 'HOLD_OWNERSHIP');
  }
  assert.equal(f.probe('resume').boundary.next, 'VERIFY_OWNER');
  for (const args of [['--intent', 'force'], ['--intent', 'resume', '--approved'], ['--lost']]) {
    assert.equal(f.invoke(...args).status, 1);
  }
});
test('X15 AC1.6: original onboarding and four entry names remain addressable', () => {
  const root = path.resolve(__dirname, '../xirang');
  const files = collectFiles(root);
  const ext = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'))).extensions['com.openai'];
  assert.equal(ext.onboardingSkill, './skills/xirang-setup/SKILL.md');
  for (const name of ['xirang-setup', 'xirang-task', 'xirang-resume', 'xirang-deliver']) {
    const file = 'skills/' + name + '/SKILL.md';
    assert.ok(files.includes(file));
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    assert.equal(text.match(/^name: (.*)$/mu)?.[1], name);
    assert.ok(text.includes('../../references/workflow.md'));
  }
});
