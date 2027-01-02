'use strict';

// Only complete, affirmative requests dispatch. Ambiguous prose stays with the
// agent. Never execute a command taken from a report, task title or log.
const verbs = new Set(['scan','verify','auto']);
const controls = new Set(['start','status','pause','resume','stop','report']);
const phrases = new Map([
  ['检查遗漏','scan'], ['检查项目遗漏','scan'], ['自主验收','verify'], ['连续开发','auto'],
  ['启动持续自主运行','auto start'], ['启动自主运行','auto start'], ['开启自主运行','auto start'],
  ['查看自主运行状态','auto status'], ['自主运行状态','auto status'], ['查看当前任务、进度、阻塞和预算','auto status'],
  ['暂停自主运行','auto pause'], ['暂停领取新任务','auto pause'],
  ['恢复自主运行','auto resume'], ['继续自主运行','auto resume'],
  ['停止自主运行','auto stop'], ['安全停止自主运行','auto stop'], ['核实在途任务后安全停止','auto stop'],
  ['汇总自主执行成果和待决策事项','auto report'],
  ['汇总自主运行成果','auto report'], ['查看自主运行报告','auto report'], ['自主运行报告','auto report'],
]);
const domain = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const invalid = () => { throw Error('INVALID_SHORTCUT'); };

function resolveShortcut(argv) {
  const first = argv[0] || '';
  if (!verbs.has(first) && !/^\/(?:scan|verify|auto)(?:\s|$)/u.test(first)
    && !/^[\u3400-\u9fff]/u.test(first)) return null;
  if (argv.some(x => typeof x !== 'string' || /[\u0000-\u001f]/u.test(x))) invalid();
  const flag = argv.findIndex(x => x.startsWith('-'));
  const words = argv.slice(0,flag < 0 ? argv.length : flag).join(' ').trim();
  const flags = flag < 0 ? [] : argv.slice(flag);
  const chinese = words.replace(/^(?:请帮我|请|帮我)/u,'').replace(/[。！]$/u,'')
    .replace(/ +/g,'').replace(/^(检查|自主验收)一下/u,'$1').replace(/模块有没有遗漏$/u,'模块的遗漏');
  const scoped = /^(?:检查([a-z0-9-]+)模块的?遗漏|(检查遗漏|自主验收|连续开发)([a-z0-9-]+)模块)$/u.exec(chinese);
  const canonical = phrases.get(scoped ? scoped[2] || '检查遗漏' : chinese);
  const [verb, action, ...extra] = (canonical || words.replace(/^\//u,'')).split(/ +/u);
  if (!verbs.has(verb) || extra.length || (action && (verb !== 'auto' || !controls.has(action)))) invalid();
  const options = new Map();
  if (scoped) options.set('--module',scoped[1] || scoped[3]);
  for (let i = 0; i < flags.length; i++) {
    const [key, inline, ...extraValues] = flags[i].split('=');
    if (options.has(key) || extraValues.length) invalid();
    if (key === '--json' && inline === undefined) { options.set(key,true); continue; }
    if (action || !['--module','--task','--step'].includes(key) || (verb === 'scan' && key !== '--module')) invalid();
    const value = inline ?? flags[++i];
    if (!value) invalid();
    options.set(key,value);
  }
  const moduleName = options.get('--module');
  const id = options.get('--task');
  const step = options.get('--step');
  if ((moduleName && (!domain.test(moduleName) || moduleName.length > 100)) || !!id !== !!step
    || (id && (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(id) || !/^S[1-9]\d*$/u.test(step)))) invalid();
  const args = [verb];
  if (action) args.push(action);
  if (moduleName) args.push('--module',moduleName);
  if (id) args.push('--task',id,'--step',step);
  if (options.has('--json')) args.push('--json');
  return { script:'infra/scripts/agent-runner/autonomy-shortcuts.js', args };
}

module.exports = { resolveShortcut };
