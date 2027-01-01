# ADR-051 显式本机宿主

已采纳。沿用 ADR-043、047、049、050。

## 边界与运行

首个适配器使用已有 Node 执行器的 fs.watch 和定时器。它只在受信进程存活且显式启动时工作。安装、导入、task inspect 和 task scan 均不创建常驻服务。普通 Codex 会话可手动执行只读命令。桌面端、操作系统定时器、计费模型和远程业务系统均未自动接入。

- 从隔离且固定的模板副本加载 `infra/scripts/agent-runner/autonomy-host.js`，不得从开发分支加载可写代码作为授权来源。受信进程在注册时固定主工作区根和 projectId。每轮复核主干、项目、配置、权限和唤醒许可。数据源不得指定执行脚本。
- `createLocalRunner({cwd, projectId, authority, budget, diagnose, onResult})` 返回本地控制柄。projectId 从已确认仓库的 task scan 读取并由宿主独立绑定。authority.allowWake(projectId) 每次同步确认。execute 还需 ADR-043 的 readScopes、恢复所需的 confirmIdle、ADR-050 预先登记的 budget。缺少能力不放行相应操作。
- once 手动触发一次。observe 仅读当前结果，定时进度留在内存。execute 先预选，再在预算、项目锁和候选键复核下登记。只允许无计费的本地动作。输入变化只触发扫描。空闲与重复候选不调用诊断执行器。每个新认领或精确恢复的诊断任务最多交接一次给受信执行器。
- diagnose 仅接收 projectId、taskId、generation、revision。返回相同任务、代次、提交与 status=RECORDED，随后复读任务和证据。此结果只描述该轮观测，不能作为修复授权、QA 通过或任务关闭。无诊断执行器仅登记。接入模型前须另行隔离、计量和验证授权。
- start 显式启用，online 只表示此句柄的监听状态。事件短时合并，周期以最后成功检查计算。仅需定时可关闭 signals.changes。onResult 接收每轮结果。监听故障、权限拒绝和未知结果停止监听。遇阻塞复核现场后显式重启。暂停使用 pause，恢复用 releasePause 后再 start。stop 永久关闭当前句柄，不清理任务。先停止所有句柄，再停用项目声明。
- recover(taskId) 只接受已绑定诊断任务，先确认原执行器已退出。verify_required 不执行下一步。未知预算预留先按 ADR-050 独立核销。已有任务不可通过重复唤醒抢占。

## 验证

使用临时本机项目验证原生文件事件、定时器、停用与独立子进程交接。计时测试将受控时钟推进至间隔末段，再等待真实计时器触发。不能据此推断系统休眠、重启自启动、长期在线、桌面自动化或真实模型可用。
