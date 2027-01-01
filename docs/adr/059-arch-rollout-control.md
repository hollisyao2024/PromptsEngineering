# ADR-059 暂停接收与核实在途动作

采用。承接 [ADR-050](050-arch-host-budget.md)、[ADR-051](051-arch-local-host.md) 与[试点判定](058-arch-pilot-comparison.md)。

## 约束

关闭一个文件监听器不能证明没有运行的命令。项目开关也不能撤销发往远端的动作。上游调度器负责冻结所有相关入口、跨进程互斥、现场核查与控制权。模板不注册系统服务。这里的接口用于显式注册的受信 Node 宿主。

## 协议

- `runner.pause()` 先冻结本句柄。执行模式要求共享预算暂停成功。控制被拒时仍不让当前句柄接新任务，不能推断其他进程已经停用。待核实后显式重试控制。观察模式不触碰预算。
- `budget.pauseSnapshot()` 需要 host.allowControl('inspect') 严格返回 true。在原协调根取得短期互斥锁，校验现有账本并统计全部未决条目。没有写回、结算或清空历史。未初始化、锁冲突、时间异常和损坏按不可确认处理。计数覆盖共享根，可能包括前台和其他项目。
- `runner.shutdownStatus()` 仅在本句柄已确认暂停后检查。DRAINING 表示本轮仍活动或共享账本有未决项。active 是保守的活动指示数，取当前轮占用和未决总数的较大值，不重复累加。缺乏证据时 VERIFY_REQUIRED 且 active 为 null。
- 宿主同步实现 `authority.confirmDrained({projectId, challenge})`，核实上游和其他句柄停止接收、进程及子进程空闲、远端和外部动作已独立查证。返回相同 projectId、当次 challenge 和三个严格为 true 的字段 intakeFrozen、workersIdle、effectsVerified。外部核实需要异步时，先保留 VERIFY_REQUIRED，由宿主完成核实后再查。原样回显请求、重用旧确认或信任任务自报均无效。该接口依赖受信宿主，无法约束伪造证据的宿主。
- 回调在锁外执行。返回后重读主工作区策略与预算快照，确认本地暂停、无在途、状态一致才返回 DRAINED。每次独立核查，结果均为 authorized=false、acceptance=UNVERIFIED。它是瞬时观测，不能作为跨机互斥、QA、任务收尾或回滚凭据。
- 持续冻结上游直到该范围的全部句柄 stop 并完成项目停用。若宿主先崩溃，由独立管理端核实存活进程与在途工作，重新绑定同一主仓和预算根后检查。不得重建空账本、覆盖用户工作或回放未知副作用。恢复与手动入口见[运行指南](../guides/autonomy-rollout.md)。

## 验证

[安装演练与反例](../../plugins/__tests__/rollout-controls.test.cjs)覆盖原生命令入口、观察零写入、在途诊断、丢回执、暂停失败、独立确认、核对期间状态变化、配置关闭、历史保留和恢复去重。真实部署和系统唤醒另验。
