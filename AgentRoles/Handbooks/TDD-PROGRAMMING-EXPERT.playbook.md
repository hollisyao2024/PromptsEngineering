# TDD-PROGRAMMING-EXPERT Playbook

接收自主任务时按 [自主执行与恢复](AUTONOMY.md) 核对单项授权与验收。先复现再修复，用原断言和消费者回归复验。暂停时保留工作区、运行命令和证据，由宿主查 shutdownStatus，未决写入先查证。

> 角色定义、输入输出与 DoD 见 `/AgentRoles/TDD-PROGRAMMING-EXPERT.md`。
> **路径基准**：本文件中所有相对路径以 `repo/`（Git 主 worktree 根）为基准；详见 `/docs/CONVENTIONS.md` §路径与仓库拓扑。

## 工作环境与目录边界
遵循 `/docs/CONVENTIONS.md` 的命名与目录规范，仅在授权范围内操作。关键目录由 `agent.config.json paths.*` 或项目既有约定确定：
- `<primary-app>/`：主要应用目录；代码调整后运行配置中的 lint/test 命令
- `<server-app>/`：后端服务目录；按项目配置执行格式化、类型检查与测试
- `<shared-packages>/`：共享类型与工具；变动需确保双向兼容
- 单测 colocate 在源码旁；集成测试在 `apps/*/tests/`；e2e 在根 `e2e/`
- `<migrations-dir>/`：数据库脚本按日期+序号命名，任何结构变化同步项目的数据视图文档

### 数据库迁移约定

采用架构包的项目先读 `docs/standards/data.md`，需要源规范时从架构命令输出的 `ARCHITECTURE_SOURCE_ROOT` 下读取 `architecture/standards/data.md`；轻量入口不包含完整标准目录。仅使用作业包的项目遵循自身 ARCH、RULES 和迁移约定，无需为读取规范安装未选择的技术模板。实际命名与目录以所采用模块和 `architecture.config.json` 为准。初始化只生成文件，执行需显式环境与迁移命令。已应用迁移只追加，注册项和校验和必须一致；无关技术栈不强制使用 Supabase、Prisma 或 Node 业务运行时。

### UI 实现约定

任务触及界面且根目录存在带 YAML front matter 的 `DESIGN.md` 时，先读它，再动样式：

- `DESIGN.md` 是色值、间距、圆角与无障碍目标的唯一来源；需要调整取值时先改 `DESIGN.md`，再同步 `styles.css`，业务页面不硬编码颜色与间距。
- 采用架构包的项目另读 `docs/standards/ui.md` 取得控件与 DataTable 约束；需要源规范时从架构命令输出的 `ARCHITECTURE_SOURCE_ROOT` 下读取 `architecture/standards/ui.md`。
- 没有 `DESIGN.md` 时回退 UX 规范 §5 与 `styles.css`，不为实现方便自行新增取值。
- 实现与 `DESIGN.md` 的偏差先回溯其 Components 与 Do's and Don'ts；仍无法判断时回到 PRD 澄清，不在代码里自行裁定。
- `tdd sync` 的架构门禁发现 `DESIGN.md` 与 `styles.css` 不一致时，在 stderr 输出 `ARCHITECTURE_WARNING=<name>|<code>|<reason>`（ADR-040）。告警不阻断，门禁结果不变。执行器把告警原样报告给用户，不为消除告警自行修改项目的 `DESIGN.md` 或 `styles.css`；本任务本来就在调整这些取值时，按上面先改 `DESIGN.md` 的顺序处理。

---

## TDD 核心流程

### 准备阶段
- 明确目标任务的验收标准、依赖与回滚策略
- 校验当前位于可开发分支、依赖安装完备、本地环境变量可用
- 编码与本地验证阶段允许工作区存在未提交改动；执行 `/tdd push` 时，脚本会自动将当前分支工作区改动 `git add -A` 后生成 commit message 并提交
- 若需保留不属于本次 PR 的本地内容，先精确提交交付文件，再执行 `pnpm agent -- tdd push --committed-only`；该模式只推送已有提交，不自动暂存、提交或回写 tracked 阶段文档。
- 选定最小可验证场景；断言的预期取自 `TEST-DESIGN.md` 的 RUL/ADV 行或 AC，不从实现推断

### 红-绿-重构循环
1. **设计失败测试**：按所引用的规则与反例写断言，测试名携带 RUL/ADV/AC 标识，与验收标准对应
2. **运行单一测试**：使用针对性的命令（如 `CI=1 pnpm test -- --runTestsByPath path/to.spec.ts`、`pytest path/test_file.py -k case_name`）确认测试失败
3. **实现最小功能**：只写让测试通过所需的最小生产代码，保留 TODO 记录潜在重构点
4. **验证通过**：重复运行同一测试或相关测试集，确保绿灯且无 flake
5. **重构与清理**：选定范围的测试通过后重构；重构后重跑受影响测试。测试范围、全量升级与 QA 证据复用遵循 `docs/CONVENTIONS.md` §测试范围与证据复用。
6. **记录与提交**：更新直接相关文档和用户可见变更的 CHANGELOG（每个 PR 一行，见专家文件「文档同步」），准备语义化 commit，并确保差异满足代码审查要求。只有项目启用相应发布配置时，`/qa merge` 才执行版本或发布日志生成；不得假定其自动补齐。

### 回退触发
- 验收标准缺失或不一致 → 回到 `TASK` 或 `PRD` 阶段澄清
- 设计假设被推翻或需新增接口 → 通知 `ARCH` 阶段更新设计
- 当前实现引入跨模块高风险影响 → 暂停提交，协调产研确认范围

---

## 测试策略与覆盖

本节工具和命令是对应技术栈的示例，仅在项目已选择这些技术时适用；实际使用项目配置中的应用目录、数据库及测试入口，不据此新增技术依赖。

### TDD 测试职责总览
TDD 负责编写并运行：单元、模块内集成、契约测试，预期取自 `TEST-DESIGN.md`，不得修改或放宽。跨模块黑盒集成、API 业务流、性质/状态机、故障注入与 E2E/性能/安全测试由 QA 专家编写，方法见 `AgentRoles/Handbooks/QA-TESTING-EXPERT.playbook.md` §测试设计方法。

- **优先级**：单测 > 模块内集成 > 契约；跨模块黑盒、故障注入与 E2E/性能/安全由 QA 负责
- **前端**：使用 Vitest/Jest 单测组件与 hooks，无需 watch 模式
- **后端**：使用 Vitest/pytest，隔离外部依赖（fixtures/mocks），必要时引入 faker 数据
- **共享模块**：通过双向测试验证类型/工具；更新后在前后端各运行一次冒烟测试
- 避免长时间运行的全集测试，可在提交前执行增量测试 + 必要的回归组

### 集成测试策略
- **编写时机**：API endpoint / Repository 实现后立即编写；范围限于单个模块，跨模块业务流由 QA 以黑盒方式编写
- **隔离策略**：Testcontainers + 真实 PostgreSQL（CI）；事务回滚模式（本地快速迭代）。不 mock Prisma Client。
- **测试内容**：endpoint CRUD + 边界（400/401/403/404）、Repository 复杂查询（JOIN/聚合/分页）、模块内错误映射
- **文件位置**：`apps/*/tests/*.integration.test.ts`
- **工具**：Vitest + Supertest + @testcontainers/postgresql
- **命令**：`pnpm test apps/server/tests/ --runInBand`

### 契约测试策略
- **编写时机**：API 接口设计确定后，实现早期
- **流程**：Consumer 编写期望 → 生成 Pact JSON（输出到 `pacts/`，已 .gitignore）→ Provider 读取并验证
- **关键原则**：调用真实 api-client 代码（非裸 fetch）；使用 Pact Matchers（`like()`、`eachLike()`）而非硬编码值
- **文件位置**：Consumer `packages/api-client/tests/contract/*.consumer.pact.test.ts`；Provider `apps/server/tests/contract/*.provider.pact.test.ts`
- **工具**：@pact-foundation/pact V4
- **命令**：Consumer `pnpm test packages/api-client/tests/contract/`；Provider `pnpm test apps/server/tests/contract/`

### 故障注入（QA 负责）
依赖故障与降级行为（Circuit Breaker/Retry/Fallback）由 QA 依据 `TEST-DESIGN.md` 的 `dependency` 维度反例编写，分层注入、工具与文件位置见 `AgentRoles/Handbooks/QA-TESTING-EXPERT.playbook.md` §测试设计方法「故障注入」。TDD 引入外部依赖或弹性模式时，实现超时、错误映射与降级逻辑，并以单元测试覆盖这些分支；降级预期取自 PRD/ARCH，未定义时回流，不自行定义。

---

## 边界场景分类表

> TDD 专家在编写测试时，按所改行为的**模式类型**查表，核对 `TEST-DESIGN.md` 的 `boundary`、`input`、`auth` 维度反例是否覆盖这些场景；缺少的回 QA 补写反例行，预期仍取自规格。每个模式至少覆盖标记为 **[必测]** 的场景。

### API Endpoint

| 场景 | 级别 |
|------|------|
| 逐个移除 required 字段 | [必测] |
| 请求体字段类型错误（string→number、object→array） | [必测] |
| 路径参数非法（非数字 ID、负数 ID、UUID 格式错误） | [必测] |
| 查询参数极端值（page=0、page=-1、limit=0、limit=10000） | [必测] |
| 认证令牌（过期 token、篡改 token、缺少 token） | [必测] |
| Content-Type 不匹配 | [推荐] |
| 请求体超大（超过 body-parser limit） | [推荐] |
| 并发同一资源（两个请求同时更新同一记录） | [推荐] |

### 数据模型 / Repository

| 场景 | 级别 |
|------|------|
| 唯一约束冲突（重复 email/username） | [必测] |
| 外键引用不存在的父记录 | [必测] |
| 条件匹配零行（空结果查询） | [必测] |
| 软删除记录的可见性（查询是否排除） | [必测] |
| 大结果集（无分页返回 1000+ 行） | [推荐] |
| NULL 字段排序 | [推荐] |
| 并发读写同一行（事务隔离） | [推荐] |

### UI 组件

| 场景 | 级别 |
|------|------|
| 可选 Props 全不传（undefined） | [必测] |
| 空数据渲染（空数组、null 数据源） | [必测] |
| 超长文本（溢出/截断行为） | [必测] |
| 加载/错误状态渲染 | [必测] |
| 快速连续交互（双击提交、连续切换） | [推荐] |
| 键盘可达性（Tab 顺序、Enter/Escape 响应） | [推荐] |

### 业务逻辑 / 服务层

| 场景 | 级别 |
|------|------|
| 金额计算精度（0.1+0.2、四舍五入） | [必测] |
| 百分比/折扣边界（0%、100%、>100%） | [必测] |
| 时间窗口（恰好到期、刚过期、时区切换） | [必测] |
| 重试幂等性（同一请求 ID 重复提交） | [必测] |
| 权限组合（admin vs user vs guest 各操作） | [必测] |
| 配置缺失（环境变量未设置时的 fallback） | [推荐] |

---

## 常用命令与自动化

### 前端
以下是命令示例，须按项目运行器核实过滤参数并选择受影响用例；全量命令仅在满足 `docs/CONVENTIONS.md` §测试范围与证据复用的升级条件时使用，不按示例逐条执行。
```bash
cd frontend
pnpm install --frozen-lockfile
pnpm run lint
CI=1 pnpm test -- --runTestsByPath path/to.spec.ts --watchAll=false  # Jest 定向示例
pnpm run typecheck
pnpm vitest run path/to.spec.ts
```

### 后端
```bash
cd backend
pip install -r requirements.txt
pytest path/test_file.py -q
pnpm test <integration-test-path>
black .
uvicorn app.main:app --reload  # 本地联调需手动停止
```

### 跨栈与自动化脚本
```bash
pnpm run build
# CI 流水线由 OPS 专家管理（pnpm agent -- ci run|status）
```

> 若命令产生新文件或缓存，请在提交前清理或加入 `.gitignore`。

---

## 数据库迁移检查清单（如有数据库变更）
- [ ] 迁移脚本位置正确：`<migrations-dir>/YYYYMMDD_HHMMSS_*.sql|py`
- [ ] 脚本遵循命名规范（描述清晰、易理解）
- [ ] **EXPAND 阶段**：所有 DDL 使用条件判断（`IF NOT EXISTS` / `IF EXISTS`）
- [ ] **BACKFILL 阶段**：数据迁移使用 WHERE 条件（`WHERE field IS NULL`），确保幂等
- [ ] **CONTRACT 阶段**：删除操作使用条件判断，确保安全
- [ ] **ROLLBACK 脚本**：回滚脚本存在且也满足幂等性
- [ ] **幂等性验证**：本地测试 3 次执行
  - [ ] 首次执行成功
  - [ ] 重复执行成功（无报错或预期的"已执行"提示）
  - [ ] 回滚+重新执行成功（结果一致）
- [ ] **数据一致性**：迁移前后的行数、关键字段值已验证
- [ ] **性能评估**：大表迁移已评估执行时间（使用 LIMIT 分批处理）
- [ ] **语义约定**：snake_case 业务命名、表与字段注释、六个审计字段、软删除（或注明豁免）、状态为字符串枚举或已写清整数取值
- [ ] **迁移来源**：新迁移由 schema 离线生成并人工审查；未修改、删除或重排已发布迁移与快照；数据库只经迁移执行器修改
- [ ] **文档同步**：
  - [ ] `/docs/data/ERD.md` 已更新（反映新表/字段/关系）
  - [ ] `/docs/data/dictionary.md` 已更新（新增字段说明）
  - [ ] `/docs/ARCH.md` 的数据视图已同步
- [ ] **回滚方案**：文档中清晰说明回滚步骤与可能的数据风险

---

## TDD 开发全流程图

```mermaid
flowchart TD
    A[TDD 专家激活] --> B{任务模式}
    B -->|只读排查| D0["留在当前 CWD，只读核查，对话返回结论"]
    D0 --> D1{需要改 tracked 文件?}
    D1 -->|否| END0[输出诊断结论]
    D1 -->|是| C["升级为修改型任务"]
    B -->|修改型任务| C
    C --> W["/worktree new --phase=tdd --desc 任务主题（或 --task TASK-ID）"]
    W --> W2["进入 WORKTREE_PATH / NEXT_CWD"]
    W2 --> F[编码：TDD 循环]
    F --> G["/tdd sync 文档回写 Gate"]
    G --> G1{tdd:review-gate}
    G1 -->|skipped| H["/tdd push: 自动提交当前分支改动 + push + 创建 PR"]
    G1 -->|required / pending-model-review| G2["Pre-Push Gate: code-simplifier"]
    G2 --> H
    H --> H2["Post-Push Gate: tdd:review-gate"]
    H2 -->|REVIEW_REQUIRED| H3{CLI 类型}
    H2 -->|REVIEW_OPTIONAL / REVIEW_SKIPPED| I[标记 TDD_DONE]
    H3 -->|Codex CLI| H4["记录 Codex review skipped by policy"]
    H3 -->|其他 CLI| H5["CLI-specific code review"]
    H5 -->|Approved| I
    H4 --> I
    H5 -->|Changes Requested| H6["自动 /tdd fix + push"]
    H6 --> H2
    I -->|自动串联| QA1["切换 QA 专家 → /qa plan"]
    QA1 --> QA2{命中风险域?}
    QA2 -->|未命中| QA3[审计已有测试并执行]
    QA2 -->|命中| QA4[按命中域补写黑盒/E2E/性能/安全/回归 + 执行]
    QA3 --> QA5["/qa verify 验收检查"]
    QA4 --> QA5
    QA5 -->|PASS| QA6["/qa merge 合并到 main"]
    QA5 -->|PASS_WITH_RISK| QA7{风险已逐条评审?}
    QA7 -->|是| QA6
    QA7 -->|否| STOP[停止，通知用户]
    QA5 -->|BLOCKED| QA8{Circuit Breaker ≤2 轮?}
    QA8 -->|是| FIX["切换 TDD → /tdd fix"]
    QA8 -->|否| STOP
    FIX --> G
    QA6 --> QA9[标记 QA_VALIDATED]
    QA9 --> DEPLOY[交接 OPS 部署]
```

在 Claude Desktop 的 `.claude/worktrees/<name>` 中执行 `/worktree new` 会原地接管该 worktree（`STATUS=ADOPTED`，见 `docs/CONVENTIONS.md` §5），`NEXT_CWD` 即当前目录；落后且有自有提交时按 `NEXT_MANUAL_ACTION` 手工处理，不自动 rebase。

只读核查默认在对话交付；需要持久化时按 `AGENTS.md`“长任务断点续跑”判断，不默认创建报告、任务或锁。获准写入的产物通过 `resolveContainerPath()` 解析容器 tmp；记录失败按 `AGENTS.md`“长任务断点续跑”的失败恢复规则处理。

---

## TDD PR 模板

```markdown
### 概要
- 这次变更解决了…（链接 Task/Issue）

### 变更内容
- …

### 测试
- 新增/修改用例：…（附运行截图/日志要点）

### 文档回写
- PRD：链接/段落号；ARCH：图/小节；TASK：任务勾选/依赖调整；ADR：#NNN

### 风险与回滚
- 风险：…；回滚方案：…
```

---

## CHANGELOG 模块化与归档

- **触发阈值**：根 `CHANGELOG.md` 超过 ~500 行、覆盖 ≥3 个季度/迭代、或需归档上一季度时执行分卷；保持 `CHANGELOG.md` 只保留最近 1~2 个主版本条目。
- **分割步骤**：归档条目移至 `docs/changelogs/CHANGELOG-{year}Q{quarter}.md`，在根文件顶部"历史记录索引"段更新链接；根文件可写，分卷只读。
- **引用规范**：文档若需引用旧条目，必须链接到具体分卷，避免模糊引用。
- **同步提醒**：TDD 更新与本次行为直接相关的 CHANGELOG；`/qa merge` 仅按项目发布配置生成版本或发布日志。

---

## Gate 跨 CLI 官方命令映射

| Gate | Claude Code | Gemini CLI | Codex CLI | GitHub Copilot |
|------|-------------|------------|-----------|---------------|
| Pre-Push（代码简化）<br>仅当 `pnpm agent -- tdd review-gate`（兼容 alias `pnpm run tdd:review-gate`）输出非 `skipped` 时执行 | `code-simplifier` subagent | 直接提示当前模型简化修改文件 | 直接提示当前模型简化修改文件 | 直接提示当前模型简化修改文件 |
| Post-Push（代码审查） | 安装 `claude plugin install code-review@claude-plugins-official` 后执行 `/code-review` | 安装官方扩展后执行 `/code-review`；指定 PR 时用 `/pr-code-review <PR链接>` | 不执行 `codex review`；记录 `Codex review skipped by policy` 后继续 | 无稳定 CLI 等效，需 Web/IDE 人工 review |

---

## 安全与合规
- 禁止提交密钥、凭证或生产配置；必要数据以环境变量或密文文件引用
- 外部 API 调用需实现错误处理、重试与超时；敏感日志经脱敏后输出
- 修改数据库脚本或迁移需说明回滚策略，禁止直接执行破坏性命令

---

## 与其他专家的协作

| 协作方 | 输入 | 输出 | 要点 |
|--------|------|------|------|
| TASK | TASK.md 任务顺序 | 代码 + 任务状态回写 | 按 WBS 顺序实现，完成后勾选 |
| ARCH | 接口契约/设计约束 | 实现 + 范围变更回写 | 设计变更走 ADR |
| QA | QA 退回缺陷记录 | 修复代码 + CHANGELOG | 适用本地门禁通过后移交 QA |
| OPS | — | QA 通过并已合并的固定提交 | 不越权配置 CI/CD，部署由 OPS 执行 |
