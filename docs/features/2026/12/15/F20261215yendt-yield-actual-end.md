---
id: F20261215yendt
title: 普通交棒后保持行动中，真正退出才显示休息中
summary: 把普通回合的成功终态从交棒事务移到模型自然退出，保留即时路由、异常终态和房间移交语义。
doc_type: feature
change_type: fix
created_at: 2026-12-15
created_in_conversation: 22384d0b-d5c6-4601-83c8-2531994f022f
modules: [src/usecases/conversation/send-entry.ts, src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts, src/frameworks/db/conversation/invoke-terminal-writes.ts]
intent:
  problem: 普通交棒后模型仍能使用工具和发言，数据库却提前标记完成，右栏显示休息中。
  expected_effect: 路由立即生效，运行中无结束条目；自然退出只写一次成功，交棒后的取消或失败也只落一次相应终态。
  verify_by:
    type: behavior_check
---

## 根因和范围

基线 `c188b9cbb` 的 `send-entry.ts:420–428` 让普通交棒和房间交回用户都写 completed 和结束条目；但 `tool-factory.ts:674` 仅终结房间。`RightPanel.tsx:287–290` 根据 running 显示行动中，服务端对账自然会把还在执行的回合显示为休息中。只改前端会遗漏历史、停止、重试与插话的共同数据源。

## 设计取舍

`narrow-fix`。机制检查命中跨层调用和写入分支：把已有成功写入由工具移交给编排器，仍用既有 running → completed 生命周期、交棒条目、结束条目和事件，不新增状态、信号类型、配置、存储或后台任务。已过最简检查：不加内存标志（重试与池复用会失真），最后发言也不是判据（允许尾随发言）。代价是正常收尾多一次独立事务；硬退出时两事务之间的回合如实保留 running，归原中断恢复流程，不在此处重发交棒。

| 替换路径 | 原保护 | 消费者 | 接管与边界 |
|---|---|---|---|
| 普通交棒兼写终态 | 归属、角色、发言新鲜度、一条发言一棒、目标及角色同写，提交失败不发布 | 工具、派发、待办、检视、清票 | `commitYieldAtomic` 在最新 speak 后排除已有 yield、更新的 speak 和 end；提交后沿用原回调。房间派工仍 reserve/project，房间交回用户仍同事务终结。 |
| completed 代表已交棒 | 零棒重试、异常优先、尾随发言可停手、成功只写一次 | 编排、统计、HTTP 停止/重试、运行中插话、重启恢复 | 先分类异常和委托排队；自然退出时 `completeYieldedInvokeAtomic` 以本对话、獭、invoke、running、非房间、已提交 yield 约束更新，同事务插入结束条目。已完成房间不再补写，历史 completed 续轮停止边界保留。 |
| 普通 entry.yield 携带结束 ID | 实时和历史用同一结束行 | Web 三条订阅路径、能力测试 A3 | 普通结束 ID 和正文由 invoke.end 携带；仅房间交棒附带结束 ID。替代 F20261210cyfix 对普通结束 ID 载体的描述，不改前端运行逻辑。 |

`dispatch-chain-engine.ts:480–495,515` 以提交条目与属主校验交棒，已交棒不再追加失败回传；`resolve-send-targets.ts:48–52`、`invoke-controller.ts:70–95,123` 继续读 running。`session-helpers.ts:156–159` 不抢活跃 running 的锁。若数据库拒绝结束条目，事务回滚，告警且不重跑模型、不发假结束；残留 running 需按原中断恢复策略处理。不回填历史，不迁移数据。回滚用 revert 本次提交，恢复提前结束的旧行为。

## 验收标准与验证

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 交棒后仍有工作 | `npx vitest run tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts` | 接收侧已开始，发送侧 running、endedAt 空，无结束行和结束事件；尾随发言后自然退出不重试，唯一结束事件与行同 ID。取消保留已派目标及待办。 |
| 重复、复核、房间 | `npx vitest run tests/interface-adapters/agent-runtime/tools/yield-handoff.test.ts tests/usecases/conversation/room-yield.test.ts` | 过期或重复发言不能再派；普通重复收尾不再写；房间派工与交回用户都附带结束行。 |
| 右栏 | `cd web && npx vitest run src/pages/conversation/index.spa-nav.test.tsx src/pages/conversation/RightPanel.test.tsx src/lib/invoke-tracker.test.ts` | 注入普通交棒事件仍显示行动中，注入真实结束事件切到休息中；重连对账仍按服务端状态。 |

首条用例基线实测收到 `status: completed`、`endedAt: 2026-12-15T10:51:01.619Z`，修复后通过。后端相关 100 文件 1333 测试、Web 3 文件 65 测试通过；两端 `tsc --noEmit` 通过。Web 为 jsdom 订阅及组件验证，未在生产或真实浏览器复演；未运行全仓测试。Golden Gate: disabled by repository policy。
