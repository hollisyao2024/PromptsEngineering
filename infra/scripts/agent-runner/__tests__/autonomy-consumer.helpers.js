'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { replay } = require('./autonomy-replay.helpers');

// Install the real template over a small, deliberately failing Node project.
// No network or existing project is required by this fixture.
function consumer(t, configure = () => {}) {
  const { spawnSync } = require('node:child_process');
  const { buildAgentAssets } = require('../../../../tooling/xirang/template');
  const { planUpdate, applyPlan } = require('../../../../tooling/xirang/engine');
  const { designDoc, writeFiles, DIMENSIONS } = require('../../qa-tools/__tests__/qa-design.helpers');
  const { prdDocument, pathsDocument } = require('../../qa-tools/__tests__/fixtures/business-testing/builders');
  const s = replay(t, 'local');
  const target = s.projectRoot;
  const source = path.resolve(__dirname, '../../../..');
  function invoke(cwd, bin, args, expected = 0) {
    const out = spawnSync(bin, args, { cwd, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 90000 });
    assert.equal(out.status, expected, args[0] + ' ' + args[1] + '\n' + out.stdout.slice(-1900) + out.stderr.slice(-800));
    return out.stdout.trim();
  }
  const git = (cwd, ...args) => invoke(cwd, 'git', args);
  const cli = (cwd, ...args) => invoke(cwd, process.execPath, ['infra/scripts/agent-runner/agent-cli.js', ...args]);
  const config = { git: { mode: 'local' },
    autonomy: { enabled: true, mode: 'execute', actions: ['claim','commit','merge','cleanup'], targets: ['local'] },
    qa: { business: { enabled: true, suites: [{ name: 'unit', platform: 'node',
      command: 'node report.cjs', report: 'reports/unit.xml' }] }, design: { mode: 'enforce' } } };
  configure(config, s);
  fs.writeFileSync(path.join(target,'agent.config.json'), JSON.stringify(config));
  const { assets, inputs, version } = buildAgentAssets(source, target);
  const plan = planUpdate({ target, assets, inputs, packages: { agent: { version } } });
  assert.equal(plan.conflicts.length, 0);
  applyPlan(plan, { runRoot: path.join(s.root, 'install') });
  const ac = 'AC-COUNT-001-01';
  const tc = 'TC-COUNT-001';
  const rule = 'RUL-COUNT-001';
  writeFiles(target, {
    'docs/prd-modules/count/PRD.md': prdDocument([{ id: ac, story: 'US-COUNT-001', platform: 'node', tc,
      given: 'a count', when: 'increment', then: 'one more' }], { intro: '# Count\n\n## AC\n' }),
    'docs/qa-modules/count/PATHS.md': pathsDocument({
      criterion: 'all-transitions', screens: [['SCR-COUNT-001','counter','node','integer']],
      states: [['STA-COUNT-001','SCR-COUNT-001','initial',''],['STA-COUNT-002','SCR-COUNT-001','incremented','']],
      transitions: [['TRN-COUNT-001','STA-COUNT-001','increment','integer','STA-COUNT-002',ac]],
      paths: [['PTH-COUNT-001','TRN-COUNT-001',tc,'one more']],
    }),
    'docs/qa-modules/count/QA.md': '# QA\n\n## Unit\n\nUS-COUNT-001 ' + tc + '\n',
    'docs/qa-modules/count/TEST-DESIGN.md': designDoc({
      rules: [[rule,'rule','increment by one',ac,'P0','example',tc]],
      advs: DIMENSIONS.map((d,i) => ['ADV-COUNT-00' + (i+1),rule,d,
        d === 'boundary' ? 'zero' : '不适用：无依赖的纯函数',d === 'boundary' ? 'one' : '-',d === 'boundary' ? tc : '-']),
    }),
    'docs/data/nfr-tracking.md': '| NFR | 指标 | 状态 |\n|---|---|---|\n| NFR-COUNT-001 | deterministic | 达标 |\n',
    'src/count.cjs': 'module.exports = n => n;\n',
    'count.test.cjs': "require('node:test')('AC-COUNT-001-01 TC-COUNT-001',() => {const inc = require('./src/count.cjs');for (const n of [0,1,7]) require('node:assert/strict').equal(inc(n), n+1);});\n",
    'report.cjs': "const fs=require('node:fs');fs.mkdirSync('reports',{recursive:true});const r=require('node:child_process').spawnSync(process.execPath,['--test','--test-reporter=junit','count.test.cjs']);if(r.error)throw r.error;fs.writeFileSync('reports/unit.xml',r.stdout);process.exitCode=r.status??1;\n",
  });
  fs.appendFileSync(path.join(target,'.gitignore'), '\nreports/\n');
  git(target,'add','.');
  git(target,'commit','-qm','consumer contract and failing example');
  return { s, target, git, cli, ac, tc, config, invoke };
}

module.exports = { consumer };
