# ADR-050 本机动态预算和停止控制

已采纳。依赖 ADR-043、047、049 与 qa auto 的有序纠错记录。

## 范围

受信宿主创建 `createBudget(host)`。anchor 是宿主固定的主工作区根，同一执行器的全部项目共用，禁止从任务参数选择。以该根解析 tmp/autonomy 下的 budget.json。宿主负责持久保存、保护及验证协调根，不同根之间没有共享总量。摘要仅用于校验意外损坏。无可靠隔离的适配器不得声称实现全机强制限制。

## 控制

- host.allowControl 独立检查 initialize、pause、resume。只在首次启用且确认无历史债务时初始化。重复初始化保留暂停、消耗及在途记录。缺失或损坏时禁止自动重建。停止新后台动作后清点在途记录，暂停不取消任何现有命令。显式恢复不清额度。
- host.readLimits 返回 total、foreground、background 三份与项目 budget 同形的上限。滚动 60 分钟，用完成时间计入整笔。项目、通道和宿主总量分别检查。任务数按项目和任务 ID 去重。并发按未结算动作计数，实测耗时累计。预留为该动作预计最长占用，运行超时只会压缩后续额度，不能保证运行命令的墙钟截止。
- host.readLoad 可提供 foregroundPending、busy、rateLimited 或 retryAfterMs。前台活动时后台让行，过载默认退避 60 秒。宿主获知限流后用 backoff 延后新后台工作。无遥测时仍需独立提供限额，按时长、任务数与并发限制。宿主可从可用额度中另行留出核验和归档资源。
- perform(request, run) 在严格锁内校验四方权限，保存预留后释放锁并调用受信执行器。request 绑定 cwd、authority、lane、action、taskId、stepId、operationId、durationMs、calls、costMicros。operationId 是宿主为一次资源使用分配的稳定标识，丢回执不得换号重放。预算 ID 不能代替交付记录中的业务动作 ID。
- 不计费的本地动作必须同时声明零调用和零费用。计费动作须提供调用及费用硬上限、实际限制该笔用量的 enforceCap 和独立 readReceipt。不能把估价、项目开关或自报成功视为该能力。禁止给零额度执行器接通计费通道。
- 结果未知保留原预留，recover 只接受匹配 ID、明确完成且在上限内的独立观测。超额、回执丢失或计量不可信时停用相应适配器并核实账单，不自动补发。跨周期保留未决记录。已确认结算的过期记录在下一次写入时回收。

预算约束不签发操作权限，仍须在动作边界复核。SETTLED 只表示资源已结算。QA 修复次数和验收仍取任务和证据，预算窗口不能重置。
