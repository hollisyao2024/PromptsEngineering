'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { replay } = require('../../infra/scripts/agent-runner/__tests__/autonomy-replay.helpers');
const { buildAgentAssets } = require('../../tooling/xirang/template');
const { planUpdate, applyPlan } = require('../../tooling/xirang/engine');

const source = path.resolve(__dirname, '../..');
const baseline = '8e44edd2db52e0f13dc6e2ea7dcd7c087508a9d3';

// A source-only comparison. Require the exact historical object locally.
// Never synthesize an older release by changing the candidate's version text.
function upgradeFixture(t) {
  const s = replay(t, 'local');
  const target = s.projectRoot;
  const old = path.join(s.root, 'prior');
  fs.mkdirSync(old);
  const exec = (cwd, bin, ...args) => execFileSync(bin, args, { cwd, env: s.env,
    windowsHide: true, timeout: 90000, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
  const tar = path.join(s.root, 'release.tar');
  exec(source, 'git', 'archive', '--format=tar', '--output=' + tar, baseline);
  exec(old, 'tar', '-xf', tar);
  const read = (root, name) => fs.readFileSync(path.join(root, name), 'utf8');
  const json = (root, name) => JSON.parse(read(root, name));
  assert.equal(json(old, 'agent/manifest.json').version, '3.17.40');
  assert.equal(json(old, 'plugins/xirang/plugin.json').version, '0.1.3');
  const build = (root, engine = { planUpdate }) => {
    const { assets, inputs, version } = buildAgentAssets(root, target);
    return engine.planUpdate({ target, assets, inputs, packages: { agent: { version } } });
  };
  const apply = plan => applyPlan(plan, { runRoot: path.join(s.root, 'upgrade') });
  const cli = (...args) => exec(target, process.execPath, 'infra/scripts/agent-runner/agent-cli.js', ...args);
  const plugin = root => JSON.parse(exec(target, process.execPath, path.join(root, 'plugins/xirang/scripts/inspect-project.cjs'),
    '--project', target, ...(root === old ? [] : ['--intent','compare'])));
  return { ...s, source, target, old, read, json, build, apply, cli, plugin, exec };
}

module.exports = { upgradeFixture, baseline };
