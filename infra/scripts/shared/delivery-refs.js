'use strict';

const { oid, drift } = require('./delivery-ledger');

// A missing ref requires a successful, empty response. Reject unrelated,
// malformed or ambiguous output. Compare annotated tags by their peeled commit.
function remoteRef(git, name) {
  const tag = name.startsWith('refs/tags/');
  const raw = git(['ls-remote', 'origin', name, ...(tag ? [name + '^{}'] : [])]);
  if (typeof raw !== 'string') throw Error('DELIVERY_UNKNOWN reference query');
  if (!raw.trim()) return '';
  const rows = new Map();
  for (const line of raw.trim().split(/\r?\n/u)) {
    const [sha, key, extra] = line.split(/\s+/u);
    if (!oid(sha) || extra || rows.has(key) || (key !== name && !(tag && key === name + '^{}'))) drift();
    rows.set(key, sha);
  }
  if (!rows.has(name)) drift();
  return rows.get(name + '^{}') || rows.get(name);
}

async function publishFeature(journal, { git, head, branch, baseBranch, push, find, create }) {
  await journal.perform('feature', { sha: head }, () => {
    const current = remoteRef(git, 'refs/heads/' + branch);
    if (current === head) return 'MATCH';
    // An update is allowed only as an ordinary fast-forward.
    if (current) git(['merge-base','--is-ancestor', current, head]);
    return 'MISSING';
  }, push);
  let pr;
  let created = false;
  await journal.perform('pr', { sha: head }, async () => {
    pr = await find();
    if (pr === null) return 'MISSING';
    if (!pr || !Number.isSafeInteger(pr.number) || pr.number <= 0 || pr.headRefName !== branch
        || pr.baseRefName !== baseBranch || pr.headRefOid !== head) drift();
    return 'MATCH';
  }, async () => { created = true; await create(); }, () => pr.number);
  return { status: created ? 'created' : 'existing', pr };
}

async function publishRefs(journal, { git, target, baseBranch }) {
  const { sha, tree, parent, tag } = target;
  if (git(['rev-parse','HEAD']) !== sha || git(['rev-parse',sha + '^{tree}']) !== tree) drift();
  const baseRef = 'refs/heads/' + baseBranch;
  await journal.perform('main', target, () => {
    const current = remoteRef(git, baseRef);
    if (current === sha) return 'MATCH';
    if (!parent || current !== parent || git(['rev-parse',sha + '^']) !== parent) drift();
    return 'MISSING';
  }, () => git(['push', 'origin', sha + ':' + baseRef]));
  if (!tag) return;
  const tagRef = 'refs/tags/' + tag;
  const localTag = git(['rev-parse', tagRef]);
  if (!oid(localTag) || git(['rev-parse', tagRef + '^{}']) !== sha) drift();
  await journal.perform('tag', { sha, tag }, () => {
    const current = remoteRef(git, tagRef);
    if (!current) return 'MISSING';
    if (current !== sha) drift();
    return 'MATCH';
  }, () => git(['push', 'origin', localTag + ':' + tagRef]));
}

async function removeFeature(journal, { git, head, branch, baseBranch, remove }) {
  if (branch === baseBranch) drift();
  await journal.perform('remove', { sha: head }, () => {
    const current = remoteRef(git, 'refs/heads/' + branch);
    if (!current) return 'MATCH';
    if (current !== head) drift();
    return 'MISSING';
  }, remove);
}

async function readPull(backend, branch, sha) {
  const { repoApiPath } = require('./github-api');
  const head = encodeURIComponent(backend.owner + ':' + branch);
  const rows = await backend.apiRequest('GET', repoApiPath(backend, '/pulls?head=' + head + '&state=all&per_page=100'),
    { token: backend.token });
  if (!Array.isArray(rows) || rows.length >= 100 || rows.some(row => !['open','closed'].includes(row?.state)
      || row.head?.ref !== branch || !oid(row.head?.sha))) throw Error('DELIVERY_UNKNOWN PR list');
  if (rows.some(row => row.state === 'closed' && row.head.sha === sha)) drift();
  const open = rows.filter(row => row.state === 'open');
  if (!open.length) return null;
  if (open.length !== 1) drift();
  const row = open[0];
  return { number: row.number, url: row.html_url, headRefOid: row.head.sha,
    headRefName: row.head.ref, baseRefName: row.base?.ref };
}

module.exports = { readPull, remoteRef, publishFeature, publishRefs, removeFeature };
