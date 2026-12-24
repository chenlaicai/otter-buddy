---
id: F20261224disrt
title: 修正 dissolve 定向工作终态判别，覆盖原生合并、恢复与 steer 消费路径
summary: 保留 partner 拍板保留的定向工作精确终态 veto，仅修正 finished 判别漏算原生 followUp 合并 hop、串行跨重启恢复 invoke 与已确认 steer 宿主 invoke 的缺陷；真实库只读快照实证 8 个被拦 workId 全部解除误拦。
change_type: fix
capability_test: "n/a: 纯 SQL 终态匹配谓词修正，由真实 SQLite 仓储单测与既有退场竞态测试覆盖"
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "dissolve 退场闸的定向工作精确终态判定只认 trigger_entry_id/yieldEntryId 直绑 invoke 或 replyToYield 回链，漏掉原生 followUp 合并 hop、串行队列跨重启恢复 invoke（trigger_entry_id 指前序 invoke）与已确认 steer 注入的宿主 invoke，导致已交付小獭报『未见精确终态』永久锁死。"
  expected_effect: "直接绑定与 replyToYield 回链判定保持原样；同时认可两类已完成事实：定向条目入库后新起跑并到终态的同獭 invoke（覆盖合并/恢复消费），以及 signalMeta.consumed=steered 且 consumedAt 落在已终止宿主 invoke 运行区间内的消费事实；从未有 invoke 覆盖或宿主仍在运行时继续 veto。"
  verify_by:
    type: behavior_check
---

## 背景与约束

#2326 报告交付完成的 small 獭 dissolve 被 `定向工作 <workId> 未见精确终态` 大面积拦截。

硬约束：`F20261223rgate` 记录 partner 拍板拆 10 道过度防御闸时，明确把「定向工作无精确终态」列在**仍拦**保留面内（`docs/features/2026/12/23/F20261223rgate-gate-removal.md` 预注册段）。因此本修复**不删除、不豁免该闸**，只修正其 `finished` SQL 判别漏算真实已消费终态的问题（修法①既有语义内修，`Modification-Class: narrow-fix`）。

## 根因（file:line）

`src/frameworks/db/otter/sqlite-routine-retirement.ts` `directedEntries()` 的 `finished` 只匹配：
1. `i.trigger_entry_id = e.id` 或 `json_extract(i.metadata,'$.yieldEntryId') = e.id`；
2. 子獭用 `replyToYield = e.id` 且 `yield_targets` 回指发送者的 yield 链（#2330 补的分支）。

但 `dispatch-chain-engine.ts` 中：
- `pushCoalesced` 对普通回执 hop 合并：被唤醒 invoke 读全量上下文，只有最后一条 hop 的 ID 写进 invoke 元数据，先前被合并条目永远没有直绑 invoke；
- 串行队列条目在宿主 invoke 结束或进程重启后恢复时，新 invoke 的 `trigger_entry_id` 可能指向前序 invoke（链式祖先地址），`metadata` 不带 `yieldEntryId`；
- `signal-router.ts` 的 `steer` 注入成功后只写 `metadata.signalMeta = {"consumed":"steered","consumedAt":...}`，消息直接注入当前宿主 invoke（甚至打断宿主致其 aborted），不保证新建带直绑 ID 的 invoke。

对生产库只读核验（9 个附在 issue 的 workId）：其中 8 个 `oldMatch=0` 均被 `未见精确终态` 拦截（第 9 个 `bbeb0886` 本身 `inspect` 已通过，对应 issue 已拆掉的「未向召唤者交回」变体）。

## 方案与边界

在 `directedEntries` 的 `EXISTS` 内、`i.status IN ('completed','aborted','failed')` 约束下并列三个既有子句与两个新增子句：

- 新增① `i.started_at >= e.created_at`：定向条目提交后新起跑并到终态的同会话同獭 invoke。由于外层循环逐条检查所有定向条目，最新条目被覆盖即意味着其之前的条目也已越过；`commit()` 事务内重读快照并比对 `lastInvoke` 等字段，快照后新写入的 invoke 仍会触发「读回以后收到新任务」 veto；另有一层未限定会话的 `running` invoke 检查兜底。
- 新增② `signalMeta.consumed='steered'` 且 `consumedAt` 非空、满足 `i.started_at <= consumedAt <= i.ended_at`：确认被 steer 注入的宿主 invoke 已经终止（与既有把 `aborted/failed` 计入终态的口径一致）。

保留不动的拦截面：三禁与唯一临时绑定核实、`isRunning` 执行体检查、DB `running` invoke、`unprojectedRoomWork` 房间派工未投影、room `formal` 分支、换世待恢复/预留、未闭环待办、未结束定时任务，以及条目入库后无任何后续终态 invoke（未投递）或 steer 宿主尚未终止的场景。

## 取舍

未采用 issue 备选建议①（按工具池有无 track_work 豁免整闸）——那会删掉 partner 明确保留的终态 veto，且 tool_search 返回空不等于判定可靠；未采用账本互通（侵入 yield/track_work 双体系）或 24h 超时自动 sweep（延迟生效且引入新后台任务），仅修 `finished` 的 SQL 匹配条件。

## 验证

- 新增 `tests/frameworks/db/otter/sqlite-routine-retirement.test.ts` 7 例：修复前 3 失败（合并 hop / 跨重启恢复 / steer 宿主已终态）4 通过；修复后 7/7 通过，连同既有 `otter-retirement-race.test.ts` 16 例共 23 例通过。
- 只读真实库快照对照：修复前 9 个 issue workId 中 8 个抛 `未见精确终态`、1 个通过；修复后 9/9 `inspect(scope)` 全部通过（当前快照下其余 veto 也均不触发）。
- 生命周期能力测试 `small-otter-retirement.capability.test.ts` 需要 LLM 端点配置，未配置环境下 4 例按仓库设计跳过。
