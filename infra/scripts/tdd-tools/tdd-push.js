#!/usr/bin/env node
const path = require('path');
const { spawnSync } = require('child_process');
const { analyzeReviewGate, GATE_RESULT, readRecordedModelReview } = require('./tdd-review-gate');
const {
  assertSessionCanResume,
  getMainRepoRoot,
  writeSession,
} = require('../worktree-tools/worktree-core');
const { loadConfig, resolveRepoRoot } = require('../shared/config');
const {
  buildGitHubGitEnv,
  loadProjectGitHubToken,
  sanitizeGitHubRemoteUrl,
} = require('../shared/github-auth');
const { createGitHubBackend, repoApiPath } = require('../shared/github-api');
const { stripLlmAttribution } = require('../shared/llm-attribution');
const { exitOnHelp } = require('../shared/cli-help');
const { buildProxyEnvironment } = require('../../../tooling/xirang/system-proxy');
const {
  buildAutoCommitBody,
  buildAutoCommitMessage,
  buildPrBody,
  buildPrTitle,
  mergeReviewSectionIntoBody,
  refreshAutoSummaryInBody,
  resolvePrTitle,
} = require('./tdd-push-pr-text');

const repoRoot = resolveRepoRoot({ scriptDir: __dirname });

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
    throw new Error(`git ${args.join(' ')} failed with exit ${result.status}`);
  }

  return result.stdout;
}

/**
 * porcelain 每行前两列是 XY 状态码；只去行尾空白，保留首行开头的空格列。
 */
function parseWorkingTreeStatus(output) {
  return String(output || '').split('\n').map((line) => line.trimEnd()).filter(Boolean);
}

function getWorkingTreeStatusLines() {
  return parseWorkingTreeStatus(runGit(['status', '--porcelain'], { capture: true }));
}

function parseCliArgs(argv) {
  let scope = 'session';
  let dryRun = false;
  let baseBranch = '';
  let committedOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--committed-only') {
      committedOnly = true;
      continue;
    }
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
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--base' && argv[i + 1]) {
      baseBranch = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith('--base=')) {
      baseBranch = arg.split('=')[1];
      continue;
    }
  }

  return {
    scope: scope === 'project' ? 'project' : 'session',
    dryRun,
    baseBranch,
    committedOnly,
  };
}

// ==================== Push ====================

function pushBranch() {
  runGit(['push', 'origin', 'HEAD']);
}

// ==================== PR 自动创建 ====================

/**
 * 执行 gh CLI 命令（使用项目级 GH_TOKEN）
 */
function runGh(args) {
  const result = spawnSync('gh', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: buildProxyEnvironment({ env: process.env, cwd: repoRoot, target: 'https://api.github.com/' }),
    stdio: 'pipe',
  });
  return result;
}

function getCurrentBranch() {
  return runGit(['branch', '--show-current'], { capture: true }).trim();
}

function isMainBranch(branch, baseBranch = 'main') {
  return branch === baseBranch;
}

function autoCommitWorkingTreeIfNeeded(branch, options = {}) {
  if (options.committedOnly) {
    console.log('仅推送已有提交；保留本地索引及未提交内容。');
    return { committed: false, commitMessage: '', changedFiles: 0, retainedWorkingTree: true };
  }
  const statusLines = (options.getWorkingTreeStatusLines || getWorkingTreeStatusLines)();
  if (!statusLines.length) {
    return {
      committed: false,
      commitMessage: '',
      changedFiles: 0,
    };
  }

  const commitMessage = buildAutoCommitMessage(branch);
  if (options.dryRun) {
    console.log('\x1b[33m[DRY RUN] 检测到未提交改动，正式执行时将自动 git add -A 并创建提交。\x1b[0m');
    console.log(`\x1b[33m[DRY RUN] Auto-Commit-Message: ${commitMessage}\x1b[0m`);
    console.log(`\x1b[33m[DRY RUN] Changed-Files-In-Working-Tree: ${statusLines.length}\x1b[0m`);
    return {
      committed: false,
      commitMessage,
      changedFiles: statusLines.length,
    };
  }

  console.log(`\x1b[33m检测到工作区存在 ${statusLines.length} 个未提交改动，开始自动提交到当前分支。\x1b[0m`);
  const git = options.runGit || runGit;
  git(['add', '-A']);
  git(['commit', '-m', commitMessage, '-m', buildAutoCommitBody(statusLines)]);
  const headSha = String(git(['rev-parse', 'HEAD'], { capture: true }) || '').trim();
  console.log(`\x1b[32m✓ 已自动提交当前工作区改动：${commitMessage}\x1b[0m`);
  console.log(`AUTO_COMMIT_HEAD=${headSha}`);
  console.log('HEAD 已变化（tdd sync 生成的 CODEBASE_MAP 等也在此提交）：绑定旧 HEAD 的 TEST_SCOPE_RESULT 与 qa run 结果已失效，须在新 HEAD 上重新记录/重跑后再 qa verify。');

  return {
    committed: true,
    commitMessage,
    changedFiles: statusLines.length,
    headSha,
  };
}

/**
 * 检查当前分支是否已有 open PR（gh 或 GitHub API）
 */
async function findOpenPullRequest(branch, { backend, runGh: _runGh = runGh }) {
  if (backend.mode === 'api') {
    const head = encodeURIComponent(`${backend.owner}:${branch}`);
    const prs = await backend.apiRequest(
      'GET',
      repoApiPath(backend, `/pulls?head=${head}&state=open&per_page=10`),
      { token: backend.token }
    );
    if (!Array.isArray(prs) || prs.length === 0) return null;
    return {
      number: prs[0].number,
      url: prs[0].html_url || prs[0].url || '',
      title: prs[0].title || '',
      body: prs[0].body || '',
    };
  }

  const args = ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url,body,title'];
  const result = _runGh(args);
  if (result.status !== 0) {
    throw new Error(`查询当前分支 PR 失败：${(result.stderr || result.stdout || '').trim()}`);
  }
  const prs = JSON.parse(result.stdout || '[]');
  return prs.length > 0
    ? { number: prs[0].number, url: prs[0].url, title: prs[0].title || '', body: prs[0].body || '' }
    : null;
}

// 读取 tdd review-gate --record 写入当前任务的语义审查结论；没有任务或多候选时不阻断 push，只是 PR 不带 Model-Review。
function loadRecordedModelReview() {
  try {
    const { listTaskStates, runtimeContext, selectTaskState } = require('../agent-runner/agent-task');
    const context = runtimeContext(repoRoot);
    const selected = selectTaskState(listTaskStates({ runsRoot: context.runsRoot }), context);
    return selected ? readRecordedModelReview({ runsRoot: context.runsRoot, taskId: selected.task_id }) : undefined;
  } catch {
    return undefined;
  }
}

async function updatePrReviewSection(pr, reviewDecision, { backend, runGh: _runGh = runGh, refreshBody = (body) => body }) {
  // 已有 PR 描述中手工补上的大模型署名行一并剔除（AGENTS.md「GitHub 与安全」）。
  const nextBody = stripLlmAttribution(mergeReviewSectionIntoBody(refreshBody(pr.body || ''), reviewDecision));
  if (backend.mode === 'api') {
    await backend.apiRequest('PATCH', repoApiPath(backend, `/pulls/${pr.number}`), {
      token: backend.token,
      body: { body: nextBody },
    });
    return;
  }
  const result = _runGh(['pr', 'edit', String(pr.number), '--body', nextBody]);
  if (result.status !== 0) {
    throw new Error(`更新 PR #${pr.number} Review Gate 失败：${(result.stderr || '').trim()}`);
  }
}

function printReviewDecision(reviewDecision) {
  const label = {
    [GATE_RESULT.REQUIRED]:      'REVIEW_REQUIRED',
    [GATE_RESULT.PENDING_MODEL]: 'PENDING_MODEL_REVIEW',
    [GATE_RESULT.SKIPPED]:       'REVIEW_SKIPPED',
  }[reviewDecision.gateResult] || reviewDecision.gateResult;

  console.log(`\u001b[36mGate-Result: ${reviewDecision.gateResult}\u001b[0m`);
  console.log(`\u001b[36mReason: ${reviewDecision.reason}\u001b[0m`);
  console.log(`\u001b[36mDecision: ${label}\u001b[0m`);
  if (reviewDecision.modelReview && reviewDecision.modelReview.decision) {
    console.log(`\u001b[36mModel-Review: ${reviewDecision.modelReview.decision}（${reviewDecision.modelReview.reason || '-'}）\u001b[0m`);
  }

  if (reviewDecision.gateResult === GATE_RESULT.REQUIRED) {
    console.log('\u001b[33m下一步：hotfix 分支，执行当前 CLI 对应的 code review 命令，Approved 后才能标记 TDD_DONE。\u001b[0m');
  } else if (reviewDecision.gateResult === GATE_RESULT.PENDING_MODEL) {
    console.log('\u001b[33m下一步：模型语义判断——读取 git diff，对照 10 类高风险域决定 REQUIRED 或 OPTIONAL。\u001b[0m');
  } else {
    console.log('\u001b[33m下一步：明确跳过 code review，仍需保证 lint / typecheck / 定向测试已通过。\u001b[0m');
  }
}

/**
 * 获取 remote URL 用于生成手动 PR 链接
 */
function getRemoteUrl() {
  try {
    const url = runGit(['remote', 'get-url', 'origin'], { capture: true }).trim();
    return sanitizeGitHubRemoteUrl(url);
  } catch {
    return '';
  }
}

/**
 * Push 后自动创建 PR，失败时降级为输出手动链接
 */
function buildPrCreateArgs({ title, body, branch, baseBranch }) {
  return [
    'pr', 'create',
    '--title', title,
    '--body', body,
    '--head', branch,
    '--base', baseBranch,
  ];
}


/**
 * 读取分支相对配置主干的提交（旧到新）；优先比较 origin/<base>，缺失时退回本地 base。
 */
function collectBranchCommits(baseBranch, { runGit: _runGit = runGit } = {}) {
  let baseRef = baseBranch;
  try {
    _runGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}`], { capture: true });
    baseRef = `origin/${baseBranch}`;
  } catch {
    // 无远端跟踪引用时使用本地 base
  }
  // 同步配置主干产生的 merge 提交不代表本分支改动，不进入概要、变更内容与标题判定
  const output = _runGit(['log', '--reverse', '--no-merges', '--format=%H%x1f%s%x1f%b%x1e', `${baseRef}..HEAD`], { capture: true });
  return String(output || '')
    .split('\x1e')
    .map((record) => record.replace(/^\n+/, ''))
    .filter((record) => record.includes('\x1f'))
    .map((record) => {
      const [sha, subject, body = ''] = record.split('\x1f');
      return { sha: sha.trim(), subject: subject.trim(), body: body.trim() };
    });
}


/**
 * 确保当前分支存在指向配置主干的 open PR：已存在则同步 Review Gate，否则创建。
 * 优先使用 GH_TOKEN 走 GitHub REST API；任何失败都抛出，由调用方阻断。
 */
async function ensurePullRequest({ branch, baseBranch, reviewDecision, backend, commits = [], runGh: _runGh = runGh }) {
  const existing = await findOpenPullRequest(branch, { backend, runGh: _runGh });
  if (existing) {
    let summaryStatus = 'unmarked';
    await updatePrReviewSection(existing, reviewDecision, {
      backend,
      runGh: _runGh,
      refreshBody: (body) => {
        const refreshed = refreshAutoSummaryInBody(body, resolvePrTitle(branch, commits), commits, {
          legacyTitles: [existing.title, buildPrTitle(branch)],
        });
        summaryStatus = refreshed.status;
        return refreshed.body;
      },
    });
    if (summaryStatus === 'manual-edit') {
      console.log('\x1b[33mPR 自动概要已被人工修改，保留原文不刷新；如需重新生成，删除起始标记中的 digest。\x1b[0m');
    }
    return { status: 'existing', summaryStatus, pr: { number: existing.number, url: existing.url } };
  }

  const title = resolvePrTitle(branch, commits);
  const body = buildPrBody(title, reviewDecision, commits);

  if (backend.mode === 'api') {
    const created = await backend.apiRequest('POST', repoApiPath(backend, '/pulls'), {
      token: backend.token,
      body: { title, body, head: branch, base: baseBranch },
    });
    return { status: 'created', pr: { number: created.number, url: created.html_url || created.url || '' } };
  }

  // --head 显式指定分支，避免 upstream tracking 未设置时 gh 报错
  const result = _runGh(buildPrCreateArgs({ title, body, branch, baseBranch }));
  if (result.status !== 0) {
    throw new Error(`gh pr create 失败：${(result.stderr || result.stdout || '').trim()}`);
  }
  const url = (result.stdout || '').trim().split('\n').pop();
  const numberMatch = url.match(/\/pull\/(\d+)/);
  return { status: 'created', pr: { number: numberMatch ? Number(numberMatch[1]) : null, url } };
}

// ==================== 主流程 ====================

async function main(authority) {
  if (!require('../shared/autonomy-policy').guardExecution('push', authority, repoRoot)) return;
  let branch = '';
  try {
    const cliArgs = parseCliArgs(process.argv.slice(2));
    const scopeLabel = cliArgs.scope === 'project' ? 'project（项目模式）' : 'session（会话模式）';
    branch = getCurrentBranch();
    const mainRoot = getMainRepoRoot(repoRoot);
    const lifecycleConfig = loadConfig({ repoRoot: mainRoot });
    const local = lifecycleConfig.git?.mode === 'local';
    if (!local) loadProjectGitHubToken({ repoRoot });
    const baseBranch = lifecycleConfig.baseBranch || 'main';
    const reviewBaseBranch = cliArgs.baseBranch || baseBranch;
    console.log(`\x1b[36m/tdd push 作用域：${scopeLabel}。本次操作当前分支。\x1b[0m`);
    if (isMainBranch(branch, baseBranch)) {
      throw new Error(`当前位于主干分支 ${branch}，禁止执行 /tdd push。请先切换到 feature/* 或 fix/* 分支。`);
    }
    assertSessionCanResume(lifecycleConfig, mainRoot, branch);

    const git = args => runGit(args, { capture: true }).trim();
    const delivery = authority === undefined ? null : require('../shared/delivery-ledger').beginDelivery(
      authority, 'push', repoRoot, branch, baseBranch, git, local ? 'local' : 'remote');
    const autoCommitResult = autoCommitWorkingTreeIfNeeded(branch, {
      dryRun: cliArgs.dryRun,
      // The autonomous policy only admits a frozen worktree. Never stage
      // an edit which appeared after the permission check.
      committedOnly: Boolean(delivery) || cliArgs.committedOnly,
    });
    const reviewDecision = analyzeReviewGate({
      baseBranch: reviewBaseBranch,
      baseRef: local ? `refs/heads/${baseBranch}` : undefined,
      branchName: branch,
    });
    reviewDecision.modelReview = loadRecordedModelReview();

    if (local) {
      if (delivery) {
        const { head, tree } = delivery.binding;
        await delivery.journal.perform('commit', { sha: head, tree },
          () => git(['rev-parse', 'HEAD']) === head ? 'MATCH' : 'DRIFT');
      }
      printReviewDecision(reviewDecision);
      console.log(`STATUS=${cliArgs.dryRun ? 'DRY_RUN' : 'OK'}\nPUSH_STATUS=LOCAL_ONLY\nNEXT_ACTION=pnpm agent -- qa plan`);
      return;
    }

    if (cliArgs.dryRun) {
      console.log('\x1b[33m[DRY RUN] /tdd push 预览：\x1b[0m');
      if (autoCommitResult.retainedWorkingTree) {
        console.log('- committed-only：仅推送已有提交，不改变本地索引或文件');
      } else if (!autoCommitResult.changedFiles) {
        console.log('- 工作区干净：不会创建自动提交');
      }
      console.log('- 将执行: push 当前分支 → 创建 PR');
      printReviewDecision(reviewDecision);
      console.log('\x1b[33m[DRY RUN] 未执行任何操作\x1b[0m');
      return;
    }

    // 多机协作：推送前断言本机仍是该任务的远端持有者，并把登记刷新为 review。
    // task.remote 关闭时直接返回 DISABLED，不访问远端；失权（TASK_CLAIM_LOST）在任何 mode 下都阻断。
    {
      const { runtimeContext } = require('../agent-runner/agent-task');
      const { enforceRemoteClaim, formatRemoteLines, remoteNextAction } = require('../agent-runner/task-remote');
      const remoteClaim = enforceRemoteClaim({
        context: runtimeContext(repoRoot),
        autonomous: authority !== undefined, taskId: authority?.taskId, refresh: { state: 'review', branch },
      });
      formatRemoteLines(remoteClaim).forEach((line) => console.log(line));
      if (remoteClaim.blocked) {
        // 带上门禁专属的下一动作：失败出口据此不再提示手动建 PR（那会绕过多机持有者保护）。
        const gateError = new Error(`任务远端登记门禁阻断（${remoteClaim.status}）：${remoteClaim.detail || '本机不是该任务的远端持有者'}`);
        gateError.code = 'TASK_REMOTE_BLOCKED';
        gateError.nextAction = remoteNextAction(remoteClaim);
        throw gateError;
      }
    }

    // 推送前确定 GitHub 后端：gh 与 GH_TOKEN 都不可用时直接阻断，不留下无 PR 的推送
    const backend = createGitHubBackend({ remoteUrl: getRemoteUrl() });
    if (backend.mode === 'api') {
      console.log('\x1b[36m优先使用项目 GH_TOKEN，通过 GitHub REST API 创建/更新 PR\x1b[0m');
    }

    if (!delivery) pushBranch();
    const commits = collectBranchCommits(baseBranch);
    const create = () => ensurePullRequest({ branch, baseBranch, reviewDecision, backend, commits });
    let prResult;
    if (delivery) {
      const { publishFeature, readPull } = require('../shared/delivery-refs');
      if (backend.mode !== 'api') throw Error('DELIVERY_UNKNOWN GitHub API required');
      prResult = await publishFeature(delivery.journal, { ...delivery.binding, git, create,
        push: () => git(['push', 'origin', delivery.binding.head + ':refs/heads/' + branch]),
        find: () => readPull(backend, branch, delivery.binding.head) });
    } else prResult = await create();
    console.log(`\u001b[32m✓ PR ${prResult.status === 'created' ? '已创建' : '已存在'}：${prResult.pr.url}\u001b[0m`);
    printReviewDecision(reviewDecision);

    writeSession(lifecycleConfig, mainRoot, {
      phase: 'tdd',
      branch,
      worktree: repoRoot,
      status: 'in_progress',
      step: 'pushed',
      pr: prResult.pr.number ? `#${prResult.pr.number}` : prResult.pr.url,
      head: runGit(['rev-parse', 'HEAD'], { capture: true }).trim(),
    });

    console.log(`\u001b[32m/tdd push 完成：代码已推送到远端。\u001b[0m`);
  } catch (error) {
    console.error(`\u001b[31m/tdd push 失败: ${error.message}\u001b[0m`);
    if (authority !== undefined) {
      console.log('STATUS=BLOCKED\nNEXT_ACTION=Verify the delivery record and remote state before retrying.');
      process.exitCode = 1;
      return;
    }
    const remoteUrl = getRemoteUrl();
    console.log('STATUS=BLOCKED');
    console.log(`NEXT_ACTION=${buildFailureNextAction({ error, remoteUrl, branch })}`);
    process.exit(1);
  }
}

/**
 * tdd push 失败出口的唯一下一动作。远端登记门禁阻断时只给门禁指引，绝不提示手动创建 PR；
 * 其他失败保留幂等重试与手动建 PR 的兜底提示。
 */
function buildFailureNextAction({ error, remoteUrl, branch } = {}) {
  if (error && error.code === 'TASK_REMOTE_BLOCKED' && error.nextAction) return error.nextAction;
  if (remoteUrl && branch) {
    return `修复上述原因后重新执行 pnpm agent -- tdd push（幂等），或手动创建 PR：${remoteUrl}/pull/new/${branch}`;
  }
  return '修复上述原因后重新执行 pnpm agent -- tdd push';
}

if (require.main === module) {
  exitOnHelp('Usage: pnpm agent -- tdd push [--project | --scope <session|project>] [--committed-only]\n\nCommit pending changes (unless --committed-only), push the branch and create or update its PR.');
  main();
}

module.exports = {
  buildFailureNextAction,
  parseCliArgs,
  autoCommitWorkingTreeIfNeeded,
  buildAutoCommitBody,
  buildAutoCommitMessage,
  buildPrBody,
  buildPrCreateArgs,
  buildPrTitle,
  collectBranchCommits,
  ensurePullRequest,
  parseWorkingTreeStatus,
  refreshAutoSummaryInBody,
  resolvePrTitle,
  main,
};
