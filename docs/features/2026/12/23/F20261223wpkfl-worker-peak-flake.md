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
  expected_effect: "断言改为条件等待：轮询至 test-peak 到达（Date.now() 越过 1000ms 截止后兜底）再断言 workerPeak===1。flake 误红消除；test-peak 真不到达（真回归）时仍按原断言失败，不会假通过。等待量为未测量项，不做精度承诺。"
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
- 改为条件等待：`const peakDeadline = Date.now() + 1000; while (workerPeak === 0 && Date.now() < peakDeadline) await new Promise(resolve => setTimeout(resolve, 5));`——test-peak 到达即退出循环，Date.now() 墙钟 1000ms 截止兜底（迭代计数上限改为墙钟截止，避免「次数×间隔」名义预算在负载下失真）；
- 原断言 `expect(workerPeak).toBe(1)` 不变：test-peak 真不到达（真回归）时超时后仍失败，不误放行。

`workerPeak === 0` 作为「未到达」判据安全：worker 侧 `peak = Math.max(peak, active)`，active 处理过消息即 ≥1，test-peak 到达时 peak 恒 ≥1，不存在「到达了但值为 0」的歧义。

## 设计取舍

- **机制判定（issue 驱动，动手前完成）**：机制识别检查点全部未命中——不新增机制/守卫/prompt，不修改权限或接口契约，纯测试断言时序修正（narrow-fix）。一行留痕本条。
- **轮询 vs 事件驱动**：事件驱动（Promise + once）更精确，但需要在监听器注册处改造现有 `worker.on("message")` 结构；轮询与本文件既有风格一致（`createService` 就绪等待同为 5ms 轮询，400 拍兜底），改动最小、可读性等价。选轮询。
- **等待上限：Date.now() 墙钟 1000ms 截止条件**：每轮唤醒重新核对截止时间，单次唤醒延后不叠加累积——优于「200 次×5ms」名义预算（后者在负载下 timer 饥饿时实际时长失真，delta 复核建议①）。如实披露三点边界，不做未测量的精度承诺：①截止依据 Date.now()，非单调时钟，校时跳变理论上可影响实际等待（测试场景接受此残余）；②负载下单次 timer 唤醒可延后，总等待可略超 1000ms，不承诺「±5ms」量级精度；③通过路径等待增量未测量——test-peak 到达即退出，但消息在 await 期间到达时也须等下次唤醒，不做「耗时不变」承诺。兜底只影响失败路径的延迟，不改变断言语义。
- **最简实现检查**：已过——复用既有 `setTimeout` 轮询模式，零新依赖、零新辅助函数。

## 验收标准（机械断言）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 修复后全量跑 | CI 跑测试套件（本仓本地禁令，验证走 GitHub CI） | embedding-query-backpressure 全用例通过，无 workerPeak 断言失败 |
| 真回归仍红（负向） | 代码审查：test-peak 不发送时轮询超时后 `expect(workerPeak).toBe(1)` 仍执行 | 断言保留，超时后失败，不存在提前 return/跳过 |
| 行为等价（负向声称的正向证据） | diff 仅含断言侧等待方式替换 + 注释 | 被测代码零改动，worker mock 零改动，其他用例零改动 |

**本次变更破坏了什么旧契约 / 绕过了什么既有保护**：无——仅测试断言等待方式替换，未删除或替换任何机制/保护/默认路径。

## Verification

### 失败用例证据（bugfix）——修复前部分为豁免记录

**修复前失败输出：豁免（两条取证路径均不可行，论证如下）**

本项无法给出「失败命令 + 输出摘录」形态的对照证据，按豁免路径记录理由：

- **路径一（重跑修复前失败命令取证）不可行**：flake 的观察现场是本地全量跑（#2299：全量跑间歇误红、单文件重跑 9/9 通过），原始控制台输出未归档留存；2026-12-23 起搭档机器本地禁令冻结（不跑 vitest / npm run check / npm ci），无法本地对修复前 head 重跑取证。CI 侧已核查、无本 flake 签名的可回溯记录：main 上 #2236 合入提交 run（51282879777）的失败为 guard-macos 任务 cancelled 而非测试失败；#2236 特性分支 4 个失败 run（51275405064 / 51274622904 / 51274581044 / 51274579225）的 failed-log 中无 workerPeak / test-peak 断言输出。
- **路径二（最小确定性复现脚本）不可行**：竞态触发依赖 Node IPC 通道将同拍发送的 result/test-peak 分 chunk 跨宏任务投递——该时序由内核与事件循环调度决定，vitest 进程内无法确定性编排（单文件重跑 9/9 稳定通过即为佐证）；且验证任何复现脚本的触发率本身需要本地跑测试，同样被禁令禁止。
- **既有可下钻材料（如实标注来源等级）**：现象与「只可能假失败」判定见 #2299 正文（搭档记录的观察转述）；根因链（同拍连发→单次让步→分 chunk 误红）的代码定位见 PR #2236 delta 复核建议发现①——该复核中相关证据为作者自报未复验，本文档按「未交叉验证的历史记录」引用，不升级为运行证据。

**修复后通过输出（机器锚点）**：head 6b6d61f0f 的 CI check job（actions/runs/51295631326/job/158457517891）全量测试 647 passed | 3 skipped，含 `embedding-query-backpressure.test.ts (9 tests) 2228ms` ✓——修复后该用例在本轮全量跑通过。如实披露：间歇竞态单轮绿不证明根除，需后续全量跑持续观察；该 job 失败步骤为 review-closure 回执格式闸，与代码和测试无关。
