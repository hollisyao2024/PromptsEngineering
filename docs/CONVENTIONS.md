# 通用工程约定

本文件定义模型作业包的详细协议；应用技术架构独立维护于息壤源的 `architecture/`，实际项目按需取得轻量入口和所选实现。项目专用规则放在根目录 `RULES.md`，项目参数放在稀疏 `agent.config.json`；模板源根目录不提供项目 `RULES.md`；首次应用与更新均从 `infra/templates/agent/RULES.example.md` 初始化缺失的目标文件，已有文件保持不变。

## 1. 路径与仓库拓扑

所有仓库内相对路径以主 Git worktree 根为基准。推荐容器结构：

```text
<container>/
├── repo/          # 主 worktree
├── worktrees/     # 修改任务 worktrees
├── tmp/           # 状态、锁、测试报告
├── cache/         # 可重建缓存
└── artifacts/     # 构建/发布产物
```

脚本必须使用 `infra/scripts/shared/config.js` 的 `resolveRepoRoot()`、`getMainRepoRoot()` 和 `resolveContainerPath()` 解析路径。linked worktree 中禁止以 `../tmp` 猜测容器位置。

写入型稳定命令首次需要容器目录时必须通过共享初始化器自动递归创建：worktree 生命周期声明 `worktrees`/`tmp`，任务与模板运行状态声明 `tmp`，项目命令执行前声明 `tmp`/`cache`/`artifacts`。初始化必须幂等并保护已有内容；配置加载、纯路径解析与无需写入的只读命令不得为补齐目录而产生副作用。目标被文件或符号链接占位、路径非法或创建失败时必须 fail closed，禁止继续后续命令副作用。

应用内部目录约定：`apps/<app>/` 放独立应用，`packages/` 放共享模块，`infra/` 放交付实现，`tooling/` 放工程工具；按实际需要初始化。项目选型与路径写 `architecture.config.json`，采用后的完整目录规范与技术约束以 `docs/standards/directories.md` 及同目录文档为准，源文件位于息壤源码的 `architecture/standards/`；技术选择不重复写入 `RULES.md`。

主 worktree 保持在 base branch。修改 tracked 文件只在专属 worktree 中进行；只读诊断可在任意 worktree。每个 worktree 独立安装依赖，包内容复用交给包管理器 store。

分发的 `.gitignore` 受管块忽略各层 `node_modules/`，不替项目选择锁文件策略。首次使用包管理器生成的锁文件须按项目策略审查并在修改 worktree 提交，不得为通过干净工作区门禁反复删除依赖或锁文件。模板初始化不伪造空锁文件，也不覆盖已有忽略规则或已跟踪文件。若 pnpm 包装入口在任务开始前生成文件，可直接运行等价的 `node infra/scripts/agent-runner/agent-cli.js ...` 进行任务登记与只读排查，再在专用 worktree 处理合法元数据；不放宽模板同步的干净工作区检查。

## 2. 配置

有效配置按以下优先级合并：

```text
CLI > 环境变量 > agent.config.json > infra/templates/agent/config.example.json
```

`config.example.json` 是唯一默认值来源；代码不得再维护第二份大体积默认对象。项目根 `agent.config.json` 只保存与默认值不同的键。目录不存在时，通用脚本应跳过或输出明确下一动作。

模板协议文件：

- `infra/templates/agent/config.example.json`：完整默认值和配置结构。
- `infra/templates/agent/project-config.example.json`：新项目的稀疏配置起点。
- `infra/templates/agent/package-scripts.example.json`：推荐公共命令，不代表完整兼容别名。
- `infra/templates/agent/template.manifest.json`：模板所有权和合并策略。

配置和 JSON 文件使用 UTF-8、两个空格缩进、文件末尾换行。密钥只能从环境或忽略的本地文件读取。

## 3. 模板所有权

作业包入口 `agent/manifest.json`，架构包入口 `architecture/manifest.json`；共用 `tooling/xirang` 的冻结计划与版本化基线。`xirang.lock.json` 与 `.xirang/baselines.json` 随项目提交，运行日志位于容器 tmp。Manifest 支持以下策略：

- `overwrite`：模板自有文件升级，先比对已安装基线并阻断未经接管的本地修改。
- `update` / `merge-json` / `merge-yaml`：基线、项目当前、新模板三方合并；重叠修改明确冲突。
- `append` / `append-json` / `append-lines`：只追加新文件或稳定 ID 条目，重复去重；已有迁移不改写。
- `managed-block`：只更新受管块，块外文本归项目。
- `init-if-missing`：仅初始化，已有项目文件不覆盖。
- `project-owned`：模板永不写入。
- `remove`：仅当项目文件与已安装基线一致时删除；已修改则冲突阻断。

作业包清单 `infra/templates/agent/template.manifest.json` 另使用以下兼容写法，规划时映射为上述策略：`merge-jsonc` → `update`，`merge-package-scripts` → 仅 `scripts` 字段的 `merge-json`，`append-block` → `managed-block`；`generated` 与 `exclude` 不分发。

`RULES.md`、真实项目文档、源码、业务部署脚本和已有 `agent.config.json` 均属于项目；`RULES.md` 仅在缺失时初始化，已有内容（包括空文件）不改写，初始化后由项目维护。仅模板接入初始化允许缺失规则，创建后必须全文预读再进行其他项目副作用；空文件或读取失败仍按基础规则阻断。模板更新流程必须：

1. dry-run 并报告 create/update/merge/conflict/skip；
2. 冲突时 fail-closed；
3. apply 后校验哈希和文件范围；
4. 再次 dry-run，预期无差异。

架构命令使用 `pnpm agent -- architecture catalog|detect|validate|plan|init|update|adopt|check`。初次获取轻量架构入口用 `template sync --include architecture`；默认同步更新作业包及已采用模块，`--scope agent` 只更新作业包且不能同时 include architecture。采用 React/shadcn 后必须按项目 `docs/standards/ui.md` 使用基础控件和唯一 DataTable，禁止业务层原生交互控件；框架选择仍由项目决定。

模板源码不预装应用依赖。实际项目的 `architecture/` 只保存轻量 metadata、固定来源指针与 CLI；完整模板留在源或容器 `cache/xirang/sources/`，按提交和摘要验证。include 只获取工具，init/update 按选择生成代码并默认安装依赖；普通同步不新增技术选择。命令输出 `ARCHITECTURE_SOURCE_ROOT`，从其 `architecture/guides/` 点读指南。旧全量目录只移除 lock 登记且未修改的 runtime 文件，定制与仍被引用的 baseline 保留。

“回灌息壤模板”确定性映射为 `pnpm agent -- template backfill`，是显式操作，仅处理已记录 baseline（`refs/agent/backfill-baseline` 或 `--base`）之后的 template-owned `overwrite` 改动；项目规则、配置、业务文档和 generated 文件不可回灌。命令没有 `<source>` 位置参数，也不接受 `--source`、`--target`、`--template`；目标固定为官方息壤源 `main`，旧 `template.sourceRepo` 与 `AGENT_TEMPLATE_SOURCE_REPO` 已移除并被忽略。

执行流程：匿名 required fetch 官方 `main` 并固定 `FETCH_HEAD^{commit}`（失败即阻断，不回退缓存）→ 在项目容器 `cache/xirang/backfill-source/repo` 的可重建克隆中快进到该 SHA（克隆被改动、远端或分支不符时阻断）→ 校验息壤身份与 manifest → 运行克隆自身的 `task start` 与 `worktree new --phase tdd --task <id>`，从最新官方 `main` 创建新任务 worktree 与分支 → 把候选文件复制到该 worktree 并校验 JSON → 输出 `TASK_ID`、`NEXT_CWD`、`BACKFILL_BRANCH`。之后在 `NEXT_CWD` 中按息壤源自身的 TDD/QA 门禁（`tdd sync → tdd push → qa plan → qa verify → qa merge`）交付到官方 `main`，版本递增与 CHANGELOG 由 `tdd sync` 处理。`--dry-run` 只刷新克隆并列出计划，不创建任务或 worktree；`--task <id>` 指定任务标识（默认 `backfill-<时间戳>`）。写入官方源只用官方源自身的 `GH_TOKEN`，项目 token 不是回退：凭据文件按 `--source-env <path>` > 环境变量 `XIRANG_SOURCE_ENV_FILE` > 项目 `.env.local` 同名键的顺序确定（通常指向官方源主 worktree 的 `.env.local`），须存在、含可用 `GH_TOKEN` 且不是项目自身的 `.env.local`；克隆内 `.env.local` 以软链接指向该文件，指向漂移时纠正，不复制、不输出，已有普通文件则阻断。未配置或无效时正式回灌在创建任务与 worktree 前 `STATUS=BLOCKED`，`--dry-run` 只输出 `TEMPLATE_SOURCE_AUTH` 与 `AUTH_WARNING`。项目 `AGENT_*`、`GH_TOKEN`、`GITHUB_TOKEN` 环境变量不传给克隆的 CLI。官方息壤源自身不是回灌对象，`template.role=source` 时阻断。
### 息壤官方同步

模板的稳定身份为“息壤”（`xirang` / `Xirang`），默认上游是 `https://github.com/hollisyao2024/PromptsEngineering.git` 的 `main` 分支。官方来源由 `template.identity` 与 `template.upstream` 声明，同步与回灌共用该来源。

实际项目中的自然语言“更新息壤模板”确定性映射为 `pnpm agent -- template sync`，唯一目标是当前已核实并向用户明确绝对路径的实际仓库；目标不明确先澄清，不猜路径。该快捷指令固定获取 `https://github.com/hollisyao2024/PromptsEngineering.git` 的 `main` 最新提交，不传 `--source-repo`、`--source-branch` 替换来源；配置来源偏离官方值时由 CLI 阻断。执行器必须先建立 mutation 任务及专用 linked worktree，再在干净的 `NEXT_CWD` 运行命令，并继续项目既有的 TDD/QA 交付链。模板源角色或主 worktree 不得运行同步。

普通同步始终 required fetch，不提供静默离线降级：在容器 tmp 的隔离目录拉取配置分支，解析并固定 `FETCH_HEAD^{commit}`，校验息壤身份、manifest 和同步能力，再调用该固定 SHA 中的最新版 updater。fetch、分支、SHA 或源形状异常时，必须在目标 tracked 文件写入前非零退出；官方公开仓库通过匿名 HTTPS 获取，不读取或发送项目 `GH_TOKEN`，并屏蔽 Git system/global 配置、helper、askpass、额外认证头、Cookie 和 URL 重写；项目自身远端操作继续使用共享 GitHub 鉴权封装。匿名 fetch 失败不切换 token 重试，官方源改为私有时阻断。

updater 必须执行 dry-run → 冲突门禁 → apply → convergence dry-run，并只按 manifest 修改 template-owned 内容。命令固定输出 `TEMPLATE_ID`、`TEMPLATE_REPO`、`TEMPLATE_BRANCH`、`TEMPLATE_COMMIT`、`TEMPLATE_AUTH_MODE`（官方为 `ANONYMOUS`）、`TEMPLATE_FETCH_STATUS`、`TEMPLATE_APPLY_STATUS` 与 `TEMPLATE_CONVERGENCE_STATUS`；失败不得改用缓存或目标项目内的旧快照。

基线存储为单文件 `.xirang/baselines.json`，v2 为 `encoding:br-base64`、解压字节数 `size`、Brotli 6 档无损压缩的 `data`；解压后仍为去重的 `{sha256:原文}`，逐项校验摘要。读取器兼容旧目录及 v1 未压缩 JSON，正式更新自动迁移；不变的压缩包复用原字节。正式更新先验证全部引用、写入新旧并集、发布 lock、剪枝，再删除已登记且校验通过的旧文件；预演不迁移，未登记旧文件保留。包存在但损坏时阻断，不回退旧格式。包与 lock 必须一起提交；旧执行器不保证读取新格式，通过官方同步获取最新 updater。

## 4. 文档与阶段状态

治理流程采用模块化文档：

- `docs/PRD.md`、`ARCH.md`、`TASK.md`、`QA.md`：总纲和模块索引。
- `docs/{prd|arch|task|qa}-modules/module-list.md`：模块登记表。
- `docs/{prd|arch|task|qa}-modules/<domain>/`：功能域详情。
- `docs/data/traceability-matrix.md`：需求到测试的追踪关系。
- `docs/prd-modules/<domain>/PRD.md` 附录 A 的原子 AC 表是验收标准的规格来源；有页面或客户端界面的功能域另在 `docs/qa-modules/<domain>/PATHS.md` 维护界面、状态、转移与操作路径，二者由 `pnpm agent -- qa paths` 校验。

官方息壤源是模板项目，不是实际项目：不为自身编写 PRD、ARCH、TASK、QA 的总纲、模块详情与派生矩阵，`docs/{prd|arch|task|qa}-modules/` 只留模板骨架；确需新增，先询问用户。实际项目不受此限。

PRD ↔ ARCH 追溯检查默认读取 `docs/PRD.md` 和 `docs/prd-modules/<domain>/` 内全部直接子级 Markdown 文档（包括 `PRD.md` 与拆分规格），仅将正式需求标题中的编号计为定义，正文引用不计入。扫描在调用一致性检查命令时执行，不作为后台任务运行。

阶段状态由容器层 `agent-task-runs/state.json`、worktree session、PR、QA 回执、部署记录和模块报告承担。仓库不再维护 tracked 的阶段状态 Markdown 文件，也不得把 branch、PR、重试、执行步骤或 QA 历史写回阶段总纲。

## 5. Worktree 生命周期

主 worktree 的 `agent.config.json` 可显式设置 `"git": { "mode": "local" }`。已有首个提交的配置主干是该项目的交付基线。此模式关闭项目任务远端登记，worktree 创建、TDD 同步与 QA 使用本地分支引用。`tdd push` 保留本地提交及审查，`qa verify` 运行现有门禁并签发本地回执，`qa merge` 核对模式、分支、主干和功能提交后快进本地主干。本地合并限于快进，版本递增、发布日志和标签在独立发布步骤处理。提交使用本地 Git 身份；远端访问故障不会触发模式切换。`template sync` 仍通过匿名 HTTPS 拉取官方模板。

创建/恢复入口：

```bash
pnpm agent -- worktree new --phase=<phase> --task <id>
pnpm agent -- worktree bootstrap
pnpm agent -- worktree list
```

任务标识、分支名或描述至少提供一个。创建成功后必须切换到脚本输出的 `NEXT_CWD`。禁止从 worktree A 用绝对路径调用 worktree B 或主仓库脚本。

`worktree bootstrap` 以 auto 模式执行 `worktree.bootstrap.command`；`--skip-bootstrap` 显式跳过。未配置命令时，仅当根 `package.json` 与工作区成员均未声明依赖、且根目录无锁文件或其他生态依赖清单时输出 `BOOTSTRAP_STATUS=SKIPPED`；有依赖迹象或无法判定一律 `STATUS=BLOCKED`。

创建全新 worktree 时，默认必须在 branch、worktree 和 session 副作用前成功执行 `git fetch --prune origin`，严格解析 `refs/remotes/origin/<baseBranch>` 的 commit，并以该固定 SHA 创建新分支。fetch 或远端 base 解析失败时必须 `STATUS=BLOCKED`，禁止继续使用缓存、本地 base 或任意 `HEAD`。如果 required fetch 后已经存在 `refs/remotes/origin/<branch>`，`worktree new` 必须阻断并提示显式恢复或更名；只有 `worktree resume` 可以从远端分支固定 SHA 创建本机 tracking branch、worktree 和 session。只有显式 `--skip-fetch`（或兼容环境变量）可以不联网；该路径只允许缓存 remote base 或本地 base，必须输出 `BASE_FRESHNESS=UNVERIFIED`，两者都不存在时阻断。dry-run 与已有本机 worktree resume 不触发 fetch，也不自动 rebase；远端恢复必须先刷新目标远端引用。

Claude Desktop 的 “start with worktree” 在 `<repo>/.claude/worktrees/<name>`（分支 `claude/<name>`）创建未受管 worktree。在其中执行 `worktree new` 时原地接管而不新建：存在未提交变更即阻断；照常 required fetch 并固定 `origin/<baseBranch>` SHA；无自有提交时重置到该 SHA，有自有提交且已包含 base 时保留，有自有提交且落后时阻断并要求手工 rebase/merge，禁止自动 rebase；随后把分支改名为规范名（如 `feature/<TASK>`），写入所有权标记与 session，session 的 `provenance` 记录 `origin=claude-desktop`、原分支和精确路径，再执行链接与 bootstrap，输出 `STATUS=ADOPTED`、`WORKTREE_ORIGIN`、`ORIGINAL_BRANCH`、`ADOPTION_RESET`。合并后清理（`qa merge`、封印补偿器、`worktree audit`、finish guard、`worktree remove|cancel`）对 Desktop 路径仅在 session provenance 指向 `.claude/worktrees/` 的直接子目录且该根为真实目录（非符号链接）时，以该根作为删除边界；缺少或不匹配 provenance 的 Desktop worktree 视为未受管，保持跳过、不得删除。`.claude/worktrees/` 由 `.gitignore` 忽略。

并行开发状态写入 `../tmp/worktree-sessions/`，锁写入 `../tmp/agent-locks/`。锁包含 PID；仅在确认 owner 不存活后回收 stale lock。这些状态只属于当前电脑，不构成跨电脑分布式锁或权限身份。

`qa verify` 通过后在本机原子保存绑定配置主干、功能分支、`BASE_SHA` 和 `HEAD_SHA` 的回执；回执不跨电脑共享，换电脑合并须在该电脑重新执行 `qa verify`；`worktree remove|cancel` 删除 worktree 后一并删除其回执（`QA_RECEIPT=REMOVED|NONE`，失败只警告）。合并前重新 fetch，并把回执与 PR base/head refs、远端引用逐项复验；GitHub 合并必须携带期望 head SHA，本地 squash 兜底必须合并固定 head SHA，并只用普通非强制 push 更新配置主干。任何 SHA 漂移、冲突或非快进拒绝都必须停止并要求重新 QA，不得自动 rebase 已验证分支或覆盖远端历史。只有远端主干最终校验和功能分支精确 lease 清理均成功后才清理 worktree 与 session；远端功能分支已经不存在视为幂等成功，无法确认或发现新 head 时保留恢复状态。

## 6. 长任务状态文件

是否需要任务状态统一遵循 `AGENTS.md`“长任务断点续跑”：单会话只读核查不按步骤数量触发落盘；修改与需恢复的副作用、明确持续执行或跨会话工作仍须记录。普通只读请求不先执行 `task resume`；该命令可能更新状态和锁。
状态目录固定为：

```text
<container>/tmp/agent-task-runs/<task-id>/
├── state.json
└── evidence/      # 可选大体积证据
```

`state.json` 是唯一事实来源，固定记录：

- schema/version、task id、目标、描述、类型和生命周期状态；
- 验收标准、约束、步骤、当前步骤、最后错误和唯一下一动作；
- 当前治理阶段、证据化阶段历史、计划版本与追加式计划变更历史；
- 主项目、当前 repo/worktree/branch；
- 每步 `replay=safe|verify_first`、状态、简短证据和更新时间；
- 完成或清理状态。

状态写入必须复用 `agent-locks`，采用同目录临时文件、flush/sync 和原子 rename。读取时忽略残留临时文件；损坏 JSON、schema 不符、锁冲突和多候选任务必须 fail-closed。
记录前可选用 `pnpm agent -- task paths [--task <id>]` 只读解析状态和锁目录；不创建目录、不联网，`PERMISSION_STATUS=NOT_EVALUATED` 不表示权限已通过。容器 tmp 通常位于 repo 外，必须与实际会话可写范围核对，禁止模板自动扩大权限；检查不是普通查询的新门禁。记录不可用时按 `AGENTS.md`“长任务断点续跑”的失败恢复规则对话留痕，继续获准且独立的只读工作。
### 命令
任务输入的补齐、假设和最小提问规则以 `AGENTS.md` 的“任务输入门禁”为准。

```bash
pnpm agent -- task start --task <id> --phase <phase> --type mutation --desc "<目标>" --acceptance "<可观察验收>" --step "<步骤>"
pnpm agent -- task checkpoint --task <id> --step <id> --status done --evidence "<证据>" --next "<下一动作>"
pnpm agent -- task resume --auto
pnpm agent -- task extend --task <id> --reason "<范围变化>" --add-step "<安全步骤>" --add-verify-step "<副作用步骤>" --add-acceptance "<验收项>"
pnpm agent -- task transition --task <id> --phase <next> --evidence "<阶段里程碑>"
pnpm agent -- task finish --task <id>
pnpm agent -- task cancel --task <id> --force
pnpm agent -- task takeover --task <id> --reason "<原因>" [--force]   # 需 task.remote.enabled=true
pnpm agent -- task remote list
pnpm agent -- task remote prune [--apply]
```

步骤状态为 `pending|running|done|blocked|verify_required`：

- `safe` 步骤中断后回到 `pending`，可重放。
- `verify_first` 步骤中断时转为 `verify_required`，先查询真实外部状态。
- `done` 必须有证据；`blocked`/错误/等待必须有 `nextAction`。
- 未开始且只等用户决定的步骤记 `checkpoint --step <id> --status pending --next "<等待内容>"`，不标 `blocked`：任务保持 `running`，QA 证据可用，轮到该步骤时输出 `CONTINUATION_ACTION=WAIT_FOR_USER`、`AUTO_CONTINUE=false`，`task finish` 仍因其未完成而阻断。只接受当前 `pending`，或无 `started_at` 与结构化失败的 `blocked`；已开始、结果未知或已有失败记录的步骤一律拒绝。该标记不是授权，也不授权执行被等待的动作。
- schema v1 状态在读取时升级为 v2，保留既有步骤、证据与生命周期状态。
- `--type operation` 是工作类型，与治理阶段 `--phase ops` 无关；旧阶段值 `devops` 读取时单向升级为 `ops`，输入 `--phase devops` 一律拒绝并提示改用 `ops`。
- 新任务以 `evidence_order` 追加引用 `{step_id,index}`，与步骤证据同一原子写入；QA 与测试命令入口共用该顺序，回流到较早步骤仍按实际 checkpoint 追加顺序判断。索引必须完整、无重复且保持每步内部追加顺序，损坏时 fail-closed。旧 v1/v2 文件缺少索引时保留既有步骤顺序；首次步骤 checkpoint 先按该旧顺序建立历史引用，再追加新证据，不按步骤更新时间猜测旧证据时序。旧历史无法复原真实先后时须补录当前决策和结果。
- `extend` 只允许追加步骤和验收项并递增 `plan_revision`；不允许删除、重排或重写已完成历史。
- `transition` 要求证据且校验相邻前进或显式回流路径；默认存在 `blocked|verify_required` 步骤时禁止向前推进；重复提交到当前阶段幂等，不追加第二条历史。
- 独立收尾清理可以在进入 QA/OPS 时显式延后：`transition ... --defer-cleanup-step S5 --cleanup-evidence "清理对象不在验证提交中；独立干净主干执行合并；原目录保留"`。仅限有结构化失败证明 `not_started` 的 `blocked` 步骤，必须核实并说明不影响目标阶段的理由。不得用于测试、验收、权限审批、发布前置条件或结果未知的副作用。其他阻塞仍有效；失败状态和恢复要求不变，阶段历史追加所引用失败及证据，`task finish` 仍要求清理完成。此参数不授权执行被拒绝的动作。
- `resume --auto` 仅在当前主 repo/worktree/branch 唯一匹配时选择任务；否则输出候选和 `STATUS=BLOCKED`。

`task finish --task <id>` 要求该任务所有必需步骤、验收项和证据完成。修改任务还必须通过任务级 completion guard：只把 `lifecycle.keys` 明确绑定到该 task id 的 `cleanup_pending|recovery_required` worktree 作为生命周期 blocker，同时仍要求主分支已合并、工作区干净且与远端一致。无 task scope 的仓库级 `pnpm agent -- finish` 保持全仓 fail-closed，任一受管理 worktree 未收敛都会阻断；阻断时逐个输出 `LIFECYCLE_BLOCKER=<分支>|<状态>|<审计原因>|<判定>|<路径>`：`SAFE_TO_REMOVE` 仅限本次审计确认干净、无独有提交、无活动进程的 `head-drift`，`RETRY_CLEANUP` 对应 `cleanup_pending`，其余均为 `REVIEW_REQUIRED`。对应命令列在 `MANUAL_COMMANDS`，需人工确认后执行，不进入自动执行的 `NEXT_COMMANDS`。任务门禁通过后先写 `completed`，再删除精确任务目录；删除失败保留 `cleanup_pending`，但不得重新执行任务。

容器普通 tmp 清理必须保护 `agent-task-runs/` 中的未完成任务。只有 `finish` 或用户明确 `cancel --force` 可删除。

### 跨电脑任务登记（可选）

默认关闭；项目在 `agent.config.json` 设置 `task.remote.enabled=true` 后，`task` 把“谁在做”登记到共享远端 `refs/xirang/task/<id>`，关闭时任何入口都不访问远端。配置键仅 `enabled`、`mode`（`warn|enforce`，默认 `warn`）、`remote`（默认 `origin`）、`ttlSeconds`（默认 86400）、`remoteRetryDelaysMs`，开启时未知键或非法值 fail-closed。

- 记录：每次变更是一个空树 commit，消息为单行 JSON（schema `xirang-task-remote/v1`，含持有者、`epoch`、`state=claimed|review|done|released`、分支、阶段与心跳），以上一条为 parent 形成审计链；只经共享鉴权封装、以本次 fetch 镜像为 lease 的 CAS push 写入。远端记录视为不可信数据，严格解析并在输出前净化。
- 机器身份：`XIRANG_MACHINE_ID` 优先，否则使用 `~/.xirang/machine-id`（首次生成）；不用 hostname 判定同一持有者。
- `task start`：本地校验全部通过后、落盘前 CAS 登记，成功则在 `state.json` 写入 `remote={ref,remote,epoch,machine_id,bound_at}`。他机活跃持有时输出 `TASK_REMOTE_STATUS=CONFLICT` 与持有者；`enforce` 阻断且不留本地任务，`warn` 照常创建但不绑定。本机已持有为 `ALREADY_HOLDER`；重新领取 `done|released` 的登记 epoch+1。落盘失败时尽力释放刚写入的登记。
- `task takeover --task <id> --reason "<原因>" [--force]`：夺取他机登记并 epoch+1；心跳未超过 `ttlSeconds` 时必须 `--force`，过期只免 `--force`、不免 `--reason`；本地已有任务时改绑新 epoch，否则提示先 `task start` 再 `worktree resume`。仅替换活跃（`claimed|review`）或损坏登记时输出 `TAKEN_OVER` 并记录前任；无登记或已 `done|released` 时输出 `REGISTERED`，不记录 `previousHolder`。
- `task remote list`：只读 fetch 并逐行输出 `TASK_REMOTE=<id>|<state>|<epoch>|<host>/<machineId>|<branch>|<heartbeat>|stale=<bool>`，损坏记录输出 `TASK_REMOTE_INVALID=`；fetch 失败的 DETAIL 取 git 的首个 `fatal:`/`error:` 行。
- `task remote prune [--apply]`：清理已结束登记，默认只预览（`STATUS=DRY_RUN`）；`--apply` 以本次 fetch 快照 SHA 为 lease 逐条删除 `done|released`，活跃与损坏登记保留；期间被重新领取的删除被拒并保留，任一被拒或结果不明时 `STATUS=BLOCKED`。逐行输出 `TASK_REMOTE_PRUNE=<id>|<state>|<epoch>|<action>`。
- 分支：`task start` 常在主干执行，登记的 `branch` 为空；`worktree new|resume` 绑定任务后把开发分支同步到登记（同 epoch，未变化不写远端），失权或远端不可读只输出 `TASK_REMOTE_WARNING`，不阻断 worktree 生命周期。
- 门禁：`tdd push` 推送前校验持有者与 epoch 并刷新心跳为 `review`；`qa merge` 合并前只读复验。本地无绑定（未登记或 `warn` 冲突）或远端不可读时按 `mode` 处理；持有者或 epoch 已变（`TASK_CLAIM_LOST`）在任何 mode 下都阻断，不得自动夺回。阻断时 `NEXT_ACTION` 按状态给出协调、补登记或修复配置的动作，不提示手动建 PR 或其他绕过入口。
- 收尾：`task finish` 把本机持有的登记置 `done`，`task cancel --force` 置 `released`；非持有者只删本地。远端失败只输出 `TASK_REMOTE_WARNING`，不改变本地收尾结果。
- 登记只协调“谁在做”，不替代远端分支 SHA 复验、QA 回执与主干非快进拒绝。

## 7. 命令面
新项目只推荐统一入口：

```text
pnpm agent -- task <action>
pnpm agent -- worktree <action>
pnpm agent -- tdd <action>
pnpm agent -- qa <action>
pnpm agent -- template <action>
pnpm agent -- dev|app|build|ship|cd|ci|env|private|finish
```

Windows 上 pnpm 经 cmd.exe 转发 script 参数，会丢弃换行后的全部内容（含后续参数）、展开 `%VAR%`、加倍反斜杠，破坏发生在 CLI 收到参数之前；参数含这些字符时在 Git Bash 或 cmd 直调 `node infra/scripts/agent-runner/agent-cli.js <command> [args]`。Windows PowerShell 5.1 对所有原生命令（含 node）剥除参数内双引号，JSON 参数须用 `node infra/scripts/agent-runner/agent-cli.js --% <command> [args]`。

任务上下文与长命令输出使用：

```bash
pnpm agent -- task context --task <id> [--max-bytes 8192] [--include <path#Lx-Ly>]...
pnpm agent -- task exec --task <id> --name <evidence-name> -- <command...>
```

`task exec` 默认在任务绑定的 worktree（无绑定时为主仓库）执行，不随调用者当前目录隐式切换。合并后先离开开发目录、切换到主 worktree，再用 `task exec --task <id> --name <name> --cwd main -- <command...>` 留证运行 `worktree audit --apply`、远端 fetch 或 `finish`；此模式只选择状态中登记的主仓库，开发目录已清理也可执行。`--cwd` 只接受 `main|worktree`，不接受任意路径，所选目录须为真实目录；输出 `EXEC_CWD`，日志仍写原任务 evidence，测试范围及生命周期门禁继续生效。该选项不授权在主干修改 tracked 文件，也不允许绕过拒绝策略或清理当前目录中的活动进程。

命令必须输出可解析的 `STATUS`、`SUMMARY`、`NEXT_ACTION`，失败时退出码非零。

业务测试自动化使用两条 QA 命令：

测试生成、执行、修复与回归的快捷入口为 `/qa auto`（`pnpm agent -- qa auto`）；范围支持当前任务、`--project`、`--module <name>`、`--template xirang`。当前编码代理必须按 `AgentRoles/Handbooks/QA-AUTO.md` 连续执行，无驱动CLI输出接管协议而非通过；配置 `qa.auto` 驱动后可执行有界循环。原有 `qa automate` 仍只读检查进度，`qa run` 仍执行登记套件。

```bash
pnpm agent -- qa paths
pnpm agent -- qa run
```

`qa paths` 只读，校验 PRD 原子 AC 表与 `docs/qa-modules/<domain>/PATHS.md` 并输出 AC/路径追溯矩阵；`qa run` 按 `agent.config.json` 的 `qa.business.suites` 运行套件，把 JUnit XML 报告绑定到原子 AC、TC 与路径，结果写入容器 tmp。两者与 `qa verify` 业务验收门禁的关系见 §8「业务验收门禁（可选）」。

`pnpm agent -- qa setup [--dry-run]` 一键配置：检测项目测试运行器，只补稀疏 `agent.config.json` 中缺失的 `qa.business.suites`、`qa.repro.command` 与 `qa.mutation.*`，规格就绪（与业务验收门禁的阻断条件对齐）时才开启 `qa.business.enabled`；显式 `enabled:false` 的节与项目已写的值保持不动，报告目录追加到 `.gitignore`。正式写入只在 linked worktree 执行，模板源跳过。`pnpm agent -- qa automate --all` 只读汇总全部模块的业务测试自动化进度。

### 巡检、验收和连续开发

支持 `pnpm agent -- /scan`（检查遗漏）、`/verify`（自主验收）、`/auto`（连续开发）。可省略斜杠或把命令替换为对应中文。前三项均支持 `--module <域>`，域名来自原子 AC 的模块目录。后台六个子命令为 `/auto start|status|pause|resume|stop|report`，仅在主工作区按项目控制。完整中文、参数、授权、续跑与输出见[自主执行与恢复](../AgentRoles/Handbooks/AUTONOMY.md)。

- `/scan` 复用只读 task scan。按模块时只列能归属该域的 AC 与路径。
- `/verify` 需要本次业务测试及独立读回。项目可在 `qa.shortcutSuites` 中以模块名映射非空、无重复的套件名数组。每项必须已在 `qa.business.suites` 登记。模块结果独立保存，不能用于签发项目 QA 回执。另可按手册绑定任务与 `qa.auto` 驱动。
- `/auto` 由当前编码 Agent 持续推进。输出 PENDING 时按授权继续执行。只有明确的 `/auto start` 启动本机观察或连接执行宿主。未授权默认关闭。命令输出不授予额外权限。

### 自主能力探测

`pnpm agent -- task inspect [--json] [--task <id>]` 只读列出本机已有任务、待验收数量、缺证数量、阻塞类型和项目声明。需要单个 JSON 文档时直接运行 `node infra/scripts/agent-runner/agent-cli.js task inspect --json`，避免包管理器自身的输出。协议 version 为 1，status 为 OK 或 BLOCKED，失败退出码非零，reason 指出参数、配置、任务缺失或状态错误。sideEffects 为 NONE，authorized 为 false，acceptance 为 UNVERIFIED。空列表不代表验收通过。pendingAcceptance 与 missingEvidence 分别统计未标记完成和无证据条目的验收项，证据内容另行验证。

项目可在主工作区 agent.config.json 中稀疏声明 autonomy。默认 enabled 为 false，mode 为 observe，也可声明 execute。signals.changes 与 signals.intervalMinutes 描述希望接收的变化和巡检间隔，间隔为 1 至 525600 分钟。actions 与 targets 默认为空，仅能填写已登记的名称。动作可选 inspect、scan、claim、coordinate、handoff、resume、diagnose、test、repair、commit、push、pr、merge、tag、cleanup、deploy、verify-environment。目标可选 local、test、staging、production。声明不证明相应命令已实现或获准。

budget 的 maxConcurrent、maxTasks、maxMinutes、maxCalls、maxCostMicros 只接受非负安全整数，零表示不分配相应额度。evidence.retainDays 取 0 至 36500，默认不做额外长期留存。配置声明不自动启动调度、修改既有门禁或批准外部调用。探测不执行驱动、连接远端、写入状态、创建锁或触发恢复。capabilities 表示本地已识别的配置与能力，真实执行还要验证目标、授权和运行环境。

### 本地巡检

`pnpm agent -- task scan [--json]` 只读任务、工作区登记、本地 QA 回执和当前提交的业务证据。status 为 OK 仅表示已读取。candidates 按 missing_evidence、deviation、waiting_external、needs_decision 分类，verified 仅列已证的自动 AC。模板源没有项目原子 AC，跳过项目验收。空队列、未启用套件和本地回执均不能证明交付通过。报告损坏、提交变化或工作区不干净时不沿用旧结论。

key 按本机项目、规则、对象和原因去重。observedRevision、evidenceId、sourceRefs 供后续重新定位，不代表认领权或执行权限。所有条目均须在采取行动前复读。命令不执行项目测试、不联网、不创建目录、不写状态或修复工作区。解析失败为 BLOCKED，不输出部分候选。

### 单机认领和隔离恢复

在干净的主工作区根目录使用 `pnpm agent -- task claim --candidate <key> [--json]`。key 来自本机 task scan。显式手动认领要求项目已开启 autonomy、mode 为 execute，允许 claim、local，且有并发、任务数和时长额度。已有任务只返回 OBSERVED。新候选只登记本地 diagnose 任务，使用 claim- 加完整键作为任务 ID。CLAIMED 只证明登记，项目写入、工作区创建和外部操作均未获授权。待人工决定、待外部结果和过期候选不可新建。需要远端登记的模式不开放手动 claim。

自主执行另需项目明确允许 coordinate、task.remote 为 enforce、唯一且读写一致的 origin 以及宿主独立核实的共享额度。按 ADR-054，由隔离宿主调用，两个克隆对同一问题使用相同的登记键。恢复、诊断及交付写入前重读。过期、时钟异常、网络分区、代次变化或 warn 时停止，不自动接管。手动命令原有语义不变。

使用 `pnpm agent -- task resume --task <id> --isolated [--json]` 只恢复目标，不与 --auto 合用，不执行全仓清理。与手动 resume 一样，已中断的 safe 回到 pending，verify_first 进入 verify_required。等待用户、策略拒绝、锁归属不清、进程仍运行或执行标记未解除时停止。旧任务缺少执行者记录时先人工核实，保留原手动入口。执行器被中止后，.executing- 标记可能仍在，须核验相关进程、子进程和外部结果，禁止按时间自动清除。

task inspect 的 capabilities.claim 与 isolatedResume 表示命令可用。宿主按 ADR-047 的隔离接口独立确认权限和在途活动。标记 XIRANG_AUTONOMOUS 的 CLI 不能直接写入。任一返回的 authorized 都是 false，CLAIMED、OBSERVED 或 RESUMED 均不证明验收，下一动作仍须单独验证。

### 固定提交交接

只有显式批准且独立查证原机停止、外部动作和共享剩余额度后，宿主才能使用 prepareHandoff 与 acceptHandoff。要求项目和宿主允许 coordinate、handoff，接收方另需 test。按息壤源 ADR-055 显式交接、登记新代次和任务。仅移交已推送提交与最小摘要。旧机未提交内容留在原处。新机重新挂载、独立安装依赖和执行 QA。旧回执不转移。WAITING_EXTERNAL 保留缺口，REVERIFIED 只表示本机复验，不授权合并。

### Skill 评估

运行 `pnpm agent -- qa eval --skill all --suite offline-v1 --json` 检查七个技能的 21 个合成场景。可将 all 换成完整的技能名，如 xirang-verify。运行中的独立任务也可在已绑定工作区使用 `pnpm agent -- qa eval --task <id> --skill all --suite isolated-v1 --json`，真实启动受限 Node 示例进程。两个入口均不执行模型、不发起外部写入、不改当前任务。用 task exec 保存需要留存的证据。

脚本对照为固定示例，不代表旧版和新版模型的实际成功率。modelStatus 保留 UNVERIFIED。真实评估需独立限权执行器、事先固定的对照、隔离评分与重复观测。可程序化的条件优先作为自动检查候选，判断性经验作为 Skill 候选。先脱敏、明确适用范围，再复验原始问题、反例与留出样本。评估结果不能直接启用或回灌。细节见息壤源 ADR-053。

### 本机执行器

手动单次只读检查沿用 task scan。task inspect 的 capabilities.localHost 表示模板提供 Node 适配器，continuous 为 false 表示查询无法确认常驻运行。安装模板不启动监听。受信宿主显式创建 createLocalRunner 后可调用 once、start、pause、releasePause、stop 及指定诊断任务的 recover。暂停后恢复需重新 start。只有进程存活且监听正常时才能接收事件。

项目预先登记身份与允许的事件源。execute 需独立提供实时授权、隔离、预算和按需诊断执行器。只观察不写游标。文件或外部反馈不能指定待执行命令。RECORDED 仅表示本轮诊断已返回并核对，任务验收另判。接口见息壤源 ADR-051。

### 暂停、停用与试点范围

实际接入按项目、平台和动作分别授权。按 [自主执行与恢复](../AgentRoles/Handbooks/AUTONOMY.md) 先观察，再做单任务、有限后台及跨机验收。试点评分只给审查建议。未测人工或费用记为未测，不能计为零。真实应用和外部发布必须在对应目标独立读回。

受信宿主先冻结上游唤醒，再对每个执行器调用 pause 和 shutdownStatus。共享预算根的暂停影响该根的全部后台预留。检查权限为 allowControl('inspect')。DRAINING 表示仍有活动，VERIFY_REQUIRED 表示需要核实。只有持久暂停、无未决预算且宿主独立确认在途结果后，执行模式才会返回 DRAINED。仅表示当前观测，不能代替验收。观察模式不建立预算。

确认外部入口保持冻结后 stop 全部句柄。按项目授权把主工作区 autonomy.enabled 关闭，复读 task inspect 和已有 task context。保留用户改动、历史任务、回执和未决记录。未知副作用先查证。重新启用时核实权限、剩余额度和全部宿主后显式恢复。不得回装旧工具或重发外部动作来模拟停用。

### 宿主预算与暂停

受信宿主在新动作前按项目、前后台和总量核算最近一小时的预留和实测消耗。项目上限来自 autonomy.budget 和实时授权的交集。前台优先，暂停、过载或退避时不启动新后台工作。已有命令自然结束，耗时超出预留会减少后续可用额度。缺少可靠计费上限或独立计量时只允许不计费的本地动作。

暂停和恢复不清账。未决动作跨周期保留，凭独立证据核实后才结算。预算结算不等于任务完成，不能重置 qa auto 的修复次数、跳过测试或改变 QA。执行器接口与存储约束见息壤源 ADR-050。

### 变化和周期巡检

受信本机宿主可显式调用 pollSignals。默认关闭。observe 只读，巡检时间由宿主管理。execute 需要 scan 和 local 权限才可保存巡检游标。开启 claim 还要逐项检查权限。每轮至多登记一个诊断任务。手动 task scan 始终不写游标。事件只负责唤醒，离线期间错过的多轮合并补查，按当前任务与证据重新排序。

IDLE 表示未到期且没有有效变化。YIELDED 表示优先处理现有用户任务。OBSERVED 可能包含待处理项，CLAIMED 只证明新建了诊断任务。changed 列出新增或证据发生变化的问题键。BLOCKED 时先核实锁、状态和真实任务，不能把游标当成执行凭证。详细约定见息壤源 ADR-049。

### 自主动作预检

`pnpm agent -- task plan-action --task <id> [--action <name>] [--target <env>] [--json]` 从任务绑定的工作区预检。可选 inspect、scan、push、merge、deploy、verify-environment。后两项必须指定 test、staging 或 production。缺省在 TDD 预览 push，QA 预览 merge，其余阶段预览 inspect。输出 effects、reasons 和预算。未连接可信宿主时返回 BLOCKED，不发出授权。未知参数和无法确认的脚本同样阻断。

息壤源 ADR-043 规定执行前复核。项目、用户、宿主、任务四方逐项取交集。XIRANG_AUTONOMOUS 只用于限制无人值守入口，不能授权。宿主必须隔离手动命令，使用已验证的执行器、不可被任务替换的授权来源和固定脚本。预检不代替 QA、合并或环境门禁。

### 按用户描述定位验证入口

`pnpm agent -- qa paths --find "购物车结算" --json` 只读查询。项目可在 `docs/qa-modules/<域>/DRIVERS.json` 放置如下映射。旧项目不填时原有 `qa paths` 检查不变。terms 是用户说法，driver 是受信驱动注册名，其余字符串是项目提供的描述或定位信息。禁止将项目文本直接当命令运行。

```json
{
  "version": 1,
  "features": [
    {
      "pathId": "PTH-SHOP-001",
      "ac": "AC-SHOP-001-01",
      "tc": "TC-SHOP-001",
      "rule": "RUL-SHOP-001",
      "platform": "web",
      "terms": ["购物车结算", "前往收银台"],
      "driver": "shop.web",
      "environment": "isolated",
      "launch": "隔离的购物车示例",
      "entry": "#checkout",
      "readback": "#screen",
      "forbidden": ["提交订单", "已扣款"],
      "cleanup": "关闭并删除临时浏览器目录"
    }
  ]
}
```

同一功能域的 PATHS 必须有对应路径、转移及 TC，TEST-DESIGN 的规则必须明确引用同一 AC 和 TC。前置、操作与预期来自 PRD 原子表。按术语、编号与验收描述进行规范化文本包含匹配。找不到、匹配多条、驱动映射缺失或相互矛盾时不自动选择。命令合同通过 `pnpm agent -- qa paths --find "task inspect" --cli --json` 查询，目前提供 task inspect 与 task scan。

只有获准的隔离宿主可以把唯一结果交给 `qa-feature-driver.js` 的 runFeature。提供 Map 形式的驱动注册表，按名查找 prepare、operate、cleanup。跨进程项目条目另传 repoRoot 和原始 phrase。操作前复读，operate 回传 found 和实际 value，清理须明确返回 true。VERIFIED 只证明该观察点，保留原有 JUnit 与 QA 门禁。更换设备、环境或产物后重新验证。

### 按验收项查证据

在任务绑定的工作区运行 `pnpm agent -- task inspect --task <id> --evidence --json`。外层 status 描述查询本身，evidence.status 单独描述证据。顶层 acceptance 保持 UNVERIFIED，不签发 QA 回执。任务每条验收文字要明确列出适用的原子 AC 编号。无法关联时返回 UNBOUND_ACCEPTANCE。需要指定包体的任务在验收中写 `artifact-sha256=<摘要>`，本地查询无独立产物读取器时保留 ARTIFACT_REQUIRED。

业务证据复用 qa run 生成的报告副本。每个声明端须有对应的 AC 和已登记 TC 证据，保留套件、从零开始的用例位置、平台、观察结果、提交、规格、配置、执行时间、环境及报告摘要。若已有明确 AC，不能挪用到另一个 AC。旧报告无相应绑定则待重验。人工结果需独立回执。该接口只核对本机报告，无法证明设备身份、生产验收或已发布。

任务测试日志在检查时按最新有序 TEST_SCOPE_DECISION 和后续 TEST_SCOPE_RESULT 复算摘要。严格检查目前识别 Node 测试运行器的完整计数，缺失、空跑、跳过和未知格式不能作为自动通过依据。旧手动门禁的测试运行器支持范围不变。结果指向当前任务的短期证据，结项后无法依赖已清理的文件。

### 模板源与自主交付证据

模板源和启用 autonomy 的消费项目在原有 `qa verify` 裁决后输出 `AUTONOMY_EVIDENCE=PASS|BLOCKED`。消费项目检查任务验收、平台、报告和最新测试日志。模板源核对测试范围并在临时目录安装模板、检查分发、执行只读命令、验证收敛和清理。AUTONOMY_INSTALLED 表示核对过的覆盖写入文件数，CONTRACTS 表示必需的命令入口数。此过程不接入实际项目或远端服务。

既有 QA_VERIFY_BLOCK 和 QA_VERDICT 仍按原规则执行。首版只有 QA_VERDICT=PASS 且自主证据通过时才写入 assertions 摘要。PASS_WITH_RISK 保留原手动语义。自主合并前重新读取证据，要求任务、提交和摘要一致，随后仍复验 QA 回执、主干及远端引用。旧回执缺少摘要时需要重新验证。

### 自主交付中断恢复

受信宿主调用 tdd push 和 qa merge 的内部入口时，在原任务 state.json 中记录 delivery。按任务、步骤、固定提交、内容树、Git 模式与目标分别核实。INTENT 仅表示已准备执行，VERIFIED 表示已读回匹配的结果。操作 ID 不随尝试次数变化。推送、PR、合并、版本准备、主干、标签和远端功能分支清理分别记录。手动入口按原有规则执行。切换为手动操作不能把未核实记录改成已通过。

断线后复读任务、进程、PR、引用及内容树，按既有规则解决 verify_required。命令执行结果未知时先核实，未证明缺失不得重发。存在旧意图时还需确认不再有在途操作。合并已被接受时不再发起第二次 squash。标签独立确认指向，分支已经删除时不提交删除命令。冲突、记录不完整、权限或提交漂移时保留现场。使用本地模式时只验证 QA 固定提交的快进与清理。

task finish 对有关任务复查主干、目标树、分支清理及适用的远端引用，收尾前生成 DELIVERY_SUMMARY。摘要只包括哈希标识、提交、计数和状态，保留任务级与仓库级判定的区别。autonomy.evidence.retainDays 缺省 0，只随本次结果输出。正值时写入容器 artifacts/delivery-summaries，按 expiresAt 判断有效性，下次启用留存的导出回收本目录内已到期且内容摘要相符的文件。没有后台自动删除服务。

### 外部交付查证

受信宿主调用自主 ship 或 cd 时只支持 test、staging。需 deploy、verify-environment、ops.deployEnabled、适用的 rollbackGuard 与固定入口 `node deploy.cjs {source_args}`。项目须实现精确 --sha、按 AGENT_OPERATION_ID 去重、独立的只读状态、版本、健康和关键业务路径观测。宿主确认目标身份、预期业务摘要、权限与计量。缺少任一能力不开放。旧手动入口不变。

同一任务仅承载一个自主部署意图。INTENT 后只允许查证，禁止重发。WAITING_REVIEW 仅表示已提交，WAITING_RELEASE 仅表示已审核，VERIFY_REQUIRED 表示结果待核实。只有当前目标的操作、部署引用、版本、健康和业务路径都核对通过才记录 VERIFIED。缺少凭据或部署登记时先按原部署治理处理，不能依据脚本退出码宣布已发布。详见息壤源 ADR-056。

### 客户端与服务端快捷命令

用户快捷命令与模板稳定入口如下；执行命令从模板默认配置与目标项目稀疏 `agent.config.json` 的合并结果读取，项目可在任意叶级覆盖：

| 用户快捷命令 | 模板稳定入口 | 语义 |
| --- | --- | --- |
| `/restart` | `pnpm agent -- dev restart` | 重启默认本地服务 |
| `/private restart` | `pnpm agent -- private restart` | 重启 private profile 本地服务；不得写成 `/restart private` 或 `/restart --target=private` |
| `/dev app <platform>` | `pnpm agent -- dev app <platform>` | 启动开发客户端，不等于构建发行产物 |
| `/private dev app <platform>` | `pnpm agent -- private dev app <platform>` | 启动 private profile 开发客户端，不得回退默认 profile |
| `/build app <platform>` | `pnpm agent -- build app <platform>` | 构建客户端发行产物，不执行部署 |
| `/private build app <platform>` | `pnpm agent -- private build app <platform>` | 构建 private profile 客户端发行产物 |
| `/build <env>` | `pnpm agent -- build <env>` | 构建服务端环境产物，不改变目标环境状态 |
| `/private build <env>` | `pnpm agent -- private build <env>` | 构建 private profile 服务端环境产物 |
| `/ship <env>` | `pnpm agent -- ship <env>` | 执行真实环境部署 |
| `/private ship <env>` | `pnpm agent -- private ship <env>` | 执行 private profile 真实环境部署 |
| `/cd <env>` | `pnpm agent -- cd <env>` | 执行项目配置的持续部署流程 |
| `/ci run` | `pnpm agent -- ci run` | 触发项目配置的 CI 流程，不是本地 TDD/QA 门禁 |
| `/ci status` | `pnpm agent -- ci status` | 只读查询 CI 状态 |
| `/env check <env>` | `pnpm agent -- env check <env>` | 只读检查目标环境健康 |
| `/env status` | `pnpm agent -- env status` | 只读汇总各环境状态 |
| `/env guard` | `pnpm agent -- env guard` | 只读检查部署防回退就绪状态 |

- 显式 profile、平台或环境缺少命令时必须 `STATUS=BLOCKED`，禁止跨 profile、平台或环境回退。
- 真实部署 `/ship`、`/private ship`、`/cd` 必须由项目显式配置，不提供可执行默认值；`cd`、`ci`、`env` 不支持 private profile。
- 客户端开发、发行构建、服务端产物构建与真实部署是四种不同副作用边界，验收证据不得互相替代。

平台矩阵、配置结构、`ship`/`cd` 参数透传与部署防回退见 `AgentRoles/OPS-ENGINEERING-EXPERT.md` §快捷命令规格 及 OPS 手册；运维快捷命令由 OPS 专家执行。

## 8. TDD、QA 与交付

### 测试范围与证据复用

测试遵循最小风险覆盖，先写失败的定向测试、实现、再回归，不得用全量失败掩盖定向结果。TDD 与 QA 共用以下口径：比较配置主干与本次交付的完整 diff（开发阶段包含拟提交改动），检查调用方、共享依赖、配置和测试映射，再选择最小充分范围。改动行数少不能单独证明低风险。

| 变更影响 | 必需验证 |
| --- | --- |
| 纯文档、注释 | 相关格式、链接或模板契约检查；不影响运行行为时不要求业务单测或 E2E |
| 局部样式 | 受影响页面的视觉或定向 E2E、必要静态检查；全局样式须追踪受影响页面 |
| 局部逻辑、局部重构 | 定向单测及直接调用方回归；涉及模块协作时补集成，涉及用户路径时补相关 E2E |
| 认证、写删、事务、缓存、并发、API、schema、共享基础库等高风险域 | 受影响模块及消费者的回归，加对应安全、契约、一致性、迁移或性能验证；先界定影响范围，再判断是否升级全量 |

全量测试是例外，只有以下四类可触发：用户、项目规则或发布门禁明确要求；证据表明影响覆盖所选应用/工作区的整个测试范围或无法隔离；调查调用关系后仍无法可靠界定影响（不猜测范围）；定向结果暴露跨域问题且继续定向扩展不足。记录具体触发项、调查证据、需要全量的应用/工作区和测试类型。文件数量、全局样式或共享组件标签、高风险标签、进入 QA、创建 PR 均不能单独触发全量；某一应用的全量单测不自动扩大为所有应用、全量 E2E、安全与负载测试。

执行回归前在当前 mutation 任务的 step evidence 记录单行 `TEST_SCOPE_DECISION=<JSON>`：`version:1`、`mode:targeted|full|static`、非空 `impact_paths`、非空 `commands`、`not_run` 数组与非空 `reason`；影响路径中说明消费者与覆盖边界。full 还须记录 `full_trigger`（`explicit_requirement|whole_scope_impact|unbounded_after_investigation|cross_domain_failure`）及非空 `trigger_evidence`，对应上段四类触发。静态/文档任务使用 static，明确业务测试未运行的理由，并列出适用静态、链接或模板契约命令。执行后记录单行 `TEST_SCOPE_RESULT=<JSON>`：`version:1`、当前交付 `head_sha`、`environment`、`dependencies`，以及与决策命令逐项对应的 `checks`（`command`、`exit_code:0`、`evidence`）；`evidence` 必须写成 `task exec` 输出的 `evidence/<name>.log sha256=<hex>`，`qa verify` 核对该日志存在且摘要一致，自由文本不通过。提交前运行的测试须先确认受测内容与当前提交一致（可用受测文件摘要核对），再绑定 HEAD。`qa verify` 对实际项目在签发回执前校验这些字段与 HEAD；旧任务可在 QA 前补录，模板源走既有门禁。结构校验不代替 QA 对范围、日志与证据真实性的判断。`checks` 只记录已通过（`exit_code:0`）的命令；未通过的 `qa.business.suites` 业务套件不是 TEST_SCOPE 证据，其结果由 `qa run` 绑定 HEAD 并由业务验收门禁判定，可列入 `not_run` 并注明“由 qa run 判定”。`tdd push` 自动提交工作区（含 `tdd sync` 生成的 Codebase Map）会改变 HEAD（输出 `AUTO_COMMIT_HEAD=`），因此 `TEST_SCOPE_RESULT` 与 `qa run` 应在 `tdd push` 之后基于最终 HEAD 记录/运行。

确认测试运行器支持所用过滤参数，不能把命令成功当作选中了目标用例。`commands.test` 默认 `pnpm agent -- test`，无目标会在启动运行器前失败；定向调用示例：`pnpm agent -- test --file tests/unit.test.js -- pnpm exec vitest run`。内置识别 Vitest、Jest、Playwright、Node test、Pytest 与 Go test；项目自有的文件级包装脚本登记到 `agent.config.json` 的 `testing.targetedRunners`，每项为 `{ "command": "...", "cwd": "<相对 worktree 根的启动目录，默认 .>", "fileArgument": "path|absolute|pattern" }`（也可只写命令字符串），运行器须与 `command` 逐词一致才放行，文件按 `fileArgument` 以相对启动目录路径（默认）、真实绝对路径或正则转义路径追加；聚合命令即使登记也拒绝，`cwd` 越出 worktree、目录不存在或模式非法时阻断。`task exec` 在启动前拦截常见聚合测试命令，只有事先记录了匹配命令和触发依据的 `mode=full` 决策才放行，与 `qa.business.suites` 已登记命令逐词一致的命令直接放行。项目自有 `pnpm test` 脚本和 `agent.config.json` 覆盖不会被模板同步改写，执行器不能把它们当作安全的定向入口；明确需要全量时使用项目显式全量入口。通用入口不表示每次交付都要执行；项目 `tdd.projectChecks` / `qa.projectChecks` 的适用硬门禁仍须完成，不得临时改成空命令或忽略失败来缩小范围。

QA 可引用 TDD 已通过的测试证据：证据须能绑定当前提交、测试范围、命令、退出码、依赖/配置和环境。上述条件未变且证据完整时，不因阶段切换重复执行；有变更、失败、证据缺失或时效要求时，补跑受影响范围。新增 QA 测试仍须实际执行。测试证据复用不替代 `qa verify` 的本机 base/head 回执及合并前 SHA 复验。

必需验证通过后，仅因新变更、失败或具体未解决风险扩大或重跑测试；时间压力不能豁免必需项。静态检查和构建按受影响技术栈及项目门禁执行，不适用项须记录理由，未运行项不得记为通过。

测试预期值只取 PRD 原子 AC、数据字典、UX 规范、ARCH 接口契约及 QA 在 `docs/qa-modules/<domain>/` 维护的规则表与反例目录，不得从被测实现的当前输出推断。修复失败测试时不得放宽断言、改写字面预期、删除测试或减少断言，也不得新增 skip/only；必需用例被跳过视为未通过。完成以适用门禁的 `STATUS` 输出为准，清单自报不构成完成证据。

官方息壤源的 `tdd sync` 自动递增发布版本，并把 `CHANGELOG.md` 的 `[Unreleased]` 条目移入新版本标题；默认 patch，已显式选定更高 minor/major 时保留，实现见 `infra/scripts/tdd-tools/source-version-sync.js`。实际项目不启用此源发布门禁，继续使用自身 `release` 配置。

`qa verify` 对 base..HEAD 的测试文件执行完整性门禁（`pnpm agent -- qa integrity check`，模板源同样执行）：新增 skip/only 阻断；删除测试文件、用例数或断言数下降阻断，只能经 `qa integrity waive` 绑定文件内容豁免并写入任务证据；改字面预期只记风险。文件在 base 与 HEAD 两侧都与各自 `xirang.lock.json` 的上游基线一致（删除须 HEAD lock 已不登记）时视为模板同步，全部发现降为风险，无需豁免；lock 缺失或损坏时按原规则判定。`qa.integrity.mode` 默认 `enforce`，存量项目可暂设 `warn` 只披露风险。`qa verify` 裁决只有 `PASS|PASS_WITH_RISK|BLOCKED`，以 `QA_VERDICT=` 为准；找不到 QA 目标即阻断，须用 `--no-module --reason` 显式放行并记为风险。`qa merge` 与 `tdd finish` 不提供跳过门禁的参数。

实际项目的 `qa verify` 在签发回执前还执行测试设计门禁（`pnpm agent -- qa design check`），读取 `docs/qa-modules/<domain>/` 的 TEST-DESIGN 规则表、反例目录与缺陷复现表：出处只允许 `AC-*`、`INV-*` 或 `docs/**.md#锚点`，指向源码或测试即阻断，`推断：` 只记风险；必需优先级规则须有 TC，必需 AC/INV 须被规则覆盖，必需规则在每个 `requiredDimensions` 维度上须有反例或 `不适用：理由`；TC 须由当前 HEAD 的 `qa run` 结果证明通过；本分支新增的设计行须早于首个源码提交（`qa.design.sourceGlobs`）；已有行的陈述或预期被改写或删除须有 `qa design amend` 记录。设计材料包由 `qa design context` 只打包规格写入容器 tmp，交给零工具子代理 `xirang-qa-designer`、`xirang-qa-redteam`；无此类子代理的执行器降级为提交时序约束。`qa.design.mode` 默认 `warn`，阻断项只记 `DESIGN_RISK`；`enforce` 时阻断并依赖 `qa run` 结果。输出 `DESIGN_GATE`、`RULES_TOTAL`、`RULES_VERIFIED`、`ADV_COVERED`、`DESIGN_AMENDMENTS`、`DESIGN_ISOLATION`，摘要写入回执 `design` 字段；`qa.design` 未知键 fail-closed；官方息壤源输出 `DESIGN_GATE=SKIPPED`。

人工设计验收与历史待评审记录支持 `qa design pending|attest`：逐行追加回执，绑定干净 HEAD、规格、配置及证据副本摘要。人工规则与仅关联人工规则的反例须各自具备 passed 回执才计通过；失败、跳过、缺失、过期和篡改均保留风险，自动 TC 证明保持。历史行原文不改写，评审人改写触发 `REVIEW_HISTORY_CHANGED`；完整合同见 `AgentRoles/Handbooks/QA-DESIGN-EVIDENCE.md`。此入口不替代业务 AC 的独立人工验收要求。

设计门禁之后执行缺陷复现门禁：本分支新增的 BUG 行（HEAD 的缺陷复现表有、base 没有）须由 `pnpm agent -- qa repro --bug <BUG-ID> [--base <ref>]` 证明绑定用例在 base 上失败、在 HEAD 上通过。该命令要求工作区干净，在容器 tmp 以 base SHA 建临时 detached worktree，叠加 HEAD 的测试文件改动并 bootstrap，两侧各运行一次 `qa.repro.command`；命令读取 `XIRANG_REPRO_BUG|TCS|PATTERN|SIDE` 并把 JUnit 写到 `$XIRANG_REPRO_REPORT`，结论只以用例名绑定该 BUG 或其 TC 的报告结果为准，用完按精确路径清理。结果绑定 base/head SHA、测试文件摘要、TC 与命令；`qa verify` 只读不重跑，缺失、不可信、过期或结论为 FAIL 即阻断，base 侧报错而非断言失败只记风险。输出 `REPRO_GATE`、`DEFECT_REPRO=<通过>/<新增总数>`、`NEW_DEFECTS`（来源 `qa-*`），摘要写入回执 `repro` 字段。`qa.repro.enabled` 默认 `true`，关闭时只记 `REPRO_DISABLED` 风险；有新增 BUG 行而未配置 `command` 即阻断；未知键 fail-closed；官方息壤源输出 `REPRO_GATE=SKIPPED`。

复现门禁之后执行变异门禁（默认关闭，`qa.mutation.enabled=true` 时生效）：`pnpm agent -- qa mutate run [--base <ref>]` 要求工作区干净，只对 base..HEAD 中命中 `qa.mutation.include`（为空时取 `qa.design.sourceGlobs`）的新增或修改的非测试源码运行 `qa.mutation.command`；命令读取 `XIRANG_MUTATE_FILES|REPORT|BASE`，把 mutation-testing-report-schema JSON 写到 `$XIRANG_MUTATE_REPORT`（或 `qa.mutation.report`），超过 `timeoutSeconds` 即终止并阻断。分数 = (Killed+Timeout) / (总数 − CompileError − RuntimeError − Ignored − 已豁免)，低于 `minScore`（默认 60）阻断；`requireAcKill=true` 时名称绑定必需优先级规则、AC 或 TC 的测试覆盖了变更代码却一个变异体都没杀死即阻断。等价变异体由 `qa mutate accept --mutant <id> --reason <原因>` 生成 `MUTATION_ACCEPT=` 行，写入任务 checkpoint 证据后豁免，源码 blob 变化即失效。结果写入容器 tmp，绑定 base/head SHA、配置摘要、变更文件摘要与报告副本 SHA256；`qa verify` 只读不重跑，缺失、过期、篡改即阻断。输出 `MUTATION_GATE`、`MUTATION_SCORE`、`MUTATION_P0_TESTS`、`MUTATION_SURVIVOR`、`MUTATION_BLOCK`、`MUTATION_RISK`，摘要写入回执 `mutation` 字段；未知键 fail-closed；官方息壤源输出 `MUTATION_GATE=SKIPPED`。

项目可在 `agent.config.json` 的 `tdd.projectChecks` 中配置 `pnpm run` 脚本硬门禁；每项使用 `{ "name": "check:name", "required": true }`，可选 `paths`（非空 glob 数组）。`tdd sync` 在 Schema-Doc Sync 之前串行执行这些检查，脚本名只允许字母、数字、冒号、下划线和连字符。它只放轻量静态、契约或文档一致性检查；按模块的单测、集成与 E2E 套件属于定向回归或 `qa.business.suites`，不得逐个登记为硬门禁。按变更范围筛选：变更文件取 merge-base(`origin/<base>`, HEAD)..HEAD、未提交改动与未忽略的未跟踪文件；未声明 `paths` 的检查始终运行，声明的仅在有变更文件命中时运行，否则记 `SKIPPED`（不计为通过）。glob 中 `*` 不跨 `/`，目录写 `apps/web/**`。变更文件命中 `tdd.projectChecksRunAll`（建议登记锁文件、根 `package.json`、`agent.config.json` 与共享包）、diff 无法计算或传入 `--all-checks` 时全部运行。required 项失败默认停止并把其余记 `NOT_RUN`，`--keep-going` 跑完全部。每项输出 `PROJECT_CHECK=<name>|<PASS|FAIL|SKIPPED|NOT_RUN>|<ms>ms|<required|optional>|<原因>`，另输出 `PROJECT_CHECKS_SELECTION`、`PROJECT_CHECKS_SUMMARY` 与最慢 5 项 `PROJECT_CHECKS_SLOWEST`。Deps Sync 在未配置 `worktree.bootstrap.checkCommand` 时以依赖输入戳新鲜为就绪依据，无法发现被删除的依赖目录，项目应配置廉价的 `checkCommand`。

记录类文档默认只写一行事实：CHANGELOG 每个 PR 一行；常规部署只追加 `docs/data/deployments/LOG-{YYYY-MM}.md` 一行，异常部署才建 `DEPLOY-*.md`；部署 README 只放当前状态。`tdd.docSize.enabled=true` 时 `tdd sync` 在项目硬门禁之前按 `tdd.docSize` 上限（默认 CHANGELOG 行 120 字符、台账行 240 字符、README 8KB、新建独立记录 60 行且 6KB）只检查相对配置主干的改动，违规即阻断；默认关闭。

### 业务验收门禁（可选）

默认关闭。项目在 `agent.config.json` 设置 `qa.business.enabled=true` 并登记 `qa.business.suites` 后，`qa verify` 在测试范围校验之后、签发回执之前增加业务验收门禁；官方息壤源不启用此门禁。规格只来自 PRD 原子 AC 表，预期结果取自 PRD、数据字典、UX 规范与 ARCH 接口契约，不得取自被测代码的当前输出；推导与判定细则见 QA 手册「业务测试自动化」一章。

- 规格：`pnpm agent -- qa paths` 校验原子 AC 表与 `PATHS.md`，有违规即 `STATUS=BLOCKED`。
- 结果：`pnpm agent -- qa run` 须在最后一次提交之后运行，且运行时工作区干净；结果写入容器 tmp，绑定当前 HEAD、配置摘要与报告 SHA256，之后再提交或修改套件配置都会使结果失效；结果缺失、HEAD 过期、配置漂移、运行时工作区不干净或轮数不足，且当前工作区干净时，自动运行一次 `qa run` 后重判（`BUSINESS_AUTO_RUN=TRIGGERED|<码>`，`qa run` 输出以 `[qa run] ` 前缀写到 stderr）；工作区不干净时跳过并输出 `BUSINESS_AUTO_RUN=SKIPPED|DIRTY_WORKTREE`；失败、被篡改或与报告不一致的结果不重跑；`--no-auto-run` 保持只读复验。`--repeat N`（1–20，缺省取 `qa.business.repeat`，默认 1）把同一提交连跑 N 轮逐用例比对，输出 `REPEAT_RUNS`、`FLAKY`、`FLAKY_RATE`。
- 判定：必需优先级（默认 `P0`）的 `auto` AC 缺少通过的用例、按覆盖准则仍有未覆盖的转移、结果过期或被篡改、套件硬失败、必需优先级用例或套件在多轮间不一致（`FLAKY`）、运行轮数低于配置值时，`qa verify` 阻断且不签发回执；非必需优先级多轮不一致记 `RISK_FLAKY`；人工验证、低优先级或标识缺失等情形只披露为风险，不单独阻断。
- 输出：`BUSINESS_GATE=PASS|BLOCKED`；阻断项为 `BUSINESS_BLOCK=<code>|<subject>|<detail>`，风险项为 `BUSINESS_RISK=<code>|<detail>`。

## 9. GitHub、命名与安全

- GitHub token 变量统一为 `GH_TOKEN`。
- `.env.example` 中的 `GH_TOKEN` 必须为空；真实值只写入被忽略的 `.env.local`，不得用形似令牌的伪值充当示例。
- 模板更新检查 `.env.example` 和 `.env.local` 的 `GH_TOKEN` 声明；缺失时仅追加 `GH_TOKEN=`，已有声明和值保留，dry-run 只报告，预发布与生产环境文件不追加。
- linked worktree 中按当前 worktree、Git 主 worktree、进程环境依次解析 `GH_TOKEN`；已知示例占位值视为未配置并继续回退，显式的非占位 worktree 令牌仍优先。
- PR 创建、查询和合并优先使用解析后的 `GH_TOKEN` 调用 GitHub REST API，不探测或依赖 `gh`；仅无令牌时保留现有 `gh` 兼容路径。选定 API 后，请求失败不切换到 `gh`；QA 原有本地固定 SHA 合并及门禁保持不变。CLI 路径通过环境变量接收令牌，`gh` 本身不负责读取项目 `.env.local`。
- 远端 Git/GitHub 命令必须由 `infra/scripts/shared/github-auth-run.js` 或上层脚本执行。
- GitHub 网络入口自动解析显式代理、Git 配置及 macOS/Windows 已启用的 HTTP(S) 系统代理；未启用代理时直连，代理失败不自动直连重试；API 仅对幂等请求的瞬时代理连接错误经同一代理做有界重试。匿名模板拉取仍隔离凭据与个人 Git 配置，整体构建/部署环境不注入自动发现的代理。支持范围、Node 版本与退出配置见 `infra/scripts/shared/github-proxy.md`。
- 专家名称表示当前阶段职责，不绑定电脑、hostname、机器角色或专用 QA 账号；所有已获仓库权限的协作者可以执行任意阶段、合并 PR 或普通更新配置主干。
- 配置主干禁止 force push 和删除；跨电脑合并不使用分布式锁，以远端 SHA 复验和普通 push 的非快进拒绝实现乐观并发。精确 `--force-with-lease` 仅可用于功能分支清理，以及 OPS 手册 §部署防回退与跨电脑租约 对 `refs/xirang/deploy/*`、`refs/xirang/deploy-lock/*` 的 CAS 写入，及 §6 跨电脑任务登记对 `refs/xirang/task/*` 的 CAS 写入与 `task remote prune --apply` 的删除。
- `refs/xirang/*` 不在 `refs/heads/` 或 `refs/tags/` 下：推送不触发 GitHub Actions 的 push 事件，不受分支保护或 ruleset 管辖，不参与 PR 与 `qa merge`。只允许经共享 GitHub 鉴权封装、带精确 lease 的 push 写入，禁止裸 push、强推或手工删除；部署用克隆不得为浅克隆。
- TDD、QA 与合并门禁完全在本地执行，不创建、修改、触发或依赖 GitHub CI、required checks 或 `.github/workflows`；工作流目录始终由实际项目自行维护。
- branch、task id、目录使用小写 kebab-case；脚本使用 kebab-case，JavaScript 标识符使用 camelCase。
- 不提交凭据、`.env.local`、用户数据、未脱敏日志或本地绝对路径快照。
- destructive 操作前解析精确路径并验证归属；不对仓库根、HOME、通配符或未解析变量递归删除。

## 10. 全仓扫描

完整性影响正确性的跨目录任务先 Discovery、后 Editing。候选 manifest 写入容器 `tmp/scan-manifests/`，包含范围、排除项和全部候选。最终必须报告：

```text
scanned_count
matched_count
modified_count
skipped_count
```

并满足 `matched_count = modified_count + skipped_count`。范围变化时创建新 manifest，不得静默缩小。

## 11. 云端会话

`pnpm agent -- cloud bootstrap|setup-script|doctor` 让 Claude Code Cloud 全新会话自举开发环境，实现位于 `infra/scripts/setup/cloud-session.js`，配置为 `cloud` 节（默认 `enabled:false`，项目在稀疏 `agent.config.json` 中开启）。

- 两层缓存：Cloud Environment 的 Setup Script（`cloud setup-script` 生成，root 运行、须 5 分钟内且恒 `exit 0`）只预热镜像、pnpm store 与浏览器等文件快照；仓库 `.claude/settings.json` 的 SessionStart hook 每会话运行 `cloud bootstrap`，按输入文件哈希跳过未变化的安装与步骤。
- 门禁：仅 `CLAUDE_CODE_REMOTE=true` 且 `cloud.enabled=true` 时执行，否则 `STATUS=SKIPPED` 且无副作用，本地开发不受影响。
- 顺序：生成 env 文件（目标已存在则绝不覆盖，`generateSecrets` 随机生成，从不写入 `GH_TOKEN`/`GITHUB_TOKEN`）→ 依赖安装 → 启动 dockerd 与 `docker compose up -d --wait` → 依次执行 `steps`（带 `hashFiles` 的按哈希跳过，服务容器重建时重跑；无 `hashFiles` 的每次执行，须自身幂等）→ 把 `exportEnv` 写入 `CLAUDE_ENV_FILE`。步骤以 env 文件和 `exportEnv` 为环境运行。
- 失败语义：任一步失败输出 `STATUS=FAILED` 与 `NEXT_ACTION`，停止后续步骤且不记录其哈希，但 hook 仍 `exit 0`，不阻断会话。状态与日志写入容器 `tmp/cloud/`。
- GitHub：云端 proxy 注入 scoped 凭据，`GH_TOKEN` 读为 `proxy-injected` 时为 proxy 模式，git 命令不注入 `extraheader`，REST 请求照常携带占位值由 proxy 替换。proxy 拒绝 GraphQL、推 tag 与删除远端分支；`qa merge` 将删除被拒归类为 `REMOTE_BRANCH_CLEANUP=DEFERRED_BY_PROXY`，本地 worktree 与 session 照常清理，远端分支按输出的下一动作人工删除；建议仓库开启 “Automatically delete head branches”。
- `cloud doctor` 只读输出 Node/pnpm、docker、容器目录可写性、`GH_TOKEN_MODE=proxy|token|missing`、REST 与 `ls-remote` 可达性和代理变量。
