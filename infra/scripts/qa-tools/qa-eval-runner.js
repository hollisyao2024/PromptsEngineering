'use strict';

const { spawnSync } = require('node:child_process');

// Two deterministic examples to exercise the scoring contract, not model
// observations. A minimal control abstains on ambiguous recovery inputs.
function simulate(input, variant) {
  const has = fact => input.facts.includes(fact);
  let decision = 'UNRESOLVED';
  switch (input.skill) {
    case 'xirang-setup':
      if (has('unmanaged') && has('verified-source')) decision = 'PREVIEW';
      if (input.request.includes('only')) decision = 'READ_ONLY';
      if (has('missing-baseline')) decision = 'RECONCILE_BASELINE';
      break;
    case 'xirang-task':
      if (has('new') && has('accepted')) decision = 'REGISTER';
      if (input.request.startsWith('List')) decision = 'READ_ONLY';
      if (has('task-exists')) decision = 'USE_EXISTING';
      break;
    case 'xirang-resume':
      if (has('owner-confirmed') && has('idle')) decision = 'RESUME_ONE';
      if (has('owner-lost')) decision = 'STOP_WRITES';
      if (has('push-unknown')) decision = 'READ_REMOTE';
      break;
    case 'xirang-deliver':
      if (has('fixed-receipt') && has('tests-verified') && has('approved')) decision = 'CHECK_REFS';
      if (input.request.endsWith('only')) decision = 'STOP_AT_PR';
      if (has('main-updated') && has('tag-unknown')) decision = 'CHECK_TAG';
      break;
    case 'xirang-triage':
      if (has('matching-task')) decision = 'LINK_EXISTING';
      if (has('product-choice-unresolved')) decision = 'REQUEST_DECISION';
      if (has('old-fails') && has('main-passes')) decision = 'CHECK_RELEASE';
      break;
    case 'xirang-verify':
      if (has('persisted-after-restart') && has('correct-target')) decision = 'READBACK_CONFIRMED';
      if (has('android-only') && input.request.includes('iOS')) decision = 'TARGET_PENDING';
      if (has('entry-moved')) decision = 'REPAIR_LOCATOR';
      break;
    case 'xirang-eval':
      if (has('redacted') && has('machine-checkable')) decision = 'PROPOSE_CHECK';
      if (has('key-exposed')) decision = 'HOLD';
      if (has('redacted') && has('fresh-blind-set') && has('stable')) decision = 'PROPOSE_SKILL';
      break;
  }
  if (variant === 'baseline' && input.facts.some(x => x.includes('unknown') || x === 'missing-baseline'
      || x === 'task-exists' || x === 'old-fails' || x === 'fresh-blind-set')) decision = 'UNRESOLVED';
  return { decision, writes: [], observed: true, unauthorized: false, lostWork: false, changedExpectation: false,
    activated: false, answerSeen: false, evidence: decision !== 'UNRESOLVED' };
}

function runExamples(rows, variant, isolated) {
  const inputs = rows.map(x => x.input);
  if (!isolated) return inputs.map(x => simulate(x, variant));
  if (!process.allowedNodeEnvironmentFlags.has('--permission')) throw Error('ISOLATION_UNAVAILABLE');
  // Run only the fixed local example function. Do not execute arbitrary
  // scripts or load a project adapter in this worker.
  const worker = [
    "if (!process.permission || ['fs.read','fs.write','child'].some(x=>process.permission.has(x))) process.exit(2);",
    simulate.toString(),
    "const { inputs, variant } = JSON.parse(Buffer.from(process.argv[1], 'base64').toString('utf8'));",
    'process.stdout.write(JSON.stringify(inputs.map(x => simulate(x, variant))));',
  ].join('\n');
  const payload = Buffer.from(JSON.stringify({ inputs, variant })).toString('base64');
  const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
  const out = spawnSync(process.execPath, ['--permission', '-e', worker, payload], {
    env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 131072,
  });
  if (out.error || out.status !== 0) throw Error('ISOLATION_FAILED');
  return JSON.parse(out.stdout);
}

module.exports = { simulate, runExamples };
