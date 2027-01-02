---
id: F20270102rnjtz
title: 运行中上下文超阈值自动交接：工具轮边界触发统一世代交接
summary: 海獭底层模型上下文到阈值即换一个新世代继续跑，本就该只有这一条统一规则。本方案不新增第二种交接机制、不新增会话类型例外，而是把现有 invoke 边界水位交接的同一条判定规则恢复到工具轮边界：在 pi-durable afterTools 钩子按已提交 usage 与尾量估算检查 handoffThresholdTokens，超线用原生 terminate 让当前工具轮全部完成后干净停车；invoke 锁释放后调用统一入口 unifiedHandoff（交接冻结锁对齐当前上下文实际使用的池锁 key，私聊与房间同源），再带白名单 continuation 提示递归 invokeConversationInner 在新世代续跑。另加贴窗 length 超阈值禁止原地 no_yield 重试兜底。不新增 DB 表/字段与配置开关。
change_type: feature
capability_test: "n/a: 运行时控制流与锁时序，以可控假模型流 + 真实 pi-durable Harness/SQLite 与 mock unifiedHandoff 的 A 类确定性测试覆盖，不依赖模型采样"
doc_type: feature
tags: [context, handoff, session, watermark, durable]
modules:
  - src/frameworks/agent/context-handoff-stop.ts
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
- **T2**：停车后或贴窗 `length` 超阈值后，锁外统一走 `unifiedHandoff` 的**完整默认换世动作**（持锁一致快照 → 机械档案四件套 → 叙事合成（含兜底模型、超时与失败/截断 fail-closed 自动降级机械档案）→ 封存旧 session 换新 session → 发进度系统消息），私聊与房间共用同一入口，交接冻结锁与当前上下文实际池锁同源；换世完成后自动以 continuation 提示在新世代续跑原任务。全程不出现 `no_yield` 原地重试、不弹「输出被截断」失败报错、不留下 `running` 状态的 invoke。
- **T3**：异常循环有界——同一獭 30 分钟窗口内连续自动换世最多 3 次仍未正常 `yield` 完成时，停止自动交接并写明确系统提示说明原因。

## 非目标

- 不改外部受限档（`externalProfile === 'restricted'`）的安全隔离设计——它按 11/19 `F20261119extsg` 既定规则本就不参与私人世代换世（与现有 `:509` invoke 边界水位 `!externalProfile` 口径完全一致）。本机制覆盖范围与现有 invoke 边界水位一致，不新增其他会话类型排除。
- 不改各模型 `handoffThresholdTokens` 配置数值、`unifiedHandoff` 档案算法与 `otter_sessions` 世代账本结构、锁超时规则（`HANDOFF_LOCK_WAITER_TIMEOUT_MS = 120_000` 不变）。不新增配置开关、不新增 DB 表或字段。
- 不处理「上下文低于阈值但单次模型输出达到自身 maxTokens」的一般 `length` 截断（维持原逻辑）。

## 未决问题

- **无**。上下文交接直接复用 `unifiedHandoff` 已封装好的一整套换世动作（叙事总结 + 超时/失败自动降级机械档案 + 进度反馈），不拆出摘要策略供人选择、不新造合成预算（搭档 2027-01-02 11:02 明确口径，entry `8441e04f-d94f-4b3e-943f-d8368a849efc`）。

## 方案设计

一条主线，四个改动块：

### 1. 工具轮边界检测与干净停车（`src/frameworks/agent/durable-session.ts`）

- 新增极简任务 `ContextHandoffStopTask` 与 `ContextHandoffStopController`（实现放新文件 `src/frameworks/agent/context-handoff-stop.ts`，避免 `durable-session.ts` 超 450 行 `max-lines`）：用 `pi-durable` 导出的 `defineTask` 定义（`index.d.ts:26`），`name: "otter.context-handoff-stop", version: 1`，唯一 phase 立即 `runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }), context)`（匹配 `afterToolsDecision` 白名单 `generation.js:890-898`），以固定扩展名 `context-handoff-stop` 独立封装为 `contextHandoffExtension`（不挂进按獭命名的 `otterExtension`），既装入 `DurableSession` 自身 `registry`，又加入 `buildAgentChange` 的 `extensions`（私聊 `add` 与房间数组两支）。**为何不能放进 `otterExtension.tasks`**：房间模式下 `RoomRuntimeManager` 的所有参与者共享同一个 `Registry`，而 `Registry.install` 按扩展名原位替换——若每个 `otter:${otterId}` 扩展各自携带同名 task `otter.context-handoff-stop`，多獭装入时 `RegistryState` 会因 task 名跨扩展重复直接抛 `Task ... is already installed`（首轮推送 CI `check` 中 `yield-teams-checkpoint.test.ts` 10 个房间用例失败即此根因）；固定扩展名 `context-handoff-stop` 让多獭重复 `install` 退化为原位幂等替换，同时支持私聊与房间一视同仁。
- 阈值注入与状态复位：`DurableSession.updateOptions`（`:266`）增加可选参数 `contextHandoffThresholdTokens?: number`；`pi-session-factory` 在每次 `session.updateOptions`（`pi-session-factory.ts:1510`）时，仅按 `options?.externalProfile !== 'restricted'`（与现有 invoke 边界水位 `:509` 同一条口径，房间会话也满足）注入 `ctxWindowProvider.getOtterHandoffThresholdTokens(otterId)`，否则注入 `undefined`。`DurableSession` 内部不判断会话类型。`DurableSession` 在每次 `preparePrompt`（`durable-session.ts:280`）开始清空 `contextHandoffSignal?: { ctxTokens: number; threshold: number }`，防池化 session 跨 invoke 残留。
- 在现有 `hook(GenerationTask, ...)`（`:108-117`）增加 `afterTools` 钩子（以箭头函数闭包捕获外层 `DurableSession` 的 `this`，与 `:108` 现有 `beforeRequest` 写法一致，不依赖钩子对象的方法 `this` 绑定；签名 `afterTools(assistant: EntryId, results: readonly EntryId[], api: HookApi, context: Context)`，见 `pi-durable/dist/harness/types.d.ts:1080`）：
  1. **已置位短路（处置第二轮建议发现 2）**：若 `this.contextHandoffSignal` 已非空，直接返回 `{ tasks: [hookTask(ContextHandoffStopTask, { ctxTokens: this.contextHandoffSignal.ctxTokens })] }`——本次 prompt 内一旦决定交接，后续任何工具轮（含终止边界启动的 follow-on run 的首个工具轮）都立即停车，不再扩张多轮工具调用。**此短路有意先于第 3 步 yield 检查**（防止 follow-on 在旧世继续扩张工具链）；若 follow-on 该轮仍执行并提交了 `yield`，orchestrator 只在 `reason.kind === 'no_yield'` 分支处理 `contextHandoff`（`orchestrator.ts:131-143`），非 `no_yield` 的已提交 yield 会优先走既有 yield 完成链收尾，本次 `_contextHandoff` 不被消费、信号在下次 `preparePrompt` 清空，后续由下一 invoke 边界水位检查兜底换世，不会丢 yield 也不会卡死。
  2. `thresholdTokens` 未配置或为 `undefined` → 直接返回 `undefined`（session 内不做任何会话类型判断，私聊与房间一视同仁）。
  3. 读 `entry = await api.entry(assistant, context)`（`api` 为 `HookApi`，`entry(id, context)` 见 `harness/types.d.ts:1033`），遍历 `entry?.model ?? []` 全部消息的 `content`，若含 `type === 'toolCall' && name === 'yield'` → 返回 `undefined`（正常交棒优先）。
  4. **usage 来源与尾量估算（处置第二轮建议发现 4）**：`afterTools` 入参没有 `usage` 形参，已提交 usage 直接取 `DurableSession` 既有 getter `this.ctxTokens`（`durable-session.ts:472-475`，内部为 `contextTokensFromUsage(this.promptWatch?.lastMessage?.usage)`，与结果组装的 `result.ctxTokens` 同一来源）；计算 `projectedCtx = Math.max(this.ctxTokens ?? 0, estimateContextTokens((await this.conversation.context(context)).messages).tokens)`（`estimateContextTokens` 从 `@earendil-works/pi-ai/utils/estimate` 子路径导入，返回 `{ tokens, ... }`，补本轮大 toolResult 尾量暴冲，见 `pi-ai/dist/utils/estimate.js:74-89`）。成本说明：每次触发工具轮边界且未超线时做一次 O(n) 本地 token 估算，对 24 万 token 会话为毫秒级字符串扫描，相对一次模型 HTTP 往返可忽略。
  5. `projectedCtx > thresholdTokens` 时写入 `this.contextHandoffSignal = { ctxTokens: projectedCtx, threshold: thresholdTokens }`，返回 `{ tasks: [hookTask(ContextHandoffStopTask, { ctxTokens: projectedCtx })] }`。
- **钩子异常自捕获（处置代码首轮建议发现 1）**：`ContextHandoffStopController` 构造函数接收可选 `onError`，`afterTools` 整体包在 `try/catch` 内，异常时调用 `onError`（`DurableSession` 注入 `options.logger.warn("context-handoff afterTools failed, skip this round", { error: String(error) })`）并返回 `undefined`（本轮跳过换世检查、不置位信号，日志回调自身异常也吞掉不外抛）。这样避免 pi-durable `hooks.each`（`scheduler.js:2582-2597`）把异常吞成 `extension_error` telemetry 报告而宿主未传 `onReport` 导致静默无日志。
- 停车可靠性（经异体检视核实）：`finishToolRound`（`generation.js:1059-1077`）在本轮工具 task 全部终态后调 `afterTools` 并等待返回的 tasks，`endToolRound`（`:1084-1130`）见 `taskTerminates=true` 直接结束 run，不再进入下一次 `prepare` 发模型请求。`DurableSession.prompt` 对该结束正常 resolve（`durable-prompt-outcome.ts:52-58` 无 explicitExits 不抛错）。`PiSessionFactory.invoke` 的池锁在 `finally` 释放（`pi-session-factory.ts:1163-1171`）。
- **终止边界与排队输入的已知残余窗口（如实界定，处置第二轮建议发现 2）**：pi-durable `endToolRound` 的 `terminate` 分支（`generation.js:1125-1131`）在 `endRun` 前执行 `applyBoundary(tx, boundary, "final")`（`inbox.js:35-70`）：若此刻 inbox 里恰好有排队未消费的 `steer`/`followUp` 用户输入，`final` 边界会把它们取出落为 user entry 并 `startRun` 启动一个 follow-on run；而 `DurableSession.submitPrompt` 末尾有 `await this.conversation.waitForIdle(context)`（`durable-session.ts:326`），会等 follow-on run 跑完才 resolve。因此方案**不声称「信号置位后旧 session 绝无后续模型请求」**，而用以下机制把该窗口的后果收在硬边界内：
  1. 后续 follow-on run 一旦进入工具轮，首个 `afterTools` 即被步骤 1 的「已置位短路」拦截停车，不会继续跑多轮工具链；若它首轮就返回纯文本或 `length` 终答，run 直接正常结束（不进入 `afterTools`），其中 `length` 同样被 L2 归一识别。
  2. 被 `final` 边界取出的排队用户输入已作为 user entry 持久化在旧 session 中（未丢失、未被标记 unanswered），其处理轨迹包含在随后 `unifiedHandoff` 封存的前世档案内。
  3. `contextHandoffSignal` 在整个 prompt 期间保持置位（只在下一次 `preparePrompt` 清空），故 `PiSessionFactory.invoke` 返回时 `result.contextHandoff` 必然非空，锁释放后照常执行 `unifiedHandoff` 换世续跑。残余代价仅限极端排队场景下换世前在旧 session 多发出少量（每个被消费的排队输入至多 1 次模型生成）请求；inbox 为空时（绝大多数情况）为 0 次。

### 2. 交接冻结锁 key 与当前上下文池锁对齐（`src/frameworks/agent/pi-session-factory.ts`）

**原则：不在 `agent-invoker` 重算池锁 key，直接由 `PiSessionFactory` 把本次 invoke 真实使用的池锁 key 随信号带上来（处置第二轮建议发现 1——`poolKey` 依赖 `this.roomRuntime.isRoom(conversationId)` 查询 `conversation_runtime_routes` 表（`pi-session-factory.ts:543-545`、`room-runtime.ts:52-54`），并非无状态纯函数，外部重算会有判据漂移面）。**

- invoke 自身加锁处（`pi-session-factory.ts:1155` 的 ``this.lockManager.acquire(`session:${poolKey}`, ...)``）**保持原样不动**——它本来就用对了 `poolKey`。唯一错位的是 `acquireSessionLock` 写死 `session:${otterId}`。
- 信号自带真实 `lockKey`：在 `pi-session-factory.ts` 组装 `result.contextHandoff` 处（`_invokeInternal` 内，`:1522` `result.lastStopReason` 赋值之后，作用域内已有 `otterId` 与 `conversationId`，见 `:1503`）用与 `:1155` 同一个 `this.poolKey(otterId, conversationId)` 方法算出 ``lockKey = `session:${this.poolKey(otterId, conversationId)}` `` 一并写入。会话路由（房间/私聊）在单次 invoke 生命周期内不变，且赋值点在池锁持有期间内，与本次 invoke 实际持锁字符串严格同源，零 TOCTOU。私聊得到 `session:${otterId}`，房间得到 `session:room:${conversationId}:${otterId}`。
- `acquireSessionLock(otterId: string, lockKey?: string)`（`pi-session-factory.ts:1047` 与端口 `src/usecases/ports/sdk-invoke-port.ts:148` 同步扩签）：`const key = lockKey ?? \`session:${otterId}\``，`setHandoffMode(key, true)`、加锁、`release` 中 `setHandoffMode(key, false)` 全部使用这个 `key`（现有 `:1048-1065` 本来就用局部变量 `key`，只需把初始化改为 `lockKey ??` 回退，无写死残留）。默认参数使手动重启、自重启、熔断、invoke 边界水位全部走原默认 key，行为零变化。
- `unifiedHandoff`（`agent-invoker.ts:1356` params 类型）增加可选 `lockKey?: string`，`:1413` 调用改为 `this.agentInvoke.acquireSessionLock?.(otterId, params.lockKey)`。
- `handleContextHandoffSignal` 把信号里的 `lockKey: signal.lockKey` 原样传给 `unifiedHandoff`：私聊锁的就是 `session:${otterId}`，房间锁的就是 `session:room:${conversationId}:${otterId}`——交接持锁期间同一上下文的新 invoke 会排在这把锁上（`handoffMode` 120s 超时与禁 steal 按 `SimpleLockManager` per-key `handoffModeKeys` 自动作用于该 key，`session-helpers.ts:208,214`），换世完成释放后拿到锁的新 invoke 走池重取与新世代绑定。跨獭锁互不影响，也不与 `session:${otterId}` 交叉等待（换世 `resetForHandoff` 走锁旁路 `pi-session-factory.ts:633-636,661`，`withGenerationWrite` 仅 `resetChannel==='normal'` 取 otter 锁 `:689`）。

### 3. 信号上抛与非失败 invoke 收尾（`orchestrator.ts` / `types.ts` / `sdk-invoke-port.ts`）

- 类型扩展（纯运行时，不落 DB）：attempt 返回类型（`sdk-invoke-port.ts` `InvokeResultShape` / `AgentRunResult` 共同类型源，已有 `ctxTokens`/`lastStopReason` 于 `:42,56,64`）加可选 `contextHandoff?: ContextHandoffSignalData`，其中 `ContextHandoffSignalData = { ctxTokens: number; threshold: number; lockKey: string }`（`lockKey` 来源见方案设计 2）；`TurnResult`（`types.ts:119` `_circuitBreak` 旁）加同型 `_contextHandoff?: ContextHandoffSignalData`。

> **信号统一组装点（`pi-session-factory.ts:1522` `result.lastStopReason = session.lastStopReason` 之后）**：仅当 `options?.externalProfile !== 'restricted'` 且本次已解析出非空 `threshold` 时计算 `contextHandoff`：优先取 `session.consumeContextHandoffSignal()` 中的 `{ ctxTokens, threshold }`；若为空且 `result.lastStopReason === 'length'` 且 `result.ctxTokens !== undefined && result.ctxTokens > threshold`，用该 `ctxTokens/threshold` 兜底。两者命中时都附上 `lockKey = \`session:${this.poolKey(otterId, conversationId)}\`` 产出 `result.contextHandoff`。orchestrator 只认 `result.contextHandoff` 一个信号，信号来源（`afterTools` 轮内停车 / 残余 `length`）不扩散到编排层。`handleYieldRetry` 入口同样加窄口保险（若 `ctx.result.contextHandoff` 非空，转交同一非失败收尾分支返回 `_contextHandoff`）。

- orchestrator 插入点（`orchestrator.ts:132-138` `if (reason.kind === 'no_yield')` 块内，`tryCompleteInvoke` 返回空与 `user_abort` 重分类之后、`recordFailedAttempt` `:161` 之前）：若 `result.contextHandoff` 非空，执行以下序列（对齐既有 `handleQueued` `:318-336` 非 yield 有界收敛先例，全部使用现成方法）：
  1. `this.terminalInvokes.add(currentInput.invokeId)`（`:44` 既有防重入集合）；
  2. `await callbacks.updateInvokeStatus(currentInput.invokeId, 'completed')`（`types.ts:170` 既有回调，invoke 行脱离 `running`，语义同 `handleQueued`「本次等待有界收敛，不代表 yield」）；
  3. `if (tokenUsageComplete) await this.persistCompletedTurnTokenUsage(callbacks, currentInput.invokeId, tokenUsageDelta)`（`:287` 既有方法）+ `this.recordInvokeModelSafe(callbacks, currentInput.invokeId, result.modelAlias)`；**不调** `recordAttempt(..., 'success')` 不污染成功率口径；
  4. **不发** `turn.complete`、**不发** `emitInvokeEnd`（防链/`sse-settle-waiter` 把停车段误读成已完成 hop 提前关流，理由同 `handleQueued:319`），不写 failed `invoke_end`、不发 `entry.retry`；进度由随后的 `unifiedHandoff`（`progressEntry: true`）系统条目与续跑 invoke 自己的 `invoke_end` 承载；
  5. 返回 `{ invokeId: currentInput.invokeId, duration: Date.now() - startTime, tokenUsage: result.tokenUsage, tokenUsageDelta, tokenUsageComplete, _contextHandoff: result.contextHandoff }`。

### 4. 锁外统一换世与续跑（`src/interface-adapters/agent-runtime/agent-invoker.ts`）

- 消费点（实现落点微调，语义等价）：`recoverTurnResult` 内部、`handleAutomaticRecoverySignals` 之前检查 `turnResult._contextHandoff`（`recoverTurnResult` 位于 `turn` 回调内、`lastCtxTokens` 写回之前，`agent-invoker.ts:660,845`），调 `handleContextHandoffSignal`；返回非空则走 `recoverTurnResult` 返回值经 `invokeConversationInner` 外层既有的 `if (retried) return this.withAdditionalDelta(retried, turnResult.tokenUsageDelta, ...)` 统一合并前段增量（与熔断/自重启同一出口，只合并一次，不增主闭包 eslint 复杂度）。`guard_abort`/`_circuitBreak` 在 orchestrator 已被 `classifyExit` 分到非 `no_yield` 分支，与 `_contextHandoff` 互斥，不会抢占熔断。
- 若 `handleContextHandoffSignal` 返回 `null`（仅护栏触顶或锁冲突且拿不到新世时）：`recoverTurnResult` 继续走原 `handleAutomaticRecoverySignals`（无熔断/过滤信号时返回 `null`），自然落回主闭包完成 `lastCtxTokens` 写回后返回 `turnResult`（旧 invoke 已是 `completed` 非 running），时间线上已有明确中文系统提示条目，搭档或后续消息触发下一 invoke 时有据可依。
- `handleContextHandoffSignal` 步骤（其 `params` 形参窄化为 `{ otterId, conversationId, senderId, onSSEEvent }`）：
  1. **并发已换世去重（处置第二轮建议发现 3 + 代码首轮建议发现 3）**：在 `invokeConversationInner` 发起本次 `turn` 前记录 `turnStartSessionId = (await this.manageSession.getActiveSession(otterId))?.id`（`active.id` 即 `otter_sessions.id`，与既有 `resolveHandoffLineage` 的 `oldSessionId: active.id` 同一字段，`agent-invoker.ts:1918-1928`）。进入 `handleContextHandoffSignal` 先读一次 `manageSession.getActiveSession(otterId)?.id`：若 `turnStartSessionId` 已定义且当前 `id !== turnStartSessionId`，说明本次 invoke 运行期间或结束后已有其他路径完成了换世，跳过本次 `unifiedHandoff` **且不消耗护栏槽位**，直接进入第 4 步在新世续跑。
  2. **护栏判定（仅在非去重即真实发起换世分支内消费；内存态，在 `src/interface-adapters/agent-runtime/handoff-support.ts` `HandoffState` 增独立 Map `contextAutoHandoffWindows` 与方法）**：当前 30 分钟窗口计数 ≥3 → 写系统提示「连续自动交接后上下文仍迅速触顶，已暂停自动重启，请检查任务或手动处理」并返回 `null`；若 <3，`tryConsumeContextAutoHandoff` +1 后继续（窗口内最多 3 次真实自动换世）。该 Map 独立于 `consecutiveFailCount`，不被 `noteHandoffOutcome` 清掉。清零观测点复用 `agent-invoker.ts:855` `callbacks.completeYieldedInvoke` 回调：先调 `this.handoffState.clearContextAutoHandoffs(input.otterId)` 再委托原实现。
  3. **执行统一换世（调用 `unifiedHandoff` 完整默认动作，不拆内部开关）**：`await this.unifiedHandoff(otterId, conversationId, { trigger: '水位', synthesizePast: true, progressEntry: true, lockKey: signal.lockKey })`（`lockKey` 直接取自 `result.contextHandoff.lockKey`，不在此重算；`synthesizePast` 显式传 `true` 即手动/invoke 边界水位交接的同一默认行为——走完整的「进度提示 → 叙事总结（含兜底模型与 300s 超时上限、`runShadowSynthesis` fail-closed）→ 异常/超时/截断自动降级机械档案 → `restartSession` 封存换世」管线，不绕过总结、不自设 60s 预算）。
     - 不传 `accepted`（`admitWatermarkHandoff` 依赖 `yieldEntryId`，轮内路径没有也不伪造 yield 条目）；`unifiedHandoff` 自带 `isInProgress` 防重入（抛 `DomainError(code='conflict')`，`agent-invoker.ts:1358-1360`）、换世前 `clearLastCtxTokens`、合成失败/超时降级机械档案、失败经 `manageSession.restartSession` 走 `resetForHandoff` 锁旁路。
     - 失败兜底分流：**`conflict` 冲突类错误（含 `isInProgress` 409 或锁冲突）绝不走 `selfRestartBareFallback` 裸重启覆盖他人**——捕获后复查 `manageSession.getActiveSession(otterId)?.id !== turnStartSessionId`：已换世则直接进入第 4 步续跑；未换世则写一条中文系统提示（「上下文已达阈值，自动交接与其他交接任务冲突暂未执行，系统将在后续触发时重试」）并返回 `null`。非冲突类异常（如换世自身非预期故障）才走 `selfRestartBareFallback`（`:2306`）保底，保底也失败则写系统提示并返回 `null`。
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

- **R1 锁窗口排队（与现有全部 `unifiedHandoff` 路径同一契约，不改常量）**：交接持当前上下文池锁期间（含叙事合成阶段，`unifiedHandoff` 在 `agent-invoker.ts:1413` 先取锁、后跑合成、finally 放锁），同一上下文的新 invoke 按 `handoffMode`（`HANDOFF_LOCK_WAITER_TIMEOUT_MS = 120_000`）排队。现有手动/invoke 边界水位交接本就带着 300s 叙事合成上限在跑同一 120s waiter 规则（正常合成实测 20–65s，最大真实案例 146s，见 `agent-invoker.ts:1710-1711` 注释）；极端合成超 120s 时排队 invoke 的锁等待可能超时，按既有锁超时错误路径返回（不会死锁、不会破坏 session），交接自身仍正常完成并释放锁。前端在等待期间有 `sendProgress`（「⏳ …上下文已满，正在重启獭生并封装前世档案…」）进度系统消息可见。本方案不改这两个既有超时常量。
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
- **第二轮重写（commit `add83df45`）**：删除全部新增会话类型排除与分路换世表述，覆盖范围与既有 invoke 边界水位 `!externalProfile` 完全对齐；补入交接冻结锁与当前池锁 key 同源对齐；L2 `length` 判定收拢至 `pi-session-factory` 统一产出 `contextHandoff`。
  - **异体对抗审视 + 重对抗门（检视獭-收敛方案复核，模型 `glm-flash`，2027-01-02）**：重对抗门结论 **`确认治本`**（四问、准入三问齐备，P0 负面清单核对存在且不命中；核心核验 1–4 判定锁交互无交叉死锁、阈值注入与 `preparePrompt` 时序正确、pi-durable `afterTools` terminate 可落地、orchestrator 收尾与 `terminalInvokes` 使用点无误伤）；方案审视结论 **`comment`**（0 严重发现，4 条建议发现；开工与结束 `git status --short` 均为 clean）。
  - **4 条建议逐条处置终态（全部采纳）**：
    - 发现 1（`sessionPoolLockKey` 纯函数与 `isRoom` DB 依赖矛盾）：**采纳并改为信号自带 `lockKey`**——删掉独立导出纯函数的设计，`PiSessionFactory` 在组装 `contextHandoff` 时用同一个 `this.poolKey(otterId, conversationId)` 算出本次真实池锁 key 随信号上抛，`handleContextHandoffSignal` 直接透传，外部零重算、无 TOCTOU（方案设计 2）。
    - 发现 2（terminate 边界 `applyBoundary("final")` 会消费排队输入并 `startRun` follow-on run）：**采纳，如实覆盖窗口并加「已置位短路」**。经复核 `generation.js:1125-1131`、`inbox.js:35-70` 与 `durable-session.ts:326` `waitForIdle` 确认检视机理成立（不成立的部分：不会导致交接信号丢失或用户输入丢失，但确实会在残余窗口内多发模型请求，原稿「下一次模型请求从未发出」表述过满）。处置：`afterTools` 首步加信号已置位短路使 follow-on run 首个工具轮即停；文档如实写明残余窗口的触发条件、输入持久化保留与不丢信号保证，并把验证节断言拆为「inbox 空时零后续模型请求」与「inbox 有排队 followUp 时不扩张、不丢输入、信号仍触发换世」两条（方案设计 1、验证 1）。
    - 发现 3（并发已换世去重缺旧 session id）：**采纳**——明确在 turn 前与去重检查点两次读取 `manageSession.getActiveSession(otterId)?.id` 比对（锚定 `resolveHandoffLineage` 的 `oldSessionId: active.id` 真实字段），同时明确 `conflict` 类错误不走裸重启兜底（方案设计 4）。
    - 发现 4（`afterTools` 内 `usage` 变量来源未写明）：**采纳**——明确用既有 `this.ctxTokens` getter（`durable-session.ts:472-475`，内部走 `contextTokensFromUsage`）替代未定义变量 `usage`，补导入子路径与每轮 O(n) 估算成本取舍说明（方案设计 1）。
- **代码首轮对抗审视（PR #2384，head `acc5eb8d1`，检视獭-rnjtz-code，结论 `comment`，0 严重 / 3 建议）处置**：
  - 建议 1（`afterTools` 抛错被 pi-durable `hooks.each` 吞成 `extension_error` 且宿主未接 `onReport`，本轮静默跳过且无业务日志）：**采纳修复**——控制器内部 `try/catch` 自捕获 + `onError` 回调（接线 `options.logger.warn`）后返回 `undefined`，新增单测覆盖内部抛错与 `onError` 自身抛错两路。
  - 建议 2（已置位短路先于 yield 检查，follow-on 轮含 yield 时本次路径不换世）：**部分采纳（不改代码顺序，补文档与注释语义）**——保留短路优先以防 follow-on 继续扩张旧世工具链；若该轮 yield 已提交，orchestrator 在非 `no_yield` 分支优先走 yield 完成链、不消费 `_contextHandoff`，下次 `preparePrompt` 清信号并由下一 invoke 边界水位检查兜底。已在方案设计 1 步骤 1 与代码注释写明。
  - 建议 3（并发去重空跑也消耗护栏槽位）：**采纳修复**——将 `tryConsumeContextAutoHandoff` 移入 `!alreadyHandedOff` 分支，去重跳过不再消耗槽位；新增测试锁定「5 次去重空跑后仍可真实换世满 3 次」，并修正原护栏测试使其真实走非去重分支。
- **第三轮 delta 复核（commit `578769312`，同一检视獭）**：结论 **`approve`**——4 条建议全部闭环（检视獭特别确认发现 1 的信号自带 `lockKey` 优于原建议、发现 2 的 `durable-session.ts:326` `waitForIdle` 源码注释实证了「follow-on run 排空后才返回」的严格串行保证），未引入新的严重问题，重对抗门维持 `确认治本`，前后 `git status --short` 均 clean。附带非阻塞提示：实现时 `afterTools` 的「已置位短路」与 `preparePrompt`「每次新 prompt 清信号」两条逻辑须一并交付（验证节「池化复位」用例已锁定）。
- **定稿状态**：方案审视与重对抗门均已通过；搭档于 2027-01-02 11:02 裁定取消 A/B 摘要策略选择——上下文交接就是封装好的一整套复杂动作（总结 + 降级机械等），直接调完整 `unifiedHandoff`（entry `8441e04f-d94f-4b3e-943f-d8368a849efc`）。方案据此删除未决问题与 60s 合成预算设计，进入开工确认阶段。

## 验证

### 最简实现检查

已过最简检查：复用 pi-durable 原生 `afterTools`/`terminate` 与 `unifiedHandoff` 全套封装，不新增 DB 表/字段、不加配置开关、不改阈值或锁超时常量。控制器与 `ContextHandoffStopTask` 收进单个 100 行级小模块 `context-handoff-stop.ts`（`DurableSession` 仅做接线、阈值 setter 与信号 getter），信号组装收敛为纯函数 `buildContextHandoffResult`，未引入新依赖或平行交接链。

### 验收标准（断言化）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 工具轮超阈值干净停车（外部可观察行为） | `npx vitest run tests/frameworks/agent/context-handoff-stop.test.ts` | PASS；超线轮 `faux.state.callCount === 1`（无下一次模型请求）、assistant toolCall 与 toolResult id 一一配对、`consumeContextHandoffSignal()` 首次非空二次为空 |
| 排队 followUp 的 follow-on 首工具轮短路（外部可观察行为） | `npx vitest run tests/frameworks/agent/context-handoff-stop.test.ts` | PASS；第 2 轮工具内把阈值抬至 10,000,000 后 follow-on 仍停车，`callCount === 2`、排队文本持久化于上下文、信号仍非空 |
| 池化复位与阈值清除语义 | `npx vitest run tests/frameworks/agent/context-handoff-stop.test.ts` | PASS；残留信号不跨 prompt 泄漏；省略键保持阈值、显式 undefined 清除阈值 |
| `length` 截断不再原地 no_yield 重试 | `npx vitest run tests/usecases/conversation/agent-turn-orchestrator/context-handoff-park.test.ts` | PASS；`attempts === 1`、invoke `status` 落 `completed`、零 `entry.retry`/`turn.complete`/`invoke.end`、`_contextHandoff` 与 tokenUsageDelta 原样返回 |
| 锁外走完整 `unifiedHandoff` 且锁 key 同源 | `npx vitest run tests/interface-adapters/context-handoff-invoker.test.ts` | PASS；真实 `unifiedHandoff` 收到 `session:room:conv-1:otter-1` 锁 key、走叙事合成与 `restartSession`；续跑参数仅 7 个白名单键；30 分钟 3 次护栏与并发世代去重按预期生效 |
| 类型/代码与测试门禁/文档 intent 门禁 | `npx tsc --noEmit -p tsconfig.json`、`npx eslint <改动文件>`、`npm run lint:tests`、`node scripts/lint-intent.mjs` | 全部退出码 0，无 error |

### 实际验证证据（2027-01-02 已执行）

- `npm run build`：通过（tsc + tsc-alias + connector closure check + 打包全过；worktree 的 `node_modules` 按仓库既有 worktree 惯例软链主仓依赖目录，前端 `web/dist` 亦已在 alpha 启动时构建）。
- 新增 A 类确定性测试 **3 个文件 20 条用例全部 PASS**（首轮处置由 17 增至 19，CI 房间注册回归修复后再增 1 条 Registry 多獭安装回归用例至 20）：
  - `tests/frameworks/agent/context-handoff-stop.test.ts`（9 条，其中 8 条为真实 `DurableSession` + pi-durable Harness + 临时 SQLite + `faux` 可控模型流，另 1 条为房间多獭共享 `Registry` 依次 install 回归测试）：超线干净停车且工具结果配对完整、未超线正常两轮完成、池化跨 invoke 信号复位与省略/显式 undefined 阈值语义、followUp 触发 follow-on 时的已置位短路（第 2 轮工具内抬高阈值至 1000 万仍停车且模型请求恒为 2 次）、`length` 超线后 L2 兜底组装；控制器含 `yield` 跳过、异常自捕获与信号组装优先级单测；房间多獭回归模拟 `RoomRuntimeManager.#installActor` 对两只獭的 `AgentChange.extensions` 依次 `install` 进同一 `Registry`，断言不抛 task 冲突且 `context-handoff-stop` 仅一份。
  - `tests/usecases/conversation/agent-turn-orchestrator/context-handoff-park.test.ts`（2 条）：`no_yield` 主分支与 `handleYieldRetry` 窄口保险均不原地重试、invoke 标 `completed`、不发终态/retry 事件、tokenUsage 落账并透传 `_contextHandoff`。
  - `tests/interface-adapters/context-handoff-invoker.test.ts`（9 条，含「并发去重空跑不消耗护栏槽位」；另修正原护栏用例传参 `turnStartSessionId: "sess-old"` 使其真正命中非去重的 `unifiedHandoff` 分支而非误走去重路径）：端到端真实 `unifiedHandoff` 验证 `lockKey` 透传与叙事合成/换世/续跑；`recoverTurnResult` 白名单 7 键（原参数塞满 `triggerMessageId/batchMaxSeq/images/yieldEntryId/assignmentRole/exactHandoffClaim` 验证零泄漏）；并发世代去重；30 分钟 3 次护栏 + `completeYieldedInvoke` 清零恢复；`conflict` 不裸重启（未换世写中文提示返回 null / 已被他人换世直接续跑）；非冲突异常 `selfRestartBareFallback` 保底续跑；`HandoffState` 显式时间戳窗口过期/跨 otter 隔离与 `PiSessionFactory.acquireSessionLock` 自定义锁 key 真实工厂测试。
- CI 房间回归修复后复验：`tests/usecases/conversation/yield-teams-checkpoint.test.ts` **24/24 PASS**（修复前本 worktree 10 failed / 14 passed，基线 `origin/main` 24/24 PASS 对照确认系本 PR 引入）；`context-handoff-stop.test.ts` + `context-handoff-invoker.test.ts` + `context-handoff-park.test.ts` + `room-runtime.test.ts` + `yield-teams-checkpoint.test.ts` 5 文件 **59/59 PASS**；`tests/frameworks/agent` + `tests/interface-adapters` + `tests/usecases/conversation` 三目录合计 **243 文件 2868 PASS / 3 skipped**，唯一失败 `mcp-oauth.test.ts` 在主仓干净 `origin/main` 单跑亦逐字复现（与既有记录一致的环境失败，非本 PR 引入）。
- 存量回归：`tests/interface-adapters/` 全目录 **103 文件 1103 PASS / 1 skipped / 0 FAIL**；orchestrator、`unified-handoff`、`durable-speak-yield`、`handoff-deadlink-smoke`、`durable-compaction-budget` 等合计 21 文件 223 PASS；新构建 `dist` 后 `durable-runtime`/`image-externalizer`/`native-mcp-peer` 全过。唯一 `mcp-oauth.test.ts > does not load shared authorization...` 失败在主仓未改基线（`/Users/orca/ai/otter-buddy`）逐字复现（期望 stderr `disabled outside`，实际 `Select an enabled OAuth-eligible HTTPS MCP...`），与本次改动无关。
- 门禁：`npx tsc --noEmit` 零错；改动源码与测试文件 `eslint` 零错；`npm run lint:tests`、`npm run lint:date-bombs`、`node scripts/check-criteria.mjs`、`node scripts/lint-intent.mjs` 全部 PASS。
- alpha 隔离实例真启动冒烟：`scripts/alpha.sh start --quick` 在独立端口 3184 成功启动并通过 `/api/settings` 健康探针，启动日志无 `SqliteError`/`fatal`，随后 `scripts/alpha.sh stop` 正常停止。
- **未执行项（如实标注）**：alpha 上驱动真实模型跑满 24 万 token 的长工具任务（验证节 6 原设想）未执行——需要真实模型消耗约 24 万输入 token 且依赖模型采样不确定性，不作为开 PR 前置依赖；对应路径已由上述可控模型流 + 真实 pi-durable/真实 `unifiedHandoff` 测试覆盖，合入后可由搭档在真实长任务上直接观察。

### 原计划测试设计对照（1–5 已落地）

1. **真实 `pi-durable` Harness + 临时 SQLite 集成测试**（参照 `tests/frameworks/agent/durable-compaction-budget.test.ts:40-70` 的 fake SSE wire + `createModels` 先例，可控 usage 序列）：
   - **主场景（inbox 无排队输入）**：同一 prompt 多轮工具调用，前轮 ctxTokens < 阈值（235k），某轮 > 阈值（242,269），断言超线轮全部工具真实完成并落库、toolResult 配对完整、下一次模型请求从未发出（mock 请求计数）、`DurableSession.prompt` 正常 resolve 不抛错、`consumeContextHandoffSignal()` 返回 `{ ctxTokens, threshold }` 且二次读取为空。
   - **终止边界带排队 followUp（锁定建议发现 2 窗口）**：超线工具轮执行期间向 inbox 投入 1 条 `followUp` 用户输入 → 断言该用户消息最终持久化在上下文条目中（不丢）、若触发 follow-on run 其进入的首个工具轮被「已置位短路」立即停车（不出现连续多轮工具调用）、`session.prompt` 最终正常 resolve 后信号仍存在且 `result.contextHandoff` 照常产出并触发换世流程。
   - **池化复位**：同 session 第二次低水位 prompt 不残留上一轮的 `contextHandoffSignal`。
   - **含 `yield` 轮**：超阈值轮含 `yield` toolCall（遍历 `entry?.model ?? []`）→ `afterTools` 不强制停车，走既有 yield 完成。
   - **尾量暴冲 + 投影断言**：assistant usage 239k、本轮 toolResult 极大使 `projectedCtx` 超阈值 → 在下一模型请求前停车；并显式断言钩子内 `conversation.context` 尾部包含本轮 toolResult marker。
   - **`length` 归一**：mock 返回 `stopReason='length'` 且 `ctxTokens > threshold` → 结果同样带 `contextHandoff`；低于阈值时 `contextHandoff` 为空。
2. **锁 key 同源测试**：spy `lockManager.acquire` 记录 `:1155` invoke 实际传入的锁 key，断言普通会话产出的 `result.contextHandoff.lockKey` 为 `session:${otterId}`、room 路由会话的 `lockKey` 与该次 invoke 实际加锁 key 逐字相等（`session:room:${conversationId}:${otterId}`）；`acquireSessionLock(otterId, customLockKey)` 对传入的 key 设置与复位 `handoffMode` 并加解锁，不传 `lockKey` 时仍为 `session:${otterId}`。
3. **orchestrator 测试**：`result.contextHandoff` 非空 → 不进入 `handleYieldRetry`、不发 `no_yield` 提醒、不 `recordAttempt('success')`；旧 invoke DB `status === 'completed'`（非 running/failed），`updateInvokeTokenUsage` 以本段增量调用，无 `turn.complete`/`emitInvokeEnd`；已提交 `yield` 优先走 completed。
4. **`agent-invoker` 测试**：换世后递归 `invokeConversationInner` 收到且仅收到白名单字段（断言不含 `triggerMessageId/batchMaxSeq/images/yieldEntryId/assignmentRole`）；`unifiedHandoff` 收到 `lockKey = signal.lockKey`（私聊与房间两例）；两次 `getActiveSession(otterId).id` 不同（模拟并发已换世）时不重复调 `unifiedHandoff` 直接续跑；30 分钟窗口满 3 次后第 4 次触线不调用 `unifiedHandoff`、写系统提示、invoke 行非 running；`completeYieldedInvoke` 后计数清零、`unifiedHandoff` 成功本身不清计数；`conflict` 类错误时不调 `selfRestartBareFallback` 裸重启覆盖他人。
5. **房间会话集成测试**：房间路由 invoke 触发 `_contextHandoff` → `unifiedHandoff` 以房间池锁完成换世 → 新世代递归 invoke 在 `room.sqlite` 下以新世代绑定开新 conversation（旧世代 conversation `isCurrent()` 为 false），新首轮 prompt 包含新 `session.summary` 档案摘要，窗口期用户消息不丢。
6. **alpha 隔离实例（`scripts/alpha.sh`）行为验证**：构造持续读大文件的真实工具任务使单 invoke 超 24 万，确认无截断红字报错、自动交接进度与续跑 `speak`/`yield` 正常完成。

## 改动范围（实现阶段以 PR diff 为准）

| 文件 | 操作 | 说明 |
|---|---|---|
| `src/frameworks/agent/context-handoff-stop.ts`、`src/frameworks/agent/durable-agent-change.ts`、`src/frameworks/agent/durable-session.ts` | 新增/修改 | `ContextHandoffStopTask`、`ContextHandoffStopController`（afterTools 判定/已置位短路/yield 跳过/尾量估算）、纯函数 `buildContextHandoffResult`（轮内信号优先 + `length` 超阈值兜底） |
| `src/frameworks/agent/durable-session.ts` | 修改 | 接线 `afterTools` 钩子并注册任务；`updateOptions`/`preparePrompt`/`consumeContextHandoffSignal` 管理 per-prompt 阈值与信号 |
| `src/frameworks/agent/pi-session-factory.ts` | 修改 | `acquireSessionLock` 支持可选 `lockKey`；`updateOptions` 注入阈值；组装结果时把信号与超阈值 `length` 归一为带 `lockKey` 的 `contextHandoff`（invoke 池锁 `:1155` 加锁逻辑不变） |
| `src/usecases/ports/sdk-invoke-port.ts` | 修改 | `acquireSessionLock?(otterId: string, lockKey?: string)`；结果类型加可选 `contextHandoff?: { ctxTokens: number; threshold: number; lockKey: string }` |
| `src/usecases/conversation/agent-turn-orchestrator/types.ts` | 修改 | `TurnResult` 增 `_contextHandoff?` |
| `src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts` | 修改 | `no_yield` 块内 `tryCompleteInvoke` 之后识别 `result.contextHandoff` 并按 5 步有界收敛收尾返回 `_contextHandoff`；`handleYieldRetry` 窄口保险 |
| `src/interface-adapters/agent-runtime/agent-invoker.ts` | 修改 | `unifiedHandoff` 透传可选 `lockKey`；`invokeConversationInner` 消费 `_contextHandoff`（`handleContextHandoffSignal`：护栏、并发去重、带 `lockKey` 换世、白名单续跑）；`completeYieldedInvoke` 包装清零计数 |
| `src/interface-adapters/agent-runtime/handoff-support.ts` | 修改（仅内存态） | `HandoffState` 增独立 `contextAutoHandoffWindows` Map 与查询/记录/清零方法 |
| `tests/frameworks/agent/context-handoff-stop.test.ts`、`tests/usecases/conversation/agent-turn-orchestrator/context-handoff-park.test.ts`、`tests/interface-adapters/context-handoff-invoker.test.ts` | 新增 | 上述验证节 1–4 的 20 条确定性测试（真实 `DurableSession`/pi-durable 与真实 `unifiedHandoff` 覆盖） |
