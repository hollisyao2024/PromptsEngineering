# ADR-056　独立查证外部交付

采纳。X20 复用 ADR-043、048、054、055 和 deploy-guard。仅覆盖受信宿主调用的测试、预发环境 ship 和 cd。模板不开放生产部署、商店提交或付费请求。旧手动命令语义不变。

- 项目启用 ops.deployEnabled 和适用环境的 ops.rollbackGuard。单一 origin，拒绝浅克隆、无租约、版本回退或分叉。仅允许受版本管理的单个 Node 脚本带 {source_args}。精确传入 --sha，并提供 AGENT_ENV、AGENT_DEPLOY_SHA、AGENT_OPERATION_ID 和 AGENT_TARGET_ID。脚本受宿主隔离并按操作标识幂等。仅批准经过检查的依赖和环境。
- ops-run.main 的独立 authority 提供 readScopes、external.targetId 与 external.expected（均为 SHA256 摘要）、同步 confirmExternal 和 observeExternal。前者核实阶段、真实环境、项目、审批意图、版本、业务预期、额度和操作标识，严格 true 才继续。使用远端任务登记时还需要 ADR-054 的独立确认。环境的 URL、凭据、预期数据及执行入口均不得由反馈文本指定。
- 宿主从独立只读接口返回 kind、targetId、operationId、revision 和 value。phase 有 absent、submitted、approved 和 deployed 等值，version 返回精确提交，health 返回布尔值，journey 为真实业务观察结果摘要。敏感内容不写入任务。若配置 readDeployedCommand，仍须与独立版本一致。租约内再次检查是否已存在相同操作，写入意图后只发送一次，回执丢失可用操作及版本独立读回。若部署引用尚未推进或锁仍在，保留核实状态。
- 在原任务 state.json.external 中保存固定身份与追加事件。每个任务限一个自主部署目标。未证实不允许完成或交接。重启后同一意图只观察，禁止新建任务绕过未决状态。故障时先查原动作、版本与租约，按原项目获批路径协调，不自动抢锁或回滚。验证期结束后的持续健康由另行批准的巡检负责。

回归 autonomy-release.test.js 使用本机回环服务、真实 Git 裸仓、部署租约和独立读取进程。待审/待发布判定使用合成状态，真实预发、真实商店和生产结果另计。
