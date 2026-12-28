---
id: F20261224yvisx
title: 交棒给搭档首屏区分「仅告知」与「请拍板」，纯汇报事项支持直接闭环（#2207）
summary: 交棒给 user 的条目按三态呈现（请你拍板 / 交棒说明原文 / 未附说明中性提示看上方汇报正文）：交棒条目只表达本条交棒自身携带的 expectsPartnerDecision 与 handoffNote（交棒说明直达交棒气泡），会话待办由左栏状态与右侧待办面板承载，纯汇报事项直达 CLOSED 不再制造悬空确认；SSE 透传持久化序号与创建时间且 live 插入按序号定序；DPC 面板主标题取交付结果而非旧方案标题且不进拍板议程；CLOSED 强制清空 waitingOn。
change_type: bugfix
capability_test: "n/a: 交棒条目 metadata 展示与 matter 状态迁移矩阵的呈现/闭环修复，不改变模型选择行为；由后端与前端单测、状态机测试覆盖（首轮 head 曾做隔离 alpha 浏览器核验，其后重构未重跑浏览器）"
created_at: 2026-12-24
created_in_conversation: 22384d0b-d5c6-4601-83c8-2531994f022f
intent:
  problem: "搭档收到海獭交棒后，时间线只显示「大獭 → 交给 user」，reason 说明在普通交棒中被工具层丢弃；纯汇报/已办完事项因矩阵缺少 OPEN→CLOSED 与 WAITING_OTTER→CLOSED 直达边，被迫推进 DONE_PENDING_CONFIRM，并在待办面板画成与「等你决定」同级的警示项，首屏看不出要不要操作、要做什么（#2207）。"
  expected_effect: "交棒给搭档的条目按三态纯条目判定（classifyYieldPartner 只读本条交棒携带的 handoffNote/expectsPartnerDecision，无任何外部清单）：① expectsPartnerDecision=true → 「请你拍板」（琥珀箭头；有 handoffNote 显示原文，否则固定指引「请查看上方本轮汇报，确认要你拍板的具体事项」，回复提示始终给出）；② 有 handoffNote → 「交棒给搭档」+ 说明原文（蓝 Info）+ 处理提示——纯告知场景由海獭在 reason 里写明「仅告知无需操作」直达首屏；③ 未附说明（含历史条目）→ 中性灰箭头 + 「本次交棒未附说明，请以上方汇报正文为准」，提示行「若汇报正文请你处理或确认，直接在本对话回复；纯告知则无需操作」——绝无「无需你操作」类系统保证断言，也绝无会话里其他待办标题。交棒条目不承载会话待办清单（无论实时还是落库快照）：会话待办由左栏 ACTIVITY_STATUS_SQL 状态与右侧待办面板逐条承载。entry.yield SSE 透传持久化 sequenceNum/createdAt，live 插入有真 seq 时按 seq 严格定序（穿过无 seq 条目不短路），无 seq 回退 ts。DPC 面板主标题取交付结果（resolution 首行 > waitingFor > 固定兜底，绝不用旧方案标题），不进 buildPartnerDecisionAgenda 拍板议程。CLOSED 迁移强制清空 waitingOn（显式传值也忽略）。"
  verify_by:
    type: behavior_check
---

## 问题与根因（#2207）

现场：搭档授权一次本地验证，海獭跑完后交回搭档，正文写「收工」，时间线交棒条目只有 `→ 交给 user`；原事项被标为「已完成、待搭档确认」，看板仍指向搭档。搭档反馈「你 Yield 给我，但我根本看不懂要我干啥」。

代码层根因（均在本次改动前核实）：

1. **交棒说明被丢弃**：`src/interface-adapters/agent-runtime/tools/tool-factory.ts` 原先只在 `mode === "interrupt"` 时把 `params.reason` 传给 `yieldReason`；普通 `yield({ to: ['user'], reason: '...' })` 的 `reason` 既不落 `entries.metadata`，也不进 `entry.yield` SSE，前端拿不到任何说明文字。
2. **前端文案无差别**：`web/src/lib/mappers.ts` 的 `centeredEntryText` 对所有 yield 统一输出 `${name} → 交给 ${targets}`，把「交回搭档」渲染成内部任务指派口吻的「交给 user」。
3. **状态机缺直达闭环边**：`src/entities/matter/matter-transitions.ts` 原矩阵（16 条）没有 `OPEN->CLOSED` 与 `WAITING_OTTER->CLOSED`（实测修复前报 `非法迁移：OPEN → CLOSED 不在合法迁移矩阵内（F20261006mtlp §2）`），交付结果只能走 `DONE_PENDING_CONFIRM`。
4. **面板视觉与文案混同拍板**：`web/src/pages/conversation/MattersPanel.tsx` 把 `DONE_PENDING_CONFIRM` 画成紫色「待你确认收尾」，排序仅次于 `WAITING_PARTNER`，并计入 `isPartnerPending` 琥珀警示框。

## 方向取舍（为什么不是面板重排）

12/15 旧认领（PR #2212）因「面板定位重排」被关闭；本特性遵循搭档确认的「对话区交棒呈现 + 事项直达闭环」方向：

- **主战场放在对话流交棒条目**：搭档收到交棒的第一落点是消息流，把「是否需要操作」写进交棒条目本身（标题行 + `handoffNote` 说明），不要求搭档去翻右栏或读技术字段。
- **不加 DB 字段、不改 Entry 契约**：复用 `entries.metadata` JSON（`EntryMetadata` 有开放索引，REST `EntryDTO.metadata` 与 SSE `entry.yield` 双通道本已透出），只新增 `handoffNote`、`expectsPartnerDecision` 两个可选键。`handoffNote` 上限 300 字。
- **`handoffNote` 与 `yieldReason` 分离**：普通交棒的 `reason` 只作为 `handoffNote` 展示给搭档，不写入 `yieldReason`，避免污染链引擎注入接收方上下文的 steer 打断语义；`interrupt` 的 `reason` 仍只走 `yieldReason`。
- **直达闭环保留审计**：`OPEN->CLOSED`（`any_otter`,`partner`）与 `WAITING_OTTER->CLOSED`（`any_otter`）仍强制要求 `resolution`（`matter-tools.ts` 既有校验），迁到 `CLOSED` 时 `waitingOn` 归 `null`、`closedAt` 正常写入。

## 变更说明

### 后端

- `src/entities/matter/matter-transitions.ts`：矩阵由 16 条增至 18 条，新增 `OPEN->CLOSED` 与 `WAITING_OTTER->CLOSED`；`DONE_PENDING_CONFIRM` 仅保留给「搭档已拍板后的窄收尾确认」等场景，不再由工具描述引导纯汇报进入。
- `src/usecases/matter/transition-matter.ts`（S5）：迁移目标为 `CLOSED` 时 `waitingOn` **强制清空**——即使调用方显式传了 `waitingOn` 字符串也忽略（终态 CLOSED 不应有等待方）；非 sameStatePatch 路径生效，`waitingFor` 语义不动。
- `src/interface-adapters/agent-runtime/tools/tool-factory.ts`：
  - `buildYieldPresentation(params, resolvedIds)` 单源构建落库与 SSE 共用的 presentation（仅 `handoffNote` + `expectsPartnerDecision` 两个本条交棒自身字段），仅当 `resolvedIds` 含 `user` 且非 interrupt 时生效，獭间交棒一律为空对象；
  - `entry.yield` SSE 载荷补 `entryType: 'yield'`、`sequenceNum`、`createdAt`、可选 `handoffNote` 与 `expectsPartnerDecision`；
  - `buildPartnerDecisionAgenda`：过滤增加 `m.state === 'WAITING_PARTNER'`——DPC（确认收尾）不再被列入「并入本次决策卡」拍板议程；
  - 更新 `yield` 工具 `reason` 参数描述：交棒给 user 时建议填写 reason 写明「仅告知/无需操作」还是「需要做什么、怎么回复」；不填则条目显示中性提示看上方汇报正文，不替海獭做无需操作的保证；纯告知事项干完直接 `transition_matter` 到 CLOSED。
- `src/usecases/conversation/send-entry.ts`、`yield-entry-commit.ts`、`src/usecases/ports/otter-tool-client.ts`：`CreateYieldEntryInput` / client 入参透传 `handoffNote` 与 `expectsPartnerDecision`，落入 `entries.metadata`。
- `src/interface-adapters/agent-runtime/tools/matter-tools.ts`：`transition_matter` 描述明确交付闭环直接 `CLOSED`，区分 `WAITING_PARTNER`（等拍板）与 `DONE_PENDING_CONFIRM`（交付知会）。
- `src/interface-adapters/agent-runtime/tools/matter-partner-pending-tool.ts`：描述明确两态呈现口径，避免日报/跨对话清单把 DPC 混写成无区分的待拍板决定。
- `src/interface-adapters/agent-runtime/agent-invoker.ts`：未闭环事项上下文注入中 DPC 标签由「待确认闭环」改为「已交付待确认（非拍板）」。

### 前端

- `web/src/lib/mappers.ts`：`LocalMessage` 增加 `handoffNote` / `expectsPartnerDecision`（均条件展开映射，绝不写 undefined 键——同 id 合并不抹掉 prev）；`classifyYieldPartner(m)` 为纯函数（只读本条交棒自身字段，同输入恒同输出），三态：
  - 档1 L2（`expectsPartnerDecision`）→ 「请你拍板」：有 `handoffNote` 显示原文，否则固定指引「请查看上方本轮汇报，确认要你拍板的具体事项」；回复提示「到对话区回复你的决定即可」始终给出；绝不出现会话里其他待办标题；
  - 档2 有 `handoffNote` → 「交棒给搭档」+ 说明原文（蓝 Info）+ 「如需处理或回复，直接在本对话回复即可」——纯告知语义由说明原文自表达（海獭在 reason 写明），系统不贴「仅交接」标签；
  - 档3 未附说明（含历史条目）→ 中性灰箭头 + 正文「本次交棒未附说明，请以上方汇报正文为准」+ 提示「若汇报正文请你处理或确认，直接在本对话回复；纯告知则无需操作」——正文不含任何「无需你操作」类系统保证短语。
  - `centeredEntryText` 对非拍板交棒输出 `${name} · 交棒给搭档`（与 classify 标题同源）；獭间目标文案不变；混合目标追加 `（另有獭目标：…）`。
- `web/src/pages/conversation/MessageList.tsx`：交棒给 `user` 条目按 `classifyYieldPartner` 三态渲染——拍板琥珀 `ArrowRight`、带说明蓝 `Info`、未附说明中性灰 `ArrowRight`；说明块（`data-testid="yield-handoff-note"`）与操作提示（`yield-action-hint`）。不透传任何 matters 清单 prop。
- `web/src/pages/conversation/index.tsx`：3 处 `entry.yield` SSE handler 透传 `handoffNote`/`expectsPartnerDecision`（条件展开），改用装配层透传的持久化 `createdAt`/`sequenceNum`（`ts: d.createdAt || nowTs()`、有真 seq 时携带）。
- `web/src/lib/message-stream.ts`：`insertCenteredByTs` 插入规则——新消息有持久化 seq 时**从头扫描**第一个「非乐观且带更大 seq」的已持久化条目插其前（中间夹多少个无 seq 条目都不截断比较，同毫秒/倒序到达的较小 seq 必排正确位置，与 REST 刷新顺序一致），找不到则追加末尾；无 seq 回退原 ts 比较（跳过 `!ts`/`err-` 投影，`tmp-` 乐观消息参与 ts 比较）；同 id 原位替换保留 prev 未携带字段（`seq`/`handoffNote` 等）。
- `web/src/pages/conversation/MattersPanel.tsx`：`DONE_PENDING_CONFIRM` 主标题用 `dpcHeadline`（`dpcResultLabel`：resolution 首行 > waitingFor > 固定兜底「待补充交付结果说明」，**绝不用 `matter.title`**），旧方案标题降为「关联事项」小字行（与标签相同则省略）；副行「待确认：{waitingFor}」（已被主标题采用则省略防重复）；固定说明「仅确认已交付收尾（非批准新方案，确认后也不会开始下一步）。确认请到对话区回复；有异议请直接说明。」不变；`resolution` 完整行保留；DPC 仍不计入 `isPartnerPending`。**未恢复任何面板按钮/输入框，未改面板交互定位。**

## 关键取舍：为什么交棒条目不携带会话待办（含快照方案及其废弃）

中期迭代曾把「本对话待办清单」（先实时轮询、后改为落库前快照）塞进交棒条目 metadata，三轮检视后整体废弃。理由：

1. **归因错位**：会话里其他事项挂在本条交棒上，搭档会把「呈现的标题」误读为「本次交棒要办的事」（借其他待办撑首屏）。
2. **谎报风险不可根除**：查询失败、旧条目缺字段、历史条目被后来新事项「改写语义」，都会让交棒条目做出「确知无需操作」或「确知要办 X」的断言——历史交棒是落库即固定的事实，不该被任何后续状态解释。
3. **性能与口径负担**：每条交棒多一次全库查询（`findWaitingOnPartner` 本无会话过滤），且面板/左栏与条目两处口径漂移。

系统本就有专门承载会话待办的两个表面：左栏 `ACTIVITY_STATUS_SQL`（open matters 驱动「等待中」）与右侧 `MattersPanel`（逐条列出拍板与确认收尾，后者用交付结果标题）。交棒条目只呈现它自己拥有的事实：`expectsPartnerDecision` 与 `reason`。三态合同 + 「未附说明给中性指引看正文」的设计，使 #2207「首屏能看懂」与「零谎言」同时成立：纯告知由海獭在 `reason` 写明（工具描述引导）+ 纯汇报事项直达 `CLOSED`（左栏不亮等待、面板无悬空卡）。

## 机制识别检查点与修法决策树（Issue 驱动直实现前置判定）

机制识别检查点逐项核对：

- 新增配置字段/枚举/开关：未命中（不新增配置）。
- 新增状态生命周期（创建→存活→销毁）：未命中（复用既有 matter 7 态生命周期，未新增状态类型）。
- 新增定时任务/后台进程：未命中。
- 新增信号类型/消息格式：未命中（复用既有 `entry.yield` SSE 事件与 `EntryMetadata` 开放 JSON 字段，仅多两个可选展示键）。
- 新增持久化存储（数据库表/字段/文件）：未命中（无 schema 迁移，`entries.metadata` 为既有 JSON 列）。
- 新增决策分支（其结果被记住并在后续影响行为）：**边界命中**——`handoffNote` / `expectsPartnerDecision` 写入 `metadata` 影响后续前端渲染；`OPEN/WAITING_OTTER→CLOSED` 新增两条持久化状态迁移路径。
- 新增跨模块调用路径：未命中（沿用 `tool-factory → SendEntry → commitYieldEntry → SSE/REST → mappers` 既有链路）。

**修法决策树选择：① 既有机制语义内修（`Modification-Class: narrow-fix`）。**

「为何命中边界项但不涉净新增机制」论证：本变更没有引入新的状态类型、新的存储结构、新的异步任务或新的消息通道——`CLOSED` 与 `OPEN`/`WAITING_OTTER` 都是状态机既有状态，直达 `CLOSED` 只是补齐白名单中缺失的迁移边；`handoffNote`/`expectsPartnerDecision` 只是写入既有 `entries.metadata` 键值袋的展示元数据，由既有 REST/SSE 通道原样透出。若走④新增一套「交棒意图表/新状态」反而制造第二真相源，违背最简原则。

**最简实现检查**：比较了「新增 `yield` 参数 `handoff_note`」与「复用已存在的 `reason` 参数」——复用 `reason` 零新增工具参数，模型已在调用 `reason` 写说明，只需把它从丢弃改为落库展示；复用 `entries.metadata` 而非加 DB 列，零迁移成本。已过最简检查。

**设计面确认**：未改模块边界或核心数据结构（复用 `EntryMetadata` 开放字段），client/usecase 输入类型仅追加可选字段（向后兼容）。属大獭 L0/L1 技术自治范围，已在本文留痕。

## 文档影响面与契约变化（负面向验收）

- **本次改变/打破的旧契约**：
  1. `yield` 工具 `reason` 在非 interrupt 给 `user` 时原先被静默丢弃，现在会写入 `metadata.handoffNote` 并公开展示在对话流给搭档看——工具参数描述已同步写明「这句话会直接展示在对话流交棒条目上给搭档看」，提示模型写人话、勿写内部隐私。
  2. `OPEN->CLOSED` 与 `WAITING_OTTER->CLOSED` 原先被矩阵拒绝（报「非法迁移」），现合法化；原断言这两条非法的测试已改为正向用例，矩阵外非法迁移（如 `ABANDONED->CLOSED`、`SUPERSEDED->CLOSED` 等）保留拒绝覆盖。
  3. 前端交棒给 `user` 的居中条目文案不再回退到 `body`（`→ 交给 user`）也不再含「交给 user」，依赖旧文案的单测已同步更新。
- **刻意保留不变的旧契约**：`ACTIVITY_STATUS_SQL`（会话列表 `awaiting_user`）与 `findWaitingOnPartner()` 仍含 `DONE_PENDING_CONFIRM`——因 `WAITING_PARTNER→DONE_PENDING_CONFIRM` 是「搭档拍板后执行完待收尾」的既有合法语义（`yield-handoff.test.ts` 与 `L2 与无关回复/答疑独立` 显式依赖），本 PR 只消除纯汇报误入 DPC 的源头并做展示降级，不扩大 SQL 口径变更的爆炸半径。S3 后左栏「等待中」（SQL 含 DPC）与面板「仅确认已交付收尾」语义已一致——面板不再说「无需回复」，DPC 成为一个真实可操作的确认请求；`buildPartnerDecisionAgenda` 则过滤只列 `WAITING_PARTNER`，拍板议程与左栏口径各归其位。如需把 DPC 从 `awaiting_user` 剥离，另开独立议题。
- 无被替换的旧文件、旧 DB 路径或旧配置常量，废弃资源清理四项不适用。历史特性文档（F20261006mtlp 等）不回改，本文记录新契约。

## 验收标准（可机械验证断言）

| 场景 | 操作 | 预期结果 |
|------|------|----------|
| 纯汇报交棒不丢说明、不建拍板待办 | `npx vitest run tests/interface-adapters/agent-runtime/tools/yield-handoff.test.ts`（用例「仅告知交棒给搭档」） | PASS：yield metadata 含 `handoffNote` 不含 `yieldReason`/`expectsPartnerDecision`；SSE 载荷含 `handoffNote`；`findByConversation` 无 `WAITING_PARTNER` |
| interrupt 打断语义隔离 | 同文件用例「interrupt 打断獭」 | PASS：`metadata.yieldReason` 为打断理由，`metadata.handoffNote` 为 undefined |
| 显式拍板落 metadata | 同文件用例「显式请拍板交棒」 | PASS：`metadata.expectsPartnerDecision === true` 且 `handoffNote` 正确 |
| 直达闭环矩阵 | `npx vitest run tests/usecases/matter/` | PASS：`OPEN->CLOSED` 与 `WAITING_OTTER->CLOSED` 合法且 `waitingOn` 清空；`ABANDONED->CLOSED` 等仍拒绝 |
| 前端首屏文案与说明块 | `cd web && npx vitest run src/lib/mappers.test.ts src/pages/conversation/MessageList.test.tsx src/pages/conversation/MattersPanel.test.tsx` | PASS：交棒给 `user` 不含「交给 user」，区分「请你拍板」与「交棒给搭档」，未附说明交棒显示中性提示且不含「无需你操作」类系统断言短语；DPC 主标题不使用旧方案标题 |
| 真实浏览器渲染与数值 | 隔离 alpha 实例（`scripts/alpha.sh start`）+ Playwright（`--use-mock-keychain`）打开种子对话与待办 tab | PASS：页面文本不含「交给 user」，两条 `yield-handoff-note` 均在视口内可见（`inViewport: true`） |

## 验证证据

- **基线与对照（bugfix 前后对照）**：在 `origin/main`（`79d67f999`）临时分离 worktree（仅覆盖本 PR 的 5 个测试文件，跑完已 `git worktree remove` 清理）运行：
  - 修复前：后端 `yield-handoff.test.ts` + `matter-state-machine.test.ts` **4 failed / 62 passed**（失败含 `Error: 非法迁移：OPEN → CLOSED 不在合法迁移矩阵内（F20261006mtlp §2）`，`assertTransitionAllowed src/usecases/matter/transition-matter.ts:80`；`handoffNote` / `expectsPartnerDecision` 为 undefined）；前端 `mappers.test.ts` + `MessageList.test.tsx` + `MattersPanel.test.tsx` **7 failed / 64 passed**（「请你拍板」用例实际输出仍为 `大獭 → 交给 user`）。
  - 修复后（本 worktree）：同一批用例全部通过（后端 `yield-handoff.test.ts` 16/16、`matter-state-machine.test.ts` 全过；前端 3 文件全过）。
- **后端测试与类型**：`npx tsc --noEmit` 退出码 0；`npx vitest run tests/entities/matter tests/usecases/matter tests/interface-adapters/agent-runtime/tools/ tests/usecases/conversation/` → **95 files passed, 1339 tests passed, 1 skipped**（后续增量调整后 `tests/interface-adapters/agent-runtime/` + `tests/frameworks/db/` 共 108 文件中仅上述 1 条 DPC SQL 断言失败，恢复 SQL 后相关用例全过）。rebase 前全量 `npx vitest run` 有 13 个失败集中在 `mcp-oauth`/`durable-runtime`/`memory-vec-hygiene`/`hub-connector-external-mode` 等文件（均不在本 PR diff 内，单独重跑大部分通过，剩余报 Pixso managed-mode 环境错）；未在纯净 `origin/main` 做全量基线对照，**不作无关联断言**，以 CI 结果与相关套件实测为准。
- **前端测试与类型**：`cd web && npx tsc --noEmit -p tsconfig.json` 退出码 0；`npx vitest run` → **92 files passed, 899 tests passed**。
- **Lint**：`npm run lint` 退出码 0（0 error，仅 1 个既存无关文件 warning）。
- **Golden Gate**：`node scripts/golden-gate-policy.mjs` → `disabled`（`Golden Gate: disabled by repository policy`）。
- **真实浏览器证据**（首轮 head `ec898d9ed` 上已起隔离 alpha 实例于 `http://localhost:3194` 验证并 `stop`；**其后两轮重构均未重跑浏览器，当前 head 浏览器步骤未复验**——三态首屏与时序由新增单测/集成测试覆盖；首轮截图中的绿勾「仅交接」样式已按三态合同退役，截图仅证明首轮 head 行为）：
  - 种子路径：先跑「本地验证仅告知」yield（带 `handoffNote`）→ 再跑「PR 合入拍板」yield（`expectsPartnerDecision: true` + 决策卡 + 写明做什么/怎么做/不做影响的 `handoffNote`）→ 待办面板同时放 `WAITING_PARTNER` 与历史 `DONE_PENDING_CONFIRM` 各一条（覆盖「此前拍过板/收尾态与纯汇报对照」）。
  - 截图（本对话工作区）：
    - `data/workspaces/22384d0b-d5c6-4601-83c8-2531994f022f/verify-yield-timeline.jpg`（视口 1440×960）
    - `data/workspaces/22384d0b-d5c6-4601-83c8-2531994f022f/verify-matters-panel.jpg`
  - `getBoundingClientRect()` 实测：仅告知卡 `(x=519.94, y=298.5, w=368.13, h=46.31)`，说明文字 `(w=342.13, h=17.81)`；拍板卡 `(x=323.95, y=513.59, w=760.08, h=46.31)`，说明文字 `(w=734.08, h=17.81)`；两者 `inViewport=true` 且无裁切，页面 `bodyHasGiveToUser=false`。
  - 目检结论：首屏绿色 ✓「大獭 · 交棒给搭档」与琥珀箭头「大獭 请你拍板」一眼可区分；待办面板中 `WAITING_PARTNER` 为琥珀「等你决定」框，`DONE_PENDING_CONFIRM` 为白底灰标「已交付·待确认」并带「非拍板」提示，无混淆。
