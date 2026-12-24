---
id: F20261224schof
title: 定时任务离线语义——绑定透传、正向结算证明、重跑守卫与绑定运行不自动续跑
summary: 定时任务可声明目标执行机（target_machine_id 透传列，NULL=现状）；约束在触发时冻结进锚点 entry metadata 端到端流转到既有机器闸 fail-closed；执行结算改为正向证明（status+settled_at，单调合并证据只升不降）；重跑守卫三入口先验（旗标→可读性→持久 reason）禁止对「可能已产生效果」的执行自动重跑；绑定 scheduler 运行中断不自动续跑（有声挂起+原因可查）。issue #1868 阶段 7 首项。
change_type: feature
capability_test: "n/a: 确定性调度/结算/恢复守卫逻辑，无 LLM 参与；由 scheduler-offline-guard、scheduler-service、resume-scheduler-binding、sqlite-resume-pending-suspend 等行为单测与真实 SQLite 回环覆盖（verify_by: behavior_check）"
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "定时任务对「执行机离线」没有语义：机器类工具调用 fail-closed 报错后，调度器按普通失败记账（连败熔断停跑/once 任务重试删除），且重启自动恢复会把绑定机已不可达的中断运行续跑到错误的机器上。根因是三层缺失：任务无法声明目标机、执行结算没有正向证明（模型正常结束+invoke_end 被当成完成）、恢复准入不看运行绑定。"
  expected_effect: "绑定任务离线触发时：闸 pre-RPC 拒绝并落结构化证据（target_machine_offline/action_result_unknown，单调合并只升不降），失败不计连败（拍板②）、once 保留 error+通知不删除（拍板③）、任何重跑路径（once 首发/递归、配额 fallback）被守卫先验拦下；进程中断的绑定运行不自动续跑，挂起为 failed+settle_reason（原因崩溃后仍可查）+ 系统提示 + healing（拍板④）。未绑定任务全链路行为逐字节不变。"
  verify_by:
    type: behavior_check
---

## 问题与边界

方案真相源：对话工作区《定时任务离线语义》v9（八轮对抗审视收敛，四项 L2 拍板 M-f0b62979）。本文档是实现落点记录，设计论证与八轮处置记录见方案文档附录 A。

**范围（T1-T7）**：透传列+校验 / 约束声明与端到端流转 / 正向结算证明 / 闸与执行机证据 / 重跑守卫三入口 / 恢复准入根分类与挂起 / 装配与透出。

**非目标（首版明确不做）**：绑定定时运行自动续跑、环境失败自动重试、提示必达（提示尽力、原因可查兜底）、快照回放、多机绑定。

**两条总纲不变量**（实现红线）：
1. 一次运行的证据只归本轮 execution（executionId 归属，waiter 闭包捕获 executionId+sessionId），不串账到另一轮
2. 原执行可能已产生效果就不自动重跑

## 设计取舍

**透传列而非关系表**：`scheduled_tasks.target_machine_id` 可空透传（拍板①）——调度器零机器决策，触发时把声明值冻结进锚点 entry metadata（`source:'scheduler'` 服务端可信根标记 + `requiredExecutionMachineIds`）；execution 行 `attempt_machine_id` 同源同值仅佐证，删行不降级。创建/更新校验机器存在性（devices 台账 fail-closed）、function+绑定组合拒绝（function 中枢本地执行）、离线机放行显式提示。

**约束流转复用既有通道**：entry metadata → SignalView 投影（仅 source==='scheduler' 采信，防 LLM/外部伪造）→ ChainInput.requiredExecutionMachineIds → AgentInvoker → ALS store → 统一机器闸（`gateExecutionMachine`）。带约束信号走强制冷 invoke（热池旁路为既有保障 :2201）。直连/降级装配路径同等保约束（不降级丢约束）。

**正向结算证明**：`settleExecution` 原子写 status+settled_at；completed 写条件化 `WHERE failure_reason IS NULL`——已有证据的行被写成成功的路径在 SQL 层封死，调用方降级 failed+settlement_unconfirmed。对账三路同守卫：running→completed 只认 settled_at（invoke_end 判据退役）；failed→completed 修复限遗留行（failure_reason IS NULL）；stale fail 补 reconcile_stale+settled_at。

**证据单调合并（SQL 守卫落仓储层）**：`mergeExecutionEvidence` 用 `COALESCE(failure_reason, ?)` 实现只升不降，不靠调用方自觉。闸 pre-RPC 拒绝（绑定运行中换机尝试/约束机离线）落 target_machine_offline；执行机 waiter 终态不可证（session-down/超时/发送不可证，统一 unknown——interrupted 分支退役）落 action_result_unknown，证据持久化先于终态呈现。waiter 闭包捕获 sessionId——session-down 只结算同会话 waiter（修全量误伤）。

**重跑守卫（assertAutoRerunAllowed）**：先验顺序=内存旗标（O(1)）→证据可读性（读失败 fail-closed+healing）→持久 reason；命中抛 TargetMachineOfflineError 绕过重试链。三入口：once 首发进链与递归（triggerOnceWithRetry）、配额 fallback（retryInvokeAfterQuotaFallback 前）。无证据普通失败走原重试链（对照测试锁定）；reconcile_stale 不挡重跑（对账语义≠不可证）。

**恢复准入按三种队列地址类型找可信根**（不是 invoke 祖先遍历一把抓）：普通 invoke 沿 triggerEntryId 上溯（有界 32 层+环防御）；exact signal key 内嵌触发 entry id 直查；watermark 按队列行 trigger_entry_id 直查。三态判定：bound（挂起）/unbound（放行，legacy 不变）/unknown（临时读失败保持 pending，事件驱动再评估，不误挂）。挂起=既有 failed 终态+settle_reason 原子同写+原子认领（status='pending' AND claim_token IS NULL，赢得方才发提示，幂等）+系统提示+healing。settleResumeHeld 同步收紧：未持有 token 不得结算（claim_token IS NULL 兼容路径退役）+status='pending' 前置。

**机制预算四问**（新机制准入）：①决策者变了么=空——绑定/重跑/续跑决策归属不变（人声明、守卫执行、人工重跑），机制只降信息成本；②靠守卫——单调合并/成功写条件化/挂起原子认领/闸拒绝全落 SQL 与既有闸，无一处靠自觉；③深潜成本——execution 行（reason/settled_at/attempt）与恢复行 settle_reason 均可直查，提示可漏原因不丢。

## Acceptance Test

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 透传列+校验 | tests/frameworks/db/scheduled-task/scheduled-offline-evidence.test.ts | 绑定落库读回；function+绑定拒绝（manage 层）；未配对机器拒绝 |
| 单调合并 | 同上 | reason/attempt 只升不降；混合态（先 attempt 后 reason）正确 |
| 正向结算 | 同上 | completed 带 settled_at；有证据行 completed 写被拒→降级 failed |
| 对账三路 | 同上 | stale fail 补 reconcile_stale+settled_at；修复只回捞遗留行（reason IS NULL） |
| 迁移幂等 | 同上 | 5 列 PRAGMA 存在；migrateDatabase 重跑不抛 |
| 重跑守卫 | tests/usecases/scheduler/scheduler-offline-guard.test.ts | 旗标/读失败（+healing）/持久 reason 三路径抛 TargetMachineOfflineError；无证据放行（对照） |
| 连败守卫 | 同上 | reason 非空不 increment；无证据普通失败照常（对照） |
| 结算降级 | 同上 | settle 拒→failed+settlement_unconfirmed+抛错 |
| 根分类三地址 | tests/usecases/conversation/resume-scheduler-binding.test.ts | 普通 invoke 上溯/exact key 直查/watermark 直查；伪造 metadata 不采信；读失败 unknown；环防御 |
| 挂起原子认领 | tests/frameworks/db/conversation/sqlite-resume-pending-suspend.test.ts | 赢家唯一、幂等、原因可查；settle 收紧（无 token/错 token/已终态均拒） |
| waiter 证据 | tests/frameworks/execution/remote-execution-machine.test.ts | 统一 unknown；session-down 只伤同会话 waiter |

能力测试声明：本变更不改变 LLM 行为面（无 prompt/工具描述语义变化），targetMachineId 为新增可选工具参数，不触发能力测试义务。

## 影响范围

- 数据层：scheduled_tasks +1 列、scheduled_task_executions +3 列、restart_pending_resumes +1 列（迁移幂等）
- 调度器：scheduler-service（触发快照/证据句柄/结算/守卫/对账）、manage-scheduled-task（校验+机器目录端口）
- 流转链：send-entry metadata / signal-router 投影 / dispatch-chain-engine ChainInput / agent-turn-port / agent-invoker / pi-session-factory / otter-invoke-context
- 闸与执行机：execution-machine-gate（拒绝落证据）/ remote-execution-machine（waiter 捕获+统一 unknown+按会话结算）
- 恢复：resume-scheduler-binding（新）/ resume-interrupted-service（守卫+挂起）/ sqlite-resume-pending-repository（suspend+settle 收紧）
- 透出：DTO/controller（targetMachineId+reason/settledAt+在线提示）、create_scheduled_task 工具参数
- 行为变更声明：①启动对账 running→completed 只认 settled_at（重启丢结算的执行改落 failed+reconcile_stale）；②settleResumeHeld 无 token 兼容路径退役；③session-down 按 waiter 会话归属结算（同设备新会话在途不陪葬）——通用 verdict 合约不变（device-offline 仍 interrupted，scheduler 证据独立恒落 action_result_unknown）

## 对抗审视 delta（审视獭-1868a，首轮 4 严重已处置）

| 严重 | 处置 |
|---|---|
| S1 热池直投绕过绑定（routeSignalForTarget 运行中 steer/followUp 无约束无句柄） | 绑定信号跳过热池注入走 invokeTarget，单写者 admission 延后冷执行；测试锁冷执行+约束随 ChainInput+未绑定对照不变 |
| S2 证据写失败被吞（成功才置旗标、闸/waiter 吞写错、成功 SQL 只看空 reason） | record 先置旗标再写库（写失败=结果不可证保守生效）；completeExecution 加句柄参数 settle 前查旗标直接降级；补写失败+正常结束/写失败+quota 两反例真实序列测试 |
| S3 once 过期装载/非成功 resolve 无条件删除带走失败历史 | 三处删除点统一 deleteOnceIfProvenSuccess（最新执行 completed+settledAt 正向证明才删，否则保留+healing 去重落账） |
| S4 根不可重建与临时读错混为 unknown（永久 pending 无终态） | 拆 unrebuildable（查询成功但缺失/环/超深）与 unknown（读抛错保持 pending）；unrebuildable 落 source_unverifiable 终态+原因可查+提示+healing；补真库组合验收 |
| CI：windows-connector 断线回归×2 | 通用 verdict 合约回退（interrupted 保留）；scheduler 证据语义独立 |
| CI：23 项 lint | 全清零（import() 内联类型改顶部导入、行数/复杂度拆分、测试断言状态化） |

delta 复核（第二轮，S1/S4 关闭，S2/S3 再处置）：

| 严重 | 处置 |
|---|---|
| S2a 旗标串轮（taskId 级只增不清，误伤后续独立运行 quota fallback） | 旗标改 executionId 归属；assert 重排：同笔重跑只验本笔、新笔重跑验上一笔 |
| S2b 合并方向反转（COALESCE 先到优先，未知结果被先到离线抹掉） | 严重度只升不降（unknown>offline>unconfirmed>stale），SQL CASE 守卫落仓储层 |
| S3a 删除证明错位（最新执行≠本次执行，旧成功充当当前槽成功） | deleteOnceIfProvenSuccess 按本次 executionId 精确判定（triggerTask 返回值透传） |
| S3b 存量行为回归（无执行记录的过期 once 不再删除） | 恢复直接删除——守卫只拦有失败/未确认历史的场景 |

delta 复核（第三轮）：

| 严重 | 处置 |
|---|---|
| R3-1 once 重试猜错前一笔（65s 等待窗内独立运行盖过原失败证据） | 守卫锚定「触发本次重试的 executionId」：triggerTask catch 写 lastFailedExecutionByTask，重试链传 previousExecutionId 直验该笔（旗标+reason），不再查「最新」 |
| R3-2a 清理失败变执行失败（once 已成功+删除抛错→共用 catch 进重试） | 删除调用独立 catch 只 log——清理失败绝不进执行重试 |
| R3-2b 历史查询异常当「从未执行」（过期装载级联清失败记录） | resolveOnceDeleteProof 去 catch 异常上抛（fail-closed 保留）；调用点各自 catch 只 log |

delta 复核（第四轮）：

| 严重 | 处置 |
|---|---|
| R4-1a 任务级 Map 有陈旧窗（前置失败读到上一次旧 id） | Map 退役——executionId 由 error 自身携带（triggerTask catch 挂载，重试链从 error 读取）；前置失败不携带走「最新 finished」判定（语义正确：前置失败未产生效果，新笔风险看上一笔） |
| R4-1b 指定笔查不到行也放行 | fail-closed：executionId 已指定但行不存在=证据不可核，抛 evidence_unreadable 禁跑 |
| R4-2 手动成功充当预定槽成功（过期装载级联清原失败记录） | 绑定 once 过期装载有执行历史一律保留+healing（手动/预定槽共享 source:'scheduler' 锚点形态无法区分）；未绑定维持现状；无历史维持直接删 |

delta 复核（第五轮）：

| 严重 | 处置 |
|---|---|
| R5-1 error 携带前驱失守（非 Error 拒绝值挂不上属性；冻结 Error 严格模式赋值抛 TypeError 掩盖原错——两者丢前驱转「最新 finished」历史猜测，等待窗内独立成功 B 可被拿去授权 A 的重跑） | 触发层结构化失败上下文（TriggerFailureContext 盒子随 options 传入 triggerTask，外层 catch 入口同步填写，handler 二炸也已反映真相）；三分流：确知未发起（established=false）→守卫查最新 finished 合法；已开始+id 在场→只锚定本笔；已开始+id 缺失（内部不变量破坏）→fail-closed 禁跑（不等同未发起）。不再向来路不明的抛出值写属性 |
| R5-1 验证缺口（exec-ghost 只证查空，不证 ID 传递） | 真实 timer/catch 路径回归×3（scheduleNext→setTimeout→triggerTask→catch→重试链）：已开始后非 Error 拒绝+独立 B 后结算（守卫拦下无第三笔）、已开始后冻结 Error（原错不掩盖、errorMessage 保留原信息）、确知未发起对照（重试照常放行+正向证明删除） |

delta 复核（第六轮）：

| 严重 | 处置 |
|---|---|
| R6-1 对账收紧误伤存量：所有运行统一要求 settled_at 才算完成，未绑定旧运行有 invoke_end 重启后被误标 failed（方案要求存量非约束行维持旧对账语义；首轮曾以改测试断言适应新行为，属拿改测试掩盖行为漂移） | findCompletedRunningExecutions 按是否绑定分流：settled_at 非空恒认完成（防御残留）；未绑定旧运行恢复 invoke_end 落账补记 completed（resolveExecutionAnchor+hasInvokeEndAfter 旧路径原样归还）；仅绑定运行要求 settled_at，缺失走 stale fail+reconcile_stale。#1510 恢复原断言（未绑定→completed+锚点回写），新增绑定对照 |
| R6-2 分流依据错层：看任务当前绑定而非该次执行冻结证据（解绑后重启被 invoke_end 误记成功；改绑后丢旧回补）；且 settledAt 单独可把带失败原因的异常残留行翻成功 | 分流改用执行行 attempt_machine_id（发起时冻结，建行已保存）：绑定执行后来解绑仍从严、未绑定执行后来改绑不丢旧回补；failureReason 在场一律不翻成功（残留行保留原因走 stale fail，COALESCE 只升不降）。改绑两向对照+异常残留保留测试；#1510 五用例抽 startReconcile1510 共具（describe 行数合规） |
