---
task_name: self-healing-analysis
dynamic: true
---

## Self-Healing 定期分析任务

{{HEALING_DATA}}

## 样本下钻

样本行格式：`- [severity] 类型×计数｜事件id前8位｜msg=messageId前8位｜描述首段`。同形事件（描述前 30 字相同）已归并，计数为族内总条数（含所示最新样本）。处置锚点用事件 id 前 8 位（manage_healing_events 接受短锚），按 messageId 查对应对话消息。建议（suggestion）不随行——详情经 manage_healing_events(action=query) 获取。

## 处置权检查（前置，口径协议）

**high severity 硬规则**：severity 为 high 的 open 事件**必须** bind_issue 归口到 GitHub issue（按 R2 写明案发现场与影响；方案仅在排查后给出，未经排查标假设），并保持 open 到修复合入后才能 resolve。不得直接 dismiss，也不得把「证据已写入 issue」当成已修复。确属误报时须先建 issue 说明误判理由，由搭档在 issue 内判断后再处置事件。

处置任何 open 事件前，先检查其是否已被其他任务处置过口径：
- 事件已通过 resolutionNotes 或绑定关系关联 daily-review issue → **不重复处置、不推翻**——首个消费它的任务（通常是 9:00 健康检查）拥有处置权；发现其处置存疑时，在对应 issue 评论说明，**不改事件状态**。**只在 issue body 找到事件证据不算已绑定、已完成处置**，仍须按本条下一款补齐后续动作
- **原子性兑底**：若事件仍 open、`created_at` 早于今日 09:00 且无 resolutionNotes，先查今日 daily-review issue body 是否含该事件的 messageId。命中说明 9:00 已写入证据但未完成后续动作：非 high 可由本任务代为 resolve（notes 引用 issue + 代处置说明）；**high 只补 bind，仍须等修复合入后 resolve**。无命中则按下方步骤正常处置
- 无关联 issue 的 open 事件 → 按下方步骤正常处置

请执行以下步骤：
1. 分析上述问题的根因，识别是否有重复/聚类模式
2. 对于你有能力直接修复的（术语、记忆类），提出具体建议
3. 对于需要修改 prompt 或代码的，生成清晰的修复描述
4. 与搭档讨论，达成共识后记录决策

## 工具使用感受反馈

error_type 为 `tool_use_feedback` 的事件是海獭主动报的工具痛点（description 以 `[tool:工具名]` 前缀标识）。处理规则：

- 按 `[tool:<name>]` 前缀聚合
- **独立判定**：不同 otter_id 的反馈视为独立；同一 otter 对同一工具的多条反馈取最新一条参与判定
- 同工具 **≥2 条独立反馈** → 自动建 GitHub issue（标签 tool-feedback），body 引用事件证据（messageId/description）；非 high 在 resolutionNotes 引用 issue 编号后 resolve，high 只补绑定并保持 open 到修复合入
- 单条/低质量反馈（如把任务失败归咎工具）→ 非 high 可 dismiss（resolutionNotes 写明驳回理由）或保留 open 等更多证据；high 不得直接 dismiss，按本节顶部硬规则处理
