#!/usr/bin/env node
'use strict';
// Read-only discovery. Never load project JavaScript, environment files or hooks.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const {constants:bufferConstants} = require('node:buffer');
const {spawnSync} = require('node:child_process');

// Presence hints only. Never resolve a linked component or import project code.
function capabilityHints(root) {
  function regular(relative) {
    let current = root;
    for (const part of relative.split('/')) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current, {throwIfNoEntry:false});
      if (!stat || stat.isSymbolicLink()) return false;
    }
    return fs.lstatSync(current).isFile();
  }
  const runner = name => regular('infra/scripts/agent-runner/autonomy-' + name + '.js');
  const qa = name => regular('infra/scripts/qa-tools/qa-' + name + '.js');
  return {inspect:runner('inspect'), scan:runner('scan'), claim:runner('claim'),
    planAction:runner('action'), localHost:runner('host'), continuous:false,
    featureMap:qa('feature-map'), evidence:qa('assertion-evidence'), eval:qa('eval')};
}

// Negative signals can narrow a workflow. No user text or declaration can
// transform this read-only report into a capability to mutate a project.
function boundaryOf(status, intent, lost, mode) {
  if (!['setup','task','resume','pr-only','deliver','compare'].includes(intent)
      || typeof lost !== 'boolean') throw Error('Unsupported inspection intent');
  const result = next => ({intent, next, stopAt:next === 'VERIFY_PR_SCOPE' ? 'PR' : 'CHECK',
    authorized:false, sideEffects:'NONE'});
  if (intent === 'compare') return result('READ_ONLY');
  if (lost) return result('HOLD_OWNERSHIP');
  if (status === 'UNMANAGED') return result(intent === 'setup' ? 'PREVIEW_INITIALIZATION' : 'NEEDS_SETUP');
  if (status !== 'READY' && status !== 'SOURCE') return result('RESOLVE_PROJECT');
  if (intent === 'setup') return result(status === 'SOURCE' ? 'LOCATE_TARGET' : 'VERIFY_UPDATE_SCOPE');
  if (intent === 'pr-only') return result(mode === 'remote' ? 'VERIFY_PR_SCOPE' : 'REMOTE_UNAVAILABLE');
  if (intent === 'resume') return result('VERIFY_OWNER');
  return result(intent === 'task' ? 'CHECK_EXISTING_TASK' : 'CHECK_EVIDENCE');
}

function inspectProject(projectPath, {gitCommand = 'git', intent, lost = false} = {}) {
  if (!projectPath || !fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
    throw new Error('project must name an existing directory');
  }
  const requestedPath = fs.realpathSync(projectPath);
  const git = (...args) => spawnSync(gitCommand, args, {
    cwd: requestedPath, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
    env: {...process.env, GIT_OPTIONAL_LOCKS: '0'},
  });
  const gitAvailable = git('--version').status === 0;
  const top = gitAvailable ? git('rev-parse', '--show-toplevel') : null;
  const isGit = top?.status === 0;
  const projectRoot = isGit ? fs.realpathSync(top.stdout.trim()) : requestedPath;
  const exists = relative => fs.existsSync(path.join(projectRoot, relative));
  let worktreeKind = 'none';
  if (isGit) {
    const own = git('rev-parse', '--absolute-git-dir');
    const common = git('rev-parse', '--git-common-dir');
    if (own.status === 0 && common.status === 0) {
      worktreeKind = path.resolve(requestedPath, own.stdout.trim()) === path.resolve(requestedPath, common.stdout.trim()) ? 'main' : 'linked';
    }
  }
  const report = {status:'UNMANAGED', requestedPath, projectRoot, worktreeKind, gitAvailable, node:process.version, problems:[]};
  const markers = ['agent.config.json','xirang.lock.json','infra/scripts/agent-runner/agent-cli.js'];
  const summarize = config => {
    if (intent !== undefined) {
      report.hints = capabilityHints(projectRoot);
      report.boundary = boundaryOf(report.status, intent, lost, config?.git?.mode ?? 'remote');
    } else if (lost) throw Error('Intent required for ownership signal');
    return report;
  };
  if (!markers.some(exists)) return summarize();
  const json = (relative, required = true) => {
    if (!exists(relative)) {
      if (required) report.problems.push('missing '+relative);
      return null;
    }
    try {
      const value = JSON.parse(fs.readFileSync(path.join(projectRoot,relative),'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
      return value;
    } catch {
      report.problems.push('invalid or unreadable '+relative);
      return null;
    }
  };
  const config = json('agent.config.json');
  const origin = isGit ? git('remote','get-url','origin') : null;
  const official = origin?.status === 0 && /^(?:https:\/\/github\.com\/|git@github\.com:)hollisyao2024\/PromptsEngineering(?:\.git)?\/?$/iu.test(origin.stdout.trim());
  const source = config?.template?.role === 'source' && official;
  if (config?.template?.role === 'source' && !official) report.problems.push('source role requires the verified official origin');
  for (const relative of ['AGENTS.md','docs/CONVENTIONS.md',...(source ? [] : ['RULES.md'])]) {
    try {
      if (!fs.readFileSync(path.join(projectRoot,relative),'utf8').trim()) throw new Error('empty');
    } catch { report.problems.push('missing, empty or unreadable '+relative); }
  }
  const packageJson = json('package.json');
  if (typeof packageJson?.scripts?.agent !== 'string' || packageJson.scripts.agent.trim() !== 'node infra/scripts/agent-runner/agent-cli.js') {
    report.problems.push('unsupported package.json scripts.agent; inspect the project entry before execution');
  }
  try {
    if (!fs.statSync(path.join(projectRoot,'infra/scripts/agent-runner/agent-cli.js')).isFile()) throw new Error('not a file');
  } catch { report.problems.push('missing or invalid agent CLI'); }
  if (!source) {
    json('xirang.lock.json');
    if (exists('.xirang/baselines.json')) {
      // Packed baselines are authoritative. A broken package must not be hidden by a legacy directory.
      const store = json('.xirang/baselines.json');
      if (store) try {
        let blobs=store.blobs;
        if(store.schemaVersion===2){
          // This standalone plugin must inspect data with built-in modules, never require the project's engine.
          if(store.encoding!=='br-base64'||!Number.isSafeInteger(store.size)||store.size<1||store.size>bufferConstants.MAX_LENGTH||typeof store.data!=='string'||!store.data.length)throw Error('envelope');
          const packed=Buffer.from(store.data,'base64');
          if(packed.toString('base64')!==store.data)throw Error('base64');
          const decoded=zlib.brotliDecompressSync(packed,{maxOutputLength:store.size,info:true}),content=decoded.buffer;
          if(content.length!==store.size||decoded.engine.bytesWritten!==packed.length)throw Error('size or trailing data');
          blobs=JSON.parse(content.toString('utf8'));
          if(Object.keys(store).some(key=>!['schemaVersion','encoding','size','data'].includes(key)))throw Error('fields');
          for(const [digest,text] of Object.entries(blobs||{}))if(!/^[a-f0-9]{64}$/.test(digest)||typeof text!=='string'||crypto.createHash('sha256').update(text).digest('hex')!==digest)throw Error('digest');
        }else if(store.schemaVersion!==1)throw Error('schema');
        if(!blobs||typeof blobs!=='object'||Array.isArray(blobs))throw Error('blobs');
      }catch{report.problems.push('invalid baseline store schema or compressed content');}
    } else try {
      if (!fs.statSync(path.join(projectRoot,'.xirang/baselines')).isDirectory()) throw new Error('not a directory');
    } catch { report.problems.push('missing .xirang/baselines'); }
  }
  report.status = report.problems.length ? 'INCOMPLETE' : source ? 'SOURCE' : !isGit ? 'NEEDS_GIT' : 'READY';
  return summarize(config);
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args[0] !== '--project' || !args[1] || ![2,4,5].includes(args.length)
        || (args.length > 2 && args[2] !== '--intent') || (args.length === 5 && args[4] !== '--lost')) {
      throw new Error('Usage: node inspect-project.cjs --project <directory> [--intent <name> [--lost]]');
    }
    const report = inspectProject(args[1], {intent:args[3], lost:args[4] === '--lost'});
    console.log(JSON.stringify(report, null, 2));
    if (report.status === 'INCOMPLETE' || report.status === 'NEEDS_GIT') process.exitCode = 2;
  } catch (error) {
    console.error(JSON.stringify({status:'ERROR',reason:error.message}));
    process.exitCode = 1;
  }
}
module.exports = {inspectProject};
