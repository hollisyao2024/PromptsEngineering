---
name: xirang-deliver
description: "只读核对息壤 Xirang 的交付证据，或按授权推送 PR、执行 QA 和合并。普通代码评审不触发。"
---

先读[共同执行边界](../../references/workflow.md)，完整加载项目规则。确认检查、仅建 PR 或完整交付的上限。

- **只检查**时只读 task context、diff、PR、固定提交和现有回执。有能力时用 `task inspect --task <任务ID> --evidence --json` 核对每项验收、平台、规格和日志。查询成功、空报告、过期截图或单一平台通过都不能替代验收。不执行会写入的 resume、sync、push、merge 或 finish。
- **仅建 PR**时使用 `--intent pr-only`。复核真实 Git 模式、用户范围和执行权。完成定向验证及项目要求的同步、推送和建 PR，独立核对链接、base、head 和剩余门禁，停在 PR。禁止合并、删除开发分支或声称任务已结清。本地模式无法建远端 PR 时报告限制，不改 Git 模式。
- **完整交付**时核实影响范围和测试证据，沿用 `pnpm agent --` 入口。按项目顺序执行 `tdd sync → tdd push → qa plan → qa verify → qa merge`。以最终 head 绑定证据。失败回流修复并复验，合并前校验固定 base/head 和本机回执。漂移重新验证。失权立即停止写入，结果不明先查真实状态。
- **收尾**回主工作区复核主干、清理和适用 completion guard，再关闭任务。本地模式记录本地主干，远端 PR 记为不适用。分别报告已实现、测试、平台验收、推送、合并、清理和未决项。部署、市场提交和外部发帖需独立授权。
