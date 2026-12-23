---
id: F20261223crpbf
title: 冷启动派工恢复过滤世代失配绑定并墓碑化僵尸派工
summary: "修复 #2294：restart_otter 换世代后，旧世代 accepted 未 claim 的派工永远可恢复但永远 claim 失败，每次服务重启被冷启动恢复全量重放（12/23 11:44 一分钟 27 连发「Assignment is not bound to this conversation」）。修复：冷启动恢复扫描过滤世代失配绑定的派工，房间可写打开时将其墓碑化（hold=stale_generation + 审计条目），现存僵尸随下次房间激活自愈。"
change_type: fix
created_at: 2026-12-23
created_in_conversation: ffb4b3ad-2df8-4158-85a1-0d8960e5ed1b
causal_links:
  - https://github.com/chenlaicai/otter-buddy/issues/2294
intent:
  problem: "restart_otter 产生新 generation 后房间会话绑定更换（room-session-binding.ts 按 otterId+generation 派生），旧世代 accepted && !attempt && !result 的派工永远无法被新世代 claim（room-task-commit.ts:100 绑定校验必抛错），但冷启动恢复过滤器（room-runtime.ts recoverableState）不含世代校验，导致每次服务重启全量重放僵尸派工：12/23 11:44 对话 372e2764 一分钟 27 条绑定错误 + Conversation is busy；该房间存储实测残留 29 条僵尸（松栈 17 条分布 3 个旧世代、大獭 12 条），下次重启必再炸。"
  expected_effect: "服务重启后冷启动恢复不再重放世代失配绑定的派工（零重派、零绑定错误条目）；房间下次可写打开时僵尸派工被墓碑化（hold=stale_generation + otter.assignment-retired 审计条目），永久退出可恢复集合；同世代正常未 claim 派工的恢复语义不变。"
  verify_by:
    type: behavior_check
---

## 问题与边界

**预注册**（排查前声明）：预期根因方向 X = durable 队列/恢复路径在重启后直接重放 pending 条目，缺「已终态」去重与「绑定本对话」校验；验证标准 Y = 找到恢复代码路径且其投递前无终态过滤、无绑定校验；反例方向 Z = 若恢复路径已有去重则根因在落账时序。实际命中 X 的变体：去重机制（claim CAS、attempts 上限）存在于 invoke 恢复队列（resume-interrupted-service），但**房间派工冷启动恢复**（recoverRoomAssignments）是另一条路径，完全没有世代绑定校验——方向命中，落点比预注册多一条路径。

**现象**（#2294 报案，全部复核属实）：
1. 对话 372e2764 在 12/22-12/23 每次重启后旧链式交棒被重复派发；
2. 12/23 11:44（UTC 03:44）一分钟内 27 条 `[错误] Assignment is not bound to this conversation` 后接 `Conversation is busy`——entries 表实测：27 次 invoke_start→failed（各 ~0.6s）→ 错误条目，全部 `traceSource=chain` 且各带不同 roomAssignmentKey；
3. 小獭靠人工判「旧回执重复投递不返工」兜底。

**根因**（file:line 锚点）：
1. 房间会话绑定按 (otterId, generation) 派生，`restart_otter` 换世代即换绑定——`src/frameworks/agent/room-session-binding.ts`（bindRoomSession）、`src/frameworks/agent/pi-session-factory.ts:826`（「A new otter generation receives a new binding in every room」）；
2. 冷启动恢复过滤器只有 `accepted && !attempt && !result && !hold`——`src/frameworks/agent/room-runtime.ts`（recoverableState），无世代校验、无重试上限、无墓碑；
3. 重派打到当前世代后 claim 绑定校验必抛错——`src/frameworks/agent/room-task-commit.ts:100`（`accepted.assignee !== target.id`），invoke 失败、状态不变、下次重启再放；
4. 启动即触发全量扫描重派——`src/app.ts:550`（`void agentGateway.recoverRoomAssignments(...)`）。

**数据实证**：372e2764 房间存储（只读查询）残留 29 条 `accepted && !attempt && !result && !hold` 僵尸派工；actor-binding 表显示松栈 5 个世代绑定（573/5377/13490/9670/8255）、大獭 5 个（7/23/3677/7703/9606），29 条僵尸的 assignee 全部指向旧世代会话 ID。

**边界**：同世代 accepted 未 claim 的派工是合法崩溃恢复对象，重派语义不变；无 assigneeOtterId 的历史派工维持原行为（recoverRoomAssignment 已有 'no dispatch binding' 兜底）；claim 抛错保留为硬兜底不动。

## 设计取舍

**修法决策树①（既有机制语义内修，缺啥补啥）**，Modification-Class: narrow-fix。冷启动恢复机制本身合法（崩溃恢复需要它），缺的是「世代绑定校验 + 僵尸终态」两小块语义，补在既有状态机字段上。

**机制识别检查点**：新配置项？无。新状态生命周期？无（hold 是 Workflow 既有字段，仅扩字面量联合）。新后台进程？无。新信号/消息格式？新增一条审计条目 kind `otter.assignment-retired`（房间存储内 entries，非跨模块信号）。新持久化存储？无新表新文件（写既有房间存储）。新决策分支且结果被记住？命中——世代失配判定导致墓碑写入并影响后续恢复行为。新跨模块调用？无（同模块内读既有 Bindings 文档）。**命中一项但不涉净新增机制的论证**：该分支的持久化落点是既有 RoomWorkflows 状态机的既有 hold 字段与既有 entries 审计流，判定依据（active generation、actor binding）全部是既有真相源的只读查询，没有引入新的状态所有权、存储面或配置面——属修法①的「补全恢复协议缺失的终态处理」，非新机制。

**被否替代**：①只在扫描端过滤不墓碑——僵尸每次重启都被重新评估（虽不再重派），且存储里永远挂着「可恢复」假象，任何未来消费 recoverableState 的代码都会踩到；墓碑化让终态显式可查。②claim 抛错时就地墓碑——抛错点在 invoke 内、房间写入归属复杂，且风暴已经发生（27 条错误条目已上时间线）；过滤必须前移到派发前。③重启时全量墓碑扫描——启动路径不写房间存储（冷启动发现明示 read-only），写动作挂到房间自然打开时，零并发风险。

**最简实现检查**：过滤复用扫描已打开的只读 reader 读 Bindings 文档；墓碑复用 #open 既有写 harness 与 markColdTask 的冷开校验位；hold 扩一个字面量而非新字段。无新模块、新配置、新表。已过最简检查。

**修复层级论证**：选架构层（恢复协议的判定语义）而非测试/文档层——同类错误（任何未来世代类重置产生的不可 claim 派工）由同一判定防住；类型层（hold 字面量联合）让墓碑态可穷举。

**负面向条目**：本次变更破坏/绕过的旧契约——「accepted 未 claim 派工必然会被冷启动重派」这一隐式契约被改变：世代失配的派工不再重派。影响面核对：该契约对世代失配派工从未成功过（claim 必抛错），无合法依赖；同世代派工重派语义不变（既有测试「discovers only unclaimed work after reopen」锁死）。无 active session 的獭（已解散）的派工同样判 stale 不再重派——原行为是重派后 invoke 必然失败，无合法依赖。

**文档影响面**：无既有文档描述冷启动恢复过滤器语义，无需当场补。

## Acceptance Test

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 世代失配派工被过滤 | `npx vitest run tests/frameworks/agent/room-runtime.test.ts -t "stale generation"` | 恢复发现返回空（修复前返回 1 条僵尸） |
| 僵尸墓碑化 | 同上测试 | RoomWorkflows.hold === "stale_generation"，根会话含 otter.assignment-retired 审计条目，二次扫描仍为空 |
| 同世代派工恢复语义不变 | 同文件既有用例「discovers only unclaimed work after reopen」 | 恢复发现仍返回该派工 |
| hold 既有消费者不回归 | `npx vitest run tests/frameworks/agent/room-task-commit.test.ts tests/usecases/conversation/room-dispatch-integration.test.ts` | 全绿 |
| 类型检查 | `npx tsc --noEmit` | 零错误 |
| 生产残骸自愈（终审后观察项） | 修复合入并重启服务后，查 372e2764 房间存储 | 29 条僵尸不再产生绑定错误条目；房间激活后 hold=stale_generation |

## 失败用例证据（bugfix）

**复现步骤**：tests/frameworks/agent/room-runtime.test.ts 用例「filters and tombstones assignments bound to a stale generation (#2294)」——source/target 双獭开房间，target 接受派工后关闭，模拟 restart_otter（otter_sessions 换代），再跑冷启动恢复发现。

**修复前失败输出**（2026-12-23 12:13，同用例对修复前基线）：

```
expect(await manager.recoverableAssignments()).toEqual([]);
  → 实际返回 1 条（key=yield-stale:target，含 assigneeOtterId=target / yieldEntryId=yield-stale）
Tests 1 failed | 13 skipped (14)
```

**修复后通过输出**（2026-12-23 12:15）：`Tests 14 passed (14)`（含既有 13 用例无回归；其中「discovers only unclaimed work」用例补了 recoveryDb 的 otters/otter_sessions fixture 行——过滤器需要从宿主库读 active generation，原 fixture 未 seed，断言语义未动）。

**生产数据对照**（修复前状态固化）：372e2764 房间存储 29 条 `accepted && !attempt && !result && !hold` 僵尸；12/23 03:44:16-03:44:42Z 27 次 failed invoke 全部 traceSource=chain。
