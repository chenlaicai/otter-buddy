---
id: F20261224spkyl
title: speak/yield 并行竞态、二次 yield 误报与卡片在 speak 外硬拒修复
summary: "#2317 三处工具层误报/硬拒：①并行 speak+yield 时 yield 抢跑于异步落库（lastSpeakMessageId 未赋值）误报未 speak；②speak→yield 后 lastSpeakMessageId 清空而 speakBodiesThisTurn 残留，二次 yield 误报普通文本草稿；③卡片写在 speak 外被硬拒且 turnAssistantText 不可改，重试死循环。修复：①ToolContext 增 pendingSpeakTask，yield 校验先 await 在途 speak；②该场景返回明确指引请再调 speak(body)（roomYieldKey 决定一次 speak 只授权一次交棒，不复用旧记录）；③validateSpeakBody 移除卡片位置硬拒，改为落账回执追加补发提醒并同步契约文案。"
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

`validateSpeakBody` 在 `turnAssistantText` 检测到 `hasCardFences`（```html-card / ```html-card-play 或 ```html 等裸围栏）且 `cleanBody` 不含卡片时返回 `valid: false`。模型在工具参数里只改了 `body`、改不了自己已经流出的助手消息文本（`turnAssistantText` 只增不减、随会话累积），于是重发多少次 `speak(body)` 都还是命中同一个 `hasCardFences` 硬拒——典型死循环。且正文中举例写了代码围栏、或历史消息里出现过的围栏片段也可能触发误判。

## 方案设计

### A. `pendingSpeakTask` 打通并行竞态

- `src/usecases/ports/agent-tools.ts`：`ToolContext` 新增可选 `pendingSpeakTask?: Promise<void>`。
- `src/frameworks/agent/tool-builder.ts`：`InvokeRegister` 增加 `pendingSpeakTask: Promise<void> | null`，在 `createInvokeRegister` / `resetInvokeRegister` 初始化/重置，并在 `createToolContext` 以 getter/setter 透传。
- `src/interface-adapters/agent-runtime/tools/tool-factory.ts`：
  - `speak` 的 `execute` 在首个 `await` 之前创建 `new Promise<void>((resolve) => { resolveSpeakReady = resolve; })` 并赋给 `ctx.pendingSpeakTask`。Promise 体内部不 reject，`finally` 中 `resolveSpeakReady()`，确保落库抛错时并行的 `yield` 不死等。
  - `validateYieldExecution` 在 `!ctx.lastSpeakMessageId && ctx.pendingSpeakTask` 时 `await ctx.pendingSpeakTask.catch(() => {})` 后继续原校验。若 `speak` 成功，此时 `lastSpeakMessageId` 已就位，`speakBodiesThisTurn` 已 push，校验正常通过；若 `speak` 失败，走原有明确报错。

### B. 二次 yield 的准确错误指引

`validateMessageHasContent` 中调整分支顺序：先判 `ctx.lastSpeakMessageId`（有则 valid），再判 `ctx.speakBodiesThisTurn.length > 0`——此时 `lastSpeakMessageId` 必为空，说明本 invoke 的 speak 已被前一次交棒消费，返回 `valid: false` 并附明确原因与下一步指令：

> 本 invoke 的 speak 已完成过一次交棒（每次交棒对应一条新的 speak 记录）。若要再次 yield 交棒，请再调用一次 speak(body) 提交本轮要交棒的内容；仅重发 yield 不会通过校验。

普通文本草稿判断保留给 `speakBodiesThisTurn.length === 0` 的分支（本轮完全没调用 speak、只写了普通文本的场景）。

### C. 卡片在 speak 外：硬拒 → 落账 + 回执提醒

- `tool-helpers.ts`：从 `validateSpeakBody` 移除该硬拒；新增导出纯函数 `hasCardOutsideSpeak(turnAssistantText, cleanBody)`（判定条件与原硬拒一致：`hasCardFences(turnAssistantText)` 且 `!hasCardFences(cleanBody)`）。保留原硬拒里的「围栏误报排查提醒」（针对 `hasCardFences(cleanBody)` 但解析不到有效卡片节点的场景，那条报错的下一步动作是模型改 `body` 里的围栏写法，可自愈，故保留）。
- `tool-factory.ts`：`speak` 落账成功后计算 `hasCardOutsideSpeak`，若为真，在正常 JSON 回执的 `message` 字段末尾追加非阻断提示（告知正文已保存、卡片不会作为卡片渲染、如需卡片用 `speak` 正文 ` ```html-card ` 围栏重发）。
- `html-card-contract-tool.ts`：`get_html_card_contract` 的契约说明同步改为「建议写在 speak body 内；若疑似写在外层助手消息而 body 内没有，speak 仍会照常保存正文，并在回执 message 中提示补发卡片（不再拒绝保存）」——工具说明与实际行为保持一致。

## 影响面与兼容

- 不改动 `roomYieldKey` 与消息落库幂等模型，不放宽「一次 speak 一次交棒」约束。
- 受限档（`externalRestricted=true`）`yield` 同样调用 `validateYieldExecution`（仅 `legacyUserReturn` 参数为 true 影响参数校验），因此并行 speak+yield 的等待保护对受限档同样生效。
- 存量单测 `tests/interface-adapters/tool-helpers.test.ts` 中两条断言原硬拒行为的测试已更新为新契约。

## 测试验证

新增 `tests/interface-adapters/agent-runtime/tools/speak-yield-race.test.ts`（4 例）：

1. 并行 `Promise.all([speak.execute(...), yield.execute(...)])`（模拟 `createSpeakEntry` 延迟落库）→ speak 成功、yield `details.success === true` 且返回同一 `speakEntryId`（修复前失败）。
2. `speak → yield` 成功后只调第二次 `yield` → `success === false`，错误含「每次交棒对应一条新的 speak 记录」与「请再调用一次 speak(body)」，不再含「普通文本」（修复前失败）。
3. 助手消息带 ```html-card 但 `speak(body)` 纯文本 → speak 不报错（`isError` 为 falsy），回执含「已记录发言」与补发「提示」，随后紧邻 `yield` 正常通过（修复前失败）。
4. `createSpeakEntry` 抛错时并行 `yield` 不死等（返回 `isError: true` 指引补 speak 的错误）。

回归：`tests/interface-adapters/agent-runtime/tools/`、`tool-helpers.test.ts`、`tool-builder.test.ts`、`html-card-contract.test.ts` 等 100 个测试全绿；`npx tsc --noEmit` 通过。
