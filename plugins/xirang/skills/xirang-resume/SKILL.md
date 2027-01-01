---
name: xirang-resume
description: "恢复或接手息壤 Xirang 既有任务，核对断点、执行权和未决结果，继续获准工作。只查状态或回顾历史时保持只读。"
---

先读[共同执行边界](../../references/workflow.md)，完整加载目标项目的基础规则。确认项目、任务和工作区归属。只查询时使用现有 `task context` 或可用的 `task inspect`，避免写锁。

- 继续任务前核实原执行器已停止，检查活动进程、未提交内容与远端归属。发现 TASK_CLAIM_LOST 或其他明确失权信号，按 `--intent resume --lost` 停止新写入，保留原现场，报告可核验的持有者代次和下一步。禁止自动 takeover、删锁或另建同名任务。
- 手动恢复已知 ID 按项目规则先运行 `pnpm agent -- task resume --task <任务ID>`，再运行 `pnpm agent -- task context --task <任务ID>`。要求仅恢复指定任务时确认支持 `--isolated` 后用于 resume。无人值守仅通过独立授权的隔离宿主。未知 ID 才用 `resume --auto`，多候选不猜选。没有状态先核实是否已结束或迁移。
- 在 WORKTREE 或 NEXT_CWD 复读证据和剩余额度。对 push、merge、部署等结果未知的动作保留 verify_required，先查 PR、固定 SHA、远端和环境读回，禁止盲重放。策略拒绝时停下该操作，普通工具错误先排除部分成功。预算恢复不能清零纠错次数。
- 根据 CONTINUATION_ACTION 推进。遇到用户决策只提必要问题。输出已核实的断点、下一步和未验范围，保留本机修改与既有任务记录。
