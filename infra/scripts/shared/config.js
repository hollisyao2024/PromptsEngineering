#!/usr/bin/env node
/**
 * Shared agent template configuration loader.
 *
 * Priority: CLI args > environment variables > sparse agent.config.json >
 * the template-owned config.example.json defaults.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULTS_PATH = path.resolve(__dirname, '..', '..', 'templates', 'agent', 'config.example.json');
const DEFAULT_CONFIG = JSON.parse(fs.readFileSync(DEFAULTS_PATH, 'utf8'));
const CONTAINER_DIRECTORY_KEYS = new Set(['worktrees', 'tmp', 'cache', 'artifacts']);

function gitValue(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return result.status === 0 ? result.stdout.trim() : '';
}

function getRepoRoot() {
  return path.resolve(__dirname, '..', '..', '..');
}

function getWorktreeRoot(cwd = process.cwd()) {
  return gitValue(cwd, ['rev-parse', '--show-toplevel']) || getRepoRoot();
}

function mainRootFromCommonDir(commonDir) {
  if (!commonDir) return '';
  const normalized = path.resolve(commonDir);
  if (path.basename(normalized) === '.git') return path.dirname(normalized);

  const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex !== -1) return normalized.slice(0, markerIndex);

  return '';
}

function getMainRepoRoot(cwd = process.cwd()) {
  const commonDir = gitValue(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return mainRootFromCommonDir(commonDir) || getWorktreeRoot(cwd);
}

/**
 * Unified repo-root resolver for all template scripts.
 *
 * Always anchors to the caller's `process.cwd()` (so the script operates on
 * the worktree the operator is actually in). If the caller passes its own
 * `__dirname` via `scriptDir`, and that script copy belongs to a different
 * repo than the CWD-derived root (e.g. someone invoked the main repo's copy
 * while CWD sits in a linked worktree), a stderr warning is emitted so the
 * mismatch becomes visible instead of silently misbehaving.
 *
 * @param {object} [opts]
 * @param {string} [opts.scriptDir]  Caller's `__dirname` — enables mismatch check.
 * @param {string} [opts.cwd]        Override CWD (tests only).
 * @param {boolean} [opts.warn=true] Disable the mismatch warning.
 * @returns {string} absolute path to the repo root corresponding to CWD.
 */
function resolveRepoRoot({ scriptDir, cwd = process.cwd(), warn = true } = {}) {
  const cwdRoot = gitValue(cwd, ['rev-parse', '--show-toplevel']);
  if (cwdRoot) {
    if (!scriptDir || !warn) return cwdRoot;
    const scriptRoot = path.resolve(scriptDir, '..', '..', '..');
    if (path.resolve(cwdRoot) !== path.resolve(scriptRoot)) {
      process.stderr.write(
        `\x1b[33m[cwd-anchor] 脚本副本位于 ${scriptRoot}，` +
        `与 process.cwd()=${cwd} 解析出的仓库根 ${cwdRoot} 不一致；` +
        `按 CWD 操作 ${cwdRoot}。如需操作其他 worktree，请先 cd 进去。\x1b[0m\n`
      );
    }
    return cwdRoot;
  }
  if (scriptDir) return path.resolve(scriptDir, '..', '..', '..');
  return getRepoRoot();
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error.message}`);
  }
}

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, override) {
  const output = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (isPlainObject(value) && isPlainObject(output[key])) {
      output[key] = deepMerge(output[key], value);
    } else {
      output[key] = value;
    }
  }
  return output;
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const args = {};
  const assignArg = (key, value) => {
    args[key] = value;
    if (key.includes('-')) {
      args[key.replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = value;
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--') continue;
    if (!raw.startsWith('--')) continue;

    const eq = raw.indexOf('=');
    if (eq !== -1) {
      assignArg(raw.slice(2, eq), raw.slice(eq + 1));
      continue;
    }

    const key = raw.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      assignArg(key, next);
      i += 1;
    } else {
      assignArg(key, true);
    }
  }
  return args;
}

function envOverrides(env = process.env) {
  const output = {};
  if (env.AGENT_PROJECT_NAME) output.projectName = env.AGENT_PROJECT_NAME;
  if (env.AGENT_BASE_BRANCH) output.baseBranch = env.AGENT_BASE_BRANCH;
  if (env.AGENT_PACKAGE_MANAGER) output.packageManager = env.AGENT_PACKAGE_MANAGER;
  if (env.AGENT_WORKTREES_DIR) {
    output.containerDirs = { ...(output.containerDirs || {}), worktrees: env.AGENT_WORKTREES_DIR };
  }
  if (env.AGENT_TMP_DIR) {
    output.containerDirs = { ...(output.containerDirs || {}), tmp: env.AGENT_TMP_DIR };
  }
  if (env.AGENT_CACHE_DIR) {
    output.containerDirs = { ...(output.containerDirs || {}), cache: env.AGENT_CACHE_DIR };
  }
  if (env.AGENT_ARTIFACTS_DIR) {
    output.containerDirs = { ...(output.containerDirs || {}), artifacts: env.AGENT_ARTIFACTS_DIR };
  }
  if (env.AGENT_DEFAULT_EXECUTOR) {
    output.automation = { ...(output.automation || {}), defaultExecutor: env.AGENT_DEFAULT_EXECUTOR };
  }
  if (env.AGENT_WORKTREE_BOOTSTRAP_MODE) {
    output.worktree = {
      ...(output.worktree || {}),
      bootstrap: {
        ...((output.worktree && output.worktree.bootstrap) || {}),
        mode: env.AGENT_WORKTREE_BOOTSTRAP_MODE,
      },
    };
  }
  if (env.AGENT_WORKTREE_BOOTSTRAP_COMMAND) {
    output.worktree = {
      ...(output.worktree || {}),
      bootstrap: {
        ...((output.worktree && output.worktree.bootstrap) || {}),
        command: env.AGENT_WORKTREE_BOOTSTRAP_COMMAND,
      },
    };
  }
  if (env.AGENT_WORKTREE_BOOTSTRAP_CHECK_COMMAND) {
    output.worktree = {
      ...(output.worktree || {}),
      bootstrap: {
        ...((output.worktree && output.worktree.bootstrap) || {}),
        checkCommand: env.AGENT_WORKTREE_BOOTSTRAP_CHECK_COMMAND,
      },
    };
  }
  if (env.AGENT_PRIMARY_APP) output.paths = { ...(output.paths || {}), primaryApp: env.AGENT_PRIMARY_APP };
  if (env.AGENT_WEB_APP_DIR) output.paths = { ...(output.paths || {}), webAppDir: env.AGENT_WEB_APP_DIR };
  if (env.AGENT_DATABASE_DIR) output.paths = { ...(output.paths || {}), databaseDir: env.AGENT_DATABASE_DIR };
  if (env.AGENT_PRISMA_SCHEMA) output.paths = { ...(output.paths || {}), prismaSchema: env.AGENT_PRISMA_SCHEMA };
  if (env.AGENT_MIGRATIONS_DIR) output.paths = { ...(output.paths || {}), migrationsDir: env.AGENT_MIGRATIONS_DIR };
  if (env.AGENT_RELEASE_BUMP_VERSION) {
    output.release = {
      ...(output.release || {}),
      bumpVersion: env.AGENT_RELEASE_BUMP_VERSION === 'true',
    };
  }
  if (env.AGENT_RELEASE_UPDATE_CHANGELOG) {
    output.release = {
      ...(output.release || {}),
      updateChangelog: env.AGENT_RELEASE_UPDATE_CHANGELOG === 'true',
    };
  }
  if (env.AGENT_OPS_DEPLOY_ENABLED) {
    output.ops = {
      ...(output.ops || {}),
      deployEnabled: env.AGENT_OPS_DEPLOY_ENABLED === 'true',
    };
  }
  if (env.AGENT_DEV_SERVER_COMMAND) {
    output.devServer = {
      ...(output.devServer || {}),
      command: env.AGENT_DEV_SERVER_COMMAND,
    };
  }
  return output;
}

function cliOverrides(cli = {}) {
  const output = {};
  if (cli.project || cli.projectName) output.projectName = cli.project || cli.projectName;
  if (cli.base || cli.baseBranch) output.baseBranch = cli.base || cli.baseBranch;
  if (cli.executor) output.automation = { defaultExecutor: cli.executor };
  if (cli.bootstrap || cli['skip-bootstrap'] || cli.skipBootstrap) {
    output.worktree = {
      bootstrap: {
        mode: cli['skip-bootstrap'] || cli.skipBootstrap ? 'skip' : cli.bootstrap,
      },
    };
  }
  if (cli.worktreesDir) output.containerDirs = { worktrees: cli.worktreesDir };
  if (cli.appDir || cli.primaryApp) output.paths = { primaryApp: cli.appDir || cli.primaryApp };
  if (cli.webAppDir) output.paths = { ...(output.paths || {}), webAppDir: cli.webAppDir };
  if (cli.databaseDir) output.paths = { ...(output.paths || {}), databaseDir: cli.databaseDir };
  return output;
}

function loadConfig(options = {}) {
  const repoRoot = options.repoRoot || options.configRoot || getWorktreeRoot(process.cwd());
  const cli = options.cli || parseCliArgs(options.argv);
  const localPath = path.join(repoRoot, 'agent.config.json');

  let defaults = DEFAULT_CONFIG;
  // Inspection must resolve the state root and capabilities from the very
  // same checkout. A linked template copy may declare a different tmp path.
  const primaryFile = path.resolve(repoRoot, 'infra/templates/agent/config.example.json');
  if (options.primaryPolicy && primaryFile !== DEFAULTS_PATH) {
    const stat = fs.lstatSync(primaryFile, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('Invalid primary defaults');
    if (stat) defaults = readJsonIfExists(primaryFile);
    else if (fs.existsSync(path.join(getRepoRoot(), '.git'))
        && fs.lstatSync(path.join(getRepoRoot(), '.git')).isFile()
        && path.resolve(getMainRepoRoot(getRepoRoot())) === path.resolve(repoRoot)) {
      throw new Error('Missing primary defaults');
    }
  }
  const architecturePath = path.join(repoRoot, 'architecture.config.json');
  if (fs.existsSync(architecturePath)) {
    const architecture = readJsonIfExists(architecturePath);
    defaults = deepMerge(defaults, { paths: require('../../../tooling/xirang/paths').derivePaths(architecture) });
  }
  let project = readJsonIfExists(localPath);
  let policyRoot = repoRoot;
  // Use the primary checkout's delivery policy throughout a linked worktree.
  const gitMarker = path.join(repoRoot, '.git');
  if (fs.existsSync(gitMarker) && fs.statSync(gitMarker).isFile()) {
    policyRoot = getMainRepoRoot(repoRoot);
    const primary = readJsonIfExists(path.join(policyRoot, 'agent.config.json'));
    if (primary.git?.mode === 'local' && !fs.existsSync(localPath)) project = primary;
    // Both declarations come from the primary checkout. A feature branch cannot
    // grant itself more capabilities or change its own delivery mode.
    project = { ...project, git: primary.git ?? defaults.git,
      autonomy: primary.autonomy };
  }
  const config = deepMerge(
    deepMerge(deepMerge(defaults, project), envOverrides(options.env || process.env)),
    cliOverrides(cli)
  );
  // A sparse checkout used by an unrelated legacy tool needs no autonomous
  // runtime. When inspecting or overriding policy, validate the primary defaults
  // separately from the worktree that supplied this copy of the script.
  if (project.autonomy !== undefined || options.primaryPolicy || policyRoot !== repoRoot) {
    const file = path.resolve(policyRoot, 'infra/templates/agent/config.example.json');
    const candidate = options.primaryPolicy && file === primaryFile ? defaults
      : file === DEFAULTS_PATH ? DEFAULT_CONFIG : readJsonIfExists(file);
    const policy = candidate.autonomy ?? DEFAULT_CONFIG.autonomy;
    if (policy !== undefined || project.autonomy !== undefined) {
      const { validateAutonomy } = require('./autonomy-config');
      // An older primary project has no approved autonomous defaults yet.
      if (candidate.autonomy === undefined && (policy?.enabled || policy?.actions?.length || policy?.targets?.length)) {
        throw new Error('Untrusted autonomy defaults');
      }
      const declared = project.autonomy;
      config.autonomy = validateAutonomy(declared === undefined ? policy
        : isPlainObject(declared) ? deepMerge(policy, declared) : declared);
    }
  }
  if (config.git !== undefined && (!isPlainObject(config.git)
      || !['remote', 'local'].includes(config.git.mode))) {
    throw new Error('git.mode must be remote or local');
  }
  return config;
}

function resolveFromRepo(repoRoot, relativePath) {
  if (!relativePath) return repoRoot;
  if (path.isAbsolute(relativePath)) return relativePath;
  return path.resolve(repoRoot, relativePath);
}

function isSameOrInside(parentPath, candidatePath) {
  const relative = path.relative(path.resolve(parentPath), path.resolve(candidatePath));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function validateContainerTopology(config, mainRoot) {
  const dirs = (config && config.containerDirs) || {};
  const worktrees = resolveFromRepo(mainRoot, dirs.worktrees || '../worktrees');
  const tmp = resolveFromRepo(mainRoot, dirs.tmp || '../tmp');
  if (isSameOrInside(worktrees, tmp)) {
    throw new Error(`invalid container topology: tmp must not equal or be inside worktrees (${tmp})`);
  }
  return { worktrees, tmp };
}

function resolveRuntimePath(config, mainRoot, configuredPath, fallbackSubdir) {
  const { tmp } = validateContainerTopology(config, mainRoot);
  const resolved = resolveFromRepo(mainRoot, configuredPath || path.join('../tmp', fallbackSubdir));
  if (!isSameOrInside(tmp, resolved)) {
    throw new Error(`invalid runtime path: ${resolved} must be inside container tmp ${tmp}`);
  }
  return resolved;
}

function resolveContainerPath(config, mainRoot, key) {
  validateContainerTopology(config, mainRoot);
  const configured = config && config.containerDirs && config.containerDirs[key];
  return resolveFromRepo(mainRoot, configured || `../${key}`);
}

function assertRealContainerDirectory(directoryPath, key) {
  const stat = fs.lstatSync(directoryPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`container directory ${key} must be a real directory: ${directoryPath}`);
  }
}

function ensureContainerDirectories(config, mainRoot, keys) {
  const requestedKeys = [...new Set(Array.isArray(keys) ? keys : [keys])];
  for (const key of requestedKeys) {
    if (!CONTAINER_DIRECTORY_KEYS.has(key)) {
      throw new Error(`unknown container directory key: ${key}`);
    }
  }

  const resolved = Object.fromEntries(
    requestedKeys.map((key) => [key, resolveContainerPath(config || {}, mainRoot, key)]),
  );
  for (const [key, directoryPath] of Object.entries(resolved)) {
    try {
      if (!fs.existsSync(directoryPath)) fs.mkdirSync(directoryPath, { recursive: true });
      assertRealContainerDirectory(directoryPath, key);
    } catch (error) {
      if (error && /^container directory /u.test(error.message)) throw error;
      throw new Error(
        `failed to initialize container directory ${key} (${directoryPath}): ${error.message}`,
        { cause: error },
      );
    }
  }
  return resolved;
}

module.exports = {
  DEFAULT_CONFIG,
  deepMerge,
  ensureContainerDirectories,
  getMainRepoRoot,
  getRepoRoot,
  getWorktreeRoot,
  loadConfig,
  parseCliArgs,
  resolveContainerPath,
  resolveFromRepo,
  resolveRuntimePath,
  resolveRepoRoot,
  validateContainerTopology,
};
