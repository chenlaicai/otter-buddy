---
id: F20261224disrt
title: 修正 dissolve 定向工作终态判别为精确因果凭证，并收窄误放边界
summary: 保留 partner 拍板保留的定向工作精确终态 veto；以精确绑定条目自身 ID 的投递清单、steered 按目标回执与可核会话投递信封消账，移除裸时间窗、多目标共享 signalMeta、speak 替代 yield、followUp 排队当完成与卡片剥除后空壳 ID 等误放路径。10 个历史样本 8 个凭精确证据放行、2 个因缺精确 yield ID 凭证继续拦截。
change_type: fix
capability_test: "n/a: 定向终态归因修正由真实 SQLite 仓储单测（含临时 durable 会话库）与链引擎/路由单测覆盖；生命周期能力测试需 LLM 端点"
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "dissolve 退场闸的定向工作精确终态判定漏掉原生 followUp/steer、合并 hop 与恢复注入等消费路径；但任何宽松替代（条目后任意 invoke 起跑、多目标共享 signalMeta、speak 正文或 speak ID 替代 yield ID、followUp 仅入队回执、剥掉卡片正文后仍记条目 ID）都会让从未交付的工作被误当已完成并放行退场。"
  expected_effect: "只保留直接绑定（trigger_entry_id/yieldEntryId/replyToYield）与显式因果凭证：deliveredEntryIds 仅匹配条目自身 e.id（yield 只认 yield ID 且该 ID 来自真实交棒 hop/holder 接纳，历史未读行须剥卡片后有实质文本且完整进入最终 prompt）；signalReceipts 与单目标 legacy signalMeta 仅认 steered（followUp 入队记 queued 不消账）；存量 durable 兜底仅认含完整条目 ID 的投递信封且关联已完成生成任务与包含任务区间的终态宿主 invoke，绝不按 speak 正文子串匹配。无法提供上述精确凭证的历史条目继续 veto。"
  verify_by:
    type: behavior_check
---

## 背景与约束

#2326 报告交付完成的 small 獭 dissolve 被 `定向工作 <workId> 未见精确终态` 大面积拦截。

硬约束：`F20261223rgate` 记录 partner 拍板拆过度防御闸时，明确把「定向工作无精确终态」列在**仍拦**保留面内（`docs/features/2026/12/23/F20261223rgate-gate-removal.md`）。本修复**不删除、不豁免该闸**。

修改类别 `Modification-Class: mechanism-addition`（基线 = 本 PR 合入前的 `origin/main`）：相对基线，本 PR 在既有退场终态判定中新增了回执元数据凭证读写（`deliveredEntryIds`、`signalReceipts`）与跨库 durable 任务证明只读模块（`routine-retirement-durable-proof.ts`）。第二轮（D1–D3）的局部 diff 是在本 PR 自建的回执框架内进一步收窄误放条件（子口径近似 `scope-reduction`），但不得把「相对本 PR 前一轮提交的增量收窄」混同于「相对 `origin/main` 的变更类别」——PR 级声明统一按 `mechanism-addition`。

## 两轮审查问题与闭合概览

首轮（S1/S2/A1）与第二轮 delta（D1/D2/D3）均通过收紧凭证定义闭合：
- **S1 裸时间窗**：`i.started_at >= e.created_at` 曾让无关后发 failed invoke 关闭 `pending-task`。已删除。
- **S2 共享 signalMeta 跨目标串账**：条目级 `signalMeta` 无 targetId，多目标互相覆盖。改为 `signalReceipts` 按目标键隔离；多目标不再读共享 `signalMeta`。
- **A1 内层畸形 JSON**：`signalMeta='not JSON'` 双层 `json_extract` 抛 `malformed JSON`。统一用 `CASE WHEN json_valid(...) THEN ... ELSE NULL END` 与 `json_type` 守卫包裹。
- **D1 speak 替代 yield 消账**：初版允许 `deliveredEntryIds` 中的 `yieldSpeakEntryId` 给 yield 消账，durable 兜底也按 speak 正文子串匹配任意历史 prompt。由于 `getUnreadEntries`（`sqlite-entry-repository.ts:368-383`）在目标正常运行时就会读到 speak 正文，一篇 +10s 的旧 speak 就能给 +50s 才创建、从未投递的 `yield-2-pending` 消账。现 SQL 与 durable 都**只认真实条目 ID（yield 只认 yield entry.id）**，彻底去掉 `yieldSpeakEntryId` 匹配和 speak 正文子串匹配。
- **D2 仅入队 followUp 被当终态**：`durable-session.ts` 的 `followUp` 只返回 `'queued'`，宿主 abort 时 SDK 撤回未消费输入。把 `followed_up` 回执配 `aborted` 宿主终态会误放。现 `signalReceipts` 与单目标 legacy `signalMeta` 在 `finished` 中**仅认 `'steered'`**；`followUp` 入队成功只写 `signalReceipts[targetId].action='queued'`（`signalMeta.consumed` 仍写 `'followed_up'` 维持原有防重燃语义），`queued` 与 `followed_up` 均不进入 `finished`。
- **D3 卡片剥除后仍记完整送达**：`stripHtmlCardsOnly` 把 `html-card` 围栏替换为 `[html-card: ...]` 占位符，只有卡片的 `user` 条目渲染后不含任务正文。现 `buildMessageWithContext` 计算凭证 ID 时基于与实际拼接同一 `formatEntry` 产出的渲染行，并同时要求剥卡片正文去掉占位符后仍有非空文本、`message.includes(renderedLine)`（渲染行完整出现在最终返回 prompt 中），以及归属过滤（`yieldTargets` 为空或包含本獭）。

## 因果证据模型（当前真实生效规则）

### 1. 既有直接绑定（不变）
- `i.trigger_entry_id = e.id`
- `json_extract(i.metadata,'$.yieldEntryId') = e.id`
- `replyToYield` 回链（回复 yield 的 `reply.invoke_id = i.id`、指向源 invoke 发送者 `e.yield_targets = json_array(source.otter_id)`）

以上均在 `i.conversation_id=e.conversation_id AND i.otter_id=@otterId` 且 `i.status IN ('completed','aborted','failed')` 下判定。

### 2. 显式投递清单 `deliveredEntryIds`（只匹配 `e.id`）
- 冷 `user`/`system` 历史行：ID 进入 `deliveredEntryIds` 的前提是同时满足 D3 三项条件（归属本獭、剥卡片去占位符后有实质文本、渲染行完整包含在最终 `message` 中）。`filtered` 来自未读 `entry_type IN ('user','system','speak')`，不包含 yield 行，因此历史里见到某篇 speak **不会**给任何 yield ID 生成凭证。
- `yieldEntryId`：由当前 hop 的真实 `hop.yieldEntryId`（`invokeHop`）或 live yield 被宿主接纳时的 `yieldEntryId`（`admitLiveYield` 合并写入 `holderInvokeId` 的 `deliveredEntryIds`）写入。这两个来源绑定的是被投递的那笔 yield entry 自身 UUID。
- SQL：`json_type(i.metadata,'$.deliveredEntryIds')='array'` 时 `json_each` 匹配 `delivered.value = e.id`，**不再**映射 `metadata.yieldSpeakEntryId`。

### 3. 按目标隔离 `steered` 回执与存量单目标 `signalMeta` steer
- `signalReceipts`：`receipt.key = @otterId` 且 `json_extract(receipt.value,'$.action') = 'steered'`，有字符串 `holderInvokeId` 时只匹配该 invoke，否则要求 `i.started_at <= consumedAt <= i.ended_at` 且终态。
- 单目标 legacy `signalMeta`：仅当 `json_array_length(e.yield_targets)=1` 且 `json_extract(e.yield_targets,'$[0]')=@otterId` 时，认可 `consumed = 'steered'`（不再含 `'followed_up'`）且宿主 invoke 区间覆盖 `consumedAt`。

### 4. 存量 durable 只读兜底（`routine-retirement-durable-proof.ts`）
`app.ts` 注入 `durableSessionDir(sessionDir)`。仅对 SQL `finished=0` 的条目只读打开目标 durable sqlite：
- 候选 `pi.user` prompt **必须包含精确完整条目 ID 的真实信封标记**之一：
  1. `【急讯 msg:<entry.id>】`（`buildSteerText` 生成的急讯模板）；
  2. `交棒 ID：<entry.id>；来源：` 且同一文本含 `；接收者：<targetOtterId>`（`renderCommittedYield` 模板，见 `dispatch-chain-engine.ts:555`）；
  3. `【本次交棒 · <entry.id>】`（`agent-invoker.ts:640` 为受保护交棒注入的前缀，`receivedAssignmentId` 即 `sourceYield.id`）。
- **删除原「speak 正文子串 + `## 对话历史`」候选分支与 `resolveSpeechBody`**。含精确 yield ID 的信封才可能在交棒创建后生成，不会用历史可见性给未来条目背书。
- 关联任务（prompt `byTaskId` 或 `done` input submission `answer` 条目的 `byTaskId`）在 durable `tasks` 中 `status='terminal'` 且 `state.outcome.status='completed'`，有起止时间窗；主库存在同目标同对话、终态（`completed/aborted/failed`）invoke 满足 `i.started_at <= startIso AND i.ended_at >= endIso`（完整包含任务执行区间）。
- 文件缺失、异常、找不到信封或任务未完成一律返回 `false` 继续 veto。

### 保留不动的拦截面
唯一临时绑定核实、DB `running` invoke、进程内执行体运行检查、房间派工未投影、room `formal`、换世待恢复/预留、未闭环待办、未结束定时任务，以及 `commit()` 同事务快照比对。

## 取舍与机制识别检查点

- **诚实接受 8/10 而非凑 10/10**：收紧后生产样本 `cbe56559` 与 `fe9e5548` 只剩「对应 speak 正文进过后续 invoke 的对话历史 prompt」，找不到含精确 yield ID 的交棒信封、`deliveredEntryIds`、`yieldEntryId` 或回复链凭证。虽然对应獭后续确有推进任务，但那是 speak 历史可见性，不能证明该笔 yield 作为定向交棒已交付。按保险丝原意让它们继续 veto，需搭档/owner 事后显式核对或重新确认，不放松闸。该 2 个残余样本的 owner 核对已拆到 #2349 独立跟踪；PR 与收尾提交统一改用 `Refs #2326`（分支前两笔提交历史 trailer 含 `Closes #2326`，squash 合并消息按仓库 `COMMIT_MESSAGES` 设置仍可能触发自动关闭，#2349 保证跟踪载体不丢失）。
- **followUp 排队不消账的保守代价**：仅经 followUp 入队且没有 `steered` 回执、`deliveredEntryIds` 或 durable 精确信封佐证的条目可能继续被拦——这比在 abort 撤队时误放未完成工作更符合保留保险丝的原意。
- **不采纳纯时间窗或时间下界**：D1 反例证明即使加 `invoke.started_at >= yield.created_at` 时间下界也无法区分同一篇旧 speak 对应的不同 yield 任务（新 yield 在 speak 读取后才创建，或时间相近仍不可靠）；唯一可靠锚点是 yield entry 自身 ID。
- **机制识别七项检查点**（基线 = 本 PR 前的 `origin/main`，支撑 `Modification-Class: mechanism-addition`）：新增配置字段/枚举 ✗；新增状态机生命周期 ✗（不改退场状态机本身，仅改变 `finished` 的证据判定规则）；新增定时任务 ✗；新增信号类型 ✗（`queued` 仅为回执 JSON 中 `action` 既有值语义沿用，`steered` 同理）；新增持久化存储职责 ✓（在回执 `metadata` JSON 中新增写入并读取 `deliveredEntryIds`、`signalReceipts` 两个键——`origin/main` 基线代码中不存在这两个键的读写逻辑，属本 PR 引入的新记录职责，不依赖「R1 已引入」的自指基线）；新增被记住的后台分支 ✗（无后台任务）；新增跨模块/跨库读取调用路径 ✓（新增模块 `src/frameworks/db/otter/routine-retirement-durable-proof.ts` 跨 SQLite 读取接收方 durable session 的 `entries` 与 `tasks`，并由 `sqlite-routine-retirement` 退场判定路径调用）。第二轮子 diff 的净变化确为删除误放分支、收窄匹配条件，但不改变 PR 相对 `origin/main` 的机制新增定性。
- **B5 基线核对**：经合并最新 `origin/main`（`7f71d6617cbaec97c8ff795ad4b941970e5fa892`）后 `merge-base` 已对齐最新主线；合并提交纯净化由第三轮检视亲验（PR 改动文件未出现在合并 diff 中，`merge-tree` 冲突标记 0），不 rebase、保持普通 merge 增量提交。

## 验证

- **D1/D2/D3 红绿证据**：先在未改实现的 `20a7421ec` 上运行新写/改写的 6 个测试文件 → **12 failed | 19 passed**（D1 四变体含真实 `commit` 校验全红、D2 `signalReceipts`/`signalMeta` 负例与两处 `queued` 写入测试红、D3 剥卡片单元+E2E 测试红）。改实现后同批及扩展回归全绿。
- **基线与旧 head 交叉**：仓储三测试文件（24 例）在 `20a7421ec` SQL+durable 实现下 9 失败，在本轮实现下 24/24 通过；D1/D2 全部 7 个仓储负例在基线 `eb997c036` 上 7/7 通过（证明负例测的是防误放，不是新增机制独占的绿）。
- **本轮测试集**：`sqlite-routine-retirement.test.ts`(7) + `sqlite-routine-retirement-causal.test.ts`(9) + `sqlite-routine-retirement-durable.test.ts`(8) + `sqlite-routine-retirement-d123.test.ts`(7) + `otter-retirement-race.test.ts`(16) + `signal-router-receipts.test.ts`(3) + `dispatch-chain-causal-receipts.test.ts`(3) + `dispatch-chain-d3-receipts.test.ts`(1) + `agent-invoker-delivered-metadata.test.ts`(1) 共 55 例全部通过；关联 dispatch-chain/signal-router/agent-invoker 18 个文件 223 例通过。
- **生产只读核验 10 个样本**（`/tmp/check-legacy-2326.cjs`，主库与 durable 均 `readonly: true`）：**8/10 放行，2/10 继续拦截**：
  - 放行 8 条（全部纯 SQL 因果绑定，`entry SQL finished=1`，去掉 durable 兜底仍 `INSPECT OK`）：`a7f8544d`、`d56b5353`、`c81e37f2`、`f7d43695`、`dc48a800`、`7d80661e`（6 条单目标 steer `signalMeta` + 宿主区间）、`80b97dbd`（`replyToYield` 回链 holder `c1cfd02d`）、`bbeb0886`。
  - 继续拦截 2 条：`cbe56559`（目标 `e3036174`）与 `fe9e5548`（目标 `23ec9cbd`），`SQL finished=0`、durable 精确信封兜底也为 `false`，`inspect` 抛 `定向工作 <完整 id> 未见精确终态`——均无精确 yield ID 凭证，只有历史 speak 正文可见性，按设计如实保留保险丝拦截。
- `npm run check:doc-frontmatter`、ESLint、`tsc --noEmit` 通过。
