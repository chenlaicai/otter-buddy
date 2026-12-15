---
id: F20261214schte
title: 定时任务按本次链的真实结束证据释放调度占用
summary: 换轨点火把发言链的结束证据交回调度器，取代只看触发锚点后头几条消息猜目标是否产出；忙转交与热注入等证据不完备形态仍按未确认停止等待处理。
doc_type: feature
change_type: fix
created_at: 2026-12-14
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
modules:
  - src/usecases/scheduler/scheduler-service.ts
  - src/usecases/conversation/signal-router.ts
  - src/usecases/conversation/dispatch-chain-engine.ts
intent:
  problem: 定时任务回合已结束，调度器只看触发锚点后头几条系统通知，看不见稍后的完成证据，执行角色持续被判忙、后续任务入列等待。
  expected_effect: 本次点火链的结束证据到位后 30 秒内释放占用并记 completed；进度发言、相邻调用、热注入、忙转交、交接多跳与重试未完不提前释放，失败与中止仍分账。
  verify_by:
    type: behavior_check
---

# 定时任务按本次链的真实结束证据释放调度占用

## 问题与成立条件（#2130 第一阶段）

预注册：换轨点火把 `DispatchChainEngine.executeChain` 的 Promise 当 fire-and-forget 丢弃，调度器只能用「锚点后头几条 entries 里目标是否任一产出」近似等终态；若原样本头两条都是系统通知，真实完成落在窗口之后就看不见。成立标准是把本次点火启动的链的真实结束证据沿既有调用交回后，原样本形态及时释放且各类不完备形态不早释。反证是链 settle 不覆盖交接/失败回传 hop，或热注入路径也持有本次锚点的新链证据。

预期命中。基线 `133ee6b2` 上 `src/usecases/scheduler/scheduler-service.ts:1757–1779` 投信号后由 `watchExecutionByLedger`/`isMessageSettled`（`:1845–1899`）每 15 秒读 `getEntriesAfter(anchorMessageId, targets.length + 1)`；`src/usecases/conversation/signal-router.ts:477–518` 的 `invokeTarget` 把 `executeChain` 的 Promise 直接丢弃。12/06 原样本触发 `b13e737c` 后两条都是系统通知，真实调用 `5cbb4e78` 已 completed，占用行 `e444986e` 却持续到孤儿扫描。另一面同样有害：窗口里只要出现目标的一条进度发言，`isMessageSettled` 就判收工，协作仍在进行也会提前释放。

## 设计取舍

- **链 Promise 是本次链结束的权威证据。** `src/usecases/conversation/dispatch-chain-engine.ts:246–280` 的 `executeChainInner` 以 `while (pending.length || running.size)` 跟踪全部已承接 hop：`routeCommittedYield` 追加交接 hop、`canReturnFailure` 追加失败回传 hop。链 settle 即表示这些 hop 都已结算，而不是「锚点后头几条里有谁的产出」。
- **证据沿既有调用交回。** `SignalRouter.routeDirectSignal` 增可选链证据接收回调；`invokeTarget` 仍 fire-and-forget，只把 `executeChain` 的 Promise 交给回调，不改返回契约 `Promise<"invoked">`。调度器换轨分支拿到证据后复用 `watchChainWithActivity`（链 settle 与静默窗/429/放弃窗口竞速），拿不到则保持 `watchExecutionByLedger` 保守等待。
- **证据不完备不当成功。** 链引擎在返回值带进程内 `delegated` 标记：只要本次链有 hop 只被委托到 SDK 队列（忙转交），链 settle 也不等于本次执行收尾；路由器点火链出错吞错后带 `invocationFailed`。调度器把这两种折叠成既有 `WatchdogAbandonedError`，落 skipped、不计 `consecutiveFailures`、可正常派发下一轮。
- **语义承担者**：链结束事实归 `executeChain`；等待/放弃/失败分类归 `watchChainWithActivity`、`settleOutcome` 与触发主流程既有 catch；「实际失败不假绿」仍归 `assertNoFailedInvokes`（锚点后 failed invoke_end / 失败 system entry）；不完备证据归 `WatchdogAbandonedError`。
- **机制判定**：修法决策树①既有语义内修（缺啥补啥），commit 声明 `Modification-Class: narrow-fix`。机制识别检查点七项全部未命中——无新配置/状态生命周期/定时任务/信号类型/持久化/决策分支/跨模块调用路径：新增字段都是既有链结束事实的进程内返回投影，调度器按有无证据选等待方式是运行时分支，结果不写 DB/配置/记忆/文件，证据沿既有 `SchedulerService → routeDirectSignal → executeChain` 调用返回。无需重对抗门，技术取舍由大獭确认。最简检查：复用链引擎既有 hop 跟踪、路由器的既有 `executeChain` 调用、调度器既有的 `watchChainWithActivity` 与既有分类，无新依赖、无新观察器、无新增字段落库。

## 被否路径

- 加大 `isMessageSettled` 的窗口、改时间阈值、扫描邻近 messages：治标，系统通知、别任务条目、进度发言都会占位，放大窗口只是把原样本往后挪，仍会把一条进度发言当整个链收尾。
- 改用 `getInvokeByTriggerEntryId` 单行终态：同锚可有重试/不同獭并行，单行不可当全链终态；`executeChain` 正常返回也不等于 invoke 成功。
- 新增持久化「链结束」标记、定时任务、状态机或新收尾接口：净新增机制，命中检查点且无既有语义可承担，须走机制四问与重对抗门，超出本阶段范围。
- 把 `executeChain` 的错误 reject 透传给调度器计 failed：会改既有保护——原换轨路径信号消费失败只记 healing，由看门狗放弃（skipped），透传会把环境故障接进 3 连败熔断。

## 旧保护接管

热注入（`followed_up`/`steered`）不产生本次锚点的新 invoke_end，不交链证据、不主动再投；忙转交（`delegated`）链 settle 但 hop 在队列继续，不记 completed；交接多跳/失败回传/重试未完时 pending/running 未空，链 Promise 未 settle，不早释。`assertNoFailedInvokes` 拉锚点后 entries 的既有口径不变，修复让链结束更早、该校验更早执行，跨任务串账窗口只减不增。进程崩溃时链 Promise 消失，启动对账（`findCompletedRunningExecutions` 按 invoke_end、`findRunningExecutionsWithFreshOutput` 保活、`failAllRunningExecutions` 翻篇）完全不动，不新增历史重跑；gate/在途互斥、pending 入列、`DirectChainGatedError` 与看门狗放弃的 skipped 分账均不动。

## 验收

| 场景 | 操作 | 预期结果 |
| --- | --- | --- |
| 原形及时释放 | `npx vitest run tests/usecases/scheduler/scheduler-service.test.ts -t F20261214schte`，看「原形」用例 | 系统通知在前、真实完成在后仍 30 秒内记 completed，且只投一次信号 |
| 进度/相邻调用不早释 | 同上，看「只有进度发言」「已交接多跳/重试未完」用例 | 链仍 pending 时不记 completed |
| 实际失败不假绿 | 同上，看「实际失败不假绿」用例 | failed 且连续失败计数 +1 |
| 中止/忙转交不混写成功 | 同上，看「已中止」「忙转交」用例 | skipped 且连续失败计数不增 |
| 热注入/重启保护 | 同上，看「热注入/未绑定」「重启保护」用例 | 不记 completed、不重跑链、按 invoke_end 回补 |
| 链委托回归 | `npx vitest run tests/usecases/conversation/dispatch-chain-delegation.test.ts` | delegated 场景结束证据带标记，非委托场景不带 |
| 全量回归 | `npm run check`、`npm test` | 除环境缺 Playwright 浏览器的同型失败外全绿 |

## 验证

修复前失败证据：`logs/2130-red-baseline.log`（基线 `133ee6b2`，新增用例 5 failed / 3 passed，含原形滞留与进度发言被误判完成）。修复后：`logs/2130-green-first.log`（147 passed）、`logs/2130-regression.log`（378 passed）、`logs/2130-check.log`（`npm run check` 通过，2m21s）、`logs/2130-npm-test.log`（`npm test` 7757 passed / 4 failed）。4 个失败均为 `browserType.launch: Executable doesn't exist`（本机缺 Playwright 浏览器），同 fixture 基线复跑证据见 `logs/2130-baseline-fixture-repro.log`（基线 `133ee6b2` 同命令同样 2 文件 / 4 用例失败）。`git diff --check` 通过。

本阶段只到「拿到本次真实结束证据即释放占用」；释放后待办能否按约补派或显式跳过、连续 7 天无跨日未处置属 #2130 后续验收，不在本 PR 内，不关工单。
