---
id: F20270102rnjtz
title: 运行中上下文超出自动交接：轮内工具边界停车 + 统一交接管线换世续跑
summary: 修复长工具循环单轮内上下文越过 handoffThresholdTokens 后漏检、贴窗触发 stopReason=length 被误判为 no_yield 原地重试并中断报错的问题。方案在 pi-durable GenerationTask 的 afterTools 钩子按已提交 usage 与尾量估算检查水位，超线用原生 afterTools task terminate 在本轮工具全部真实完成后干净结束 run；信号经 pi-session-factory / orchestrator 上抛至 agent-invoker（锁已释放），复用 unifiedHandoff 换世并带 continuation 消息递归 invokeConversationInner 续跑；另加 length + 超阈值兜底禁原地 no_yield 重试。不在钩子或持锁 invoke 内执行换世，不改锁语义，不新增 DB 表/字段或配置开关。
change_type: feature
capability_test: "n/a: 纯运行时控制流与锁时序，以可控假模型流 + 真实 pi-durable Harness/SQLite 与 mock unifiedHandoff 的 A 类确定性测试覆盖，不依赖模型采样"
doc_type: feature
tags: [context, handoff, session, watermark, durable, compaction]
modules:
  - src/frameworks/agent/durable-session.ts
  - src/frameworks/agent/pi-session-factory.ts
  - src/interface-adapters/agent-runtime/agent-invoker.ts
  - src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts
  - src/usecases/conversation/agent-turn-orchestrator/types.ts
  - src/usecases/ports/sdk-invoke-port.ts
causal_links:
  from:
    - F20260920uhuc
    - F20260912nlb896
    - F20261027cnsv
    - F20260923hspx
created_at: 2027-01-02
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
intent:
  problem: "单次 invoke 内的长工具循环可连续几十次模型请求不回 invoke 边界，2026-09-20 将水位检查降为 invoke 边界后，轮内越过 handoffThresholdTokens 无人接手；贴窗时模型返回 stopReason=length 被当成 no_yield 原地重试，最终报「模型输出被 token 上限截断」并死等，用户点重试又因新 invoke 命中 invoke 边界水位而立刻交接。"
  expected_effect: "同一 invoke 内工具循环上下文超过该模型 handoffThresholdTokens 时，在当前工具轮自然完成边界自动停车，锁外走统一交接管线换世并无感续跑原任务；不再出现运行中因上下文顶格截断而报错死等、必须搭档手动点重试才交接的场景。"
  verify_by:
    type: behavior_check
---

# 预注册

- **问题**：见 frontmatter `intent.problem`；锚点案例为 2027-01-02 09:21–09:30（北京时间）SDK 实现獭 `39413fd3-e967-4dbb-bdd0-e6511ab38c27` 的 invoke `d3aeec01-9129-40d5-8991-bf66cda9df4f`。
- **预期效果**：运行中上下文越过阈值自动触发统一交接并继续原任务，不弹截断报错、不要求搭档手动点重试；既有手动重启、invoke 边界水位、自重启、熔断交接语义不变。
- **验证方式**：A 类确定性集成测试（可控 assistant `usage` 序列驱动真实 `pi-durable` Harness + 内存/临时 SQLite）+ 真实服务场景复测（同一 invoke 内连续工具调用使 `ctxTokens > handoffThresholdTokens`，观察自动交接与续跑）。

## 背景

搭档原话（意图锚）：

> 「你排查下啥情况，我认为这种场景应该自动交接，而不是变成报错、然后需要我手动来介入」（entry `e45a754b-e213-4410-b947-8c03b7f35adc`，2027-01-02T01:37:43Z）

> 「我记得以前是没有这个报错中断问题的，你分析一下，我理解这种运行过程中，上下文超出，应该是可以自动触发上下文交接的。你重新设计下。」（entry `cf751d35-974f-4320-aecc-2493c1fe56e4`，2027-01-02T01:44:02Z）

本方案「用户想要什么」= 运行过程中上下文超阈值即自动触发上下文交接，不中断成报错、不需人工点重试；「怎么做」= 本文设计的工具轮边界停车 + 锁外统一交接 + 续跑（实现层技术取舍由獭论证，不以搭档指定技术路线为前提）。

### 1. 为什么「以前没有」——9/20 水位检查降级与补偿失效

- **降级动作**：提交 `1d66569b8`（`F20260920uhuc`「压缩=交接」，2026-09-20）把水位检查从 Pi 每轮 LLM 调用边界降为 invoke 轮边界。代码注释自陈「检查密度取舍（反向）：从 Pi 每轮 LLM 调用边界降为 invoke 轮边界，轮内工具循环暴涨可能漏检——补偿 = SDK overflow 兜底」（`src/interface-adapters/agent-runtime/agent-invoker.ts:489-501`）；特性文档 R1 同样写明风险与补偿，并把「可选二期轮内流事件计数」列为后续项（`docs/features/2026/09/20/F20260920uhuc-unify-handoff-compaction.md:173`）。本文即把这一「二期轮内检查」落地，但修正其补偿假设与触发点。
- **事故现场实测（durable session SQLite 与主库/日志交叉核对）**：
  - 模型 `k3.2-flash`：`contextWindow=262144`、`handoffThresholdTokens=240000`（`config/config.yaml:131-137`）。
  - 09:21:40–09:30:38（UTC `01:21:40–01:30:35Z`）单 invoke 内发生 63 次工具调用。assistant entry `#683`（`01:28:53.257Z`）`totalTokens=242,269`（`in=23584, cacheRead=217528, out=1157`），首次越过 24 万阈值；到 `#735`（`01:30:30.259Z`）`totalTokens=257,780`；最终 `#739`（`01:30:35.651Z`）`stopReason="length"`、`totalTokens=258,073`、`input=990, cacheRead=256,875, output=208, tools=0`。
  - 从越过 24 万阈值（01:28:53）到截断（01:30:35）之间隔了 **1 分 42 秒、十余次模型请求**，invoke 边界检查在此期间完全不会执行。

### 2. 根因链（四个环节缺一不可，均附可回溯锚点）

1. **Pi 原生 `thresholdCompaction` 对「单条长工具循环」结构性切不动**：
   - `pi-durable/dist/harness/generation.js:421-431` `thresholdCompaction` 用 `estimateContext` 与 `selectCut` 双重判断；`selectCut` 找不到切点即直接返回 `undefined`（不压缩）。
   - `pi-durable/dist/harness/compaction.js:290-307` `selectCut` 只在 `userTurns(view)` 给出的 `starts`（`role === "user"` 的消息起点，`compaction.js:267-286`）推进 `cut`；当前 pending 用户轮次被整体视为不可分（`boundary = pending`），只允许压缩它之前的「已完成整轮」。
   - 实测该 session DB：`#459` compaction head 之后到 `#739` 之间 **user 消息条目数为 0**（`#460` 仅有 `pi.system`，其后全部归属当前未完成工具轮）。故切点之前没有非 system 贡献，`selectCut` 两种 `tight` 模式均返回 `undefined`。
   - DB 全量 `tasks` 表核对：`kind='pi.compaction'` 仅 3 条（`#96/#458/#816`），`input.reason` 全部为 `"overflow"`，`reason="threshold"` 为 **0 条**。
2. **贴窗时 `maxTokens` 被钳到极小，`length` 不被判为 overflow**：
   - `pi-ai/dist/api/simple-options.js:13-24` `clampMaxTokensToContext` 用字符估算 `input` 与 `margin` 计算剩余输出空间；当估算 `room` 跌破 32768 时，退到 `contextWindow - input - 4096`。在输入约 257.8k 时，wire `maxTokens` 被压到约 200 token 量级——正好解释 `#739` 为什么只生成了 **208** 个输出 token 就 `stopReason="length"`（不是模型写了 32k 输出被截断，而是剩余窗口只够 208 token）。
   - `pi-ai/dist/utils/overflow.js:167-173` `isContextOverflow` Case 3 把 `length` 算 overflow 的条件是 **`usage.output === 0` 且 `input+cacheRead >= 0.99*contextWindow`**。本案 `output=208`，返回 `false`。
   - `pi-durable/dist/harness/generation.js:738-739` `classify` 将 `stopReason === "length"` 与 `"stop"` 一样直接 `answer(...)` 正常收轮；只有 `stopReason === "error" && isContextOverflow(...)` 才走 overflow 压缩（`generation.js:743-761`）。所谓「SDK overflow 兜底」对这种 `length` 形态根本不触发。
   - `pi-ai` 专门定义了 `isRecoverableLength(message, desiredMaxOutput)`（`overflow.js:180-182`，注释明确用于「context-based clamping 后 output 低于预期上限」的 compact-and-retry 场景），但 grep 全仓证实 **pi-durable 与 otter `src/` 均无调用方**。
3. **应用层把截断终答当 `no_yield` 原地重试并判死**：
   - run 以 `stopReason="length"` 且无工具调用结束后，`exit-classifier.ts:93` 归为 `no_yield`；`orchestrator.ts:1079-1086` `handleYieldRetry` 首轮发系统提醒并**在同一已满 session 内重试**（`retryCount: 0 → 1`），再次截断后走 `retry-policy.ts:64` 发出「[系统] 模型输出被 token 上限截断（stopReason=length）…」并终态化 invoke failed。
   - `agent-invoker.ts:688` 把最后 ctxTokens（258,073）写回 `handoffState`（`emitInvokeTick` 亦刷新），但只对**下一次 invoke** 生效。
4. **用户点「重试」所以立刻交接**：HTTP `/api/otters/:id/retry` 发起新 invoke，进入 `agent-invoker.ts:509-540` invoke 边界水位检查，`lastCtxTokens=258,073 > threshold=240,000` → `unifiedHandoff` 换世（`09:34:27.141Z` 收到 POST，15ms 后发交接提示，`09:34:39.923Z` 封存完成，`09:34:40.769Z` 新 invoke 启动）。重试本身没有特殊触发交接，只是它第一次跨过了 invoke 边界。

### 3. 与既有方案/历史否决的关系（先找反对）

- **F20260920uhuc 明确否决「在 Pi 钩子内换 session」**：`F20260920uhuc-...md:189` 理由为「写回语义变交接后，钩子内换 session 是竞态地狱（#896 同构）」；`F20260912nlb896` 实证 `session_before_compact` 在 prompt 中途触发、合成 invoke 再取同一把 per-otter 锁必死锁。**本方案尊重该否决**：钩子（`afterTools`）只请求「本轮结束后终止 run」，绝不调用 `unifiedHandoff`、不重启 session、不取锁；换世发生在 `PiSessionFactory.invoke` 锁已释放之后（与现有 `handleSelfRestartSignal`、`handleCircuitBreakSignal` 同一位置，`agent-invoker.ts:2243-2247`、`2367-2370` 注释已实证该点锁已归还）。
- **F20260923hspx / F20260920uhuc 冻结窗口与锁超时约束**：交接持锁期间排队 waiter 超时为 `HANDOFF_LOCK_WAITER_TIMEOUT_MS = 120_000`（`session-helpers.ts:142-145`），由 `pi-session-factory.ts:1047-1070` `acquireSessionLock` 在 `unifiedHandoff` 内自动开启/复位 `handoffMode`（且 `handoffMode` 下禁 steal）。但叙事合成超时上限为 **`NARRATIVE_SYNTHESIS_TIMEOUT_MS = 300_000`**（`narrative-synthesis-engine.ts:23`，`agent-invoker.ts:1724` 竞态超时默认同为 300s）——即若叙事合成耗时在 120s–300s 之间，**排队锁 waiter 会先超时**（`SessionLockConflictError`）。本次事故 09:13 的 invoke 边界交接已发生过 kimi 合成超时降级机械档案。因此轮内自动交接的默认合成策略必须直面这一锁预算矛盾（见方案设计与未决/拍板项）。
- **F20261027cnsv 锁语义定稿**：per-otter 锁保留为串行一致性防线，不改交接冻结窗口锁语义。本方案不新增锁、不改锁粒度、不改 `handoffMode` 规则。
- **搭档近期治理取向**：反对过度防御与叠硬闸（entry `764224d7-61f3-425e-b53b-17abe0c323d5`「一大堆的过度防御！」、`749da357-e86b-4198-90ba-47f8f2a4151b`「只要有误拦效果的闸都是坏闸」）。故本方案不新增配置开关、不新建一套平行交接管线、不新增 DB 状态字段/表，控制环与计数尽量依附既有 `handoffState` 与参数透传。

## 目标

- **T1**：单 invoke 工具循环内，当上下文超过该模型 `handoffThresholdTokens` 时，在当前工具轮全部真实完成后、下一次模型请求发出前，自动停止当前 run，无需模型主动调用 `yield` 或 `restart_otter`。
- **T2**：停车后在 invoke/session 锁已释放的锁外位置执行 `unifiedHandoff` 统一换世（封存前世档案、清理旧水位、建立新世代），并自动在新世发起续跑 invoke 完成原任务；搭档可见既有交接进度提示，不再先看到 `stopReason=length` 失败报错或需要手动点重试。
- **T3**：兜住残余 `stopReason === 'length'` 且超水位的情形——禁止在同一已满 session 上做 `no_yield` 原地重试，直接转入统一交接续跑路径。
- **T4**：不打断正在执行中的工具（不在工具执行中途为软水位发 `abort()`），不产生孤儿 toolCall/toolResult；已提交的 `yield` 优先于自动交接，绝不吞掉正常交棒。
- **T5**：有界自愈——同一任务陷入「刚换世又立刻超阈值」的失控循环时能被现有熔断/计数机制有界截停并如实告知，不无限换世。

## 非目标

- 不重构 `unifiedHandoff` 内部档案合成算法、原料收集器或锁粒度/锁超时规则（`F20261027cnsv` 边界）。
- 不改变 `handoffThresholdTokens` 数值与各模型水位配置（`config/config.yaml`），不新增配置开关字段。
- 首期不覆盖 room 房间会话（`options.room` / `executionMode: ROOM_EXECUTION_MODE`）、受限外部会话（`externalProfile === 'restricted'`）与麻将入座獭（`mahjongSeatQuery.isSeated`，既有代码已明确「局中水位换世会打穿牌局上下文」，`agent-invoker.ts:353-358`）；这些场景维持原逻辑。
- 不解决「单次模型回答本身超长（未超上下文阈值却因自身 `maxTokens` 输出截断）」的一般性续写问题——仅处理与上下文高水位绑定的 `length`；低水位纯 `length` 维持现状行为，避免扩大行为变更面。
- 不改 `durable-harness-options.ts` 的 Pi `compaction.reserveTokens` 数值（当前 16,384 对应 blocking 线 245,760，高于 240k 应用层交接线，不会抢在 24 万线前触发原地压缩；保留其作为极端残余路径的既有配置，避免无关漂移）。注：Pi overflow（`stopReason="error"` 型）原地压缩若真发生，属既有最后兜底，不在本方案改动。

## 未决问题

1. **轮内自动交接的叙事合成开关（需搭档拍板，见决策简报选项）**：
   - 选项 A（推荐）：轮内自动触发走 `synthesizePast: false`（机械档案秒级换世，含状态清单/近期保留段/文件轨迹等 `unifiedHandoff` 既有机械档案内容），把锁占用与恢复时间压到秒级，彻底避开 120s waiter 超时 vs 300s 合成超时的矛盾；叙事合成留给后续空闲 invoke 边界水位或手动触发。
   - 选项 B：轮内自动触发仍走 `synthesizePast: true` 叙事合成（享受更完整的叙事档案），但需接受合成期间同獭锁排队最长约 2 分钟及以上，且合成超 120s 时排队消息可能撞 `SessionLockConflictError`（若选 B，建议同时把轮内交接的合成预算显式收紧到 ≤60s，超时走既有机械档案降级）。
2. 轮内自动交接触发时，若同獭存在排队未读用户消息，`unifiedHandoff` 换世后的新世首 invoke 未读注入与本次 continuation 消息的顺序是否需特殊编排——初步结论：沿用现有 `unifiedHandoff` 换世 + 新 invoke 入口 `buildDynamicContext` 未读注入机制即可（continuation 作为本次递归 invoke 的 userMessage，未读队列照常注入上下文），实现阶段以集成测试验证「窗口期消息不丢、不重复执行」。

## 方案设计

### 总体时序

```text
[invoke 内 pi-durable run]
  assistant 响应（带 usage）→ 本轮工具真实执行 → 全部 tool result 提交
       │
       ▼
  GenerationTask afterTools 钩子（DurableSession 内）
    计算 projectedCtx；若超 handoffThresholdTokens 且本轮无 yield：
      返回 afterTools task: ContextHandoffStopTask（立即完成 result={terminate:true}）
       │
       ▼
  pi-durable finishToolRound → endToolRound(taskTerminates=true)
    run 正常以 terminate 结束，不再进入下一次 prepare / 不发下一次模型请求
       │
       ▼
  DurableSession.prompt 正常返回 → PiSessionFactory.invoke 的 finally 释放 per-otter 锁
  result 携带 contextHandoff = { ctxTokens, threshold, reason }
       │
       ▼
  orchestrator 主循环（在 tryCompleteInvoke 确认无已提交 yield 后、routeByReason/handleYieldRetry 前）
    检测 contextHandoff 或 (lastStopReason==='length' && ctxTokens>threshold)
      → 跳过 no_yield 重试与 failed 终态化，返回 TurnResult 携上下文交接信号
       │
       ▼
  agent-invoker.invokeConversationInner（与 selfRestart / circuitBreak 同一层级，锁已释放）
    → handleContextHandoffSignal：
        防重入与循环护栏 → unifiedHandoff(trigger='水位')（内部自行 acquireSessionLock 冻结换世）
        → 新世成功后递归 invokeConversationInner({ userMessageContent: 交接续跑提示, retryCount: 0 })
        → withAdditionalDelta 合并前后段 tokenUsage
```

### 1. 检测与干净停车（`src/frameworks/agent/durable-session.ts`）

- **新增内部极简任务 `ContextHandoffStopTask`**（同文件或独立小文件 `durable-context-handoff-stop.ts`）：
  - 用 `pi-durable` 已导出的 `defineTask` 定义（`node_modules/@earendil-works/pi-durable/dist/index.d.ts:26`），`name: "otter.context-handoff-stop", version: 1`，单一 `run` phase 直接 `runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }), context)`。
  - 返回结果严格匹配 `pi-durable` `afterToolsDecision` 白名单校验（`generation.js:890-898`：对象键只能是 `terminate: true`）。
  - 注册进 `otterExtension` 的 `tasks: [ContextHandoffStopTask]`（同文件 `durable-session.ts:130` 已有 `defineExtension({ name: "room-workflow", tasks: [RoomWorkflowTask] })` 先例，任务随 extension 安装进 `this.registry`）。
- **阈值注入与 per-prompt 状态复位**：
  - `DurableSession.updateOptions`（`durable-session.ts:263-268`，每次 `prompt` 前在 `pi-session-factory.ts:1508` 被调用）扩展可选字段 `contextHandoff?: { thresholdTokens: number }`（仅普通会话传入；room/restricted/入座场景传 `undefined`）。
  - `DurableSession` 新增实例字段 `contextHandoffSignal?: { ctxTokens: number; threshold: number; source: 'in-run-watermark' | 'length' }`，在每次 `preparePrompt` 开始时清空（防池化 session 跨 invoke 残留）；`afterTools` 设置一次后幂等。
  - `pi-session-factory.ts` 组装 `AgentRunResult`（`pi-session-factory.ts:1516` 附近）时读取该信号挂到 `result.contextHandoff`（或提供 `consumeContextHandoffSignal()` 读取即清），随结果链路传递。
- **`afterTools` 钩子判定逻辑**（挂在 `durable-session.ts:108` 现有 `hook(GenerationTask, ...)` 内，与 `beforeRequest` 并列）：
  1. 守卫：`options.room` 或本 prompt 未配置 `contextHandoff.thresholdTokens` → 直接返回 `undefined`。
  2. 本轮是否含 `yield`：用 `await api.entry(assistant, context)` 读取已提交 assistant 条目（`HookApi.entry` 签名见 `pi-durable/dist/harness/types.d.ts:1037`，避免依赖 `promptWatch` watch 投递时序），遍历 `entry?.model ?? []` 全部消息（`EntryRecord.model?: readonly Message[]` 可缺省，见 `pi-durable/dist/types.d.ts:446-466`，禁写死 `model[0]`）的 `content`，若存在 `type === "toolCall" && name === "yield"` 的块 → 返回 `undefined`（让模型完成正常交棒，下一 invoke 边界水位自会接管）。
  3. 计算上下文量：
     - 基准：`assistantCtx = contextTokensFromUsage(usage)`（`durable-event-stream.ts:174-176`，`input + output + cacheRead + cacheWrite`，与既有 `session.ctxTokens` 和 `handoffState` 口径完全一致）；
     - 工具输出尾量估算：取 `(await this.conversation.context(context)).messages`（只读投影）计算 `estimateContextTokens`（`pi-ai` 既有工具，内部用最后一条 assistant usage + 其后 `toolResult` 估算增量，见 `pi-ai/dist/utils/estimate.js`），记 `estimatedCtx`；`projectedCtx = Math.max(assistantCtx, estimatedCtx)`。
     - 为什么两者取 max：仅看 assistant usage 会漏掉「assistant 时才 239k、紧接着某个工具返回了 8 万 token 文本」的单轮暴冲；`estimateContextTokens` 的 `chars/3.5` 对中文密集文本可能偏低估，但在阈值距窗口顶还有 2.2 万 token 余量（240k vs 262,144）+ L2 `length` 兜底的双层保护下不构成硬缺口。此处仅为控制流阈值判断，不是计费或安全硬闸。
  4. 若 `projectedCtx > thresholdTokens`：写入 `this.contextHandoffSignal = { ctxTokens: projectedCtx, threshold: thresholdTokens, source: 'in-run-watermark' }`，返回 `{ tasks: [hookTask(ContextHandoffStopTask, { ctxTokens: projectedCtx })] }`（`hookTask` 从 `pi-durable` 导入，`index.d.ts:7`）；否则返回 `undefined`。

> **停车安全性依据**：`pi-durable/dist/harness/generation.js:1061-1077` `finishToolRound` 在所有工具 task 终态后才调用 `afterTools` 钩子并等待其请求的 tasks；`generation.js:1084-1100` `endToolRound` 计算 `terminate = taskTerminates || ...`，为 true 时直接结束 run，**不进入下一 `prepare` 阶段**。因此在整个 `afterTools` 判定点之后到 run 终止之间，不会再发出任何模型请求；即使个别工具结果被 harness 标为 interrupted/blocked 也不影响 `afterTools` task 的 `terminate` 效力（`taskTerminates` 不依赖各工具 `control`）。所有 tool result 均已落库，assistant/toolResult 协议配对完整。

### 2. 信号跨层透传与禁止原地重试

- **端口与类型扩展**（纯运行时类型，不落 DB）：
  - attempt 返回类型（orchestrator 内 `result` 的类型 `InvokeResultShape` / `sdk-invoke-port.ts` 的 `AttemptResult` 及 `pi-session-factory.ts` `AgentRunResult`，实现时对齐它们的继承/别名关系在共同类型源上加一处）增加可选字段 `contextHandoff?: { ctxTokens: number; threshold: number; reason?: string }`。
  - `TurnResult`（`src/usecases/conversation/agent-turn-orchestrator/types.ts:119` 的 `_circuitBreak` 跨层模式旁）增加 `_contextHandoff?: { ctxTokens: number; threshold: number }`；`TurnResult` 若未带 `ctxTokens`/`lastStopReason`，从 attempt `result` 显式透传至 orchestrator 判定处，禁止另造第二套 token 统计。
- **orchestrator 主循环插入点**（`src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts:132-138` 的 `if (reason.kind === 'no_yield')` 块内）：
  - L1 的 terminate 结束与 L2 的 `length` 结束在 `classifyExit` 下均为 `reason.kind === 'no_yield'`（`exit-classifier.ts:93`），因此分支直接放在该块内、`tryCompleteInvoke` 返回空（`if (completedResult) return completedResult;` 之后）与 `user_abort` 重分类之后，位于 `recordFailedAttempt`（`orchestrator.ts:161`）之前：
    - 条件：`reason.kind === 'no_yield'` 且（`result.contextHandoff` 非空，**或**（`result.lastStopReason === 'length'` 且 `result.ctxTokens` 与本次 `driver` 提供的交接阈值 `threshold` 均已知且 `result.ctxTokens > threshold`））。已提交 `yield` 时 `tryCompleteInvoke` 已在上一行返回 completed 结果，绝不走到本分支。
    - **明确收尾序列（全部采用现有 `callbacks`/私有方法，对齐 `handleQueued` `orchestrator.ts:318-336` 的「非 yield 有界收敛」先例，不虚构接口、不留 running）**：
      1. `this.terminalInvokes.add(currentInput.invokeId)`——加入 `orchestrator.ts:44` 既有终态防重入集合，保证后续任何 fail/abort 终态化入口对该 invoke 幂等跳过；
      2. `await callbacks.updateInvokeStatus(currentInput.invokeId, 'completed')`——`types.ts:170` 既有回调（实现 `agent-invoker.ts:864-865` → `send-entry.ts:515`）。invoke 行状态枚举仅 `running | completed | failed | aborted`，此处语义与 `handleQueued`（`orchestrator.ts:321-325` 注释「completed 在此只表示本次等待有界收敛，不代表 yield 或模型已发言」）完全一致；
      3. 账本与模型归属：`if (tokenUsageComplete) await this.persistCompletedTurnTokenUsage(callbacks, currentInput.invokeId, tokenUsageDelta)`（既有私有方法 `orchestrator.ts:287-295` → `callbacks.updateInvokeTokenUsage`）+ `this.recordInvokeModelSafe(callbacks, currentInput.invokeId, result.modelAlias)`（与 `:162` 同款）。**不调用** `recordAttempt(..., outcome: 'success')`（避免把非 yield 的有界收敛伪计为成功 attempt 污染成功率口径）；
      4. 时间线 / SSE：**不发** `turn.complete`、**不发** `callbacks.emitInvokeEnd`，也不写 failed `invoke_end` 条目。理由同 `handleQueued` 注释（`orchestrator.ts:319`「不伪造 turn.complete / invoke_end，防止链误读成一次已完成的 hop」）——防止链/`sse-settle-waiter` 把停车段误读为已完成 hop 提前关流。本 invoke 行的用户可见进度由紧随的 `unifiedHandoff`（`progressEntry: true`）交接系统条目与下一新世 invoke 自己的 `invoke_end`/`turn.complete` 承担；
      5. 返回 `TurnResult`：`{ invokeId: currentInput.invokeId, duration: Date.now() - startTime, tokenUsage: result.tokenUsage, tokenUsageDelta, tokenUsageComplete, _contextHandoff: { ctxTokens, threshold } }`。`executeTurn` 直接返回该对象给 `settleTurn`（`agent-invoker.ts:653` 的 `turnResult`），中间无字段剥离映射。
  - **handleYieldRetry 窄口保险**：`handleYieldRetry`（`orchestrator.ts:1079`）入口若发现 `ctx.result.lastStopReason === 'length'` 且可取得 `ctxTokens > threshold`，同样按上述第 1–5 步收尾并返回 `_contextHandoff`（防未来其他调用路径绕过主路由）。除此一处复用外不新增其他重试拦截点。

### 3. 锁外换世与自动续跑（`src/interface-adapters/agent-runtime/agent-invoker.ts`）

- **信号捕获与消费位置**：直接读取 `settleTurn` 返回的 `turnResult._contextHandoff`（与 `turnResult._circuitBreak` 同款跨层上抛，`types.ts:119` 模式）。消费位置在 `invokeConversationInner` 的 `turn` 回调内、`recoverTurnResult` 返回空之后、`selfRestart` 消费块之后、`lastCtxTokens` 写回与 `return { ...turnResult, messageId: turnResult.invokeId }`（`agent-invoker.ts:678-694`）之前：
  - 若 `turnResult._contextHandoff` 存在，调用 `handleContextHandoffSignal(turnResult._contextHandoff, narrowParams, currentInvokeId)`；返回非空时执行 `return this.withAdditionalDelta(handoffed, turnResult.tokenUsageDelta, turnResult.tokenUsageComplete !== false)`（合并口径与 `agent-invoker.ts:681` 自重启完全一致——内层不提前加前段增量，外层只合并一次，不重复计 token）。
  - 若 `handleContextHandoffSignal` 返回 `null`（护栏/忽略条件不接管），继续往下走完既有 `lastCtxTokens` 写回（`:688-692`，超线 `ctxTokens` 会写回 `handoffState`，后续外部触发的新 invoke 仍走既有 invoke 边界水位），然后正常返回 `turnResult`（该 invoke 行已被 orchestrator 收敛为 `completed`，不残留 running）。
- **`handleContextHandoffSignal` 步骤**：
  1. **不接管条件（排除面 + 护栏触顶）**：命中 `externalProfile` 受限、`roomRoute` 房间路由、麻将入座（`this.mahjongSeatQuery?.isSeated(otterId)`），**或**循环护栏触顶（见第 3 步）时：先通过 `sendEntry`（或既有 `sendSystem` 通道）写一条明确的中文系统提示条目说明不自动交接的具体原因（例如「连续自动交接后上下文仍迅速触顶，已暂停自动重启，请检查任务或手动处理」或「当前会话类型不支持运行中自动交接」），再返回 `null`（invoke 行已是 `completed` 有界收敛，时间线上有明确解释条目，不静默停住、不裸重启、不在牌局/受限会话换世）。
  2. **并发撞车去重（同獭世代已换则不二次换世）**：先读当前最新 session（`manageSession` 既有查询方法）。若其 `id` 已不同于本次 invoke 绑定的 session id（例如手动重启或另一路水位交接刚完成换世），跳过 `unifiedHandoff`，直接用现有新世进入第 5 步续跑（该情形视同已换世，参与第 3 步计数递增）。
  3. **循环护栏（明确口径与跨递归生命周期，`src/interface-adapters/agent-runtime/handoff-support.ts` `HandoffState`）**：
     - 状态形态：在 `HandoffState`（内存态 per-otter 类，`handoff-support.ts:16`）新增私有 `contextAutoHandoffWindows = new Map<string, { count: number; windowStart: number }>()`，配套方法 `getContextAutoHandoffCount(otterId)` / `recordContextAutoHandoff(otterId)`（窗口超 30 分钟时自动滚动重置为新窗口 count=1）/ `clearContextAutoHandoffs(otterId)`。**该 Map 独立于 `consecutiveFailCount`，不被 `noteHandoffOutcome('succeeded')` / `clearHandoffFailures` / `unifiedHandoff` 清零**——`unifiedHandoff` 成功路径只调 `noteHandoffOutcome('succeeded')`（`agent-invoker.ts:1646`），不会误清本护栏计数。
     - 生命周期与跨递归存活：计数存在 `this.handoffState` 实例上，**不放在 `invokeConversationInner` 局部变量里**（递归每次会重建局部变量导致计数永远为 1），跨递归 `invokeConversationInner` 持续累积；仅服务重启时随内存归零（代价已在取舍表 G 项披露）。
     - 判定与递增时机：**当前窗口计数 ≥3 即拦截，递增在每次换世前进行**——进入函数先查 `getContextAutoHandoffCount(otterId)`，若 ≥3（当前 30 分钟窗口内已自动交接 3 次仍未完成一次正常 `yield`）→ 按第 1 步触顶分支处理，不再执行第 4 次换世；若 <3，先调 `recordContextAutoHandoff(otterId)` 把计数 +1，再执行第 4 步换世与第 5 步续跑。即窗口内最多执行 3 次自动换世与 3 次续跑尝试。
     - 清零观测点（复用现有回调，不给 `TurnResult` 加新字段）：`agent-invoker.ts:855` 的 `callbacks.completeYieldedInvoke` 实现由 `(input, name, attempt) => sendEntry.completeYieldedInvoke(input, name, attempt)` 改为先调用 `this.handoffState.clearContextAutoHandoffs(input.otterId)` 再委托原方法。该回调由 `orchestrator.ts:215` `completeRunningAttempt` 在正常 `yield` 完成路径调用，是 `agent-invoker` 层现成的「一次正常 yield 完成」精确观测位。
  4. **执行换世**：`await this.unifiedHandoff(otterId, conversationId, { trigger: '水位', synthesizePast: <按未决问题 1 拍板值，推荐 false>, progressEntry: true })`。
     - 锁安全（经检视核验属实）：invoke 锁包裹 `_invokeInternal` 全程并在 `finally` 释放（`pi-session-factory.ts:1163-1171`），普通会话池锁 key 为 `otterId`（`:543-546`）与 `acquireSessionLock` 的 `session:${otterId}` 同源；`invokeConversationInner` 此处 invoke 已返回，锁已释放。`unifiedHandoff` 入口 `isInProgress` 防重入、内部 `acquireSessionLock` 自动进入 `handoffMode`（120s waiter 超时与禁 steal）、入口即 `clearLastCtxTokens`、完成走 `resetForHandoff` 锁旁路（`agent-invoker.ts:1631-1636`）。不存在自死锁与二次 restart。
     - 失败降级：若 `unifiedHandoff` 抛非锁冲突错误，参照 `handleSelfRestartSignal` 使用 `selfRestartBareFallback`（裸重启保底，`agent-invoker.ts:2306`）保证「能换世就不死在旧世」；若因锁冲突/`inProgress` conflict 失败，不裸重启覆盖他人，查询当前 session 并尝试续跑（若仍无法获得可用新世，则写系统提示说明交接暂未完成并返回 `turnResult`，该 invoke 行已是 `completed` 不残留 running）。
  5. **自动续跑（显式白名单参数构造，禁止 `...params` spread）**：
     - `handleContextHandoffSignal` 的 `params` 形参在签名处**窄化**为 `{ otterId: string; conversationId: string; senderId: string; onSSEEvent?: (event: SSEEvent) => void }`（调用点也显式按该窄类型传值）。续跑递归调用**显式构造参数对象字面量**，不使用 `...params` spread：
       ```ts
       await this.invokeConversationInner({
         otterId,
         conversationId,
         userMessageContent: continuationMessage,
         senderId: narrowParams.senderId,
         onSSEEvent: narrowParams.onSSEEvent,
         retryCount: 0,
         manualRetry: false,
       })
       ```
     - **必须清除/不继承的字段（对照 `InvokeConversationParams` 全字段 `agent-turn-port.ts:29-65` 与 `agent-invoker.ts:469`）**：`triggerMessageId`（防新 invoke 二次绑定同一触发消息导致 `sse-settle-waiter.ts` 精确收敛重复触发）、`batchMaxSeq`（防未读游标二次推进）、`images`（防图片随续跑重发）、`yieldEntryId` 与 `assignmentRole`（防旧链派工键污染新世 invoke 的 yield 投影）、以及 `exactHandoffClaim`、`exactSignalClaim`、`serialYield`、`onYieldCommitted`、`watermarkSelfSummary` 等所有未在白名单内出现的字段一律不传入。`invokeConversationInner` 入口会为本次调用新建独立 invoke 行与新 `invokeId`，与前段已收敛的 invokeId 不冲突。
     - `continuationMessage` 文案：`[系统] 你的上下文已达到交接阈值，系统已自动完成獭生交接并封存前世档案。请阅读新世起始档案与当前工作区状态，从原任务中断的位置继续推进（不要重复已完成的修改或外部副作用）；若任务已完成，请直接 speak 汇报结果并 yield 交棒。`
     - 外层 `unifiedHandoff` 返回的 session 其 `summary` 经 `buildDynamicContext` 自动注入新 invoke（`agent-invoker.ts:547-552` 机制），无需手工把档案正文塞进 continuation 消息。

## 影响范围

- **正常运行中的獭**：超过各自 `handoffThresholdTokens`（如 `k3.2-flash` 为 24 万）后不再继续无检查地冲向窗口顶，而是在工具轮边界换世续跑；响应表现上多一段交接窗口（机械档案预期数秒至十余秒；叙事档案见未决问题 1），时间线多一条「正在重启獭生 / 前世已封存」系统进度条目与一次新 invoke（带上下文交接标记，非失败）。
- **invoke 边界水位检查**（`agent-invoker.ts:509-540`）保留不动，继续覆盖「上一轮结束后已超线、下一轮 invoke 开始前」的场景。
- **手动重启、自重启、熔断交接**：完全不改触发条件；新增分支与它们共用 `unifiedHandoff` 既有 `isInProgress` 防重入与锁互斥。
- **room 房间 / restricted 外部会话 / 麻将入座獭**：显式排除，行为不变。
- **token 统计**：跨换世的前段 token 增量经 `withAdditionalDelta` 累加，与既有自重启/熔断一致。

## 风险与约束

- **R1 换世锁窗口与同獭消息排队**：交接持锁期间其他发往该獭的 invoke 在 per-otter 锁上排队（`handoffMode` 下 waiter 超时 120s）。若选叙事合成且超过 120s，排队 invoke 可能 `SessionLockConflictError`——这是推荐未决问题 1 选机械档案（`synthesizePast: false`）的核心原因。跨獭不受影响（锁粒度 per-otter，`session:${otterId}`）。
- **R2 交接失败/合成失败**：`unifiedHandoff` 内置合成失败/超时降级 `buildMechanicalArchive`（`agent-invoker.ts:1605-1625`），交接本身仍完成；极端换世管线异常走 `selfRestartBareFallback` 保底，不再让用户面对截断报错死等。风险：机械档案相比叙事档案信息浓缩度低，长任务续跑依赖档案中的最近保留段与文件轨迹、openMatters 清单——由既有七段机械供料承担，可在真实长任务中观察续跑质量。
- **R3 刚换世又超阈值的循环**：若初始档案本身巨大或模型持续单次吞入超大工具结果（如反复读取超大文件），理论上可在数轮内反复触线。由「30 分钟窗口内已自动交接满 3 次后再次触线即暂停并写系统提示」的护栏截停，最坏用户代价是看到一条明确暂停提示而非无限换世刷屏。
- **R4 工具轮尾部估算误差**：`estimateContextTokens` 按字符 3.5/token 估算 trailing toolResult，对极密中文可能偏低估。缓解：阈值（24 万）与窗口顶（26.21 万）之间有约 2.2 万 token 缓冲 + L2 `length` 超阈值兜底，不会在漏估一次时直接变成不可恢复的报错。
- **R5 并发用户 steer/消息在停车窗口到达**：工具轮仍在执行的几秒内到达的用户消息走 pi-durable 既有 `whenBusy` 队列；换世后 `resetForHandoff` 与新 invoke 未读注入负责消化，集成测试必须覆盖「停车信号设置后、换世完成前收到新用户消息」不丢消息、不双跑副作用。

## 不兼容更新

无 `[Incompatible]`。不修改公开 API schema、不改 DB schema、不删除事件类型；新增字段均为运行时可选字段。

## 设计取舍

### 机制识别检查清单判定

- 新增配置字段/枚举/开关：否（复用 `handoffThresholdTokens`；`trigger` 复用既有 `'水位'`，不扩枚举）。
- 新增状态生命周期（创建→存活→销毁）：**是**——`DurableSession` per-prompt `contextHandoffSignal`（`preparePrompt` 复位 → 轮内超阈值写入 → prompt 结束读取/消费销毁），以及 `handleContextHandoffSignal` 中轻量内存连续计数（仅内存，服务重启即清零）。
- 新增定时任务/后台进程：否（`ContextHandoffStopTask` 是 pi-durable run 内的瞬时子任务，非后台常驻/定时任务）。
- 新增信号类型/消息格式：**是**——`AgentRunResult.contextHandoff` / `TurnResult._contextHandoff` 运行时跨模块信号，以及 continuation 系统提示文本（仅作为 userMessage 输入新 invoke，不写入新协议条目格式）。
- 新增持久化存储（数据库表/字段/文件）：否。
- 新增决策分支（其结果被记住并在后续影响行为）：是——`contextHandoffSignal` 影响后续是否跳过 `no_yield` 重试并换世（检查清单第 2、7 项已命中）。
- 新增跨模块调用路径：**是**——`DurableSession` → `PiSessionFactory` → `orchestrator` → `agent-invoker` → `unifiedHandoff` → 递归 `invokeConversationInner`。

**结论：命中「涉及净新增机制」**，因此四问、准入三问必答，且执行重对抗门（与步骤 7 对抗审视合并为同一检视獭同一轮）。

### 机制预算四问

- **① 谁需要它**：需要长链路工具执行（单次 invoke 数十次工具调用、上下文快速增长）的所有普通会话獭及其任务发起人（搭档/派工大獭）——避免长任务在无人值守跑到 9 分钟时突然截断死等、需要搭档手动点重试才能继续。非「应该有」式的抽象需求，本案已有真实事故（SDK 实现獭 63 次工具调用后 258,073 token 截断，搭档被迫手动介入）与搭档两次明确原话诉求。
- **② 失败后果**：
  - 不做：用户可感知损害——正在推进的真实任务在上下文接近窗口顶时以「模型输出被 token 上限截断」红字失败中断，后续链路停住直到搭档发现手动点重试；单轮工具越多、任务越重越容易踩中。
  - 做了但出错：若误触发（如阈值传错或尾量估算异常），用户代价是一次非预期的换世（损失旧世工作现场上下文细节，仅剩交接档案），或锁外排队短暂变慢。通过严格绑定 `handoffThresholdTokens` 既有阈值、仅普通会话生效、无阈值不触发来收敛误触发面。
- **③ 后续机制（新状态会出什么错、怎么修）**：
  - per-prompt `contextHandoffSignal` 可能因池化 session 复用而跨 invoke 残留 → `preparePrompt` 开始强制清空，单测覆盖「上一 prompt 触发过交接，下一 prompt 复用同 session 不误触发」。
  - `_contextHandoff` 信号可能因未来重构改动 orchestrator 返回路径而丢失 → 由 `handleYieldRetry` 窄口保险 + 单元测试断言「触发信号时绝不进入 `handleYieldRetry` 重试分支」双重锁定。
  - 内存连续交接计数在服务重启后清零 → 极端情况下重启前未达 3 次的循环计数重新计算，代价有界（重启同时重建 session，不会带着旧循环记忆无限叠加）；30 分钟窗口内正常 `yield` 完成即清零，避免误伤正常多轮大任务。
- **④ 退役条件**：当 pi-durable 原生支持在 `beforeRequest`/工具轮边界以自定义钩子安全执行外部换世（或支持将 `control.handoff` 自定义解析委托给宿主 `unifiedHandoff` 管线），或 Pi 原生 compaction 改为支持跨 pending 用户轮切割且与 otter 档案格式对齐时，`ContextHandoffStopTask` 与 `afterTools` 停车钩子可退役，仅保留 orchestrator 的 `length` 兜底分支。若模型上下文窗口或 `handoffThresholdTokens` 机制整体废弃，本机制随之退役。

### 机制提案准入三问（R8.5）与 P0 负面清单

- **① 决策者变了么**：没有。何时「超过阈值该交接」的阈值仍由 `config/config.yaml` 既有 `handoffThresholdTokens` 决定（产品配置口径未变）；任务完成后 `speak` 什么、`yield` 交给谁仍由獭自己决定；方案是否采纳由搭档拍板。机制只把「原本等到下次 invoke 才发现超线」的信息提前到当前工具轮边界，不改变任何决策归属。
- **② 靠自觉还是靠守卫**：机械绑定——`afterTools` 阈值判断与 `terminate` 是代码条件分支（不靠提示词请模型自己注意上下文）；「有交接信号不走 `no_yield` 原地重试」由 orchestrator 分支与单元测试机械保证。语义层面「换世后续跑是否高质量完成原任务」无法机械判定，显式标注为「半机械+异体审」，不假称全自动托底。
- **③ 深潜成本降了吗**：降。每次自动交接产生与手动/水位一致的 `unifiedHandoff` 世代链（新 session id、旧 session 保留、`summary` 档案可下钻、交接进度系统条目写明触发原因）及结构化 info 日志（`ctxTokens`、`threshold`、`source`、旧/新 session id），搭档可从「为什么在这里换世」直接查到触发时的 token 数与阈值。
- **P0 负面清单核对**：不命中。无自动巡检替人盯、无随机审计、无产出限速替人排优先级、无「同类不用看」自动跳过、无智能预审。本机制是执行环境故障的自动恢复（与既有熔断自愈同类），不是替人做判断决策。

### 取舍对比表

| 取舍 | 决策 | 替代方案 | 理由（正确性 → 根因覆盖 → 用户代价 → 长期维护） |
|---|---|---|---|
| 检查与停车时机 | 工具轮边界 `afterTools` 检查 + `afterTools` task `terminate` | A. 钩子内直接调 `unifiedHandoff`；B. `wrappedAbort`/`abort()` 硬中断；C. 仅 invoke 结束后检查 | A 正是 #896 / F20260912nlb896 与 F20260920uhuc:189 否决的持锁嵌套换世竞态死锁形态；B 在软水位打断正在跑的 `bash`/`edit`/git 写操作，半写文件与孤儿 toolCall 风险转嫁给用户任务；C 漏掉单 invoke 内 63 次工具暴涨（本次事故本体）。`afterTools` terminate 在全部工具真实完成后终止 run，协议配对完整且不发下一次模型请求。 |
| 换世写回管线 | 复用 `unifiedHandoff`（锁外 acquire） | D. 用 pi-durable 原生工具结果 `ToolControl.handoff`（`types.d.ts:147`）或原生 `thresholdCompaction` 原地摘要替换 | 原生 `handoff` 只写 `ResetEntry` 切上下文（`generation.js:1114-1118`），不建 `otter_sessions` 新世代与血缘、不走七段档案/openMatters/未读游标注入，也绕过 otter 交接锁冻结；原生 `thresholdCompaction` 实测切不动单条工具轮（见根因 1），且属被「压缩=交接」取代的原地压缩路线。复用 `unifiedHandoff` 保证手动/水位/自重启/轮内自动四条路径档案格式与世代谱系统一。 |
| 跨层信号携带 | `TurnResult._contextHandoff` 显式上抛 + 锁外消费 | E. 借用 `guardAbortReason`/`abort()` 伪装成 guard_abort 再路由 | 伪装 abort 会把已提交记录写成 aborted/failed 终态、触发 `classifyExit` 守卫分支与失败文案，还要给 guardReason 加枚举分支并误触 `guard bounce` 逻辑；显式 `_contextHandoff` 语义直白、不污染失败台账，且与既有 `_circuitBreak` 模式一致。 |
| `length` 残余处理 | 仅在 `lastStopReason==='length'` 且超阈值时并入 `_contextHandoff`，禁原地重试 | F. 对所有 `length` 一律自动换世；或原样走 `no_yield` 重试 | 对 `length` 一律换世会把「模型单次 maxTokens 输出写满但上下文很空」的正常截断也变成换世（扩大影响面）；维持 `no_yield` 重试则在 258k 满会话上必败（本案实证重试即二次截断）。按「`length` + 超水位」联合条件精准覆盖上下文型截断。 |
| 不新建持久化/配置面 | 不新增 DB 字段/表、不新增配置开关（**省事声明同段自证**） | G. 新增 `context_handoff_state` 表或独立 `inRunHandoffEnabled` 开关与冷却时间字段 | **省掉的是什么、有没有主人**：省掉了跨进程重启持久化冷却计数与新开关测试矩阵，代价是服务重启会清零「30 分钟连续自动交接」内存计数——这个代价由「单次失控循环最多多跑 3 轮」承担，且服务重启本身已中断当前 run，不会因此造成无限空转，用户不会为这份「省事」付出失控代价。反之加表加开关会引入新 schema 迁移与误拦闸（搭档近期明确反对）。改动量小只是附带结果，推荐理由是根因覆盖与避免新增状态出错面。 |

### 决策史与重对抗门记录

- **首轮（合并轮，检视獭-轮内交接方案 / glm-flash，方案 commit `a0e1081f0`）**：
  - **重对抗门结论：`确认治本`**。检视獭确认四问/三问/P0 齐备且非空话，判定本方案是把 9/20（F20260920uhuc）降低的检查密度恢复到轮内工具边界、修复根因链第 3 环（`length` 被误当 `no_yield`），非叠补丁；钩子内不换世、统一走 `unifiedHandoff` 符合「压缩=交接」历史决策。
  - **方案审视总体结论：`request-changes`**（2 严重 + 3 建议）。对抗后未击穿的关键面（检视獭亲自核验属实）：根因链 4 环节全部锚点、afterTools terminate 白名单与工具完成后停车、`DurableSession.prompt` 对 terminate 无 yield 正常 resolve 不抛错、per-otter 锁在 `_invokeInternal` finally 释放无自死锁、orchestrator 插入点可行、`sdk-invoke-port.ts:42,56,64` 已有 `ctxTokens`/`lastStopReason`、`durable-compaction-budget.test.ts` fake SSE + 真实 Harness 测试先例可复用。
  - **逐条处置**（全部采纳并已在正文落实）：
    1. **严重发现 1（续跑递归 `...params` 参数继承污染）→ 采纳修复**：删除「与 `handleSelfRestartSignal` 完全同构（含 spread）」表述；`handleContextHandoffSignal` 的 `params` 窄化为 4 字段，续跑 `invokeConversationInner` 改用显式白名单对象字面量构造，正文逐项列出禁继承字段（`triggerMessageId`/`batchMaxSeq`/`images`/`yieldEntryId`/`assignmentRole` 等）及各自污染机理，并在验证节增加参数白名单断言。
    2. **严重发现 2（invoke 行非失败终态收尾无现成接口）→ 采纳修复**：删除「实现时核对非失败收尾接口」留白；明确采用 `handleQueued`（`orchestrator.ts:318-336`）有界收敛模式：精确插入点（`no_yield` 块内 `tryCompleteInvoke` 之后、`recordFailedAttempt` 之前）+ `terminalInvokes.add` + `callbacks.updateInvokeStatus('completed')` + `persistCompletedTurnTokenUsage`/`recordInvokeModelSafe` + 不发 `turn.complete`/`emitInvokeEnd`（附链误读防护理由）+ 返回含 `_contextHandoff` 的完整 `TurnResult`；不接管分支补写系统提示条目说明原因。
    3. **建议发现 3（`model[0]` 不稳健）→ 采纳**：改为遍历 `entry?.model ?? []` 全部消息。
    4. **建议发现 4（循环护栏与 `unifiedHandoff` 成功路径关系含糊）→ 采纳并写死口径**：计数存 `HandoffState` 独立 Map `contextAutoHandoffWindows`（`noteHandoffOutcome` 不清它）；递增点定为每次自动换世前、递归前（实例 Map 跨递归存活）；清零观测点定为 `agent-invoker.ts:855` `completeYieldedInvoke` 回调；触顶规则统一为「窗口内计数 ≥3 即拦截，故窗口内最多 3 次自动换世」。
    5. **建议发现 5（用例 4 未显式断言投影含本轮 toolResult）→ 采纳**：用例 4 增加对钩子内 `conversation.context` 投影尾部含本轮 toolResult marker 的显式断言。
- **Delta 复核（同一检视獭-轮内交接方案 / glm-flash，复核 `2c3acb974`）**：结论 **`approve`（通过）**。5 条发现逐条核验均已真实落实，新引入锚点全部属实，未发现新严重发现；检视全程只读，worktree 无检视方改动。检视獭收工后已由召唤者解散并核实在场名册。

## 验证

1. **单元/集成测试（A 类确定性，真实 `pi-durable` Harness + 临时目录 SQLite，不起外部模型）**：
   - 用可控 `Models`/`Model` mock stream 按脚本返回 assistant `usage` 序列与工具调用：
     - **用例 1（主场景复现）**：同一 invoke 内连续多轮工具调用，前若干轮 `usage` 对应 ctxTokens 低于阈值（如 235k），某轮超过阈值（242,269 > 240,000），再下一轮 mock 才会返回 `length`——断言：超阈值那一轮的所有工具均真实执行完成、assistant/toolResult 配对完整、**下一次模型请求从未发出**（mock 请求计数断言）、run 以 terminate 正常结束、`DurableSession.prompt` 正常 resolve 不抛错、结果携带 `contextHandoff` 信号。
     - **用例 2（池化复位）**：同一 `DurableSession` 实例第二次 `prompt` 在阈值未设置/低水位下正常跑完，不残留上一 prompt 的 `contextHandoffSignal`。
     - **用例 3（本轮含 yield）**：超阈值轮中工具列表包含 `yield` 时，`afterTools` 返回 `undefined`，run 按既有 `yield` 交棒流程结束，不返回 `contextHandoff` 强制停车。
     - **用例 4（尾量暴冲 + 投影时点显式断言）**：assistant usage 为 239k（未超阈值），紧随的工具结果极大，使 `estimateContextTokens` 估算后 `projectedCtx` 超阈值 → 断言同样在下一模型请求前停车；并额外显式断言：钩子内读取的 `(await this.conversation.context(context)).messages` 尾部确实包含本轮刚提交的 toolResult 条目（用本轮 toolResult 的已知文本长度/marker 断言，防止估算路径静默退化为仅看 assistant usage）。
   - **orchestrator 单元测试**（mock driver/callbacks）：
     - `result.contextHandoff` 存在 → 不进入 `handleYieldRetry`（不发 `no_yield` 系统提醒、不发 `entry.retry`、不终态化 failed），返回 `_contextHandoff` 且 `tokenUsageDelta` 保留。
     - 无 `contextHandoff` 但 `lastStopReason === 'length'` 且 `ctxTokens > threshold` → 同样转入 `_contextHandoff`；而 `lastStopReason === 'length'` 但 `ctxTokens` 低于阈值 → 维持原 `no_yield` 行为（负向对照）。
     - 已提交 `yield` 的结果 → `tryCompleteInvoke` 优先返回 completed，不返回 `_contextHandoff`。
     - **invoke 行收尾断言（对应严重发现 2）**：触发 `_contextHandoff` 时，旧 invoke 行在 DB 中 `status === 'completed'`（非 running、非 failed），`callbacks.updateInvokeTokenUsage` 已以本段 `tokenUsageDelta` 调用，未发出 `turn.complete` SSE 与 `emitInvokeEnd`，未发出 `entry.retry` 或失败 `invoke_end` 条目。
   - **`agent-invoker` 交接信号处理测试**（mock `unifiedHandoff` / `manageSession`）：
     - 正常路径：在 invoke 锁释放后调用 `unifiedHandoff`（断言调用时本 invoke 的 session 锁已释放，`unifiedHandoff` 能经 `acquireSessionLock` 正常获取不死锁），随后用 continuation 消息递归 invoke 且 `retryCount=0`，tokenUsage 合并正确。
     - 并发已换世：若发现当前 session id 已非本次旧 session，跳过 `unifiedHandoff` 直接在新世续跑（不双换世）。
     - 循环护栏：当前 30 分钟窗口内已记录 3 次上下文自动交接后第 4 次触线时，不再调 `unifiedHandoff`、不递归，写暂停系统提示并返回非 running 终态；窗口内正常 `yield`（触发 `completeYieldedInvoke`）后计数清零；`unifiedHandoff` 成功本身不清零该计数。
     - **续跑参数白名单断言（对应严重发现 1）**：外层传入完整含 `triggerMessageId`、`batchMaxSeq`、`images`、`yieldEntryId`、`assignmentRole`、`exactHandoffClaim` 的 params 触发续跑时，断言递归 `invokeConversationInner` 实际收到的参数对象中以上字段全部不存在，仅含 `otterId/conversationId/userMessageContent/senderId/onSSEEvent/retryCount=0/manualRetry=false`。
     - 排除面：`room` / `externalProfile='restricted'` / `isSeated=true` 不触发轮内换世。
2. **真实服务行为验证（alpha 隔离实例 `scripts/alpha.sh`，独立数据根）**：配置低阈值测试模型或使用真实 `k3.2-flash` 构造持续读大文件的工具任务，使单 invoke 工具轮内上下文越过 24 万，观察：无 `stopReason=length` 报错条目、自动出现交接进度条目与新世代、新世首 invoke 自动携带 continuation 继续原任务并 `speak`/`yield`。

## 改动范围（方案预估，实现阶段以 PR diff 为准）

| 文件 | 操作 | 说明 |
|---|---|---|
| `src/frameworks/agent/durable-context-handoff-stop.ts`（或并入 `durable-session.ts`） | 新增（或并入） | `ContextHandoffStopTask`（返回 `{ terminate: true }` 的瞬时任务定义） |
| `src/frameworks/agent/durable-session.ts` | 修改 | `otterExtension` 注册 task；`GenerationTask` hooks 增 `afterTools`；`updateOptions`/`preparePrompt` 管理 per-prompt 阈值与 `contextHandoffSignal`；暴露信号读取方法 |
| `src/frameworks/agent/pi-session-factory.ts` | 修改 | 传入 `contextHandoff` 阈值（非 room / 非 restricted / 非入座）与读取结果挂到 `AgentRunResult.contextHandoff`；类型声明扩展 |
| `src/usecases/ports/sdk-invoke-port.ts` | 修改（视类型定义归属） | 返回类型增加可选 `contextHandoff` 字段（若 `AgentRunResult` 定义在 pi-session-factory 且端口已引用则无需重复改） |
| `src/usecases/conversation/agent-turn-orchestrator/types.ts` | 修改 | `TurnResult` 增加 `_contextHandoff?`（及所需 `ctxTokens`/`threshold` 透传类型核对） |
| `src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts` | 修改 | 主循环在 `tryCompleteInvoke` 后、`routeByReason`/`handleYieldRetry` 前识别上下文交接信号并返回非失败 `_contextHandoff`；`handleYieldRetry` 窄口防重保险；正常结算本 invoke token 用量与非失败 invoke 状态 |
| `src/interface-adapters/agent-runtime/agent-invoker.ts` | 修改 | `invokeConversationInner` 消费 `_contextHandoff`（`recoverTurnResult` 之后/自重启同级）：并发已换世去重、循环护栏、`unifiedHandoff`（失败裸重启保底）、continuation 递归续跑与 `withAdditionalDelta` |
| `src/interface-adapters/agent-runtime/handoff-support.ts`（`HandoffState`） | 修改（仅内存态） | 承载 `contextAutoHandoffWindows` 窗口计数 Map 及记录/查询/清零方法（独立于 `consecutiveFailCount`，不被 `noteHandoffOutcome` 清掉；无 DB）；`agent-invoker.ts:855` `completeYieldedInvoke` 回调内调用清零 |
| 测试：`tests/frameworks/agent/...`、`tests/usecases/conversation/...`、`tests/interface-adapters/...` | 新增/修改 | 上述验证节 1 的全部确定性测试用例 |
