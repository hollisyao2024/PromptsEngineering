'use strict';

// One local endpoint per canonical project. The supervisor owns authority.
// No TCP, command strings, task descriptions or program paths on the wire.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ensureContainerDirectories } = require('../shared/config');
const { acquireLock } = require('../worktree-tools/worktree-core');
const { projectKey } = require('./autonomy-store');

const actions = new Set(['start', 'status', 'pause', 'resume', 'stop', 'report']);
const timeout = 30000;
function address(ctx) {
  const name = 'xirang-' + projectKey(ctx).slice(0, 32);
  if (process.platform === 'win32') return '\\\\.\\pipe\\' + name;
  const file = path.join(ctx.tmp, name + '.sock');
  if (Buffer.byteLength(file) > 102) throw Error('IPC_PATH_TOO_LONG');
  return file;
}

function readOne(socket, limit, consume) {
  let data = '';
  socket.setTimeout(timeout, () => socket.destroy());
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    data += chunk;
    if (data.length > limit) return socket.destroy();
    if (!data.includes('\n')) return;
    socket.removeAllListeners('data');
    try { consume(JSON.parse(data)); } catch { socket.destroy(); }
  });
}

async function listen(ctx, handle) {
  const project = projectKey(ctx);
  const endpoint = address(ctx);
  ensureContainerDirectories(ctx.config, ctx.root, ['tmp']);
  const release = acquireLock(ctx.tmp, 'autonomy-' + project, 0, { strict: true });
  const server = net.createServer(socket => {
    socket.on('error', () => socket.destroy());
    readOne(socket, 512, request => {
      const { nonce, action } = request;
      if (request.version !== 1 || request.project !== project || !actions.has(action)
        || typeof nonce !== 'string' || !/^[0-9a-f-]{36}$/u.test(nonce)) return socket.destroy();
      const reply = handle(action);
      socket.end(JSON.stringify({ version: 1, project, action, nonce, reply }) + '\n');
    });
  });
  server.maxConnections = 12;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint, resolve);
    });
    if (process.platform !== 'win32') fs.chmodSync(endpoint, 0o600);
  } catch (error) {
    if (server.listening) server.close();
    release();
    throw error;
  }
  server.once('close', release);
  return () => { if (server.listening) server.close(); };
}

function send(ctx, action) {
  const project = projectKey(ctx);
  const nonce = randomUUID();
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(address(ctx));
    let sent = false;
    socket.once('connect', () => {
      sent = true;
      socket.write(JSON.stringify({ version: 1, project, action, nonce }) + '\n');
    });
    socket.once('error', error => {
      // Only a positively absent endpoint permits a new observer. After
      // sending a request, a lost reply always requires independent readback.
      if (!sent && error.code === 'ENOENT') resolve(null);
      else reject(error);
    });
    socket.once('close', () => reject(Error('NO_REPLY')));
    readOne(socket, 1024 * 1024, frame => {
      if (frame.version === 1 && frame.project === project && frame.action === action
        && frame.nonce === nonce && ['OK', 'BLOCKED'].includes(frame.reply?.status)) resolve(frame.reply);
      socket.destroy();
    });
  });
}
module.exports = { actions, listen, send, timeout };
