'use strict';

// This probe is only for the template source. Use the actual asset builder
// and installer against disposable files, with no user tokens or project hooks.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const hash = data => createHash('sha256').update(data).digest('hex');
const cli = 'infra/scripts/agent-runner/agent-cli.js';
const required = ['task inspect', 'task scan', 'task plan-action', 'qa paths', 'qa verify', 'qa merge', 'tdd push', 'qa eval',
  'scan', 'verify', 'auto', 'auto start', 'auto status', 'auto pause', 'auto resume', 'auto stop', 'auto report'];

function checkInstalled(target) {
  const { names, lookup } = require('../agent-runner/command-contracts');
  const files = new Set(['AGENTS.md', 'RULES.md', 'docs/CONVENTIONS.md', 'xirang.lock.json',
    '.xirang/baselines.json', cli, 'infra/scripts/shared/autonomy-policy.js',
    'AgentRoles/Handbooks/AUTONOMY.md', 'infra/scripts/agent-runner/autonomy-host.js',
    'infra/scripts/agent-runner/shortcut-input.js', 'infra/scripts/agent-runner/autonomy-control.js',
    'infra/scripts/agent-runner/autonomy-ipc.js', 'infra/scripts/qa-tools/qa-shortcut.js',
    'infra/scripts/qa-tools/qa-shortcut-scope.js',
    'infra/scripts/agent-runner/autonomy-budget.js', 'infra/scripts/qa-tools/qa-pilot.js',
    'infra/scripts/agent-runner/autonomy-handoff.js', 'infra/scripts/ops-tools/autonomy-release.js',
    'infra/scripts/shared/external-record.js', 'infra/scripts/qa-tools/qa-eval.js',
    'infra/scripts/qa-tools/qa-assertion-evidence.js', 'infra/scripts/agent-runner/command-contracts.js']);
  for (const name of required) {
    const row = lookup(name);
    if (!row.source || row.authorized || !row.effects.length) throw Error('Incomplete contract');
    files.add(row.source);
  }
  for (const file of files) {
    const stat = fs.lstatSync(path.join(target, file), { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw Error('Missing installed file');
  }
  const agents = fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8');
  if (agents.includes('xirang:source-only:') || agents.includes('source-initialization.md')
    || !agents.includes('template sync')) throw Error('Invalid consumer protocol');
  return names.map(name => [name, lookup(name).source, lookup(name).effects]);
}

function execute(root, target, tool, args, expected = 0) {
  const env = {};
  for (const [k,v] of Object.entries(process.env)) {
    if (/^(path|systemroot|windir|comspec|pathext|systemdrive)$/i.test(k)) env[k] = v;
  }
  Object.assign(env, { HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
    GIT_ALLOW_PROTOCOL: '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
    GIT_CEILING_DIRECTORIES: root, GIT_TERMINAL_PROMPT: '0' });
  const result = spawnSync(tool, args, { cwd: target, encoding: 'utf8', windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], env, timeout: 30000 });
  if (result.status !== expected) throw Error('Installed command failed');
  return result.stdout.trim();
}

function probeDistribution(source) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'xirang-dist-'));
  const target = path.join(root, 'repo');
  let phase = 'PREPARE';
  let outcome;
  try {
    fs.mkdirSync(target);
    const original = { 'RULES.md': '# Consumer rules\n', 'agent.config.json': '{"git":{"mode":"local"}}\n',
      'README.md': 'consumer content\n' };
    for (const [name,text] of Object.entries(original)) fs.writeFileSync(path.join(target, name), text);
    const git = (...args) => execute(root, target, 'git', ['-c', 'core.hooksPath=' + path.join(root, 'hooks'), ...args]);
    git('init', '--quiet', '--initial-branch=main');
    git('add', 'README.md');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'base');
    phase = 'PLAN';
    const { buildAgentAssets } = require('../../../tooling/xirang/template');
    const { planUpdate, applyPlan } = require('../../../tooling/xirang/engine');
    const build = () => {
      const { assets, inputs, version } = buildAgentAssets(source, target);
      return { assets, plan: planUpdate({ target, assets, inputs, packages: { agent: { version } } }) };
    };
    const { assets, plan } = build();
    if (plan.conflicts.length || !plan.changes.length) throw Error('Invalid installation plan');
    phase = 'APPLY';
    applyPlan(plan, { runRoot: path.join(root, 'runs') });
    phase = 'CONVERGENCE';
    const after = build().plan;
    if (after.changes.length || after.conflicts.length) throw Error('Unstable installation');
    for (const [name,text] of Object.entries(original)) {
      if (fs.readFileSync(path.join(target, name), 'utf8') !== text) throw Error('Project file changed');
    }
    phase = 'DISTRIBUTION';
    const routes = checkInstalled(target);
    const contents = assets.filter(item => item.strategy === 'overwrite').map(item => {
      const file = path.join(target, item.path);
      if (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== item.content) throw Error('Distribution mismatch');
      return [item.path, hash(item.content)];
    });
    if (!contents.length) throw Error('Empty distribution');
    phase = 'CONTRACTS';
    const installed = execute(root, target, process.execPath, ['-e',
      "const c=require('./infra/scripts/agent-runner/command-contracts');process.stdout.write(JSON.stringify(c.names.map(n=>[n,c.lookup(n).source,c.lookup(n).effects])))"]);
    if (installed !== JSON.stringify(routes)) throw Error('Route drift');
    const samples = [
      ['scan', ['/scan', '--json'], 0],
      ['scan zh', ['检查遗漏', '--json'], 0],
      ['auto status', ['auto', 'status', '--json'], 0],
      ['task inspect', ['task', 'inspect', '--json'], 0],
      ['task scan', ['task', 'scan', '--json'], 0],
      ['task plan-action', ['task', 'plan-action', '--task', 'absent', '--json'], 1],
      ['qa paths', ['qa', 'paths', '--find', 'task inspect', '--cli', '--json'], 0],
      ['qa eval', ['qa', 'eval', '--skill', 'all', '--suite', 'offline-v1', '--json'], 0],
    ];
    for (const [name,args,code] of samples) {
      phase = 'CLI_' + name.replace(' ', '_').toUpperCase();
      const out = JSON.parse(execute(root, target, process.execPath, [cli, ...args], code));
      if (out.status !== (code ? 'BLOCKED' : 'OK') || out.authorized !== false || out.sideEffects !== 'NONE'
        || (name === 'task inspect' && out.autonomy.enabled !== false)
        || (name === 'qa eval' && (out.comparison?.candidatePassed !== 21 || out.activated !== false || out.modelStatus !== 'UNVERIFIED'))
        || (name === 'qa paths' && out.matches?.[0]?.entry !== 'task inspect')) throw Error('Contract mismatch');
    }
    outcome = { status: 'PASS', count: contents.length, contracts: required, converged: true,
      digest: hash(JSON.stringify([contents, routes])) };
  } catch {
    outcome = { status: 'BLOCKED', reason: 'DISTRIBUTION_' + phase };
  } finally {
    try {
      // Remove only the new direct child, never a link or a substituted path.
      const actual = fs.realpathSync(root);
      if (actual !== root || path.dirname(actual) !== parent || !path.basename(actual).startsWith('xirang-dist-')
        || !fs.lstatSync(actual).isDirectory()) throw Error('Unexpected root');
      fs.rmSync(actual, { recursive: true, maxRetries: 3, retryDelay: 100 });
      if (fs.existsSync(actual)) throw Error('Not removed');
      outcome.cleanup = 'OK';
    } catch { outcome = { status: 'BLOCKED', reason: 'DISTRIBUTION_CLEANUP', cleanup: 'PRESERVED' }; }
  }
  return outcome;
}

module.exports = { probeDistribution, checkInstalled };
