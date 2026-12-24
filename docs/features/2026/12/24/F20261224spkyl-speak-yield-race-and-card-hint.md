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
  - `yieldReason` 不再仅限 interrupt 模式传递：任何模式下非空 `reason` 都会传给落库（修复 queue 模式丢 reason）；工具层 `yield` 落库不再传 `speakEntryId`（不写 `metadata.yieldSpeakEntryId` 历史锚点），`onYieldCommitted` 第二参也不携带旧 speak ID，交棒与历史 speak 彻底解耦。
  - L2 合入卡绑定与提醒（`resolveYieldMergeTarget` / `hasUnboundMergeCard`）从最近一条同源 speak 读取正文，且**同一 `sourceRef` 的合入卡只自动绑定一次**（`mergeTargetBoundSpeakIds` Set 挂在共享 `ctx` 上）：
    - **归属前置条件（无歧义识别边界，第 3–5 轮 S2 收敛）**：先用纯函数 `parseMergePresentationTarget(body)` 解析目标，再核对本次交棒 `reason` 无歧义指向该 PR（见 `collectReasonPrRefs` / `reasonReferencesMergeTarget`）才尝试绑定。判据（不做自然语言特判）：①收集 reason 中全部显式 PR 引用——完整 `https://github.com/...` URL 用 `parseGitHubPrUrl` 精确解析为 `owner/repo#number`，以及四种与正例严格对称的裸编号形式 `#N` / `PR N` / `N合入` / `合入 N`（即 `合入` 后可选井号紧跟数字；归入目标仓库命名空间，确保 `合入 21280` 这类动词在前表达也不会在收集时漏掉）；②引用集合去重后必须**恰好 1 个且等于目标卡 PR**（多目标引用如「合入 21280；参考 2128」或「合入 #2128 还是 #2225」一律视为歧义不自动绑定）；③reason 须含「合入」且不含「不合入」（排除「暂不合入」等否定表达）。不符合条件的无关/歧义 L2 交棒不占位、不写 `mergeTarget`（**不消耗卡片绑定资格**，后续明确合入事项仍可正常绑定）；回执仅在「含合入意图且引用了目标编号（含多目标歧义）」时提示未绑定与人工补绑方法，纯无关事项不误报。
    - 对指向该卡的交棒，在首个 `await`（`findEntryEvidence`）之前**同步占位**（`boundIds.add`），并发 `Promise.all` 指向同一卡的两条交棒也只有一条能占用；
    - evidence 不匹配时释放占位；`register.execute` 未成功写库而进入 catch 时删除 `boundSourceRef` 占位，允许后续明确重呈重新绑定；事项一旦写库成功（`matterWritten=true`），后续注记生成异常不再释放占位，防重复绑卡。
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
  - 未显式绑锚点：照常以提交条目 `yieldTargets` 中的非 `user` 目标生成投递目标（自交另走自交护栏分支），若 `getLegacyYieldSpeech` 查到合格 speak 则用其正文投递；无合格 speak 时用 `renderYieldWithoutSpeech` 生成兜底文本通过 `admitCommittedYield` 真实派发，不发错误提示。
- **无锚正文防重投（二轮 D1）**：`getLegacyYieldSpeech`（`sqlite-entry-repository.ts`）把边界类型从 `('speak', 'invoke_end')` 扩展为 `('speak', 'invoke_end', 'yield')`——仅当本次 yield 之前最近的边界条目是 `speak`（而非更早 yield 或 `invoke_end`）时才返回该 speak。由此：
  - `speak(第一棒正文) → yield1 → yield2(reason=请确定报告日期)`：`yield1` 正常投递第一棒正文；`yield2` 与 speak 之间隔着 `yield1`，不再重投旧正文，而是投递含「请确定报告日期」的 `renderYieldWithoutSpeech`。
  - 存量 `legacy-unanchored` 与每条交棒前各有新 speak 的连续回执（`dispatch-committed-yield-e2e.test.ts` 45 例）保持原契约：每条 yield 前最近边界仍是本次新 speak，正文照常投递。
- `renderYieldWithoutSpeech`（无 speak 时的投递消息格式）：
  - `reason` 采用与 `renderCommittedYield` 相同的单行化（换行折叠为 ` / `）和 200 字截断；`interrupt` 模式在头行标注 `打断理由：…`，`queue` 模式直接把 `reason` 作为正文；
  - 无 `reason` 时正文为「（本次交棒未附带 speak 正文，背景请查看对话上下文。）」，并附标准链式交棒头（交棒 ID / 来源 `fromOtterId` / 接收者）与工作号指引。受保护路径（`!liveRoute`）语义不变。

### C. 卡片写在 speak 外改为落账 + 提醒（保留）

- `tool-helpers.ts`：`validateSpeakBody` 只保留空 body、卡数预算、单卡体积、base64 内嵌四项校验；`hasCardOutsideSpeak` 基于 remark AST 识别 `html-card` / `html-card-play` 围栏。
- `tool-factory.ts`：`buildSpeakSuccessResponse` 在落账成功后若检测到卡在外层文本，追加非阻断补发提醒。
- Durable 文本缓冲：`durable-event-stream.ts` 的 `message_start` 携带完整 `message`（含 `role: 'assistant'`）；`agent-event-utils.ts` 的 `updateTurnText` 对 `msg` 缺失或 `role === undefined` 的兼容形态同样清零，`user`/`toolResult` 不清零。

## Modification-Class 声明与机制预算

声明：`Modification-Class: mechanism-addition`

### 设计取舍索引
| 取舍 | 决策 | 替代方案（被否原因） | 理由 |
|---|---|---|---|
| yield 与 speak 是否强绑 | 彻底解耦，移除前置闸 | 等待在途 speak 并每次要求新 speak（被搭档拍板否决） | 搭档明确决策：yield 是路由交棒，不是朗读发言；加等待/序号规则属于继续叠规则 |
| 防重放 | 同 invoke 紧邻同目标+同 reason+同 reply 幂等去重；带 `endEntry` 的终态交棒额外受 invoke 级单次约束 | 完全不去重（重放会重复终结房间/重复写终态） | 正确性优先：去掉发言前提后仍需拦截无新输入的机械重放，同时不误拦不同 reason 的新 L2 呈请 |
| 无锚交棒正文来源 | 最近边界为 speak 才取 speak 正文，否则 `renderYieldWithoutSpeech` 兜底 | 一律取最近 speak（D1 串话根因）；或一律不带正文（存量连续回执丢正文） | 根因覆盖：既不重投上一棒旧正文，也不破坏存量紧邻 speak 回执 |

### 机制预算四问（针对净增的 SQL 幂等分支、终态单次约束、`renderYieldWithoutSpeech` 模板与合入卡占位 Set）
- ① **谁需要它**：
  - SQL 紧邻幂等与终态单次约束服务于房间编排和接收方獭：房间交回 user 后 SDK/宿主重试不能把同一回合再终结一次、同一组接棒人换序重发不能重复派工。
  - 合入卡单次绑定与失败回滚服务于搭档与呈请獭：防止同一张 PR 合入卡被挂到两件不相关的事项上，也防止因偶发写库失败永久丢绑。
  - `renderYieldWithoutSpeech` 服务于接收交棒的獭（small/big）：无 speak 的交棒仍能把 `reason` 和交棒来源送达，而不是静默丢失或直接拒投。
- ② **失败后果**（用户可感知损害）：
  - 缺幂等/终态约束：搭档时间线重复出现同一组 `yield`/`invoke_end`、房间终态时间被改写、同一接棒人被重复唤醒或重复推进；或误伤把不同 `reason` 的第二件 L2 呈请吞掉导致搭档漏看决策点。
  - 缺合入卡并发/回滚保护：事项 `mergeTarget` 串绑到未呈递的 PR（误导审批与 merge_pr 校验上下文）或在写库失败后永久丢失合法绑定（后续 sweep 点名未绑定）。
  - 缺兜底投递格式或无锚正文边界：无 speak 交棒被丢弃/假路由，或把第一件任务正文（如「核对发票」）当作第二件事内容投给接收獭造成执行错任务。
- ③ **后续机制（新状态可能出什么问题、怎么修）**：
  - `mergeTargetBoundSpeakIds` 是挂在 session 级 `toolContext` 上的进程内 Set，缓存 speak entry UUID：进程重启即清空重建，不落库；正常路径中 `lastSpeakMessageId` 每次 invoke 重置、每次新 speak 生成新 UUID，因此跨 invoke 不复用同一 UUID。若未来出现异常（如某卡绑定后对应 matter 被手工关闭且需要同 speak 再次呈请），当前契约仍禁止同 speak 自动重复绑卡（走人工 `transition_matter` 补证或新发 speak），不扩大自动绑定面。
  - SQL 幂等依赖 `entries` 的 `invoke_id`、`sequence_num`、`yield_targets` 与 metadata JSON：若历史数据 metadata 缺失字段按 `COALESCE(..., '')` 处理（保守视为空串）；若后续 schema 演进调整 `yield_targets` 或 metadata 键名，必须同步修改 `YIELD_WHERE` 并跑 `room-yield` / `yield-handoff` 幂等用例。
  - 新增 `invoke_end` 记录会影响 `endPresent` 判定：后续机制修复若清理/重写异常终态条目，必须保证不遗留半状态 `invoke_end` 阻断合法房间交棒。
- ④ **退役条件**：
  - 若未来落库层引入唯一约束/交棒请求幂等键（例如数据库级 idempotency key 或 `(invoke_id, request_id)` 唯一索引）能更精确地区分「客户端重试」与「新的交棒决策」，且经数据验证紧邻 reason/reply 启发式去重存在误拦新交棒时，应删除 `YIELD_WHERE` 中基于相邻条目的启发式去重分支（终态单次约束由 invoke 状态 CAS 承担）。
  - 若将来撤销 `renderYieldWithoutSpeech` 的投递场景（例如所有交棒强制结构化 payload 投递、不再走自然语言消息注入接收方），该模板随对应注入通道一并退役。
  - `mergeTargetBoundSpeakIds` 在事项合并绑定改由数据库唯一约束或原子 `UPDATE ... WHERE merge_target IS NULL` 保证后可退役（当前 `RegisterMatter` 尚无该原子绑定入口）。

### 机制提案准入三问（SYSTEM.md R8.5）
1. **决策者变了吗**：没有。交棒时机、目标、`reason` 与是否拍板仍由模型按搭档规则决定；SQL 幂等只拦无新输入的机械重放，合入卡绑定只是词法证据关联（不构成合入授权，`merge_pr` 仍需搭档亲手授权原话）。P0 负面清单（自动巡检/随机审计/限速/自动跳过/智能预审替人判断）均不命中。
2. **靠自觉还是靠守卫**：机械守卫优先。SQL 去重与终态 `invoke_end` 检查在 SQLite 同一事务 `UPDATE ... WHERE` 中原子执行；合入卡占位在首个 `await` 前同步 `Set.add` 并在写库失败时回滚；兜底文本单行化/200 字截断由纯函数机械执行。仅「卡写在 speak 外提醒」属提示性文案（非决策闸），标注「半机械+异体审」。
3. **深潜成本降了吗**：降低。排障时可直接从 yield 条目 `metadata.yieldReason`、拒绝回执（区分重复交棒/执行权变更）、以及 `renderYieldWithoutSpeech` 的兜底标识判断交棒为何未带 speak 正文；PR 呈递保留合入卡绑定/未绑定注记，不需要翻进程内状态。重对抗门结论：首轮与第 2 轮 delta 对抗审视均由异模型检视獭执行（首轮 `6493108927`、第 2 轮 `6493465662`、第 3 轮 `6493735840` 均由异模型检视獭执行），S1 与 S6 已在第 3 轮关闭，S2/D1 按第 3 轮发现继续收敛后提交后续 delta 复核确认。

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
- **修复后通过输出**（当前分支 worktree 实测，上述核心文件加 `matter-yield-registration.test.ts`、`dispatch-chain-engine.test.ts`、`dispatch-committed-yield-e2e.test.ts`、`yield-speak-decoupling-e2e.test.ts`、`turn-text-buffer.test.ts`、`durable-speak-yield.test.ts`）：
  - 11 个测试文件全部经 `test -f` 核对存在后执行，`Test Files 11 passed (11)`、`Tests 239 passed (239)`（`dispatch-committed-yield-e2e` 45、`dispatch-chain-engine` 79、`room-yield` 41、`yield-handoff` 34、`matter-yield-registration` 19、`turn-text-buffer` 7、`speak-yield-race` 5、`dispatch-yield-without-speak` 3、`yield-orphan-text` 2、`yield-speak-decoupling-e2e` 2、`durable-speak-yield` 2）；
  - 第 3 轮曾把 `yield-speak-decoupling-e2e.test.ts` 以 0 字节空文件提交（Vitest 对空文件报 pass 但贡献 0 用例），本轮已补真实内容（6155 字节、2 例）并实跑验证单文件贡献 2 例；
  - 另跑 `tests/usecases/conversation/`、`tests/interface-adapters/agent-runtime/tools/`、`tests/frameworks/db/conversation/` 全目录：`Test Files 100 passed | 1 skipped (101)`，`Tests 1366 passed | 1 skipped`；
- **关键回归测试的修复前失败对照（独立临时 worktree 实测）**：
  - D1 新测试在上一轮目标 head `e9ae84ea` 上运行：`Test Files 1 failed (1)`、`Tests 1 failed | 1 passed (2)`（退出码 1），第 1 例断言失败 `AssertionError: expected '## 链式交棒（followUp 投递）…' to contain '请确定报告日期'`（实际投递正文不含第二棒 reason，即重投旧正文；第 2 例两棒各有 speak 通过）；
  - S2 两个乱序测试（markDispatched 等待点乱序、user-only getActive 等待点乱序）在修复前 `3b305da1` 上运行：退出码 1，`Tests 2 failed | 19 skipped (21)`，均报 `AssertionError: expected null to match object { number: 2128 }`（合入事项的卡片被无关事项抢走）；在本 head 修复后 2 例均通过。
  - S2 边界反例测试（`合入卡归属收紧`：reason 为 `.../pull/21280` 或 `请决定工单 #2128 的报告日期`）在上一轮 head `b17d611f8` 上运行：退出码 1，`Tests 1 failed | 1 passed | 21 skipped (23)`（断言 `expected { host: 'github.com', …(3) } to be null` 失败，无关事项拿到了 `mergeTarget`）；在本 head 收紧 URL 精确解析与合入语义后通过，同文件 23 例全过。
  - S2 无歧义反例测试（`合入卡无歧义归属`：reason 含 `合入 URL21280；参考 URL2128`、`暂不合入 #2128`、`#2128 还是 #2225`）在上一轮 head `1c7a4f39` 上运行：退出码 1，`Tests 1 failed | 23 skipped (24)`（歧义事项抢到 `mergeTarget` 2128 触发 null 断言失败，日志 `/tmp/spkyl-s2-before-1c7a.log`）；本 head 通过，同文件 24 例全过。
  - 上述边界与正例用例随后全部改为**逐条独立 `it` 注册**（每条独立数据库、互不提前中断遮蔽）：在上一轮 head `02be754f` 上运行 `-t "独立用例"` 实测退出码 1，`Tests 3 failed | 10 passed | 21 skipped (34)`——失败的 3 例分别为正例 `合入 2128`（证明 `02be754f` 收集器漏掉 `合入 N` 连正例也漏了）、`合入 21280；参考 <URL 2128>`、`合入 21280；参考 #2128`（两例均因漏收 `合入 N` 导致参考 2128 被误绑；日志 `/tmp/spkyl-s2-before-02be.log`）。补齐 `合入 N` 收集后 13 个独立用例（2 无关 + 6 正例 + 5 歧义/否定）在本 head 全部通过，`yield-handoff` 总计 34 例全过。
  - `npx tsc --noEmit` 退出码 0，改动文件 `eslint` 0 error（含 complexity ≤ 12），`git diff --check` 无空白告警。

### 测试改动说明

- 删除的断言：仅限被拍板拆除的「yield 必须先有新 speak」报错断言（如 `room-yield.test.ts` 要求旧 speak 报错、跨轮旧 speak 拒绝）。
- 保留并补强的断言：
  - 同 invoke 紧邻同目标重复交棒拒落（含真实 SQLite 触发器回滚后重试成功）、显式错锚拒投；
  - 并发 `Promise.all` 同目标交棒仅一条落库、目标换序去重、房间 `invoke_end` 伴随下原样重试幂等，且改 `reason` 也不能二次终结同一 invoke（yield/invoke_end 各 1 条）；
  - L2 卡顺序防串绑、并发 `Promise.all` 两条 L2 仅一条绑定、写库失败释放占位后重试可绑定、两种等待点乱序下无关 L2 不抢卡且不误报未绑定；
  - queue `reason` 落库、interrupt reason 单行截断格式；
  - `matter-yield-registration.test.ts` 适配落库不再传 `speakEntryId`（断言 `createYieldEntry` 入参不含 `speakEntryId`，mergeTarget 从 `sourceRef` 等正确绑定）。
- 接收端投递覆盖（对应 N1 说明）：并发落账单测验证 `Promise.all` 一成功一失败、只写一条记录（不直接断言旧例的接收器调用次数与真实 SSE 次数）；接收方实际收到的文本由 `yield-speak-decoupling-e2e.test.ts`（真工具 + 真 SQLite + `DispatchChainEngine`，断言 `admitCommittedYield` 两次入参：第一次含「第一棒：核对发票」、第二次含「请确定报告日期」且不含旧正文）和 `dispatch-committed-yield-e2e.test.ts`（含真实 SDK 会话/Steer/FollowUp 接收，45 例全过）验证。
