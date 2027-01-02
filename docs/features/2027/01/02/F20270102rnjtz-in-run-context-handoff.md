---
id: F20270102rnjtz
title: 运行中上下文超阈值自动交接：工具轮边界触发统一世代交接
summary: 海獭底层模型上下文到阈值即换一个新世代继续跑，本就该只有这一条统一规则。本方案不新增第二种交接机制、不新增会话类型例外，而是把现有 invoke 边界水位交接的同一条判定规则恢复到工具轮边界：在 pi-durable afterTools 钩子按已提交 usage 与尾量估算检查 handoffThresholdTokens，超线用原生 terminate 让当前工具轮全部完成后干净停车；invoke 锁释放后调用统一入口 unifiedHandoff（交接冻结锁对齐当前上下文实际使用的池锁 key，私聊与房间同源），再带白名单 continuation 提示递归 invokeConversationInner 在新世代续跑。另加贴窗 length 超阈值禁止原地 no_yield 重试兜底。不新增 DB 表/字段与配置开关。
change_type: feature
capability_test: "n/a: 运行时控制流与锁时序，以可控假模型流 + 真实 pi-durable Harness/SQLite 与 mock unifiedHandoff 的 A 类确定性测试覆盖，不依赖模型采样"
doc_type: feature
tags: [context, handoff, session, watermark, durable]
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
created_at: 2027-01-02
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
intent:
  problem: "海獭底层 PI AGENT 上下文到阈值换新世代只有一套设计（unifiedHandoff），但 9/20 后水位检查只挂在 invoke 结束边界，单 invoke 长工具循环超阈值无人换世；贴窗 length 截断又被当成 no_yield 在旧满 session 原地重试报错，逼搭档手动点重试（新 invoke 碰巧命中 invoke 边界水位才换世）。"
  expected_effect: "所有参与私人世代交接的会话（普通私聊与房间会话同一规则），在轮内工具循环上下文超过 handoffThresholdTokens 时自动停车、走同一个 unifiedHandoff 换新世代并无感续跑原任务；贴顶 length 超阈值同样直接换世，不再原地重试报错。"
  verify_by:
    type: behavior_check
---

# 预注册

- **问题**：见 frontmatter `intent.problem`；事故锚点为 2027-01-02 09:21–09:30 SDK 实现獭 `39413fd3-e967-4dbb-bdd0-e6511ab38c27` 的 invoke `d3aeec01-9129-40d5-8991-bf66cda9df4f`。
- **预期效果**：到阈值即换世，不需要搭档手动点重试；与现有 invoke 边界水位交接同一阈值、同一换世管线、同一会话覆盖范围。
- **验证方式**：A 类确定性测试（可控 usage 驱动真实 `pi-durable` Harness）+ alpha 隔离实例真实长工具任务复测。

## 背景

搭档意图锚（原话）：

> 「我理解，世代交接就是世代交接啊，就是海獭底层PI AGENT上下文到阈值然后新换一个世代的处理啊。」（2027-01-02 10:29）
>
> 「你排查下啥情况，我认为这种场景应该自动交接，而不是变成报错、然后需要我手动来介入」（entry `e45a754b-e213-4410-b947-8c03b7f35adc`）

本方案核心原则：**世代交接只有一套。** 现有 invoke 边界水位交接的触发条件就是「非外部受限档（`!externalProfile`）且 `ctxTokens > handoffThresholdTokens`」（`src/interface-adapters/agent-runtime/agent-invoker.ts:509-516`），写回入口就是 `unifiedHandoff`。本方案**不发明新触发规则、不发明第二种交接、不加会话类型排除分支**（不另加麻将排除——入座獭在 `invokeConversation` 入口 `:369` 已被 `blockSeatedInvoke` 拦截进不来；外部受限档沿用现有 `!externalProfile` 这一既有边界，不在私人世代体系内）。

### 1. 为什么以前没有这个问题（根因链，均经代码与现场 DB 核实）

1. **9/20 把检查密度降到 invoke 边界，补偿假设错误**：提交 `1d66569b8`（`F20260920uhuc`）将水位检查从 Pi 每轮 LLM 调用边界降为 invoke 轮边界（`agent-invoker.ts:489-501` 注释自认「轮内工具循环暴涨可能漏检——补偿 = SDK overflow 兜底」），文档自留的二期轮内检查未做（`F20260920uhuc-unify-handoff-compaction.md:173`）。事故 invoke 跑了 63 次工具调用：`01:28:53Z` entry `#683` `totalTokens=242,269` 已越过阈值 240,000（`k3.2-flash` `contextWindow=262144, handoffThresholdTokens=240000`，`config/config.yaml:131-137`），此后 **1 分 42 秒、十余次模型请求**无检查，涨到 `#739`（`01:30:35Z`）`totalTokens=258,073`。
2. **Pi 补偿兜不住两种形态**：
   - `thresholdCompaction`（`pi-durable/dist/harness/generation.js:421-431`）依赖 `selectCut`（`compaction.js:290-307`），只切「已完成用户轮起点」，切不动当前未闭合工具轮。事故库 `#459` compaction head 到 `#739` 间 user 消息为 0，全库 `pi.compaction` 任务 3 条（`#96/#458/#816`）全为 `reason="overflow"`，`threshold` 为 **0 次**。
   - 贴窗时 `pi-ai` `clampMaxTokensToContext`（`simple-options.js:13-24`）把 wire `maxTokens` 压到约 200，模型只生成 **208** token 即返回 `stopReason="length"`（`#739` `output=208`）。`isContextOverflow` Case 3 要求 `output === 0`（`overflow.js:167-173`）判 false；pi-durable `classify`（`generation.js:738-739`）把 `length` 当正常终答收轮，不进 overflow 抢救。`pi-ai` 的 `isRecoverableLength`（`overflow.js:180-182`）在 pi-durable 与 otter `src/` 零调用。
3. **应用层把截断当 `no_yield` 在满 session 原地重试**：`exit-classifier.ts:93` 归 `no_yield` → `orchestrator.ts:1079` `handleYieldRetry` 在同一已满 session 重试 1 次 → 再失败由 `retry-policy.ts:64` 发「模型输出被 token 上限截断」并判 failed。搭档随后点 HTTP `/retry` 开新 invoke，进门命中 invoke 边界水位（`lastCtxTokens=258,073 > 240,000`）→ 15ms 触发 `unifiedHandoff` 换世（09:34:27–09:34:40 时间线已核实）。
4. **统一换世在房间场景的锁 key 错位（本次一并修掉的真实缺陷）**：普通 invoke 池锁为 `session:${otterId}`，房间 invoke 池锁为 `session:room:${conversationId}:${otterId}`（`pi-session-factory.ts:544` poolKey + `:1155` `session:${poolKey}` 加锁）。但 `unifiedHandoff` 的交接冻结锁 `acquireSessionLock(otterId)` 写死拿 `session:${otterId}`（`pi-session-factory.ts:1048`）。房间场景调统一换世时锁不住该房间池。而房间世代绑定本身设计是通的：每次进房实时读 `otter_sessions` active 世代（`pi-session-factory.ts:1876-1886` `currentGeneration`），`isCurrent()` 校验房间对话绑定世代是否等于 active 世代（`room-runtime.ts:118-125`）；换世后旧世代房间上下文自动失效封存，新世代以新标签在 `room.sqlite` 重开对话（`room-session-binding.ts:20-45`），并经 `buildDynamicContext` 的 `ctx.sessionSummary = session.summary`（`agent-invoker.ts:1227, 1276`）在新首轮 prompt 注入档案。**因此房间与私聊可以直接共用同一个 `unifiedHandoff`，只需把交接冻结锁对齐到当前上下文实际池锁。**

### 2. 历史教训约束

- 不在钩子或持锁 invoke 内执行换世（`F20260920uhuc:189` 否决钩子内换 session；`F20260912nlb896` 实证 `session_before_compact` 中途嵌套取锁死锁）。本方案钩子只请求停车，换世在 invoke 返回、锁已释放后执行。
- 不改 per-otter 世代锁语义与 `handoffMode`（`F20261027cnsv`）；只让 `unifiedHandoff` 的冻结锁 key 与当前上下文实际池锁 key 对齐。
- 不叠多余防御闸（搭档近期原话「一大堆的过度防御！」）：不加配置开关、不加 DB 表、不为未启用会话类型造平行流程。

## 目标

- **T1**：非外部受限会话在单 invoke 工具循环内 `ctxTokens > handoffThresholdTokens` 时，当前工具轮全部完成后、下一次模型请求发出前自动停车（`terminate`），不打断执行中的工具、不产生残缺 toolCall/toolResult，本轮已含 `yield` 时不拦截正常交棒。
- **T2**：停车后或贴窗 `length` 超阈值后，锁外统一走 `unifiedHandoff(otterId)` 换世（私聊与房间共用同一入口，交接冻结锁与当前上下文实际池锁同源），并自动以 continuation 提示在新世代续跑原任务。全程不出现 `no_yield` 原地重试、不弹「输出被截断」失败报错、不留下 `running` 状态的 invoke。
- **T3**：异常循环有界——同一獭 30 分钟窗口内连续自动换世最多 3 次仍未正常 `yield` 完成时，停止自动交接并写明确系统提示说明原因。

## 非目标

- 不改外部受限档（`externalProfile === 'restricted'`）的安全隔离设计——它按 11/19 `F20261119extsg` 既定规则本就不参与私人世代换世（与现有 `:509` invoke 边界水位 `!externalProfile` 口径完全一致）。本机制覆盖范围与现有 invoke 边界水位一致，不新增其他会话类型排除。
- 不改各模型 `handoffThresholdTokens` 配置数值、`unifiedHandoff` 档案算法与 `otter_sessions` 世代账本结构、锁超时规则（`HANDOFF_LOCK_WAITER_TIMEOUT_MS = 120_000` 不变）。不新增配置开关、不新增 DB 表或字段。
- 不处理「上下文低于阈值但单次模型输出达到自身 maxTokens」的一般 `length` 截断（维持原逻辑）。

## 未决问题

- **换世摘要策略（呈拍板卡片二选一，默认推荐 A）**：
  - A（推荐）：轮内自动交接走 `synthesizePast: false` 机械档案秒级换世。原因：`HANDOFF_LOCK_WAITER_TIMEOUT_MS` 为 120s（`session-helpers.ts:145`），而叙事合成超时 `NARRATIVE_SYNTHESIS_TIMEOUT_MS` 为 300s（`narrative-synthesis-engine.ts:23`，`agent-invoker.ts:1724` 竞态默认同为 300s）——若叙事合成超过 120s，交接持锁期间排队的 invoke 会先撞锁 waiter 超时；机械档案秒级完成可避开这一锁预算矛盾，且本次事故 09:13 的叙事合成已发生过超时降级机械档案。
  - B：轮内自动交接走 `synthesizePast: true` 叙事档案，同时将轮内交接合成预算显式收紧到 ≤60s（超时走既有 `buildMechanicalArchive` 降级），避免撞上 120s 锁 waiter 超时。

## 方案设计

一条主线，四个改动块：

### 1. 工具轮边界检测与干净停车（`src/frameworks/agent/durable-session.ts`）

- 新增极简任务 `ContextHandoffStopTask`（放 `durable-session.ts` 或同目录小文件）：用 `pi-durable` 导出的 `defineTask` 定义（`index.d.ts:26`），`name: "otter.context-handoff-stop", version: 1`，唯一 phase 立即 `runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }), context)`（匹配 `afterToolsDecision` 白名单 `generation.js:890-898`），注册进 `otterExtension` 的 `tasks` 数组（同文件 `:130` 已有 `RoomWorkflowTask` 注册先例）。
- 阈值注入与状态复位：`DurableSession.updateOptions`（`:266`）增加可选参数 `contextHandoffThresholdTokens?: number`；`pi-session-factory` 在每次 `session.updateOptions`（`pi-session-factory.ts:1510`）时，仅按 `options?.externalProfile !== 'restricted'`（与现有 invoke 边界水位 `:509` 同一条口径，房间会话也满足）注入 `ctxWindowProvider.getOtterHandoffThresholdTokens(otterId)`，否则注入 `undefined`。`DurableSession` 内部不判断会话类型。`DurableSession` 在每次 `preparePrompt`（`durable-session.ts:280`）开始清空 `contextHandoffSignal?: { ctxTokens: number; threshold: number }`，防池化 session 跨 invoke 残留。
- 在现有 `hook(GenerationTask, ...)`（`:108-117`）增加 `afterTools` 钩子：
  1. `thresholdTokens` 未配置或为 `undefined` → 直接返回 `undefined`（session 内不做任何会话类型判断，私聊与房间一视同仁）。
  2. 读 `entry = await api.entry(assistant, context)`，遍历 `entry?.model ?? []` 全部消息的 `content`，若含 `type === 'toolCall' && name === 'yield'` → 返回 `undefined`（正常交棒优先）。
  3. 算 `projectedCtx = Math.max(contextTokensFromUsage(usage), estimateContextTokens((await this.conversation.context(context)).messages).tokens)`（前者口径与 `session.ctxTokens` 一致；后者补本轮大 toolResult 尾量暴冲，见 `pi-ai/dist/utils/estimate.js:74-89`）。
  4. `projectedCtx > thresholdTokens` 时写入 `this.contextHandoffSignal = { ctxTokens: projectedCtx, threshold: thresholdTokens }`，返回 `{ tasks: [hookTask(ContextHandoffStopTask, { ctxTokens: projectedCtx })] }`。
- 停车可靠性（经前轮检视核实）：`finishToolRound`（`generation.js:1059-1077`）在本轮工具 task 全部终态后调 `afterTools` 并等待返回的 tasks，`endToolRound`（`:1084-1130`）见 `taskTerminates=true` 直接结束 run，不再进入下一次 `prepare` 发模型请求。`DurableSession.prompt` 对该结束正常 resolve（`durable-prompt-outcome.ts:52-58` 无 explicitExits 不抛错）。`PiSessionFactory.invoke` 的池锁在 `finally` 释放（`pi-session-factory.ts:1163-1171`）。

### 2. 交接冻结锁 key 与当前上下文池锁对齐（`src/frameworks/agent/pi-session-factory.ts`）

- 抽出唯一纯函数 `sessionPoolLockKey(otterId: string, conversationId?: string): string`（放在 `pi-session-factory.ts` 导出，`PiSessionFactory.poolKey` 与锁拼接统一调用它），返回值即现有 invoke 实际使用的锁字符串：
  - 普通会话：`session:${otterId}`（与现状逐字相同）；
  - 房间会话：`session:room:${conversationId}:${otterId}`（与 `poolKey = room:${conversationId}:${otterId}` 拼接结果逐字相同）。
- `PiSessionFactory` 的 `_acquirePooled` 加锁处（`:1155`）改用 `this.lockManager.acquire(sessionPoolLockKey(otterId, conversationId), ...)`（`poolKey` 仍用于池 Map key，两者同源计算，保证锁 key 永不漂移）。
- `acquireSessionLock(otterId: string, lockKey?: string)`（`pi-session-factory.ts:1047` 与端口 `src/usecases/ports/sdk-invoke-port.ts:148` 同步扩签）：`const key = lockKey ?? \`session:${otterId}\``，`setHandoffMode(key, true)`、加锁、`release` 中 `setHandoffMode(key, false)` 全部使用这个 `key`（现有逻辑本来就用局部变量 `key`）。默认参数使手动重启、自重启、熔断、invoke 边界水位全部走原默认 key，行为零变化。
- `unifiedHandoff`（`agent-invoker.ts:1356` params 类型）增加可选 `lockKey?: string`，`:1413` 调用改为 `this.agentInvoke.acquireSessionLock?.(otterId, params.lockKey)`。
- 由 `handleContextHandoffSignal` 传入 `lockKey: sessionPoolLockKey(otterId, conversationId)`：私聊传入的仍是 `session:${otterId}`，房间传入的是 `session:room:${conversationId}:${otterId}`——交接持锁期间同房间新 invoke 会排在这把锁上（`handoffMode` 120s 超时与禁 steal 自动作用于该 key），换世完成释放后拿到锁的新 invoke 走池重取与新世代绑定。跨獭锁互不影响。

### 3. 信号上抛与非失败 invoke 收尾（`orchestrator.ts` / `types.ts` / `sdk-invoke-port.ts`）

- 类型扩展（纯运行时，不落 DB）：attempt 返回类型（`sdk-invoke-port.ts` `InvokeResultShape` / `AgentRunResult` 共同类型源，已有 `ctxTokens`/`lastStopReason` 于 `:42,56,64`）加可选 `contextHandoff?: { ctxTokens: number; threshold: number }`；`pi-session-factory.ts` 组装结果时从 `session.consumeContextHandoffSignal()`（读取并清）挂上；`TurnResult`（`types.ts:119` `_circuitBreak` 旁）加 `_contextHandoff?: { ctxTokens: number; threshold: number }`；同时 orchestrator 从 driver 可读到本次 `threshold`（或由 `contextHandoff` 自带给 threshold，L2 `length` 兜底时由 `pi-session-factory` 直接把 `lastStopReason === 'length' && ctxTokens > threshold` 的情况也归一成 `result.contextHandoff = { ctxTokens, threshold }`——**更简方案：L2 的 `length` 判定也放在 `pi-session-factory` 组装结果处**，利用现成的 `lastStopReason` 和刚复位清空的 `contextHandoffSignal` 或直接读最后 assistant usage 的 `ctxTokens` 与阈值比较，统一产出 `result.contextHandoff` 字段，orchestrator 只需判断 `result.contextHandoff` 非空一个条件，不需要在 orchestrator 再算一次水位！）。

> **简化收敛说明**：L2 的 `length` 兜底也在 `pi-session-factory.ts` 同一组装点实现——紧接 `:1521` `result.lastStopReason = session.lastStopReason` 之后组装 `result.contextHandoff`：优先取 `session.consumeContextHandoffSignal()`；若为空且 `result.lastStopReason === 'length'`、`result.ctxTokens` 与阈值均已知且 `result.ctxTokens > threshold`，同样填入 `result.contextHandoff = { ctxTokens: result.ctxTokens, threshold }`。orchestrator 只认 `result.contextHandoff` 一个信号，信号来源（`afterTools` 轮内停车 / 残余 `length`）不扩散到编排层。`handleYieldRetry` 入口同样加一行 `if (ctx.result.contextHandoff) return 收尾并返回 _contextHandoff` 作窄口保险。

- orchestrator 插入点（`orchestrator.ts:132-138` `if (reason.kind === 'no_yield')` 块内，`tryCompleteInvoke` 返回空与 `user_abort` 重分类之后、`recordFailedAttempt` `:161` 之前）：若 `result.contextHandoff` 非空，执行以下序列（对齐既有 `handleQueued` `:318-336` 非 yield 有界收敛先例，全部使用现成方法）：
  1. `this.terminalInvokes.add(currentInput.invokeId)`（`:44` 既有防重入集合）；
  2. `await callbacks.updateInvokeStatus(currentInput.invokeId, 'completed')`（`types.ts:170` 既有回调，invoke 行脱离 `running`，语义同 `handleQueued`「本次等待有界收敛，不代表 yield」）；
  3. `if (tokenUsageComplete) await this.persistCompletedTurnTokenUsage(callbacks, currentInput.invokeId, tokenUsageDelta)`（`:287` 既有方法）+ `this.recordInvokeModelSafe(callbacks, currentInput.invokeId, result.modelAlias)`；**不调** `recordAttempt(..., 'success')` 不污染成功率口径；
  4. **不发** `turn.complete`、**不发** `emitInvokeEnd`（防链/`sse-settle-waiter` 把停车段误读成已完成 hop 提前关流，理由同 `handleQueued:319`），不写 failed `invoke_end`、不发 `entry.retry`；进度由随后的 `unifiedHandoff`（`progressEntry: true`）系统条目与续跑 invoke 自己的 `invoke_end` 承载；
  5. 返回 `{ invokeId: currentInput.invokeId, duration: Date.now() - startTime, tokenUsage: result.tokenUsage, tokenUsageDelta, tokenUsageComplete, _contextHandoff: result.contextHandoff }`。

### 4. 锁外统一换世与续跑（`src/interface-adapters/agent-runtime/agent-invoker.ts`）

- 消费点：`invokeConversationInner` 的 `turn` 回调内、`recoverTurnResult` 与 `selfRestart` 消费块之后、`lastCtxTokens` 写回之前（`agent-invoker.ts:678-694`），调 `handleContextHandoffSignal(turnResult._contextHandoff, narrowParams, currentInvokeId, externalProfile)`；返回非空则 `return this.withAdditionalDelta(handoffed, turnResult.tokenUsageDelta, turnResult.tokenUsageComplete !== false)`（只在外层合并一次前段增量）。
- 若 `handleContextHandoffSignal` 返回 `null`（仅护栏触顶或锁冲突且拿不到新世时）：照常完成 `:688-692` 的 `lastCtxTokens` 写回后返回 `turnResult`（旧 invoke 已是 `completed` 非 running），时间线上已有步骤 1 写入的明确中文系统提示条目，搭档或后续消息触发下一 invoke 时有据可依。
- `handleContextHandoffSignal` 步骤（其 `params` 形参窄化为 `{ otterId, conversationId, senderId, onSSEEvent }`）：
  1. **护栏判定（内存态，在 `src/interface-adapters/agent-runtime/handoff-support.ts` `HandoffState` 增独立 Map `contextAutoHandoffWindows` 与方法）**：当前 30 分钟窗口计数 ≥3 → 写系统提示「连续自动交接后上下文仍迅速触顶，已暂停自动重启，请检查任务或手动处理」并返回 `null`；若 <3，先 `recordContextAutoHandoff` +1 再继续（窗口内最多 3 次自动换世）。该 Map 独立于 `consecutiveFailCount`，不被 `noteHandoffOutcome` 清掉。清零观测点复用 `agent-invoker.ts:855` `callbacks.completeYieldedInvoke` 回调：先调 `this.handoffState.clearContextAutoHandoffs(input.otterId)` 再委托原实现。
  2. **并发已换世去重**：查当前最新 session 若其 `id` 已非本次旧 session（外部刚完成换世），跳过本次 `unifiedHandoff` 直接进入第 4 步在新世续跑。
  3. **执行统一换世**：`await this.unifiedHandoff(otterId, conversationId, { trigger: '水位', synthesizePast: <按拍板 A/B，推荐 false>, progressEntry: true, lockKey: sessionPoolLockKey(otterId, conversationId) })`。
     - 不传 `accepted`（`admitWatermarkHandoff` 依赖 `yieldEntryId`，轮内路径没有也不伪造 yield 条目）；`unifiedHandoff` 自带 `isInProgress` 防重入、换世前 `clearLastCtxTokens`、合成失败/超时降级机械档案、失败经 `manageSession.restartSession` 走 `resetForHandoff` 锁旁路。
     - 非锁冲突失败走 `selfRestartBareFallback`（`:2306`）保底；锁冲突/`inProgress` conflict 时不裸重启覆盖他人，查当前 session 若能确认已换世则直接续跑，否则写一条系统提示说明交接暂未完成并返回 `null`。
  4. **白名单参数续跑（严禁 `...params` spread）**：显式构造字面量调用递归 `invokeConversationInner`：
     ```ts
     await this.invokeConversationInner({
       otterId, conversationId,
       userMessageContent: continuationMessage,
       senderId: narrowParams.senderId,
       onSSEEvent: narrowParams.onSSEEvent,
       retryCount: 0,
       manualRetry: false,
     })
     ```
     明确不继承 `triggerMessageId`（防触发消息二次精确收敛）、`batchMaxSeq`（防游标二次推进）、`images`（防重发图片）、`yieldEntryId`/`assignmentRole`（防旧链派工投影污染）以及 `exactHandoffClaim` 等其他未列字段（对照 `InvokeConversationParams` `agent-turn-port.ts:29-65`）。`invokeConversationInner` 入口为本次新建独立 invoke 行与新 `invokeId`，非房间会话经 `buildDynamicContext` 注入 `session.summary`，房间会话经同一 `buildDynamicContext` 的 `sessionSummary` 注入并以新世代 `currentGeneration(otterId)` 挂到房间 Harness 新 conversation。
     - `continuationMessage`：`[系统] 你的上下文已达到交接阈值，系统已自动完成世代交接并封存前世档案。请阅读新世起始档案与当前工作区状态，从原任务中断的位置继续推进（不要重复已完成的修改或外部副作用）；若任务已完成，请直接 speak 汇报结果并 yield 交棒。`

## 影响范围

- 所有非 `externalProfile` 会话（普通私聊、派工链、定时任务、房间会话）共用同一条阈值规则与同一个 `unifiedHandoff` 换世引擎；房间会话与私聊唯一差别是交接冻结锁取各自实际池锁 key（由同一函数算出）。
- 现有 invoke 边界水位检查保留不动；手动重启、自重启、熔断调用 `unifiedHandoff` 不传 `lockKey`，走原默认 key，行为不变。
- `externalProfile === 'restricted'` 会话与 `isSeated` 入座拦截逻辑均不新增代码分支，维持现有入口行为。

## 风险与约束

- **R1 锁窗口排队**：交接持当前上下文池锁期间，同一上下文的新 invoke 在 `handoffMode`（120s 超时）排队。选未决问题 A（机械档案）时换世仅数秒；选 B 时已将合成预算收紧到 ≤60s，两者均低于 120s waiter 超时，不会误伤排队 invoke。
- **R2 循环触顶后的恢复体验**：30 分钟内 3 次自动换世仍未正常 yield 会暂停自动换世并写系统提示，不再静默报错；后续搭档发消息或点重试时，新 invoke 仍会因 `lastCtxTokens` 超阈值走既有 invoke 边界水位检查（若已超线）触发一次常规换世——这是既有行为，不会卡死。
- **R3 尾量估算偏低估**：`estimateContextTokens` 对极密中文按 `chars/3.5` 估算 trailing toolResult 可能偏低；有阈值（24 万）到窗口顶（26.21 万）约 2.2 万缓冲 + L2 `length` 同信号兜底，不会导致不可恢复截断。
- **R4 换世期间用户新消息**：工具轮执行期间到达的消息走既有 pi-durable 队列与未读注入，集成测试验证换世窗口消息不丢、不双跑副作用。

## 不兼容更新

无 `[Incompatible]`。不改公开 API schema 与 DB schema，`acquireSessionLock` 新增参数为可选带默认值参数。

## 设计取舍

### 机制识别检查清单判定

- 新增配置字段/枚举/开关：否（复用 `handoffThresholdTokens` 与 `trigger: '水位'`）。
- 新增状态生命周期：是——`DurableSession` per-prompt `contextHandoffSignal`（`preparePrompt` 创建清空 → 轮内写入 → `consume` 销毁）与 `HandoffState` 内存窗口计数 Map（实例存活，服务重启清零）。
- 新增定时任务/后台进程：否（`ContextHandoffStopTask` 为 run 内瞬时子任务）。
- 新增信号类型/消息格式：是——运行时 `result.contextHandoff` / `TurnResult._contextHandoff` 字段与 continuation 提示文本（作为普通 userMessage，不新增 entryType）。
- 新增持久化存储：否。
- 新增决策分支：是——`contextHandoff` 非空跳过 `no_yield` 路由并触发换世续跑。
- 新增跨模块调用路径：是——`DurableSession` → `PiSessionFactory` → `orchestrator` → `agent-invoker` → `unifiedHandoff` → 递归 `invokeConversationInner`。

结论：涉及净新增机制，四问、准入三问必答，重对抗门与对抗审视合并同一检视獭同一轮执行。

### 机制预算四问

- **① 谁需要它**：所有在单 invoke 内跑长工具链的海獭及其任务发起人（搭档/派工大獭）。本案有真实 63 次工具调用后 258,073 token 截断死等事故与搭档三次明确要求自动交接的原话。
- **② 失败后果**：不做——长任务无人值守跑到上下文顶格报「模型输出截断」并死等，只能搭档手动点重试；做错——若阈值传错可能多触发一次非预期换世，代价是该轮旧上下文浓缩成档案（细节靠档案近期保留段与工作区状态），通过只在既有 `handoffThresholdTokens` 超线时触发且与 invoke 边界水位共用同一函数来收敛。
- **③ 后续机制**：`contextHandoffSignal` 跨 invoke 残留 → `preparePrompt` 强制清空并由池化复位测试锁定；信号被绕过走 `handleYieldRetry` → 主路由分支 + `handleYieldRetry` 窄口保险 + 单测断言零 `no_yield` 重试；内存窗口计数服务重启清零 → 代价有界（重启同时打断旧 run），正常 `yield` 完成即清零不误伤长任务。
- **④ 退役条件**：当 pi-durable 原生提供可在边界安全回调宿主执行 `unifiedHandoff` 的扩展点（且切分粒度支持工具轮）时，`ContextHandoffStopTask`/`afterTools` 停车可退役；若私人世代交接模型整体废弃则随之退役。

### 机制提案准入三问（R8.5）与 P0 负面清单

- **① 决策者变了么**：没有。阈值仍由 `config/config.yaml` `handoffThresholdTokens` 决定；任务完成后是否 yield、yield 给谁仍由獭决定；方案是否采纳由搭档拍板。机制只把换世触发时机从「等 invoke 结束」提前到「工具轮边界超线即触发」，未改变决策归属。
- **② 靠自觉还是靠守卫**：机械绑定——阈值比较与 `terminate` 是代码分支，不靠模型看提示词自觉；「有交接信号不走 `no_yield` 重试」有编排分支与单测机械保证。「续跑后任务完成质量」属语义层，标注「半机械+异体审」不假称托底。
- **③ 深潜成本降了吗**：降——交接复用统一 `unifiedHandoff` 世代链与进度条目，结构化日志记录 `ctxTokens/threshold/lockKey` 及新旧 session/世代 ID，搭档可从时间线直接下钻换世原因与档案。
- **P0 负面清单核对**：不命中（非替人决策/非限速/非自动跳过审查），属执行环境故障自动恢复。

### 取舍对比表

| 取舍 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| 触发位置与停车方式 | 工具轮 `afterTools` 阈值检查 + `afterTools` task `terminate` | 钩子内直接 `unifiedHandoff`；`abort()` 硬中断；只在 invoke 结束检查 | 钩子内换世是 #896/F20260920uhuc:189 否决的死锁形态；`abort()` 打断执行中工具；仅 invoke 结束检查漏掉 63 次工具暴涨。`afterTools` terminate 在工具全完成后停车，协议配对完整。 |
| 换世机制 | 只用一个 `unifiedHandoff`（`lockKey` 对齐当前池锁） | 为房间/私聊分别做不同换世实现；直接用 `control.handoff` 原地切上下文 | 世代交接本就一套；`unifiedHandoff` 锁 key 参数化后与各池锁同源。`control.handoff` 不建世代账本与私人档案。 |
| L2 `length` 信号归属 | 在 `pi-session-factory` 统一归一成 `result.contextHandoff`，orchestrator 只判一个字段 | 在 orchestrator 重新计算阈值比较 `lastStopReason`/`ctxTokens` | 阈值来源与 `ctxTokens` 计算口径集中在一处，orchestrator 不重复水位逻辑，信号只有一个入口更不容易漏分支。 |
| 参数传递 | 续跑显式 7 字段白名单字面量 | `{ ...params }` spread | 避免 `triggerMessageId`/`batchMaxSeq`/`yieldEntryId` 等继承污染（首轮检视严重发现 1）。 |
| 不新建表/开关（省事自证） | 内存护栏 + 复用既有 `HandoffState` | 新增 DB 表/列持久化护栏与新开关 | 省掉跨进程持久化计数与开关矩阵，代价是服务重启清零 3 次窗口计数——代价由单次窗口上限承担、重启本身打断旧 run，用户不为此付失控代价；加表加开关反而新增误拦与迁移面。 |

### 决策史与重对抗门记录

- **第一轮方案（含会话类型排除的旧稿，commit `a0e1081f0` → `2c3acb974`）**：曾过重对抗门（`确认治本`）与对抗审视 delta `approve`（修复了参数 spread、非失败收尾、`model[0]`、护栏口径、用例 4 断言五项）。随后搭档指出方案「不覆盖点/三种世代交接」不符合「世代交接全局唯一」认知；经复查确认：世代交接确实只有一套（房间与私聊本可共用 `unifiedHandoff`，旧稿把房间锁 key 错位误读成了需分路，且额外加了麻将冗余排除；外部受限档属 11/19 既有安全隔离且生产库数量为 0）。搭档于 10:33 确认「所有日常会话到阈值统一换世，外部隔离档保持不动」的单一干净口径（entry `ad19f7c3-166c-4c2e-bbc7-87c5dc90114e` 回复 `ok`）。
- **第二轮重写（本稿）**：删除全部新增会话类型排除与分路换世表述，覆盖范围与既有 invoke 边界水位 `!externalProfile` 完全对齐；补入交接冻结锁与当前池锁 key 同源对齐；L2 `length` 判定收拢至 `pi-session-factory` 统一产出 `contextHandoff`。本稿将重跑一轮异体对抗审视 + 重对抗门并在此补录结论。

## 验证

1. **真实 `pi-durable` Harness + 临时 SQLite 集成测试**（参照 `tests/frameworks/agent/durable-compaction-budget.test.ts:40-70` 的 fake SSE wire + `createModels` 先例，可控 usage 序列）：
   - **主场景**：同一 prompt 多轮工具调用，前轮 ctxTokens < 阈值（235k），某轮 > 阈值（242,269），断言超线轮全部工具真实完成并落库、toolResult 配对完整、下一次模型请求从未发出（mock 请求计数）、`DurableSession.prompt` 正常 resolve 不抛错、`consumeContextHandoffSignal()` 返回 `{ ctxTokens, threshold }` 且二次读取为空。
   - **池化复位**：同 session 第二次低水位 prompt 不残留上一轮的 `contextHandoffSignal`。
   - **含 `yield` 轮**：超阈值轮含 `yield` toolCall（遍历 `entry?.model ?? []`）→ `afterTools` 不强制停车，走既有 yield 完成。
   - **尾量暴冲 + 投影断言**：assistant usage 239k、本轮 toolResult 极大使 `projectedCtx` 超阈值 → 在下一模型请求前停车；并显式断言钩子内 `conversation.context` 尾部包含本轮 toolResult marker。
   - **`length` 归一**：mock 返回 `stopReason='length'` 且 `ctxTokens > threshold` → 结果同样带 `contextHandoff`；低于阈值时 `contextHandoff` 为空。
2. **锁 key 同源测试**：断言 `sessionPoolLockKey(otterId, cid)` 在普通会话等于 `session:${otterId}`、在 room 路由下等于 invoke 实际 `lockManager.acquire` 收到的 key（spy `lockManager.acquire` 比对）；`acquireSessionLock(otterId, customLockKey)` 对传入的 key 设置与复位 `handoffMode` 并加解锁。
3. **orchestrator 测试**：`result.contextHandoff` 非空 → 不进入 `handleYieldRetry`、不发 `no_yield` 提醒、不 `recordAttempt('success')`；旧 invoke DB `status === 'completed'`（非 running/failed），`updateInvokeTokenUsage` 以本段增量调用，无 `turn.complete`/`emitInvokeEnd`；已提交 `yield` 优先走 completed。
4. **`agent-invoker` 测试**：换世后递归 `invokeConversationInner` 收到且仅收到白名单字段（断言不含 `triggerMessageId/batchMaxSeq/images/yieldEntryId/assignmentRole`）；`unifiedHandoff` 收到 `lockKey = sessionPoolLockKey(otterId, conversationId)`；并发已换世不重复换世；30 分钟窗口满 3 次后第 4 次触线不调用 `unifiedHandoff`、写系统提示、invoke 行非 running；`completeYieldedInvoke` 后计数清零、`unifiedHandoff` 成功本身不清计数；`lockKey` 冲突时不裸重启覆盖他人。
5. **房间会话集成测试**：房间路由 invoke 触发 `_contextHandoff` → `unifiedHandoff` 以房间池锁完成换世 → 新世代递归 invoke 在 `room.sqlite` 下以新世代绑定开新 conversation（旧世代 conversation `isCurrent()` 为 false），新首轮 prompt 包含新 `session.summary` 档案摘要，窗口期用户消息不丢。
6. **alpha 隔离实例（`scripts/alpha.sh`）行为验证**：构造持续读大文件的真实工具任务使单 invoke 超 24 万，确认无截断红字报错、自动交接进度与续跑 `speak`/`yield` 正常完成。

## 改动范围（实现阶段以 PR diff 为准）

| 文件 | 操作 | 说明 |
|---|---|---|
| `src/frameworks/agent/durable-session.ts`（含任务定义或拆小文件） | 修改 | 定义并注册 `ContextHandoffStopTask`；`GenerationTask` hooks 增 `afterTools`；`updateOptions`/`preparePrompt`/`consumeContextHandoffSignal` 管理 per-prompt 信号 |
| `src/frameworks/agent/pi-session-factory.ts` | 修改 | 导出 `sessionPoolLockKey` 统一 invoke 锁 key；`acquireSessionLock` 支持可选 `lockKey`；`updateOptions` 注入阈值；组装结果时把信号与超阈值 `length` 归一为 `contextHandoff` |
| `src/usecases/ports/sdk-invoke-port.ts` | 修改 | `acquireSessionLock?(otterId: string, lockKey?: string)`；结果类型加可选 `contextHandoff` |
| `src/usecases/conversation/agent-turn-orchestrator/types.ts` | 修改 | `TurnResult` 增 `_contextHandoff?` |
| `src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts` | 修改 | `no_yield` 块内 `tryCompleteInvoke` 之后识别 `result.contextHandoff` 并按 5 步有界收敛收尾返回 `_contextHandoff`；`handleYieldRetry` 窄口保险 |
| `src/interface-adapters/agent-runtime/agent-invoker.ts` | 修改 | `unifiedHandoff` 透传可选 `lockKey`；`invokeConversationInner` 消费 `_contextHandoff`（`handleContextHandoffSignal`：护栏、并发去重、带 `lockKey` 换世、白名单续跑）；`completeYieldedInvoke` 包装清零计数 |
| `src/interface-adapters/agent-runtime/handoff-support.ts` | 修改（仅内存态） | `HandoffState` 增独立 `contextAutoHandoffWindows` Map 与查询/记录/清零方法 |
| `tests/...`（对应上述模块目录） | 新增/修改 | 上述验证节 1–5 全部确定性测试 |
