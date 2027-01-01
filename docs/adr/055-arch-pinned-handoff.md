# ADR-055　按已推送提交交接

采纳。X19 使用 ADR-054 所有权、ADR-043 权限交集和 ADR-046 交付证据。入口为 agent-runner/autonomy-handoff.js，供受信的隔离宿主使用。无常驻服务。普通 worktree resume 语义不变。

1. 发送端在已登记且运行中的 mutation 任务 verify_first 步骤调用 prepareHandoff。只发版本、origin 摘要、任务、分支及提交、前任代次、交接依据及授权引用摘要、五项剩余额度、验收缺口编号和已证操作与回执的摘要。提交必须是远端当前分支尖端。未提交内容、文件、环境、密钥、日志、QA 回执、可执行命令均不传。旧机可以保留工作区。
2. 宿主独立核实双方的目标和授权、原执行者停止、所有在途操作和计量，登记不可被任务替换的交接包摘要。传输渠道由项目授权。不因超时自动夺权。由获准操作者使用既有 task takeover，reason 精确为 handoff- 加交接依据摘要。无本地任务时按既有 task start 建同名、同验收的 TDD 任务，登记 verify_first 步骤并置 running。接手包本身不能触发上述操作。
3. 接收端在干净主工作区调用 acceptHandoff。传入 cwd、packet、authority 和独立同步 runQA 驱动。两机均要求 coordinate 与 handoff，接收方另需 test。除 readScopes 和 confirmCoordination，宿主还须用 confirmHandoff 核实 stage、digest、packet、intentId 与当前授权、额度和证据，对未批准脚本、过期审批、未核实外部动作、非指定接收机一律拒绝。未完成修复计数由宿主对账，不随机器重置。
4. 新代次必须恰为旧代次加一，且显式 takeover 的前任与依据匹配。两机需统一 origin URL。已有分支、旧回执、远端漂移、权限失效时停止。新建模式强制刷新 origin 并固定远端提交，禁止回退到主干和复用本地工作区。检查点间继续验证归属，bootstrap 使用 auto，依赖独立，零依赖按既有探测规则。接收方单独生成测试证据、运行 qa run 与 qa verify，再重算交付摘要。
5. REVERIFIED 仅说明本机复验成功。设备或环境缺口保留 WAITING_EXTERNAL，未生成回执时 localQA 为 UNVERIFIED。禁止拿本机通过替代外部验收或直接合并。若挂载后失败，保留目录和状态，先查验真实结果，再走已有恢复流程，不自动重挂。

隔离用例 autonomy-handoff.test.js 运行两份 Git 克隆、消费模板、独立模块和真实本机 QA。生产双机、共享预算与设备验收另计。
