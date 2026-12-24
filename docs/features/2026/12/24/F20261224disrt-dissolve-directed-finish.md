---
id: F20261224disrt
title: 修正 dissolve 定向工作终态判别，改为显式因果凭证与可核验存量证明
summary: 保留 partner 拍板保留的定向工作精确终态 veto，移除「后发即覆盖」与多目标共享 signalMeta 消账的误放面，改为 invoke 投递清单、按目标隔离回执与存量因果证明；只读核验 9 个历史 workId 均可凭因果证据通过退场检查。
change_type: fix
capability_test: "n/a: 定向终态归因修正由真实 SQLite 仓储单测（含临时 durable 会话库）与链引擎/路由单测覆盖；生命周期能力测试需 LLM 端点"
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "dissolve 退场闸的定向工作精确终态判定只认 trigger_entry_id/yieldEntryId 直绑 invoke 或 replyToYield 回链，漏掉合并 hop、恢复注入未读与 steer 消费路径；但纯时间窗（条目入库后起跑即算覆盖）与条目级共享 signalMeta 又会把无关 invoke 或他人 steer 回执错算成该工作已完成。"
  expected_effect: "直接绑定与 replyToYield 回链判定保持原样；新发生的投递以显式因果凭证关闭（invoke metadata.deliveredEntryIds 精确包含条目 ID 或对应发言 ID、按目标隔离的 signalReceipts 绑定目标与宿主回执）；存量数据仅在单目标 signalMeta 回执与覆盖 consumedAt 的终态宿主吻合、或 durable 会话记录证明精确投递信封进入已完成生成任务且宿主 invoke 覆盖该任务区间时放行；纯时间靠后的无关 invoke 与多目标共享 signalMeta 不再消账。"
  verify_by:
    type: behavior_check
---

## 背景与约束

#2326 报告交付完成的 small 獭 dissolve 被 `定向工作 <workId> 未见精确终态` 大面积拦截。

硬约束：`F20261223rgate` 记录 partner 拍板拆 10 道过度防御闸时，明确把「定向工作无精确终态」列在**仍拦**保留面内（`docs/features/2026/12/23/F20261223rgate-gate-removal.md` 预注册段）。因此本修复**不删除、不豁免该闸**，只修正 `finished` 判别与投递证据链（`Modification-Class: narrow-fix`）。

首轮异体审查指出本 PR 初版两处误放与一个健壮性问题，本版全部闭合：
- **S1（纯时间窗误放）**：`i.started_at >= e.created_at` 不证明条目被注入该 invoke。复现：旧派工 `pending-task`（+10s）从未投递，另一条无关 `separate-task`（+20s）触发 failed invoke（+21~+22s），退场闸会把目标直接 `dissolved`。
- **S2（条目级共享回执串账）**：`signalMeta` 写在 entry.metadata 上且不含 targetId，多目标消息中 A、B 任一 steer 成功都会覆写它。只 steer 给 B 时，A 的一条覆盖 `consumedAt` 的无关终态 invoke 就能替 A 消账。
- **A1（畸形内层 JSON 抛错）**：`metadata.signalMeta` 为 `'not JSON'` 时双层 `json_extract` 抛 `malformed JSON` 中止整个快照查询，丢失「哪个条目缺证据」的归因。

## 根因与真实投递链（file:line）

`src/frameworks/db/otter/sqlite-routine-retirement.ts` 的 `directedEntries()` 原 SQL 只认直绑与 `replyToYield` 回链，漏掉：
1. `dispatch-chain-engine.ts` 的 `buildMessageWithContext` / `invokeHop`：合并 hop 只把末尾 hop 写进 `yieldEntryId`，而 prompt 实际拼接了未读批 `filtered`；跨重启恢复 invoke 的 `trigger_entry_id` 可能指向前序 invoke 而非条目。
2. `dispatch-chain-engine.ts` 的 `admitLiveYield` → `pi-session-factory.ts` `admitCommittedYield`：live yield 经 `admitLegacyTeamInput` 直接注入正在运行的 holder invoke，`holderInvokeId` 原先未落主库 invoke 元数据。
3. `signal-router.ts` 热池 `steer` / `followUp`：成功注入运行中会话时只写条目级 `signalMeta`，没有按目标区分的回执。

## 方案与边界（因果证据模型）

### 1. 新发生投递的显式因果凭证（写入端）

- **冷 invoke 投递清单 `deliveredEntryIds`**：`buildMessageWithContext` 额外返回实际拼入 `## 对话历史` 且目标面向本獭（或无定向接收者）的条目 ID；`invokeHop` 连同 `yieldEntryId` 透传 `deliveredEntryIds`，由 `agent-invoker.ts` 在 `sendEntry.createInvoke` **创建 invoke 同一语句**写入 `invokes.metadata.deliveredEntryIds`（先于 invoke 终态落库，无事后补写竞态）。
- **live yield holder 绑定**：`admitLiveYield` 收到 `state: 'accepted'` 后把 `yieldEntryId` 合并写入返回的 `holderInvokeId` 对应 invoke 的 `metadata.deliveredEntryIds`（保留原有数组元素，失败只记 warn 不阻断路由；存量未写清单的情况由回复链或 durable 兜底判定）。
- **按目标隔离回执 `signalReceipts`**：
  - `signal-router.ts` 在 `markEntrySignalConsumed` 写原有 `signalMeta`（防重燃字段保持不变）的同时，回读最新 entry metadata 并合并写入 `metadata.signalReceipts[targetId] = { action, consumedAt }`，多目标依次销账互不覆盖；`routeTriggerMessage` 显式把 `targetId` 传给 `markConsumed`。
  - 链上忙碌 hop `delegateBusyHop` 委托成功后按实际命中的投递方式（steer 或 followUp）写同一格式的 `signalReceipts[targetId]`。

### 2. 退场读取侧 `finished` 判定（SQL）

所有子句都在既有 `i.conversation_id=e.conversation_id AND i.otter_id=@otterId` 与 `i.status IN ('completed','aborted','failed')` 约束下并列：

1. **既有保留**：`i.trigger_entry_id=e.id`、`json_extract(i.metadata,'$.yieldEntryId')=e.id`、`replyToYield` 回指发送者的终态 yield 链。
2. **显式投递清单**：`deliveredEntryIds` 为数组（`json_type` 守卫）且 `json_each` 精确包含 `e.id`（或 yield 条目的 `yieldSpeakEntryId` 字符串）。
3. **按目标隔离回执 `signalReceipts`**：`signalReceipts` 为对象时只取 `receipt.key=@otterId` 且 `action IN ('steered','followed_up')` 的回执；有字符串 `holderInvokeId` 时只认该 invoke 本身，无 `holderInvokeId` 时要求该 invoke 区间覆盖 `consumedAt` 且已到终态（外层 `i.status` 与 `ended_at IS NOT NULL` 保证）。
4. **存量单目标 `signalMeta` 兼容**：仅当 `json_array_length(e.yield_targets)=1` 且唯一目标就是 `@otterId` 时，`signalMeta.consumed IN ('steered','followed_up')` 不可能写给别的目标（不存在跨目标串账），结合 `i.started_at <= consumedAt <= i.ended_at` 且 `i.ended_at IS NOT NULL` 认定宿主已消费。内层解析统一经 `CASE WHEN json_valid(...) THEN json_extract(...) ELSE NULL END`，CASE 短路保证 `'not JSON'` 不抛错（闭合 A1）。

`json_each` 入参一律用 `json_type(...)='array'/'object'` 的 CASE 守卫，非数组/非对象 metadata 不会抛错。**纯时间窗 `i.started_at >= e.created_at` 与多目标共享 `signalMeta` 彻底移除。**

### 3. 存量历史兜底（`routine-retirement-durable-proof.ts`）

对 SQL `finished=0` 的存量定向条目，`SqliteRoutineRetirement` 在注入了 `durableSessionsDir`（`app.ts` 装配时传 `durableSessionDir(sessionDir)`）且目标 durable 文件存在时做**只读**因果核验（`readonly: true` 打开 `<durableSessionsDir>/<targetOtterId>.sqlite`）：

- **急讯与 live yield 投递信封**：在 durable `entries` 找 `kind='pi.user'` 且内容含精确标记的记录——急讯 `【急讯 msg:<entryId>】`，或 yield 交棒信封 `交棒 ID：<entryId>；来源：` 且同一记录含 `；接收者：<targetOtterId>`（防止引用转述误判）。
- **历史未读注入的 yield 发言**：对 yield 取 `yieldSpeakEntryId` 指向的已完成 speak 正文（缺省按源 invoke 前序最近 speak 回退，正文 ≥30 字符），要求出现在 durable `pi.user` 中，且**必须存在 `status='done'` 的 input submission 指向该 prompt 条目**（防纯文本巧合）。
- **终态闭环**：候选 prompt 关联的生成任务（prompt 自身 `byTaskId` 或 done submission `answer` 条目的 `byTaskId`）在 durable `tasks` 中 `status='terminal'` 且 `state.outcome.status='completed'`，并有起止时间窗 `[startedAt, endedAt]`；同时主库存在**同一目标獭、同一对话**、状态为 `completed`/`aborted`/`failed` 的 invoke 满足 `i.started_at <= startIso AND i.ended_at >= endIso`（完整包含任务执行区间，而非仅时间重叠）。
- 宿主为 `aborted`/`failed` 也可通过：steer 打断宿主或宿主后续工具失败时，durable 中该消息对应的生成任务仍可能已 `completed`（生产实证如此），关键是消息确已进入该宿主会话处理。
- durable 文件缺失、打不开或任何查询异常一律返回 `false`（继续 veto），不在退场主路径抛新异常。若某条历史定向工作确实找不到上述因果证据，仍如实报 `定向工作 <id> 未见精确终态` 继续拦截——不以「全放行」为目标。

保留不动的拦截面：唯一临时绑定核实、DB `running` invoke、进程内执行体运行检查、房间派工未投影、room `formal`、换世待恢复/预留、未闭环待办、未结束定时任务，以及 `commit()` 同事务快照比对（`lastInvoke` / `roomKeys` / `deliveryEntryId` 等）。

## 取舍

- **不采纳纯时间窗**：S1 复现已证明时间先后不构成消费因果，会吞掉未处理派工，违背 `F20261223rgate` 保留保险丝的本意。
- **不采纳条目级共享 `signalMeta` 给多目标消账**：S2 证明多目标写账互相覆盖；保留单目标兼容是因为单目标不存在第二收件人，再配合宿主区间覆盖闭合因果。
- **不采纳跨库裸时间重叠代替 durable 证据**：durable 回退优先用投递信封 `request_id`/标记/`done` submission 与任务终态的绑定，再用任务区间反查唯一宿主 invoke；对无投递标记或未完成任务的记录宁可继续 veto。
- **不采纳 issue 备选建议①（按工具池豁免整闸）**：会删掉 partner 保留的保险丝。
- 残余边界：`signalReceipts` 无 `holderInvokeId` 时仍以 `consumedAt` 宿主区间归因；`delegateBusyHop` 的 followUp 排队回执同样按该口径判定。`deliveredEntryIds` 覆盖上线后的新冷 invoke，历史未写该字段的冷 invoke 若有未读未消费记录仍可依赖 durable 或回复链核验。

## 验证

- 仓储测试：
  - `tests/frameworks/db/otter/sqlite-routine-retirement.test.ts`（7 例）、`sqlite-routine-retirement-causal.test.ts`（S1/S2/A1 负例与 `deliveredEntryIds`/`signalReceipts` 正例共 9 例）、`sqlite-routine-retirement-durable.test.ts`（durable 兜底正负例 7 例）：共 23 例全部通过；连同既有 `otter-retirement-race.test.ts`（16 例）共 39 例通过。
  - 判别力：换回初版仓储实现 12 例翻红（含 S1/S2 负例与 A1）；换回基线实现 11 例正例翻红且 S1/S2 负例保持绿；分别单独移除 `deliveredEntryIds` / `signalReceipts` / 单目标 legacy `signalMeta` / durable 兜底四个子句，对应正例分别翻红（4 / 2 / 2 / 3 例）。
- 路由与写入测试：`signal-router-receipts.test.ts`（2 例，多目标部分/全部 steer 归因）、`dispatch-chain-causal-receipts.test.ts`（3 例，`deliveredEntryIds` 透传、live yield holder 合并写入、delegated 回执）、`agent-invoker-delivered-metadata.test.ts`（1 例，`createInvoke` metadata 落库）全部通过；既有 dispatch-chain / signal-router / agent-invoker 相关回归 254+ 例通过。
- 只读真实库核验（`/tmp/check-legacy-2326.cjs`，生产主库与 durable 均 `readonly: true`）：9 个历史 workId `store.inspect(scope)` 全部 `INSPECT OK`，且不依赖时间窗：
  - `a7f8544d`、`d56b5353`、`c81e37f2`、`f7d43695`、`dc48a800`、`7d80661e` 6 条单目标 steer 由纯 SQL 单目标 legacy `signalMeta` + 覆盖宿主终态判定 `finished=1`（去掉 durable 兜底仍通过）；
  - `80b97dbd` 由既有 `replyToYield` 回链经 holder invoke `c1cfd02d`（completed）`finished=1`（另有 durable 投递信封证据）；
  - `cbe56559` 纯 SQL `finished=0`，由 durable 历史未读注入证明放行（speech 正文进入恢复 invoke prompt + done submission 回答任务完成 + 主库 invoke `d37dd31b` 完整包含任务区间）；无 durable 兜底时它仍报 `cbe56559 未见精确终态`；
  - `bbeb0886` 修复前已通过，`finished=1`。
- `npm run check:doc-frontmatter` 通过。
