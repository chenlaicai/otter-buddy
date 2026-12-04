---
id: F20261204duacc
title: 恢复 Durable 回合用量落账与读者口径
summary: 修复 Durable 成功回合不传 delta、异常复用旧统计、指标二次差分及均值混读历史口径；完整新回合以既有 metadata 原子标记语义，无样本均值显式缺失。
change_type: fix
created_at: 2026-12-04
created_in_conversation: cf698fdc-2cfd-46d1-9afa-d6631e8cef31
from: [F20261125turna, F20261026ctbg]
tags: [tokens, durable-session, invokes, metrics, health]
modules:
  - src/frameworks/agent/durable-session.ts
  - src/frameworks/agent/pi-session-factory.ts
  - src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts
  - src/frameworks/metrics/agent-metrics.ts
  - src/usecases/health/invoke-stats-collector.ts
  - src/usecases/health/cost-output-rows.ts
  - src/usecases/health/usage-model-breakdown.ts
  - src/frameworks/db/conversation/sqlite-invoke-repository.ts
  - src/frameworks/db/health/sqlite-work-ledger-repository.ts
  - src/interface-adapters/agent-runtime/agent-invoker.ts
  - src/usecases/conversation/dispatch-chain-engine.ts
  - web/src/pages/health/index.tsx
intent:
  problem: "Durable 成功结果只有 tokenUsage，orchestrator 只落 tokenUsageDelta，正常回合四列持续为空；异常还可能复用上一轮统计，Prometheus 与单次问答均值仍按累计快照差分。"
  expected_effect: "每个 Durable attempt 返回真实四分量或未知；完整成功回合原子落整回合增量及语义标记，缺口不伪造，指标直接记当次增量，均值只比较同口径新行且缺样本显示缺失。"
  verify_by:
    type: behavior_check
    rollback: "revert 本特性提交即恢复旧读写逻辑；无 schema 迁移、无历史数据改写。"
    risk_note: "未标记历史行仍保持混合语义，不参与新均值；失败终态持久化不在本特性范围。"
capability_test: "n/a: 纯 A 类确定性计量与持久化行为，以隔离 fixture、真实 SQLite 和 Prometheus 文本验证，不触发模型。"
---

## 背景与核实

F20261125turna 已把 `invokes` 四列定义为完整成功回合的增量总和，但 Durable 成功出口只构造 `tokenUsage`。orchestrator 因收不到 `tokenUsageDelta` 而不落账；12 月只读聚合复证正常完成行大面积缺失。Durable 的 `invocationTokens` 又只在成功测量后更新，异常出口可能把首轮未知报成零，或把上一轮增量重复上报。

既有测试在 orchestrator 上游人为注入 delta，没有覆盖 factory → orchestrator → repository 的接缝。Prometheus 与单次问答均值仍假定输入是 session 累计快照，和 Durable 实际语义冲突。

## 设计取舍（实现前）

### 模块、接口与数据契约

- **测量生产者**：`DurableSession` 每次 prompt 开始时将本次统计置为未知；只有 before/after 统计成功后才构造四分量对象。真实测得零仍是有数据，异常未完成测量则是 `undefined`。
- **成功出口**：仅在 Durable 调用点把已证明为 attempt 增量的 `session.tokenUsage` 同时投到 `tokenUsageDelta`；通用 `buildResult` 不做复制，避免把其他 session 累计快照冒充增量。
- **整回合**：orchestrator 累加已知四分量，并以现有结果类型上的窄布尔标记记录是否所有 attempt 都有统计。部分重试/恢复保留“已知和 + 缺口”；只有完整成功回合写 DB，部分和不得冒充完整总量。链观测继续使用已知和并上报缺口。
- **原子落账**：repository 在同一条 UPDATE 写四列与 `metadata.tokenUsageSemantics="turn_delta_v1"`，使用 SQLite `json_set` 合并，保留 trace/model 等已有键。无新表、字段、worker 或配置。
- **读者**：Prometheus 直接消费每 attempt 四分量 delta，不再维护 otter 快照；单次问答均值只对带语义标记的新行直接求均值。调用数、工具数和耗时仍覆盖全部 invoke；未标记旧值不与新均值混算。token 均值快照也带同一语义标记，无样本时不写该行，API/UI 显示「—」而非 0；旧快照原样保留但不被新读者误用。
- **UI/SSE**：Session 弹窗读 DB 整回合值；实时 SSE 的末 attempt 诊断快照没有被右栏组件渲染，保持原契约不改。

### 备选与否决理由

| 方案 | 取舍 |
|---|---|
| 通用 `buildResult` 把 `tokenUsage` 复制为 delta | 否决。旧路径的累计快照会被错误当成增量。 |
| 按 PR 合并时间或数据突变日切历史 | 否决。没有可靠部署分界，会把旧快照与新增量混算。 |
| 全部历史行直接求均值 | 否决。会重写旧历史展示并把不同语义当同口径。 |
| 部分回合也把已知和写成完整总量 | 否决。会隐藏 attempt 缺口；DB 只写完整总量，链保留已知和与 gap。 |
| 本 PR 开始给失败终态写四列 | 否决。F20261125turna 明确留作后续，本特性不夹带终态策略变化。 |
| 改 SSE tokenUsage 为整回合 | 否决。保留末 attempt 诊断语义；当前没有该值驱动的用户可见组件，无需协议变化。 |

### 机制识别

- 不新增配置、状态生命周期、定时任务、外部信号类型或消息格式、数据库表/字段/文件。
- 命中「持久化值影响后续读取分支」与「既有模块间语义衔接」：metadata 标记只是既有数值含义的原子证据，均值读者沿用现有查询链；没有新的决策者、存储机制、任务或运行时协议，属于既有计量契约内补缺（`narrow-fix`），不是净新增机制。

## Acceptance Test

| 场景 | 操作 | 预期结果 |
|---|---|---|
| Durable 成功接缝 | factory 返回四分量，经 orchestrator 落真实 SQLite | 四列与语义标记同写，trace/model 保留，预算和工作账本读到整回合量 |
| 等值与缓存 | 两 attempt 含等值 input/output 及 cache 四分量 | 每分量各计一次，不被二次差分归零 |
| 首轮/后续异常 | 首次未测量失败；成功 A 后下一次测量前失败 | 首轮为未知而非真实零；后续异常不带 A，不重复计数 |
| 真实零 | before/after 成功且差值为零 | 返回已知零，不标 telemetry gap |
| 部分重试/恢复 | unknown→B、A→unknown、跨恢复一段未知 | 已知和保留且 gap 不丢；DB 不把部分和当完整总量 |
| Prometheus | 连续相等或递增 attempt delta | counter 直接累加实际增量；失败 attempt 的有效 delta 同样入账 |
| 单次问答均值 | 有标记新行与无标记旧行混合 | 只对新行直接求均值；无新样本时均值快照省略，API/UI 显示「—」 |
| 历史边界 | 旧快照行不修改，失败终态保持原策略 | 无全库回写、无日期推断、无失败终态新写账 |

## Verification

### 失败用例证据（bugfix）

- 首次目标套件（2026-12-03 19:53:44）共 18 红：16 个目标断言命中成功 delta 缺失、异常串账、部分和缺口、二次差分、历史混算、null 被写成 0 与 cache-only 误报；另 1 个既有 SIGKILL fixture 缺 `dist`，1 个新接缝测试漏 mock 配置，均未算作产品根因证据。
- 修正接缝测试装配后，临时仅撤掉 `pi-session-factory` 成功出口的 `tokenUsageDelta` 赋值，同一 SQLite 断言于 20:01:01 明确复红：四列实际均为 `null`，metadata 只有 trace/model、无语义标记；随后恢复同一行实现。
- 修复后目标套件 12 文件 92 测试全绿（19:58:05）；Durable 异常生命周期/真实零/重试测量 8 测试全绿（20:00:12）；`tsc --noEmit` 与变更文件 ESLint 通过（20:00）。
- 完整 `npm test -- --disable-console-intercept`：562 文件、7268 测试全绿（20:03:17，含 SIGKILL fixture）；`npm run build` 与 connector 两次 closure/package 检查通过。`lint:docs`、`lint:intent`（本期文档 1/1 intent+verify_by）和 `lint:schema` 通过。

### 最简实现检查

复用现有结果字段、metadata JSON、SQLite UPDATE 与现有报表链；未新增计量表、配置、worker、迁移或运行时协议。通用 `buildResult` 保持原义，只有 Durable 成功出口传增量；失败终态写账策略未扩大，历史数据未回写。
