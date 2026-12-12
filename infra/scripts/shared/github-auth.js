#!/usr/bin/env node
/**
 * GitHub authentication helpers for template scripts.
 *
 * The scripts in this template intentionally avoid embedding tokens in remote
 * URLs or command-line arguments. For GitHub HTTPS remotes, inject the token as
 * a per-process git extraheader through GIT_CONFIG_* environment variables.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getMainRepoRoot, loadConfig, resolveRepoRoot } = require('./config');
const { identityRolesForGitArgs, resolveCommitIdentity } = require('./github-identity');
const { buildProxyEnvironment } = require('../../../tooling/xirang/system-proxy');

const REMOTE_GIT_COMMANDS = new Set(['fetch', 'pull', 'push', 'ls-remote']);
const GIT_OPTIONS_WITH_VALUES = new Set([
  '--depth',
  '--deepen',
  '--shallow-since',
  '--shallow-exclude',
  '--jobs',
  '--upload-pack',
  '--receive-pack',
  '--exec',
  '--server-option',
  '--recurse-submodules',
]);

const GITHUB_TOKEN_PLACEHOLDER_PATTERNS = Object.freeze([
  /^(?:gh[pousr]|github_pat)_x{3,}$/iu,
  /^(?:gh[pousr]|github_pat)_(?:example|placeholder|replace[-_]?me)$/iu,
  /^(?:your[-_ ]*)?github[-_ ]*(?:pat|token)(?:[-_ ]*here)?$/iu,
  /^(?:replace[-_ ]?me|change[-_ ]?me)$/iu,
  /^<[^>]*(?:github|token|pat)[^>]*>$/iu,
]);

function stripOptionalQuotes(value) {
  let trimmed = String(value || '').trim();
  const commentIndex = trimmed.search(/\s#/);
  if (commentIndex >= 0) {
    trimmed = trimmed.slice(0, commentIndex).trim();
  }
  if (trimmed.length >= 2) {
    const quote = trimmed[0];
    if ((quote === '"' || quote === "'") && trimmed[trimmed.length - 1] === quote) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseEnvContent(content) {
  const output = {};
  for (const line of String(content || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const normalized = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = normalized.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = normalized.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    output[key] = stripOptionalQuotes(normalized.slice(eqIndex + 1));
  }
  return output;
}

function readEnvFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return {};
    return parseEnvContent(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function usableGitHubToken(value) {
  const token = String(value || '').trim();
  if (!token) return '';
  if (GITHUB_TOKEN_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(token))) return '';
  return token;
}

function tokenFromRepoEnv(repoRoot, cwd = process.cwd()) {
  for (const candidate of getProjectEnvLocalCandidates({ repoRoot, cwd })) {
    const envLocal = readEnvFile(candidate);
    const token = usableGitHubToken(envLocal.GH_TOKEN);
    if (token) return token;
  }
  return '';
}

function getProjectEnvLocalCandidates({
  repoRoot = resolveRepoRoot({ cwd: process.cwd(), warn: false }),
  cwd = process.cwd(),
} = {}) {
  const roots = [repoRoot];
  for (const candidate of [cwd, repoRoot]) {
    const insideWorktree = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: candidate,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    if (insideWorktree.status !== 0 || insideWorktree.stdout.trim() !== 'true') continue;
    roots.push(getMainRepoRoot(candidate));
  }
  return [...new Set(roots.filter(Boolean).map((root) => path.join(root, '.env.local')))];
}

function getProjectGitHubToken({ repoRoot = '', cwd = process.cwd(), env = process.env } = {}) {
  return tokenFromRepoEnv(repoRoot || cwd, cwd) || usableGitHubToken(env.GH_TOKEN);
}

function withProjectGitHubToken(env, token) {
  if (!token) return env;
  return {
    ...env,
    GH_TOKEN: token,
  };
}

function loadProjectGitHubToken({ repoRoot = '', cwd = process.cwd(), env = process.env } = {}) {
  const token = getProjectGitHubToken({ repoRoot, cwd, env });
  if (token) {
    env.GH_TOKEN = token;
  }
  return token;
}

function isGitHubRemoteUrl(url) {
  const text = String(url || '').trim();
  return (
    /^https:\/\/(?:[^/@]+(?::[^@]*)?@)?github\.com\//i.test(text) ||
    /^ssh:\/\/git@github\.com\//i.test(text) ||
    /^git@github\.com:/i.test(text)
  );
}

function sanitizeGitHubRemoteUrl(url) {
  const text = String(url || '').trim();
  const httpsMatch = text.match(/^https:\/\/(?:[^/@]+(?::[^@]*)?@)?github\.com\/(.+)$/i);
  if (httpsMatch) return `https://github.com/${httpsMatch[1].replace(/\.git$/, '')}`;

  const sshUrlMatch = text.match(/^ssh:\/\/git@github\.com\/(.+)$/i);
  if (sshUrlMatch) return `https://github.com/${sshUrlMatch[1].replace(/\.git$/, '')}`;

  const scpMatch = text.match(/^git@github\.com:(.+)$/i);
  if (scpMatch) return `https://github.com/${scpMatch[1].replace(/\.git$/, '')}`;

  return text.replace(/\.git$/, '');
}

function firstRemoteTarget(args = []) {
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) continue;
    if (arg === '--') return args[i + 1] || '';
    if (arg.startsWith('-')) {
      const optionName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
      if (!arg.includes('=') && GIT_OPTIONS_WITH_VALUES.has(optionName)) i += 1;
      continue;
    }
    return arg;
  }
  return '';
}

function remoteUrlForTarget(cwd, target, env = process.env) {
  const remote = target || 'origin';
  if (isGitHubRemoteUrl(remote)) return remote;
  const result = spawnSync('git', ['remote', 'get-url', remote], {
    cwd,
    encoding: 'utf8',
    env,
    stdio: 'pipe',
  });
  return result.status === 0 ? result.stdout.trim() : '';
}

function shouldInjectGitHubAuth({ cwd = process.cwd(), args = [], env = process.env } = {}) {
  const command = args[0];
  if (!REMOTE_GIT_COMMANDS.has(command)) return false;
  const remoteUrl = remoteUrlForTarget(cwd, firstRemoteTarget(args), env);
  return isGitHubRemoteUrl(remoteUrl);
}

function appendGitConfigEnv(env, key, value) {
  const baseCount = Number.parseInt(env.GIT_CONFIG_COUNT || '0', 10);
  const count = Number.isFinite(baseCount) && baseCount >= 0 ? baseCount : 0;
  return {
    ...env,
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: key,
    [`GIT_CONFIG_VALUE_${count}`]: value,
  };
}

function buildGitHubExtraHeader(token) {
  const encoded = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
  return `AUTHORIZATION: basic ${encoded}`;
}

// Claude Code cloud sessions send GitHub traffic through a proxy that owns the git credential (GH_TOKEN reads as
// this placeholder). A git extraheader would override that scoped credential, so git is left to the proxy while
// REST callers keep the placeholder for the proxy to substitute.
const CLOUD_PROXY_TOKEN = 'proxy-injected';

function usesGitHubCredentialProxy({ env = process.env, token = '' } = {}) {
  return env.CLAUDE_CODE_REMOTE === 'true' || String(token || '').trim() === CLOUD_PROXY_TOKEN;
}

function buildGitHubGitEnv({
  repoRoot = '',
  cwd = process.cwd(),
  args = [],
  env = process.env,
  identityLookup,
  proxyOptions = {},
} = {}) {
  if (identityRolesForGitArgs(args).length && loadConfig({ repoRoot: repoRoot || cwd }).git?.mode === 'local') {
    return env;
  }
  if (shouldInjectGitHubAuth({ cwd, args, env })) {
    env = buildProxyEnvironment({ ...proxyOptions, env, cwd });
  }
  const token = getProjectGitHubToken({ repoRoot, cwd, env });
  // commit、非快进 merge 与注解 tag 在 git 没有身份时，由 GH_TOKEN 所属账号补齐（仅限本次进程环境，不写 git 配置）。
  const gitEnv = resolveCommitIdentity({ args, cwd, env, token, lookup: identityLookup }).env;
  if (!token) return gitEnv;
  if (!shouldInjectGitHubAuth({ cwd, args, env: gitEnv })) return gitEnv;
  if (usesGitHubCredentialProxy({ env, token })) return withProjectGitHubToken(gitEnv, token);
  return appendGitConfigEnv(
    withProjectGitHubToken(gitEnv, token),
    'http.https://github.com/.extraheader',
    buildGitHubExtraHeader(token)
  );
}

function buildGitHubShellEnv({
  repoRoot = '',
  cwd = process.cwd(),
  env = process.env,
  proxyOptions = {},
  discoverProxy = true,
} = {}) {
  if (discoverProxy) env = buildProxyEnvironment({ ...proxyOptions, env, cwd });
  const token = getProjectGitHubToken({ repoRoot, cwd, env });
  if (!token) return env;
  const tokenEnv = withProjectGitHubToken(env, token);
  if (usesGitHubCredentialProxy({ env, token })) return tokenEnv;
  if (!shouldInjectGitHubAuth({ cwd, args: ['fetch', 'origin'], env: tokenEnv })) return tokenEnv;
  return appendGitConfigEnv(
    tokenEnv,
    'http.https://github.com/.extraheader',
    buildGitHubExtraHeader(token)
  );
}

module.exports = {
  buildGitHubExtraHeader,
  buildGitHubGitEnv,
  buildGitHubShellEnv,
  firstRemoteTarget,
  getProjectEnvLocalCandidates,
  getProjectGitHubToken,
  isGitHubRemoteUrl,
  loadProjectGitHubToken,
  parseEnvContent,
  readEnvFile,
  sanitizeGitHubRemoteUrl,
  shouldInjectGitHubAuth,
  usableGitHubToken,
  usesGitHubCredentialProxy,
};
