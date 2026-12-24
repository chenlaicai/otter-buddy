---
id: F20261224crdup
title: 修复确认卡点击后界面出现两条相同用户消息（乐观 tmp 与真 entry 双重残留）
summary: "#2323 点击终审确认卡后界面出现两条相同用户消息。生产库实证后端只落 1 条 entry（幂等键完备），问题在前端：乐观 tmp 硬编码 si='user' 而真 entry 为 si='owner'，mergeMessages 按 st|si|content 去重永不匹配；且常驻 SSE handler 只 append 不清 tmp、POST 侧见真 entry 已存在即 early return，两条路径都残留 [tmp, real]。修复：新增 upsertUserEntryMessage 统一两个 entry.user 入口（原位替换同 content tmp、保留 atts，或清除残留 tmp），mergeMessages 对 user 角色去重忽略 si 并保留多重集计数。"
change_type: fix
created_at: 2026-12-24
created_in_conversation: df954d6b-7b49-4465-9ce4-b0ec4fec3f70
intent:
  problem: 点击确认卡（如「2316合入」）后对话界面出现两条一模一样的用户消息，刷新或下一次对账前不会消失
  expected_effect: 卡片确认只显示一条用户消息；乐观占位在真 entry 到达（无论常驻 SSE 还是 POST 流、无论先后）时被正确替换或清除；连发两条相同文本的真实用户消息不被误去重
  verify_by:
    type: behavior_check
---

# 修复确认卡点击后界面出现两条相同用户消息（乐观 tmp 与真 entry 双重残留）

## 背景与根因（对应 #2323）

### 现场与生产库实证

搭档点击 PR 终审确认卡按钮（文案「2316合入」）后，聊天界面出现两条完全相同的用户气泡。只读查询生产库 `data/otter-buddy.db`（`sender_id='owner' AND content LIKE '%2316合入%'`）：

- 时间窗内**只有 1 条**真实消息：`2026-12-24T02:11:46.495Z`，`id = card-confirm-c12892...`（由 `cardId:actionIndex:submitted` sha256 派生的确定性幂等 ID），`seq=13333`，正文为「2316合入」+ `html-card-reply` 回执围栏。

后端链路无重复落库：

- 确认卡走合并确认端点（前端 `api.confirmMergeCard`）→ 幂等落库（entry id 为 `card-confirm-<sha256>`）→ 广播 `entry.user`。
- 前端确认卡与普通消息**共用** `sendMessage(text, ..., confirmation)` 的乐观插入（`index.tsx` 966 行）：`userMsg = { id: 'tmp-'+Date.now(), st: 'user', si: 'user', content: text, ts: nowTs() }`，随后 `confirmation ? api.confirmMergeCard(...) : api.sendMessage(...)`。

### 前端重复的两处根因

1. **乐观 tmp 的 `si` 与真 entry 不一致，导致 `mergeMessages` 去重失效**：
   - 乐观 tmp：`st: 'user'`（角色），`si: 'user'`（硬编码 senderId），`content: text`。
   - 服务端真实 `entry.user` 与轮询快照：`st: 'user'`，`si: d.senderId || 'user'`——确认卡在后端落库的 `sender_id` 是登录用户 ID `'owner'`（生产库实证），所以真消息 `si === 'owner'`。
   - 普通发消息请求体传 `senderId: 'user'`，落库 `si` 恰好也是 `'user'`，因此普通消息从未暴露该问题；确认卡 `si` 首次出现 `'user'` vs `'owner'` 差异，原 `mergeMessages` 去重键 `` `${m.st}|${m.si}|${m.content}` `` 立即穿透，乐观 tmp 与真 entry **永不合并**。
2. **快照合并先造出 `[tmp, real]`，随后两条 `entry.user` handler 都因 id 已存在早退**：
   - 原常驻 `handlers['entry.user']` 与 POST `postHandlers['entry.user']` 第一行都是「若列表已存在该 `id` 的真 entry 则直接 `return current`」，只有真 entry **尚未**在列表里时才查找末尾同 `content` 的 tmp 做替换。
   - 而发送/对账链路会拉取服务端快照执行 `mergeMessages(before, snapshot)`（`index.tsx` 408 行）：快照里已含真 entry（`si='owner'`），`mergeMessages` 因 `si` 不一致判定本地 tmp 未被抵消而保留 tmp，同时把快照中的真 entry 合入列表 → 列表先变成 `[tmp, real]`。
   - 随后常驻 SSE `entry.user` 和/或 POST 响应流 `entry.user` 到达，均命中 `m.id === realMsg.id` 早退分支，**无人再清理 tmp**。后续每次轮询快照 `mergeMessages` 也因 `si` 不等继续保留该 tmp，双气泡持续存在（只有整页刷新重拉初始快照才消失）。

## 方案设计

全部改动在前端消息列表状态层（后端不动）：

### 1. 新增 `upsertUserEntryMessage(list, realMsg)`（`web/src/lib/message-stream.ts`）

语义：真 `entry.user` 消息到达列表时的**幂等 upsert**，统一替换/去重同内容的乐观 tmp：

1. 若列表中**已存在** `m.id === realMsg.id`：过滤掉所有 `id.startsWith('tmp-') && st === 'user' && content === realMsg.content` 的残留乐观气泡；若无 tmp 被清掉则直接返回原数组引用（避免触发多余渲染）。
2. 若真 entry **尚不存在**：找到**最后一条**满足 `tmp-` 前缀、`st === 'user'` 且 `content` 相同的下标，用 `realMsg` 原位替换它（若 `realMsg` 无 `atts` 则保留 `tmpMsg.atts`）；该分支只消被替换的一条 tmp（保留多重集语义），找不到 tmp 则 append 到末尾。

### 2. 两个 `entry.user` handler 统一接入

- 常驻 `handlers['entry.user']`：保留原有 `userMsg` 字段构造（含 `sn`、`atts`、`yieldTargets`、`verifiedCardId` 等映射）与 `batchUpdateMessages(activeId!, ...)` 批量更新入口，仅将更新函数替换为 `upsertUserEntryMessage`（替代原「同 id 已存在早退、否则末尾同 content tmp 原位替换」的内联逻辑）。代码中不存在 `mergeCardActions` 增量合并或非 active 对话 `unreadBump` 分支，此处按实际实现订正。
- POST `postHandlers['entry.user']`：保留原有的 `verifiedCardId` 原位补标分支（`confirmedCardId` 且真 entry 已存在时打标返回）；其余路径统一调用 `upsertUserEntryMessage(list, realMsg)` 替代原 `[...prev, realMsg]` / `mergeMessages`。

### 3. `mergeMessages` 的 user 去重键兜底

`mergeMessages` 去重 key 计算抽出为 `dedupeKey`：`` `${m.st}|${m.st === 'user' ? '' : m.si}|${m.content}` ``——当角色字段 `st === 'user'` 时忽略发送者字段 `si`（乐观 tmp 的 `si` 硬编码为 `'user'`，真 entry 的 `si` 为后端 `senderId` 如 `'owner'`），`st` 段仍保留；非 user 角色维持 `st|si|content`。同时计数匹配（`used` 下标数组）保证内容多重集语义：列表里有两条同 content 的不同 entry 时，`seen` 计数允许匹配两个不同条目，不会把两条真消息合并成一条。

> 注：`mergeMessages` 的 key 里 `m.st` 是消息角色（`'user'`），时间戳字段是 `ts`——原 key `` `${m.st}|${m.si}|${m.content}` `` 本就不含时间戳！原实现之所以不能抵消 tmp，唯一原因就是 `si` 不一致（乐观侧 `'user'` vs 真 entry `'owner'`）。因此把 user 角色的 `si` 段置空后，轮询快照 `mergeMessages` 即可按 content 多重集正确抵消 tmp；`upsertUserEntryMessage` 则负责两条实时 SSE 通道的即时替换/去重。两层配合覆盖先后顺序的所有组合。

## 取舍与边界

- **与已合入 main 的 #2325（卡片回执 `senderId` 对齐 `'user'`）的关系**：本分支基于的 `c0074fe3e` 上确认卡后端落库 `sender_id` 为 `'owner'`（生产库实证）；#2325 合入后新落确认卡的 `senderId` 已对齐为 `'user'`。两者文件域零重叠，且本 PR 的 `mergeMessages`（忽略 user 角色 `si`）与 `upsertUserEntryMessage`（按 `st='user'` + `content` 消 tmp）**不依赖特定 senderId 取值**：对 `'owner'`（历史存量消息）与 `'user'` 同样成立，并继续防御快照与 SSE 任意先后顺序造成的 tmp 残留。因此与 #2325 是互补双保险而非替代关系，合流后 web 测试全绿。
- **不按纯 `st` 匹配 tmp**：`st` 本就不同，靠 `content` 与角色 `st='user'` 匹配同一条确认卡的乐观占位（`upsertUserEntryMessage` 不看 `si` 和 `ts`，所以不受时间戳差影响）；确认卡正文含唯一 `html-card-reply` 回执围栏，同一时刻连点两次同卡时后端幂等只产一条 entry，多条 tmp 也会一次性收敛成 1 条。
- **普通发消息（`sendMessage`）链路**：普通消息每次点击一条 tmp 对应一条真 entry，`upsertUserEntryMessage` 原位替换末尾同 content 的 tmp，行为不变；连发两条同文消息时两条真 entry 依次各替换一条 tmp，不会合并真消息。既有边界（非本 PR 引入）：连发两条完全相同文本时，真 entry 总是替换**末尾** tmp，若第一条真 entry 先到而后一条 tmp 仍在列表中，会出现短暂的位置与 `seq` 顺序颠倒（原内联实现同为替换末尾 tmp；单条逐条发送无此现象）。
- 不动后端幂等与广播模型，改动半径仅限 `web/`。

## 测试验证

`web/src/lib/message-stream.test.ts` 新增 4 例（`upsertUserEntryMessage` / `mergeMessages`）：

1. `si='user'` 的乐观 tmp 与 `si='owner'` 的快照真 entry 经 `mergeMessages` 正确抵消 tmp 不残留双气泡。
2. 真 entry 已由快照/另一通道先插入时，后续 `entry.user` 到达（`upsertUserEntryMessage`）仍清掉同内容残留 tmp。
3. 常规场景 tmp 原位替换为真 entry，无 tmp 时 append。
4. 多重集语义：列表中有两条同内容 tmp 时只消被替换的一条，不误删另一条。

修复前（stash 源码改动）4 个新用例全部失败（4 failed / 37 passed）；修复后 `web` 全量 vitest **92 个测试文件 896 个测试全部通过**，`cd web && npx tsc --noEmit` 通过。
