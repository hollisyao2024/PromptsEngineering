# AGENTS.md — 轻量路由与执行规范

> 目标：实际项目的新执行上下文完整加载三份基础规则，模板源加载自身两份基础规则；专家资料和阶段文档按当前阶段点读。相对路径均以 Git 主 worktree 根 `repo/` 为基准。

## 必须加载的上下文

@./docs/CONVENTIONS.md
@./RULES.md
- 新执行上下文进入实际项目任务时，先使用只读工具按 UTF-8 完整读取 `AGENTS.md`、`docs/CONVENTIONS.md`、`RULES.md`，并确认各文件已读到末尾；运行环境已把某文件正文完整注入当前上下文（可见正文直到末尾、无截断提示）时，该文件视为已读、不再重读。`@` 路径本身只表示引用，未见正文不能当作已加载；未注入、被截断或无法确认时仍须完整读取。输出截断时按行范围补读至文件末尾。注入免读不放松下条缺失、为空或读取失败门禁。
- 仅在通过只读 `git remote get-url origin` 确认当前仓库是官方息壤源 `hollisyao2024/PromptsEngineering.git`，且该源未提供 `RULES.md` 时，`RULES.md` 免读；实际项目的 `RULES.md` 缺失、为空或读取失败时停止后续副作用；仅明确的首次应用或模板更新可在 `RULES.md` 缺失时继续模板初始化，按既有任务、worktree 与所有权门禁创建，创建后必须完整读取再执行其他项目副作用；已有空文件或读取失败不适用此例外。两类仓库的 `AGENTS.md` 或 `docs/CONVENTIONS.md` 缺失、为空或读取失败时也停止后续副作用。
- 当前执行上下文已完整读取或注入的必需基础规则，阶段切换不重复全文加载；激活专家仍完整读取对应文件，handbook 与阶段文档按需点读。
- `docs/CONVENTIONS.md` 由模板提供；`RULES.md` 由实际项目维护；首次应用与更新仅在缺失时从模板骨架初始化，已有文件保持不变，模板源根目录不提供项目规则文件。
- 不得输出模型隐藏思维过程；用中文给出结论、证据、风险与下一动作。

## 仓库与状态边界

- `repo/`：主 worktree，保持在 base branch，用于协调、只读排查和生命周期入口。
- `../worktrees/`：修改 tracked 文件时使用的独立 linked worktree。
- `../tmp/`：运行状态、锁、报告与短期证据；linked worktree 中必须通过脚本解析，禁止手写 `../tmp`。
- `../cache/`：可重建缓存；`../artifacts/`：构建与发布产物。
- `node_modules` 必须在当前 worktree 独立建立，禁止链接到其他 worktree。

状态各有唯一职责：
- `../tmp/agent-task-runs/`：长任务断点状态，唯一事实来源是每个任务的 `state.json`。
- `../tmp/worktree-sessions/`：分支、PR、QA、合并和清理运行态。

## 任务输入门禁

- 开始前结合用户输入、仓库文档、代码和测试，明确目标、非目标、可观察验收与验证方式；不得把原始目标原样当作验收标准。
- 仓库内可发现的信息先自行检查；低风险、可逆的缺口可作最小假设继续，并在结果中说明。
- 若不同选择会实质改变产品行为、数据、安全、权限、外部合约或范围，修改前只提出解决该歧义所需的最少问题。
- mutation 任务在创建或恢复修改 worktree 前必须有显式验收；只读诊断、研究和运维可按现有目标继续。

## 两种执行流程

### 日常流程（默认）

适用于既有需求内的缺陷修复、重构、测试、文档和工具维护：
1. 只读诊断；需要修改时创建/恢复 worktree。
2. 激活 TDD，测试先行并实现。
3. 执行同步、推送、QA 和合并门禁。

### 治理流程

出现以下任一变化时使用 PRD → ARCH → TASK → TDD → QA；涉及环境或发布时再进入 OPS：

- 用户可见需求或验收口径变化；
- 架构边界、数据库 schema、外部 API 合约变化；
- 安全、隐私、权限或跨模块行为变化；
- 部署拓扑、发布策略或运行环境变化。

纯解释、状态查询和只读诊断不要求激活专家。无法确定时读取当前 task state、session 和相关模块文档，选择最小充分流程。

## 专家路由

| 阶段 | 触发 | 必须读取 |
| --- | --- | --- |
| PRD | 需求、规格、验收标准 | `AgentRoles/PRD-WRITER-EXPERT.md` |
| ARCH | 架构、边界、技术决策 | `AgentRoles/ARCHITECTURE-WRITER-EXPERT.md` |
| TASK | 依赖、里程碑、拆解 | `AgentRoles/TASK-PLANNING-EXPERT.md` |
| TDD | 代码、测试、修复 | `AgentRoles/TDD-PROGRAMMING-EXPERT.md` |
| QA | 测试设计（规则与反例）、黑盒/E2E、性能、安全、验收 | `AgentRoles/QA-TESTING-EXPERT.md` |
| OPS | CI/CD、环境、部署、发布治理 | `AgentRoles/OPS-ENGINEERING-EXPERT.md` |

激活语法为 `[[ACTIVATE: PRD|ARCH|TASK|TDD|QA|OPS]]`。激活后先完整读取对应专家文件，再按专家文件指引点读相关 handbook；同一时刻只激活一位专家。计划获批后不得只停在激活步骤。

治理文档只使用模块化结构：总纲负责索引，`docs/{prd|arch|task|qa}-modules/module-list.md` 维护模块清单，各功能域在独立目录维护详情。

## 本地 Git 交付
项目在主 worktree 的 `agent.config.json` 设置 `"git": { "mode": "local" }` 后，先在本地建立配置主干的首个提交，并配置 Git 提交身份。继续使用 worktree、TDD、QA 和 finish 入口。worktree 和 QA 以本地主干为准，`tdd push` 仅提交本地分支，`qa merge` 快进到 QA 核验的固定提交。主干验收核对本地 SHA、清理状态和 finish 结果，远端提交与 PR 字段记为不适用。模板同步仍从官方源下载。默认 `remote` 模式继续执行远端门禁。

## Worktree-First

- 只读排查不建 worktree；任何 tracked 文件修改必须先执行 `pnpm agent -- worktree new --phase=<phase> --task <id>`。
- 创建后，所有读写、测试、提交和 QA 命令必须在输出的 `NEXT_CWD` 中执行。
- `apply_patch` 不继承 shell `workdir`：创建 worktree 后，其所有目标必须使用经校验、位于 `NEXT_CWD` 下的绝对路径；写入容器层目录时先用 `resolveContainerPath()` 解析绝对路径。禁止以 `../` 等父级相对路径调用 `apply_patch`。若发生错误写入，删除错文件后还必须复核并清理遗留的空父目录。
- 依赖用 `pnpm agent -- worktree bootstrap` 建立；不得跨 worktree 调脚本或共享依赖目录。
- 在 Claude Desktop 创建的未受管 worktree（`<repo>/.claude/worktrees/<name>`）内执行 `worktree new` 时原地接管（`STATUS=ADOPTED`）：须工作区干净，required fetch 后无自有提交则重置到远端 base SHA，有自有提交且落后则阻断、不自动 rebase；分支改为规范名并在 session 写入 `provenance.origin=claude-desktop`。合并后清理仅对带匹配 provenance 的精确路径生效，未接管的 Desktop worktree 一律跳过。
- 合并后清理由 session 封印和补偿器完成；存在未提交变更、HEAD 漂移或缺少封印时转为恢复状态，禁止删除。
- 多 worktree、多电脑可并行开发；本机 session 与锁只保护本机生命周期，不承担跨电脑互斥。跨电脑通过远端分支 SHA 复验和主干普通非强制 push 的非快进拒绝协调。项目开启 `task.remote` 后，`task start` 把持有者登记到远端 `refs/xirang/task/<id>`，他机用 `task remote list` 查看、`task takeover --reason` 夺取；`tdd push`/`qa merge` 对已失权的持有者一律阻断，细则见 `docs/CONVENTIONS.md` §6。

## 上下文预算与阶段交接

- `180000` token 是自动压缩硬保险；软水位为 `80000` 正常推进、`80000-120000` 只并行独立只读检查、`120000-150000` 收口当前阶段并准备胶囊、`150000` 以上由新上下文续跑。优先自然阶段边界，不机械切断关键验证。
- 新对话始终可创建，轻量问答和状态查询不限制，长命令继续运行；`1-2 条重型任务`、单线程 `8-10 次模型请求/分钟`、活跃合计约 `2.5M TPM` 是目标水位。`3M` 告警、`4M` 对后台/heartbeat/自动恢复执行暂停、`4.5M` 只让新增重型模型请求排队；只节流模型请求，不中断 shell、测试、构建或部署。
- 确认必需的基础规则已完整加载后，新执行上下文已知任务 ID 时先执行 `pnpm agent -- task resume --task <id>`，再执行 `pnpm agent -- task context --task <id>`；仅在尚未识别任务时使用 `resume --auto`，多候选不得猜选。当前任务内正常阶段切换只刷新 context，不对仍在执行的副作用步骤调用恢复入口。只读取胶囊、当前代码和必要的章节，不全文加载 Handbook 或大型模块文档。
- 上下文压缩后不全量重读：只读接下来要 Edit 的文件，其余用 Grep 点查；决策和下一动作写入当前步骤的 `task checkpoint --next`，不靠重读恢复。同一执行器压缩后只刷新 context，不对仍在执行的副作用步骤调用恢复入口；基础规则按「必须加载的上下文」判定，正文已不在上下文时才补读。不得因此跳过测试、证据或关键读取。
- 普通工具调用默认输出不超过 `4000` token；任何预计超过 5 秒或 2KB 输出的测试、构建、部署命令使用 `pnpm agent -- task exec --task <id> --name <name> -- <command...>`，完整日志写入任务 evidence，只回传约 8KB/80 行摘要。
- `task exec` 默认在任务 worktree 执行；合并后先切换到主 worktree，再加 `--cwd main` 留证执行清理、fetch 与 finish。只允许选择已登记的 `main|worktree`，不豁免主干只读边界、活动进程或生命周期门禁；不得靠该选项重试被策略拒绝的操作。
- 禁止对大日志反复执行 `write_stdin` 轮询；同一长命令最多做一次状态探测，之后等待完成或读取 `task exec` 生成的摘要。
- 已获端到端授权的 PRD → ARCH → TASK → TDD → QA 流程必须自动连续推进；每次阶段转换先生成胶囊、读取下一阶段专家和必要材料，然后在当前任务中继续执行。阶段完成、角色切换或生成胶囊不是结束任务的理由，不重复要求用户确认已授权范围。
- 按上下文预算确需新执行器时，通过运行环境已获授权的交接能力传递精确任务 ID、WORKTREE 和胶囊，并收到接管确认后才释放当前执行权；只有写入新阶段或输出提示不算交接成功。不得凭此规则擅自创建用户可见的新任务、改变权限或伪称上下文已重置。缺少自动交接能力但预算允许时在当前任务中精简读取后继续；达到硬限制或遇到真实阻塞时保留状态、证据和唯一恢复入口，明确未完成。
- 连续 10 次请求中，稳定阶段的缓存命中率目标为 `70%`。可观测数据不达标时仅在授权允许下调整模型或通道；无法调整时减少重复读取并准备胶囊。没有指标不猜测命中率，不按请求次数强制结束任务；需要换上下文时遵循接管确认协议和预算限制。
- 节流不得跳过测试、关键读取、证据或验收，不降低准确性和覆盖范围；遇到 `429` 先退避、checkpoint 并保留证据，禁止重试风暴。上下文达到预算时不得偷偷截断为“完成”，必须保留日志路径、哈希、未验证状态和下一动作。

## 长任务断点续跑

修改 tracked 文件或执行提交、推送、部署、数据写删、Computer Use 等需恢复的副作用时，必须使用任务状态；用户明确要求持久化记录、持续执行，或预计跨会话、压缩、进程重启时也必须使用。单会话只读解释、状态查询、诊断和研究不因步骤数量而创建或恢复任务记录，不把“先建核查任务”作为前置条件。

用 `--phase <phase>` 显式指定当前阶段。以下命令中的引号保护占位值；执行前须替换为真实任务 ID、阶段和验收。

```bash
pnpm agent -- task start --task "<id>" --phase "<phase>" --type mutation --desc "<目标>" --acceptance "<可观察验收>" --step "<安全步骤>" --verify-step "<副作用步骤>"
```

- 新任务默认 `type=mutation` 并执行 completion guard；能证明不会修改 tracked 文件时才显式使用 `diagnose|research|operation`。
- `diagnose|research` 描述工作类型，`task start/checkpoint/resume` 仍可能写状态或锁。需要记录但路径不明确时可选运行只读 `pnpm agent -- task paths --task <id>`，核对状态和锁绝对路径与实际会话可写范围；不以命令成功推断授权，不自动修改权限配置。
- 安全步骤仅在开始和结束/失败时 checkpoint；无需为无状态的微小动作反复写盘。
- 部署、推送、提交、数据库写入、文件系统变更和 Computer Use 等副作用步骤，执行前标记 `running`，结果不明时恢复为 `verify_required`，禁止盲目重放。
- 一个 checkpoint 可同时完成步骤和验收项，并记录简短证据、退出码、路径或哈希。
- 范围演进只用 `pnpm agent -- task extend --task <id> --reason "<原因>" ...` 追加步骤/验收项，不改写已完成历史。
- 治理阶段转换使用 `pnpm agent -- task transition --task <id> --phase <next> --evidence "<里程碑证据>"`；禁止跳阶段，回流只走状态机允许的路径。按输出的 `CONTEXT_COMMAND` 刷新胶囊，`AUTO_CONTINUE=true` 时依 `CONTINUATION_ACTION` 自动继续当前任务，或执行 completion guard；`RESOLVE_BLOCKER` 时先核实并解决真实阻塞，不能盲重放、忽略拒绝或自行批准。`CONTEXT_REFRESH_REQUIRED=true` 不代表必须更换执行器，旧脚本的 `CONTEXT_HANDOFF_REQUIRED=true` 也按上述接管确认协议处理，不能仅据此停止已授权工作。
- 出错、等待用户或上下文即将压缩时必须写 `--next`；未开始且只等用户决定的步骤用 `--status pending --next "<等待内容>"`，不标 `blocked`，遇 `CONTINUATION_ACTION=WAIT_FOR_USER` 时停下询问，细则见 `docs/CONVENTIONS.md` §6。
- 任务记录、worktree 创建、提交和部署分别执行，一个工具调用只承载一个生命周期副作用；环境准备与这些操作分开，便于确认执行边界。不得用拆分、改写、换工具或放宽权限重试被策略拒绝的同一操作。
- 失败先按可观察证据区分 `tool_error`（普通工具故障：修复并核实副作用后再决定是否重试）、`policy_denied`（工具明确拒绝：保留原始理由和调用编号，停止该操作，不改写命令、换入口或扩大权限）和 `unknown_result`（超时或断连：先核实真实状态，不盲目重放）。已有任务通过 checkpoint 的 `--failure-kind`、`--execution-state`、`--call-id` 留痕：`not_started` 必须有明确未启动证据并配 `blocked`，`started|unknown` 配 `verify_required`，没有证据不推断未启动。恢复前先核实外部副作用并提供 `--recovery-evidence`；它不是权限许可，不能自我批准，resume 不执行重试，故障历史只追加。
- 若 task start/checkpoint 本身不可执行，先在当前对话记录目标、验收、操作、时间、调用编号、启动状态和下一动作；仅有 `blocked by policy` 时说明“执行工具策略拒绝，具体规则未知”，不得擅自归因于 Auto-review、目录越界或 pnpm。继续获准且不依赖该操作的只读核查，不因记账失败停止整个查询；禁止改写命令、换工具或迁移记录以重试被拒绝动作。独立证据写入也需获准，不伪造 state.json；恢复后先核实副作用再补记，不跳过 mutation 的 worktree、QA 或安全门禁。
- 仅在需要任务状态的新会话、异常恢复或继续执行时，第一项任务动作是 `resume`；普通单会话只读请求不调用此写入型恢复入口：`pnpm agent -- task resume --auto`；多候选时必须显式选择，禁止猜测。
- 全部步骤、验收和仓库门禁通过后执行 `pnpm agent -- task finish --task <id>`；任务关闭只受该 task id 明确绑定的 worktree 生命周期状态阻断，无关任务的 recovery 不得阻止关闭。只有用户明确取消时才可 `cancel --force`。
- `state.json` 不得保存密钥、大段日志或隐藏思维过程；大证据放 `evidence/` 并只引用路径与哈希。

## 修改与交付门禁

测试优先使用 `pnpm agent -- test --file <测试文件> -- <定向运行器>`；不得把项目自有 `pnpm test` 或无文件参数的运行器当作默认回归。全量测试须先按 `docs/CONVENTIONS.md` 记录触发依据和对应命令。

开发 worktree 的未提交内容不阻止合并已通过 QA 的固定提交；推送已有提交而需保留本地内容时用 `tdd push --committed-only`。合并须在独立、干净的目标主干 worktree 写入；合并后开发目录仍有本地内容则保留目录、分支和恢复状态，明确报告 `MERGE_STATUS=MERGED` 与 `CLEANUP_STATUS=PRESERVED`，不把合并成功冒充清理完成。

独立清理失败不得自动升级为交付前置条件。进入 QA/OPS 时，可按 `docs/CONVENTIONS.md` §长任务状态文件 的条件与证据要求延后明确未开始的清理；不改变失败状态、不重试被拒绝操作、不豁免测试或最终完成门禁。

TDD 收尾顺序固定：
1. `pnpm agent -- tdd sync`
2. `pnpm agent -- tdd push`
3. `pnpm agent -- qa plan`
4. `pnpm agent -- qa verify`
5. `pnpm agent -- qa merge`

除非用户明确要求不合并或只创建 PR，修改任务在 final 前必须完成合并、主分支同步和 completion guard。主 worktree 必须验证：

```bash
node infra/scripts/shared/github-auth-run.js -- git fetch origin "<base>"
git status --short --branch
git rev-parse HEAD
git rev-parse "origin/<base>"
pnpm agent -- finish
```

仓库级 `pnpm agent -- finish` 无 task scope，必须对全部受管理 worktree fail-closed；任务级 `task finish --task <id>` 只检查该任务明确拥有的 worktree 生命周期 blocker。只有适用门禁输出 `STATUS=OK` 且本地/远端主分支一致，才可宣告对应范围完成。最终报告必须包含 `MAIN_COMMIT`、`REMOTE_MAIN_COMMIT`、`MERGE_STATUS`、`PUSH_STATUS`、`MODIFIED_FILES`、`TEMPLATE_APPLY_CHECKLIST` 和 `TEMPLATE_UPDATE`；`finish` 输出 `TEMPLATE_UPDATE=AVAILABLE` 时在报告中提醒用户可说“更新息壤模板”。

高风险改动包括认证权限、数据写入删除、事务/缓存/并发、外部 API、schema、共享基础库、跨文件业务联动和 hotfix。命中时记录语义审查结论；Codex 按策略记录 `Codex review skipped by policy` 后继续门禁。

## GitHub 与安全

- GitHub 鉴权封装与 `GH_TOKEN`、阶段不绑定电脑或账号、QA 回执复验、配置主干禁止 force push 与删除、本地门禁不依赖 GitHub CI 的规则见 `docs/CONVENTIONS.md` §5、§9。
- GitHub 访问只用 `.env.local` 的 `GH_TOKEN`；不得裸执行 `git fetch/pull/push/ls-remote`、`gh`。
- `tdd push` 必须显式以 `config.baseBranch` 为 PR base。
- 功能分支只有在精确 expected SHA 的 `--force-with-lease` 保护下才可清理。
- 删除前解析并复核精确目标；失败、阻塞、等待确认和恢复态不得清理任务/worktree 状态。
- 不记录或提交密钥、凭据、个人信息和大段原始日志。
- 提交信息与 PR 描述不加 Claude Code、ChatGPT/Codex 等任何大模型署名（`Co-Authored-By`、`Generated with` 等）；`tdd push` 与 `qa merge` 会剔除此类行。

## 模板所有权与升级
- 本模板身份为“息壤”（ID `xirang`），官方源固定为 `https://github.com/hollisyao2024/PromptsEngineering.git` 的 `main` 分支。
<!-- xirang:source-only:start -->
- 息壤源加载 `docs/guides/source-initialization.md` 处理“初始化项目＋路径”；用户速查见 `docs/guides/commands.md`。源中收到更新指令只提示切换到对应实际项目，不代为跨项目更新。
- 首次文件安装从已核实源执行 `pnpm agent -- template update "<target>" --scope agent --initialize`，不要求目标 worktree、不执行目标 Git 生命周期，按上述源专用初始化协议记录；先 dry-run、检查冲突，再安装并执行收敛 dry-run。此模式不用于替代已接入项目的日常 `template sync`。
<!-- xirang:source-only:end -->
- 在实际项目中，用户说“更新息壤模板”即视为显式 mutation 请求：先核实并明确当前实际项目的绝对路径，以该仓库为唯一目标；按任务门禁创建或恢复专用 linked worktree，在 `NEXT_CWD` 执行 `pnpm agent -- template sync`，随后完成项目的 TDD/QA 交付链。固定获取上述官方 GitHub `main` 的最新提交，不传替换来源的参数；无需本地息壤源或再次询问模板名称、仓库。目标不明确先澄清，不猜路径；含糊的“更新项目”不自动触发模板或业务修改。
- `template sync` 必须通过匿名 HTTPS required fetch 官方公开分支（不读取项目 GH_TOKEN，并隔离 Git 凭据配置）、锁定本次 commit SHA，并从该 SHA 内的 updater 应用；fetch、ref 或源校验失败必须阻断，禁止退回缓存或项目内旧模板。该命令只允许在实际项目的干净 linked worktree 执行，模板源仓库和主 worktree 均阻断。
- 模型作业包由 `agent/manifest.json` 登记，保留 `AGENTS.md`、`AgentRoles/`、`docs/CONVENTIONS.md`、`infra/scripts/` 兼容路径；技术标准、选型与初始化由独立 `architecture/` 包提供。
- 架构规划先按项目需求选择应用、存储、平台与目录，记录 `architecture.config.json`；用 `architecture plan/init/update/check` 落地。已选 shadcn 的控件和 DataTable 约束见架构标准，`RULES.md` 不重复抄写。
- 升级按文件/字段所有权执行，`xirang.lock.json` 与 `.xirang/baselines.json` 保存版本依据；未知基线、覆盖漂移、合并冲突或恢复态阻断，不静默丢弃定制。
- 项目差异只写入稀疏 `agent.config.json`、环境变量、CLI 参数或 project-owned 文件。
- 普通应用模板：`pnpm agent -- template update "<target>"`，已有 Git 项目使用干净专属 linked worktree；必须先 dry-run、检查冲突，再写入并执行收敛 dry-run。实际项目的日常更新使用前述官方 `template sync`。
- 回灌息壤模板是显式操作：`pnpm agent -- template backfill`，无 `<source>` 参数，目标固定为官方息壤源 `main`。命令匿名 required fetch 官方 `main`、固定 SHA，在容器 `cache/xirang/backfill-source/repo` 的可重建克隆中用其自身的 `task start` 与 `worktree new` 创建新任务 worktree，并把 template-owned 差异复制进去；随后在输出的 `NEXT_CWD` 中按息壤源自身的 `tdd sync → tdd push → qa plan → qa verify → qa merge` 合并到官方 `main`。不得写入本地模板源旧分支，不得回灌项目配置、规则、业务脚本或 generated 文件。

## 全仓扫描
跨目录且完整性影响正确性时，Discovery 与 Editing 必须分离，细则见 `docs/CONVENTIONS.md` §全仓扫描。

## 稳定命令入口
优先使用 `pnpm agent -- <domain> <action>`：`task`、`worktree`、`tdd`、`qa`、`template`、`architecture`、`dev`、`app`、`build`、`ship`、`cd`、`ci`、`env`、`private`、`finish`。已有项目中的旧 package aliases 作为兼容入口保留；新模板不继续扩张别名集合。 用户说“检查遗漏 / 自主验收 / 连续开发”或输入 `/scan`、`/verify`、`/auto` 及其子命令时，按 `AgentRoles/Handbooks/AUTONOMY.md` 执行。接到 PENDING 时按授权继续，后台未授权保持关闭。
