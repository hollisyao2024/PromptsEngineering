#!/usr/bin/env node

/**
 * /qa merge — 合并当前分支的 PR 到 main
 *
 * 双策略自动降级：
 *   策略 A: 远端 squash merge（优先用 GH_TOKEN 调 REST API，无令牌时保留 gh 兼容路径）
 *   策略 B: 本地 git merge --squash + push + 关闭 PR（远端合并失败时自动降级）
 *
 * 用法：
 *   pnpm run qa:merge                  # 默认 session 模式（合并当前分支对应 PR）
 *   pnpm run qa:merge -- --project     # 项目模式（同样仅合并当前分支对应 PR）
 *   pnpm run qa:merge -- --dry-run     # 预览操作，不执行
 *
 * 发布门禁不可跳过：--skip-checks 已移除，传入即在任何副作用前失败。
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const {
  loadConfig,
  resolveRuntimePath,
  resolveRepoRoot,
  getMainRepoRoot: sharedGetMainRepoRoot,
} = require('../shared/config');
const {
  acquireLock,
  isPathInside,
  isSamePath,
  parseWorktreePorcelain,
  readSessions,
  removeSession,
  resolveContainerPath,
  safeRemoveTreeNoFollow,
} = require('../worktree-tools/worktree-core');
const {
  markCleanupPending,
  inspectCleanupState,
  reconcilePendingCleanups,
  sealSupersededSessions,
} = require('../worktree-tools/deferred-cleanup-state');
const defectBlockerCheckers = require('./check-defect-blockers');
const { checkMergeEvidence, resolveMergeEvidenceConfig } = require('./merge-evidence');
const { cleanupContainerStorage } = require('../worktree-tools/container-storage-cleanup');
const { exitOnHelp } = require('../shared/cli-help');
const { isLlmAttributionLine } = require('../shared/llm-attribution');
const { buildProxyEnvironment } = require('../../../tooling/xirang/system-proxy');
const {
  buildGitHubGitEnv,
  loadProjectGitHubToken,
  sanitizeGitHubRemoteUrl,
  usesGitHubCredentialProxy,
} = require('../shared/github-auth');
const {
  createGitHubBackend: createSharedGitHubBackend,
  parseGitHubRepoSlug,
  repoApiPath,
} = require('../shared/github-api');
const {
  describeReceiptBusiness,
  readQaVerificationReceipt,
  removeQaVerificationReceipt,
  validateMergedPrReceipt,
  validateQaVerificationReceipt,
} = require('./qa-verification-state');

const repoRoot = resolveRepoRoot({ scriptDir: __dirname });
let githubBackend = null;

// ==================== 主仓库根路径检测 ====================

function getMainRepoRoot() {
  return sharedGetMainRepoRoot(process.cwd());
}

// ==================== Git 工具 ====================

function runGit(args, options = {}) {
  const cwd = options.cwd || repoRoot;
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
    env: buildGitHubGitEnv({ repoRoot, cwd, args, env: process.env }),
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    const stderr = options.capture ? (result.stderr || '').trim() : '';
    throw new Error(
      `git ${args.join(' ')} failed (exit ${result.status})${stderr ? `: ${stderr}` : ''}`
    );
  }

  return result.stdout;
}

function runGh(args) {
  const result = spawnSync('gh', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: buildProxyEnvironment({ env: process.env, cwd: repoRoot, target: 'https://api.github.com/' }),
    stdio: 'pipe',
  });
  return result;
}

function formatGhError(result, args) {
  const stderr = (result.stderr || '').trim();
  const stdout = (result.stdout || '').trim();
  const details = stderr || stdout || `exit ${result.status ?? 'unknown'}`;
  return `gh ${args.join(' ')} failed: ${details}`;
}

function encodeBranchRef(branch) {
  return String(branch)
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function createGhResult({ status = 0, stdout = '', stderr = '' } = {}) {
  return { status, stdout, stderr };
}

function createGitHubBackend(options = {}) {
  const remoteUrl = options.remoteUrl === undefined ? getRemoteUrl() : options.remoteUrl;
  return createSharedGitHubBackend({ ...options, remoteUrl });
}

function ensureGitHubBackend(options = {}) {
  githubBackend = createGitHubBackend(options);
  if (githubBackend.mode === 'api') {
    console.log('\x1b[36m优先使用项目 GH_TOKEN，通过 GitHub REST API 执行 PR 操作\x1b[0m');
  }
  return githubBackend;
}

function getGitHubBackend() {
  return githubBackend || ensureGitHubBackend();
}

function normalizePullRequest(pr) {
  if (!pr) return null;
  let mergeable = 'UNKNOWN';
  if (pr.mergeable === true) mergeable = 'MERGEABLE';
  if (pr.mergeable === false) mergeable = 'CONFLICTING';
  if (typeof pr.mergeable === 'string') mergeable = pr.mergeable;
  return {
    number: pr.number,
    title: pr.title,
    body: pr.body || '',
    url: pr.html_url || pr.url || '',
    mergeable,
    baseRefName: pr.baseRefName || (pr.base && pr.base.ref) || '',
    baseRefOid: pr.baseRefOid || (pr.base && pr.base.sha) || '',
    headRefName: pr.headRefName || (pr.head && pr.head.ref) || '',
    headRefOid: pr.headRefOid || (pr.head && pr.head.sha) || '',
    mergeCommitSha: pr.merge_commit_sha || (pr.mergeCommit && pr.mergeCommit.oid) || '',
  };
}

function getCurrentBranch() {
  return runGit(['branch', '--show-current'], { capture: true, cwd: process.cwd() }).trim();
}

function isMainBranch(branch, baseBranch = 'main') {
  return branch === baseBranch;
}

function getRemoteUrl() {
  try {
    const url = runGit(['remote', 'get-url', 'origin'], { capture: true }).trim();
    return sanitizeGitHubRemoteUrl(url);
  } catch {
    return '';
  }
}

// ==================== qa-merge 专用函数 ====================

function parseArgs(argv) {
  // 跳过门禁会让“合并”不再代表“验证通过”；旧参数显式报错，避免被静默忽略后误以为已跳过。
  if (argv.includes('--skip-checks')) {
    throw new Error('--skip-checks 已移除：发布门禁不可跳过。请修复阻塞问题后重新执行 qa verify 与 qa merge');
  }
  let scope = 'session';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--project') {
      scope = 'project';
      continue;
    }
    if (arg === '--scope' && argv[i + 1]) {
      scope = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith('--scope=')) {
      scope = arg.split('=')[1];
    }
  }

  return {
    scope: scope === 'project' ? 'project' : 'session',
    dryRun: argv.includes('--dry-run'),
    bumpVersion: argv.includes('--bump-version'),
    noVersionBump: argv.includes('--no-version-bump'),
    createTag: argv.includes('--tag'),
    noTag: argv.includes('--no-tag'),
  };
}

function ensureGhAvailable(options = {}) {
  return ensureGitHubBackend(options);
}

function checkMergeWorktrees(featurePath, mainWorkspacePath) {
  const status = cwd => runGit(['status', '--porcelain', '--untracked-files=all'], { capture: true, cwd }).trim();
  const featureDirty = Boolean(status(featurePath));
  if (isSamePath(featurePath, mainWorkspacePath)) {
    if (featureDirty) throw new Error('存在本地未提交内容时，需要独立的主干 worktree 执行合并。');
  } else if (status(mainWorkspacePath)) {
    throw new Error(`合并目标工作区存在未提交内容，禁止覆盖：${mainWorkspacePath}`);
  }
  // Only the fixed QA head is merged; the feature index and worktree are not inputs.
  return { featureDirty };
}

async function findOpenPR(branch, { backend = getGitHubBackend() } = {}) {
  if (backend.mode === 'api') {
    const head = encodeURIComponent(`${backend.owner}:${branch}`);
    const prs = await backend.apiRequest(
      'GET',
      repoApiPath(backend, `/pulls?head=${head}&state=open&per_page=10`),
      { token: backend.token }
    );
    if (!Array.isArray(prs) || prs.length === 0) return null;
    const detail = await backend.apiRequest(
      'GET',
      repoApiPath(backend, `/pulls/${prs[0].number}`),
      { token: backend.token }
    );
    return normalizePullRequest(detail);
  }

  const args = [
    'pr', 'list',
    '--head', branch,
    '--json', 'number,title,body,url,mergeable,baseRefName,baseRefOid,headRefName,headRefOid',
    '--state', 'open',
  ];
  const result = runGh(args);
  if (result.status !== 0) {
    throw new Error(
      `查询当前分支的 PR 失败。\n${formatGhError(result, args)}`
    );
  }
  try {
    const prs = JSON.parse(result.stdout);
    return prs.length > 0 ? normalizePullRequest(prs[0]) : null;
  } catch (error) {
    throw new Error(
      `解析当前分支的 PR 列表失败。\n` +
      `gh 返回了不可解析的 JSON：${error.message}`
    );
  }
}

// Finds the PR that GitHub already merged at the QA-verified head, so a merge
// interrupted after the remote squash (e.g. local fetch failure) can resume.
async function findMergedPullRequest(branch, { backend = getGitHubBackend(), headSha, baseBranch } = {}) {
  const expectedHead = String(headSha || '').toLowerCase();
  if (!expectedHead) return null;
  let candidates;
  if (backend.mode === 'api') {
    const head = encodeURIComponent(`${backend.owner}:${branch}`);
    const prs = await backend.apiRequest(
      'GET',
      repoApiPath(backend, `/pulls?head=${head}&state=closed&per_page=20`),
      { token: backend.token }
    );
    candidates = (Array.isArray(prs) ? prs : []).filter((pr) => pr && pr.merged_at);
  } else {
    const args = [
      'pr', 'list',
      '--head', branch,
      '--json', 'number,title,body,url,baseRefName,baseRefOid,headRefName,headRefOid,mergeCommit',
      '--state', 'merged',
    ];
    const result = runGh(args);
    if (result.status !== 0) {
      throw new Error(`查询当前分支已合并 PR 失败。\n${formatGhError(result, args)}`);
    }
    candidates = JSON.parse(result.stdout || '[]');
  }
  const match = candidates
    .map(normalizePullRequest)
    .find((pr) => String(pr.headRefOid).toLowerCase() === expectedHead
      && pr.headRefName === branch
      && (!baseBranch || pr.baseRefName === baseBranch));
  return match || null;
}

async function checkPrState(prNumber, { backend = getGitHubBackend() } = {}) {
  if (backend.mode === 'api') {
    const pr = await backend.apiRequest(
      'GET',
      repoApiPath(backend, `/pulls/${prNumber}`),
      { token: backend.token }
    );
    if (pr && pr.merged) return 'MERGED';
    return pr && pr.state ? String(pr.state).toUpperCase() : null;
  }

  const result = runGh(['pr', 'view', String(prNumber), '--json', 'state']);
  if (result.status !== 0) return null;
  try {
    const data = JSON.parse(result.stdout);
    return data.state || null;
  } catch {
    return null;
  }
}

/**
 * B2: in-process release-gate check. Replaces the previous spawnSync('pnpm
 * run qa:check-defect-blockers') which incurred 5-15s of node + workspace
 * cold-start every merge. Behavior is preserved (P0 blockers + NFR check);
 * release report is intentionally not written here (CLI entry still does).
 */
function runPreMergeChecks({ checkers = defectBlockerCheckers, scope = 'project', config = {}, cwd = repoRoot, baseSha, headSha } = {}) {
  let evidenceConfig;
  try {
    evidenceConfig = resolveMergeEvidenceConfig(config.qa?.mergeEvidence);
    if (scope === 'session' && evidenceConfig.mode === 'fixed-commit') {
      const result = checkMergeEvidence({ cwd, baseSha, headSha, config: evidenceConfig });
      console.log(`MERGE_EVIDENCE_MODE=fixed-commit RETAINED_BLOCKERS=${result.retained.length} RELEASE_GATE_PASS=${result.globalDecision.gatePass}`);
      for (const issue of result.globalDecision.blockingIssues) console.warn('历史/发布限制：' + issue);
      for (const issue of result.blockers) console.error(issue);
      return result.gatePass;
    }
  } catch (error) {
    console.error('合并证据检查失败：' + error.message);
    return false;
  }
  console.log('\x1b[36m运行发布门禁检查（in-process）...\x1b[0m');
  const defects = checkers.parseDefects({ qaModulesDir: path.join(cwd, evidenceConfig.qaModulesDir) });
  const analysis = checkers.analyzeDefects(defects);
  const nfr = checkers.checkNFRCompliance({
    qaModulesDir: path.join(cwd, evidenceConfig.qaModulesDir),
    nfrTrackingPath: path.join(cwd, evidenceConfig.nfrTrackingFile),
  });

  const decision = defectBlockerCheckers.determineReleaseDecision(analysis, nfr);
  for (const warning of decision.warningIssues) console.warn(warning);
  if (!decision.gatePass) {
    console.error('发布门禁未通过：\n' + decision.blockingIssues.map(issue => '  ❌ ' + issue).join('\n'));
    return false;
  }
  return true;
}

/**
 * B1: open / focus the main repo in VSCode without blocking. Detached spawn
 * + unref means the parent qa-merge.js can exit immediately even if the
 * `code` shell wrapper hangs (which it did for 8+ minutes in production).
 *
 * In Codex/CI/SSH contexts, focusing VSCode is surprising and can leave
 * orphaned `code -r` wrapper processes, so only interactive local sessions do
 * this by default. Set AGENT_QA_MERGE_FOCUS_VSCODE=1 to force it.
 */
function isTruthyEnvValue(value) {
  return /^(1|true|yes|on)$/i.test(String(value || '').trim());
}

function isFalsyEnvValue(value) {
  return /^(0|false|no|off)$/i.test(String(value || '').trim());
}

function shouldSwitchVscodeWindow({ env = process.env } = {}) {
  const explicit = env.AGENT_QA_MERGE_FOCUS_VSCODE;
  if (isTruthyEnvValue(explicit)) return true;
  if (isFalsyEnvValue(explicit)) return false;

  if (isTruthyEnvValue(env.AGENT_SKIP_QA_MERGE_FOCUS_VSCODE)) return false;
  if (isTruthyEnvValue(env.AGENT_SKIP_VSCODE_FOCUS)) return false;

  if (env.CODEX_CI || env.CODEX_THREAD_ID || env.CI || env.GITHUB_ACTIONS) return false;
  if (env.TERM === 'dumb' || env.SSH_CONNECTION || env.SSH_TTY) return false;

  return true;
}

function switchVscodeWindow(mainRepoRoot, { spawn: _spawn = spawn, env = process.env } = {}) {
  if (!shouldSwitchVscodeWindow({ env })) {
    return false;
  }

  try {
    const child = _spawn('code', ['-r', mainRepoRoot], {
      detached: true,
      stdio: 'ignore',
    });
    if (child && typeof child.on === 'function') {
      child.on('error', () => {
        // `code` can fail asynchronously with ENOENT after spawn returns.
      });
    }
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    // `code` not on PATH (SSH session, container, etc.) — non-fatal.
    return false;
  }
}

function buildSquashCommitParts(pr) {
  const title = `${pr.title} (#${pr.number})`;
  let summary = '';
  if (pr.body) {
    const lines = pr.body.split('\n');
    const summaryStart = lines.findIndex((l) => /^###?\s*概要/i.test(l));
    if (summaryStart !== -1) {
      const rest = lines.slice(summaryStart + 1);
      const nextSection = rest.findIndex((l) => /^###?\s/.test(l));
      const summaryLines = nextSection !== -1 ? rest.slice(0, nextSection) : rest.slice(0, 5);
      summary = summaryLines
        .map((l) => l.trim())
        // 注释标记与大模型署名行不进入 squash 提交信息。
        .filter((l) => l && !/^<!--.*-->$/.test(l) && !isLlmAttributionLine(l))
        .join('\n');
    }
  }

  return { title, body: summary };
}

function buildCommitMessage(pr) {
  const { title, body } = buildSquashCommitParts(pr);
  const parts = [title];
  if (body) parts.push('', body);

  return parts.join('\n');
}

function resolveRemoteMergeStrategy(backend) {
  return backend && backend.mode === 'api' ? 'api' : 'gh';
}

function formatMergeStrategyLabel(strategy) {
  if (strategy === 'gh') return 'gh pr merge --squash';
  if (strategy === 'api') return 'GitHub API squash merge';
  return '本地 git merge --squash';
}

function buildGhMergeArgs(prNumber, expectedHeadSha, pr) {
  const args = [
    'pr', 'merge', String(prNumber),
    '--squash',
    '--match-head-commit', expectedHeadSha,
  ];
  if (pr) {
    const { title, body } = buildSquashCommitParts(pr);
    args.push('--subject', title, '--body', body);
  }
  return args;
}

async function tryGhMerge(prNumber, { backend = getGitHubBackend(), expectedHeadSha, pr } = {}) {
  if (!expectedHeadSha) throw new Error('expectedHeadSha is required for PR merge');
  const commitFields = pr
    ? (({ title, body }) => ({ commit_title: title, commit_message: body }))(buildSquashCommitParts(pr))
    : {};
  if (backend.mode === 'api') {
    console.log(`\x1b[36m尝试 GitHub API squash merge #${prNumber}...\x1b[0m`);
    try {
      await backend.apiRequest(
        'PUT',
        repoApiPath(backend, `/pulls/${prNumber}/merge`),
        {
          token: backend.token,
          body: { merge_method: 'squash', sha: expectedHeadSha, ...commitFields },
        }
      );
      console.log('\x1b[32m  GitHub API squash merge 成功\x1b[0m');
      return true;
    } catch (error) {
      if (error.statusCode === 403) {
        console.log('\x1b[33m  GitHub API merge 权限不足，切换到本地合并策略...\x1b[0m');
      } else {
        console.log(`\x1b[33m  GitHub API merge 失败 (${error.message})，切换到本地合并策略...\x1b[0m`);
      }
      return false;
    }
  }

  console.log(`\x1b[36m尝试 gh pr merge #${prNumber} --squash...\x1b[0m`);
  const result = runGh(buildGhMergeArgs(prNumber, expectedHeadSha, pr));

  if (result.status === 0) {
    console.log('\x1b[32m  gh pr merge 成功\x1b[0m');
    return true;
  }

  const stderr = (result.stderr || '').trim();
  if (
    stderr.includes('Resource not accessible') ||
    stderr.includes('mergePullRequest') ||
    stderr.includes('403')
  ) {
    console.log('\x1b[33m  gh pr merge 权限不足，切换到本地合并策略...\x1b[0m');
  } else {
    console.log(`\x1b[33m  gh pr merge 失败 (${stderr})，切换到本地合并策略...\x1b[0m`);
  }
  return false;
}

function findWorktreePathByBranch(branchName, mainRepoRoot) {
  const result = spawnSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: mainRepoRoot,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (result.status !== 0) return null;

  let currentPath = null;
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      currentPath = line.slice(9).trim();
      continue;
    }

    if (line.startsWith('branch ')) {
      const currentBranch = line.slice(7).trim().replace('refs/heads/', '');
      if (currentBranch === branchName) {
        return currentPath;
      }
    }
  }

  return null;
}

function resolveMainWorkspacePath(mainRepoRoot, baseBranch = 'main') {
  return findWorktreePathByBranch(baseBranch, mainRepoRoot) || mainRepoRoot;
}

// ==================== 同步本地 main ====================

function buildBasePushArgs(baseBranch) {
  if (!baseBranch) throw new Error('configured base branch is required');
  return ['push', 'origin', `HEAD:refs/heads/${baseBranch}`];
}

function fetchRemoteRefs(baseBranch, featureBranch, { cwd = process.cwd(), runGit: _runGit = runGit } = {}) {
  _runGit([
    'fetch', '--prune', 'origin',
    `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
    `+refs/heads/${featureBranch}:refs/remotes/origin/${featureBranch}`,
  ], { cwd });
  return {
    baseSha: _runGit([
      'rev-parse', '--verify', `refs/remotes/origin/${baseBranch}^{commit}`,
    ], { capture: true, cwd }).trim().toLowerCase(),
    headSha: _runGit([
      'rev-parse', '--verify', `refs/remotes/origin/${featureBranch}^{commit}`,
    ], { capture: true, cwd }).trim().toLowerCase(),
  };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Fetch only updates local remote-tracking refs, so retrying is safe; it absorbs
// transient races such as "cannot lock ref" from a concurrent local fetch.
function fetchWithRetry(args, {
  cwd = process.cwd(),
  runGit: _runGit = runGit,
  attempts = 3,
  delayMs = 1000,
  sleep = sleepSync,
} = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return _runGit(args, { cwd, capture: true });
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        console.warn(`\x1b[33m  git fetch 失败，${delayMs * attempt}ms 后重试 (${attempt}/${attempts - 1})：${error.message}\x1b[0m`);
        sleep(delayMs * attempt);
      }
    }
  }
  throw lastError;
}

function syncLocalMain(mainWorkspacePath, baseBranch = 'main', expectedBaseSha = '') {
  // 始终基于 mainWorkspacePath 的当前分支判断，不依赖 process.cwd()。
  // 这样无论用户在仓库根目录、子目录还是其他 worktree 下运行，
  // 都能保证主工作树最终停在 main 分支。
  const current = runGit(['branch', '--show-current'], {
    capture: true,
    cwd: mainWorkspacePath,
  }).trim();

  if (current !== baseBranch) {
    console.log(`\x1b[36m切换 ${mainWorkspacePath} 到 ${baseBranch}...\x1b[0m`);
    runGit(['checkout', baseBranch], { cwd: mainWorkspacePath });
  }

  console.log(`\x1b[36m拉取最新 ${baseBranch} 代码...\x1b[0m`);
  fetchWithRetry([
    'fetch', '--prune', 'origin',
    `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
  ], { cwd: mainWorkspacePath });
  const remoteBaseSha = runGit([
    'rev-parse', '--verify', `refs/remotes/origin/${baseBranch}^{commit}`,
  ], { capture: true, cwd: mainWorkspacePath }).trim().toLowerCase();
  if (expectedBaseSha && remoteBaseSha !== expectedBaseSha.toLowerCase()) {
    const error = new Error(
      `origin/${baseBranch} changed after QA: expected ${expectedBaseSha}, actual ${remoteBaseSha}`,
    );
    error.code = 'STALE_QA_RECEIPT';
    throw error;
  }
  runGit(['merge', '--ff-only', `origin/${baseBranch}`], { cwd: mainWorkspacePath });
  return remoteBaseSha;
}

async function localSquashMerge(featureBranch, pr, mainWorkspacePath, {
  baseBranch = 'main',
  expectedBaseSha = '',
  expectedHeadSha = '',
} = {}) {
  const commitMsg = buildCommitMessage(pr);

  try {
    syncLocalMain(mainWorkspacePath, baseBranch, expectedBaseSha);

    const mergeTarget = expectedHeadSha || featureBranch;
    console.log(`\x1b[36m执行 git merge --squash ${mergeTarget}...\x1b[0m`);
    runGit(['merge', '--squash', mergeTarget], { cwd: mainWorkspacePath });

    console.log('\x1b[36m提交 squash merge...\x1b[0m');
    runGit(['commit', '-m', commitMsg], { cwd: mainWorkspacePath });

    console.log(`\x1b[36m以普通非强制 push 更新 origin/${baseBranch}...\x1b[0m`);
    runGit(buildBasePushArgs(baseBranch), { cwd: mainWorkspacePath });
  } catch (error) {
    console.error('\x1b[31m合并过程中出错，尝试回滚...\x1b[0m');
    try {
      runGit(['merge', '--abort'], { capture: true, cwd: mainWorkspacePath });
    } catch { /* 可能不在 merge 状态 */ }
    try {
      runGit(['reset', '--hard', `origin/${baseBranch}`], { cwd: mainWorkspacePath });
    } catch { /* 忽略 */ }
    try {
      runGit(['checkout', featureBranch]);
    } catch { /* 忽略 */ }
    throw error;
  }

  return commitMsg;
}

async function closePullRequest(prNumber, comment, { backend = getGitHubBackend(), runGh: _runGh = runGh } = {}) {
  if (backend.mode === 'api') {
    if (comment) {
      await backend.apiRequest(
        'POST',
        repoApiPath(backend, `/issues/${prNumber}/comments`),
        { token: backend.token, body: { body: comment } }
      );
    }
    await backend.apiRequest(
      'PATCH',
      repoApiPath(backend, `/issues/${prNumber}`),
      { token: backend.token, body: { state: 'closed' } }
    );
    return createGhResult();
  }

  return _runGh([
    'pr', 'close', String(prNumber),
    '--comment',
    comment,
  ]);
}

async function closeAndCleanup(
  featureBranch,
  pr,
  commitMsg,
  {
    baseBranch = 'main',
    runGh: _runGh = runGh,
    runGit: _runGit = runGit,
    closePr: _closePr = closePullRequest,
    expectedHeadSha = '',
    env = process.env,
  } = {}
) {
  if (featureBranch === baseBranch) {
    throw new Error(`refusing to delete configured base branch ${baseBranch}`);
  }
  console.log(`\x1b[36m删除已验证远程分支 ${featureBranch}，再关闭 PR #${pr.number}...\x1b[0m`);
  const deletion = deleteRemoteFeatureBranch(featureBranch, baseBranch, expectedHeadSha, {
    runGit: _runGit,
    env,
  });
  if (!isRemoteCleanupAccepted(deletion)) {
    throw new Error(
      `remote feature branch ${featureBranch} changed after QA; it was preserved and the PR was not closed.`,
    );
  }
  try {
    const result = await _closePr(
      pr.number,
      `Squash merged locally to ${baseBranch}.\n\nCommit message:\n\`\`\`\n${commitMsg}\n\`\`\``,
      { runGh: _runGh },
    );
    if (result && result.status !== 0) {
      console.log('\x1b[33m  PR 关闭失败（不影响已验证合并结果）\x1b[0m');
    }
  } catch {
    console.log('\x1b[33m  PR 关闭失败（不影响已验证合并结果）\x1b[0m');
  }
  return deletion;
}

// 远端分支清理结论：COMPLETE（已删除或已不存在）、DEFERRED_BY_PROXY（云端 GitHub proxy 拒绝删除、
// 引用仍为已验证 SHA，需人工删除或开启 GitHub 自动删除 head 分支）、FAILED（漂移或无法确认，必须阻断）。
function remoteBranchCleanupStatus(result = {}) {
  if (result.deleted) return 'COMPLETE';
  if (result.reason === 'deferred_by_proxy') return 'DEFERRED_BY_PROXY';
  return 'FAILED';
}

function isRemoteCleanupAccepted(result) {
  return remoteBranchCleanupStatus(result) !== 'FAILED';
}

function reportDeferredRemoteBranch(featureBranch, result) {
  if (remoteBranchCleanupStatus(result) !== 'DEFERRED_BY_PROXY') return;
  console.log('REMOTE_BRANCH_CLEANUP=DEFERRED_BY_PROXY');
  console.log(
    `REMOTE_BRANCH_CLEANUP_NEXT_ACTION=delete remote branch ${featureBranch} (sha ${result.actualHeadSha}) ` +
    'manually, or enable GitHub "Automatically delete head branches"',
  );
}

function buildFeatureDeleteArgs(featureBranch, baseBranch, expectedHeadSha) {
  if (featureBranch === baseBranch) {
    throw new Error(`refusing to delete configured base branch ${baseBranch}`);
  }
  if (!expectedHeadSha) throw new Error('expected feature head SHA is required for remote branch cleanup');
  return [
    'push',
    `--force-with-lease=refs/heads/${featureBranch}:${expectedHeadSha}`,
    'origin',
    `:refs/heads/${featureBranch}`,
  ];
}

function deleteRemoteFeatureBranch(
  featureBranch,
  baseBranch,
  expectedHeadSha,
  { runGit: _runGit = runGit, env = process.env } = {},
) {
  try {
    _runGit(buildFeatureDeleteArgs(featureBranch, baseBranch, expectedHeadSha), { capture: true });
    return { deleted: true };
  } catch (error) {
    const remoteRef = `refs/heads/${featureBranch}`;
    try {
      const output = String(_runGit(
        ['ls-remote', '--heads', 'origin', remoteRef],
        { capture: true },
      ) || '');
      const match = output
        .split(/\r?\n/u)
        .map((line) => line.trim().split(/\s+/u))
        .find((parts) => parts.length >= 2 && parts[1] === remoteRef);
      if (!match) {
        console.log(`\x1b[36m  远程分支 ${featureBranch} 已不存在\x1b[0m`);
        return { deleted: true, alreadyAbsent: true };
      }

      const actualHeadSha = String(match[0]).toLowerCase();
      if (actualHeadSha !== String(expectedHeadSha).toLowerCase()) {
        console.log(
          `\x1b[33m  远程分支 ${featureBranch} 在 QA 后已变化，保留该分支与本机恢复状态\x1b[0m`,
        );
        return {
          deleted: false,
          reason: 'head_drift',
          expectedHeadSha: String(expectedHeadSha).toLowerCase(),
          actualHeadSha,
          error: error.message,
        };
      }

      // Claude Code 云端的 GitHub proxy 不允许删除远端分支；引用仍为已验证 SHA 时不构成漂移，延后为人工清理。
      if (usesGitHubCredentialProxy({ env, token: env.GH_TOKEN })) {
        console.log(`\x1b[33m  云端 GitHub proxy 拒绝删除远程分支 ${featureBranch}，引用仍为已验证 SHA，延后清理\x1b[0m`);
        return { deleted: false, reason: 'deferred_by_proxy', actualHeadSha, error: error.message };
      }
      console.log(`\x1b[33m  远程分支删除失败且引用仍为已验证 SHA：${error.message}\x1b[0m`);
      return { deleted: false, reason: 'delete_failed', actualHeadSha, error: error.message };
    } catch (verificationError) {
      console.log(`\x1b[33m  无法确认远程分支删除结果：${verificationError.message}\x1b[0m`);
      return {
        deleted: false,
        reason: 'verification_failed',
        error: error.message,
        verificationError: verificationError.message,
      };
    }
  }
}

function getLatestMainCommit(mainWorkspacePath) {
  return runGit(['rev-parse', '--short', 'HEAD'], { capture: true, cwd: mainWorkspacePath }).trim();
}

function localBranchExists(branchName, cwd = repoRoot) {
  const result = spawnSync('git', ['show-ref', '--verify', `refs/heads/${branchName}`], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return result.status === 0;
}

function deleteLocalBranch(branchName, cwd = repoRoot) {
  if (!localBranchExists(branchName, cwd)) {
    return { deleted: false, reason: 'already_deleted' };
  }

  try {
    runGit(['branch', '-d', branchName], { capture: true, cwd });
    return { deleted: true, forced: false };
  } catch (safeDeleteError) {
    if (!localBranchExists(branchName, cwd)) {
      return { deleted: false, reason: 'already_deleted' };
    }

    try {
      runGit(['branch', '-D', branchName], { capture: true, cwd });
      return { deleted: true, forced: true };
    } catch (forceDeleteError) {
      if (!localBranchExists(branchName, cwd)) {
        return { deleted: false, reason: 'already_deleted' };
      }

      return {
        deleted: false,
        reason: 'failed',
        error:
          forceDeleteError instanceof Error
            ? forceDeleteError.message
            : safeDeleteError instanceof Error
              ? safeDeleteError.message
              : 'unknown error',
      };
    }
  }
}

// ==================== Worktree 清理 ====================

function cleanupWorktree(featureBranch, mainRepoRoot, options = {}) {
  let entries;
  if (options.listWorktrees) {
    entries = options.listWorktrees(mainRepoRoot);
  } else {
    const listResult = spawnSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: mainRepoRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    if (listResult.error) throw listResult.error;
    if (listResult.status !== 0) {
      throw new Error(
        `cannot list worktrees before cleanup (exit ${listResult.status}): ${(listResult.stderr || '').trim()}`
      );
    }
    entries = parseWorktreePorcelain(listResult.stdout || '');
  }

  const entry = entries.find((item) => item.branch === featureBranch);
  if (!entry || !entry.path) return { removed: false, reason: 'not-found' };
  if (isSamePath(entry.path, mainRepoRoot)) {
    throw new Error(`refusing to clean the main worktree for branch ${featureBranch}`);
  }

  const config = options.config || loadConfig({ repoRoot: mainRepoRoot });
  const expectedHead = options.expectedHead || entry.head || spawnSync('git', ['rev-parse', featureBranch], {
    cwd: mainRepoRoot, encoding: 'utf8', stdio: 'pipe',
  }).stdout.trim();
  const persist = options.markCleanupPending || markCleanupPending;
  persist({ config, mainRoot: mainRepoRoot, branch: featureBranch, worktreePath: entry.path, expectedHead });

  const inspection = inspectCleanupState(mainRepoRoot, { branch: featureBranch, worktree: entry.path });
  if (inspection.dirty || inspection.inspectionError || inspection.branchHead !== expectedHead || inspection.worktreeHead !== expectedHead) {
    // Keep the seal for completion guard, but do not launch a deletion worker.
    const reason = inspection.inspectionError || (inspection.dirty ? 'uncommitted-worktree' : 'head-changed');
    console.log(`保留开发 worktree 和本地分支；合并结果不包含未提交内容：${entry.path}`);
    return { removed: false, deferred: true, preserved: true, reason, path: entry.path, expectedHead };
  }

  const reconcile = options.reconcilePendingCleanups || reconcilePendingCleanups;
  const sealPredecessors = options.sealSupersededSessions || sealSupersededSessions;
  const supersession = sealPredecessors({ config, mainRoot: mainRepoRoot, branch: featureBranch });
  if (supersession.errors.length > 0) {
    throw new Error(
      `cannot seal superseded worktrees for ${featureBranch}: `
      + supersession.errors.map((item) => `${item.branch}: ${item.error}`).join('; '),
    );
  }

  if (supersession.sealed.length > 0 || supersession.alreadyPending.length > 0) {
    const predecessorResult = reconcile({
      mainRoot: mainRepoRoot,
      config,
      excludeBranch: featureBranch,
      skipWorktreePath: options.currentCwd || process.cwd(),
    });
    const predecessorBranches = new Set([
      ...supersession.sealed,
      ...supersession.alreadyPending,
    ]);
    const predecessorErrors = predecessorResult.errors.filter((item) => predecessorBranches.has(item.branch));
    if (predecessorErrors.length > 0) {
      throw new Error(
        `superseded worktree cleanup requires recovery: `
        + predecessorErrors.map((item) => `${item.branch}: ${item.error}`).join('; '),
      );
    }
    console.log(`\x1b[32m  已级联清理前置阶段 worktree: ${[...predecessorBranches].join(', ')}\x1b[0m`);
  }

  const cwdBefore = options.currentCwd || process.cwd();
  const wasInsideTarget = isSamePath(cwdBefore, entry.path) || isPathInside(entry.path, cwdBefore);
  if (wasInsideTarget) {
    const schedule = options.scheduleDeferredCleanup || (() => {
      const worker = path.resolve(__dirname, '../worktree-tools/deferred-worktree-cleanup.js');
      const child = spawn(process.execPath, [worker, mainRepoRoot, featureBranch, entry.path, '1500', 'observe'], {
        cwd: mainRepoRoot, detached: true, windowsHide: true, stdio: 'ignore',
      });
      child.unref();
    });
    schedule();
    console.log(`\x1b[33m  当前 worktree 已合并，已安排后台安全清理: ${entry.path}\x1b[0m`);
    return { removed: false, deferred: true, sealed: true, path: entry.path, expectedHead };
  }
  // Never attempt to remove the current worktree from a process whose cwd is
  // still inside it. This also makes the failure mode explicit for callers
  // that invoke /qa merge from a linked worktree on Windows.
  console.log(`\x1b[36m安全清理 worktree: ${entry.path}\x1b[0m`);
  const result = reconcile({ mainRoot: mainRepoRoot, config, branch: featureBranch });
  if (!result.completed.includes(featureBranch)) {
    const reason = result.errors.map((item) => item.error).join('; ') || 'durable cleanup remains pending';
    throw new Error(`worktree cleanup did not converge for ${featureBranch}: ${reason}`);
  }
  console.log(
    `\x1b[32m  Worktree 已通过封印校验并安全清理\x1b[0m`
  );
  if (wasInsideTarget) {
    console.log(`\x1b[36m  当前进程已切换到主仓库: ${mainRepoRoot}\x1b[0m`);
  }
  return { removed: true, deferred: false, sealed: true, path: entry.path, expectedHead };
}

function normalizePathKey(input) {
  const resolved = path.resolve(input);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function hasManagedGitMarker(candidate, mainRepoRoot) {
  const markerPath = path.join(candidate, '.git');
  let stat;
  try {
    stat = fs.lstatSync(markerPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  const match = fs.readFileSync(markerPath, 'utf8').match(/^gitdir:\s*(.+)$/mu);
  if (!match) return false;
  const gitDir = path.isAbsolute(match[1].trim())
    ? path.resolve(match[1].trim())
    : path.resolve(candidate, match[1].trim());
  return isPathInside(path.join(mainRepoRoot, '.git', 'worktrees'), gitDir);
}

function isEmptyRealDirectory(candidate) {
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
  return stat.isDirectory() && !stat.isSymbolicLink() && fs.readdirSync(candidate).length === 0;
}

function cleanupOrphanWorktreeDirs(mainRepoRoot, opts = {}) {
  const removed = [];
  const skipped = [];
  const loadCfg = opts.loadConfig || loadConfig;
  const readSess = opts.readSessions || readSessions;
  const runListPorcelain = opts.runListPorcelain || (() => spawnSync(
    'git',
    ['worktree', 'list', '--porcelain'],
    { cwd: mainRepoRoot, encoding: 'utf8', stdio: 'pipe' }
  ));

  let config;
  try {
    config = opts.config || loadCfg({ repoRoot: mainRepoRoot });
  } catch (error) {
    return { removed, skipped: [{ reason: 'config-failed', error: error.message }] };
  }
  const worktreesDir = opts.worktreesRoot
    || resolveContainerPath(config, mainRepoRoot, 'worktrees');

  let rootStat;
  try {
    rootStat = fs.lstatSync(worktreesDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { removed, skipped };
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { removed, skipped: [{ path: worktreesDir, reason: 'unsafe-worktrees-root' }] };
  }

  const listResult = runListPorcelain();
  if (listResult.error || listResult.status !== 0) {
    return {
      removed,
      skipped: [{
        reason: 'git-list-failed',
        error: listResult.error
          ? listResult.error.message
          : (listResult.stderr || `exit ${listResult.status}`).trim(),
      }],
    };
  }
  const validPaths = new Set(
    parseWorktreePorcelain(listResult.stdout || '').map((entry) => normalizePathKey(entry.path))
  );

  let sessions;
  try {
    sessions = readSess(config, mainRepoRoot) || [];
  } catch (error) {
    return { removed, skipped: [{ reason: 'session-list-failed', error: error.message }] };
  }
  const managedPaths = new Set(
    sessions
      .filter((session) => session && typeof session.worktree === 'string')
      .map((session) => normalizePathKey(session.worktree))
  );

  for (const name of fs.readdirSync(worktreesDir)) {
    const candidate = path.join(worktreesDir, name);
    const key = normalizePathKey(candidate);
    if (validPaths.has(key)) continue;

    const hasSession = managedPaths.has(key);
    let hasGitMarker = false;
    try {
      hasGitMarker = hasManagedGitMarker(candidate, mainRepoRoot);
    } catch (error) {
      skipped.push({ path: candidate, reason: 'provenance-check-failed', error: error.message });
      continue;
    }
    // On Windows, a shell whose current directory is the worktree can make the
    // final rmdir fail with EBUSY after the contents (including .git) were
    // already removed. The session is durable provenance for that exact path;
    // an empty, real directory therefore remains safe to reclaim on the next
    // cleanup pass without broadening removal to unknown user directories.
    const isSessionOwnedEmptyDirectory = hasSession && isEmptyRealDirectory(candidate);
    if (!hasGitMarker && !isSessionOwnedEmptyDirectory) {
      skipped.push({
        path: candidate,
        reason: hasSession ? 'session-without-git-marker' : 'unmanaged',
      });
      continue;
    }

    safeRemoveTreeNoFollow(candidate, { allowedRoot: worktreesDir });
    removed.push(candidate);
  }

  if (removed.length > 0) {
    // These candidates were absent from Git's registry, so no global prune is
    // needed. Avoid touching metadata for unrelated worktrees.
    console.log('\x1b[32m  已安全清理有来源记录的孤儿 worktree 目录:\x1b[0m');
    removed.forEach((item) => console.log(`    - ${item}`));
  }
  if (skipped.some((item) => item.reason === 'unmanaged')) {
    console.log('\x1b[33m  已跳过无托管来源的未知 worktree 目录\x1b[0m');
  }

  return { removed, skipped };
}

function cleanupOrphanSessions(mainRepoRoot, opts = {}) {
  const loadCfg = opts.loadConfig || loadConfig;
  const readSess = opts.readSessions || readSessions;
  const removeSess = opts.removeSession || removeSession;
  const runListPorcelain = opts.runListPorcelain || (() => spawnSync(
    'git',
    ['worktree', 'list', '--porcelain'],
    { cwd: mainRepoRoot, encoding: 'utf8', stdio: 'pipe' }
  ));

  let config;
  try {
    config = loadCfg({ repoRoot: mainRepoRoot });
  } catch {
    return [];
  }

  const result = runListPorcelain();
  if (!result || result.error || result.status !== 0) return [];
  const validPaths = new Set(
    parseWorktreePorcelain(result.stdout || '').map((entry) => normalizePathKey(entry.path))
  );

  let sessions;
  try {
    sessions = readSess(config, mainRepoRoot);
  } catch {
    return [];
  }

  const removed = [];
  for (const sess of sessions) {
    if (!sess || !sess.branch) continue;
    if (sess.worktree && validPaths.has(normalizePathKey(sess.worktree))) continue;
    try {
      removeSess(config, mainRepoRoot, sess.branch);
      removed.push(sess.branch);
    } catch (err) {
      console.log(`\x1b[33m  Session 清理跳过（${sess.branch}: ${err.message}）\x1b[0m`);
    }
  }

  if (removed.length > 0) {
    console.log('\x1b[32m  已清理孤儿 worktree-session:\x1b[0m');
    removed.forEach((branch) => console.log(`    - ${branch}`));
  }

  return removed;
}

function ensurePrimaryWorkspaceOnMain(mainWorkspacePath, baseBranch = 'main') {
  try {
    const current = runGit(['branch', '--show-current'], {
      capture: true,
      cwd: mainWorkspacePath,
    }).trim();
    if (current !== baseBranch) {
      runGit(['switch', baseBranch], { cwd: mainWorkspacePath });
    }
  } catch (err) {
    console.log(`\x1b[33m  回到 ${baseBranch} 失败（${err.message}）\x1b[0m`);
  }
}

function printCleanupSummary(mainRepoRoot, baseBranch = 'main') {
  const branchResult = spawnSync(
    'git',
    ['branch', '--list', 'feature/*', 'fix/*'],
    { cwd: mainRepoRoot, encoding: 'utf8', stdio: 'pipe' }
  );
  const branches = (branchResult.stdout || '')
    .split('\n')
    .map((item) => item.trim().replace(/^\*\s*/, ''))
    .filter(Boolean);

  const worktreeResult = spawnSync(
    'git',
    ['worktree', 'list', '--porcelain'],
    { cwd: mainRepoRoot, encoding: 'utf8', stdio: 'pipe' }
  );
  const worktreeCount = (worktreeResult.stdout || '')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .length;

  const stashResult = spawnSync(
    'git',
    ['stash', 'list'],
    { cwd: mainRepoRoot, encoding: 'utf8', stdio: 'pipe' }
  );
  const stashCount = (stashResult.stdout || '')
    .split('\n')
    .filter(Boolean)
    .length;

  console.log('');
  console.log('\x1b[36m仓库清理摘要:\x1b[0m');
  console.log(`  当前主分支: ${baseBranch}`);
  console.log(`  剩余本地 feature/fix 分支: ${branches.length}`);
  console.log(`  剩余 worktree 数量: ${worktreeCount}`);
  console.log(`  stash 数量: ${stashCount}`);
}

// ==================== 版本管理（从 tdd-push.js 迁移） ====================

function bumpPatchVersion(version) {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    throw new Error(`当前版本 "${version}" 不是三段数字格式，无法自动递增。`);
  }
  const [major, minor, patch] = match.slice(1).map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

function normalizeConfiguredReleasePath(relPath) {
  if (!relPath || typeof relPath !== 'string') {
    throw new Error('release.versionSyncFiles entry 缺少 path');
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`release.versionSyncFiles path 必须是相对路径: ${relPath}`);
  }
  const normalized = path.normalize(relPath);
  if (normalized === '..' || normalized.startsWith(`..${path.sep}`)) {
    throw new Error(`release.versionSyncFiles path 不能指向仓库外: ${relPath}`);
  }
  return normalized;
}

function setJsonField(obj, field, value, relPath) {
  const segments = String(field || 'version').split('.').filter(Boolean);
  if (segments.length === 0) {
    throw new Error(`release.versionSyncFiles JSON field 无效: ${relPath}`);
  }
  let target = obj;
  for (const segment of segments.slice(0, -1)) {
    if (!target[segment] || typeof target[segment] !== 'object' || Array.isArray(target[segment])) {
      target[segment] = {};
    }
    target = target[segment];
  }
  const last = segments[segments.length - 1];
  if (target[last] === value) return false;
  target[last] = value;
  return true;
}

function syncJsonReleaseVersion(mainWorkspacePath, entry, version) {
  const relPath = normalizeConfiguredReleasePath(entry.path);
  const fullPath = path.join(mainWorkspacePath, relPath);
  const obj = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  if (!setJsonField(obj, entry.field || 'version', version, relPath)) return '';
  fs.writeFileSync(fullPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  return relPath;
}

function syncCargoPackageReleaseVersion(mainWorkspacePath, entry, version) {
  const relPath = normalizeConfiguredReleasePath(entry.path);
  const fullPath = path.join(mainWorkspacePath, relPath);
  const text = fs.readFileSync(fullPath, 'utf8');
  const re = /^(\s*version\s*=\s*)"([^"]+)"/m;
  const match = text.match(re);
  if (!match) {
    throw new Error(`release.versionSyncFiles 未在 ${relPath} 找到 [package] version`);
  }
  if (match[2] === version) return '';
  fs.writeFileSync(fullPath, text.replace(re, `$1"${version}"`), 'utf8');
  return relPath;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function syncCargoLockPackageReleaseVersion(mainWorkspacePath, entry, version) {
  const relPath = normalizeConfiguredReleasePath(entry.path);
  const packageName = entry.package;
  if (!packageName || typeof packageName !== 'string') {
    throw new Error(`release.versionSyncFiles cargo-lock-package 缺少 package: ${relPath}`);
  }
  const fullPath = path.join(mainWorkspacePath, relPath);
  const text = fs.readFileSync(fullPath, 'utf8');
  const lineBreak = '\\r?\\n';
  const re = new RegExp(
    `(\\[\\[package\\]\\]${lineBreak}name = "${escapeRegExp(packageName)}"${lineBreak}(?:source = "[^"]+"${lineBreak})?version = )"([^"]+)"`,
    'm'
  );
  const match = text.match(re);
  if (!match) {
    throw new Error(`release.versionSyncFiles 未在 ${relPath} 找到 [[package]] name="${packageName}"`);
  }
  if (match[2] === version) return '';
  fs.writeFileSync(fullPath, text.replace(re, `$1"${version}"`), 'utf8');
  return relPath;
}

function syncConfiguredVersionFiles(mainWorkspacePath, versionSyncFiles, version) {
  if (!version || !Array.isArray(versionSyncFiles) || versionSyncFiles.length === 0) {
    return [];
  }
  const releaseFiles = [];
  for (const entry of versionSyncFiles) {
    const format = entry && entry.format;
    const configuredPath = normalizeConfiguredReleasePath(entry && entry.path);
    let relPath = '';
    if (format === 'json') {
      relPath = syncJsonReleaseVersion(mainWorkspacePath, entry, version);
    } else if (format === 'cargo-package') {
      relPath = syncCargoPackageReleaseVersion(mainWorkspacePath, entry, version);
    } else if (format === 'cargo-lock-package') {
      relPath = syncCargoLockPackageReleaseVersion(mainWorkspacePath, entry, version);
    } else {
      throw new Error(`release.versionSyncFiles format 不支持: ${format || '(empty)'}`);
    }
    // Stage every configured version file, even when another process (for
    // example a running Cargo watcher) synchronized it before this function
    // performed its own write. Otherwise that already-correct dirty file is
    // omitted from the release commit and leaves main unclean.
    releaseFiles.push(relPath || configuredPath);
  }
  return releaseFiles;
}

function stageConfiguredVersionFiles(
  mainWorkspacePath,
  versionSyncFiles,
  version,
  { beforeStage } = {}
) {
  if (!version || !Array.isArray(versionSyncFiles) || versionSyncFiles.length === 0) {
    return [];
  }

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const releaseFiles = syncConfiguredVersionFiles(
      mainWorkspacePath,
      versionSyncFiles,
      version
    );
    const expected = new Map(
      releaseFiles.map((relPath) => [
        relPath,
        fs.readFileSync(path.join(mainWorkspacePath, relPath), 'utf8'),
      ])
    );
    if (typeof beforeStage === 'function') beforeStage(attempt, releaseFiles);
    runGit(['add', ...releaseFiles], { cwd: mainWorkspacePath });

    const stagedMatches = releaseFiles.every((relPath) => {
      const indexPath = relPath.split(path.sep).join('/');
      const staged = runGit(['show', `:${indexPath}`], {
        cwd: mainWorkspacePath,
        capture: true,
      });
      return staged === expected.get(relPath);
    });
    if (stagedMatches) return releaseFiles;
  }

  throw new Error(
    'release.versionSyncFiles 在提交前持续被其他进程改写，无法建立一致的 Git index 快照'
  );
}

function insertChangelogEntry(mainRepoRoot, targetVersion, note, changelogFile = 'CHANGELOG.md') {
  const changelogPath = path.join(mainRepoRoot, changelogFile);
  const raw = fs.readFileSync(changelogPath, 'utf8');
  const today = new Date().toISOString().slice(0, 10);
  const sanitizedNote = note || `发布版本 v${targetVersion}`;
  const entry = `## [v${targetVersion}] - ${today}\n\n### 更新\n- ${sanitizedNote}\n\n---\n\n`;

  const marker = raw.indexOf('\n## [');
  if (marker === -1) {
    const trimmed = raw.trimEnd();
    fs.writeFileSync(changelogPath, `${trimmed}\n\n${entry}`, 'utf8');
    return;
  }

  const prefix = raw.slice(0, marker).trimEnd();
  const suffix = raw.slice(marker);
  const payload = `${prefix}\n\n${entry}${suffix}`;
  fs.writeFileSync(changelogPath, payload, 'utf8');
}

async function getPrTitle(prNumber, { backend = getGitHubBackend() } = {}) {
  if (backend.mode === 'api') {
    const pr = await backend.apiRequest(
      'GET',
      repoApiPath(backend, `/pulls/${prNumber}`),
      { token: backend.token }
    );
    return pr && pr.title ? pr.title : null;
  }

  const result = runGh(['pr', 'view', String(prNumber), '--json', 'title', '--jq', '.title']);
  if (result.status === 0 && result.stdout.trim()) {
    return result.stdout.trim();
  }
  return null;
}

function commitReleaseAndTag(
  mainRepoRoot,
  version,
  note,
  files,
  createTag,
  tagPrefix,
  versionSyncFiles = []
) {
  runGit(['add', ...files], {
    cwd: mainRepoRoot,
  });
  // A running Cargo watcher can rewrite Cargo.lock between version sync and
  // `git add`, even reverting it briefly to the previous package version.
  // Re-synchronize at the commit boundary and verify the exact staged bytes;
  // once the index matches, later watcher writes cannot corrupt this commit.
  stageConfiguredVersionFiles(mainRepoRoot, versionSyncFiles, version);
  // release/state files (package.json#version and CHANGELOG) are non-source —
  // pre-commit typecheck/lint is not applicable, and requiring main-repo node_modules
  // just to satisfy that hook costs ~5min on first qa:merge per worktree-first session.
  runGit(['commit', '--no-verify', '-m', version ? `chore(release): ${tagPrefix}${version}` : 'chore(qa): update merge state'], {
    cwd: mainRepoRoot,
  });
  if (createTag && version) {
    runGit(['tag', '-a', `${tagPrefix}${version}`, '-m', note || `Release ${tagPrefix}${version}`], {
      cwd: mainRepoRoot,
    });
  }
}

function pushMainAndTag(mainRepoRoot, tagName = '', baseBranch = 'main') {
  runGit(buildBasePushArgs(baseBranch), { cwd: mainRepoRoot });
  if (tagName) runGit(['push', 'origin', tagName], { cwd: mainRepoRoot });
}

function verifyRemoteBase(mainWorkspacePath, baseBranch = 'main') {
  runGit([
    'fetch', '--prune', 'origin',
    `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
  ], { cwd: mainWorkspacePath });
  const localSha = runGit(['rev-parse', '--verify', 'HEAD^{commit}'], {
    capture: true,
    cwd: mainWorkspacePath,
  }).trim().toLowerCase();
  const remoteSha = runGit([
    'rev-parse', '--verify', `refs/remotes/origin/${baseBranch}^{commit}`,
  ], { capture: true, cwd: mainWorkspacePath }).trim().toLowerCase();
  if (localSha !== remoteSha) {
    throw new Error(
      `configured base verification failed: local ${baseBranch}=${localSha}, origin/${baseBranch}=${remoteSha}`,
    );
  }
  return { localSha, remoteSha };
}

// ==================== 摘要输出 ====================

function getResumableBranches(mergedBranch, mainRepoRoot) {
  const branchResult = spawnSync(
    'git', ['branch', '--list', 'feature/*', 'fix/*'],
    { cwd: mainRepoRoot, encoding: 'utf8', stdio: 'pipe' }
  );
  const branches = (branchResult.stdout || '')
    .split('\n')
    .map(b => b.trim().replace(/^\*\s*/, ''))
    .filter(b => b && b !== mergedBranch);

  const stashResult = spawnSync(
    'git', ['stash', 'list', '--format=%gd: %s'],
    { cwd: mainRepoRoot, encoding: 'utf8', stdio: 'pipe' }
  );
  const stashes = (stashResult.stdout || '')
    .split('\n')
    .filter(s => s.trim());

  return { branches, stashes };
}

function printSummary(
  pr,
  featureBranch,
  commitHash,
  strategy,
  version,
  mainRepoRoot,
  cleanupResult = {},
  baseBranch = 'main',
) {
  console.log('');
  console.log('\x1b[32m' + '='.repeat(60) + '\x1b[0m');
  console.log(cleanupResult.deferred
    ? '\x1b[33m/qa merge 已合并，生命周期清理待收敛\x1b[0m'
    : '\x1b[32m/qa merge 完成\x1b[0m');
  console.log('\x1b[32m' + '='.repeat(60) + '\x1b[0m');
  console.log(`  PR:     #${pr.number} ${pr.title}`);
  console.log(`  分支:   ${featureBranch} → ${baseBranch}`);

  let finalBranch;
  try {
    finalBranch = runGit(['branch', '--show-current'], {
      capture: true,
      cwd: mainRepoRoot,
    }).trim();
  } catch {
    finalBranch = '';
  }
  if (finalBranch === baseBranch) {
    console.log(`  当前:   \x1b[32m✓ 已回到 ${baseBranch} 分支\x1b[0m`);
  } else {
    console.log(
      `  当前:   \x1b[33m⚠ 当前分支: ${finalBranch || '未知'}（请手动执行 git switch ${baseBranch}）\x1b[0m`
    );
  }

  console.log(
    `  策略:   ${formatMergeStrategyLabel(strategy)}`
  );
  console.log(`  提交:   ${commitHash}`);
  console.log('MERGE_STATUS=MERGED');
  console.log(`CLEANUP_STATUS=${cleanupResult.preserved ? 'PRESERVED' : cleanupResult.deferred ? 'PENDING' : 'COMPLETE'}`);
  if (version) {
    console.log(`  版本:   v${version}`);
  }
  console.log('');
  console.log('\x1b[33m下一步:\x1b[0m');
  console.log(cleanupResult.preserved
    ? '  本地内容已保留；处理这些内容后再运行 completion guard，当前不宣称生命周期清理完成。'
    : cleanupResult.deferred
    ? [
      `  已合并；当前 worktree 的清理已交给后台补偿器（目录：${cleanupResult.path || '当前 worktree'}）。`,
      `  1) 离开该目录：cd ${mainRepoRoot}（主 worktree，分支 ${baseBranch}）`,
      '  2) 确认收敛：pnpm agent -- worktree audit；仍有待清理项时执行 pnpm agent -- worktree audit --apply',
      '  3) 主干门禁：pnpm agent -- finish；如检测到新提交，按 --recover-as 指引恢复。',
    ].join('\n')
    : '  激活 OPS 专家执行部署（[[ACTIVATE: OPS]] → /ship <env>）');
  if (cleanupResult.deferred && !cleanupResult.preserved) {
    console.log(`NEXT_ACTION=cd ${mainRepoRoot} && pnpm agent -- worktree audit --apply && pnpm agent -- finish`);
  }
  console.log('\x1b[32m' + '='.repeat(60) + '\x1b[0m');

  const { branches, stashes } = getResumableBranches(featureBranch, mainRepoRoot);
  if (branches.length > 0 || stashes.length > 0) {
    console.log('');
    console.log('\x1b[33m未完成的开发任务:\x1b[0m');
    branches.forEach(b => {
      console.log(`  \x1b[36m${b}\x1b[0m  →  /tdd resume ${b}`);
    });
    stashes.forEach(s => {
      console.log(`  \x1b[35m${s}\x1b[0m`);
    });
    if (branches.length === 1 && stashes.length === 0) {
      console.log('');
      console.log(`\x1b[32m建议继续: /tdd resume ${branches[0]}\x1b[0m`);
    }
  }
}

// ==================== 主流程 ====================

async function mergeLocalDelivery({ config, args, mainRepoRoot, mainWorkspacePath, baseBranch, authority }) {
  const branch = getCurrentBranch();
  if (!branch || branch === baseBranch) throw new Error('Local QA merge requires a feature worktree');
  const releaseConfig = config.release || {};
  if (args.bumpVersion || args.createTag || releaseConfig.updateChangelog ||
      (releaseConfig.bumpVersion && !args.noVersionBump) || (releaseConfig.createTag && !args.noTag)) {
    throw new Error('Local QA merge fast-forwards the verified commit; run versioning and tagging as separate release steps');
  }
  const lockDir = resolveRuntimePath(config, mainRepoRoot, config.worktree?.lockDir, 'agent-locks');
  const release = acquireLock(lockDir, 'local-qa-merge', 30000);
  try {
    checkMergeWorktrees(repoRoot, mainWorkspacePath);
    const read = (args) => runGit(args, { cwd: mainWorkspacePath, capture: true }).trim();
    if (read(['branch', '--show-current']) !== baseBranch) throw new Error('Configured base must be checked out for local QA merge');
    const receipt = readQaVerificationReceipt(config, mainRepoRoot, repoRoot);
    const baseSha = read(['rev-parse', '--verify', 'HEAD^{commit}']);
    const headSha = read(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
    // A previous merge may have fast-forwarded successfully before cleanup.
    const alreadyMerged = receipt && baseSha === headSha && headSha === receipt.head_sha;
    validateQaVerificationReceipt(receipt, {
      local: true, baseBranch, branch, baseSha: alreadyMerged ? receipt.base_sha : baseSha, headSha,
    });
    read(['merge-base', '--is-ancestor', receipt.base_sha, headSha]);
    if (!alreadyMerged && !runPreMergeChecks({ config, scope: args.scope, cwd: repoRoot, baseSha, headSha })) {
      throw new Error('Local pre-merge checks failed');
    }
    if (args.dryRun) {
      console.log('STATUS=DRY_RUN');
      return;
    }
    const delivery = authority === undefined ? null : require('../shared/delivery-ledger').beginDelivery(
      authority, 'merge', repoRoot, branch, baseBranch, args => runGit(args, { capture: true }).trim(), 'local');
    const forward = () => {
      checkMergeWorktrees(repoRoot, mainWorkspacePath);
      if (read(['rev-parse', 'HEAD']) !== receipt.base_sha) throw new Error('Base changed after QA');
      runGit(['merge', '--ff-only', headSha], { cwd: mainWorkspacePath });
    };
    if (delivery) {
      if (delivery.binding.head !== headSha) throw Error('DELIVERY_DRIFT local head');
      await require('./qa-recovery').localForward(delivery.journal,
        { ...delivery.binding, base: receipt.base_sha, git: read, forward });
      delivery.journal.permission();
    } else if (!alreadyMerged) forward();
    if (read(['rev-parse', 'HEAD']) !== headSha) throw new Error('Local merge verification failed');
    const cleanup = cleanupWorktree(branch, mainRepoRoot, { expectedHead: headSha });
    if (!cleanup.deferred) removeSession(config, mainRepoRoot, branch);
    removeQaVerificationReceipt(config, mainRepoRoot, repoRoot);
    console.log(`MERGE_STATUS=MERGED\nMAIN_COMMIT=${headSha}\nPUSH_STATUS=LOCAL_ONLY`);
    console.log(`CLEANUP_STATUS=${cleanup.preserved ? 'PRESERVED' : cleanup.deferred ? 'PENDING' : 'COMPLETE'}`);
  } finally {
    release();
  }
}

async function main(authority) {
  if (!require('../shared/autonomy-policy').guardExecution('merge', authority, repoRoot)) return;
  try {
    const args = parseArgs(process.argv.slice(2));

    // Step 1: 检测主仓库根路径 + worktree 环境
    const mainRepoRoot = getMainRepoRoot();
    const _gitCdResult = spawnSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: process.cwd(), encoding: 'utf8', stdio: 'pipe',
    });
    const isInWorktree = _gitCdResult.status === 0 &&
      path.isAbsolute(_gitCdResult.stdout.trim());
    if (isInWorktree) {
      console.log(`\x1b[36m检测到 worktree 环境，主仓库：${mainRepoRoot}\x1b[0m`);
    }
    const config = loadConfig({ repoRoot });
    const baseBranch = config.baseBranch || 'main';
    const mainWorkspacePath = resolveMainWorkspacePath(mainRepoRoot, baseBranch);
    if (authority !== undefined) {
      require('./qa-delivery-evidence').requireMergeProof({
        repoRoot, mainRoot: mainRepoRoot, config, expectedTask: authority.taskId,
      });
    }
    if (path.resolve(mainWorkspacePath) !== path.resolve(process.cwd())) {
      console.log(`\x1b[36m${baseBranch} 当前位于独立 worktree：${mainWorkspacePath}\x1b[0m`);
    }

    if (config.git?.mode === 'local') {
      return await mergeLocalDelivery({ config, args, mainRepoRoot, mainWorkspacePath, baseBranch, authority });
    }

    // Step 2: 加载 GH_TOKEN
    loadProjectGitHubToken({ repoRoot });

    // Step 3: 确定 GitHub 后端（令牌优先使用 REST API）
    ensureGhAvailable();

    // Step 4: 主干写入与开发目录隔离；开发目录可有本地未提交内容。
    // 后续步骤在主 repo 只执行纯 git 操作（fetch/ff-only/merge --squash/commit/push），
    // 而 release commit 已通过 --no-verify 显式豁免 pre-commit hook，
    // 因此 main 工作区不需要 node_modules 即可完成 qa:merge 全流程。
    const mergeWorkspaceState = checkMergeWorktrees(repoRoot, mainWorkspacePath);
    if (mergeWorkspaceState.featureDirty) {
      console.log('开发 worktree 存在本地内容：仅合并 QA 回执绑定的提交，不暂存、不 stash、不删除这些内容。');
    }

    // Step 5: 验证当前分支
    const currentBranch = getCurrentBranch();
    if (isMainBranch(currentBranch, baseBranch)) {
      throw new Error(
        `当前在主干分支 (${currentBranch})，/qa merge 只能在 feature/fix 分支上执行。\n\n` +
        `  只读排查不需要 merge；如需修改 tracked 文件，请先执行 pnpm run worktree:new 创建/恢复 worktree。\n` +
        `  /tdd new-branch 仅用于用户明确指定的单槽轻量模式；默认 branch 由 worktree 底层自动创建。`
      );
    }

    // Step 6: 查找 open PR；没有时检查是否为“远端已合并、本地收尾中断”的可恢复状态。
    let pr = await findOpenPR(currentBranch);
    let qaReceipt;
    let resumedMerge = false;
    if (!pr) {
      qaReceipt = readQaVerificationReceipt(config, mainRepoRoot, repoRoot);
      const mergedPr = qaReceipt
        ? await findMergedPullRequest(currentBranch, { headSha: qaReceipt.head_sha, baseBranch })
        : null;
      if (!mergedPr) {
        throw new Error(
          `当前分支 (${currentBranch}) 没有 open PR。\n` +
          '请先执行 /tdd push 创建 PR，或检查 PR 是否已被合并/关闭。'
        );
      }
      validateMergedPrReceipt(qaReceipt, mergedPr, { baseBranch, branch: currentBranch });
      pr = mergedPr;
      resumedMerge = true;
      console.log(`\x1b[33mPR #${pr.number} 已在 QA 回执 HEAD_SHA=${qaReceipt.head_sha} 合并，恢复本地收尾。\x1b[0m`);
      console.log(`  URL: ${pr.url}`);
      console.log(describeReceiptBusiness(qaReceipt));
    } else {
      console.log(`\x1b[32m找到 PR #${pr.number}: ${pr.title}\x1b[0m`);
      console.log(`  URL: ${pr.url}`);

      // Step 7-8: 刷新远端引用、重查 PR，并验证本地 QA 双 SHA 回执。
      const remoteRefs = fetchRemoteRefs(baseBranch, currentBranch, { cwd: repoRoot });
      const refreshedPr = await findOpenPR(currentBranch);
      if (!refreshedPr || refreshedPr.number !== pr.number) {
        throw new Error(`PR #${pr.number} changed or closed while refreshing remote refs; rerun qa verify.`);
      }
      pr = refreshedPr;
      qaReceipt = readQaVerificationReceipt(config, mainRepoRoot, repoRoot);
      validateQaVerificationReceipt(qaReceipt, {
        baseBranch,
        branch: currentBranch,
        baseSha: remoteRefs.baseSha,
        headSha: remoteRefs.headSha,
        prBaseRef: pr.baseRefName,
        prBaseSha: pr.baseRefOid,
        prHeadRef: pr.headRefName,
        prHeadSha: pr.headRefOid,
      });
      console.log(`\x1b[32mQA 回执有效：BASE_SHA=${qaReceipt.base_sha} HEAD_SHA=${qaReceipt.head_sha}\x1b[0m`);
      console.log(describeReceiptBusiness(qaReceipt));
    }

    if (!args.dryRun && !resumedMerge && pr.mergeable === 'CONFLICTING') {
      throw new Error(
        `PR #${pr.number} 存在合并冲突。请同步 ${baseBranch}、解决冲突、重新 push 并再次执行 qa verify。`
      );
    }

    // Step 9: 运行发布门禁检查
    const skipBusinessQaChecks = config.template && config.template.role === 'source';
    if (resumedMerge) {
      console.log('\x1b[36m跳过发布门禁检查（PR 已合并，仅恢复本地收尾）\x1b[0m');
    } else if (!skipBusinessQaChecks) {
      const checksPassed = runPreMergeChecks({ config, scope: args.scope, cwd: repoRoot, baseSha: qaReceipt.base_sha, headSha: qaReceipt.head_sha });
      if (!checksPassed) {
        throw new Error(
          '发布门禁检查未通过（存在 P0 阻塞缺陷或 NFR 未达标）。\n' +
          '请先修复阻塞问题，重新执行 qa verify 后再重试。'
        );
      }
      console.log('\x1b[32m发布门禁检查通过\x1b[0m');
    } else {
      console.log('\x1b[33m跳过发布门禁检查 (模板源仓库跳过业务 QA 门禁)\x1b[0m');
    }

    // 多机协作：合并前只读断言本机仍是该任务的远端持有者（不刷新心跳、不写远端）。
    // task.remote 关闭时不访问远端；PR 已合并的恢复收尾不再拦截。
    if (!resumedMerge || authority !== undefined) {
      const { runtimeContext } = require('../agent-runner/agent-task');
      const { enforceRemoteClaim, formatRemoteLines, remoteNextAction } = require('../agent-runner/task-remote');
      const remoteClaim = enforceRemoteClaim({ context: runtimeContext(repoRoot), autonomous: authority !== undefined, taskId: authority?.taskId });
      const remoteLines = formatRemoteLines(remoteClaim);
      if (remoteClaim.blocked) {
        console.log('STATUS=BLOCKED');
        remoteLines.forEach((line) => console.log(line));
        // 阻断时给出唯一可执行的下一动作，不提示任何绕过门禁的合并方式。
        console.log(`NEXT_ACTION=${remoteNextAction(remoteClaim)}`);
        throw new Error(`任务远端登记门禁阻断（${remoteClaim.status}）：${remoteClaim.detail || '本机不是该任务的远端持有者'}`);
      }
      remoteLines.forEach((line) => console.log(line));
    }

    const scopeLabel = args.scope === 'project' ? 'project（项目模式）' : 'session（会话模式）';
    console.log(`\x1b[36m/qa merge 作用域：${scopeLabel}。本次仅处理当前分支对应的 PR。\x1b[0m`);

    // Step 10: Dry run
    if (args.dryRun) {
      console.log('');
      console.log('\x1b[33m[DRY RUN] 将执行以下操作:\x1b[0m');
      console.log(`  0. 复核 ${baseBranch}=${qaReceipt.base_sha} 与 ${currentBranch}=${qaReceipt.head_sha}`);
      console.log(`  1. squash merge PR #${pr.number} (${currentBranch}) → ${baseBranch}`);
      console.log(`  2. 同步本地 ${baseBranch}`);
      console.log('  3. 版本递增 + CHANGELOG + tag');
      console.log(`  4. 普通非强制 push ${baseBranch} + tag`);
      console.log('  5. 重新 fetch 并验证本地/远端 SHA 一致');
      console.log(`  6. 清理可安全回收的 worktree 与分支；有本地内容时保留 ${currentBranch}`);
      console.log('\x1b[33m[DRY RUN] 未执行任何操作\x1b[0m');
      return;
    }

    // Step 11-12: 执行合并（双策略 + 防竞态）
    let strategy;
    let localCommitMsg = '';
    let mainSyncError = null;
    const syncMainAfterMerge = () => {
      try {
        syncLocalMain(mainWorkspacePath, baseBranch);
      } catch (error) {
        // Remote merge is already durable. Do not strand the linked worktree
        // merely because a transient fetch/TLS error prevents local sync.
        mainSyncError = error;
        console.warn(`\x1b[33m主仓库同步延后：${error.message}\x1b[0m`);
      }
    };
    const mainGit = command => runGit(command, { capture: true, cwd: mainWorkspacePath }).trim();
    const delivery = authority === undefined ? null : require('../shared/delivery-ledger').beginDelivery(
      authority, 'merge', repoRoot, currentBranch, baseBranch, args => runGit(args, { capture: true }).trim(), 'remote');
    let confirmed;
    if (delivery) {
      if (getGitHubBackend().mode !== 'api' || delivery.binding.head !== qaReceipt.head_sha
          || mainGit(['branch','--show-current']) !== baseBranch) throw Error('DELIVERY_DRIFT merge context');
      const opened = delivery.journal.get('pr');
      if (opened && opened.pr !== pr.number) throw Error('DELIVERY_DRIFT pull request');
      // An uncertain remote merge is never a signal to issue a second,
      // local squash. Recover through the same receipt and PR identity.
      confirmed = await require('./qa-recovery').recoverMerge(delivery.journal, {
        ...delivery.binding, base: qaReceipt.base_sha, pr,
        findMerged: () => findMergedPullRequest(currentBranch, { headSha: qaReceipt.head_sha, baseBranch }),
        findOpen: () => findOpenPR(currentBranch),
        merge: () => tryGhMerge(pr.number, { expectedHeadSha: qaReceipt.head_sha, pr }),
      });
      delivery.journal.permission();
    }
    const ghMerged = Boolean(confirmed) || resumedMerge
      || await tryGhMerge(pr.number, { expectedHeadSha: qaReceipt.head_sha, pr });

    if (ghMerged) {
      strategy = resolveRemoteMergeStrategy(getGitHubBackend());
      syncMainAfterMerge();
    } else {
      // 防竞态：gh 可能超时但实际已完成合并
      const prState = await checkPrState(pr.number);
      if (prState === 'MERGED') {
        console.log('\x1b[32m  检测到 PR 已被合并（远端合并超时但操作成功）\x1b[0m');
        strategy = resolveRemoteMergeStrategy(getGitHubBackend());
        syncMainAfterMerge();
      } else {
        const fallbackRefs = fetchRemoteRefs(baseBranch, currentBranch, { cwd: repoRoot });
        const fallbackPr = await findOpenPR(currentBranch);
        if (!fallbackPr || fallbackPr.number !== pr.number) {
          throw new Error(`PR #${pr.number} changed before local fallback; rerun qa verify.`);
        }
        validateQaVerificationReceipt(qaReceipt, {
          baseBranch,
          branch: currentBranch,
          baseSha: fallbackRefs.baseSha,
          headSha: fallbackRefs.headSha,
          prBaseRef: fallbackPr.baseRefName,
          prBaseSha: fallbackPr.baseRefOid,
          prHeadRef: fallbackPr.headRefName,
          prHeadSha: fallbackPr.headRefOid,
        });
        pr = fallbackPr;
        strategy = 'local';
        localCommitMsg = await localSquashMerge(currentBranch, pr, mainWorkspacePath, {
          baseBranch,
          expectedBaseSha: qaReceipt.base_sha,
          expectedHeadSha: qaReceipt.head_sha,
        });
      }
    }

    if (mainSyncError) {
      throw new Error(
        `PR 已合并但本地 ${baseBranch} 同步失败：${mainSyncError.message}。` +
        '修复后在本 worktree 重新执行 pnpm agent -- qa merge，将按 QA 回执恢复收尾。'
      );
    }

    // Step 15: 可选版本递增 / CHANGELOG / tag
    const releaseConfig = config.release || {};
    const shouldBumpVersion =
      args.bumpVersion || (releaseConfig.bumpVersion === true && !args.noVersionBump);
    const shouldUpdateChangelog = releaseConfig.updateChangelog === true;
    const shouldCreateTag =
      args.createTag || (releaseConfig.createTag === true && !args.noTag);
    const versionFile = releaseConfig.versionFile || 'package.json';
    const changelogFile = releaseConfig.changelogFile || 'CHANGELOG.md';
    const tagPrefix = releaseConfig.tagPrefix || 'v';
    const prepared = delivery?.journal.get('commit')?.target;
    if (delivery) {
      require('./qa-recovery').verifyMergedTree(mainGit, confirmed, delivery.binding.tree);
      const expected = prepared?.sha || confirmed.mergeCommitSha;
      if (mainGit(['rev-parse','HEAD']) !== expected
          || (prepared && (prepared.parent !== confirmed.mergeCommitSha
            || mainGit(['rev-parse','HEAD^']) !== prepared.parent || mainGit(['rev-parse','HEAD^{tree}']) !== prepared.tree))
          || (shouldCreateTag && !shouldBumpVersion)
          || (prepared && Boolean(prepared.tag) !== shouldCreateTag)) throw Error('DELIVERY_DRIFT release');
      if (!prepared && (shouldBumpVersion || shouldUpdateChangelog)) {
        delivery.journal.prepare({ sha: confirmed.mergeCommitSha, tree: delivery.binding.tree, pr: pr.number });
      }
    }
    if (!prepared && resumedMerge && (shouldBumpVersion || shouldUpdateChangelog)) {
      // A resumed merge may only run release steps when base still sits on the
      // PR merge commit; otherwise an earlier attempt may already have released.
      const baseHead = runGit(['rev-parse', 'HEAD'], { capture: true, cwd: mainWorkspacePath }).trim().toLowerCase();
      if (!pr.mergeCommitSha || baseHead !== pr.mergeCommitSha.toLowerCase()) {
        throw new Error(
          `${baseBranch}=${baseHead} 不是 PR #${pr.number} 的合并提交 ${pr.mergeCommitSha || '(unknown)'}；` +
          '无法确认 release 收尾是否已执行，请人工核对后再处理。'
        );
      }
    }
    let newVersion = '';

    // Release note 从 PR 标题提取
    const releaseNote = await getPrTitle(pr.number) || pr.title || 'QA merge';
    const releaseFiles = [];

    if (!prepared && shouldBumpVersion) {
      delivery?.journal.permission();
      const versionFilePath = path.join(mainWorkspacePath, versionFile);
      const pkg = JSON.parse(fs.readFileSync(versionFilePath, 'utf8'));
      const currentVersion = pkg.version;
      newVersion = bumpPatchVersion(currentVersion);
      pkg.version = newVersion;
      fs.writeFileSync(versionFilePath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
      releaseFiles.push(versionFile);
      const syncedVersionFiles = syncConfiguredVersionFiles(
        mainWorkspacePath,
        releaseConfig.versionSyncFiles,
        newVersion
      );
      releaseFiles.push(...syncedVersionFiles.filter((file) => !releaseFiles.includes(file)));
      console.log(`\x1b[32m  版本递增: ${currentVersion} → ${newVersion}\x1b[0m`);
      if (syncedVersionFiles.length > 0) {
        console.log(`\x1b[32m  版本同步文件: ${syncedVersionFiles.join(', ')}\x1b[0m`);
      }
    } else {
      console.log('\x1b[36m  跳过版本递增（release.bumpVersion=false；可用 --bump-version 开启）\x1b[0m');
    }

    if (!prepared && shouldUpdateChangelog) {
      delivery?.journal.permission();
      insertChangelogEntry(mainWorkspacePath, newVersion || 'unversioned', releaseNote, changelogFile);
      releaseFiles.push(changelogFile);
      console.log('\x1b[32m  CHANGELOG.md 已更新\x1b[0m');
    } else {
      console.log('\x1b[36m  跳过 CHANGELOG 更新（release.updateChangelog=false）\x1b[0m');
    }

    const commitHash = getLatestMainCommit(mainWorkspacePath);

    // Step 16: commit + optional tag
    if (releaseFiles.length > 0) {
      delivery?.journal.permission();
      commitReleaseAndTag(
        mainWorkspacePath,
        newVersion,
        releaseNote,
        releaseFiles,
        shouldCreateTag,
        tagPrefix,
        releaseConfig.versionSyncFiles
      );
      console.log(
        shouldCreateTag && newVersion
          ? `\x1b[32m  Release commit + tag ${tagPrefix}${newVersion} 已创建\x1b[0m`
          : '\x1b[32m  Merge state commit 已创建\x1b[0m'
      );
    } else {
      console.log('\x1b[36m  无 release/state 文件需要提交\x1b[0m');
    }

    // Step 17: 先完成所有 base/tag push，再复核远端，最后才清理恢复状态。
    const tagName = prepared?.tag || (shouldCreateTag && newVersion ? tagPrefix + newVersion : '');
    if (delivery) {
      const target = prepared || { sha: mainGit(['rev-parse','HEAD']), tree: mainGit(['rev-parse','HEAD^{tree}']),
        parent: confirmed.mergeCommitSha, tag: tagName };
      if (releaseFiles.length > 0) {
        if (mainGit(['rev-parse','HEAD^']) !== confirmed.mergeCommitSha) throw Error('DELIVERY_DRIFT release parent');
        delivery.journal.prepared(target);
      } else if (!prepared && target.sha !== confirmed.mergeCommitSha) throw Error('DELIVERY_DRIFT main');
      await require('../shared/delivery-refs').publishRefs(delivery.journal, { git: mainGit, target, baseBranch });
    } else pushMainAndTag(mainWorkspacePath, tagName, baseBranch);
    console.log(
      tagName
        ? `\x1b[32m  已推送 ${baseBranch} + tag 到远端\x1b[0m`
        : `\x1b[32m  已推送 ${baseBranch} 到远端\x1b[0m`,
    );
    const verifiedBase = verifyRemoteBase(mainWorkspacePath, baseBranch);
    console.log(`\x1b[32m  远端复核通过：${baseBranch}=${verifiedBase.remoteSha}\x1b[0m`);

    let remoteCleanup;
    if (delivery) {
      await require('../shared/delivery-refs').removeFeature(delivery.journal, {
        ...delivery.binding, git: mainGit,
        remove: () => deleteRemoteFeatureBranch(currentBranch, baseBranch, qaReceipt.head_sha),
      });
      delivery.journal.permission();
      remoteCleanup = { deleted: true };
    } else if (strategy === 'local') {
      remoteCleanup = await closeAndCleanup(currentBranch, pr, localCommitMsg, {
        baseBranch,
        expectedHeadSha: qaReceipt.head_sha,
      });
    } else {
      remoteCleanup = deleteRemoteFeatureBranch(
        currentBranch,
        baseBranch,
        qaReceipt.head_sha,
      );
      if (!isRemoteCleanupAccepted(remoteCleanup)) {
        throw new Error(
          `remote feature branch ${currentBranch} changed after QA or could not be verified; ` +
          'the branch and local recovery state were preserved.',
        );
      }
    }

    // Step 18: 所有远端更新均已验证后，才清理 worktree/session/本地分支。
    const cleanupResult = cleanupWorktree(currentBranch, mainRepoRoot, { expectedHead: qaReceipt.head_sha });
    if (cleanupResult.deferred && !cleanupResult.preserved) {
      console.log(`\x1b[33m  合并已完成；worktree 已封印，切换到 ${baseBranch} 后由 completion guard 收敛。\x1b[0m`);
    }
    if (!cleanupResult.deferred) removeSession(config, mainRepoRoot, currentBranch);

    if (isInWorktree && !delivery) switchVscodeWindow(mainRepoRoot);

    if (!cleanupResult.deferred) {
      const branchDeleteResult = deleteLocalBranch(currentBranch, mainWorkspacePath);
      if (branchDeleteResult.reason === 'failed') {
        throw new Error(`本地分支 ${currentBranch} 删除失败: ${branchDeleteResult.error}`);
      }
      if (localBranchExists(currentBranch, mainWorkspacePath)) {
        throw new Error(`本地分支 ${currentBranch} 仍然存在，拒绝将本次 QA merge 标记为完成。`);
      }
      if (findWorktreePathByBranch(currentBranch, mainRepoRoot)) {
        throw new Error(`worktree for ${currentBranch} 仍然存在，拒绝将本次 QA merge 标记为完成。`);
      }
      if (readSessions(config, mainRepoRoot).some((session) => session.branch === currentBranch)) {
        throw new Error(`session for ${currentBranch} 仍然存在，拒绝将本次 QA merge 标记为完成。`);
      }
    }

    ensurePrimaryWorkspaceOnMain(mainWorkspacePath, baseBranch);
    if (!delivery && !cleanupResult.deferred) {
      cleanupOrphanWorktreeDirs(mainRepoRoot);
      cleanupOrphanSessions(mainRepoRoot);
      const containerCleanup = cleanupContainerStorage({ cwd: mainWorkspacePath, options: { apply: true } });
      console.log(`  容器层清理：已移除 ${containerCleanup.remove.length} 个过期临时/发布产物`);
    }
    removeQaVerificationReceipt(config, mainRepoRoot, repoRoot);

    printSummary(
      pr,
      currentBranch,
      commitHash,
      strategy,
      newVersion,
      mainWorkspacePath,
      cleanupResult,
      baseBranch,
    );
    reportDeferredRemoteBranch(currentBranch, remoteCleanup);
    printCleanupSummary(mainRepoRoot, baseBranch);
  } catch (error) {
    console.error(`\x1b[31m/qa merge 失败: ${error.message}\x1b[0m`);
    if (authority !== undefined) { process.exitCode = 1; return; }
    process.exit(1);
  }
}

if (require.main === module) {
  exitOnHelp('Usage: pnpm agent -- qa merge [--project | --scope <session|project>] [--dry-run]\n\nRe-verify the QA receipt and squash-merge the verified commit into the base branch.');
  main().catch((err) => {
    console.error(`\x1b[31m/qa merge 失败: ${err.message}\x1b[0m`);
    process.exit(1);
  });
}

module.exports = {
  main,
  parseArgs,
  checkMergeWorktrees,
  buildBasePushArgs,
  buildCommitMessage,
  buildFeatureDeleteArgs,
  buildGhMergeArgs,
  deleteRemoteFeatureBranch,
  remoteBranchCleanupStatus,
  fetchRemoteRefs,
  fetchWithRetry,
  findMergedPullRequest,
  findOpenPR,
  findWorktreePathByBranch,
  resolveMainWorkspacePath,
  localSquashMerge,
  syncLocalMain,
  verifyRemoteBase,
  formatGhError,
  formatMergeStrategyLabel,
  printSummary,
  // B1-B6 surface for unit tests:
  shouldSwitchVscodeWindow,
  switchVscodeWindow,
  runPreMergeChecks,
  checkPrState,
  closeAndCleanup,
  closePullRequest,
  createGitHubBackend,
  createGhResult,
  encodeBranchRef,
  getPrTitle,
  normalizePullRequest,
  parseGitHubRepoSlug,
  repoApiPath,
  resolveRemoteMergeStrategy,
  tryGhMerge,
  cleanupWorktree,
  cleanupOrphanWorktreeDirs,
  cleanupOrphanSessions,
  syncConfiguredVersionFiles,
  stageConfiguredVersionFiles,
  validateMergedPrReceipt,
};
