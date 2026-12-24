---
id: F20261224spkyl
title: 移除 yield 必须先 speak 的前置强校验，修复卡片写在 speak 外的硬拒死循环
summary: "按搭档 2026-12-24 拍板移除 yield 前必须先 speak 的强制校验：yield 只负责路由交棒，与 speak 解耦——并行 speak+yield 互不等待、未 speak 文本/连续 yield/speak 失败均不再拦截 yield；保留同目标同理由紧邻重复交棒的幂等保护、显式 speak 锚点防伪边界与 L2 合入卡单次绑定（防后续事项串绑旧卡），无锚无 speak 交棒走兜底正文照常投递。卡片写在 speak 外从硬拒改为落账+回执提醒，并修复 Durable message_start 缺 role 导致缓冲跨消息不清。"
change_type: fix
created_at: 2026-12-24
created_in_conversation: df954d6b-7b49-4465-9ce4-b0ec4fec3f70
intent:
  problem: yield 强制绑定「本轮已有新落账 speak」前置闸导致正常交棒被误拒（并行 speak 未落完库误报未 speak、二次 yield 报普通文本草稿），且卡片写在 speak 外硬拒后模型改不了已流出助手文本形成重试死循环
  expected_effect: yield 不再因未 speak 拒绝执行，与 speak 并行互不阻塞；紧邻且同目标同理由的重复交棒仍幂等拦截；卡片写在 speak 外照常落账并在回执提醒补发
  verify_by:
    type: behavior_check
---

# 移除 yield 必须先 speak 的前置强校验，修复卡片写在 speak 外的硬拒死循环

## 背景与决策变更

最初针对「并行 speak+yield 误报未落账」「二次 yield 误报普通文本草稿」「卡片在 speak 外硬拒」做过一轮「等待在途 speak + 每次交棒必须配新 speak」的方案。搭档拍板推翻强绑定思路：

> 「我觉得 yield 不是一定要发言的，他们之间是不需要强绑定的。现在为什么还要强绑定？……为什么不直接移除这个规则，而是在加新规则？」

依据：房间自建交棒账本已在主干移除（`roomYieldKey` 仅剩无调用定义，无唯一索引），yield 本质是路由交棒而非朗读发言。因此直接拆除 yield 前置 speak 闸，不额外等待/序号机制；同时保留与「先 speak 义务」无关的防串话、防重放和防伪边界。

## 方案设计

### A. yield 与 speak 解耦（移除前置强校验）

- `src/interface-adapters/agent-runtime/tools/tool-factory.ts`：
  - 移除 `validateYieldExecution` / `validateMessageHasContent` 对 `lastSpeakMessageId` / `speakBodiesThisTurn` / 助手草稿文本的拦截；不等待在途 speak、不消费 `lastSpeakMessageId`。
  - 保留无关边界：`to` 非空有效参与者校验、interrupt 必填 `reason`、`expects_partner_decision` 仅 `user`、受保护路径（`protectedRoute` / `externalRestricted`）能力边界。
  - `yieldReason` 不再仅限 interrupt 模式传递：任何模式下非空 `reason` 都会传给落库（修复 queue 模式丢 reason）；`yield` 落库的 `speakEntryId` 仅作可选参考 metadata，不再作为交棒前提。
  - L2 合入卡绑定与提醒（`resolveYieldMergeTarget` / `hasUnboundMergeCard`）从最近一条同源 speak 读取正文，且**同一 `sourceRef` 的合入卡在一个 `ctx` 生命周期内只自动绑定一次**（`mergeTargetBoundSpeakIds` Set 在 `committedCtx` 浅拷贝间共享引用）：后续不补新 speak 就另一件无关 L2 事项拍板时，不会把旧 PR 卡错挂到新事项上，也不会误报「merge_target 未绑定」。
- `src/usecases/conversation/yield-entry-commit.ts`：
  - `buildYieldEntry` 的 metadata 非空条件纳入 `input.yieldReason`（此前 queue 模式只有 reason 时 metadata 整体为 null）。
  - 提交被拒错误文案改为「当前回合不能交棒：同一目标刚完成紧邻交棒（重复提交已拦截），或当前回合已结束/中断、执行权归属已变更。」——不再误导模型去补发 speak。
- `src/frameworks/db/conversation/invoke-terminal-writes.ts`（`claimYieldCommit` 的 `YIELD_WHERE`）：
  - 删除要求 `MAX(sequence_num)` 为最新 speak 的 `EXISTS` 子查询。
  - **幂等保护（防无进展重放，不是发言前置闸）**：同一 `(conversation_id, invoke_id)` 内，若最近一条非 `invoke_end` entry 是 `yield`，且 `yield_targets`、metadata 的 `yieldReason` 与 `replyToYield` 均与本次一致、且其后无其它非 `invoke_end` 新 entry，则拒绝重复落账。
  - 三个关键细节（对应首轮审视 S1/S3/S4 与二次语义核验）：
    1. 比较时排除 `entry_type = 'invoke_end'`：房间交回 user 在同一事务内紧跟写入 `invoke_end`，不排除会把第一次交棒的终态条目当成「新进展」导致重放再写一组终态。
    2. `yieldReason` 参与比较：同一回合连呈两件不同 reason 的 L2 拍板（同交回 user）属于不同事项，不被误拒。
    3. 工具层对解析后的 `resolvedIds` 排序规范化：逻辑目标集合相同仅排列不同的紧邻重试命中同一幂等键。
- `claimYieldCommit` 的 `speakEntryId` 参数透传链清理与 `mergeTarget`/`replyToYield` 无关参数保持原样。

### B. 链引擎交棒投递解耦与显式锚点防伪并存

`src/usecases/conversation/dispatch-chain-engine.ts`：

- **区分显式锚点与无锚交棒**：`hasExplicitAnchor = event.speakEntryId !== undefined || entry.metadata?.yieldSpeakEntryId !== undefined`。
  - 显式绑定锚点但校验失败（跨会话/跨 invoke/非本人/错配/查询异常）：维持原契约，拒投（`return []`）并提示「未能校验对应发言」，防跨会话串话（`dispatch-chain-engine.test.ts` 严格锚点 79 例原样通过）。
  - 未显式绑锚点：照常以提交条目 `yieldTargets` 中的非 `user` 目标生成投递目标（自交另走自交护栏分支），若 `getLegacyYieldSpeech` 查到合格近期 speak 则用其正文投递；无合格 speak 时用 `renderYieldWithoutSpeech` 生成兜底文本通过 `admitCommittedYield` 真实派发，不发错误提示。
- `renderYieldWithoutSpeech`（无 speak 时的投递消息格式）：
  - `reason` 采用与 `renderCommittedYield` 相同的单行化（换行折叠为 ` / `）和 200 字截断；`interrupt` 模式在头行标注 `打断理由：…`，`queue` 模式直接把 `reason` 作为正文；
  - 无 `reason` 时正文为「（本次交棒未附带 speak 正文，背景请查看对话上下文。）」，并附标准链式交棒头（交棒 ID / 来源 `fromOtterId` / 接收者）与工作号指引。受保护路径（`!liveRoute`）语义不变。

### C. 卡片写在 speak 外改为落账 + 提醒（保留）

- `tool-helpers.ts`：`validateSpeakBody` 只保留空 body、卡数预算、单卡体积、base64 内嵌四项校验；`hasCardOutsideSpeak` 基于 remark AST 识别 `html-card` / `html-card-play` 围栏。
- `tool-factory.ts`：`buildSpeakSuccessResponse` 在落账成功后若检测到卡在外层文本，追加非阻断补发提醒。
- Durable 文本缓冲：`durable-event-stream.ts` 的 `message_start` 携带完整 `message`（含 `role: 'assistant'`）；`agent-event-utils.ts` 的 `updateTurnText` 对 `msg` 缺失或 `role === undefined` 的兼容形态同样清零，`user`/`toolResult` 不清零。

## Modification-Class 声明与四问（机制识别对齐）

声明：`Modification-Class: mechanism-addition`

理由与清单核对：主改动是**删除机制**（拆除 yield 前置 speak 强校验闸），但为防「拆掉闸后假交棒/重放/错绑」，diff 同时净增了两项机制清单命中的行为面：
1. 基于已持久化相邻条目的「同目标+同理由+同 replyToYield 紧邻无进展重放」SQL 去重分支（持久化状态影响后续提交决策）；
2. 面向无锚无 speak 交棒的新消息格式 `renderYieldWithoutSpeech`（新增交棒投递文本模板）。

机制四问答案：
1. **决策者变了吗？** 没有。交棒时机与目标仍由模型（及搭档规则）决定；本 PR 移除的是机械闸对模型的误拦，新 SQL 幂等只拦截「无任何新输入的完全相同紧邻重放」这一非决策行为，且带不同 reason 的新决策不受影响。
2. **靠自觉还是靠守卫？** 幂等防重由 SQLite 事务内 SQL 原子判定（机械守卫），不依赖模型自觉；L2 卡单次绑定由进程内 Set 机械去重；理由截断/单行化由纯函数格式化机械执行。
3. **深潜成本降了吗？** 降低了误拒与重试死循环，交棒附言（reason）在无 speak 时也能真实送达接收方；同时保留显式锚点校验失败时的系统提示与回执可定位原因，未削弱可追溯性。
4. **重对抗与边界**：本方案的「解耦 yield 与 speak」方向由搭档本人拍板（非獭自行加机制）；上述两个伴随防护点已纳入异体对抗审视（首轮提出 S1–S4 边界问题并已逐一修复补测，delta 复核覆盖完整 diff）。

## 影响面与兼容

- `roomYieldKey` 无调用方、无唯一索引，`speakEntryId` 在 metadata 仅为可选参考字段，连续 yield 不撞约束。
- 受限档与主路径一致不再强制先 speak；`externalRestricted` 只允许 `to:['user']` 的约束继续生效。
- 原断言「未 speak 拒绝 yield」「连续 yield 报草稿」等已删规则的测试改为正向断言；显式 speak 锚点防伪、目标有效性、回滚后重试、L2 卡绑定用例保持。

## Verification

### 失败用例证据（bugfix）

- **最小复现步骤**：将本 PR 的 5 个测试文件（`speak-yield-race.test.ts`、`yield-orphan-text.test.ts`、`dispatch-yield-without-speak.test.ts`、`yield-handoff.test.ts`、`room-yield.test.ts`）拷入 PR 基线 commit `40a99c5af8a1227855d27b77811a3bee3537cb5b` 的独立 detached worktree，运行 `npx vitest run <上述 5 文件>`。
- **修复前失败输出**（基线 `40a99c5af8` 实测）：
  - `Test Files  5 failed (5)` / `Tests  19 failed | 49 passed (68)`。
  - 19 个失败覆盖：并行 speak+yield 独立交棒、未 speak 普通文本直接交棒、连续两次 yield 不补 speak、speak 失败 yield 不受影响、卡片在 speak 外提醒后 yield、无 speak 时链引擎兜底投递（3 例）、未 speak 的 queue reason 落 metadata、目标换序幂等、无 speak 并发交棒单次落库、新 invoke 无 speak 交棒、房间 user-only yield 幂等与去 speak 绑定。
- **修复后通过输出**（当前分支 worktree 实测，同一批测试文件另加 `matter-yield-registration.test.ts`、`dispatch-chain-engine.test.ts`、`dispatch-committed-yield-e2e.test.ts`、`turn-text-buffer.test.ts` 等 11 个文件）：
  - `Test Files  11 passed (11)`，相关测试全部通过（其中核心 8 文件 211 例全过）；`npx tsc --noEmit` 退出码 0，改动文件 `eslint` 0 error。

### 测试改动说明

- 删除的断言：仅限被拍板拆除的「yield 必须先有新 speak」报错断言（如 `room-yield.test.ts` 要求旧 speak 报错、跨轮旧 speak 拒绝）。
- 保留并补强的断言：同 invoke 紧邻同目标重复交棒拒落（含真实 SQLite 触发器回滚后重试成功）、显式错锚拒投、并发 `Promise.all` 同目标交棒仅一条落库（新增）、目标换序去重（新增）、房间 `invoke_end` 伴随下重试幂等（新增）、L2 卡单次绑定不串绑无关 L2（新增）、queue `reason` 落库（新增）、interrupt reason 单行截断格式（新增）。
