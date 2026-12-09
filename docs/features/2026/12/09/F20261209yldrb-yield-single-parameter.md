---
id: F20261209yldrb
title: yield 收敛为单一 to 参数，等待态归 matter
summary: 删除 yield 的 outcome 参数（close / request_user）与 userActionRequired 投影，yield 只保留「结束本轮 + 指定交给谁」；列表「等待中」只由 matter 驱动；「有更新待看」与自动已读吞信号的问题另立特性，不在 yield 里表达。
change_type: refactor
capability_test: tests/capability/golden/yield-handoff-protocol.golden.ts
created_at: '2026-12-09'
created_in_conversation: 6b8384a6-6c88-495f-8edb-7ef2175dcc2e
from: [F20261203yldcl, F20260824rfrc]
modules: [conversation, agent-runtime, web]
intent:
  problem: yield 一个动作同时背了「结束 / 路由 / 要不要人动手 / 要不要人看见」四件事。12-03 加 outcome=close 压「处处等你」的噪音，结果 close 成了默认收尾（12-09 交回搭档 55 轮里 32 轮 close，24 轮之后搭档继续跟进），再想补可见性就只能继续加枚举（inform 方案已被搭档否决）。承载点错了，每遇边界就加参数。
  expected_effect: yield 只剩 to（必填）与可选说明；「等你动手」只由待办/matter 表达，列表「等待中」只认 matter；普通交回搭档不再隐式点亮任何状态；不再出现 close/inform/request_user 这类需要海獭猜测的枚举。
  verify_by:
    type: behavior_check
---

## 背景

搭档原话（意图锚）：

> 2026-12-09 15:20：我发现有一个问题，这两天你合入了一个新特性，海獭 yield 给我，但是左侧栏没显示 需要我，而是单单一个小绿点。我记得当初原意是说，事情做完了，也不需要让我得知、看到，所以是一个 close 状态。但我实际来看，基本上都是 需要我来看的，反而变成海獭的滥用了。所以，你来梳理清楚这个机制，咱们来审视下，看是否当前已经有点偏离正确能力边界了。

> 2026-12-09 16:15：你这个 update 是个啥逻辑啊，咋还什么 close 14 天内……不应该就是个 Yield 的参数吗，咋现在还涉及到 14 天的数据库了？

> 2026-12-09 16:21：我觉得，你把 yield 给我恢复回去吧，yield 必须指定目标（我或者其他獭），没啥其他状态，感觉你把这个功能搞复杂了，而且也变得更难用。你溯源下，看现状是否是架构设计误入歧途了。

方向拍板（2026-12-09 16:27 卡片回执，choice=full）：**恢复 yield(to)，等待态归 matter**。

### 溯源：三代补丁

| 版本 | 改动 | 当时的动机 | 带来的新问题 |
|---|---|---|---|
| 原始 | `yield(to)`：结束本轮 + 交给谁 | — | 列表把「有历史、无运行」的活跃对话一律标「等你」，普通答疑也亮 |
| 12-03（F20261203yldcl） | 加 `outcome: close / request_user`，close 交回但不标记等待 | 压「处处等你」噪音 | close 成为默认收尾，交付汇报被静默；12-09 实测 32/55 为 close，其中 24 条之后搭档继续追问 |
| 12-09 v1（已否） | 用 `closedWith` + 最后一条 user 反推 `updated`，14 天窗口 | 补可见性 | 状态靠数据库时序猜测；时间窗无业务来源（搭档 16:15 否决） |
| 12-09 v2（已否） | 新增 `outcome: inform` | 补「告知」态 | 枚举继续膨胀、更难用（搭档 16:21 否决） |

四代连起来看，根因不在某一版实现，而在**承载点**：yield 同时表达「结束、路由、要不要你动手、要不要你看见」。每出现一类边界，就往枚举里加一个值。本特性按搭档拍板，把承载点拆开。

### 现状事实（读码，HEAD `9bd721c51`）

- 参数面：`FULL_YIELD_PARAMETERS`（`src/interface-adapters/agent-runtime/tools/tool-factory.ts:540-566`），`outcome` enum `['close','request_user']`；`ROUTED_YIELD_PARAMETERS`（568-576）只允许 `request_user`；`RESTRICTED_YIELD_PARAMETERS` 明确禁止 `outcome`（533 行 forbidden 列表）。
- 路由校验：`validateFullYieldRoute`（270-286）：close 固定 `to:['user']`；`to` 含 user 且 outcome 不是 request_user 时拒绝。
- 落库：close 走 `closeYieldTurn`（461 行起）→ `closeInvoke`，写 `invoke_end.metadata.closedWith=['user']`，**不产生 yield 条目**（实测今日 42 条 close 对应 yield 条目 0 条）；request_user 走 `createYieldEntry`（`src/usecases/conversation/send-entry.ts:386-426`），写 yield 条目 `metadata.userActionRequired=true`，并在 `makeInvokeEndEntry` 落 invoke_end。
- 列表投影：`ACTIVITY_STATUS_SQL`（`src/frameworks/db/conversation/sqlite-conversation-repository.ts:66-90`）。`awaiting_user` = 有 `WAITING_PARTNER`/`DONE_PENDING_CONFIRM` matter，或最后一条 user 之后存在 `userActionRequired` 的 yield。
- L2 打标：`expects_partner_decision: true` 自动登记 matter（`tool-factory.ts:352-358`，WAITING_PARTNER）。
- PR 呈递闸：`runYieldPrCardGate`（447-458）打开条件 `closing || to.includes('user')`（`closing = outcome === 'close'`）；`checkYieldGate`（`src/usecases/conversation/pr-card-gate.ts:237-249`）要求决策卡 **且** 残留披露。
- 漏登记扫描：`matter_sweep` 的候选池只扫 `entry_type='yield' AND yield_targets LIKE '%"user"%'`（`src/frameworks/db/matter/sqlite-matter-repository.ts:202-214`，LIMIT 100）——close 轮因为不产生 yield 条目而不进池。
- 状态盘点：`state-inventory.ts:247-248,331-342` 把 `activityStatus` 作为交接档案「进行中」的主源。

**统计口径（供复盘用）**：12-09 的计数来自 `data/otter-buddy.db` 只读查询，按 `created_at`（UTC）`LIKE '2026-12-09%'` 筛条目，未按对话轮次去重。两个时点的数：

- 15:20 首次：close（`invoke_end.metadata.closedWith` 非空）= 32，`yield.metadata.userActionRequired=1` = 23，合计 55（未计不带标记的 to-user yield 尝试）。
- 16:44 复核：close = 42，`userActionRequired` = 31，`yield_targets LIKE '%"user"%'` = 46（其中 15 条不给标记），交回总量约 88，close 占 48%。
- 差异来源：两小时内的新增 + 首次口径未含「无标记的 to-user yield」。**方向一致**（close 近半且后续常被继续跟进）；后续复盘请用同一 SQL：

```sql
-- close
SELECT count(*) FROM entries WHERE entry_type='invoke_end'
  AND created_at LIKE '2026-12-09%' AND json_array_length(metadata,'$.closedWith')>0;
-- request_user
SELECT count(*) FROM entries WHERE entry_type='yield'
  AND created_at LIKE '2026-12-09%' AND json_extract(metadata,'$.userActionRequired')=1;
```

- 「24 条之后搭档继续跟进」不是机械可判——需人工读对话，本轮未复核，仅作方向证据。

## 目标

- T1 yield 只保留「结束本轮 + 指定交给谁」：`to` 必填，可选 `reason`（仅说明）、`assignmentRole`（仅检视轮次）、`expects_partner_decision`（仅 L2 打标）。
- T2 删除 `outcome` 参数、`userActionRequired` 写入与对应投影分支。
- T3 列表「等待中」只由 matter 驱动（`WAITING_PARTNER` / `DONE_PENDING_CONFIRM`）。
- T4 PR 呈递/拍板请求的机械闸不依赖 outcome：本轮 `to` 含 user、呈递 PR 且含请求拍板措辞时，必须有决策卡、卡内残留披露、且 `expects_partner_decision === true`（L2 打标 → 自动登记 matter）。这是相对现状的收紧（现状允许 `request_user` 但不打 L2 标），理由：PR 合入属审批门；恢复后列表可见性只由 matter 承载，不强制 L2 会让「呈 PR 请拍板」退化为绿点。
- T5 旧数据兼容：历史 `userActionRequired`/`closedWith` 不再影响投影；行为变化显式记录。

## 非目标

- 不解决「未读被自动已读吞掉」的问题——那是已读时机与提示层的独立问题，本特性不承诺「交回即可见」，另立特性（见「后续」）。
- 不新增 `inform` 或任何第三种状态。
- 不改 matter 的状态机、裁决纪律与闭环口径。
- 不改 processing 投影、未读计数、排序。
- 不做历史数据迁移（不删列、不改旧条目）。

## 未决问题

- **非 L2 的轻量询问如何表达「等你回话」**：恢复后列表不再有轻提示。当前口径是「真需要搭档动作就登记 matter（L2 走 `expects_partner_decision`，非 L2 由獭显式登记）」，轻量询问则不亮。register_matter 的现行准入纪律偏保守（搭档「+」入口或「回头再说」），本方案不改其纪律；若上线后发现漏事，再单独评估是否放开「等人答复」的登记准入。
- 旧数据中 `userActionRequired=true` 的会话在投影中立刻失去「等待中」——是否需要一次性宽限（例如保留 7 天）？默认不做，避免再次引入时间窗；如搭档认为需要，另议。
- **小獭 outcome 白名单消失后，「检视者不得提前收尾」由谁承载**：现状是 `ROUTED_YIELD_PARAMETERS` 只允许 `request_user`（`tool-factory.ts:568-575`）加 skill/SYSTEM.md 流程纪律双保险。删除 outcome 后参数面这层消失，只剩流程纪律。是否需要在工作账本/检视轮次上补机械约束（例如 reviewer 回合必须有 delta 结论才能交回），本特性不做，留待观察；若出现「检视者提前收尾导致返工」，再立特性。

## 方案设计

### 1. 参数面

| 参数 | 变化 | 规则 |
|---|---|---|
| `to` | 保留，必填 | 实际收件人（user 或 otter）；空数组拒绝 |
| `reason` | 保留 | 可选；给 user 时建议写；仅建议不做闸 |
| `assignmentRole` | 保留 | 仅 `to` 为 otter 且派检视时用 |
| `expects_partner_decision` | 保留 | 仅 `to` 含 user；true → 自动登记 WAITING_PARTNER matter（现状不变） |
| `outcome` | **删除** | 参数面移除；传入即报错并提示「yield 只指定收件人」 |

`ROUTED_YIELD_PARAMETERS`（小獭）：删除 `outcome`，其余不变（小獭交回 user 即普通交回；L2 打标仍可用）。

`RESTRICTED_YIELD_PARAMETERS`（受限档/夜审）：forbidden 列表移除 `outcome`（参数已不存在）。

### 2. 路由校验

`validateFullYieldRoute` 简化：

- `to` 为空 → 拒绝（「yield 必须指定收件人」）。
- `expects_partner_decision === true` 且 `to` 不含 user → 拒绝。
- `assignmentRole` 且 `to` 不含 otter → 拒绝。
- 其余放行。
- **删除 `reason` 非空硬校验**：现状「to 含 user 且非 request_user → 拒」整段删除后，`reason` 不再被强制；工具描述仍写「建议写清交给搭档的是什么」，不加闸。此放宽已列入行为对照表。

删除 close 专属分支与「outcome !== request_user」的拒绝文案。

### 3. 落库

- **删除 `closeYieldTurn` 整个函数**（`tool-factory.ts:461-495`）与 `if (params.outcome === "close") return closeYieldTurn(...)` 分支（606 行）。所有 yield 统一走 `createYieldEntry` → `commitSuccessfulEnd`：产生 yield 条目 + invoke_end，收尾形态一致。
- `createYieldEntry` 不再写 `metadata.userActionRequired`（`send-entry.ts:409-412`）；`CreateYieldEntryInput.userActionRequired` 字段删除（`send-entry.ts:80`）。
- `makeInvokeEndEntry` 的 `closedWith` 写入删除（`send-entry.ts:127-130`）；`CreateInvokeEndEntryInput.closedWith` 字段删除（`send-entry.ts:91-92`）。
- `assertExternalYieldAllowed` 去掉 `userActionRequired` 入参与判定（`send-entry.ts:394`、`src/usecases/conversation/yield-assignment.ts:5,7`、`src/usecases/ports/otter-tool-client.ts:72,82`）；`src/frameworks/db/conversation/invoke-terminal-writes.ts:52` 的 `externalAllowed` 条件去掉 `userActionRequired`。事实口径：该列现为「单目标 user 且无 role 且无 userActionRequired → 1」。受限/夜审档走 `legacyUserReturn` 不写 `userActionRequired`，当前取值是 **1**，且这是 `SUCCESSFUL_END_WHERE` 在 `externalProfile='restricted'` 时允许收尾的必要条件；普通会话的 request_user 当前取 0，删字段后变 1，但该列只在 restricted 收尾校验中使用，无行为影响。**单测必须断言：受限/夜审档删字段前后都是 1，普通会话变 1 无行为变化。**
- 保留 `expects_partner_decision` → matter 登记的副作用与 `[待办]` 回执（`tool-factory.ts:330-360`）。

> 兼容说明：旧条目里的 `closedWith` / `userActionRequired` 字段保留在库中，投影与读取方不再消费；不做数据清理（可审计、可回滚）。全仓 grep `userActionRequired|closedWith|outcome` 的剩余命中应只剩：本文档、历史文档、测试中对旧数据的显式断言。

### 4. 列表投影

`ACTIVITY_STATUS_SQL` 简化为：

```
processing > awaiting_user > idle
```

- `processing`：有 running invoke（不变）。
- `awaiting_user`：`c.status='active'` 且存在 `WAITING_PARTNER` / `DONE_PENDING_CONFIRM` 的 matter。
- `idle`：其余。

删除「最后一条 user 之后存在 `userActionRequired` yield」的分支。前端三态类型与渲染不变（`updated` 从未合入，无需删除）。

下游语义变化：`state-inventory.ts:247-248,331-342` 把 `activityStatus` 作为交接档案「进行中」的主源；`awaiting_user` 收窄到只由 matter 驱动后，交接档案里的「进行中」几乎只剩 `processing`。这是可接受的语义收窄（matter 等待仍可见），但必须写进影响范围并在重启交接的回归用例里断言一次。

### 5. 机械闸（不依赖 outcome）

`runYieldPrCardGate`：

- 打开条件改为 `params.to.includes('user')`（删除 `closing = params.outcome === 'close'`；不再有 `closing || to.includes('user')` 双路，只剩收件人判定）。**注意**：这保留了既有行为——獭间交回（如检视獭→实现者「可以合入」）不在闸的半径内，不得因为重写把 `to.includes('user')` 限定丢掉。
- 判定保持既有 `checkYieldGate`：PR 引用 + 请求措辞 → 必须有决策卡 **且** 卡内有残留披露（`RESIDUAL_DISCLOSURE_REJECTION`，2026-11-24 守卫，**不得随 outcome 一起删**）。
- 删除「这轮已发出拍板请求或授权卡，不能仅收尾」的 close 专属拒绝分支。
- **强制 L2 标**：PR + 请求措辞命中时，除决策卡与残留披露外，还要求 `expects_partner_decision === true`（自动登记 matter）。这是相对现状的收紧（现状 `request_user` 可不打 L2 标）——理由：PR 合入属审批门；恢复后列表可见性只由 matter 承载，不强制 L2 会让「呈 PR 请拍板」退化为绿点。不把「本对话已有任意 open matter」当通过条件（那是近乎真空的闸）。

**L2 判定的落点（写死）**：在 `tool-factory.ts` 的 `runYieldPrCardGate` 内完成——先跑 `checkYieldGate`（卡 + 残留披露，`pr-card-gate.ts` 不改），通过后再校验 `params.expects_partner_decision === true`；不足则拒绝。本特性不新增等待词表（inform 版已废），因此 `pr-card-gate.ts` **无需改动**，不进改动清单。

**受限/夜审档例外**：`RESTRICTED_YIELD_PARAMETERS` 只有 `to` / `reason`，传不了 `expects_partner_decision`。闸对 `legacyUserReturn` 档跳过 L2 要求（决策卡 + 残留披露照旧），避免「要求一个该档位不存在的参数」导致死循环；报错文案只在该档之外提 L2。

`runYieldReviewClosureGate`：代码本身不读 outcome（只读 `presentedPrTargets`），无需改动；`presentedPrTargets` 的 `to` 含 user 判定保留。原文「去掉 outcome 依赖」的说法作废。

### 6. 工具描述

`yield` 描述重写为单一语义：

> 回合终结工具——先 speak 再单独 yield。yield 只做一件事：结束本轮，并指定交给谁。交给搭档用 `to:['user']`；派工/回传交具体獭。**要搭档动手**（拍板/授权/提供信息）时：L2 用 `expects_partner_decision: true` 自动登记待办；非 L2 按 matter 准入纪律登记待办。**仅告知**时直接 `to:['user']`，不要试图用参数表达「要不要他看到」——列表状态由待办与未读负责。

删除所有 close/request_user/inform 的提及（含「不要提前 close」「普通答疑用 close」等句式）。

### 7. 后续（不在本特性）

- 「未读被自动已读吞掉」：另立特性评估已读时机（底部即读、跨对话保留未读），目标是不依赖 yield 参数也能让搭档看见「有更新」。**追踪方式**：本条进日报候选池（观察/评估类，不立 issue，避免无完成条件的收纳）；若上线后出现具体漏事案例（有人、有时间、有影响），按 issue 纪律立一条带案发现场的 bug。
- 若恢复后出现明确漏事案例，优先修未读/提示层，而不是回退到 yield 枚举。

## 影响范围

- `yield` 参数面、校验、落库、工具描述：agent-runtime。
- 落库链路：`send-entry.ts`（`CreateYieldEntryInput` / `makeInvokeEndEntry`）、`yield-assignment.ts`、`otter-tool-client.ts` 端口签名、`invoke-terminal-writes.ts` 的 `externalAllowed`。
- 列表投影 SQL 与 DTO 类型：conversation 读路径；`state-inventory.ts` 的交接档案「进行中」口径。
- **`matter_sweep` 候选池**：close 轮不再免于落 yield 条目，`unregisteredYieldsToUser` 的候选池约从今日 46 条涨到 88 条量级（+91%），且新增项都是例行交回。sweep 现有口径已声明「L2 甄别留给调用方」，本次不改 SQL，只写影响并在上线后观察 LIMIT 100 是否溢出、是否需要加 `reason` 非空或 PR 引用过滤。
- 小獭回传、检视轮次、PR 呈递闸、matter 登记路径：行为变化点逐条列在下表。
- 测试辅助：`tests/capability/helpers/model-visible.ts:33` 的 `yieldScript` 默认参数必须同步，否则能力层 golden 全部撞「outcome 参数报错」。
- 前端：无需改动（三态仍在）。

| 行为 | 现在 | 恢复后 |
|---|---|---|
| 普通答疑交回 | `close` → idle | `to:['user']` → idle（相同） |
| 交付汇报交回 | `close` → idle | idle（相同；可见性交给未读层，另修） |
| 真等搭档答复（非 L2） | `request_user` → 等待中 | 不亮；需要跟踪时登记 matter |
| L2 拍板 | `request_user` + matter | `expects_partner_decision` + matter（不变） |
| 小獭交回 user | 只允许 `request_user` | 普通交回（无 outcome） |
| 受限档/夜审 | 禁止 outcome | 参数面已无 outcome |
| 呈 PR 请拍板 | 必须 `request_user` + 决策卡 + 残留披露 | `to:['user']` + 决策卡 + 残留披露 + **L2 标**（不再要求 outcome） |
| `to:['user']` 缺 reason | 拒绝（请求搭档行动须填 reason） | 放行（reason 仅建议） |

## 风险与约束

| 风险 | 处置 |
|---|---|
| 非 L2 的「等你回话」不再点亮，可能漏事 | 明确写进工具描述与未决问题：要跟踪就登记 matter；上线后观察漏事案例，优先修未读层 |
| 机械闸失去 outcome 判定后误拦/漏拦 | 闸改为「to 含 user + PR + 请求措辞 → 决策卡 + 残留披露 + L2 标」；獭间回传不在半径内；测试覆盖正反例 |
| 呈 PR 拍板强制 L2 标（比现状收紧） | 行为表显式记录；理由：PR 合入属审批门，且列表可见性只由 matter 承载；L2 标自动登记 matter，保证「等你拍板」不退化 |
| 旧数据 `userActionRequired` 失效导致进行中会话提示消失 | 一次性行为变化，写进不兼容更新；不做时间窗兼容（避免重蹈 14 天覆辙） |
| `matter_sweep` 候选池约 +90% | 写进影响范围；上线后观察 LIMIT 100 溢出，必要时加过滤，不预改 |
| `to:['user']` 缺 reason 由拒变放行 | 行为表显式记录；工具描述仍建议写 reason，不加硬闸 |
| 代码面删除可能遗漏消费方 | 改动清单逐文件列明（含 usecase 与测试辅助）；全仓 grep `outcome` / `userActionRequired` / `closedWith` 作为自检项（排除无关同名变量） |
| 同一 PR 多轮呈递会重复登记 WAITING_PARTNER matter（闸强制 L2 后新可达） | 已知限制，不在本 PR 加去重机制（按 PR 号去重需要新的解析与合并口径，属新机制，须单独审视）。若上线后板面同决策多条成为困扰，另立特性；当前板面可手动 `SUPERSEDED` 收口 |

## 不兼容更新

- `yield.outcome` 参数删除：旧提示词、旧调用方传 `outcome` 会收到参数错误（fail-closed，明确提示）。
- `userActionRequired` / `closedWith` 不再参与投影：历史会话的「等待中」可能立即消失；L2 matter 不受影响。
- 无 DB schema 迁移；旧字段保留在库中以便回滚审计。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| 状态承载点 | matter（业务对象）承载「等你动手」 | yield 参数携带状态 | 一个动作背四件事会不断长枚举；参数是路由契约，不是状态契约 |
| 可见性 | 交给未读/提示层，另行设计 | yield 加 inform / 派生 updated | 两版均被否；可见性不是交接语义的一部分 |
| 旧数据 | 不迁移、不时间窗 | 7 天宽限 | 宽限会产生第二套投影口径，且时间窗无业务来源 |
| 轻量询问 | 需要跟踪就登记 matter，否则不亮 | 保留 request_user 轻提示 | 搭档选择 full 回滚；轻提示可由 matter 承担，不新增第三种状态 |
| 机械闸 | 「决策卡 + 残留披露 + L2 标」 | 只留决策卡（不强制 matter） | PR 拍板属审批门；恢复后列表只认 matter，不强制 L2 会让「呈 PR 请拍板」退化为绿点——正是 15:20 原话要解决的问题；机械托底优先于自律 |

## 机制预算

本特性是**减法**：删除一个参数、一个投影分支、一套枚举语义。但它不是「白捡」：`to:['user']` 缺 reason 由拒变放行、PR 闸判定面**去掉 close 依赖但新增 L2 强制**（一放一收，受限档走 L2 豁免）都是行为变化，已在行为表与验证节列明；不新增机制面。反向记录（供后续维护者）：

- 退役条件：已达成（参数与投影即本特性删除）。
- 后续来源：若未读层改造需要新的会话级提示，应在未读/提示层设计，不在 yield 复活枚举。`expects_partner_decision` 的存在前提是 matter 登记副作用；若将来 matter 自动登记覆盖 L2 场景，可一并退役。

## 验证

**参数与校验**

- `yield` 传 `outcome` → 参数错误，提示「yield 只指定收件人」。
- `to: []` → 拒绝。
- `to:['user']` 缺 `reason` → **放行**（reason 仅建议；该行为变化显式断言）。
- `expects_partner_decision:true` 且 `to` 不含 user → 拒绝。
- `assignmentRole` 且 `to` 不含 otter → 拒绝。
- 小獭（routedOnly）`to:['user']` 普通交回通过。

**落库**

- invoke_end 不再写 `closedWith`；yield 条目不再写 `userActionRequired`。
- `expects_partner_decision:true` 仍产生 WAITING_PARTNER matter 与 `[待办]` 回执。
- `externalAllowed`：受限/夜审档删除 `userActionRequired` 前后均为 **1**（当前因 `legacyUserReturn` 不写该字段已为 1，且这是 `SUCCESSFUL_END_WHERE` 在 restricted 下允许收尾的必要条件）；普通会话由 0 变 1，但该列只用于 restricted 收尾校验，行为不变。

**投影**

- 有 WAITING_PARTNER matter → `awaiting_user`。
- 无 matter + running invoke → `processing`。
- 有历史 `userActionRequired` 条目但无 matter → `idle`（行为变化显式断言）。
- 旧 `closedWith` 数据 → `idle`。

**机械闸**

- 本轮呈递 PR + 请求拍板 + 无决策卡 → 拒绝（既有 `PR_CARD_GATE_REJECTION`）。
- 有决策卡但卡内无残留披露 → 拒绝（`RESIDUAL_DISCLOSURE_REJECTION` 不得丢）。
- 有决策卡 + 残留披露 + 未打 L2 标 → **拒绝**（要求 `expects_partner_decision: true`，自动登记 matter）。
- 獭间交回（`to` 不含 user）+ PR 引用 + 「可以合入」→ **不被闸拦截**（保住现有行为）。
- 检视回执路径按既有流程用例回归。

**回归面**

- `tests/interface-adapters/agent-runtime/tools/yield-close.test.ts` 改名/改为 `yield-handoff` 语义，覆盖新规则。
- `tests/interface-adapters/agent-runtime/tools/pr-card-gate-speak-yield.test.ts`、`matter-yield-registration.test.ts`、`speak-pr-remind.test.ts` 回归。
- `tests/capability/golden/yield-handoff-protocol.golden.ts` 与 `tests/capability/helpers/model-visible.ts` 同步（`yieldScript` 默认参数去掉 outcome）。
- e2e：`tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts`、`dispatch-chain-drain-e2e.test.ts`、`room-dispatch-integration.test.ts` 去掉 outcome / `userActionRequired` 断言。
- `matter_sweep` 候选池口径：新增一条只读用例，断言 close 轮现在会进池（预期行为），并在上线后观察 LIMIT 100 溢出。
- `state-inventory` 交接档案：「进行中」只剩 `processing` 的断言。
- 前端列表三态测试不变。

**回滚**

- 代码回滚到前一版即恢复 outcome 参数与投影；旧数据字段仍在库中，无需迁移回填。
- **回滚会翻转的时间窗**（两个窗口分写）：
  - **12-03 ~ 本特性上线点**：这期间的条目带 `userActionRequired` / `closedWith`。上线后投影不读 → 这些「等待中」不亮；回滚后投影重新读 → 重新亮。翻转的是这一段。
  - **本特性上线后**：新代码不写字段。无论上线期间还是回滚后，投影都看不到 `userActionRequired` → 保持 idle，**不会**被当成 `request_user`。
- 回滚时告知「12-03~上线点的等待态会重新出现」，不做数据修复。

## 改动范围

| 文件 | 操作 | 说明 |
|---|---|---|
| `src/interface-adapters/agent-runtime/tools/tool-factory.ts` | 修改 | 删除 outcome 参数/校验/落库分支与 `closeYieldTurn`；重写工具描述；PR 闸去 close 分支 |
| `src/usecases/conversation/send-entry.ts` | 修改 | `CreateYieldEntryInput.userActionRequired` / `CreateInvokeEndEntryInput.closedWith` 字段删除；metadata 写入删除 |
| `src/usecases/conversation/yield-assignment.ts` | 修改 | `assertExternalYieldAllowed` 签名去 `userActionRequired` |
| `src/usecases/ports/otter-tool-client.ts` | 修改 | 端口签名同步 |
| `src/frameworks/db/conversation/invoke-terminal-writes.ts` | 修改 | `externalAllowed` 条件去 `userActionRequired` |
| `src/frameworks/db/conversation/sqlite-conversation-repository.ts` | 修改 | `ACTIVITY_STATUS_SQL` 删 userActionRequired 分支 |
| `src/frameworks/agent/state-inventory.ts` | 核验 | 交接档案「进行中」口径收窄，不加逻辑只回归 |
| `src/bootstrap/clients.ts` | 修改 | 删除 `closeInvoke` 绑定（方法整体删除后无消费方） |
| `prompts/identity/BIG_OTTER.md` | 修改 | yield 说明同步为单一 `to` 语义（原「仅告知用 close」） |
| `tests/capability/helpers/model-visible.ts` | 修改 | `yieldScript` 默认参数去 outcome |
| `tests/interface-adapters/agent-runtime/tools/yield-handoff.test.ts` | 改名 + 重写 | 原 `yield-close.test.ts`（git 识别为 rename，相似度 69%）：close 语义用例整体替换为单一参数语义 + 闸三件套 + 受限档 L2 豁免 + 竞态 |
| `tests/interface-adapters/agent-runtime/tools/pr-card-gate-speak-yield.test.ts` | 修改 | 闸判定三件套：决策卡 + 残留披露 + L2 标（放行类用例补 L2 标；`close` 用例改为 `to:['user']`） |
| `tests/interface-adapters/agent-runtime/tools/speak-pr-remind.test.ts` | 修改 | `yieldTo` helper 的 `outcome:'request_user'` → `expects_partner_decision:true` |
| `tests/interface-adapters/agent-runtime/tools/matter-yield-registration.test.ts` | 修改 | 去掉 outcome 依赖；新增「打标但缺 reason → 仍登记」用例 |
| `tests/interface-adapters/yield-route-validation.test.ts` | 重写 | 原 outcome 截断用例失效；新 9 例覆盖剩余 hint 分支 + outcome 已移除提示 + 受限档行为 |
| `tests/usecases/conversation/room-yield.test.ts` | 修改 | `closeInvoke` → `createYieldEntry` |
| `tests/usecases/conversation/room-dispatch-integration.test.ts` | 修改 | 去 outcome |
| `tests/usecases/conversation/dispatch-chain-drain-e2e.test.ts` | 修改 | `outcome:'request_user'` → `expects_partner_decision:true` |
| `tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts` | 修改 | 去 outcome / `userActionRequired` 断言；收尾场景断言改为「首棒 c + 可选收尾棒」 |
| `tests/frameworks/db/conversation/sqlite-conversation-repository.test.ts` | 修改 | 投影三态与历史数据回退 |
| `tests/capability/golden/yield-handoff-protocol.golden.ts` | 修改 | 单一参数语义 |
| `docs/features/2026/12/09/F20261209yldrb-yield-single-parameter.md` | 新增 | 本文档 |

## 自审（作者侧）

- 方向来自搭档 16:27 卡片拍板（full）；本方案不复述已否的 inform/派生方案，只留溯源表。
- 明确不承诺解决「未读被吞」——避免把独立问题塞回 yield；后续去向已写追踪方式。
- 未以改动量大小作为推荐依据；这是架构简化，代价（非 L2 轻提示消失、reason 放宽、sweep 灌水）已写在风险与未决问题。
- 旧文档 F20261209ylcup（inform 方案）未合入，已删除；其被否记录整合进本文档「溯源」。
- **审视限制**：本轮检视獭与作者同为 ds flash（配额限制），属「同模型互审」，对抗价值打折；其报告已标 S1-S5 严重项与 8 条建议，已逐条处置（补影响面、补残留披露、修闸表述、删虚构字段、补计数口径）。异模型复审待配额恢复后可补。

## 实现记录

### 实现时新增的判断（方案未写、实现必要）

| 变更 | 原因 | 落点 |
|---|---|---|
| `SendEntry.closeInvoke` / 端口签名 / bootstrap 绑定一并删除 | `closeYieldTurn` 删除后无调用方，留死代码会误导后续读者以为收尾还有第二条路径 | `send-entry.ts`、`otter-tool-client.ts`、`bootstrap/clients.ts` |
| `updateDispatchLedgerOnYield` 跳过 `user` | 派工台账（`dispatch_records`）只记獭；交回搭档不是派工。真实实现是 `UPDATE ... WHERE otter_id=?`（对 user 零行，无害），但显式跳过让语义和测试桩都不再出现「给 user 记派工」 | `tool-factory.ts` |
| `invoke.talkingStonePassedTo` 现在记 `['user']` | close 路径不写该列；统一走 `createYieldEntry` 后，终态记录「最后一次交棒目标」。语义更准（行动权确实交回搭档），消费方只读展示/兜底，无行为变化 | `invoke-terminal-writes.ts` + e2e 断言 |
| 每个交回回合的时间线多一条「→ 交给 user」可见行 | close 路径以前既不产生 yield 条目也不发 `entry.yield`；统一走 `createYieldEntry` 后两者都有（`invoke.end` 事件仍由 agent-invoker 发射，未变）。用户可见变化：交回不是「静默收尾」，回到 12-03 加 close 之前的形态——这正是本特性的意图（可见性交还未读/提示层，不再靠参数隐去） | `yield-handoff.test.ts` 断言 + `web/src/lib/mappers.ts` 渲染路径 |
| `pr-card-gate.ts` 的 `decisionCardPresent` 在 tool-factory 不再 import | close 专属拒绝分支删除后无使用点（`checkYieldGate` 内部仍用） | `tool-factory.ts` |

### 行为变化（实现后复核，补充方案表）

- 小獭/检视者 `to:['user']` 现在**通过**（原 `closeInvoke` 里 `otter.type !== 'big'` 的拦截随函数删除消失）。方案「影响范围」表已列为预期（小獭交回 user = 普通交回）；「检视者提前收尾」的机械约束本就只剩流程纪律，方案「未决问题」已声明留待观察。
- 交回搭档的 invoke `talkingStonePassedTo=['user']`（原 close 为 null）；`matter_sweep` 候选池同步扩张（方案已列）。

### 与 #2155（yield 参数截断引导）的合并（rebase 后）

#2155 在 12-09 16:51 先合入 main，实现时 rebase 到它之上，`tool-factory.ts` 冲突按「保留截断引导架构 + 删除 outcome 分支」合并：

- 保留 `buildYieldTransmissionLossHint(receivedKeys)`、`validateYieldParams` / `validateFullYieldRoute` 的导出与 `receivedKeys` 透传。
- 删除 `outcome` 的三种路由分支（close / request_user / 獭间带 outcome），改为：`params.outcome !== undefined → 参数已移除`；`to` 含 user 直接放行；`assignmentRole` 用于仅-user 目标时报错（附 hint）。
- **hint 触发面缩小（如实记录）**：outcome 删除后，「截断只丢中间键」的形态多数不再撞闸（丢 reason 已放宽、丢 L2 标只在呈递闸拒绝且该文案不带 hint）。仍带 hint 的分支：`to` 缺失/畸形、受限档收件人非法、`assignmentRole` 误用于交回搭档、空收件人。这是收敛的副作用，不是回退——截断故障的根治仍在传输层，引导只在还能观测到的入口保留。
- `tests/interface-adapters/yield-route-validation.test.ts` 重写：原 5 个 outcome 截断用例已失效；新 9 例覆盖剩余 hint 分支 + outcome 已移除的提示 + 受限档行为。

### 验证结果

**机器锚点（可复验）**

- `npx eslint src tests/...`：0 error。
- `npx vitest run`（全量，586 文件 / 7566 用例）：**7554 passed, 8 skipped, 4 failed**。4 个失败全在 `tests/game/game-harness-tools.test.ts`，错误为 Playwright `browserType.launch: Executable doesn't exist ... chromium_headless_shell-1254`；主仓基线跑同文件同样 4 failed（缓存内只有 1234 版本）→ 环境缺陷，与本改动无关。
- 本改动涉及的 19 个测试文件逐一通过：`yield-handoff.test.ts`(13)、`pr-card-gate-speak-yield.test.ts`(13)、`speak-pr-remind.test.ts`(19)、`matter-yield-registration.test.ts`(9)、`sqlite-conversation-repository.test.ts`(40)、`dispatch-committed-yield-e2e.test.ts`(33)、`dispatch-chain-drain-e2e.test.ts`(1)、`room-yield.test.ts`(3)、`room-dispatch-integration.test.ts`(1)。
- 全仓 grep `userActionRequired|closedWith`：仅剩新测试里对历史数据的显式断言与投影注释；`outcome` 在 yield 面仅剩「已移除」的拒绝提示与受限档 forbidden 列表（防御）。

**能力层 golden（已在检视轮 2 后补跑）**

- `yield-handoff-protocol` 跑通：3/3 采样成功（`completed=true / hasContent=true / yieldTool=true / tsp=["user"] / speakTool=true`），记录行落在 `data/metrics/golden-results.jsonl`（`golden_id=yield-handoff-protocol`, `model=deepseek-v4.1-flash`, `n=3`, `successes=3`, `passed=true`）。
- 首次采样超时的定位：`config/config.test.local.yaml` 的测试端点模型（mimo-v2.6-flash）发不出可用响应。可复验的证据是行为差异——本次另跑无关场景同样超时（该次观察未落记录，仅有本次的失败记录行）；换成当前可用的 ds flash（openai 兼容网关）后一次通过，golden 断言与场景未改。**局限（如实标注）**：具体失败层（模型下线 / 鉴权 / 其他）未记录错误码，只确证「主机可达、模型请求无果」，半年后复述根因时不要写成网络不可达。
- 复跑操作备注：golden 记录的 `model` 字段默认取 golden 模块的静态校准标签（这里会写 `mimo`），复跑时用 `OTTER_TEST_LLM_MODEL=<实际模型>` 覆盖，记录才能如实反映执行模型。
- `matter_sweep` 候选池 +91% 的规模效应、`state-inventory` 交接档案「进行中」收窄的实际体感，均待上线后观察，本 PR 未做实测。

### delta 修复（检视轮 1 → 2）

检视獭（同模型互审）报告 5 严重 + 4 建议，逐条处置：

| 编号 | 发现 | 处置 |
|---|---|---|
| S2（最重） | `registerMatterOnTaggedYield` 里 `(params.reason as string).trim()` 在 reason 缺失时抛 TypeError，被 catch 吞掉 → 交棒成功但 matter 未登记，列表回到 idle——正是本特性要保证的可见性在闸强制 L2 后当场失效。改动前该路径不可达（L2 需 reason），是本 PR 放宽 reason 才打开的新路径 | 改为 `typeof reason === 'string' ? reason.trim() : ''`，空则用兜底文案「待搭档裁决（本轮 yield 未填 reason，详见本轮发言）」登记；`matter-yield-registration` 新增「打标但缺 reason → 仍登记」用例锁定 |
| S5 | 文档声称 `pr-card-gate-speak-yield.test.ts`「含受限档跳过 L2 用例」，实际不存在；闸的受限档豁免分支零覆盖 | 在 `yield-handoff.test.ts` 补真实用例（受限档呈递 PR + 卡 + 残留 → 通过且不登记 matter）；文档表述改正并把用例指向新文件 |
| S4 | 注释编号禁绝闸命中 2 处（`yield-route-validation.test.ts:2,4` 的 `F2026…` 编号） | 注释改为文字描述，本地跑 `check-pr-anchor-discipline.mjs` 归零 |
| S5b | 改动范围表漏 3 个测试文件、`yield-close.test.ts` 实为改名非重写 | 表格补全并把「重写」改为「改名 + 重写（相似度 69%）」 |
| 建议 1 | 文档把可见变化写成「SSE 事件由 invoke.end 变为 entry.yield」，与实现不符（invoke.end 仍由 agent-invoker 发射） | 改为「每个交回回合的时间线多一条『→ 交给 user』可见行」，并说明这正是恢复 12-03 前的可见形态 |
| 建议 2 | 同一 PR 多轮呈递会重复登记 WAITING_PARTNER | 写入风险表；不在本 PR 加去重机制（属新机制，按 PR 号去重需新解析与合并口径），留待独立特性 |
| 建议 3 | `checkYieldGate` 与 tool-factory 各算一遍「PR 引用 + 请求措辞」，词表改一侧会漂移 | 抽出 `isPrPresentationRequest()` 供两处共用（行为不变，`pr-card-gate` 既有测试全绿） |
| 建议 4 | #2153 也改 `tool-factory.ts` | 记录为合并时需 rebase 的撞车点 |
| S1 | CI 红：PR body 缺「## 测试改动声明」段 | PR body 补该段（删除/放宽容量的测试改动需显式声明） |
| S3 | 能力层 golden 记录缺失（`results.jsonl` 无本 PR 记录） | 已解：换到可用测试端点后补跑 `yield-handoff-protocol`，3/3 通过并落记录（见「能力层 golden」段）。首轮无记录的原因是测试端点模型不可用，非本改动回归 |
