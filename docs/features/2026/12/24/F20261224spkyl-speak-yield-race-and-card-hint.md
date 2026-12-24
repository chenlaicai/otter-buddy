---
id: F20261224spkyl
title: 移除 yield 必须先 speak 的前置强校验，修复卡片写在 speak 外的硬拒死循环
summary: "按搭档 2026-12-24 拍板移除 yield 前必须先 speak 的强制校验：yield 只负责路由交棒，与 speak 完全解耦——并行 speak+yield 互不等待、未 speak 文本/连续 yield/speak 失败均不再拦截 yield；保留紧邻同目标无进展重放的幂等保护、受保护路径能力边界与 L2 合入卡绑定，并让无 speak 交棒在链引擎层带 fallback 正文照常投递。同时把卡片写在 speak 正文外从硬拒改为落账+回执非阻断提醒，并修复 Durable message_start 缺 role 导致助手文本缓冲跨消息不清的问题。"
change_type: fix
created_at: 2026-12-24
created_in_conversation: df954d6b-7b49-4465-9ce4-b0ec4fec3f70
intent:
  problem: yield 强制绑定「本轮已有新落账 speak」前置闸导致正常交棒被误拒（并行 speak 未落完库误报未 speak、二次 yield 报普通文本草稿），且卡片写在 speak 外硬拒后模型改不了已流出助手文本形成重试死循环
  expected_effect: yield 不再因未 speak 拒绝执行，与 speak 并行互不阻塞；同一 invoke 紧邻重复交同一棒仍幂等拦截；卡片写在 speak 外照常落账并在回执提醒补发
  verify_by:
    type: behavior_check
---

# 移除 yield 必须先 speak 的前置强校验，修复卡片写在 speak 外的硬拒死循环

## 背景与决策变更

最初针对「并行 speak+yield 误报未落账」「二次 yield 误报普通文本草稿」「卡片在 speak 外硬拒」做过一轮「等待在途 speak + 按最新发起序号绑定 `lastSpeakMessageId` + 每次交棒必须配新 speak」的方案。第一轮异体对抗审视通过后，搭档明确指出：

> 「我觉得 yield 不是一定要发言的，他们之间是不需要强绑定的。现在为什么还要强绑定？如果 2327 只是解决我们 found 的这些问题，为什么不直接移除这个规则，而是在加新规则？所以我现在在问你：原来为什么要加这个规则？」

追溯原规则来源：旧 `validateYieldExecution` / `claimYieldCommit` 把「一次 speak 对应一次交棒授权」当作领域前提（源于早期房间自建交棒账本 `roomYieldKey` 与防口头承诺不交棒守卫）。但：

1. **房间自建交棒账本已在主干移除**：`roomYieldKey` 在当前代码中仅剩无调用方的定义（#2295 移除房间自建交棒账本后，交棒统一走原生 followUp/steer），`speakEntryId` 只是普通 metadata，无唯一索引约束。
2. **yield 的本质是路由交棒**（把行动权交给指定参与者），不是「朗读一段正文」。模型可以直接交棒让接收方看对话上下文，也可以连发多次交棒给不同对象。把「必须先有新 speak」做成硬闸属于过度防御，只会制造误报（并行时序、二次交棒）。
3. **过度防御机械闸本就应拆**：与主干近期「移除过度防御机械闸」方向一致。搭档拍板：**直接移除 yield 必须先 speak 的规则**，不与 speak 强绑定。

## 方案设计

### A. yield 与 speak 完全解耦（移除前置强校验）

- **工具层 `tool-factory.ts`**：
  - 删除 `validateYieldExecution` 与 `validateMessageHasContent` 对 `lastSpeakMessageId` / `speakBodiesThisTurn` / 助手文本是否已落库的强制校验；普通路径 `yield` 不再检查是否先调用过 speak、不等待在途 speak、不消费 `lastSpeakMessageId`。
  - 移除首版补丁引入的 `pendingSpeakTasks` / `speakCommitOrder` / `markSpeakCommitted` 等待与序号覆盖机制（不再需要），`ToolContext` 与 `createInvokeRegister` 同步还原干净。
  - **保留的边界**（与「必须先 speak」无关）：
    - `expects_partner_decision` 仅在 `to` 含 `user` 时合法、必填 `reason`（`interrupt` 模式）、`to` 非空、目标为有效参与者（`validateTargets`）；
    - L2 合入卡绑定与未绑定提醒（`resolveYieldMergeTarget` / `hasUnboundMergeCard`）照常从 `speakBodyById` / `speakBodiesThisTurn` 读取本轮已落库正文，仅作 metadata 附加，不拦截 yield；
    - 受保护路径（`protectedRoute` / 受限档 `externalRestricted`）保留各自原有的执行权与目标校验。
  - `yield` 工具 description 同步改为「只负责路由交棒，不强制先 speak」；SPEAK 前 guidance 中原「本轮未落账 speak 时 yield 会被拒绝」的过期表述一并删除。
- **持久化提交层 `invoke-terminal-writes.ts`（`claimYieldCommit`）**：
  - 删除 `AND EXISTS (... entry_type='speak' ... sequence_num = MAX(...))` 强制最新 speak 子查询；移除 `speakEntryId` 参数，仅保留归属校验（本会话/本 invoke/本 otter 非 system）与 `completionSummary` / `yieldTargets` 落库。
  - **幂等保护（防无进展重放，不是发言前置闸）**：同一 `(conversation_id, invoke_id)` 内，若本次 `yield_targets` 与最近一条 entry 的 `yield` 相同且中间没有任何新 entry（紧邻重复交同一棒），`NOT EXISTS` 拒绝重复落账。若两次交棒目标不同（先交 A 再交 B），或跨 invoke 交棒，均正常放行。
  - `send-entry.ts` / `entry-repository.ts` / `sqlite-entry-repository.ts` / `otter-tool-client.ts` 同步清理仅用于该前置闸的 `speakEntryId` 透传参数（`mergeTarget` 绑定与 `markYieldUndecided` 仍使用各自所需字段，保持不变）。

### B. 链引擎交棒投递解耦，同时保留显式 speak 锚点防伪边界

移除工具层前置闸后，必须保证「没有新 speak 的 yield」在链引擎层不会静默丢派发。排查发现 `src/usecases/conversation/dispatch-chain-engine.ts` 的 `mapCommittedTargets` 原本写着 `if (liveRoute && !source) return [];`——当 `readYieldSpeech` 找不到可交付的 speak 正文时会返回空列表且不投递。

修改 `dispatch-chain-engine.ts`：

- **区分显式锚点与无锚交棒**：`hasExplicitAnchor = event.speakEntryId !== undefined || entry.metadata?.yieldSpeakEntryId !== undefined`。
  - **显式绑定了 speak 锚点但校验失败**（跨会话、跨 invoke、非本人发言、锚点错配或查询异常）：维持原有安全契约，**拒投（`return []`）并发出「未能校验对应发言」系统提示**——防止伪造/错配锚点造成跨会话串话（原 `dispatch-chain-engine.test.ts` 严格发言锚测试全部不改并通过）。
  - **未显式绑定锚点**（无 speak 直接 yield）：照常把 `hop.otterId` 纳入投递目标，若 `getLegacyYieldSpeech` 查得到合格近期发言则沿用其正文，否则用新增的 `renderYieldWithoutSpeech`（优先取 `metadata.yieldReason`，无则写「（本次交棒未附带 speak 正文，背景请查看对话上下文。）」，并附标准链式交棒头与工作号指引）生成投递文本，通过 `admitCommittedYield` 真实派发，且不产生错误系统提示。受保护路径（`!liveRoute`）维持原有语义不变。

### C. 卡片写在 speak 外：硬拒 → 落账 + 回执非阻断提醒（保留）

此项与 yield 解耦无关但同属交棒/发言摩擦，保留已验证修复：

- `tool-helpers.ts`：`validateSpeakBody` 去掉「卡片写在 speak 正文外」硬拒，保留空 body、卡数预算、单卡体积、base64 内嵌四项校验；新增 `hasCardOutsideSpeak(turnAssistantText, cleanBody)`（基于 remark AST 只识别 `html-card` / `html-card-play` 围栏）。
- `tool-factory.ts`：`buildSpeakSuccessResponse` 在落账成功后若检测到 `hasCardOutsideSpeak`，在回执中追加非阻断提示，引导模型用 `speak` 的 `body` 围栏补发（纯文字或示例引用可忽略）。
- **Durable 文本缓冲按助手消息隔离**：
  - `durable-event-stream.ts`：`applyAssistant` 的 `message_start` 事件携带完整 `message: { ...message, role: 'assistant' }`（原先只发 `{ type: 'message_start' }` 导致 `updateTurnText` 因 `role !== 'assistant'` 不清零，跨消息残留旧卡文本）。
  - `agent-event-utils.ts`：`updateTurnText` 对 `msg` 缺失或 `msg.role === undefined` 的兼容形态同样清零；`user` / `toolResult` 消息不清零（`turn-text-buffer.test.ts` 锁定）。

## 影响面与兼容

- `roomYieldKey` 已无调用方、无唯一索引，移除 `speakEntryId` 必填/最新校验不影响数据库约束。
- 受限档（`externalRestricted=true`）与主路径一致，同样不再强制先 speak。
- 既有单测中专门断言「未落账 speak 拒绝 yield」「二次 yield 报草稿」「未 speak 普通文本交棒报错」「旧 speak 归属拒绝」的用例属于被移除规则的契约测试，本次同步改为正向断言；同一 invoke 紧邻重复交同一棒的幂等测试、触发器回滚后重试成功的测试继续保留并通过。
- L2 合入卡绑定（`mergeTarget`）继续工作，`matter-yield-registration.test.ts` 相关用例全部通过。

## 测试验证

- `tests/interface-adapters/agent-runtime/tools/speak-yield-race.test.ts`（5 例正向）：
  1. 并行 `speak`（人为延迟 40ms 落库）+ `yield` → yield 5ms 内先返回成功（不等 speak），speak 随后落账成功；
  2. 助手普通文本未走 speak → 直接 yield 成功，不报错；
  3. 连续两次 `yield` 不补 speak → 两次均成功，`lastSpeakMessageId` 不被清空；
  4. `speak` 落库抛错失败 → 随后的 `yield` 照常成功；
  5. 卡片在 speak 外收到提醒后再 yield → 通过，不误报。
- `tests/interface-adapters/agent-runtime/tools/yield-orphan-text.test.ts`（2 例）：没有 `lastSpeakMessageId` 的孤儿文本直接交棒成功；带 reason 的 `yield` 直接把原因落进 metadata 并返回成功。
- `tests/interface-adapters/agent-runtime/tools/yield-handoff.test.ts`（13 例）：
  - 同一 invoke 紧邻重复交同一棒 `claimYieldCommit` 第二次返回 `false`（不重复落库），新 invoke 不开 speak 也返回 `true`；
  - SQLite 触发器拒绝写入后回滚，清除触发器后同会话重试成功（不再要求重新 speak）；
  - 交棒层不再消费 `lastSpeakMessageId`（有旧 speak 时不清空）。
- 链引擎单测：新增 `tests/usecases/conversation/dispatch-yield-without-speak.test.ts`（2 例：无锚点无 speak 时 `admitCommittedYield` 收到兜底文本投递、带 `yieldReason` 时携带 reason 且不写兜底句）；原 `dispatch-chain-engine.test.ts`（79 例，含 6 种严格发言锚场景）原样通过。
- 链路与集成测试：`dispatch-committed-yield-e2e.test.ts`、`room-yield.test.ts`、`durable-speak-yield.test.ts`、`turn-text-buffer.test.ts`、`matter-yield-registration.test.ts`、`tool-helpers.test.ts` 全部通过；`tsc --noEmit` 通过。
