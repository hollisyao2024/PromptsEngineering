'use strict';

// Only the supervisor owns these local indexes. They never authorize work.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { ensureContainerDirectories } = require('../shared/config');
const { acquireLock } = require('../worktree-tools/worktree-core');
const { stop } = require('./task-activity');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const projectKey = ctx => digest(['local', ctx.root]);

function location(ctx, name, create) {
  if (!/^[a-z][a-z0-9-]{0,48}$/u.test(name)) stop('INVALID_INDEX');
  if (create) ensureContainerDirectories(ctx.config, ctx.root, ['tmp']);
  let dir = ctx.tmp;
  for (const child of ['', 'autonomy', projectKey(ctx)]) {
    dir = path.join(dir, child);
    if (create && child) {
      try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat && !create) return null;
    if (!stat?.isDirectory() || stat.isSymbolicLink()) stop('INVALID_INDEX');
  }
  return { dir, file: path.join(dir, name + '.json') };
}

function readIndex(ctx, name) {
  const pos = location(ctx, name, false);
  if (!pos) return null;
  const stat = fs.lstatSync(pos.file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) stop('INVALID_INDEX');
  const data = JSON.parse(fs.readFileSync(pos.file, 'utf8'));
  if (data?.version !== 1 || data.projectId !== projectKey(ctx) || data.kind !== name) stop('INVALID_INDEX');
  return data;
}

// A crashed writer leaves an untrusted lock. Do not recover based on age.
// The callback may publish only after the operation it describes has succeeded.
function withIndex(ctx, name, visit) {
  const { dir, file } = location(ctx, name, true);
  const release = acquireLock(dir, name, 0, { strict: true });
  let active = true;
  try {
    const current = readIndex(ctx, name);
    return visit(current, data => {
      if (!active || location(ctx, name, false)?.file !== file) stop('INVALID_INDEX');
      const record = { ...data, version: 1, projectId: projectKey(ctx), kind: name };
      const temp = path.join(dir, name + '-' + randomUUID() + '.tmp');
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(record, null, 2) + '\n');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(temp, file);
    });
  } finally { active = false; release(); }
}

module.exports = { digest, projectKey, readIndex, withIndex };
