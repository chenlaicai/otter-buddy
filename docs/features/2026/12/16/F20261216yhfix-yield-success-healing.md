---
id: F20261216yhfix
title: 不再把成功接纳的交棒记成自愈告警
summary: 普通和标急交棒被运行中的会话接纳后保留归因日志，不再误写锁降级自愈事件；真正的锁降级仍可观察。
doc_type: feature
change_type: fix
created_at: 2026-12-16
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: 普通和标急交棒已被 SDK 接纳，仍在自愈台账新增一条 session-lock 告警。
  expected_effect: 对同一接纳路径，保留接收、原持有运行及接纳日志，不产生虚假的锁降级事件；异常降级仍留痕。
  verify_by:
    type: behavior_check
capability_test: "n/a: 运行时接纳后的观测分流由本地真实 SDK 与隔离 SQLite 验证；未改 prompt、工具描述或协议。"
---

## 根因与预注册

预期（X）：告警由接纳成功路径主动写入，不是锁失败或后续收件失败。对照（Y）：固定基线 `876a13bb99668a99a01c01072d3e63d65144d0dd`，普通 followUp 和标急 steer 都实际接纳，保留原归因，隔离库仍多写事件；只去掉该写入后，接纳不变、真实降级仍记账。证伪（Z）：若告警只在失败出现，或调用参与接纳结果、释放或链状态，则不采用直接移除方案。源头为基线 `src/frameworks/agent/pi-session-factory.ts:2023–2027`：已接纳分支先写 info，再通过 `recordLockDegradation` 写事件。原交棒此前已提交；SDK 接纳不是已读，也不是已处理。普通和标急的回归在基线均红于实际 SQLite 行。

## 设计取舍

收窄成功路径（`scope-reduction`）：保留原 info 文案与来源交棒、接收者、原持有运行和模式；即使记录日志抛错，也返回原 `accepted`。仅移除成功分支调用 helper，避免按 `chain-delegated`、严重度、文案或 `queued` 后置过滤而吞掉真实或旧委托告警。helper、拒绝/未知/串行回退、真实超时、冻结、池不可用、受限冲突、历史记录均不因这次改动退役；无接口、状态结构或职责边界变化。

实现前七项均未命中：配置/枚举/开关、生命周期、任务或进程、信号或格式、持久化、持久决策分支、跨模块调用。已过最简检查：复用原接纳日志和真实隔离夹具，无新增运行时依赖或埋点。

## 验收与上线后验证

| 场景 | 操作 | 预期 |
| --- | --- | --- |
| 普通及标急，或接纳日志抛错 | `npx vitest run tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts -t '同链两条错峰回执 \((queue\|interrupt\|bookkeeping)\)'`（在 shell 的正则用 `|`） | 普通和标急修前各实写两条，修后原接纳、真实原文与结算不变，接纳日志源/持有者锚匹配，原持有运行无 healing 行；日志抛错仍通过同样的接纳和结算断言 |
| 真实故障仍可观测 | `npx vitest run tests/frameworks/agent/invoke-lock-degradation.test.ts tests/usecases/conversation/dispatch-chain-engine.test.ts` | 真实超时、冻结窗口和池故障等仍保留原响应与告警；旧链委托、接纳未知及串行回退仍由相邻对照守护 |

只在实际运行版本已包含修复后的首个完整上海自然日做只读验收：须有正常接纳日志样本，以原持有运行的接纳锚核对这一路径新增误写为 0，并检查真实异常仍可查。没有正常样本或无真实异常对照则相应结论未核实，不把合入当部署。#2215 原工单的「≤5」是聚合目标，不是这里的特定写入边界；不删除历史行，不自动关单。正常 PR revert 可回滚，将恢复旧噪声，不需迁移数据。
