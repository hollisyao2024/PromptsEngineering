#!/usr/bin/env node
/**
 * Portable OPS shortcut dispatcher (owned by AgentRoles/OPS-ENGINEERING-EXPERT.md).
 *
 * This file owns the template-level semantics for client dev/build, local
 * service lifecycle, server build, /ship, /cd, /ci and /env. Real commands
 * stay in agent.config.json or environment variables; project-coupled scripts
 * are never used as an implicit fallback.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  getMainRepoRoot,
  getWorktreeRoot,
  ensureContainerDirectories,
  loadConfig,
  parseCliArgs,
} = require('../shared/config');
const { buildGitHubShellEnv } = require('../shared/github-auth');
const { exitOnHelp } = require('../shared/cli-help');
const { prepareShipGuard } = require('./deploy-guard-ship');

const ENV_ALIASES = {
  dev: 'dev',
  development: 'dev',
  staging: 'staging',
  stage: 'staging',
  prod: 'production',
  production: 'production',
};

const DEV_TARGET_ALIASES = {
  default: 'default',
  dev: 'default',
  local: 'default',
  saas: 'default',
  private: 'private',
  priv: 'private',
  enterprise: 'private',
};

const DEV_ACTIONS = {
  'dev-start': 'start',
  'dev-restart': 'restart',
  restart: 'restart',
  'dev-stop': 'stop',
  'dev-status': 'status',
  'dev-logs': 'logs',
};

const APP_ACTIONS = {
  'app-dev': 'dev',
  'app-build': 'build',
};

const PLATFORM_ALIASES = {
  mac: 'mac',
  macos: 'mac',
  darwin: 'mac',
  win: 'win',
  windows: 'win',
  win32: 'win',
  ios: 'ios',
  iphone: 'ios',
  android: 'android',
  linux: 'linux',
};

// --sha/--source select the deploy source. They reach a configured command only
// through its {source_args} placeholder, after strict validation, so the value
// can never inject shell syntax and is never silently dropped.
const SOURCE_ARGS_ACTIONS = new Set(['ship', 'cd']);
const FULL_SHA = /^[0-9a-f]{40}$/;
const SOURCE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

function resolveSourceArgs(cli, action, command) {
  const hasSha = cli.sha !== undefined;
  const hasSource = cli.source !== undefined;
  if (!hasSha && !hasSource) return { value: '' };
  if (!SOURCE_ARGS_ACTIONS.has(action)) return { error: '--sha/--source are only supported for ship and cd' };
  if (hasSha && hasSource) return { error: 'use either --sha or --source, not both' };
  if (hasSha) {
    if (typeof cli.sha !== 'string' || !FULL_SHA.test(cli.sha)) {
      return { error: '--sha must be a full 40-character lowercase commit SHA' };
    }
  } else if (
    typeof cli.source !== 'string'
    || !SOURCE_REF.test(cli.source)
    || cli.source.includes('..')
    || cli.source.endsWith('/')
    || cli.source.endsWith('.lock')
  ) {
    return { error: '--source must be a plain git ref ([A-Za-z0-9._/-], no leading -, no ..)' };
  }
  if (!String(command || '').includes('{source_args}')) {
    return { error: `the configured ${action} command does not declare {source_args}, so it cannot receive --sha/--source` };
  }
  return { value: hasSha ? `--sha=${cli.sha}` : `--source=${cli.source}` };
}

function normalizeEnv(env) {
  if (!env) return '';
  return ENV_ALIASES[String(env).toLowerCase()] || String(env).toLowerCase();
}

function normalizeDevTarget(target) {
  if (!target) return '';
  const normalized = String(target).toLowerCase();
  return DEV_TARGET_ALIASES[normalized] || normalized;
}

function normalizePlatform(platform) {
  if (!platform) return '';
  const normalized = String(platform).toLowerCase();
  return PLATFORM_ALIASES[normalized] || normalized;
}

function envLabel(env) {
  return env === 'production' ? 'prod' : env;
}

function readCommand(value, selector, options = {}) {
  const { fallbackDefault = false } = options;
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    if (selector) return value[selector] || value[envLabel(selector)] || '';
    if (fallbackDefault) return value.default || value.saas || value.dev || '';
  }
  return '';
}

function readTargetCommand(value, target, options = {}) {
  const { fallbackDefault = false } = options;
  if (!value) return '';
  if (typeof value === 'string') return target ? '' : value;
  if (typeof value !== 'object') return '';
  if (target) return value[target] || '';
  if (!fallbackDefault) return '';
  return value.default || value.saas || value.dev || '';
}

function readProfiledEnvCommand(value, env, target) {
  if (!value) return '';
  if (target) return readCommand(value[target], env);
  if (value.default && typeof value.default === 'object') return readCommand(value.default, env);
  return readCommand(value, env);
}

function readAppCommand(config, action, platform, target) {
  const commands = (config.app && config.app.commands) || {};
  const platformCommands = commands[action] || {};
  return readTargetCommand(platformCommands[platform], target, { fallbackDefault: true });
}

function collectPositionals(argv = []) {
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (raw.startsWith('--')) {
      if (!raw.includes('=') && argv[i + 1] && !argv[i + 1].startsWith('--')) i += 1;
      continue;
    }
    positionals.push(raw);
  }
  return positionals;
}

// Options an app shortcut accepts; any other --<name> must be a configured variant.
// Includes the loadConfig CLI overrides so existing invocations keep working.
const APP_KNOWN_OPTIONS = new Set([
  'action', 'platform', 'os', 'target', 'dev-target', 'devTarget', 'profile', 'edition',
  'env', 'environment', 'dry-run', 'dryRun', 'quick', 'help',
  'project', 'project-name', 'projectName', 'base', 'base-branch', 'baseBranch', 'executor',
  'bootstrap', 'skip-bootstrap', 'skipBootstrap', 'worktrees-dir', 'worktreesDir',
  'app-dir', 'appDir', 'primary-app', 'primaryApp', 'web-app-dir', 'webAppDir', 'database-dir', 'databaseDir',
]);
const EXPLICIT_TARGET_OPTIONS = new Set(['target', 'dev-target', 'devTarget', 'profile', 'edition']);

// Profiles are a separate dimension from variants: /private appends --target=private,
// and an app variant composes with it as the flat key `<profile>:<variant>`.
const APP_PROFILES = new Set(['default', 'private']);

/**
 * Splits an app target name into { profile, variant }. `private:store` yields both,
 * a bare profile name yields only the profile, anything else is a variant.
 * Returns { error } for a composite whose prefix is not a known profile.
 */
function splitAppTarget(name) {
  const colon = name.indexOf(':');
  if (colon === -1) return APP_PROFILES.has(name) ? { profile: name } : { variant: name };
  const profile = normalizeDevTarget(name.slice(0, colon));
  const variant = name.slice(colon + 1).toLowerCase();
  if (!APP_PROFILES.has(profile) || !variant || variant.includes(':') || APP_PROFILES.has(variant)) {
    return { error: `invalid target ${name}; use <profile>:<variant> with profile default or private` };
  }
  return { profile, variant };
}

/**
 * Resolves the `--<variant>` shorthand of an app command (`/build app mac --dmg`
 * equals `--target=dmg`) and composes it with the profile (`/private build app mac --dmg`
 * resolves the `private:dmg` key). `platformCommand` is the configured
 * app.commands.<action>.<platform> value; its non-profile keys, and the variant part of
 * `<profile>:<variant>` keys, are the shorthand variants. Unknown options, positional
 * extras, two different profiles and two different variants fail closed instead of
 * being silently ignored.
 * Returns { target } ('' when no variant was given, so the explicit profile target
 * stays in charge) or { error }.
 */
function resolveAppVariant(argv = [], platformCommand) {
  const keys = platformCommand && typeof platformCommand === 'object' ? Object.keys(platformCommand) : [];
  const variants = [];
  for (const key of keys) {
    const parsed = splitAppTarget(key.toLowerCase());
    if (parsed.variant && !variants.includes(parsed.variant)) variants.push(parsed.variant);
  }
  // A configured profile key (e.g. `private`) stays usable as `--private`, as before.
  const profileShorthands = keys.filter((key) => APP_PROFILES.has(key) && key !== 'default');
  const available = variants.length > 0 ? `available variants: ${variants.join(', ')}` : 'this platform has no variants';
  const profiles = [];
  const chosen = [];
  let shorthand = false;
  const record = (parsed) => {
    if (parsed.profile && !profiles.includes(parsed.profile)) profiles.push(parsed.profile);
    if (parsed.variant && !chosen.includes(parsed.variant)) chosen.push(parsed.variant);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    if (raw === '--') break;
    if (!raw.startsWith('--')) return { error: `unexpected argument ${raw}; ${available}` };
    const eq = raw.indexOf('=');
    const name = raw.slice(2, eq === -1 ? undefined : eq);
    const next = argv[i + 1];
    const hasSeparateValue = eq === -1 && next !== undefined && !String(next).startsWith('--');
    const value = eq !== -1 ? raw.slice(eq + 1) : (hasSeparateValue ? String(next) : true);
    if (hasSeparateValue) i += 1;
    if (APP_KNOWN_OPTIONS.has(name)) {
      if (EXPLICIT_TARGET_OPTIONS.has(name) && typeof value === 'string' && value) {
        const parsed = splitAppTarget(normalizeDevTarget(value));
        if (parsed.error) return { error: parsed.error };
        record(parsed);
      }
      continue;
    }
    const lowered = name.toLowerCase();
    if (value === true && profileShorthands.includes(lowered)) {
      record({ profile: lowered });
      continue;
    }
    if (value !== true || !variants.includes(lowered)) return { error: `unknown option --${name}; ${available}` };
    record({ variant: lowered });
    shorthand = true;
  }
  if (profiles.length > 1) return { error: `conflicting profiles: ${profiles.join(', ')}` };
  if (chosen.length > 1) return { error: `conflicting variants: ${chosen.join(', ')}` };
  const profile = profiles[0] && profiles[0] !== 'default' ? profiles[0] : '';
  const variant = chosen[0] || '';
  // Without a variant, or with a lone explicit --target=<variant>, main() already
  // selects the command from the explicit target; only compositions need a result.
  if (!variant || (!shorthand && profiles.length === 0)) return { target: '' };
  return { target: profile ? `${profile}:${variant}` : variant };
}

function templateCommand(command, vars) {
  return command.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : '';
  });
}

function quoteShellArg(value) {
  const text = String(value || '');
  if (/^[A-Za-z0-9_/@%+=:,.;\\.-]+$/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

function resolveRuntimeCommand(command, runtime = process.execPath) {
  return String(command || '').replace(/^(\s*)node(?:\.exe)?(?=\s)/i, (_, leading) => {
    return `${leading}${quoteShellArg(runtime)}`;
  });
}

function resolveBashCommand(command, options = {}) {
  const text = String(command || '');
  if (!/^\s*bash(?=\s)/i.test(text) || (options.platform || process.platform) !== 'win32') return text;

  const exists = options.exists || fs.existsSync;
  const candidates = [
    options.bashPath || process.env.BASH_PATH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  ].filter(Boolean);
  const bashPath = candidates.find((candidate) => exists(candidate));
  if (!bashPath) return '';

  return text.replace(/^(\s*)bash(?=\s)/i, (_, leading) => `${leading}${quoteShellArg(bashPath)}`);
}

function ensureRunDir(config, mainRoot) {
  const { tmp: tmpDir } = ensureContainerDirectories(config, mainRoot, ['tmp']);
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
  const runDir = path.join(tmpDir, 'ops-runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  return runDir;
}

function block(reason, nextManualAction, meta = {}) {
  console.error('STATUS=BLOCKED');
  for (const [key, value] of Object.entries(meta)) {
    if (value !== undefined && value !== '') console.error(`${key.toUpperCase()}=${value}`);
  }
  console.error(`REASON=${reason}`);
  console.error(`NEXT_MANUAL_ACTION=${nextManualAction}`);
  process.exit(1);
}

function commandForAction(config, cli, action, env, commandTarget = '', platform = '') {
  const commands = (config.ops && config.ops.commands) || {};
  const workflows = (config.ops && config.ops.workflows) || {};
  const healthCheck = (config.ops && config.ops.healthCheck) || {};
  const devServerCommands = (config.devServer && config.devServer.commands) || {};

  if (action === 'build') return readProfiledEnvCommand(commands.build, env, commandTarget);
  if (action === 'ship') return readProfiledEnvCommand(commands.ship, env, commandTarget);
  if (action === 'cd') return readCommand(commands.cd, env);
  if (action === 'ci-run') return readCommand(commands.ciRun || workflows.ci, env);
  if (action === 'ci-status') return readCommand(commands.ciStatus, env);
  if (action === 'env-check') return readCommand(commands.envCheck || healthCheck, env);
  if (action === 'env-status') return readCommand(commands.envStatus);

  if (Object.prototype.hasOwnProperty.call(DEV_ACTIONS, action)) {
    const devCommand = DEV_ACTIONS[action];
    return (
      readTargetCommand(devServerCommands[devCommand], commandTarget, { fallbackDefault: true }) ||
      (devCommand === 'restart' && !commandTarget ? config.devServer && config.devServer.command : '') ||
      ''
    );
  }

  if (Object.prototype.hasOwnProperty.call(APP_ACTIONS, action)) {
    return readAppCommand(config, APP_ACTIONS[action], platform, commandTarget);
  }

  if (cli.command) return cli.command;
  return '';
}

function actionRequiresEnv(action) {
  return ['build', 'ship', 'cd', 'env-check'].includes(action);
}

function actionRequiresDeployEnabled(action) {
  return ['ship', 'cd'].includes(action);
}

// The devops -> ops rename has no aliases: stale project config fails closed with a migration hint.
function findRenamedOpsSettings(config, env = process.env) {
  if (config && Object.prototype.hasOwnProperty.call(config, 'devops')) {
    return {
      reason: 'agent.config.json 的 devops 节已更名为 ops',
      next: '把 agent.config.json 顶层 devops 节整体改名为 ops（含 commands、workflows、healthCheck、rollbackGuard、deployEnabled），并删除 features.devopsDeploy。',
    };
  }
  if (env && Object.prototype.hasOwnProperty.call(env, 'AGENT_DEVOPS_DEPLOY_ENABLED')) {
    return {
      reason: '环境变量 AGENT_DEVOPS_DEPLOY_ENABLED 已更名为 AGENT_OPS_DEPLOY_ENABLED',
      next: '改用 AGENT_OPS_DEPLOY_ENABLED，并从环境中移除 AGENT_DEVOPS_DEPLOY_ENABLED。',
    };
  }
  return null;
}

// Nested shortcuts inherit their caller chain through this variable.
const OPS_CALL_STACK_ENV = 'AGENT_OPS_CALL_STACK';

// One call per action/platform/profile/env; fixed positions keep env and profile
// apart, trailing empty fields are dropped for readability.
function opsCallKey(action, env = '', target = '', platform = '') {
  return [action, platform, target, env].join(':').replace(/:+$/, '');
}

// The key space is finite, so any endless loop must revisit a key: e.g. a
// devServer.commands entry of "pnpm dev:status" whose package.json alias calls
// back into ops-run. Different nested shortcuts stay allowed.
function detectRecursiveCall(stackValue, key) {
  const stack = String(stackValue || '').split(',').filter(Boolean);
  return { recursive: stack.includes(key), stack: [...stack, key] };
}

function main(authority) {
  if (!require('../shared/autonomy-policy').guardExecution('ops', authority)) return;
  const argv = process.argv.slice(2);
  const cli = parseCliArgs(argv);
  const action = String(cli.action || '').toLowerCase();
  const isDevAction = Object.prototype.hasOwnProperty.call(DEV_ACTIONS, action);
  const isAppAction = Object.prototype.hasOwnProperty.call(APP_ACTIONS, action);
  const positionals = collectPositionals(argv);
  const positionalTarget = positionals.find((value) => value && !String(value).startsWith('-'));
  const explicitEnv = cli.env || cli.environment;
  let commandTarget = normalizeDevTarget(
    cli.devTarget || cli.profile || cli.edition || ((isDevAction || isAppAction || explicitEnv) ? cli.target : '')
  );
  const env = normalizeEnv(explicitEnv || ((isDevAction || isAppAction) ? '' : cli.target));
  const platform = normalizePlatform(cli.platform || cli.os);
  const quick = Boolean(cli.quick || cli['quick']);
  const mainRoot = getMainRepoRoot(process.cwd());
  const repoRoot = getWorktreeRoot(process.cwd());
  const config = loadConfig({ repoRoot, cli });
  const runDir = ensureRunDir(config, mainRoot);

  const renamed = findRenamedOpsSettings(config);
  if (renamed) block(renamed.reason, renamed.next, { action, run_dir: runDir });

  if (!action) {
    block(
      'missing --action',
      'Run with --action=app-dev|app-build|build|ship|cd|ci-run|ci-status|env-check|env-status|dev-restart',
      { run_dir: runDir }
    );
  }

  if (isAppAction && platform) {
    const appCommands = (config.app && config.app.commands && config.app.commands[APP_ACTIONS[action]]) || {};
    const variant = resolveAppVariant(argv, appCommands[platform]);
    if (variant.error) {
      block(variant.error, 'Pick one variant: --<variant>, --target=<variant> or --target <variant>, as configured in agent.config.json app.commands.', {
        action,
        platform,
        run_dir: runDir,
      });
    }
    if (variant.target) commandTarget = variant.target;
  }

  const callChain = detectRecursiveCall(process.env[OPS_CALL_STACK_ENV], opsCallKey(action, env, commandTarget, platform));
  if (callChain.recursive) {
    block(
      `recursive ops shortcut: ${callChain.stack.join(' -> ')}`,
      'Point devServer.commands, app.commands or ops.commands at the real command; it must not call the same shortcut again (for example a package.json dev:* alias that runs ops-run.js).',
      { action, env, platform, target: commandTarget, call_stack: callChain.stack.join(' -> '), run_dir: runDir }
    );
  }

  if (actionRequiresEnv(action) && !env) {
    block('missing --env', 'Pass --env=dev|staging|production.', {
      action,
      run_dir: runDir,
    });
  }

  if (isAppAction && !platform) {
    block('missing --platform', 'Pass --platform=mac|win|ios|android|linux.', {
      action,
      target: commandTarget,
      run_dir: runDir,
    });
  }

  if (actionRequiresDeployEnabled(action) && !(config.ops && config.ops.deployEnabled)) {
    block(
      'ops.deployEnabled=false',
      'Set ops.deployEnabled=true and ops.commands in agent.config.json before running deployment shortcuts.',
      { action, env, run_dir: runDir }
    );
  }

  if (isDevAction && positionalTarget) {
    block(
      'dev action positional targets are not supported',
      'Use the user shortcut /private restart for the private service, or a project-defined profile shortcut.',
      { action, target: normalizeDevTarget(positionalTarget), run_dir: runDir }
    );
  }

  const rawCommand = commandForAction(config, cli, action, env, commandTarget, platform);
  if (authority !== undefined && (action === 'ship' || action === 'cd')) {
    const status = require('./autonomy-release').release({ cwd: repoRoot, config, action, env, rawCommand, authority, argv });
    console.log('EXTERNAL_STATUS=' + status);
    if (status !== 'VERIFIED') {
      console.error('STATUS=BLOCKED\nSUMMARY=External delivery not verified\nNEXT_ACTION=Recheck the recorded operation and target.');
      process.exitCode = 1;
    } else console.log('STATUS=OK\nSUMMARY=Deployment and business path verified\nNEXT_ACTION=Check remaining acceptance.');
    return;
  }
  if (!rawCommand) {
    const dimensions = [platform, commandTarget, env].filter(Boolean);
    const suffix = dimensions.length > 0 ? `:${dimensions.join(':')}` : '';
    block(
      `no command configured for ${action}${suffix}`,
      'Add the command under agent.config.json app.commands, devServer.commands, or ops.commands.',
      { action, env, platform, target: commandTarget, run_dir: runDir }
    );
  }

  const sourceArgs = resolveSourceArgs(cli, action, rawCommand);
  if (sourceArgs.error) {
    block(sourceArgs.error, 'Pass --sha=<40-hex> or --source=<ref> only to a ship/cd command whose agent.config.json entry contains {source_args}.', {
      action,
      env,
      target: commandTarget,
      run_dir: runDir,
    });
  }
  const dryRun = Boolean(cli.dryRun || cli['dry-run']);
  // A command that declares {dry_run_arg} runs its own dry-run (verification
  // without side effects); other commands are only printed.
  const delegatedDryRun = dryRun && rawCommand.includes('{dry_run_arg}');

  const commandContainerDirs = ensureContainerDirectories(
    config,
    mainRoot,
    ['tmp', 'cache', 'artifacts'],
  );

  const commandEnvFor = (extra = {}) => buildGitHubShellEnv({
    repoRoot,
    cwd: repoRoot,
    // This environment belongs to an entire build/deploy command, not just GitHub.
    // Actual GitHub callers discover proxies at their own network boundary.
    discoverProxy: false,
    env: {
      ...process.env,
      AGENT_OPS_ACTION: action,
      AGENT_ENV: env,
      AGENT_TARGET: commandTarget,
      AGENT_PLATFORM: platform,
      AGENT_QUICK: quick ? '1' : '0',
      SKIP_CI: quick ? 'true' : process.env.SKIP_CI,
      AGENT_RUN_DIR: runDir,
      AGENT_ARTIFACTS_DIR: commandContainerDirs.artifacts,
      AGENT_CACHE_DIR: commandContainerDirs.cache,
      AGENT_TMP_DIR: commandContainerDirs.tmp,
      [OPS_CALL_STACK_ENV]: callChain.stack.join(','),
      ...extra,
    },
  });

  // Cross-machine rollback guard + deploy lease (AgentRoles/Handbooks/OPS-ENGINEERING-EXPERT.playbook.md).
  const guardMeta = { action, env, target: commandTarget, run_dir: runDir };
  const shipGuard = prepareShipGuard({ config, cli, action, env, target: commandTarget, rawCommand, repoRoot, dryRun, commandEnvFor });
  for (const line of shipGuard.lines) console.log(line);
  if (shipGuard.failure) block(shipGuard.failure.reason, shipGuard.failure.next, { ...guardMeta, code: shipGuard.failure.code });
  if (shipGuard.released) {
    console.log('STATUS=OK');
    return;
  }
  const guarded = shipGuard.guarded;
  if (guarded) sourceArgs.value = `--sha=${guarded.targetSha}`;

  const runtimeCommand = resolveRuntimeCommand(templateCommand(rawCommand, {
    action,
    env,
    target: commandTarget,
    platform,
    env_short: envLabel(env),
    target_short: commandTarget,
    repo: repoRoot,
    main_repo: mainRoot,
    artifacts: commandContainerDirs.artifacts,
    cache: commandContainerDirs.cache,
    tmp: commandContainerDirs.tmp,
    source_args: sourceArgs.value,
    dry_run_arg: delegatedDryRun ? '--dry-run' : '',
  }).replace(/[ \t]+$/, ''));
  const command = resolveBashCommand(runtimeCommand);
  if (!command) {
    block(
      'Windows requires a Bash runtime for the configured deployment command',
      'Install Git for Windows (Git Bash), or set BASH_PATH to a bash.exe path, then rerun the shortcut.',
      { action, env, platform, target: commandTarget, run_dir: runDir }
    );
  }

  const result = {
    action,
    env,
    target: commandTarget,
    platform,
    command,
    cwd: repoRoot,
    run_dir: runDir,
    dry_run: dryRun,
    dry_run_mode: dryRun ? (delegatedDryRun ? 'delegated' : 'print-only') : '',
    source_args: sourceArgs.value,
    quick,
    deploy_guard: shipGuard.summary,
  };
  fs.writeFileSync(path.join(runDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);

  console.log(result.dry_run ? 'STATUS=DRY_RUN' : 'STATUS=RUNNING');
  console.log(`ACTION=${action}`);
  if (env) console.log(`ENV=${env}`);
  if (platform) console.log(`PLATFORM=${platform}`);
  if (commandTarget) console.log(`TARGET=${commandTarget}`);
  console.log(`RUN_DIR=${runDir}`);
  console.log(`CWD=${repoRoot}`);
  if (sourceArgs.value) console.log(`SOURCE_ARGS=${sourceArgs.value}`);
  if (dryRun) console.log(`DRY_RUN_MODE=${delegatedDryRun ? 'DELEGATED' : 'PRINT_ONLY'}`);
  console.log(`COMMAND=${command}`);
  if (quick) console.log('QUICK=1');

  if (dryRun && !delegatedDryRun) return;

  const commandEnv = commandEnvFor(guarded ? { AGENT_DEPLOY_SHA: guarded.targetSha } : {});

  const executed = shipGuard.execute(() => {
    const run = spawnSync(command, { cwd: repoRoot, env: commandEnv, shell: true, stdio: 'inherit' });
    return typeof run.status === 'number' ? run.status : 1;
  });
  if (executed) {
    for (const line of executed.lines) console.log(line);
    if (executed.failure) block(executed.failure.reason, executed.failure.next, { ...guardMeta, platform, code: executed.failure.code });
    console.log('STATUS=OK');
    return;
  }

  const spawned = spawnSync(command, {
    cwd: repoRoot,
    env: commandEnv,
    shell: true,
    stdio: 'inherit',
  });

  if (spawned.status !== 0) {
    block(`command exited with ${spawned.status}`, 'Inspect RUN_DIR and the command output, then fix configuration or target environment.', {
      action,
      env,
      target: commandTarget,
      platform,
      run_dir: runDir,
    });
  }

  if (!dryRun) console.log('STATUS=OK');
}

if (require.main === module) {
  exitOnHelp('Usage: pnpm agent -- dev|app|build|ship|cd|ci|env|private ...\n\nRun a configured OPS shortcut command (see AgentRoles/OPS-ENGINEERING-EXPERT.md).');
  main();
}

module.exports = {
  main,
  collectPositionals,
  commandForAction,
  detectRecursiveCall,
  findRenamedOpsSettings,
  normalizeDevTarget,
  normalizePlatform,
  opsCallKey,
  readCommand,
  readProfiledEnvCommand,
  readTargetCommand,
  resolveAppVariant,
  resolveBashCommand,
  resolveRuntimeCommand,
  resolveSourceArgs,
  templateCommand,
};
