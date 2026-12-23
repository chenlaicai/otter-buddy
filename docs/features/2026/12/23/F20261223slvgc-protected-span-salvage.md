---
id: F20261223slvgc
title: 保护段超窗改打捞式压缩，会话不再永久死锁
summary: error 终态堆积把保护段吹过窗后，每次调用都被预算闸永久拒绝；改为允许切点越过保护边界做摘要打捞，活性优先于完整性。
change_type: fix
created_at: 2026-12-23
capability_test: "n/a: 验收为 SDK 补丁级请求行为，由 durable-compaction-budget 夹具断言，不经对话能力"
intent:
  problem: "F20261222cmpbd 的保护段预算闸把「保护段超窗」当一次性终态，error 终态堆积撑大的保护段让会话永久 wedge，每次调用循环报错。"
  expected_effect: "保护段自身超窗时触发一次打捞压缩（摘要覆盖未答轮、留有界尾巴、原档保留），会话自愈继续；打捞无解时才保留明确失败。"
  verify_by:
    type: behavior_check
---

Refs F20261222cmpbd。未升级 SDK、未改平台代码、未新增状态表；全部改动在 pi-durable 补丁与其预算夹具。

## 根因

线上小獭（实现獭-2122c，kimi-256k）12-22 起一条用户轮的生成连续以 `stopReason: "error"`（空内容）收尾。SDK 语义里 error 终态不算对用户轮的回答，该轮从此一直是 pending；此后 1210 个工具轮与全部后续消息（10.7MB，约 380 万估算 token）滚入「保护段」。cmpbd 的预算闸在 `generation.js` 选点前检查「系统基线 + 保护段 ≤ 窗口 − 预留」，超窗即 `failModelError`；阈值/手动压缩按设计不可裁保护段，于是每次 invoke 都撞同一拒绝、平台发系统错误消息、再触发 invoke——无限循环，用户看到「一直出现」。

## 三难取舍的翻转

cmpbd 的取舍是「固定尾部上界 + 完整保留未答轮」优先、「每轮都能继续」可放弃。本修复在保护段**自身**超窗时翻转优先级：完整性让位于活性——此时「完整保留未答轮」在数学上已不可能（单独就装不下），死守它换来的是永久死锁。打捞路径摘要覆盖未答轮（原档 entries 永真保留可追溯），只留最近一个有界尾巴，会话继续。

## 机制

1. `salvageCut(view, keepRecentTokens)`：与 `selectCut` 同构，但边界取全部贡献而非 pending 起点，尾部仍受 8 条 / 48,000 字节 / `keepRecentTokens` 折算上界约束。切点取「以 user 消息开头的贡献」：`userTurns` 的 `starts` 集合只覆盖开始于已结清状态的轮（pending 置位后续 user 不入集），wedge 区内为空，故打捞自建切点判定；从 user 开头切保证工具调用配对在尾巴内完整。
2. 压缩任务：`input.salvage === true` 时直接用 `salvageCut`，跳过 pending 边界的两轮 selectCut（那两轮在 wedge 下必然只切到保护段前缘，等于没切）。
3. `generation.js`：保护段检查改在 `planningView` 上计算（阻塞压缩候选落头后的视图——这是必要的正确性修正，否则打捞成功后仍按旧视图误判）。装不下且本 run 未试过打捞、且 `salvageCut` 有解时，创建 `reason: "overflow", salvage: true` 的阻塞压缩子任务并等待，复用既有候选/最终闸/原子落头链路；子任务失败按既有 `compactionFailure` 终态上抛，不循环。打捞也无解（单条消息即超窗）或本 run 已试过仍装不下，保留原 `[context-budget]` 明确失败。

## 验收

`npx vitest run tests/frameworks/agent/durable-compaction-budget.test.ts`：新增「salvage-compacts a protected span wedged by error-final turns, then answers」——40 条 20KB error 终态轮 + 新输入，断言 `overflow` 打捞压缩一次、摘要带裁剪标注、续答成功、保护尾巴 ≤8 条、全部原始输入留档。该用例在 main 补丁上复现线上失败签名（`unanswered` + `[context-budget]`、零请求），红绿对证成立。同文件 11/11 及 `compaction-threshold`、`durable-compaction-metrics`、`compaction-synthesis-shadow` 共 28/28 通过；`node scripts/check-sdk-patch.mjs` 通过。

## 边界与回滚

摘要有损：被覆盖的未答轮只以摘要形式进入后续上下文（原始 entries 可查询）；尾巴外的近期未答用户输入不再逐字出现，与 cmpbd 既有「超窗恢复可不留可选旧尾」同一性质。打捞压缩本身失败（如供应商持续 403）按瞬断终态上抛，不制造新循环。`CompactionInput.salvage` 为可选字段，旧 runner 读到含 salvage 的输入时按普通 overflow 压缩处理（退化为不切保护段、complete 空转、生成侧明确失败），不崩溃但不自愈——与补丁整体回滚等价。回滚：revert 本 PR 并重新应用旧补丁，无数据迁移；已落头的打捞压缩是合法压缩头，不回滚。
