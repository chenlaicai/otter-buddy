---
id: F20261221trmrt
title: 自动重试耗尽直接写入原调用终态
summary: 生成超时耗尽不等独立系统提示，沿原 invoke_end 提供一次可见终态，并保留 L3 healing 台账。
doc_type: feature
change_type: bugfix
created_at: 2026-12-21
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
tags: [invoke, timeout, retry]
modules: [src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts]
intent:
  problem: 两次超时后，独立系统提示的写入在关联终态之前被等待，可能让用户看不到及时且唯一的调用终态。
  expected_effect: 耗尽文案随原调用的 invoke_end 原子写入并由原事件发布；不修改重试资格、次数或预算。
  verify_by:
    type: behavior_check
---

## 定位与修复

预期：恢复只提交成功，而耗尽或中断可能只留下内部记录。基线 `02a34142` 实际测得：首次首字节超时后恢复和显式中断对照均有一个终态；耗尽失败并非完全没有提示，而是将不关联 invoke 的系统提示放到正式终态之前等待。可控时钟让该提示延迟 60 秒，第二次首字节预算结束时仍无 invoke_end。

复用现有事务和 SSE：耗尽文案直接放入原 `invoke_end`，不额外写系统提示。识别到耗尽终态后，独立发起一次同一 invoke 的 `timeout_retry_exhausted` healing，不等待诊断结果，也不依赖终态落库或实时发布成功；该诊断不替代终态。`F20260922txes` 的 L3 文案和台账保留、载体收敛；不动 `F20261213skper` 的调度任务终态或任何自动重试规则。

## 验收与非目标

- 假驱动验证两个默认首字节预算（每次 300 秒），注入恢复、耗尽和显式中断。断言原 invoke 标识、重试次数、唯一可见终态以及 SQLite 中异常行和公开条目一致。旧版仅耗尽断言失败，修后全过。这是可控测试，不代表进程冻结或线上延迟测量。
- 进程退出是不同边界：隔离库 `reconcileRunningInvokes` 对普通旧 PID 调用可写 `failed` 和恢复 `pending`，但不写该调用的公开条目。该瞬间只能证明等待恢复，不能判定任务失败或没有后续回执。此 PR 不动启动修复、恢复队列、权限或恢复路由；历史持续静默入口、恢复后的最终回执和预算仍待单独确认。
- 可 Git revert，无迁移。风险是过去只读系统提示的消费者需改读已有 `invoke_end`；Web 使用该条目正文及 `metadata.invokeStatus`，未新增展示类型。数据库或进程本身不可写时不承诺按时落终态。

`Modification-Class: narrow-fix`：不增机制，只移除候选的独立系统提示写入并沿现有终态载体发布。

### 独立诊断的失败分支

独立检视发现首轮实现把诊断放在异常终态落库之后，写失败会提前返回而跳过诊断。隔离用例修前复现终态写失败和诊断同步抛错两例；修后覆盖落库失败不伪发终态、仅实时发布失败保留落库、诊断挂起/拒绝/同步抛错不阻断，并保留正常耗尽、超时后恢复、显式取消。诊断失败日志保留原 invoke ID；这里只保证发起一次尝试，不保证观测后端落账成功。
