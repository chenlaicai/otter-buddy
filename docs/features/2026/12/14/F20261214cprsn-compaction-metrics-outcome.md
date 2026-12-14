---
id: F20261214cprsn
title: 压缩统计区分触发原因、已提交摘要与失败
summary: 按实际提交的摘要统计压缩成功，并用另一个计数器记录失败；实时生命周期继续用于输出检查和提示。
doc_type: feature
change_type: fix
created_at: 2026-12-14
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
modules:
  - src/frameworks/agent/durable-session.ts
  - src/frameworks/agent/durable-event-stream.ts
  - src/frameworks/metrics/agent-metrics.ts
  - src/interface-adapters/agent-runtime/agent-invoker.ts
  - src/usecases/ports/agent-metrics-port.ts
causal_links:
  from:
    - F20261006obsv
intent:
  problem: 压缩开始、结束和失败事件丢了 SDK 提供的原因，失败或未产生摘要的结束也被算进成功次数，周报不能从指标对账。
  expected_effect: 只对本轮确实写入的新摘要按条目原因计成功一次；失败带 SDK 的触发原因单列，历史快照不重记；暂停和恢复输出检查及失败警告照常。
  verify_by:
    type: behavior_check
---

# 压缩统计区分触发原因、已提交摘要与失败

## 问题与成立条件（#2131）

预注册：若 SDK 有独立的结构化原因与失败信息，而本仓只按实时活动列表从有到无记成功，那么阈值、溢出归因会丢，失败或没有切点的结束会误计。若 SDK 没有提供这些字段，或已按摘要记成功，则不能按此修。

首个复测基线 `4143ac49`。`src/frameworks/agent/durable-session.ts:325–343` 只看列表有无，并把失败再送一个结束事件；`src/interface-adapters/agent-runtime/agent-invoker.ts:896–898` 每个结束都写成功计数。SDK 1.7.0 的 `harness/live.d.ts:57–77` 提供触发原因和任务号；`harness/compaction.js:69–91,389–404` 可在没有切点时结束，真正有摘要才写条目，非阻塞摘要还要等写入获准。基线复测 4 项按预注册失败：原因未透传、提交的条目未报告、单纯结束被计成功且失败序列缺失。失败告警原有断言仍通过。

## 设计取舍

- **生命周期不是结果。** `DurableSession` 持有一份 `DurableLiveEdges` 按原两路送达压缩、重试的阶段变化；压缩开始/结束携带观察到的原因。首次挂观察器时将已有失败当历史，后来发生的失败仍按任务号去重。原暂停/恢复与失败警告不替换。
- **已写入才算成功。** 原文本流读取新条目的路径也读取 SDK 的压缩摘要；复用本轮条目起点和已见条目 ID，通知 `AgentInvoker` 按摘要自带的原因记 `agent_compaction_total`。指标专用事件不映射到前端、不驱动检查恢复。失败走 `agent_compaction_failed_total{reason}`，不贴错误文案或会话 ID 标签；原成功标签形状不变。
- 不从列表消失推断成功，也不把失败伪装成 `aborted`；前者看不到是否写入，后者混淆失败与取消。也不安排扫描全部历史会话的后台回填：成功原因已经在原摘要，历史计数不重释。常规代价是多维护一组有限原因标签。指标仍是观测，不是崩溃后可重放的持久账本。
- 机制识别：变动命中原内部消息载荷和原统计接口。它们只修既有“观察 SDK 行为→计数”链的信号含义，不新增决策者、控制流程、配置、持久字段、后台任务或对外副作用。选择 `narrow-fix`；技术取舍由大獭确认。最简检查：复用 SDK 类型、已有流游标及指标注册器，无新依赖或新观察器。

## 验收

| 场景 | 操作 | 预期 |
| --- | --- | --- |
| 同一视图含历史、阈值与溢出摘要，重复投递 | `vitest run tests/frameworks/agent/durable-compaction-metrics.test.ts` | 历史不重放，阈值与溢出各产生一条成功证据 |
| 真实 SDK 短会话没有压缩切点／摘要失败 | `vitest run tests/frameworks/agent/durable-runtime.test.ts -t '压缩'` | 开始/结束原因仍可读；没有摘要不产生成功；失败带原因且只上报一次 |
| 观察器的初始视图已经带旧失败 | `vitest run tests/frameworks/agent/durable-live-edges.test.ts` | 不重复发旧失败；新失败只发一次并保留触发原因 |
| 导出两种成功、一次失败以及无摘要结束 | `vitest run tests/interface-adapters/agent-invoker-watermark-blindness.test.ts` | 成功的阈值、溢出各 1，失败单列 1，空结束没有样本；已有失败警告仍在 |
| 实际部署后的自然周 | 从部署起取全新自然周，对比成功指标与 durable 条目的原因数，并单独读失败计数 | 对得上再关 #2131；本 PR 不部署、不回填旧数，本项未验 |

回退：撤销本次代码提交会恢复原观测口径、停发失败序列，不改历史数据或压缩策略。回退前后两个版本的统计不可混读。
