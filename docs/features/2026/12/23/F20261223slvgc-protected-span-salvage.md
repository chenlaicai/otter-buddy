---
id: F20261223slvgc
title: 保护段语义修正与超窗打捞，会话不再永久死锁
summary: pending 只认「纯文本答完」在工具收尾的獭对话里永不清零，保护段单调膨胀超窗后被预算闸永久拒绝；改为新输入开启新轮 + 超窗打捞压缩。
change_type: fix
created_at: 2026-12-23
capability_test: "n/a: 验收为 SDK 补丁级请求行为，由 durable-compaction-budget 夹具断言，不经对话能力"
intent:
  problem: "F20261222cmpbd 的 userTurns 只在「无未答轮」时才认新用户输入，獭每轮以 speak/yield 工具调用收尾使 pending 几乎永不清零，保护段从首条未答输入单调膨胀直至超窗；预算闸把它当一次性终态，压缩又不可裁保护段，会话永久 wedge、每次调用循环报错。"
  expected_effect: "每条新用户输入开启新一轮（保护段=最新轮），普通压缩即可消化历史未答轮；最新轮自身超窗时触发一次打捞压缩（摘要覆盖、留有界尾巴）；打捞无解才保留明确失败。"
  verify_by:
    type: behavior_check
---

Refs F20261222cmpbd。未升级 SDK、未改平台代码、未新增状态表；全部改动在 pi-durable 补丁与其预算夹具。线上案发现场（生产 durable 库只读解剖）：实现獭-2122c 干净回答停在 idx 706 后 2000+ 条消息零清零（含 13 条 error 终态与大量 speak/yield 工具轮），保护段 10.7MB ≈ 380 万估算 token；另两例对话同样模式（136/137 助手消息工具收尾、63MB 库从未压缩成功）。error 终态只是不清零的一种触发，结构性根因是清零条件依赖「助手消息不含工具调用」，在工具收尾的对话形态里天然稀有。

## 机制（两层）

1. **pending 语义修正（根治）**：`userTurns` 改为每条用户输入都开启新一轮、覆盖旧 pending（原语义只在无未答轮时才认新输入）。保护段收敛为最新轮；历史未答轮变为普通可裁历史，阈值/超窗压缩正常消化。语义让渡：被覆盖的未答输入只以摘要形式进入后续上下文（原始 entries 永真保留）——对话已进入下一轮，旧轮事实上已被放弃，逐字保留它的代价是单调膨胀死锁。
2. **超窗打捞（兜底）**：最新轮自身超窗时（根治救不了，如单轮工具结果堆到数百 KB），`generation.js` 不再直接 `failModelError`，而是创建 `reason: "overflow", salvage: true` 的阻塞压缩子任务：`salvageCut` 允许切点越过 pending 边界，切点取「以 user 或 assistant 开头的贡献」（toolResult 开头会成孤儿；轮内切点就是工具轮之间），预算外行走直到拿到至少一个切点（工具轮不可分，允许最后一轮超 48KB 软帽）。落头复用既有候选/最终闸/原子提交链路；子任务失败走既有 `compactionFailure` 终态，不循环。保护段检查同步改在 `planningView`（候选落头后视图）上计算——否则打捞成功后仍按旧视图误判。
3. **不可打捞预检**：切出的尾巴连摘要输出预留都装不下（如单轮一组 800KB 工具结果）时，直接保留原 `[context-budget]` 明确失败，不为必败的打捞每次重试白烧一次摘要请求。

## 三难取舍的翻转

cmpbd 的取舍是「固定尾部上界 + 完整保留未答轮」优先、「每轮都能继续」可放弃。本修复翻转：保护段自身超窗时完整性在数学上已不可能，死守它换来永久死锁；活性优先，摘要替代逐字（原档可查）。投影层截断工具结果（保真优化）不做：不可约的超窗单轮保留诚实失败，与 cmpbd 已声明放弃角一致。

## 验收

`npx vitest run tests/frameworks/agent/durable-compaction-budget.test.ts` 12/12，新增两例且在 main 补丁上复现失败签名（红绿对证）：

- **根治**：60 条 20KB error 终态轮 + 新输入 → 普通 threshold 压缩一次消化全部积压、续答成功、原档全留（main 上为 `unanswered` + `[context-budget]`、零请求）。
- **打捞**：最新轮三个工具轮 ≈900KB（新输入无法缩小）→ `overflow` 打捞一次、切点落在轮内工具轮之间、最后一轮完整继续、续答成功（main 上同样卡死）。

同文件及 `compaction-threshold`、`durable-compaction-metrics`、`compaction-synthesis-shadow` 共 29/29 通过；`node scripts/check-sdk-patch.mjs`、`npx tsc --noEmit` 通过。既有「单轮一组 800KB 工具结果」用例断言不变：不可打捞，仍零请求明确失败、不落头。

## 边界与回滚

摘要有损：被覆盖内容只以摘要形式出现（tool 结果在摘要源里逐条限 2,000 字符）；原始 entries 永真保留可查询。打捞压缩失败（供应商持续故障）按瞬断终态上抛，不制造新循环。`CompactionInput.salvage` 为可选字段，旧 runner 读到按普通 overflow 处理（退化为不切保护段、明确失败），不崩溃。回滚：revert 本 PR 并重新应用旧补丁，无数据迁移；已落头的打捞压缩是合法压缩头，不回滚。合入重启后，线上已被 wedge 的会话下次 invoke 经阈值压缩或打捞自愈，无需手工干预。
