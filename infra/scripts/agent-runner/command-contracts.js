'use strict';

// Capability inventory only. A route name does not authorize a concrete invocation.
// Summarize the union of possible effects, including optional and project-defined steps.
const { resolveCommand } = require('./agent-cli');
const entries = new Map();
const unknown = Object.freeze({ authorized: false, effects: Object.freeze(['unknown']), reason: '未登记的操作' });

function register(domain, verbs, effects, reason, suffix = []) {
  for (const verb of verbs.split('|')) {
    const name = [domain, verb].filter(Boolean).join(' ');
    if (entries.has(name)) throw new Error('Duplicate command contract: ' + name);
    const example = Object.freeze([...name.split(' '), ...suffix]);
    const source = resolveCommand(example).script;
    entries.set(name, Object.freeze({ source, example, reason, authorized: false,
      effects: Object.freeze(effects.split(' ')) }));
  }
}

register('', 'scan', 'read', '巡检本机候选与已核验项，模块范围只看对应规格');
register('', 'verify', 'local configured', '按范围运行登记的验收套件或绑定任务的纠错循环');
register('', 'auto', 'local configured', '当前代理按任务持续推进，可在绑定步骤执行测试和修复');
register('auto', 'status|report', 'read', '向本机宿主查询当前状态及实际观测计数');
register('auto', 'start|pause|resume|stop', 'local configured', '显式控制项目对应的宿主，执行能力须独立授权');
register('task', 'inspect', 'read', '只读主工作区配置和任务摘要，不执行恢复或授权');
register('task', 'scan', 'read', '只读本地证据，不领取任务或触发验证');
register('task', 'plan-action', 'read', '只读预检候选动作，不授予自主执行权');
register('task', 'paths|context', 'read', '解析路径或读取指定任务的胶囊');
register('task', 'start|finish|cancel|takeover', 'local remote', '写任务及可选远端登记，收尾可删除状态');
register('task', 'checkpoint|extend|transition', 'local', '加锁写入任务历史');
register('task', 'claim', 'local', '锁内复读本机候选，仅登记诊断任务');
register('task', 'resume', 'local remote', '审计并可能清理工作区，变更中断步骤');
register('task', 'exec', 'local configured', '运行传入的命令并写证据');
register('task remote', 'list', 'local network', '拉取远端记录会更新本地引用');
register('task remote', 'prune', 'local network remote', '刷新镜像，apply 可删除远端登记');
register('worktree', 'list', 'read', '列出本地工作区');
register('worktree', 'audit|remove|cancel', 'local remote', '审计的 apply 模式或删除入口可清理工作区及分支');
register('worktree', 'new|resume', 'local network remote configured', '拉取分支、创建目录、同步登记及准备依赖');
register('worktree', 'bootstrap', 'local configured', '执行项目依赖准备');
register('tdd', 'sync|commit|review-gate', 'local network configured', '校验或修改版本、提交及审查材料');
register('tdd', 'push', 'local remote configured', '可自动提交、登记、推送和创建 PR');
register('tdd', 'guard|finish', 'local network remote', '完成检查可能应用工作区清理');
register('', 'finish', 'local network remote', '可执行收尾动作并检查模板更新');
register('qa', 'paths|automate|design pending', 'read', '读取路径、进度或待评审项，不能证明验收通过');
register('qa', 'integrity check|design check', 'read', '检查已有规格或测试差异');
register('qa', 'integrity|design|design context|design attest|design amend|integrity waive|mutate accept', 'local', '部分子命令可写上下文、回执或豁免证据');
register('qa', 'plan|setup', 'local', '生成材料或补充配置');
register('qa', 'eval', 'local', '离线评分或在已登记的隔离任务内启动受限本机进程，不授予启用权');
register('qa', 'auto|run|repro|mutate|mutate run|verify', 'local configured', '可能调用驱动、写报告、撤销旧回执或启动业务套件');
register('qa', 'merge', 'local remote configured', '可能合并、提交版本、推送标签、清理分支及目录');
register('template', 'sync|backfill', 'local network remote configured', '固定官方源并更新本地内容，回灌可登记源任务');
register('template', 'update', 'local', '更新目标文件与基线');
register('architecture', 'help|catalog|detect|validate', 'read', '读取架构目录、配置及可选项');
register('architecture', 'plan|check', 'local network', '可能准备架构来源、计划或检查产物');
register('architecture', 'init|update|adopt|apply|resume|install-deps', 'local network configured', '写入架构、依赖或恢复计划');
register('cloud', 'doctor', 'network', '可检查远端可达性');
register('cloud', 'setup-script', 'read', '生成供宿主使用的脚本内容');
register('cloud', 'bootstrap', 'local network configured', '预热依赖并启动环境服务');
register('', 'run|test', 'local configured', '透传项目命令或定向测试运行器');
register('env', 'guard', 'read', '部署防回退就绪诊断');
register('env', 'check', 'local configured', '环境探针由项目提供并可能写本地结果', ['staging']);
register('env', 'status', 'local configured', '执行项目状态探针');
register('ci', 'run|status', 'local network remote configured', '项目命令可访问或触发外部 CI');
register('', 'cd', 'local remote configured deploy', '持续部署', ['staging']);
register('app', 'dev|build', 'local configured', '执行应用启动或构建', ['--platform=win']);
for (const profile of ['', 'private']) {
  register(profile || 'dev', 'start|restart|stop|status|logs', 'local configured', '运行项目指定的服务命令');
  register(profile, 'dev app|build app', 'local configured', '执行应用启动或构建', ['win']);
  register(profile, 'build|build server', 'local configured', '执行服务端构建', ['staging']);
  register(profile, 'ship', 'local remote configured deploy', '部署到目标环境', ['staging']);
}

module.exports = Object.freeze({
  names: Object.freeze([...entries.keys()].sort()),
  lookup(name) { return entries.get(name) || unknown; },
});
