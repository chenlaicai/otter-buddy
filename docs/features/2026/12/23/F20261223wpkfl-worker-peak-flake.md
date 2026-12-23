---
id: F20261223wpkfl
title: embedding-query-backpressure workerPeak flake：test-peak 条件等待替代固定让步（#2299）
summary: 「混合短查与实时写」用例中 worker 同拍连发 result 与 test-peak 两条 IPC 消息，断言侧仅一次 setTimeout(0) 让步；IPC 分 chunk 投递时断言在 test-peak 到达前执行致间歇误红。修复：断言侧改为轮询条件等待（墙钟预算 1000ms 兜底，Date.now() 截止），test-peak 到达即继续，真回归照常失败。
change_type: fix
tags: [embedding, memory, test-flake, ipc]
created_at: 2026-12-23
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
causal_links: [F20261223embqk]
modules:
  - tests/frameworks/embedding/embedding-query-backpressure.test.ts
intent:
  problem: "#2299：tests/frameworks/embedding/embedding-query-backpressure.test.ts「混合短查与实时写均一次完成」用例全量跑间歇性失败（单文件重跑 9/9 通过）。根因（PR #2236 delta 复核定位）：responsiveWorker 在 sent===5 时同拍连发 result 与 test-peak 两条 IPC 消息，断言侧仅一次 setTimeout(0) 让步；IPC 分 chunk 投递时 test-peak 晚于 result 到达父进程，expect(workerPeak).toBe(1) 在其到达前执行 → 误红。该竞态只可能假失败，不可能假通过。"
  expected_effect: "断言改为条件等待：轮询至 test-peak 到达（墙钟预算 1000ms 兜底，Date.now() 截止，±一次 5ms timer 粒度）再断言 workerPeak===1。flake 误红消除；test-peak 真不到达（真回归）时仍按原断言失败，不会假通过。"
  verify_by:
    type: behavior_check
    ref: tests/frameworks/embedding/embedding-query-backpressure.test.ts（混合短查与实时写均一次完成，不新增在飞或遗留 waiter）
---

## 问题与边界

**现象**：`tests/frameworks/embedding/embedding-query-backpressure.test.ts` 的「混合短查与实时写均一次完成，不新增在飞或遗留 waiter」用例在全量跑时间歇性失败，单文件重跑稳定通过（#2299）。

**根因链**：

1. mock worker（`responsiveWorker`）在第 5 条请求完成的同一个 setTimeout 回调里，先 `process.send({ type: "result" })` 紧接着 `process.send({ type: "test-peak", peak })`——两条消息同拍发出；
2. 父进程收到 result 后 `Promise.all(calls)` 解析，断言侧只 `await new Promise(resolve => setTimeout(resolve, 0))` 让步一次就 `expect(workerPeak).toBe(1)`；
3. Node IPC 通道不保证同拍发送的多条消息在同一事件循环拍内投递——分 chunk 时 test-peak 晚一个宏任务到达，`workerPeak` 仍为初值 0，断言误红。

**边界**：竞态方向单向——只可能假失败（test-peak 还没到），不可能假通过（workerPeak 初值 0 ≠ 1）。改动只动断言侧等待方式，不动被测代码、不动 worker mock 行为、不动其他用例。

**路径订正**：#2299 正文写的路径是 `tests/usecases/memory/embedding-query-backpressure.test.ts`，实际文件在 `tests/frameworks/embedding/embedding-query-backpressure.test.ts`（PR #2236 合入路径），本修复按实际路径执行。

## 修复

`tests/frameworks/embedding/embedding-query-backpressure.test.ts` 「混合短查与实时写」用例：

- 删除固定 `await new Promise(resolve => setTimeout(resolve, 0))` 让步；
- 改为条件等待：`const peakDeadline = Date.now() + 1000; while (workerPeak === 0 && Date.now() < peakDeadline) await new Promise(resolve => setTimeout(resolve, 5));`——test-peak 到达即退出循环（通常 0-1 拍），墙钟预算 1000ms 兜底（迭代次数上限改为墙钟截止，避免「次数×间隔」名义预算在负载下失真）；
- 原断言 `expect(workerPeak).toBe(1)` 不变：test-peak 真不到达（真回归）时超时后仍失败，不误放行。

`workerPeak === 0` 作为「未到达」判据安全：worker 侧 `peak = Math.max(peak, active)`，active 处理过消息即 ≥1，test-peak 到达时 peak 恒 ≥1，不存在「到达了但值为 0」的歧义。

## 设计取舍

- **机制判定（issue 驱动，动手前完成）**：机制识别检查点全部未命中——不新增机制/守卫/prompt，不修改权限或接口契约，纯测试断言时序修正（narrow-fix）。一行留痕本条。
- **轮询 vs 事件驱动**：事件驱动（Promise + once）更精确，但需要在监听器注册处改造现有 `worker.on("message")` 结构；轮询与本文件既有风格一致（`createService` 就绪等待同为 5ms 轮询，400 拍兜底），改动最小、可读性等价。选轮询。
- **墙钟预算 1000ms**：Date.now() 截止使上限为真实墙钟（±一次 5ms timer 粒度），不是「200 次×5ms」名义预算——后者在负载下 timer 饥饿时实际时长会超出名义值（delta 复核建议①，已实质性吸收）。单文件重跑该用例正常完成在百毫秒级；兜底只影响真回归路径的失败延迟，不影响通过路径耗时。残余边界：极端负载下单次 timer 唤醒延迟可使总等待略超 1000ms，量级为一次 timer 粒度，不改变断言语义。
- **最简实现检查**：已过——复用既有 `setTimeout` 轮询模式，零新依赖、零新辅助函数。

## 验收标准（机械断言）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 修复后全量跑 | CI 跑测试套件（本仓本地禁令，验证走 GitHub CI） | embedding-query-backpressure 全用例通过，无 workerPeak 断言失败 |
| 真回归仍红（负向） | 代码审查：test-peak 不发送时轮询超时后 `expect(workerPeak).toBe(1)` 仍执行 | 断言保留，超时后失败，不存在提前 return/跳过 |
| 行为等价（负向声称的正向证据） | diff 仅含断言侧等待方式替换 + 注释 | 被测代码零改动，worker mock 零改动，其他用例零改动 |

**本次变更破坏了什么旧契约 / 绕过了什么既有保护**：无——仅测试断言等待方式替换，未删除或替换任何机制/保护/默认路径。

## Verification

### 失败用例证据（bugfix）

- **修复前失败输出**：#2299 记录的间歇性失败（全量跑误红、单文件重跑 9/9 通过）；根因定位证据见 PR #2236 delta 复核建议发现①。竞态时序类 flake 无稳定本地复现脚本（单文件重跑不触发），此为既有记录证据。
- **修复后通过输出**：待 GitHub CI 执行（搭档机器本地禁令：不跑 vitest/npm run check，验证全部走 CI）。开 PR 时如实标记「待 CI」，终审前以 CI 绿补齐。
