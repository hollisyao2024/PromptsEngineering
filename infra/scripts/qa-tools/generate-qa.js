#!/usr/bin/env node

/**
 * QA 文档自动生成工具
 * - 默认 session 作用域：仅更新当前会话关联模块的 QA 文档
 * - 显式 --project：执行全项目刷新（主 QA + 模块 QA）
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { getQaPlanSessionStatePath } = require('../worktree-tools/qa-plan-state-audit');
const { exitOnHelp } = require('../shared/cli-help');
const {
  getWorktreeRoot,
  loadConfig,
} = require('../shared/config');
const { resultBlockLines, resultExitCode } = require('../shared/result-block');
const { PRIORITIES, parsePrdStories } = require('./business-spec');

const CONFIG = {
  paths: {
    prd: 'docs/PRD.md',
    arch: 'docs/ARCH.md',
    task: 'docs/TASK.md',
    qa: 'docs/QA.md',
    traceabilityMatrix: 'docs/data/traceability-matrix.md',
    prdModulesDir: 'docs/prd-modules',
    archModulesDir: 'docs/arch-modules',
    taskModulesDir: 'docs/task-modules',
    qaModulesDir: 'docs/qa-modules',
    qaModuleList: 'docs/qa-modules/module-list.md',
  },
};

const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

function log(message, color = 'reset') {
  console.log(`${colors[color]}${message}${colors.reset}`);
}

function parseModuleList(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[,\s]+/)
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function parseCliArgs(argv) {
  let scope = 'session';
  let dryRun = false;
  const moduleSet = new Set(
    parseModuleList(process.env.QA_SESSION_MODULES || process.env.QA_MODULES || '')
  );

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--project') {
      scope = 'project';
      continue;
    }
    if (arg === '--scope' && argv[i + 1]) {
      scope = argv[i + 1] === 'project' ? 'project' : 'session';
      i += 1;
      continue;
    }
    if (arg.startsWith('--scope=')) {
      scope = arg.split('=')[1] === 'project' ? 'project' : 'session';
      continue;
    }
    if (arg === '--modules' && argv[i + 1]) {
      parseModuleList(argv[i + 1]).forEach((moduleDir) => moduleSet.add(moduleDir));
      i += 1;
      continue;
    }
    if (arg.startsWith('--modules=')) {
      parseModuleList(arg.slice('--modules='.length)).forEach((moduleDir) => moduleSet.add(moduleDir));
      continue;
    }
    if (arg === '--module' && argv[i + 1]) {
      parseModuleList(argv[i + 1]).forEach((moduleDir) => moduleSet.add(moduleDir));
      i += 1;
      continue;
    }
    if (arg.startsWith('--module=')) {
      parseModuleList(arg.slice('--module='.length)).forEach((moduleDir) => moduleSet.add(moduleDir));
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
    }
  }

  return { scope, dryRun, modules: Array.from(moduleSet) };
}

function readFile(filePath) {
  const fullPath = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(fullPath)) return null;
  return fs.readFileSync(fullPath, 'utf8');
}

function writeFile(filePath, content) {
  const fullPath = path.resolve(process.cwd(), filePath);
  const dir = path.dirname(fullPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
}

function writeJsonFile(filePath, payload) {
  writeFile(filePath, JSON.stringify(payload, null, 2) + '\n');
}

function runGit(args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    stdio: 'pipe',
  });

  if (result.error) {
    if (allowFailure) return '';
    throw result.error;
  }

  if (result.status !== 0) {
    if (allowFailure) return '';
    throw new Error(`git ${args.join(' ')} failed with exit ${result.status}`);
  }

  return result.stdout || '';
}

function listDirsWithRequiredFile(baseDir, requiredFile) {
  const fullBaseDir = path.resolve(process.cwd(), baseDir);
  if (!fs.existsSync(fullBaseDir)) return [];

  return fs
    .readdirSync(fullBaseDir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isDirectory()) return false;
      const requiredPath = path.join(fullBaseDir, entry.name, requiredFile);
      return fs.existsSync(requiredPath);
    })
    .map((entry) => entry.name)
    .sort();
}

function getChangedFilesForSession() {
  const fileSet = new Set();

  const config = loadConfig({ repoRoot: getWorktreeRoot() });
  const diffSources = config.git?.mode === 'local' ? [
    ['diff', '--name-only', '--diff-filter=ACMR', `refs/heads/${config.baseBranch}...HEAD`],
  ] : [
    ['diff', '--name-only', '--diff-filter=ACMR', 'origin/main...HEAD'],
    ['diff', '--name-only', '--diff-filter=ACMR', 'origin/master...HEAD'],
    ['diff', '--name-only', '--diff-filter=ACMR', 'HEAD~1..HEAD'],
  ];

  for (const args of diffSources) {
    const out = runGit(args, { allowFailure: true });
    if (!out.trim()) continue;
    out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .forEach((line) => fileSet.add(line));
    break;
  }

  const statusOut = runGit(['status', '--porcelain'], { allowFailure: true });
  if (statusOut.trim()) {
    statusOut
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .forEach((line) => {
        const rawPath = line.slice(3).trim();
        const normalizedPath = rawPath.includes(' -> ')
          ? rawPath.split(' -> ').at(-1).trim()
          : rawPath;
        if (normalizedPath) fileSet.add(normalizedPath);
      });
  }

  return Array.from(fileSet).sort();
}

// Story 清单与原子 AC 由 business-spec 解析（Story 表 + AC 表），与 qa verify 的覆盖率分母同源；
// 两张表都没有的旧式 PRD 退化为去重后的 Story 提及。moduleId 是本模块的标识，用作用例编号前缀。
function parsePRD(content) {
  const { stories, moduleId, acs } = parsePrdStories(content);
  const parsed = stories.map((id) => ({
    id,
    domain: id.slice(3, -4),
    number: parseInt(id.slice(-3), 10),
  }));
  return { stories: parsed, domains: [...new Set(parsed.map((story) => story.domain))], acs, moduleId };
}

function isTemplateRepository(root = process.cwd()) {
  const configPath = path.join(root, 'agent.config.json');
  if (!fs.existsSync(configPath)) return false;
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8')).template?.role === 'source';
  } catch {
    return false;
  }
}

function parseARCH(content) {
  if (!content) return { components: [], isMicroservice: false };

  const isMicroservice = /微服务|microservice|service-oriented/i.test(content);
  const componentRegex = /(?:Component|组件|服务)[:\s]+([^\n]+)/gi;
  const components = [];

  let match;
  while ((match = componentRegex.exec(content)) !== null) {
    components.push(match[1].trim());
  }

  return { components, isMicroservice };
}

function parseTASK(content) {
  if (!content) return { milestones: [], owners: [] };

  const milestoneRegex = /(?:M\d+|里程碑)[:\s]+([^\n]+)/gi;
  const ownerRegex = /@([a-zA-Z0-9_-]+)/g;

  const milestones = [];
  const ownerSet = new Set();

  let match;
  while ((match = milestoneRegex.exec(content)) !== null) {
    milestones.push(match[1].trim());
  }

  while ((match = ownerRegex.exec(content)) !== null) {
    ownerSet.add(match[1]);
  }

  return { milestones, owners: Array.from(ownerSet) };
}

function parseTraceabilityMatrix(content) {
  if (!content) return { mappings: [] };

  const mappings = [];
  for (const line of content.split('\n')) {
    const storyMatch = line.match(/US-([A-Z0-9]+)-(\d+)/);
    const testCaseMatch = line.match(/TC-([A-Z0-9]+)-(\d+)/);
    if (storyMatch && testCaseMatch) {
      mappings.push({ storyId: storyMatch[0], testCaseId: testCaseMatch[0] });
    }
  }
  return { mappings };
}

function prettifyModuleName(moduleDir) {
  return moduleDir
    .split('-')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join(' ');
}

function extractModuleNameFromPRD(prdContent, moduleDir) {
  if (!prdContent) return prettifyModuleName(moduleDir);
  const heading = prdContent.match(/^#\s+(.+)$/m);
  if (!heading) return prettifyModuleName(moduleDir);
  const text = heading[1].replace(/\[|\]|\(|\)/g, '').trim();
  return text || prettifyModuleName(moduleDir);
}

function buildModuleEntries() {
  const prdModuleDirs = listDirsWithRequiredFile(CONFIG.paths.prdModulesDir, 'PRD.md');
  return prdModuleDirs
    .sort()
    .map((moduleDir) => {
      const prdPath = path.join(CONFIG.paths.prdModulesDir, moduleDir, 'PRD.md');
      const qaPath = path.join(CONFIG.paths.qaModulesDir, moduleDir, 'QA.md');
      const prdContent = readFile(prdPath);
      const prdData = parsePRD(prdContent || '');

      return {
        moduleDir,
        moduleName: extractModuleNameFromPRD(prdContent, moduleDir),
        prdPath,
        qaPath,
        stories: prdData.stories,
        acs: prdData.acs,
        moduleId: prdData.moduleId,
      };
    });
}

function validateUpstreamModuleAlignment(moduleEntries, archModuleDirs, taskModuleDirs) {
  const expected = new Set(moduleEntries.map((entry) => entry.moduleDir));
  const archSet = new Set(archModuleDirs);
  const taskSet = new Set(taskModuleDirs);
  return {
    missingArch: Array.from(expected).filter((moduleDir) => !archSet.has(moduleDir)).sort(),
    extraArch: Array.from(archSet).filter((moduleDir) => !expected.has(moduleDir)).sort(),
    missingTask: Array.from(expected).filter((moduleDir) => !taskSet.has(moduleDir)).sort(),
    extraTask: Array.from(taskSet).filter((moduleDir) => !expected.has(moduleDir)).sort(),
  };
}

function escapeRegex(source) {
  return source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePath(filePath) {
  return filePath.replace(/\\/g, '/');
}

function parseModuleFromModuleDocPath(filePath, moduleSet) {
  const normalized = normalizePath(filePath);
  const match = normalized.match(/^docs\/(?:prd|arch|task|qa)-modules\/([^/]+)\//i);
  if (!match) return null;
  const moduleDir = match[1];
  return moduleSet.has(moduleDir) ? moduleDir : null;
}

function matchModuleInText(text, moduleDir) {
  const normalized = normalizePath(text.toLowerCase());
  const token = moduleDir.toLowerCase();
  const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegex(token)}([^a-z0-9]|$)`);
  return pattern.test(normalized);
}

// 模板与工具链自有路径（及仓库根文件）不属于任何业务模块，不参与按名匹配；
// 否则 agent.config.json、infra/scripts/agent-runner 会把 agent 之类的模块误判为会话模块。
const NON_MODULE_PATH_PREFIXES = Object.freeze([
  'infra/',
  'agent/',
  'AgentRoles/',
  'tooling/',
  'architecture/',
  '.xirang/',
  '.github/',
  '.claude/',
  '.codex/',
  // 架构标准与生成的数据文档归模板或工具所有，文件名与模块同名也不代表改动了该模块。
  'docs/standards/',
  'docs/data/',
]);

function isNonModulePath(normalizedPath) {
  if (!normalizedPath.includes('/')) return true;
  return NON_MODULE_PATH_PREFIXES.some((prefix) => normalizedPath.startsWith(prefix));
}

function inferSessionModules(moduleEntries, changedFiles, branchName) {
  const moduleMap = new Map(moduleEntries.map((entry) => [entry.moduleDir, entry]));
  const moduleSet = new Set(moduleEntries.map((entry) => entry.moduleDir));
  const scores = new Map(moduleEntries.map((entry) => [entry.moduleDir, 0]));

  // 规则 1：改动落在模块文档目录是显式证据；只要有命中，就只返回这些模块，
  // 不再叠加路径名与分支名的推测（例如 routes/admin/auth.ts 不应再带出 auth 模块）。
  const docModules = new Set(
    changedFiles
      .map((file) => parseModuleFromModuleDocPath(normalizePath(file), moduleSet))
      .filter(Boolean)
  );
  if (docModules.size > 0) {
    return Array.from(docModules).map((moduleDir) => moduleMap.get(moduleDir));
  }

  for (const file of changedFiles) {
    const normalized = normalizePath(file);
    if (isNonModulePath(normalized)) continue;

    // 规则 2：按完整模块目录名在改动路径中匹配（不使用硬编码别名）
    for (const moduleDir of moduleSet) {
      if (matchModuleInText(normalized, moduleDir)) {
        scores.set(moduleDir, (scores.get(moduleDir) || 0) + 20);
      }
    }
  }

  // 规则 3：分支名仅作为弱信号，不覆盖文件路径推断
  if (branchName) {
    for (const moduleDir of moduleSet) {
      if (matchModuleInText(branchName, moduleDir)) {
        scores.set(moduleDir, (scores.get(moduleDir) || 0) + 5);
      }
    }
  }

  return Array.from(scores.entries())
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([moduleDir]) => moduleMap.get(moduleDir));
}

function resolveExplicitModules(moduleEntries, requestedModules) {
  const moduleMap = new Map(moduleEntries.map((entry) => [entry.moduleDir.toLowerCase(), entry]));
  const resolved = [];
  const unknown = [];
  const seen = new Set();

  for (const rawModule of requestedModules) {
    const key = String(rawModule || '').trim().toLowerCase();
    if (!key) continue;

    const entry = moduleMap.get(key);
    if (!entry) {
      unknown.push(rawModule);
      continue;
    }

    if (seen.has(entry.moduleDir)) continue;
    seen.add(entry.moduleDir);
    resolved.push(entry);
  }

  return { resolved, unknown };
}

function generateTestCasesTable(stories, prefix = 'GEN') {
  if (!stories || stories.length === 0) return '（暂无用户故事，请先完善模块 PRD）';

  let table = '| 用例 ID | 用例名称 | 关联 Story | 优先级 | 前置条件 | 状态 | 执行人 |\n';
  table += '|---------|---------|-----------|--------|---------|------|--------|\n';

  stories.slice(0, 10).forEach((story, index) => {
    const testCaseId = `TC-${prefix}-${String(index + 1).padStart(3, '0')}`;
    table += `| ${testCaseId} | ${story.id} 功能测试 | ${story.id} | P0 | （待补充） | 📝 待执行 | TBD |\n`;
  });

  if (stories.length > 10) {
    table += '| （更多） | ... | ... | ... | ... | ... | ... |\n';
    table += `\n> 共 ${stories.length} 个 Story，建议每个 Story 至少 3 条测试用例（正常/边界/异常）。\n`;
  }

  return table;
}

// 表格单元格里的 | 必须转义，否则一行会多出列；与 business-spec.splitTableRow 的反向转义对称。
function escapeCell(text) {
  return String(text).replace(/\|/gu, '\\|');
}

// 用例编号只取 PRD 原子 AC 表的 TC 列：同一用例可覆盖多条 AC、也可跨 Story，按编号归并并保持首次出现顺序。
function groupTestCases(acs) {
  const groups = new Map();
  for (const ac of acs) {
    for (const testCaseId of ac.tcs) {
      if (!groups.has(testCaseId)) groups.set(testCaseId, []);
      groups.get(testCaseId).push(ac);
    }
  }
  return groups;
}

function generateAcTestCasesTable(groups) {
  if (groups.size === 0) return '（PRD 原子 AC 表尚未登记任何测试用例编号，见下节）';

  const rows = [
    '| 用例 ID | 用例名称 | 关联 Story | 优先级 | 前置条件 | 状态 | 执行人 |',
    '|---------|---------|-----------|--------|---------|------|--------|',
  ];
  for (const [testCaseId, acs] of groups) {
    const name = `${acs.map((ac) => ac.id).join('、')} 验收`;
    const stories = [...new Set(acs.map((ac) => ac.story))].join('、');
    const priority = PRIORITIES.find((candidate) => acs.some((ac) => ac.priority === candidate));
    rows.push(`| ${testCaseId} | ${name} | ${stories} | ${priority} | ${escapeCell(acs[0].given || '（待补充）')} | 📝 待执行 | TBD |`);
  }
  return rows.join('\n');
}

// TC 列为 - 的 AC，以及原子 AC 表里一条 AC 都没有的 Story，都还没有可执行的用例；列出来而不是替它们编号。
function generateGapSection(moduleEntry) {
  const withoutCase = moduleEntry.acs.filter((ac) => ac.tcs.length === 0);
  const withAc = new Set(moduleEntry.acs.map((ac) => ac.story));
  const withoutAc = moduleEntry.stories.filter((story) => !withAc.has(story.id));
  if (withoutCase.length === 0 && withoutAc.length === 0) return '';

  const lines = [
    ...withoutCase.map((ac) => `- ${ac.id}（${ac.story}，${ac.priority}，${ac.verification}）：PRD 的 TC 列为 \`-\``),
    ...withoutAc.map((story) => `- ${story.id}：原子 AC 表中没有该 Story 的验收标准`),
  ];
  return `### 3.2 尚未登记用例的验收标准\n\n${lines.join('\n')}\n\n`;
}

// 编号前缀跟随本模块标识，而不是文中最先提到的 Story（横幅或依赖列常先出现别的模块）。
function toTestCaseDomainTag(moduleEntry) {
  const tag = moduleEntry.moduleId || moduleEntry.stories[0]?.domain;
  if (tag) return tag;

  return moduleEntry.moduleDir
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 12) || 'MODULE';
}

function generateModuleQA(moduleEntry) {
  const today = new Date().toISOString().split('T')[0];
  const moduleTag = toTestCaseDomainTag(moduleEntry);
  const storyCount = moduleEntry.stories.length;
  // 有原子 AC 表时用例来自 TC 列，数量是确数；否则沿用按 Story 估算并自编序号的旧骨架。
  const acs = moduleEntry.acs || [];
  const groups = acs.length > 0 ? groupTestCases(acs) : null;
  const testCaseCount = groups ? `${groups.size} 条` : `${storyCount * 3} 条（预估）`;
  const testCases = groups ? generateAcTestCasesTable(groups) : generateTestCasesTable(moduleEntry.stories, moduleTag);
  const gapSection = groups ? generateGapSection({ stories: moduleEntry.stories, acs }) : '';
  const qaPath = moduleEntry.qaPath || path.posix.join(CONFIG.paths.qaModulesDir, moduleEntry.moduleDir, 'QA.md');
  const linkTo = (target) => path.posix.relative(path.posix.dirname(normalizePath(qaPath)), normalizePath(target));
  const prdLink = linkTo(moduleEntry.prdPath);
  const archLink = linkTo(path.posix.join(CONFIG.paths.archModulesDir, moduleEntry.moduleDir, 'ARCH.md'));
  const taskLink = linkTo(path.posix.join(CONFIG.paths.taskModulesDir, moduleEntry.moduleDir, 'TASK.md'));

  return `# ${moduleEntry.moduleName} - 测试计划

<!-- QA-GENERATED: generate-qa.js -->

> **所属主 QA**: [QA.md](${linkTo(CONFIG.paths.qa)})
> **最后更新**: ${today}
> **版本**: v0.1.0

---

## 1. 模块概述

**测试范围**：${moduleEntry.moduleName}（包含 ${storyCount} 个用户故事）

**测试关键指标**：
- 测试用例总数：${testCaseCount}
- 测试通过率目标：≥ 95%
- 需求覆盖率目标：100%

**关联文档**：
- **模块 PRD**: [${prdLink}](${prdLink})
- **模块 ARCH**: [${archLink}](${archLink})
- **模块 TASK**: [${taskLink}](${taskLink})

---

## 2. 测试策略

### 2.1 测试类型覆盖
| 测试类型 | 优先级 | 覆盖目标 |
|---------|--------|---------|
| 功能测试 | P0/P1 | 100% Story 覆盖 |
| 集成测试 | P0/P1 | 所有模块内集成点 |
| E2E 测试 | P0 | 核心用户旅程 |

### 2.2 测试优先级定义
- **P0（阻塞）**：核心功能，必须通过才能发布
- **P1（严重）**：重要功能，发布前必须修复
- **P2（一般）**：增值功能，可延迟修复

---

## 3. 测试用例

### 3.1 功能测试用例

${testCases}

${gapSection}---

## 4. 缺陷列表
（待补充）

---

## 5. 测试执行记录
（待补充）

---

## 6. 测试指标
- **总用例数**：${testCaseCount}
- **通过率**：N/A（待执行）

---

> **生成信息**：
> - 生成时间：${today}
> - 生成方式：自动生成（\`pnpm run qa:generate\`）
> - 作用域：session/project（由命令参数决定）
`;
}

function planModuleQaWrite({ existingContent, generatedContent }) {
  if (!existingContent) {
    return { action: 'write', content: generatedContent, reason: 'missing-document' };
  }
  if (/^# [^\r\n]+\r?\n\r?\n<!-- QA-GENERATED: generate-qa\.js -->\r?(?:\n|$)/.test(existingContent)) {
    return { action: 'write', content: generatedContent, reason: 'generator-owned' };
  }
  return { action: 'preserve', content: existingContent, reason: 'manual-document' };
}

function validateModuleEntriesForGeneration(moduleEntries) {
  const empty = moduleEntries.filter((entry) => !Array.isArray(entry.stories) || entry.stories.length === 0);
  if (empty.length > 0) {
    throw new Error(`zero stories parsed for modules: ${empty.map((entry) => entry.moduleDir).join(', ')}`);
  }
  return true;
}

function generateProjectOverview(moduleEntries) {
  const today = new Date().toISOString().split('T')[0];
  const totalStories = moduleEntries.reduce((sum, entry) => sum + entry.stories.length, 0);

  return `# 测试与质量保证文档（总纲）

<!-- QA-GENERATED: generate-qa.js -->
日期：${today}   版本：v0.1.0

> 本文档由 \`/qa plan --project\` 自动生成，作为测试总纲与模块索引。

## 1. QA 概览
- **文档结构**：模块化（${totalStories} 个 Story，${moduleEntries.length} 个模块）
- **测试目标**：确保所有功能模块质量达标
- **测试范围**：${moduleEntries.map((entry) => entry.moduleName).join('、')}

## 2. 模块索引

| 模块名称 | 负责团队 | 文档链接 | Story 数 | 状态 | 最后更新 |
|---------|---------|---------|---------|------|---------|
${moduleEntries
  .map(
    (entry) =>
      `| ${entry.moduleName} | @qa-team | [qa-modules/${entry.moduleDir}/QA.md](qa-modules/${entry.moduleDir}/QA.md) | ${entry.stories.length} | 📝 待测试 | ${today} |`
  )
  .join('\n')}

## 3. 全局测试策略

### 3.1 测试类型覆盖
| 测试类型 | 优先级 | 覆盖目标 | 自动化要求 |
|---------|--------|---------|-----------|
| 功能测试 | P0/P1 | 100% Story 覆盖 | ≥ 80% |
| 集成测试 | P0/P1 | 所有模块内集成点 | ≥ 70% |
| E2E 测试 | P0 | 核心用户旅程 | ≥ 90% |
| 回归测试 | P0/P1 | 核心功能 | 100% |
| 性能测试 | P1 | 关键接口 | 100% |
| 安全测试 | P0 | OWASP Top 10 | 100% |

### 3.2 全局质量指标
- **目标通过率**：≥ 90%
- **P0 通过率**：100%
- **需求覆盖率**：≥ 85%
- **缺陷密度**：< 1 个/KLOC

## 4. 跨模块整合与集成测试
- **集成路径**：依据 ARCH 跨模块依赖逐项补充。
- **契约与降级**：引用模块 QA 的契约、事件和故障注入用例。

## 5. 全局执行矩阵与指标
| 指标 | 目标 | 当前值 | 状态 |
|------|------|--------|------|
| P0 通过率 | 100% | 待执行 | 📝 |
| 总通过率 | ≥ 90% | 待执行 | 📝 |
| 需求覆盖率 | ≥ 85% | 待执行 | 📝 |

## 6. 全局缺陷汇总与回流
- 当前无已登记缺陷；执行后按模块汇总 P0/P1/P2 和回流阶段。

## 7. 模块 QA 总览
${moduleEntries.map((entry) => `- [${entry.moduleName}](qa-modules/${entry.moduleDir}/QA.md)：${entry.stories.length} 个 Story`).join('\n')}

## 8. 发布建议
- **结论**：📝 待测试执行
- **前置条件**：所有模块 QA 验证通过

## 9. 部署记录
- 部署前：待补充目标环境与候选版本。
- 部署后：由 OPS 专家回写部署记录与冒烟结果。

## 10. 追溯 & 附录
- **PRD 文档**：[PRD.md](PRD.md)
- **追溯矩阵**：[traceability-matrix.md](data/traceability-matrix.md)

---

> **生成信息**：
> - 生成时间：${today}
> - 生成方式：自动生成（\`pnpm run qa:generate -- --project\`）
> - Story 总数（全部模块）：${totalStories}
`;
}

function generateModuleList(moduleEntries) {
  const today = new Date().toISOString().split('T')[0];
  return `# QA 模块清单

<!-- QA-GENERATED: generate-qa.js -->

> 本清单由 \`/qa plan --project\` 自动生成，模块集合以 \`docs/prd-modules/*/PRD.md\` 为准。

## 模块清单

| 模块名称 | 模块目录 | QA 文档 | Story 数 | 状态 | 最后更新 |
|---------|---------|---------|---------|------|---------|
${moduleEntries.map((entry) => `| ${entry.moduleName} | ${entry.moduleDir} | [${entry.moduleDir}/QA.md](${entry.moduleDir}/QA.md) | ${entry.stories.length} | 📝 待测试 | ${today} |`).join('\n')}
`;
}

function runSessionPlan(moduleEntries, dryRun, explicitModules = []) {
  log('🧭 作用域：session（仅当前会话相关模块）', 'cyan');

  let targetSource = 'session-diff-inference';
  let matchedModules = [];
  if (explicitModules.length > 0) {
    const { resolved, unknown } = resolveExplicitModules(moduleEntries, explicitModules);
    if (unknown.length > 0) {
      log(`⚠️ 忽略未知模块: ${unknown.join(', ')}`, 'yellow');
    }
    if (resolved.length === 0) {
      log('ℹ️ 显式传入的模块均未命中现有模块目录，本次不改写 QA 文档（no-op）。', 'yellow');
      return { touched: [], modules: [], targetSource: 'explicit-modules' };
    }
    matchedModules = resolved;
    targetSource = 'explicit-modules';
    log(`🤖 使用显式传入模块：${matchedModules.map((entry) => entry.moduleDir).join(', ')}`, 'gray');
  } else {
    const branchName = runGit(['branch', '--show-current'], { allowFailure: true }).trim();
    const changedFiles = getChangedFilesForSession();
    matchedModules = inferSessionModules(moduleEntries, changedFiles, branchName);
  }

  if (matchedModules.length === 0) {
    log('ℹ️ 未识别到当前会话关联模块，本次不改写 QA 文档（no-op）。', 'yellow');
    return { touched: [], modules: [], targetSource };
  }

  log(`📌 识别到会话模块：${matchedModules.map((entry) => entry.moduleDir).join(', ')}`, 'gray');

  const touched = [];
  for (const entry of matchedModules) {
    const generatedContent = generateModuleQA(entry);
    const decision = planModuleQaWrite({
      existingContent: readFile(entry.qaPath),
      generatedContent,
    });
    if (decision.action === 'preserve') {
      log(`   🛡️ 保留手工维护的模块 QA（未覆盖）: ${entry.qaPath}`, 'yellow');
      continue;
    }
    if (!dryRun) writeFile(entry.qaPath, decision.content);
    touched.push(entry.qaPath);
    log(`   ✅ 已${dryRun ? '预览' : '更新'}模块 QA: ${entry.qaPath}`, 'green');
  }

  log('ℹ️ session 模式不会全量重写 docs/QA.md。', 'yellow');
  return {
    touched,
    modules: matchedModules.map((entry) => entry.moduleDir),
    targetSource,
  };
}

function runProjectPlan(moduleEntries, dryRun) {
  log('🧭 作用域：project（全项目刷新）', 'cyan');
  const touched = [];

  const totalStories = moduleEntries.reduce((sum, entry) => sum + entry.stories.length, 0);
  log(`✅ 模块化项目（${totalStories} 个 Story，${moduleEntries.length} 个模块）→ 生成主 QA + 模块 QA`, 'green');
  const mainQA = generateProjectOverview(moduleEntries);
  const mainDecision = planModuleQaWrite({
    existingContent: readFile(CONFIG.paths.qa),
    generatedContent: mainQA,
  });
  if (mainDecision.action === 'preserve') {
    log(`   🛡️ 保留手工维护的主 QA: ${CONFIG.paths.qa}`, 'yellow');
  } else {
    if (!dryRun) writeFile(CONFIG.paths.qa, mainDecision.content);
    touched.push(CONFIG.paths.qa);
    log(`   ✅ 已${dryRun ? '预览' : '生成'}主 QA: ${CONFIG.paths.qa}`, 'green');
  }

  const moduleList = generateModuleList(moduleEntries);
  const listDecision = planModuleQaWrite({
    existingContent: readFile(CONFIG.paths.qaModuleList),
    generatedContent: moduleList,
  });
  if (listDecision.action === 'preserve') {
    log(`   🛡️ 保留手工维护的 QA 模块清单: ${CONFIG.paths.qaModuleList}`, 'yellow');
  } else {
    if (!dryRun) writeFile(CONFIG.paths.qaModuleList, listDecision.content);
    touched.push(CONFIG.paths.qaModuleList);
    log(`   ✅ 已${dryRun ? '预览' : '生成'}模块清单: ${CONFIG.paths.qaModuleList}`, 'green');
  }

  for (const entry of moduleEntries) {
    const generatedContent = generateModuleQA(entry);
    const decision = planModuleQaWrite({
      existingContent: readFile(entry.qaPath),
      generatedContent,
    });
    if (decision.action === 'preserve') {
      log(`   🛡️ 保留手工维护的模块 QA（未覆盖）: ${entry.qaPath}`, 'yellow');
      continue;
    }
    if (!dryRun) writeFile(entry.qaPath, decision.content);
    touched.push(entry.qaPath);
    log(`   ✅ 已${dryRun ? '预览' : '生成'}模块 QA: ${entry.qaPath}`, 'green');
  }

  return touched;
}

// qa plan ends with the parsable block from docs/CONVENTIONS.md §7: BLOCKED carries a stable reason code the
// operator can act on (missing PRD, module-set mismatch, …); FAILED is reserved for unexpected errors.
const TEMPLATE_SOURCE_OUTCOME = {
  status: 'OK',
  summary: '模板源仓库跳过业务 QA 文档生成',
  nextAction: '执行 pnpm agent -- qa verify',
};

function blocked(reason, summary, nextAction) {
  return { status: 'BLOCKED', reason, summary, nextAction };
}

function printResultBlock(outcome) {
  const color = outcome.status === 'OK' ? 'green' : outcome.status === 'BLOCKED' ? 'yellow' : 'red';
  for (const line of resultBlockLines(outcome)) log(line, color);
}

function main() {
  const cli = parseCliArgs(process.argv.slice(2));

  const config = loadConfig({ repoRoot: getWorktreeRoot() });
  if (config.template && config.template.role === 'source') {
    log('ℹ️ 模板源仓库跳过业务 QA 文档生成。', 'yellow');
    return TEMPLATE_SOURCE_OUTCOME;
  }

  log('='.repeat(60), 'cyan');
  log('QA 文档自动生成工具 v1.2.0', 'cyan');
  log('='.repeat(60), 'cyan');

  if (isTemplateRepository()) {
    log('模板源仓库：跳过业务 PRD/QA 计划门禁。', 'yellow');
    return TEMPLATE_SOURCE_OUTCOME;
  }

  log('📖 读取输入文件...', 'cyan');
  const prdContent = readFile(CONFIG.paths.prd);
  const archContent = readFile(CONFIG.paths.arch);
  const matrixContent = readFile(CONFIG.paths.traceabilityMatrix);

  if (!prdContent) {
    log('❌ PRD 文档不存在，请先完成 docs/PRD.md', 'red');
    return blocked('PRD_MISSING', `PRD 总纲 ${CONFIG.paths.prd} 不存在，未生成 QA 文档`, `先完成 ${CONFIG.paths.prd} 与 docs/prd-modules/<domain>/PRD.md，再执行 pnpm agent -- qa plan`);
  }

  const rootPrdData = parsePRD(prdContent);
  const archData = parseARCH(archContent);
  const matrixData = parseTraceabilityMatrix(matrixContent);
  const moduleEntries = buildModuleEntries();

  const moduleStoryCount = moduleEntries.reduce((sum, entry) => sum + entry.stories.length, 0);
  log(`   - Story 数（模块）: ${moduleStoryCount}`, 'gray');
  log(`   - 根 PRD 索引 Story 数: ${rootPrdData.stories.length}`, 'gray');
  log(`   - 模块数（PRD 目录）: ${moduleEntries.length}`, 'gray');
  log(`   - 架构组件数: ${archData.components.length}`, 'gray');
  log(`   - 追溯映射数: ${matrixData.mappings.length}`, 'gray');
  if (cli.modules.length > 0) {
    log(`   - 显式模块: ${cli.modules.join(', ')}`, 'gray');
  }

  if (moduleEntries.length === 0) {
    log('❌ 未找到任何模块（docs/prd-modules/*/PRD.md）；模块化结构是强制要求', 'red');
    return blocked('NO_MODULES', '未找到任何模块（docs/prd-modules/*/PRD.md），模块化结构是强制要求', '按 docs/prd-modules/<domain>/PRD.md 建立至少一个功能域后重跑 pnpm agent -- qa plan');
  }
  try {
    validateModuleEntriesForGeneration(moduleEntries);
  } catch (error) {
    log(`❌ ${error.message}`, 'red');
    return blocked('MODULE_STORIES_EMPTY', error.message, '补全上述模块 PRD 的 Story/AC 段落后重跑 pnpm agent -- qa plan');
  }

  const alignment = validateUpstreamModuleAlignment(
    moduleEntries,
    listDirsWithRequiredFile(CONFIG.paths.archModulesDir, 'ARCH.md'),
    listDirsWithRequiredFile(CONFIG.paths.taskModulesDir, 'TASK.md')
  );
  const mismatches = Object.entries(alignment)
    .flatMap(([kind, modules]) => modules.map((module) => `${kind}|${module}`));
  if (mismatches.length > 0) {
    log(`❌ PRD/ARCH/TASK 模块集合不一致：${JSON.stringify(alignment)}`, 'red');
    for (const entry of mismatches) log(`MODULE_SET_MISMATCH=${entry}`, 'red');
    return blocked(
      'MODULE_SET_MISMATCH',
      `PRD/ARCH/TASK 模块集合不一致（${mismatches.length} 项，见 MODULE_SET_MISMATCH 行；missingArch/missingTask 为 PRD 有而对应目录缺少，extraArch/extraTask 为目录多出）`,
      '补齐或移除对应 docs/arch-modules/<domain>/ARCH.md 与 docs/task-modules/<domain>/TASK.md，使三者模块集合一致后重跑 pnpm agent -- qa plan',
    );
  }

  if (cli.dryRun) {
    log('⚠️ DRY RUN 模式：不会写入文件。', 'yellow');
  }

  let touched = [];
  let sessionMeta = null;
  if (cli.scope === 'project') {
    if (cli.modules.length > 0) {
      log('ℹ️ --modules 仅在 session 模式生效；当前 project 模式将忽略该参数。', 'yellow');
    }
    touched = runProjectPlan(moduleEntries, cli.dryRun);
  } else {
    const sessionResult = runSessionPlan(moduleEntries, cli.dryRun, cli.modules);
    touched = sessionResult.touched;

    sessionMeta = {
      tool: 'qa:generate',
      scope: 'session',
      generatedAt: new Date().toISOString(),
      branch: runGit(['branch', '--show-current'], { allowFailure: true }).trim(),
      dryRun: cli.dryRun,
      targetSource: sessionResult.targetSource,
      modules: sessionResult.modules,
      touchedFiles: sessionResult.touched,
      explicitModules: cli.modules,
    };

    if (!cli.dryRun) {
      const statePath = getQaPlanSessionStatePath();
      writeJsonFile(statePath, sessionMeta);
      log(`🧾 已记录会话计划上下文: ${statePath}`, 'gray');
    }
  }

  log('');
  log('='.repeat(60), 'cyan');
  log('✅ QA 计划生成完成', 'green');
  log('='.repeat(60), 'cyan');

  if (touched.length > 0) {
    log('📄 本次回写文件：', 'cyan');
    touched.forEach((file) => log(`   - ${file}`, 'gray'));
  } else {
    log('📄 本次未产生文档改动。', 'yellow');
  }

  return {
    status: 'OK',
    summary: `QA 计划生成完成（scope=${cli.scope}${cli.dryRun ? ' dry-run' : ''}，回写 ${touched.length} 个文件）`,
    nextAction: cli.dryRun ? '确认预览后不带 --dry-run 重跑 pnpm agent -- qa plan' : '执行 pnpm agent -- qa verify',
  };
}

if (require.main === module) {
  exitOnHelp('Usage: pnpm agent -- qa plan [--project | --scope <session|project>] [--module <name>] [--dry-run]\n\nGenerate the QA plan for the current branch.');
  let outcome;
  try {
    outcome = main();
  } catch (error) {
    log(`\n❌ 执行出错: ${error.message}`, 'red');
    console.error(error);
    outcome = {
      status: 'FAILED',
      reason: 'UNEXPECTED_ERROR',
      summary: `qa plan 执行出错：${error.message}`,
      nextAction: '查看 stderr 中的堆栈，修复后重跑 pnpm agent -- qa plan',
    };
  }
  log('');
  printResultBlock(outcome);
  process.exit(resultExitCode(outcome.status));
}

module.exports = {
  isTemplateRepository,
  parseCliArgs,
  parseModuleList,
  parsePRD,
  parseARCH,
  parseTASK,
  parseTraceabilityMatrix,
  buildModuleEntries,
  generateModuleQA,
  generateModuleList,
  generateProjectOverview,
  inferSessionModules,
  planModuleQaWrite,
  resolveExplicitModules,
  validateUpstreamModuleAlignment,
  validateModuleEntriesForGeneration,
  getQaPlanSessionStatePath,
};
