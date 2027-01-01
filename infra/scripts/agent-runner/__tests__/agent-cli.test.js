'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveCommand } = require('../agent-cli');

// qa 帮助行的完整有序子命令清单。新增子命令只在末尾追加一行，
// 断言行保持不变，避免 qa integrity 把每次扩展判为“断言被改写”。
const QA_HELP_SUBCOMMANDS = Object.freeze([
  'plan',
  'automate',
  'paths',
  'run',
  'verify',
  'merge',
  'integrity',
  'design',
  'repro',
  'mutate',
  'setup',
  'eval',
]);

test('unified agent CLI routes stable workflow commands', () => {
  assert.deepEqual(resolveCommand(['task', 'resume', '--auto']), {
    script: 'infra/scripts/agent-runner/agent-task.js',
    args: ['resume', '--auto'],
  });
  assert.deepEqual(resolveCommand(['worktree', 'new', '--desc', 'demo']), {
    script: 'infra/scripts/worktree-tools/worktree-new.js',
    args: ['--desc', 'demo'],
  });
  assert.deepEqual(resolveCommand(['worktree', 'audit', '--apply']), {
    script: 'infra/scripts/worktree-tools/worktree-audit-cli.js',
    args: ['--apply'],
  });
  assert.deepEqual(resolveCommand(['qa', 'verify']), {
    script: 'infra/scripts/qa-tools/qa-verify.js',
    args: [],
  });
  assert.deepEqual(resolveCommand(['template', 'sync', '--dry-run']), {
    script: 'infra/scripts/setup/template-sync.js',
    args: ['--dry-run'],
  });
  assert.deepEqual(resolveCommand(['finish']), {
    script: 'infra/scripts/tdd-tools/tdd-finish.js',
    args: [],
  });
  assert.deepEqual(resolveCommand(['test', '--file', 'tests/unit.test.js', '--', 'node', '--test']), {
    script: 'infra/scripts/agent-runner/targeted-test.js',
    args: ['--file', 'tests/unit.test.js', '--', 'node', '--test'],
  });
  assert.deepEqual(resolveCommand(['app', 'dev', '--platform=mac']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=app-dev', '--platform=mac'],
  });
  assert.deepEqual(resolveCommand(['app', 'build', '--platform=win']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=app-build', '--platform=win'],
  });
  assert.deepEqual(resolveCommand(['build', 'server', '--env=production']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=build', '--env=production'],
  });
  assert.deepEqual(resolveCommand(['private', 'restart']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=dev-restart', '--target=private'],
  });
  assert.deepEqual(resolveCommand(['dev', 'app', 'mac']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=app-dev', '--platform=mac'],
  });
  assert.deepEqual(resolveCommand(['build', 'app', 'win']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=app-build', '--platform=win'],
  });
  assert.deepEqual(resolveCommand(['build', 'prod']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=build', '--env=prod'],
  });
  assert.deepEqual(resolveCommand(['private', 'dev', 'app', 'mac']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=app-dev', '--platform=mac', '--target=private'],
  });
  assert.deepEqual(resolveCommand(['private', 'build', 'app', 'win']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=app-build', '--platform=win', '--target=private'],
  });
  assert.deepEqual(resolveCommand(['private', 'build', 'prod']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=build', '--env=prod', '--target=private'],
  });
  assert.deepEqual(resolveCommand(['private', 'ship', 'prod']), {
    script: 'infra/scripts/ops-tools/ops-run.js',
    args: ['--action=ship', '--env=prod', '--target=private'],
  });
});

test('unified agent CLI routes cd, ci and env shortcuts to the OPS runner and lists them in help', () => {
  const { main } = require('../agent-cli');
  const runner = 'infra/scripts/ops-tools/ops-run.js';
  assert.deepEqual(resolveCommand(['cd', 'staging', '--dry-run']), {
    script: runner,
    args: ['--action=cd', '--env=staging', '--dry-run'],
  });
  assert.deepEqual(resolveCommand(['cd', 'production', '--sha=abc']), {
    script: runner,
    args: ['--action=cd', '--env=production', '--sha=abc'],
  });
  assert.deepEqual(resolveCommand(['ci', 'run']), { script: runner, args: ['--action=ci-run'] });
  assert.deepEqual(resolveCommand(['ci', 'status', '--quick']), { script: runner, args: ['--action=ci-status', '--quick'] });
  assert.deepEqual(resolveCommand(['env', 'check', 'staging']), {
    script: runner,
    args: ['--action=env-check', '--env=staging'],
  });
  assert.deepEqual(resolveCommand(['env', 'status']), { script: runner, args: ['--action=env-status'] });
  assert.deepEqual(resolveCommand(['env', 'guard']), { script: 'infra/scripts/ops-tools/deploy-guard-readiness.js', args: [] });

  assert.throws(() => resolveCommand(['cd']), /cd requires staging or production/u);
  assert.throws(() => resolveCommand(['ci']), /ci requires run or status/u);
  assert.throws(() => resolveCommand(['ci', 'deploy']), /ci requires run or status/u);
  assert.throws(() => resolveCommand(['env']), /env requires check <env>, status or guard/u);
  assert.throws(() => resolveCommand(['env', 'check']), /env requires check <env>, status or guard/u);
  assert.throws(() => resolveCommand(['env', 'reset']), /env requires check <env>, status or guard/u);
  // The OPS runner has no private profile for cd/ci/env, so the private prefix keeps rejecting them.
  for (const action of ['cd', 'ci', 'env']) {
    assert.throws(() => resolveCommand(['private', action, 'staging']), /private requires/u);
  }

  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    assert.equal(main(['--help']), 0);
  } finally {
    console.log = originalLog;
  }
  const help = lines.join('\n');
  assert.match(help, /cd <staging\|production>/u);
  assert.match(help, /ci <run\|status>/u);
  assert.match(help, /env <check <env>\|status>/u);
});

test('unified agent CLI routes cloud session commands and lists them in help', () => {
  const { main } = require('../agent-cli');
  for (const action of ['bootstrap', 'setup-script', 'doctor']) {
    assert.deepEqual(resolveCommand(['cloud', action, '--json']), {
      script: 'infra/scripts/setup/cloud-session.js',
      args: [action, '--json'],
    });
  }
  assert.throws(() => resolveCommand(['cloud']), /cloud requires bootstrap, setup-script, or doctor/u);
  assert.throws(() => resolveCommand(['cloud', 'nope']), /cloud requires bootstrap, setup-script, or doctor/u);

  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    assert.equal(main(['--help']), 0);
  } finally {
    console.log = originalLog;
  }
  assert.match(lines.join('\n'), /cloud <bootstrap\|setup-script\|doctor>/u);
});

test('unified agent CLI routes tdd commit to the GH_TOKEN-identity commit entry and lists it in help', () => {
  const { main } = require('../agent-cli');
  assert.deepEqual(resolveCommand(['tdd', 'commit', '-m', 'feat: x', '--no-verify']), {
    script: 'infra/scripts/tdd-tools/tdd-commit.js',
    args: ['-m', 'feat: x', '--no-verify'],
  });

  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    assert.equal(main(['--help']), 0);
  } finally {
    console.log = originalLog;
  }
  assert.match(lines.join('\n'), /tdd <sync\|push\|commit\|review-gate\|finish\|guard>/u);
});

test('unified agent CLI routes qa paths and qa run to the business-test entries and lists them in help', () => {
  const { main } = require('../agent-cli');
  assert.deepEqual(resolveCommand(['qa', 'paths']), {
    script: 'infra/scripts/qa-tools/qa-paths.js',
    args: [],
  });
  assert.deepEqual(resolveCommand(['qa', 'run']), {
    script: 'infra/scripts/qa-tools/qa-run.js',
    args: [],
  });
  assert.deepEqual(resolveCommand(['--', 'qa', 'run', '--help']), {
    script: 'infra/scripts/qa-tools/qa-run.js',
    args: ['--help'],
  });
  assert.deepEqual(resolveCommand(['qa', 'verify']), {
    script: 'infra/scripts/qa-tools/qa-verify.js',
    args: [],
  });
  assert.deepEqual(resolveCommand(['qa', 'integrity', 'check']), {
    script: 'infra/scripts/qa-tools/qa-integrity.js',
    args: ['check'],
  });
  assert.deepEqual(resolveCommand(['qa', 'design', 'check']), {
    script: 'infra/scripts/qa-tools/qa-design.js',
    args: ['check'],
  });
  assert.deepEqual(resolveCommand(['qa', 'repro', '--bug', 'BUG-USER-001']), {
    script: 'infra/scripts/qa-tools/qa-repro.js',
    args: ['--bug', 'BUG-USER-001'],
  });
  assert.deepEqual(resolveCommand(['qa', 'mutate', 'accept', '--mutant', 'm4']), {
    script: 'infra/scripts/qa-tools/qa-mutate.js',
    args: ['accept', '--mutant', 'm4'],
  });

  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    assert.equal(main(['--help']), 0);
  } finally {
    console.log = originalLog;
  }
  // 帮助里有且只有一行 qa 用法，且须与完整有序清单逐字相等。
  const qaUsage = lines.join('\n').split('\n').map((line) => line.trim()).filter((line) => line.startsWith('qa <'));
  assert.deepEqual(qaUsage, [`qa <${QA_HELP_SUBCOMMANDS.join('|')}>`]);
});

test('unified agent CLI help points Windows callers at the direct node entry for fragile arguments', () => {
  const { main } = require('../agent-cli');
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    assert.equal(main(['--help']), 0);
  } finally {
    console.log = originalLog;
  }
  const help = lines.join('\n');
  assert.match(help, /^Windows:/mu);
  // pnpm forwards script arguments through cmd.exe on Windows and corrupts them before this CLI runs.
  assert.match(help, /newline/u);
  assert.match(help, /%VAR%/u);
  assert.match(help, /backslash/u);
  // Windows PowerShell 5.1 strips embedded double quotes for every native command, node included.
  assert.match(help, /PowerShell 5\.1/u);
  assert.match(help, /node infra\/scripts\/agent-runner\/agent-cli\.js <command> \[args\]/u);
  assert.match(help, /node infra\/scripts\/agent-runner\/agent-cli\.js --% <command> \[args\]/u);
});

test('unified agent CLI direct node entry forwards fragile arguments to the routed script unchanged', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-argv-'));
  try {
    const script = path.join(cwd, 'infra/scripts/agent-runner/agent-task.js');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    const fragile = [
      '--evidence', 'TEST_SCOPE_DECISION={"version":1,"impact_paths":["a b"],"reason":"中文 理由"}',
      '--next', 'line1\nline2 C:\\dir\\x "q" 100% %USERNAME% end\\',
    ];
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../agent-cli.js'), 'task', 'checkpoint', ...fragile], {
      cwd,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ['checkpoint', ...fragile]);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('private service shortcut only accepts lifecycle actions', () => {
  assert.throws(() => resolveCommand(['private', 'unknown']), /private requires/u);
});

test('unified agent CLI rejects unknown routes', () => {
  assert.throws(() => resolveCommand(['unknown']), /unknown agent command/u);
});

test('unified agent CLI only treats help flags before the forwarded command separator as CLI help', () => {
  const { isHelpRequest } = require('../agent-cli');
  assert.equal(isHelpRequest([]), true);
  assert.equal(isHelpRequest(['--help']), true);
  assert.equal(isHelpRequest(['tdd', 'sync', '-h']), true);
  assert.equal(isHelpRequest(['task', 'exec', '--task', 'demo', '--name', 'ls', '--', 'ls', '-h']), false);
  assert.equal(isHelpRequest(['test', '--file', 'a.test.js', '--', 'node', '--test', '--help']), false);
});

test('unified agent CLI fails when the routed script is killed by a signal', () => {
  const os = require('node:os');
  const { exitCodeFor } = require('../agent-cli');
  assert.equal(exitCodeFor({ status: null, signal: 'SIGKILL' }), 128 + os.constants.signals.SIGKILL);
  assert.equal(exitCodeFor({ status: 2, signal: null }), 2);
});

// /tdd review-gate was documented in the tdd-tools README but had no unified-CLI route, so `pnpm agent -- tdd
// review-gate` was rejected as an unknown command.
test('unified agent CLI routes tdd review-gate to the review gate entry', () => {
  assert.deepEqual(resolveCommand(['tdd', 'review-gate', '--base', 'main', '--record', 'required']), {
    script: 'infra/scripts/tdd-tools/tdd-review-gate.js',
    args: ['--base', 'main', '--record', 'required'],
  });
});

// `pnpm agent -- architecture check` in a project that never pulled the architecture package used to crash with a
// MODULE_NOT_FOUND stack. The CLI checks the routed script first and names the command that installs it.
test('unified agent CLI blocks with a next action when the routed script is not installed', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xirang-cli-missing-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../agent-cli.js'), 'architecture', 'check'], {
    cwd, encoding: 'utf8', stdio: 'pipe',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^STATUS=BLOCKED$/mu);
  assert.match(result.stderr, /^REASON=.*architecture\/scripts\/cli\.js.*not installed/mu);
  assert.match(result.stderr, /^NEXT_ACTION=pnpm agent -- template sync --include architecture$/mu);
  assert.doesNotMatch(result.stderr, /MODULE_NOT_FOUND|at Module\._/u);
});
