'use strict';

// Test fixture only. All Git operations use a fresh temporary container and fixed
// arguments. The bare repository models observable ref changes, not GitHub APIs.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { fixture, startInput } = require('./agent-task.helpers');
const { orchestrationFixture } = require('../../worktree-tools/__tests__/worktree-audit.helpers');
const { sha256Hex, snapshot } = require('../../qa-tools/__tests__/qa-business-gate.helpers');

function isolatedEnv(home, parent = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(parent)) {
    if (/^(path|systemroot|windir|comspec|pathext|systemdrive)$/i.test(key)) env[key] = value;
  }
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home,
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CEILING_DIRECTORIES: home,
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  });
}

// Include content as well as mtimes. Never follow links outside a scenario.
function captureFiles(root) {
  return snapshot(root).map(row => {
    const file = path.join(root, row.split('|')[0]);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return [row, fs.readlinkSync(file)];
    return [row, stat.isFile() ? sha256Hex(fs.readFileSync(file)) : null];
  });
}

function replay(t, profile) {
  if (!['source', 'local', 'remote', 'legacy'].includes(profile)) throw Error('Unknown replay profile');
  const paths = fixture(t);
  const { root, projectRoot: repo, worktree: sibling } = paths;
  const input = startInput(paths);
  let millis = Date.parse(input.now);
  const env = isolatedEnv(root);
  env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = input.now;
  const bare = path.join(root, 'origin.git');
  const local = profile === 'local';
  const git = (cwd, ...args) => execFileSync('git', [
    '-c', 'core.hooksPath=' + path.join(root, 'empty-hooks'), '-c', 'core.autocrlf=false', ...args,
  ], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const here = (...args) => git(repo, ...args);
  const config = profile === 'legacy' ? { projectName: 'legacy' } : {
    template: { role: profile === 'source' ? 'source' : 'consumer' },
    git: { mode: local ? 'local' : 'remote' },
  };
  fs.writeFileSync(path.join(sibling, 'untouched'), 'unrelated work\n');
  fs.writeFileSync(path.join(repo, 'agent.config.json'), JSON.stringify(config, null, 2) + '\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'initial\n');
  if (profile !== 'source') fs.writeFileSync(path.join(repo, 'RULES.md'), '# Fixture rules\n');
  here('init', '--quiet', '--initial-branch=main');
  here('add', '.');
  here('commit', '-qm', 'base');
  const base = here('rev-parse', 'HEAD');
  const candidate = here('commit-tree', 'HEAD^{tree}', '-p', base, '-m', 'candidate');
  here('update-ref', 'refs/heads/candidate', candidate);
  if (!local) {
    here('clone', '--quiet', '--bare', '--no-hardlinks', repo, bare);
    here('remote', 'add', 'origin', bare);
  }
  const status = () => here('status', '--porcelain');
  const origin = () => here('remote') ? here('remote', 'get-url', 'origin') : '';
  const remoteHead = () => local ? null : git(bare, 'rev-parse', 'refs/heads/main');
  const capture = () => ({
    head: here('rev-parse', 'HEAD'), remote: remoteHead(), files: captureFiles(repo),
    sibling: captureFiles(sibling), status: status(),
  });
  let fault;
  let writes = 0;
  function interrupt(point, code) {
    if (fault !== point) return;
    fault = undefined;
    throw Object.assign(new Error(code), { code });
  }
  function advanceRemote() {
    if (local) throw Error('No remote for local profile');
    interrupt('before', 'REPLAY_BEFORE_WRITE');
    if (remoteHead() !== base) throw Error('Stale base');
    // Compare and swap on the temporary bare repo. A lost response must
    // leave a real, independently readable new ref and must not replay it.
    git(bare, 'update-ref', 'refs/heads/main', candidate, base);
    writes += 1;
    interrupt('after', 'REPLAY_ACK_LOST');
    return remoteHead();
  }
  return {
    ...paths, profile, input, env, bare, base, candidate, status, origin, capture, initial: capture(),
    audit: orchestrationFixture(), remoteHead, advanceRemote, writes: () => writes, now: () => millis,
    advance(delta) {
      if (!Number.isSafeInteger(delta) || delta < 0 || !Number.isFinite(new Date(millis + delta).getTime())) {
        throw new RangeError('Invalid clock advance');
      }
      millis += delta;
    },
    failOnce(point) {
      if (!['before', 'after'].includes(point)) throw Error('Unknown fault');
      fault = point;
    },
  };
}

module.exports = { replay, isolatedEnv, captureFiles };
