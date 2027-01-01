'use strict';

const { drift, oid } = require('../shared/delivery-ledger');

async function recoverMerge(journal, { pr, base, head, branch, baseBranch, findMerged, findOpen, merge }) {
  let confirmed;
  const matches = row => row && row.number === pr.number && row.headRefOid === head
    && row.headRefName === branch && row.baseRefName === baseBranch;
  await journal.perform('merge', { sha: head, base, pr: pr.number }, async () => {
    confirmed = await findMerged();
    if (confirmed) {
      if (!matches(confirmed) || !oid(confirmed.mergeCommitSha)) drift();
      return 'MATCH';
    }
    const open = await findOpen();
    if (!matches(open) || open.baseRefOid !== base) drift();
    return 'MISSING';
  }, merge);
  return confirmed;
}

function verifyMergedTree(git, pr, tree) {
  if (!oid(pr?.mergeCommitSha) || git(['rev-parse', pr.mergeCommitSha + '^{tree}']) !== tree) drift();
}

async function localForward(journal, { git, head, base, tree, forward }) {
  await journal.perform('main', { sha: head, tree }, () => {
    const current = git(['rev-parse', 'HEAD']);
    if (current === base && head !== base) return 'MISSING';
    if (current !== head || git(['rev-parse','HEAD^{tree}']) !== tree) drift();
    return 'MATCH';
  }, forward);
}

module.exports = { recoverMerge, verifyMergedTree, localForward };
