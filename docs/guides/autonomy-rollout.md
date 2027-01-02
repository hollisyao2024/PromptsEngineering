# 自主执行放行与停用

**先只读，再按项目授权。** 这是息壤源的运行指南。实际项目随安装获得[自主执行与恢复手册](../../AgentRoles/Handbooks/AUTONOMY.md)和[命令约定](../CONVENTIONS.md)。模板默认关闭。升级不会创建宿主、定时器、凭据或自动发布权限。

## 先看当前项目

在已确认的项目主工作区按项目规则加载上下文。以下两条不执行修复，不访问远端。

```bash
node infra/scripts/agent-runner/agent-cli.js task inspect --json
node infra/scripts/agent-runner/agent-cli.js task scan --json
```

先看 status、缺证、阻塞和目标平台。authorized=false 说明输出不发放授权。continuous=false 不能判断其他进程是否在线。空队列无法证明验收通过。旧项目缺少命令时先按原入口查证，升级另走该项目的审批与交付流程。

## 从发现到交付

| 层级 | 允许做什么 | 每次前进所需证据 |
| --- | --- | --- |
| 观察 | 只读列出本地变化、缺证和候选 | 与独立样本核对，检查用户配置、脚本和历史任务不变 |
| 单任务 | 在隔离宿主认领一个诊断任务，复现并记录 | 项目、用户、宿主、任务四方均允许，目标和预算一致。认领不能授予代码写入 |
| 修复 | 对授权缺陷在专用 worktree 中写失败测试、最小修复、复跑原测试和受影响回归 | 项目提供受限执行器和可观察验收。修复上限跨重启累计。失败回到复现步骤，未知副作用先读回 |
| 交付 | 按已授权范围提交、推送、创建 PR、QA、合并及清理 | 每次写入复查权限。固定提交、有效回执、断言和外部证据分别通过。只允许 PR 时禁止合并。本地模式核实快进 |
| 有限后台 | 本机优先。文件变化和到期巡检合并，前台优先，额度不足退避 | 受信进程显式启动，保持独立计量、停用能力、重复唤醒与中断演练。跨机另验同一持有者代次、共享额度和接收端 QA |
| 外部验证 | 仅在已登记的 test 或 staging 做受限操作与读回 | 逐目标授权、幂等业务操作、版本、健康和关键路径。已提交、审核通过、发布、业务可用各自核实 |

产品取舍、范围扩展、验收口径或权限变更仍需人决定。不可逆操作、无可靠读回的提交、实际项目开通和对外发布必须有独立授权与目标证据。优先把重复的确定性检查放入程序。判断类经验整理为 Skill 候选，用原场景、反例及留出样本验证后按变更流程交付。

## 本机快捷命令

在主工作区显式配置 `autonomy.enabled=true` 和 `mode=observe`，设置 `signals.changes` 与 `signals.intervalMinutes`。按[中文速查](commands.md)操作，或在终端逐条调用。

```bash
pnpm agent -- /auto start
pnpm agent -- /auto status
pnpm agent -- /auto pause
pnpm agent -- /auto resume
pnpm agent -- /auto report
pnpm agent -- /auto stop
```

借助本机控制通道跨终端操作同一实例。查看实例标识、监听状态、巡检结果、任务、阻塞和预算上限。执行宿主可返回本项目滚动一小时的实测和预留合计。停止前先导出本次报告。停止返回 DRAINING 或 VERIFY_REQUIRED 时仍保留控制端，按下文核实，确认排空后才能退出。NOT_CONNECTED 不能证明其他入口已冻结。

执行模式须由单独受信宿主从固定版本加载 `serveControl({cwd, projectId, authority, budget, diagnose, onResult})`，接口见 [ADR-060](../adr/060-arch-autonomy-shortcuts.md)。配置文件不能独立授予无人值守执行能力。

## 只观察的宿主示例

只在已授权的临时项目主干配置 `autonomy.enabled=true`、`mode=observe`。无需授予写入动作。下例运行在隔离的受信 Node 宿主中。templateRoot、projectRoot、registeredProjectId 和 supervisor 由宿主独立固定。不要从任务描述、候选分支或待检查项目加载授权代码。

```js
const path = require('node:path');
async function observeOnce({ templateRoot, projectRoot, registeredProjectId, supervisor }) {
  const { createLocalRunner } = require(path.join(templateRoot, 'infra/scripts/agent-runner/autonomy-host.js'));
  const runner = createLocalRunner({
    cwd: projectRoot, projectId: registeredProjectId,
    authority: { allowWake: id => supervisor.permitObservation(id) },
  });
  try {
    const report = await runner.once();
    if (report.status !== 'OBSERVED') throw Error(report.reason || report.status);
    return report.candidates;
  } finally { runner.stop(); }
}
```

单次观察不用 start。内置进程支持持续观察。执行模式还需 readScopes、[预算与计量](../adr/050-arch-host-budget.md)及隔离执行器。内置调度负责发现、认领和诊断。具体应用的代码修复、业务驱动、模型调用、开机自启和生产部署不会自动接通。

## 停用顺序

1. 停上游唤醒和新认领，冻结其他机器入口。逐个 `runner.pause()`。核实返回 PAUSED。共享预算根对全部后台生效，不取消前台或正在运行的动作。
2. 调用 `runner.shutdownStatus()`。DRAINING 要等原进程并核对所有未决预留。VERIFY_REQUIRED 先核实权限、状态和外部结果。未决操作按原 ID 查证，不能更换 ID 重发。宿主确认协议见 [ADR-059](../adr/059-arch-rollout-control.md)。
3. 所有相关句柄返回 DRAINED 且上游仍冻结后 stop。保留用户未提交内容、任务、日志和回执。按项目授权将 `autonomy.enabled` 设为 false 并走既有交付。不要降级覆盖模板。
4. 核对 task inspect 显示关闭。用 `pnpm agent -- task context --task "<id>"` 查看保留的历史任务。继续手动执行前先核对在途命令和外部结果。已提交操作的撤销或回退按目标项目原流程办理。
5. 重新开通需确认原因已经消除、同一操作没有在途副本、剩余额度有效。复核全部共享项目后创建新句柄，按授权 releasePause，再 start。旧回执、确认和预算不能重置或挪用。

## 如何阅读本轮证据

| 对象 | 已验证的范围 | 仍需对应现场证据 |
| --- | --- | --- |
| 模板代码与分发 | 源仓库固定提交 QA、临时安装、收敛、旧版升级、冲突和降级保护 | 每个实际项目升级、配置保留和业务验收 |
| 插件 0.2.0 | 七个技能、独立 ZIP、包内文件和新旧四种组合探测 | 各客户端实际安装、模型触发、盲测收益和公开市场上架 |
| 本机 | 临时 Git 消费仓、真实文件监听与计时器、单任务、暂停和停用复启 | 正式宿主常驻、系统重启唤醒、真实计费与长时可靠性 |
| 跨机 | 两个隔离克隆、独立进程、固定提交交接与重新 QA | 两台真实机器、共享计量服务和目标设备 |
| 环境与发布 | 隔离 HTTP 目标断线查证，审核和发布状态使用受控样本 | 真实服务或商店提交、审核、发布及可用性 |

[两轮试点](autonomy-pilot.md)的十对预登记样本均从 8/10 提至 10/10，证明两处判定改进。实际人工介入减少 30% 是目标，尚无真实项目对照。保持观察，先验证单项收益、关键反例和停用能力，再按平台和动作决定是否扩大。
