---
id: F20261221rterm
title: 房间派工模型失败后结算正式收件位
summary: 一次有原始持锁执行证明的模型失败不应永久阻塞后续独立派工，旧工作保持待核且不重投。
change_type: fix
intent:
  problem: SDK 已提交无法回答的模型失败，但宿主只结算成功回执，留下正式收件位。
  expected_effect: 干净的同一房间写入期内，原执行按精确回执结算失败；后一条独立正式派工按原键接收，旧工具不重跑。
  verify_by:
    type: behavior_check
modules: [session, conversation]
tags: [conversation, durable, recovery]
created_at: 2026-12-21
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
---

# 房间派工模型失败后结算正式收件位

## 根因与设计取舍（实现前）

宿主在原 actor 执行锁内拿到 SDK `unanswered/model_error`，抛错后没有进入原成功结算；原房间正式位继续拒收不同的派工键。不能用异常字符串、某个 actor 的 idle 或调度器已启用来替代整房检查。SDK 的正式 admission 会恢复整房调度，失败结算本身不调用 admission、resume、abort 或重投。

选择既有语义内修：复用 `needs_review` 和 `otter.result-held`，在原执行持锁时按 work key、assignee、世代、原 yield、submission/request ID、run failure 和 terminal generation 收尾。在房间唯一 writer 尚未暴露且调度暂停时证明无旧的非锚点任务和 queued/placed 输入；此后，锁定 SDK 的公开 admission 把 queued 与 inbox、placed 与 run 输入在同一 commit 写入和转移。在结算事务同时核验全房任务、对话 inbox/run 和剩余正式位；不把后一次独立的 `inspect` 当成事务快照。只允许本仓现有无副作用的根工作流任务。授权在写入前复验；若有疑义保留原占用。不要扩大到旧库修复、SDK abort、停止中的执行、已有旧占位或热派工。

机制识别：无新增配置、持久生命周期、后台任务、信号或存储。有新增跨模块收尾路径和持久结算分支；复用原正式认领/结算与审计语义，不新增决策者、存储、执行入口或重试机制，分类 `narrow-fix`。被否路径：按 actor idle 直接清位（他 actor 有活工作时不安全）；交易外连续两次 `inspect`（非原子）；自动重跑或现场批量恢复（工具效果未知且超范围）。残余代价：有旧活动、同时仍有其他活动、超过可验证的扫描预算或无原所有权时，继续拒收而不是猜测安全。

## 验收

| 场景 | 预期 |
| --- | --- |
| 隔离 SQLite、假模型、旧假工具成功一次后模型失败 | 旧 invoke 保持失败、保留 submission 和 tool history、记待核；下一条独立正式派工以自己的键认领一次；重启扫描或旧键二次请求不重放。 |
| 旧活动或未知占用、撤权、换代、取消或关机 | 不清槽、不伪成功，不因本修复恢复调度。 |

## 验证与边界

- 同一回归 `room-dispatch-integration.test.ts` 用临时应用库、房间 SQLite 和 faux 模型：在 `4d0b80311` 上后续派工 `dispatched=0, failed=1`；修复后 `dispatched=1, failed=0`。保留旧的失败回执和唯一工具写入，再次按旧键启动不增加模型调用。
- 运行时反例覆盖他 actor 的冷开残留任务、未映射的 queued/placed、在本 writer 创建的非工作流任务和真实被保留的 inbox；也覆盖权限、世代、房间路由、锁漂移及真实取消/关机路径。验证新键仍不认领、未映射/排队输入仍保留。旧来源不明 slot 的冷开测试继续生效。
- 已过最简检查：由 SDK 冷开盘点、既有 admission 本身维护的映射和既有 `Tx` 能力给出证据，不新增数据库结构、重试队列、锁或 SDK 依赖；未通过整房检查时并非换入另一条执行路径。
- 包含 #2264 的插话基线；沿用它的路由 epoch，未改插话 admission 或观察器的行为。

回滚：revert 本改动，无 schema 或 SDK 变更；不会撤销已经如实结算的失败记录。历史现场是否可恢复未验证。
