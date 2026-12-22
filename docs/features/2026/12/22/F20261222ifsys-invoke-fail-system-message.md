---
id: F20261222ifsys
title: invoke 失败终态说明改走系统消息通道
summary: invoke 失败终态的死因说明（no_yield 耗尽、API 错误、熔断降级等）不再作为 invoke_end 条目 body 挂在獭名下，改经 sendSystem 以系统消息呈现；invoke_end body 置空回退既有兜底文案。
change_type: fix
created_at: 2026-12-22
created_in_conversation: 22384d0b-d5c6-4601-83c8-2531994f022f
intent:
  problem: "invoke 失败终态说明以 invoke_end body 落账，UI 挂在獭的回合尾部——语义是系统消息、呈现却像獭的发言，前缀「[系统]」与獭归属打架，搭档观感困惑（2026-12-22 搭档原话：「这就不是海獭的发言啊，这是系统消息，那就应该是系统的」）。"
  expected_effect: "失败说明以 entry_type=system 条目出现在对话流（系统样式居中渲染），invoke_end 条目显示兜底状态文案（failed=「🦦 xx行动失败」）；对话流里不再出现挂獭名下的 [系统] 死因气泡。"
  verify_by:
    type: behavior_check
---

## 问题与边界

`createInvokeEndEntry(..., 'failed', failBody)` 把失败说明写进 invoke_end 条目 body，前端 `centeredEntryText` 有 body 直接渲染 body——失败气泡以獭的状态条形态出现在该獭回合尾部。搭档拍板：失败终态说明是系统消息，应走系统消息通道。

边界：只改 failed 类终态（no_yield 耗尽、API 错误、熔断/degenerate、房间交棒未确认）。aborted（用户中断）路径不动——中断原因挂獭名下语义成立（是獭的回合被叫停，不是系统故障说明）。成功 completed 不动。

## 设计取舍

修法决策树①（既有机制语义内修），Modification-Class: narrow-fix。机制识别检查点：新配置项？无。新持久化状态？无。新信号/通知通道？无（sendSystem 是既有通道，自动重试提醒、熔断告警、守卫回发均已在用）。新存储/台账？无。判定：全部未命中，不触发机制预算四问。

四处失败写入点统一改造（`orchestrator.ts`）：`finalizeInvokeFailed`（熔断/degenerate）、`finalizeInvokeFailedWithTsp`（no_yield 耗尽/超限/守卫终态）、`finalizeErrorEnd`（异常兜底）、`settleRoomUserEndUnconfirmed`（交棒未确认）——invoke_end body 传空串，failBody 经 `callbacks.sendSystem` 写入对话流。sendSystem 失败经 `logger.warn` 留痕、不放弃终态落库（通知性 IO）。

SSE 实时通道同步改造：`entry.failed` 事件（唯一发射点 orchestrator.ts no_yield 终态段）的 body 同样置空——前端实时处理器用该 body 构造 st=otter 的占位消息，不置空会在实时页面重新投影出挂獭名下的死因气泡（首轮检视发现 1 实证）；body 置空后前端回退「[未完成]」占位（重试按钮数据源不受影响），死因由随后的系统消息呈现。

空 body 的回退行为是既有机制：`makeInvokeEndEntry`（invoke-end-entry.ts:11）对空 body 兜底「🦦 xx行动失败」，前端 `centeredEntryText` 空 content 回退状态文案——无需前端改动。重试按钮数据源是 `metadata.invokeStatus`（非 body），不受影响。SSE 实时路径 `endBody` 传空，invoke-tracker 回退「先休息一下」类文案。

旧设计注释「invoke_end 是唯一的公开终态，不另发系统通知」（orchestrator.ts aborted 段）管辖的是 aborted 路径，本次不改，注释保留有效。

**最简实现检查**：不改前端、不新增渲染规则、不迁移历史数据（历史失败气泡保持原样，只改新产生条目）。已在既有通道与既有回退机制上完成，无更简做法。

## Acceptance Test

| 场景 | 操作 | 预期结果 |
|---|---|---|
| no_yield 耗尽（有工具调用） | 跑 toolcall-count-fallback 测试 | 死因文案进 sendSystem（systemBodies），invoke_end body 为空串 |
| SSE 实时载荷 | 同上 | entry.failed 事件 body 为空，前端不再投影獭名死因气泡 |
| no_yield 耗尽（零工具调用） | 同上 | 「重试后仍未调用 yield 工具」文案进 systemBodies，invoke_end body 空 |
| API 异常终态 | 跑 agent-invoker.test.ts api_error 用例 | invoke_end body 空，「API exploded」进 systemBodies |
| 截断死因 | 跑 watermark-blindness 断点3 | 截断文案进 systemBodies，invoke_end body 空 |
| 守卫 bounce 高危降级 | 跑 agent-invoker-guard-bounce GB-6e | 「请求人工核实」进 systemBodies，invoke_end body 空 |
| 房间派发 busy / model_error | 跑 room-dispatch-integration | invoke_end body 兜底「行动失败」，busy/model_error 文案落 system 条目 |
| 全量回归 | `npx vitest run tests/interface-adapters/ tests/usecases/conversation/ tests/bootstrap/` | 170 文件 2020 测试通过 |

## 失败用例证据（bugfix）

修复前：4 个测试文件 6 处断言绑定「invoke_end body 含死因文案」，改通道后按新语义同步断言（文案进 systemBodies/entries system 行 + invoke_end body 空或兜底文案）。修复后上述验收场景全部通过；与改动无关的 frameworks/agent、scripts、app 层测试在 worktree（node_modules 软链主仓、SDK 版本错位）环境性失败，主仓基线核实非本次引入，以 CI 干净环境为准。

## 负面向验收

本次变更破坏的旧契约：**invoke_end 条目的 body 不再承载 failed 死因说明**——依赖该位置的消费者：①前端渲染（回退兜底文案，预期内）；②重试按钮（数据源是 metadata.invokeStatus，不受影响）；③排查统计（死因改查 entry_type=system 条目，今天排查用的 SQL 模式需同步调整）。无绕过既有保护：终态落库、TSP 回传、台账记录全部保持。

## 回滚

revert 本 PR 对应提交即可，无数据迁移；新产生的空 body invoke_end 条目在旧代码下同样回退兜底文案，双向兼容。
