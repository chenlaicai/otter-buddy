---
id: F20261218hlflt
title: 自愈批量处置拒绝不明确的过滤参数
summary: 在批量处置和归口入口拒绝错拼、跨动作及无效过滤参数，先确认范围再预览或写入。
doc_type: feature
change_type: bugfix
created_at: 2026-12-18
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
tags: [healing, batch, validation]
modules: [src/interface-adapters/agent-runtime/tools/healing-tools.ts, src/frameworks/db/healing/sqlite-healing-event-repository.ts, src/entities/healing/healing-timestamp.ts]
intent:
  problem: 批量入口可能静默忽略查询字段或拼错的过滤条件，使实际预览和写入超出调用者想处理的范围。
  expected_effect: 非法或无范围的请求在仓库与 GitHub 调用前被拒绝；有效请求仅作用于明确筛选的事件，原有安全闸不变。
  verify_by:
    type: behavior_check
---

## 问题与修复

批量处置和查询共用一份工具参数 schema，但旧批量入口只读取自己的字段。于是查询专用的 `errorType` 即使和其他合法条件一起送给批量动作，也会静默消失。旧 `batch_resolve` 还允许没有任何范围条件就处置全部未归口 open 条目（原行为见 F20260825b424）。

在 `manage_healing_events` 的两个批量动作入口校验原始参数，分动作拒绝未知键、另一动作专用键、非法类型/枚举/时间戳及空白过滤值。拒绝优于兼容别名：错误的动作或字段应该暴露，而不是被静默修正。仓库拿不到原始键，因此不在 SQL 层猜调用意图。

- `batch_resolve` 必须给出 `filterErrorType`、`filterRuleId`、`filterBoundIssue` 或日期范围字段之一。默认/显式 `filterStatus: open` 仅限定状态，不能单独界定范围；其他状态也不能单独界定范围。
- `batch_bind` 原门槛不变：类型、规则指纹或严重度至少一项；日期只能附加。GitHub issue 仍必须是 OPEN，合法预览不查外部状态、不写仓库。
- 无效请求在预览和真实执行中都不访问仓库批量入口或 GitHub OPEN 核验。规则不改 query、单条动作、RHI、数据库字段或工具协议。

## 日期窗口契约

- 输入接受显式 `Z` 或 `±HH:MM` 偏移（`-00:00` 表示未知偏移，拒绝）。秒可以省略；带秒时可省略小数或给 1–3 位。不接受无时区、超过毫秒精度、无效日历日或 `24:00`；不会按服务器本地时区补全。
- 仓库共用谓词以整数毫秒进行严格 `<` / `>` 比较：预览、真实写入和高危预检都排除等于边界的行。存量兼容带/不带小数、显式偏移和 SQLite `datetime('now')` 生成的空格分隔 UTC 秒格式；无法可靠解析或精度超限的行对日期窗口不匹配，无日期过滤的行为不变。无需重写存量记录。
- 隔离库通过两个真实工具入口验证 before/after：边界前后各 1 ms、四种同一时点表示、非法行；预览零写入、真实操作仅命中预期行，并验证未归口 high 在窗口内仍拦整批，在边界上不会误拦。拒绝规则在 GitHub OPEN 验证前执行。

## 验收与影响

| 原契约 | 消费者 | 接管或保留 |
| --- | --- | --- |
| 省略筛选时可处置全部未归口 open | 批量清理调用者 | 改为显式范围；用事件类型、规则、归口 issue 或有意选择的日期窗口，再用 dryRun 核对 |
| 查询与批量使用不同类型字段 | 同工具不同动作 | query 保留 `errorType`；批量用 `filterErrorType`，传错会返回修正提示 |
| 未归口 high 全集探测、已归口按 issue 收尾，单批最多 100 条 | 批量处置及续页 | 保留现有高危闸、截断逻辑及 OPEN 验证 |

负面验收：无范围、跨动作字段、拼错字段、无效值均拒绝；隔离库整行快照不变，仓库与 OPEN lookup spy 无调用。正面验收：合法类型筛选预览与写入仅命中目标族，旁族不变；保留已归口 high 收尾、未归口 high 禁止批关、OPEN 查验与分页测试。

`Modification-Class: narrow-fix`：新增校验只附着于既有批量入口，无依赖、配置、迁移、重试或定时任务；没有新增状态或持久化。回滚为 revert，不迁移数据；回滚后无范围调用重新可执行，仍建议调用者继续显式传范围。校验只保证选择器合法并实际参与筛选，不判断操作者选的合法范围是否符合其本意。
