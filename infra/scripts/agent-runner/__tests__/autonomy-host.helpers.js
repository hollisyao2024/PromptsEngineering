'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { replay } = require('./autonomy-replay.helpers');
const { primaryContext, readLocalTasks } = require('../autonomy-inspect');
const task = require('../agent-task');

function localHost(t, overrides = {}) {
  const s = replay(t, 'local');
  const cwd = s.projectRoot;
  const options = { cwd, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 30000 };
  const git = (...args) => execFileSync('git', args, options).trim();
  const budget = { maxConcurrent: 1, maxTasks: 3, maxMinutes: 5, maxCalls: 0, maxCostMicros: 0 };
  const autonomy = { enabled: true, mode: 'execute', actions: ['scan', 'claim', 'resume'],
    targets: ['local'], signals: { changes: true, intervalMinutes: 10 }, budget, ...overrides };
  const config = path.join(cwd, 'agent.config.json');
  fs.writeFileSync(config, JSON.stringify({ git: { mode: 'local' }, autonomy }));
  git('commit', '-qam', 'host fixture');
  const ctx = primaryContext(cwd);
  const authority = { readScopes(intent) {
    const scope = { ...autonomy, ...intent, expiresAt: Date.now() + 60000 };
    return { task: scope, user: scope, host: { ...scope, isolated: true } };
  } };
  return { ...s, cwd, ctx, git, authority, config, autonomy,
    tasks: () => readLocalTasks(ctx, undefined, task),
    start: taskId => task.createTask({ ...task.runtimeContext(cwd), taskId, taskType: 'diagnose',
      goal: 'user entered private goal', phase: 'qa', steps: [{ title: 'step', replay: 'safe' }] }) };
}

module.exports = { localHost };
