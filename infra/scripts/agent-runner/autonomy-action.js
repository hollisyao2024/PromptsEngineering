'use strict';

const { planAction, denied } = require('../shared/autonomy-policy');

function preview(argv) {
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (Object.hasOwn(values, flag)) return denied('INVALID_ARGUMENT');
    if (flag === '--json') values[flag] = true;
    else if (['--task', '--action', '--target'].includes(flag) && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      values[flag] = argv[++i];
    } else return denied('INVALID_ARGUMENT');
  }
  const taskId = values['--task'];
  const action = values['--action'];
  const target = values['--target'];
  if (!taskId) return denied('INVALID_ARGUMENT');
  if (['deploy', 'verify-environment'].includes(action)) {
    if (!target) return denied('TARGET_REQUIRED');
    return planAction({ taskId, kind: 'ops',
      args: ['--action=' + (action === 'deploy' ? 'ship' : 'env-check'), '--env=' + target] });
  }
  if (target || (action && !['inspect', 'scan', 'push', 'merge'].includes(action))) return denied('INVALID_ARGUMENT');
  return planAction({ taskId, kind: action });
}

function runPlanAction(argv) {
  const out = preview(argv);
  if (argv.includes('--json')) console.log(JSON.stringify(out));
  else {
    console.log('STATUS=' + out.status);
    console.log('SUMMARY=' + out.summary);
    console.log('ACTION=' + (out.action || 'UNKNOWN'));
    console.log('EFFECTS=' + (out.effects || []).join(','));
    console.log('AUTHORIZED=false');
    console.log('SIDE_EFFECTS=NONE');
    console.log('NEXT_ACTION=' + out.nextAction);
  }
  return out.status === 'OK' ? 0 : 1;
}

module.exports = { runPlanAction };
