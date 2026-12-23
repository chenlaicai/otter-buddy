---
id: F20261223zbwak
title: 驻留期世代失配补扫墓碑化，僵尸派工不再反复重放且解散闸放行
summary: "#2294 的墓碑化只在房间冷开时跑一次——房间驻留期间 restart_otter 换世产生的新 stale 绑定永远不再评估：未认领派工在每次冷启动恢复里重放「Assignment is not bound to this conversation」报错（12/23 19:39 四连发），已认领孤儿 attempt 连墓碑化都豁免（state.attempt 早退），解散闸因未闭环派工拒放（「运行时工作未结束或无法确证」）。修复：①attach 路径对「本驻留期首见的 獭:世代」补扫墓碑化；②世代失配的 attempt 不再豁免墓碑化（定义上的死 attempt）；③解散闸 idle 证明将 stale_generation 墓碑视同闭环（needs_review 仍阻断）。"
change_type: fix
created_at: 2026-12-23
created_in_conversation: df954d6b-7b49-4465-9ce4-b0ec4fec3f70
causal_links:
  - type: references
    target: F20261223crpbf
    note: "#2294 冷启动墓碑化机制——本修复在其机制内补两个盲区（驻留期触发 + attempt 豁免）"
intent:
  problem: 房间驻留期间 restart_otter 换世产生的 stale 派工绑定永远不被墓碑化——未认领派工每次冷启动恢复重放「Assignment is not bound to this conversation」报错，已认领孤儿 attempt 连墓碑化都被豁免，解散闸因派工永不闭环拒放
  expected_effect: 换世后第一次 attach 即墓碑化僵尸派工；not-bound 报错不再反复重放；已交付交回的小獭可正常解散
  verify_by:
    type: behavior_check
---

# 驻留期世代失配补扫墓碑化，僵尸派工不再反复重放且解散闸放行

## 背景

### 生产事故（2026-12-23，对话 df954d6b）

- 19:39 时间线四连发 `[错误] Assignment is not bound to this conversation`
- 检视獭任务已交付、已明确交回，解散闸连续 6 次拒放（「运行时工作未结束或无法确证」）

### 根因链（生产库解剖实证）

1. 派工文档 `accepted.assignee` 绑定獭某一代 session 的房间会话 ID（gen3=374，gen5=1056）
2. `#tombstoneStaleBindings`（#2294 引入）只在 `#open`（冷开）执行，用扫描当时的活跃世代评估 staleness
3. 房间驻留期间 restart_otter 换世 → 新 stale 绑定产生，但驻留期不再触发墓碑化——等下次 hub 重启
4. 两类僵尸：
   - **未认领**（无 attempt）：冷启动恢复链重派 → 新世代 claim 撞 `assignee≠当前会话` 抛错 → 每次重启重放 N 条报错（room-task-commit.ts claimRoomAssignment）
   - **已认领孤儿**（attempt 落账、submission 死于 busy/重启）：`#tombstoneIfStale` 对 `state.attempt` 早退豁免，连冷开墓碑化都轮不到
5. 解散闸 `confirmRetiredActorWork` 要求 roomKeys 全部 result.projected 闭环——僵尸派工永不闭环 → 拒放

## 目标

- 驻留期换世产生的 stale 绑定在产生后的**第一次 attach** 即墓碑化，不等 hub 重启
- 已认领孤儿 attempt 纳入墓碑化（其 submission 所属世代已封存，定义上不可复活）
- 解散闸把 `stale_generation` 墓碑视同闭环（它是派工终态）
- 不新增机制：复用 #2294 的 `hold="stale_generation"` 终态语义与既有墓碑化函数（修法决策树①）

## 非目标

- 不改 claim 抛错语义本身（`Assignment is not bound` 仍是正确防御）
- 不动 `needs_review` 墓碑的阻断语义
- 不做跨房间批量清理工具（现存僵尸随下次 attach/冷开自愈）

## 方案

三处 narrow-fix，均在 src/frameworks/agent/room-runtime.ts（+ room-task-commit.ts 导出 Workflow 类型）：

1. **`#sweepStaleOnNewAttachment`**（attach 路径新增调用）：RuntimeEntry 记录本驻留期已见的 `獭:世代` 集合，首见即跑一次 `#tombstoneStaleBindings`（幂等、失败静默为下次再试）。代价 = 每次首见 attach 一次族扫描（读多写零）。
2. **`#tombstoneIfStale` 移除 attempt 豁免**：判定顺序改为「先查绑定失配，失配即墓碑」——绑定未失配（当前世代）时 attempt/result/hold 照旧不碰；失配后 attempt 是死 attempt（只有失配会话自己能 existingSerialClaim，其世代已封存）。审计条目附 `orphanedSubmission`。
3. **`readSettledRoomActor` 视 stale_generation 为闭环**：返回 accepted.assignee 继续走 `isRoomActorDrained` 核验（旧世代会话排空证据）；`needs_review` 与未投影 result 仍返回 undefined 阻断。

### 机制识别检查点（修法决策树）

- 新增配置字段 / 状态生命周期 / 定时任务 / 信号类型 / 持久化存储 / 跨模块调用路径：**无**
- 决策分支：复用既有 `hold="stale_generation"` 终态（#2294 引入），非新增分支
- 结论：**① narrow-fix**，commit 声明 `Modification-Class: narrow-fix`；全部复用既有墓碑化/hold/审计机制，仅放宽一个过保守豁免 + 补一个触发点 + 补一个终态视同

## 影响范围

| 层 | 文件 | 变化 |
|---|---|---|
| src | frameworks/agent/room-runtime.ts | attach 补扫 + 墓碑化 attempt 豁免移除 + 解散闸 idle 证明终态视同 |
| src | frameworks/agent/room-task-commit.ts | Workflow 类型导出（供 isUndelivered 辅助函数签名） |
| tests | frameworks/agent/room-runtime.test.ts | 新增 2 例（claimed 孤儿墓碑化+解散闸放行；驻留期换世补扫） |
| docs | 本文档 | — |

## 验证

### 红绿对证

- **红**（修复前，main）：两个新测试失败——`hold` 为 undefined（未墓碑化）、`confirmRetirementIdle` 返回 false（解散闸拒放）
- **绿**（本分支）：16/16（room-runtime）+ 相关四套件共 46/46 通过

### 机器验证

- `npx vitest run` room-runtime / room-task-commit / room-formal-slot-migrate / stale-evict-ownership / otter-retirement-race：46/46
- `npx tsc --noEmit`：clean
- `npx eslint` 三个改动文件：clean

### 生产验证路径（合入部署后）

- 下次 hub 重启：本对话（df954d6b）的 6 条僵尸派工应被墓碑化，不再出现 not-bound 报错
- 检视獭类「已交回但解散拒放」场景：解散闸应放行

## 残余风险

- attach 补扫失败被 catch 静默（下次 attach 重试）——极端情况下僵尸存活到下次冷开，行为不劣于现状
- 生产现存僵尸的清理依赖合入后重启触发补扫/冷开，不随代码合入立即生效
