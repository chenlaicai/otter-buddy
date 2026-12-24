---
id: F20261224spkyl
title: speak/yield 并行竞态、二次 yield 误报与卡片在 speak 外硬拒修复
summary: "#2317 三处工具层误报/硬拒：①并行 speak+yield 时 yield 抢跑于异步落库误报未 speak；②交棒后 lastSpeakMessageId 清空而 speakBodiesThisTurn 残留，二次 yield 误报普通文本草稿；③卡片写在 speak 外被硬拒且当条助手文本不可改，重试死循环。修复：在途 speak Promise 集合 pendingSpeakTasks 供 yield 等待全部结算，新 speak 发起作废旧的 lastSpeakMessageId 并按发起序号择优写入，确保绑定最新成功发言而非旧记录；该场景提示重新 speak（roomYieldKey 一次 speak 只授权一次交棒）；移除卡片位置硬拒改为回执非阻断补发提醒，并修复 Durable message_start 缺 role 导致文本缓冲跨消息不清。"
change_type: fix
created_at: 2026-12-24
created_in_conversation: df954d6b-7b49-4465-9ce4-b0ec4fec3f70
intent:
  problem: speak/yield 工具层三处误报/硬拒导致海獭在交棒或发卡片时被卡死循环：并行 speak+yield 竞态误报未 speak、二次 yield 误报未提交草稿、卡片写 speak 外被硬拒且重试仍失败
  expected_effect: 并行 speak+yield 一次通过；二次 yield 收到明确可执行的重新 speak 指引；卡片写在 speak 外不再被拒而是照常落账并在回执提示补发卡片
  verify_by:
    type: behavior_check
---

# speak/yield 并行竞态、二次 yield 误报与卡片在 speak 外硬拒修复

## 背景与根因（对应 #2317）

### 1. 并行 `speak` + `yield` 竞态误报

`createToolsFactory` 的 `speak` 与 `yield` 是各自独立的 `execute` Promise。同一工具块内并行调用时，`yield` 的 `validateYieldExecution` 同步读取 `ctx.lastSpeakMessageId` 与 `ctx.speakBodiesThisTurn`。若 `speak` 尚在 `otterUseCase.createSpeakEntry`（异步落库）阶段，两者均为初始值（null / `[]`），于是 `validateMessageHasContent` 报「本轮尚未调用 speak」、`validateYieldExecution` 报「本轮没有任何可见发言（speak）」——尽管 `speak` 正在执行且随后成功落账。

### 2. 二次 `yield` 被误报为「普通文本草稿」

`yield` 校验通过并完成路由后，`publishYieldPresentation` 会在 `ctx.currentInvokeId === origin.invokeId && ctx.lastSpeakMessageId === origin.speakEntryId` 时把 `ctx.lastSpeakMessageId` 置为 `undefined`，但不清空 `ctx.speakBodiesThisTurn`（同 invoke 多次发言设计保留）。若模型在同一工具轮随后只发 `yield`（以为本轮已 speak 过）：

- `!ctx.lastSpeakMessageId` 成立 → 进入 `validateMessageHasContent`
- `ctx.speakBodiesThisTurn.length > 0` → 返回 `{ valid: true }`（提交态已通过）
- 随后普通文本草稿判断（对比本轮助手输出文本与 `bodies`）判为草稿 → 报「普通文本不会作为发言发出……」，与实际原因（上一次交棒已消费了 speak 记录）不符。

**为什么不能自动复用旧 `speakEntryId` 放行二次 yield**：`src/entities/message/message.ts` 的 `roomYieldKey(conversationId, invokeId, speakEntryId)` 与 `docs/architecture/db/schema.sql` 的 `UNIQUE INDEX idx_message_room_yield_key` 明确规定「一次 speak 对应一次交棒授权」。若复用旧 `speakEntryId`，第二次 yield 会与第一次落同一个 `roomYieldKey`，产出错误的房间交棒。正确语义是：**每次交棒必须配一次新的 speak**。修法是让报错提示把这件事说清楚，而不是静默重放。

### 3. 「卡片写在 speak 正文外」硬拒卡死

`validateSpeakBody` 原实现在 `turnAssistantText` 中检测到卡片围栏（`hasCardFences`，基于 remark AST 只认 `lang` 为 `html-card` 或 `html-card-play` 的围栏节点，不含散文/行内代码/`html-card-reply`/纯 `html` 代码块）且 `cleanBody` 不含卡片节点时返回错误。模型在工具参数里只改了 `body`、改不了自己已经流出的助手消息文本（`turnText` 在同一 invoke 内跨助手消息累积（invoke 入口才重置）），于是重发多少次 `speak(body)` 都还是命中同一个 `hasCardFences` 硬拒——典型死循环。且助手正文举例时写出的 `html-card` 示例围栏也会被当作「漏发的卡」提示。

## 方案设计

### A. 在途 speak 集合 + 最新发起序号判定 + 正文按 ID 索引，打通并行与连续交棒

- `src/usecases/ports/agent-tools.ts` 与 `src/frameworks/agent/tool-builder.ts`：
  - `ToolContext` / `InvokeRegister` 维护三项 invoke 级状态（在 `createInvokeRegister` 与 `resetInvokeRegister` 初始化，`createToolContext` 以 getter 暴露）：
    - `pendingSpeakTasks: Set<Promise<void>>`：在途 speak 落账 Promise 集合；
    - `speakCommitOrder: { nextSeq: number }`：speak 发起序号计数器；
    - `speakBodyById: Map<string, string>`：成功落库的 `entry.id -> cleanBody` 映射，供下游按交棒 `speakEntryId` 精确取同源正文。
  - 同时 `createTools` 入口调用 `ensureSpeakSyncFields(ctx)` 同步兜底初始化这三件套——即使外部手写 `ToolContext` 漏传可选字段也一次性补齐普通实例（生产 getter 返回非空实例时不赋值），杜绝因可选字段缺失导致等待/顺序保护静默失效。
  - `createTrackedSpeakEntry`（供 `speak` 的 `execute` 调用）在首个 `await` 之前同步执行：
    1. `seq = ++ctx.speakCommitOrder.nextSeq`，并将 `ctx.lastSpeakMessageId` 重置为 `undefined`——新发言发起即作废旧的待交棒标记。
    2. 创建内部永不 reject 的 `ready` Promise 加入 `pendingSpeakTasks`。
    3. 落库成功后 `markSpeakCommitted` 总是把正文写入 `speakBodyById` 并 push `speakBodiesThisTurn`；**仅当 `ctx.speakCommitOrder.nextSeq === seq`（本条仍是当前最新发起的那次 speak）才写入 `lastSpeakMessageId`**。
       - 并发 A、B 均成功：B 发起更晚（nextSeq=2），无论 B 先完成还是 A 后完成，`lastSpeakMessageId` 最终都是 B（A 完成时 `1 !== nextSeq` 不覆盖）。
       - 最新发起的 B 落库失败（无论 A 已落账还是 A 仍在途随后落库成功）：B 不写且作废了旧 ID，A 因 `seqA !== nextSeq` 也不回退写入 → `lastSpeakMessageId` 保持空 → yield 明确报错而不回退错交 A。
    4. `finally` 先从集合 `delete(ready)` 再 `resolveSpeakReady()`，不死等、不放行未结算的在途任务。
  - `validateYieldExecution` 只要发现 `ctx.pendingSpeakTasks` 非空就循环 `await Promise.all(Array.from(set))` 直到集合清空，再执行原校验。
  - 下游 L2 `merge_target` 绑定与未绑定提醒（`resolveYieldMergeTarget` / `hasUnboundMergeCard`）改用本次交棒的 `sourceRef`（即 `speakEntryId`）从 `speakBodyById` 取正文（测试手工构造无 Map 记录时回退数组尾项），保证交棒 ID 与用于校验 PR URL/卡片字面量的正文是同一条 speak，不再各自按不同顺序取记录。

### B. 二次 yield 的准确错误指引

`validateMessageHasContent` 中：`ctx.lastSpeakMessageId` 非空时直接通过；为空但 `ctx.speakBodiesThisTurn` 非空时（可能是已被上一次交棒消费，也可能是最近一次 speak 落库失败，使用不声称已提交的中性表述），返回 `valid: false` 文案：

> 当前没有已就绪的新交棒发言（每次交棒对应一条新的 speak 记录）：可能是上一条发言已随交棒提交，也可能是最近一次 speak 尚未成功落库。请再调用一次 speak(body) 说明本次要交棒的内容，然后立即 yield（若刚收到 speak 报错回执，按其原因调整后重发即可）。

普通文本草稿判断保留给 `speakBodiesThisTurn.length === 0` 的分支（本轮完全没调用过 speak、只写了普通文本的场景）。领域依据：`roomYieldKey(conversationId, invokeId, speakEntryId)`（`src/entities/message/message.ts` 与 `idx_message_room_yield_key` 唯一索引）决定一次 speak 只授权一次交棒，因此不能静默复用旧 speakEntryId。

### C. 卡片在 speak 外：硬拒 → 落账 + 回执提醒，并修正 Durable 文本缓冲边界

- `tool-helpers.ts`：`validateSpeakBody` 只保留空 body、卡数超预算、单卡超体积、base64 内嵌资源四项校验（`turnText` 在同一 invoke 内跨助手消息累积，invoke 入口才重置）。新增导出 `hasCardOutsideSpeak(turnAssistantText, cleanBody)`：`cleanBody` 含卡片节点返回 false；否则用 `hasCardFences(turnAssistantText)`（同样走 remark AST 的 `collectCardFenceNodes` 计数，只认 `html-card` / `html-card-play` 围栏）判定。
- `tool-factory.ts`：`buildSpeakSuccessResponse` 在落账成功后计算 `hasCardOutsideSpeak(ctx.getTurnAssistantText?.(), cleanBody)`，为真时在回执文本追加非阻断提示（告知搭档只看到文字没看到卡片，请用 `speak` 的 body 围栏补发；同时说明「只想发纯文字或围栏只是代码示例/引用说明可忽略」）。
- **文本缓冲按助手消息隔离的修复**：`getTurnAssistantText` 读取 `InvokeRegister.turnText.text`，本意是「当前这条助手消息的文本」（`agent-event-utils.ts` 的 `updateTurnText` 在 `message_start` 且 `role === 'assistant'` 时清零）。但 Durable 路径 `DurableEventStream.applyAssistant` 原实现发出的 `message_start` 只含 `{ type: 'message_start' }` 不带 `message`/`role`，导致同一 invoke 内后续助手消息开始时缓冲未清零，已补发的卡片残留下来污染后续纯文字 `speak` 的回执提醒。修复：
  - `durable-event-stream.ts`：`applyAssistant` 的 `message_start` 事件携带完整 `message: { ...message, role: 'assistant' }`（该流中只有 assistant 消息发 `message_start`，toolResult 不发）。
  - `agent-event-utils.ts`：`updateTurnText` 的 `message_start` 分支对 `msg` 缺失或 `msg.role === undefined` 的兼容形态同样清零；`role` 为 `'user'` / `'toolResult'` 时仍不清零（由 `turn-text-buffer.test.ts` 锁定）。
- `html-card-contract-tool.ts` 与 `speak` description：契约文案同步为「建议写在 body 内；写在外层助手消息时仍照常保存正文并在回执 message 提醒补发卡片」。

### Modification-Class 声明与分类理由

声明：`Modification-Class: narrow-fix`（修法决策树①既有语义内修）。

理由：本 PR 修复的是既有「speak 落账标记 + yield 提交校验 + speak 外卡片提示」语义的竞态与误判，未新增独立业务机制或新守卫。`pendingSpeakTasks` 集合与 `speakCommitOrder` 只是 invoke 寄存器内对原有 `lastSpeakEntryId` / `speakBodies` 落账状态同步方式的生命周期实现细节（同 invoke 写入、`finally` 自清、新 invoke `resetInvokeRegister` 重置），不改变任何决策者归属（模型仍按原协议 speak→yield 交棒，机械等待替代原竞态误报），也不改变深潜结构。即使按「新增共享状态生命周期」从严审视，上述四要素亦在此完整交代。

## 影响面与兼容

- 不改动 `roomYieldKey` 与消息落库幂等模型，不放宽「一次 speak 一次交棒」约束。
- 受限档（`externalRestricted=true`）`yield` 同样调用 `validateYieldExecution`（仅 `legacyUserReturn` 参数为 true 影响参数校验），因此并行 speak+yield 的等待保护对受限档同样生效。
- 存量单测 `tests/interface-adapters/tool-helpers.test.ts` 中两条断言原硬拒行为的测试已更新为新契约。

## 测试验证

`tests/interface-adapters/agent-runtime/tools/speak-yield-race.test.ts`（7 例）：

1. 并行 `Promise.all([speak.execute, yield.execute])`（模拟延迟落库）→ speak 成功返回 `details.entryId`，yield `isError` 为 falsy 且回执文本含「交棒」（修复前失败）。
2. `speak → yield` 成功后再次单独 `yield` → `isError: true`，错误含「每次交棒对应一条新的 speak」，且不含「普通文本草稿」、不含「尚未落账」（修复前失败）。
3. 当前助手文本含 ```html-card 但 `speak(body)` 纯文字 → speak `isError` 为 falsy，回执含「已记录发言」与「提示」，随后紧邻 `yield` 正常通过（修复前失败）。
4. `createSpeakEntry` 抛错时并行 `yield` 不死等，返回 `isError: true` 含「普通文本草稿」指引。
5. 已有旧发言 `entry-A` 落账时，新发言 B 在途 + `yield`：B 落库前 `createYieldEntry` 不被调用；B 落库后 yield 成功且 `createYieldEntry` 收到 `speakEntryId === 'entry-B'`（回归初轮 review 严重 1 场景①）。
6. 已有旧发言 A 时新发言 B 落库失败：`yield` 返回 `isError: true`，`createYieldEntry` 零调用（绝不回退错交旧 A），在途集合最终清空（回归严重 1 场景②）。
7. 并行两条 speak 乱序落库（后发 B 先成功、先发 A 后成功）：交棒绑定发起更晚的 B（`entry-later`），不被 A 覆盖倒退（回归严重 1 场景③）。

`tests/frameworks/agent/turn-text-buffer.test.ts` 新增 Durable 事件流集成测试：真实 `DurableEventStream` + `createEventHandler` 串起 `updateTurnText`——第一条助手消息含外层卡收到提醒 → 第二条助手消息补发完整卡无提醒 → 第三条助手消息纯文字 `speak` 不再收到旧卡提醒（回归严重 2）。

验证结果：上述相关测试 39 个文件 525 个测试全部通过（新增第 8 例「A、B 同时在途 B 先失败 A 后成功不回退交 A」与 `matter-yield-registration.test.ts` 乱序落库 L2 merge_target 一致性用例），`npx tsc --noEmit` 与改动文件 eslint（0 error）通过。`mcp-oauth` 等子进程测试在本 worktree 报 `Error: build` 属缺独立构建产物环境差异（主仓基线同跑亦不依赖本改动代码），留 CI 全量环境复核。
