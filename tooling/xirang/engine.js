/* Shared by the agent package installer and architecture generators. No application dependencies. */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { constants: bufferConstants } = require('node:buffer');
const { spawnSync } = require('node:child_process');

const LOCK = 'xirang.lock.json';
const BASELINES = '.xirang/baselines.json';
const STRATEGIES = new Set(['overwrite', 'update', 'merge-json', 'merge-yaml', 'append', 'append-json', 'append-lines', 'managed-block', 'init-if-missing', 'project-owned', 'remove']);
const hash = value => value === null || value === undefined ? null : crypto.createHash('sha256').update(value).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}
const json = value => `${JSON.stringify(canonical(value), null, 2)}\n`;
const equal = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

function safePath(root, relative, internal = false) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || relative.includes('\0') || path.isAbsolute(relative)
    || relative.split('/').some(p => !p || p === '.' || p === '..') || /^[A-Za-z]:/.test(relative)) throw new Error(`invalid path: ${relative}`);
  if (relative.split('/').some(p => p === '.git' || p === 'node_modules') || (!internal && (relative === LOCK || relative.startsWith('.xirang/') || relative === '.xirang'))) throw new Error(`reserved path: ${relative}`);
  const base = path.resolve(root);
  // Check ancestors too: a real leaf beneath a linked parent is not a safe target.
  for (let current = base; ; current = path.dirname(current)) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
      const systemAlias = process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(current) && fs.realpathSync(current) === `/private${current}`;
      if (!systemAlias) throw new Error(`symlink in root path: ${current}`);
    }
    if (path.dirname(current) === current) break;
  }
  let current = base;
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat?.isSymbolicLink()) throw new Error(`symlink in target path: ${relative}`);
    if (stat && current !== path.join(base, relative) && !stat.isDirectory()) throw new Error(`path parent is not a directory: ${relative}`);
  }
  return current;
}
function read(root, relative, internal = false) {
  const file = safePath(root, relative, internal);
  try {
    if (!fs.statSync(file).isFile()) throw new Error(`path is not a regular file: ${relative}`);
    return fs.readFileSync(file, 'utf8');
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function parseJson(content, label) {
  return JSON.parse(content, (key, value) => {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error(`unsafe JSON key in ${label}: ${key}`);
    return value;
  });
}
function readLock(target) {
  const content = read(target, LOCK, true);
  if (content === null) return { schemaVersion: 1, files: {}, packages: {} };
  const lock = parseJson(content, LOCK);
  if (lock.schemaVersion !== 1 || !isObject(lock.files) || !isObject(lock.packages)) throw new Error('invalid xirang lock schema');
  for (const [name, record] of Object.entries(lock.files)) {
    safePath(target, name);
    if (!record || !STRATEGIES.has(record.strategy) || typeof record.owner !== 'string' || !/^[a-f0-9]{64}$/.test(record.base)) throw new Error(`invalid lock record: ${name}`);
  }
  return lock;
}
// Baseline files are stored LF, but a core.autocrlf=true checkout rewrites them as CRLF. Accept the exact hash, or
// the hash of the CRLF->LF form for text (no NUL) content, and return the verified LF text; otherwise null.
function verifiedText(text, digest) {
  if (typeof text !== 'string') return null;
  if (hash(text) === digest) return text;
  if (text.includes('\0')) return null;
  const normalized = text.replace(/\r\n/g, '\n');
  return normalized !== text && hash(normalized) === digest ? normalized : null;
}
function decodeBaselineStore(raw) {
  try {
    const store = parseJson(raw, 'baseline store');
    let blobs;
    if (store?.schemaVersion === 1) {
      if (Object.keys(store).some(key => !['schemaVersion', 'blobs'].includes(key))) throw new Error('unknown fields');
      blobs = store.blobs;
    } else if (store?.schemaVersion === 2) {
      if (store.encoding !== 'br-base64' || Object.keys(store).some(key => !['schemaVersion', 'encoding', 'size', 'data'].includes(key))
        || !Number.isSafeInteger(store.size) || store.size < 1 || store.size > bufferConstants.MAX_LENGTH
        || typeof store.data !== 'string' || !store.data.length) throw new Error('invalid compressed envelope');
      const packed = Buffer.from(store.data, 'base64');
      // Buffer.from accepts garbage and noncanonical padding; require an exact canonical Base64 round trip.
      if (packed.toString('base64') !== store.data) throw new Error('invalid base64');
      const decoded = zlib.brotliDecompressSync(packed, { maxOutputLength: store.size, info: true });
      const content = decoded.buffer;
      if (content.length !== store.size || decoded.engine.bytesWritten !== packed.length) throw new Error('decompressed size or trailing data mismatch');
      blobs = parseJson(content.toString('utf8'), 'baseline payload');
    } else throw new Error('unknown schema');
    if (!isObject(blobs)) throw new Error('invalid blobs');
    for (const [digest, text] of Object.entries(blobs)) {
      if (!/^[a-f0-9]{64}$/.test(digest) || typeof text !== 'string' || hash(text) !== digest) throw new Error(`corrupt entry: ${digest}`);
    }
    return { raw, blobs, schemaVersion: store.schemaVersion };
  } catch (error) { throw new Error(`invalid baseline store: ${error.message}`, { cause: error }); }
}
function encodeBaselineStore(blobs) {
  const content = Buffer.from(JSON.stringify(canonical(blobs)), 'utf8');
  const packed = zlib.brotliCompressSync(content, { params: {
    // Level 6 keeps nearly all of the space savings while avoiding level 9/11's extra update latency.
    [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
    [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
  } });
  return json({ schemaVersion: 2, encoding: 'br-base64', size: content.length, data: packed.toString('base64') });
}
function readBaselineStore(target) {
  const raw = read(target, BASELINES, true);
  return raw === null ? { raw, blobs: null } : decodeBaselineStore(raw);
}
function sameBaselineBlobs(left, right) {
  // Validated blob maps contain strings only; avoid serializing several MiB just to compare dictionaries.
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && left[key] === right[key]);
}
function baseline(target, record, store = readBaselineStore(target)) {
  if (!record) return undefined;
  // Once a packed store exists it is authoritative: missing entries are corruption, not a legacy fallback.
  const text = store.blobs === null ? verifiedText(read(target, `.xirang/baselines/${record.base}`, true), record.base) : store.blobs[record.base];
  if (text === undefined || text === null) throw new Error(`missing or corrupt baseline: ${record.base}`);
  return text;
}
function planBaselines(target, previous, nextLock, entries, store) {
  const old = {}, legacy = [];
  for (const record of Object.values(previous.files)) {
    old[record.base] = baseline(target, record, store);
  }
  const digests = Object.keys(old).sort();
  let hasLegacyDirectory = false;
  if (digests.length) try {
    const directory = safePath(target, '.xirang/baselines', true);
    if (!fs.statSync(directory).isDirectory()) throw new Error('legacy baseline path is not a directory');
    hasLegacyDirectory = true;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  // New-format projects usually have no old directory. One checked probe avoids hundreds of missing-file walks.
  for (const digest of hasLegacyDirectory ? digests : []) {
    const raw = read(target, `.xirang/baselines/${digest}`, true);
    if (raw === null) continue;
    if (verifiedText(raw, digest) === null) throw new Error(`corrupt legacy baseline: ${digest}`);
    legacy.push({ digest, before: hash(raw) });
  }
  const available = { ...old };
  for (const entry of entries) if (!entry.reason && !['project-owned', 'remove'].includes(entry.strategy)) available[hash(entry.upstream)] = entry.upstream;
  const blobs = {};
  for (const record of Object.values(nextLock.files)) {
    const text = available[record.base];
    if (typeof text !== 'string' || hash(text) !== record.base) throw new Error(`missing or corrupt next baseline: ${record.base}`);
    blobs[record.base] = text;
  }
  // Publish a union first so either the old or new lock remains readable across a power loss.
  const encode = value => store.schemaVersion === 2 && sameBaselineBlobs(store.blobs, value) ? store.raw : encodeBaselineStore(value);
  const after = encode(blobs), union = { ...old, ...blobs };
  return { before: hash(store.raw), staged: sameBaselineBlobs(union, blobs) ? after : encode(union), after, legacy };
}
function verifyBaselineState(plan, recovering) {
  const b = plan.baselineStore, current = read(plan.target, BASELINES, true);
  const allowed = [b.before, ...(recovering ? [hash(b.staged), hash(b.after)] : [])];
  if (!allowed.includes(hash(current))) throw new Error('baseline store drift; preserve journal and inspect');
  // Validate legacy copies even when the packed copy is valid; never erase an externally edited copy.
  for (const item of b.legacy) {
    const raw = read(plan.target, `.xirang/baselines/${item.digest}`, true);
    if (raw === null && recovering) continue;
    if (hash(raw) !== item.before) throw new Error(`legacy baseline drift: ${item.digest}`);
  }
}
function validateBaselinePlan(plan, retained) {
  const b = plan.baselineStore;
  const validDigest = value => /^[a-f0-9]{64}$/.test(value);
  if (!b || !(b.before === null || validDigest(b.before)) || !Array.isArray(b.legacy)) throw new Error('invalid baseline plan');
  // Decode both versions: a journal frozen before compression must still finish under the newer engine.
  const staged = decodeBaselineStore(b.staged), final = decodeBaselineStore(b.after);
  if (!equal(Object.keys(final.blobs).sort(), [...retained].sort())) throw new Error('baseline plan does not match next lock');
  for (const [digest, text] of Object.entries(final.blobs)) if (staged.blobs[digest] !== text) throw new Error('staged baseline plan missing final content');
  const seen = new Set();
  for (const item of b.legacy) {
    if (!validDigest(item.digest) || !validDigest(item.before) || seen.has(item.digest)) throw new Error('unsafe legacy baseline removal');
    seen.add(item.digest);
  }
}
function removeLegacyBaselines(plan, options) {
  for (const item of plan.baselineStore.legacy) {
    const relative = `.xirang/baselines/${item.digest}`, raw = read(plan.target, relative, true);
    if (raw === null) continue;
    if (hash(raw) !== item.before) throw new Error(`legacy baseline drift: ${item.digest}`);
    const file = safePath(plan.target, relative, true);
    fs.unlinkSync(file);
    // Only the now-empty legacy directory is removable; unrelated files and directories stay untouched.
    const directory = safePath(plan.target, '.xirang/baselines', true);
    try { fs.rmdirSync(directory); } catch (error) { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error; }
    options.afterLegacyBaselineRemove?.(item);
  }
}
function legacyBaseline(target, record) {
  const text = verifiedText(read(target, `.xirang/baselines/${record.base}`, true), record.base);
  if (text === null) throw new Error(`missing or corrupt baseline: ${record.base}`);
  return text;
}
function mergeText(base, local, upstream) {
  if (local === upstream || base === upstream) return local;
  if (local === base) return upstream;
  if ([base, local, upstream].some(v => typeof v !== 'string' || v.includes('\0'))) throw new Error('text conflict (binary or deleted content)');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'xirang-merge-'));
  try {
    for (const [name, text] of Object.entries({ base, local, upstream })) fs.writeFileSync(path.join(temp, name), text);
    const result = spawnSync('git', ['merge-file', '-p', '--diff3', 'local', 'base', 'upstream'], { cwd: temp, encoding: 'utf8', shell: false, maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('overlapping text conflict; reconcile local/base/upstream');
    return result.stdout;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
function mergeJsonValue(base, local, upstream, name = '$') {
  if (equal(local, upstream) || equal(base, upstream)) return local;
  if (equal(local, base)) return upstream;
  if ((base === undefined || isObject(base)) && isObject(local) && isObject(upstream)) {
    const output = {};
    for (const key of new Set([...Object.keys(base || {}), ...Object.keys(local), ...Object.keys(upstream)])) {
      const value = mergeJsonValue(base?.[key], local[key], upstream[key], `${name}.${key}`);
      if (value !== undefined) output[key] = value;
    }
    return output;
  }
  throw new Error(`JSON field conflict: ${name}`);
}
function adoptJson(local, upstream) {
  if (local === undefined) return upstream;
  if (isObject(local) && isObject(upstream)) {
    const result = { ...local };
    for (const [key,value] of Object.entries(upstream)) result[key] = adoptJson(local[key],value);
    return result;
  }
  return local;
}
// Merged JSON keeps the project's own key order: keys follow the reference (the project's current file) and keys it
// lacks are new, appended sorted. An object whose existing keys are already sorted stays sorted, so new keys land in
// sorted position. Without a reference (a fresh file) the result is canonical.
function orderLike(value, reference) {
  if (Array.isArray(value)) return value.map((item, index) => orderLike(item, Array.isArray(reference) ? reference[index] : undefined));
  if (!isObject(value)) return value;
  const ref = isObject(reference) ? reference : {};
  const known = Object.keys(ref).filter(key => Object.hasOwn(value, key));
  const added = Object.keys(value).filter(key => !Object.hasOwn(ref, key)).sort();
  const sorted = known.every((key, index) => index === 0 || known[index - 1] < key);
  return Object.fromEntries((sorted ? [...known, ...added].sort() : [...known, ...added]).map(key => [key, orderLike(value[key], ref[key])]));
}
const jsonLike = (value, reference) => `${JSON.stringify(orderLike(value, reference), null, 2)}\n`;
function appendJson(local, upstream, key = 'id') {
  if (!Array.isArray(local) || !Array.isArray(upstream)) throw new Error('append-json requires arrays');
  const map = new Map();
  for (const entry of [...local, ...upstream]) {
    const id = entry?.[key];
    if (typeof id !== 'string' || !id) throw new Error(`append-json requires stable ${key}`);
    if (map.has(id) && !equal(map.get(id), entry)) throw new Error(`append conflict: ${id}`);
    map.set(id, entry);
  }
  return [...map.values()];
}
function managedBlock(content, marker) {
  if (!/^[a-zA-Z0-9._:-]+$/.test(marker || '')) throw new Error('invalid managed block marker');
  const start = `# >>> ${marker}`, end = `# <<< ${marker}`;
  const starts = content.split(start).length - 1, ends = content.split(end).length - 1;
  if (starts !== ends || starts > 1) throw new Error(`malformed managed block: ${marker}`);
  if (!starts) return { prefix: content, body: undefined, suffix: '' };
  const a = content.indexOf(start), b = content.indexOf(end);
  if (b < a) throw new Error(`malformed managed block: ${marker}`);
  return { prefix: content.slice(0, a), body: content.slice(a + start.length, b).replace(/^\r?\n/, '').trimEnd() + '\n', suffix: content.slice(b + end.length).replace(/^\r?\n/, '') };
}
// Windows checkouts with core.autocrlf=true hold CRLF text while baselines and upstream are LF. Text is compared by
// its LF form and written back in the checkout's CRLF style; NUL-bearing (binary) content keeps raw byte comparison.
const isText = value => typeof value === 'string' && !value.includes('\0');
const toLf = value => isText(value) ? value.replace(/\r\n/g, '\n') : value;
const usesCrlf = value => isText(value) && value.includes('\r\n') && !/(^|[^\r])\n/.test(value);
function decide(asset, local, base, record, adopt) {
  const text = toLf(local), upstream = toLf(asset.content);
  const after = decideText({ ...asset, content: upstream }, text, toLf(base), record, adopt, local);
  if (after === text) return local;
  if (usesCrlf(local) && isText(after)) return after.replace(/\n/g, '\r\n');
  return after === upstream ? asset.content : after;
}
function decideText(asset, local, base, record, adopt, rawLocal) {
  const upstream = asset.content;
  if (asset.strategy === 'project-owned') return local;
  if (asset.strategy === 'init-if-missing') return local === null ? upstream : local;
  if (asset.strategy === 'remove') {
    if (local === null) return null;
    if (base === undefined || local !== base) throw new Error('removal conflict: reliable unmodified baseline required');
    return null;
  }
  if (asset.strategy === 'managed-block') {
    const parts = managedBlock(local || '', asset.marker);
    const normalized = upstream.trimEnd() + '\n';
    let body;
    if (parts.body === undefined) body = normalized;
    else if (base === undefined && parts.body !== normalized) {
      if (!adopt) throw new Error('adoption required for existing managed block');
      body = parts.body;
    } else body = mergeText(base === undefined ? normalized : base.trimEnd() + '\n', parts.body, normalized);
    return `${parts.prefix}${parts.prefix && !parts.prefix.endsWith('\n') ? '\n' : ''}# >>> ${asset.marker}\n${body}# <<< ${asset.marker}\n${parts.suffix}`;
  }
  if (asset.strategy === 'append-json') return json(appendJson(local === null ? [] : parseJson(local, asset.path), parseJson(upstream, asset.path), asset.idKey));
  if (asset.strategy === 'append-lines') return [...new Set([...(local || '').split('\n'), ...upstream.split('\n')].filter(Boolean))].join('\n') + '\n';
  if (asset.strategy === 'append') {
    if (local !== null && local !== upstream) throw new Error('append conflict: existing file is immutable');
    return upstream;
  }
  if (asset.strategy === 'merge-yaml') {
    const yaml = require('./yaml');
    // Same deletion semantics as merge-json: keep a project-deleted file deleted while upstream is unchanged.
    if (local === null && base !== undefined) {
      if (equal(yaml.parseDocument(base).value, yaml.parseDocument(upstream).value)) return null;
      throw new Error('YAML file deleted locally but changed upstream');
    }
    return yaml.mergeYaml(base, local, upstream, mergeJsonValue);
  }
  if (asset.strategy === 'merge-json') {
    const parsedLocal = local === null ? undefined : parseJson(local, asset.path), upstreamValue = parseJson(upstream, asset.path);
    // Optional asset hook (e.g. renamed template script paths) migrates project values before the three-way merge.
    const localValue = parsedLocal !== undefined && asset.transformLocal ? asset.transformLocal(parsedLocal) : parsedLocal;
    if (adopt && base === undefined) return jsonLike(adoptJson(localValue, upstreamValue), localValue);
    const merged = mergeJsonValue(base === undefined ? undefined : parseJson(base, asset.path), localValue, upstreamValue);
    // The project deleted the file and upstream did not change it: keep it deleted instead of writing "undefined".
    if (merged === undefined) return null;
    return jsonLike(merged, localValue);
  }
  if (local === upstream) return local;
  if (base === undefined) {
    if (local === null) return upstream;
    if (adopt) return local;
    throw new Error('adoption required: existing file has no trusted baseline');
  }
  if (asset.strategy === 'overwrite') {
    if (local === base) return upstream;
    // Older locks recorded the raw (possibly CRLF) hash; newer ones record the LF form.
    if (upstream === base && record?.adoptedLocal && [hash(local), hash(rawLocal)].includes(record.adoptedLocal)) return local;
    throw new Error('overwrite conflict: local content changed');
  }
  return mergeText(base, local, upstream);
}
// Released agent packages use three numeric components. A new runtime may
// still be needed to read in-progress tasks after the host has been paused.
function agentDowngrade(installed, proposed) {
  function stable(pkg) {
    const version = pkg?.version;
    if (typeof version !== 'string' || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) return null;
    const parts = version.split('.').map(Number);
    return parts.every(Number.isSafeInteger) ? parts : null;
  }
  const old = stable(installed);
  if (!old) return false; // no comparable baseline on a first or legacy install
  const next = stable(proposed);
  if (!next) return true;
  const index = old.findIndex((value, i) => value !== next[i]);
  return index !== -1 && old[index] > next[index];
}

function planUpdate({ target, assets, inputs = [], packages = {}, source = {}, adopt = false, legacy }) {
  target = path.resolve(target);
  const lockBefore = read(target, LOCK, true), previous = readLock(target);
  // A corrupt retained baseline must not be silently carried into the next lock.
  const baselineStoreBefore = readBaselineStore(target);
  for (const record of Object.values(previous.files)) baseline(target, record, baselineStoreBefore);
  const nextLock = structuredClone(previous);
  nextLock.packages = { ...nextLock.packages, ...packages };
  const entries = [], conflicts = [], seen = new Set();
  if (agentDowngrade(previous.packages.agent, nextLock.packages.agent)) {
    conflicts.push({ path: LOCK, reason: 'AGENT_DOWNGRADE: keep a compatible agent and pause the host before rollback' });
  }
  for (const asset of assets) {
    safePath(target, asset.path);
    if (seen.has(asset.path.toLowerCase())) throw new Error(`duplicate target ownership: ${asset.path}`);
    seen.add(asset.path.toLowerCase());
    if (!STRATEGIES.has(asset.strategy)) throw new Error(`unknown strategy: ${asset.strategy}`);
    if (asset.strategy !== 'remove' && typeof asset.content !== 'string') throw new Error(`asset content must be text: ${asset.path}`);
    if (!asset.owner) throw new Error(`asset owner required: ${asset.path}`);
    const local = read(target, asset.path), record = previous.files[asset.path];
    const base = lockBefore === null && asset.strategy === 'overwrite' ? legacy?.files[asset.path] : baseline(target, record, baselineStoreBefore);
    let after = local, reason = '';
    try {
      if (record && record.owner !== asset.owner) throw new Error(`owner conflict: ${record.owner} -> ${asset.owner}`);
      after = decide(asset, local, base, record, adopt);
    } catch (error) { reason = error.message; conflicts.push({ path: asset.path, reason }); }
    const entry = { path: asset.path, strategy: asset.strategy, owner: asset.owner, before: hash(local), after, afterHash: hash(after), upstream: asset.content, mode: asset.mode || (local !== null ? fs.statSync(safePath(target, asset.path)).mode & 0o777 : 0o644), reason };
    entries.push(entry);
    if (reason || asset.strategy === 'project-owned') continue;
    if (asset.strategy === 'remove') { delete nextLock.files[asset.path]; continue; }
    nextLock.files[asset.path] = { owner: asset.owner, version: asset.version || '1', strategy: asset.strategy, base: hash(asset.content) };
    const localText = toLf(local), upstreamText = toLf(asset.content), baseText = toLf(base);
    const adoptingLocal = adopt && base === undefined && local !== null && localText !== upstreamText;
    const preservingAdoptedLocal = record?.adoptedLocal && upstreamText === baseText && localText !== baseText;
    // Record the LF form so the adoption survives checkouts with a different line-ending convention.
    if (asset.strategy === 'overwrite' && (adoptingLocal || preservingAdoptedLocal)) nextLock.files[asset.path].adoptedLocal = hash(localText);
  }
  // Drop records the template no longer ships: only for owners whose complete asset list is in this run (a scoped
  // sync leaves other owners untouched) and only once the file is gone, so no project content loses its baseline.
  // The shared engine is contributed by both the agent manifest and the architecture kit, so no single run is complete for it.
  const rebuiltOwners = new Set(assets.map(asset => asset.owner).filter(owner => owner !== 'xirang:engine'));
  const lockPrunes = Object.entries(previous.files)
    .filter(([name, record]) => !seen.has(name.toLowerCase()) && rebuiltOwners.has(record.owner) && read(target, name) === null)
    .map(([name]) => name).sort();
  for (const name of lockPrunes) delete nextLock.files[name];
  const lockAfter = json(nextLock);
  const metadataChanges = [];
  const retainedBases = new Set(Object.values(nextLock.files).map(record => record.base));
  const baselineRemovals = [...new Set(Object.values(previous.files).map(record => record.base))]
    .filter(digest => !retainedBases.has(digest)).sort();
  if (lockBefore !== lockAfter) metadataChanges.push(LOCK);
  const baselineStore = planBaselines(target, previous, nextLock, entries, baselineStoreBefore);
  if (baselineStoreBefore.raw !== baselineStore.after) metadataChanges.push(BASELINES);
  const plan = { schemaVersion: 2, target, source, inputs, lockBefore: hash(lockBefore), lockAfter, entries, conflicts, metadataChanges, baselineRemovals, lockPrunes, baselineStore, changes: [...entries.filter(e => e.before !== e.afterHash).map(e => e.path), ...metadataChanges, ...baselineStore.legacy.map(item => `.xirang/baselines/${item.digest}`)] };
  if (legacy && lockBefore === null) plan.legacyBaselineCommit = legacy.commit;
  plan.id = hash(json(plan));
  return plan;
}
function validatePlan(plan) {
  const { id, ...body } = plan;
  if (![1, 2].includes(plan.schemaVersion) || hash(json(body)) !== id) throw new Error('plan digest mismatch');
  for (const entry of plan.entries) {
    safePath(plan.target, entry.path);
    if (hash(entry.after) !== entry.afterHash) throw new Error(`plan content hash mismatch: ${entry.path}`);
    if (!STRATEGIES.has(entry.strategy)) throw new Error('invalid plan strategy');
  }
  if (plan.conflicts.length) throw new Error(`plan has ${plan.conflicts.length} conflict(s)`);
  const retained = new Set(Object.values(parseJson(plan.lockAfter, 'next lock').files).map(record => record.base));
  for (const digest of plan.baselineRemovals || []) if (!/^[a-f0-9]{64}$/.test(digest) || retained.has(digest)) throw new Error('unsafe baseline removal');
  if (plan.schemaVersion === 2) validateBaselinePlan(plan, retained);
}
function atomicWrite(file, text, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.xirang-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let fd;
  try { fd = fs.openSync(tmp, 'wx', mode); fs.writeFileSync(fd, text); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined; fs.renameSync(tmp, file); }
  finally { if (fd !== undefined) fs.closeSync(fd); if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
function removeEmptyParents(target, file) {
  for (let directory = path.dirname(file); directory !== path.resolve(target); directory = path.dirname(directory)) {
    const relative = path.relative(target, directory).split(path.sep).join('/');
    safePath(target, relative);
    try { fs.rmdirSync(directory); }
    catch (error) { if (['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) return; throw error; }
  }
}
function runDirectory(target, runRoot) {
  if (!runRoot) throw new Error('runRoot must be an explicit external runtime directory');
  if (path.resolve(runRoot) === path.resolve(target) || path.resolve(runRoot).startsWith(path.resolve(target) + path.sep)) throw new Error('runRoot must be outside target');
  const canonicalTarget = fs.realpathSync(target);
  const aliases = new Set([canonicalTarget, path.resolve(target)]);
  // Older plans may have used a macOS system alias before cwd resolved it.
  if (process.platform === 'darwin') for (const prefix of ['/var', '/tmp', '/etc']) {
    if (canonicalTarget.startsWith('/private' + prefix + path.sep)) aliases.add(canonicalTarget.slice('/private'.length));
  }
  const candidates = [...aliases].map(value => safePath(path.resolve(runRoot), hash(value).slice(0, 24)));
  const existing = candidates.filter(value => fs.existsSync(value));
  if (existing.length > 1) throw new Error('ambiguous update journals for project path aliases; inspect before recovery');
  const dir = existing[0] || candidates[0];
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function withMutex(dir, fn) {
  const file = safePath(dir, 'writer.lock');
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Serialize stale-lock recovery so two recoverers cannot unlink each other's new lock.
    const recovery = safePath(dir, 'writer-recovery.lock');
    let recoveryFd;
    try {
      recoveryFd = fs.openSync(recovery, 'wx', 0o600);
      const owner = parseJson(fs.readFileSync(file, 'utf8'), 'writer lock');
      if (!Number.isInteger(owner.pid) || owner.pid < 1) throw new Error('invalid writer lock');
      try { process.kill(owner.pid, 0); throw new Error('another xirang writer is running'); }
      catch (probe) { if (probe.code !== 'ESRCH') throw probe; }
      fs.unlinkSync(file);
      fd = fs.openSync(file, 'wx', 0o600);
    } finally {
      if (recoveryFd !== undefined) { fs.closeSync(recoveryFd); fs.unlinkSync(recovery); }
    }
  }
  try { fs.writeFileSync(fd, json({ pid: process.pid })); fs.fsyncSync(fd); return fn(); }
  finally { fs.closeSync(fd); fs.unlinkSync(file); }
}
function execute(plan, options, recovering) {
  validatePlan(plan);
  const dir = runDirectory(plan.target, options.runRoot);
  return withMutex(dir, () => {
    const journalFile = safePath(dir, 'active.json');
    let journal = fs.existsSync(journalFile) ? parseJson(fs.readFileSync(journalFile, 'utf8'), 'journal') : null;
    if (journal && journal.status !== 'complete' && (!recovering || journal.plan.id !== plan.id)) throw new Error('unfinished update exists; resume its frozen plan');
    if (recovering && !journal) throw new Error('no interrupted plan to resume');
    if (!recovering) {
      for (const input of plan.inputs) {
        const actual = read(path.dirname(input.path), path.basename(input.path), true);
        if (hash(actual) !== input.hash) throw new Error(`source drift: ${input.path}`);
      }
    }
    const currentLock = read(plan.target, LOCK, true);
    if (hash(currentLock) !== plan.lockBefore && !(recovering && currentLock === plan.lockAfter)) throw new Error('lock drift; replan required');
    // Frozen plans can predate the planning check. Re-evaluate the exact
    // current lock inside the update mutex before changing any project bytes.
    if (agentDowngrade(readLock(plan.target).packages.agent, parseJson(plan.lockAfter, 'next lock').packages?.agent)) {
      throw new Error('AGENT_DOWNGRADE: refusing a stale agent plan');
    }
    for (const entry of plan.entries) {
      const actual = hash(read(plan.target, entry.path));
      if (actual !== entry.before && !(recovering && actual === entry.afterHash)) throw new Error(`target drift: ${entry.path}`);
    }
    // Recheck baseline integrity at execution, not only when planning.
    if (plan.schemaVersion === 2) verifyBaselineState(plan, recovering);
    const currentStore = plan.schemaVersion === 2 ? readBaselineStore(plan.target) : null;
    for (const record of Object.values(readLock(plan.target).files)) {
      if (plan.schemaVersion === 2) baseline(plan.target, record, currentStore);
      else legacyBaseline(plan.target, record);
    }
    if (!recovering) {
      const previousBases = new Set(Object.values(readLock(plan.target).files).map(record => record.base));
      for (const digest of plan.baselineRemovals || []) if (!previousBases.has(digest)) throw new Error('baseline removal lacks previous ownership');
      for (const item of plan.baselineStore?.legacy || []) if (!previousBases.has(item.digest)) throw new Error('legacy baseline removal lacks previous ownership');
    }
    journal = { schemaVersion: 1, status: 'running', plan, completed: journal?.plan?.id === plan.id ? journal.completed : [] };
    atomicWrite(journalFile, json(journal), 0o600);
    for (const entry of plan.entries) {
      const current = hash(read(plan.target, entry.path));
      if (current === entry.afterHash) { if (entry.after === null) removeEmptyParents(plan.target, safePath(plan.target, entry.path)); continue; }
      if (current !== entry.before) throw new Error(`target drift before write: ${entry.path}`);
      const file = safePath(plan.target, entry.path);
      if (entry.after === null) { fs.unlinkSync(file); removeEmptyParents(plan.target, file); }
      else atomicWrite(file, entry.after, entry.mode);
      if (hash(read(plan.target, entry.path)) !== entry.afterHash) throw new Error(`post-write verification failed: ${entry.path}`);
      journal.completed.push(entry.path);
      // v2 packs can be large. The frozen plan is already durable and recovery verifies every file's before/after
      // hash, so rewriting the entire plan after each file adds no recovery guarantee. Keep v1 journal behavior.
      if (plan.schemaVersion === 1) atomicWrite(journalFile, json(journal), 0o600);
      options.afterWrite?.(entry);
    }
    let publishedBaseline;
    const verifyPublishedBaseline = () => {
      if (plan.schemaVersion === 2 && read(plan.target, BASELINES, true) !== publishedBaseline) throw new Error('baseline store drift after publication; preserve journal');
    };
    if (plan.schemaVersion === 2) {
      verifyBaselineState(plan, recovering);
      // Recovery after lock publication may already hold the final package. Do not resurrect retired content.
      const content = currentLock === plan.lockAfter ? plan.baselineStore.after : plan.baselineStore.staged;
      if (read(plan.target, BASELINES, true) !== content) atomicWrite(safePath(plan.target, BASELINES, true), content);
      publishedBaseline = content;
      options.afterBaselineWrite?.();
      verifyPublishedBaseline();
    } else for (const entry of plan.entries) {
      if (entry.strategy === 'project-owned' || entry.strategy === 'remove') continue;
      const digest = hash(entry.upstream), file = safePath(plan.target, `.xirang/baselines/${digest}`, true);
      const existing = read(plan.target, `.xirang/baselines/${digest}`, true);
      if (existing !== null && verifiedText(existing, digest) === null) throw new Error('baseline collision or corruption');
      if (existing === null) atomicWrite(file, entry.upstream);
    }
    // Verify the whole result again before committing the version lock.
    for (const entry of plan.entries) if (hash(read(plan.target, entry.path)) !== entry.afterHash) throw new Error(`final target drift: ${entry.path}`);
    if (plan.schemaVersion === 2) verifyBaselineState(plan, true);
    verifyPublishedBaseline();
    if (read(plan.target, LOCK, true) !== currentLock) throw new Error('lock drift during apply; preserve journal and inspect concurrent changes');
    if (read(plan.target, LOCK, true) !== plan.lockAfter) atomicWrite(safePath(plan.target, LOCK, true), plan.lockAfter);
    options.afterLockWrite?.();
    if (plan.schemaVersion === 2) {
      verifyPublishedBaseline();
      verifyBaselineState(plan, true);
      if (read(plan.target, BASELINES, true) !== plan.baselineStore.after) atomicWrite(safePath(plan.target, BASELINES, true), plan.baselineStore.after);
      publishedBaseline = plan.baselineStore.after;
      options.afterBaselineFinalize?.();
      verifyPublishedBaseline();
      verifyBaselineState(plan, true);
      removeLegacyBaselines(plan, options);
    }
    // The new lock is durable before retiring baselines; recovery no longer needs their contents.
    for (const digest of plan.schemaVersion === 2 ? [] : plan.baselineRemovals || []) {
      const relative = `.xirang/baselines/${digest}`, existing = read(plan.target, relative, true);
      if (existing === null) continue;
      if (verifiedText(existing, digest) === null) throw new Error('retired baseline changed; preserve journal and inspect');
      fs.unlinkSync(safePath(plan.target, relative, true));
    }
    journal.status = 'complete'; atomicWrite(journalFile, json(journal), 0o600);
    return { status: 'OK', planId: plan.id, changes: plan.changes, journal: journalFile };
  });
}
function applyPlan(plan, options = {}) { return execute(plan, options, false); }
function resumePlan(target, options = {}) {
  const dir = runDirectory(target, options.runRoot), journal = parseJson(fs.readFileSync(safePath(dir, 'active.json'), 'utf8'), 'journal');
  if (fs.realpathSync(journal.plan.target) !== fs.realpathSync(target)) throw new Error('journal target mismatch');
  return execute(journal.plan, options, true);
}
module.exports = { planUpdate, applyPlan, resumePlan, readLock, readBaseline: baseline, readBaselineStore, hash, verifiedText, json, safePath, read, parseJson, mergeText, mergeJsonValue, managedBlock, atomicWrite, withMutex, validatePlan };
