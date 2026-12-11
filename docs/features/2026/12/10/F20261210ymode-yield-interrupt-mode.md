---
id: F20261210ymode
title: 协作机制三期改造：yield mode 参数 + yield 去终结化（多次路由）+ 队列多点
summary: 单 PR 承载三期——P1：链式派工遇目标忙碌时的投递方式由派工獭在 yield 上用 mode 参数自决（queue 默认 / interrupt 标急打断强制带理由）；P2：yield 去终结化——像 speak 一样可多次使用，回合由模型停手收尾，护栏降为「每 run 至少一次 yield」，房间交棒（执行权移交）保持终结豁免；P3：目标獭侧排队委托撤单飞行闸，同獭可挂多条（SDK FIFO 消化），排队注入文本带「谁派的/什么事/交还谁」三要素。
doc_type: feature
change_type: feature
tags: [yield, dispatch-chain, signal-protocol, steer, followUp]
modules: [src/interface-adapters/agent-runtime/tools/tool-factory.ts, src/interface-adapters/agent-runtime/agent-invoker.ts, src/usecases/conversation/dispatch-chain-engine.ts, src/usecases/conversation/send-entry.ts, src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts, src/usecases/conversation/agent-turn-orchestrator/exit-classifier.ts, src/frameworks/agent/pi-session-factory.ts, src/frameworks/db/conversation/invoke-terminal-writes.ts, src/bootstrap/platforms.ts]
capability_test: "tests/usecases/conversation/dispatch-chain-delegation.test.ts"
created_at: 2026-12-10
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
from: [F20260908rlcp, F20261026cnsv, F20261027cnsv]
intent:
  problem: "2026-12-10 搭档对齐原话：「是steer还是followup，由发出獭决定，也就是说，给yield加一个参数，自行决定本次的发言应该是steer还是followup」。现状系统按发送者身份硬编码：用户消息默认打断、獭派工强制排队——急事派工没有不等队列的出口。"
  expected_effect: "派工獭 yield 时可声明 mode=interrupt 使忙碌目标被 steer 打断（注入文本带打断理由）；缺省 mode=queue 行为与现状完全一致（排队消化）；mode=interrupt 缺理由被机械拒绝。"
  verify_by:
    type: behavior_check
---

# yield 加 mode 参数：派工獭自决排队或标急打断

## 背景

搭档 2026-12-10 对齐原话（意图锚）：「是steer还是followup，由发出獭决定」「interrupt 约束够；不用日报」「消化顺序用pi自带的Followup，不需要做额外的优先级」。

历史脉络：9/8 收敛模型（F20260908rlcp）本是「followUp 默认 / steer 调用方标急 / abort」三动作；10/26 锁超时事故后（F20261026cnsv/F20261027cnsv）为安全把獭侧标急权收走，链式派工强制 followUp 排队。本特性把标急权按原模型还给派工獭。

## 方案

1. **yield 工具新增 `mode` 参数**：`"queue"`（默认）| `"interrupt"`。`mode=interrupt` 机械校验 `reason` 必填（打断理由是接收獭判断如何处置的唯一依据）。
2. **路由随 yield entry 走**：mode/reason 写入 yield entry 的 metadata（复用 assignmentRole 同款通道，链引擎只读已提交条目、不信工具参数）。
3. **链引擎投递分支**：hop 带 interrupt 且目标忙碌 → `steerSession` 注入「## 链式派工（标急打断）\n打断理由：…」；steer 未命中（恰好转空闲/房间会话）或异常 → 落回 followUp 排队，不丢任务。缺省 queue 路径零改动。
4. **装配**：bootstrap 把 PiSessionFactory.steerSession 接入链引擎 deps。

## 影响范围

yield 工具 schema 与校验、yield entry metadata、链引擎忙碌投递分支、bootstrap 装配。用户消息路径（signal-router）不受影响；空闲目标不受影响（直接 invoke）。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| 标急权归属 | 派工獭自决（mode 参数） | 系统按身份硬编码（现状） | 派工獭掌握任务紧急度上下文；9/8 收敛模型原设计即「调用方标急」 |
| interrupt 防滥用 | reason 必填（机械校验），不设额度 | 日报曝光次数 / 白名单 | 搭档 2026-12-10 拍板：「interrupt 约束够；不用日报」；10/29 哲学：先放通、出问题再收 |
| mode 传递通道 | yield entry metadata（复用 assignmentRole 通道） | DB 新列 | 链引擎已读 entry.metadata（L354 现状），零迁移 |
| steer 未命中兜底 | 落回 followUp 排队 | 直接 invoke / 报错 | 目标恰好转空闲时排队消息立刻被消化，任务不丢；直接 invoke 会撞锁 |

### 机制预算四问（机制识别命中：新增工具参数 = 新信号语义）

1. **解决什么问题**：急事派工无出口——忙碌目标只能排队，派工獭无法表达「这事等不得」。
2. **为什么是参数而非新机制**：9/8 模型本有「调用方标急」，10/26 是临时收权；mode 参数是恢复原设计的最小形态，不引入新概念（复用 steerSession 既有能力）。
3. **后续机制**：P2 yield 多次化、P3 队列多点（搭档 2026-12-10 对齐的三期路径）——已并人本 PR 实施（见下文「P2」「P3」章节）。
4. **退役条件**：若 interrupt 被滥用（獭间互相打断成灾），先收为「仅大獭可用 interrupt」再评估——届时日报/台账数据说话。

## P2：yield 去终结化（多次路由）

搭档 2026-12-10 拍板：「Yield…像speak一样，海獭可以多次使用+发言结束前至少有过一次使用」；「那你一个Pr做完整，不要拆分多个pr」（三期合入本 PR）。12/9 F20261209yldrb 已删 outcome/close 参数，yield 全参数都是路由语义，无收场语义残留。

### 语义变更

1. **yield 不再终结回合**：工具返回不再带 `terminate: true`，回执文本改为「已路由（回合未终结）」；「回合结束」由模型停手（不再调用任何工具）判定。同一 run 内可多次 speak→yield（派发多件任务后继续干别的）。
2. **成功判据放宽为「本 run 至少一次 yield」**：编排器 tryCompleteInvoke 旧判据 `completed && !hasUnterminatedSpeak` 会把「末次交棒后的尾随发言」误判成 no_yield 重试（尾随发言是自然收尾，不该罚）。新判据 = invoke.status === 'completed'（invoke 每 run 新建、起始 running，completed ⟺ 本 run 已交棒）。整 run 零 yield 才落 no_yield 提醒/重试（护栏语义不变）。
3. **带错 attempt 不抢成功**：续轮复用同一 invoke 时首轮 yield 已置 completed；本轮报错必须走 classifyExit 终态化（api_error→failed），不能被旧终态吞掉——tryCompleteInvoke 在 err 存在时直接跳过。
4. **房间交棒保持终结（豁免）**：房间 invoke 的任意 yield（含交回 user）= 执行权移交，让出发言权的獭不得继续生成——send-entry 返回 `roomHandover` 标记，工具层据此保留 `terminate: true`（房间时间线顺序由执行权唯一性保证）。
5. **死链退役**：hasUnterminatedSpeak 的消费链（编排器判据 → invoker 回调 → send-entry/entry-repo/sqlite 方法）整体拆除；SQL 谓词 HAS_UNTERMINATED_SPEAK 保留（abort/续轮判定仍用）。

### 判定不变的护栏

- **no_yield 提醒/重试**：零 yield 的 run 照旧 entry.retry + 耗尽 failed（12/9 误判修复的文案区分不动）。
- **self-yield 梯度护栏**：计数语义不变（按 yield entry 逐条计连续自续，3 次 steer / 5 次 abort）。去终结化后 self-yield 不再承载「续跑」职能（想继续直接继续即可），每次 self-yield = 一次自派工事件，逐条计数反而更贴护栏本意（防无限自续循环）。
- **UI settle**：流式气泡/「停止生成」状态只由 run 末的 invoke.end SSE 收敛（web invoke-tracker 只信 invoke.start/invoke.end）；每次 yield 的 entry.yield/invoke_end 条目仅是时间线路由标记，不影响 settle——无需前端改动。

### 机制预算四问（P2：机制识别命中——既有机制的语义反转 + 成功判据放宽）

1. **解决什么问题**：yield 终结语义把「路由」与「回合结束」耦合——模型想连派两件任务必须拆两个回合（等被调度回来），多余往返且违背「yield 像 speak 一样可用」的搭档拍板语义。
2. **为什么是改语义而非新机制**：路由能力（to/mode）已在，缺的只是「路由后不终结」；成功判据从「逐轮终结」放宽为「每 run 至少一次」是判据对齐，不引入新概念。
3. **失败后果**：模型交棒后跑飞（不停手）——由 OutputGuard/熔断既有防线兜底；零 yield 收尾——no_yield 提醒/重试护栏保留；续轮错误被吞——由「带错 attempt 不抢成功」显式防住（e2e failure-before-close 锁定）。
4. **退役条件**：若「至少一次」护栏实证漏交还成灾（排队委托消化后不回交），加回「队列轮次未交还」检测（需 session 侧暴露消化轮次边界）；届时日报/台账数据说话。

### 机制预算四问（P3：机制识别命中——撤闸 = 删除既有约束机制）

1. **解决什么问题**：单飞行闸下第二次链委托被静默丢弃（背压拒绝进 healing 但调用方视角消息消失）——搭档明确「绝对不能队列=1」。
2. **为什么是撤闸而非扩容**：SDK 原生 followUp 队列本就支持多点 FIFO，单飞行闸是历史保守假设；撤闸 + 归因文本是最小形态，不引入调度器。
3. **失败后果**：目标獭队列积压——消化顺序 FIFO 无优先级（搭档拍板用 pi 自带）；清理闸失效导致标记残留——清理仍由原 prompt settle 统一触发（invoke-lock-degradation 锁定）。
4. **退役条件**：若多队列实证导致目标獭上下文被排队注入挤占（注入体积失控），再加窗口上限/合批机制；届时注入面 metrics 说话。

### 已知放宽（意识决策）

排队委托的「每消化完一条 yield 交还」是提示词级纪律（注入文本三要素），机械护栏只管「每 run 至少一次」——消化第 2 条忘 yield 不再有机械兜底（旧判据顺带覆盖此场景）。权衡：搭档明确的语义就是「至少一次」；派工方可从未读/待办看到结果但未收到交还时可追问。若实证漏交还成灾，再加「队列轮次未交还」检测（需 session 侧暴露消化轮次边界，本期不做）。

## P3：队列多点（撤单飞行闸）

搭档 2026-12-10 拍板：「目标獭侧的followup绝对不能队列=1，必须是可以有多个点」（第二次来的 followup 被静默丢失不可接受）。

1. **撤单飞行闸**：pi-session-factory 删 DelegationInFlightError 抛拒绝——同獭可挂多条排队委托，SDK 原生队列 FIFO 消化；`delegatedFollowUpInFlight` 语义降为「本 session 有排队委托」标记，清理闸仍由原 prompt settle（= 队列 drain 完成）统一触发。
2. **排队注入文本带归因三要素**：buildQueueText 生成「谁派的（dispatcherId→名）/ 什么事（fullMessage）/ 消化完交还谁（speak 结果 + yield 交还派工方）」——多队列下放后接收獭靠它逐条交还，路由完整性由「逐条消化、逐条交还」承担。
3. **DelegationInFlightError 全面退役**：entities/errors.ts 删类、exit-classifier 删 delegation_rejected 分类（ ExitReason 与 metrics outcome 同步去）、orchestrator 删 case、链引擎删 notifyDelegationRejection；背压拒绝不再是可能事件，followUp 异常一律降级直接 invoke。

## 验证

| 场景 | 操作 | 预期结果 |
|---|---|---|
| interrupt 缺理由 | `validateYieldParams({to:["某獭"],mode:"interrupt"})` | 拒绝，提示 reason 必填 |
| interrupt 理由空白 | reason="   " | 同样拒绝 |
| mode 非法值 | mode="urgent" | 拒绝，提示 queue/interrupt 两档 |
| interrupt 正常 | 链引擎 hop 带 mode=interrupt + 目标忙碌 | steerSession 被调、文本含「标急打断」+ 理由、followUp 未被调 |
| steer 未命中兜底 | steerSession 返回 false | 落回 followUp 排队，任务不丢 |
| 缺省 queue 回归 | 既有委托测试套件 | 行为不变（9 既有用例全过） |
| P2 尾随发言收尾 | yield 后 speak 再停手（invoke completed + 未终结 speak） | 判成功：无 entry.retry、invoke.end completed（agent-invoker.test 新增回归钉） |
| P2 带错不抢成功 | 续轮复用同一 invoke，首轮已 yield、本轮报错 | invoke failed（dispatch-committed-yield-e2e failure-before-close 既有用例锁定） |
| P2 房间终结豁免 | 房间 invoke yield（含交回 user） | terminate: true，让出方停止生成（room-dispatch-integration 顺序与 callCount 锁定） |
| P3 多队列 | 同獭 drain 中连挂两条委托 | 第二条 resolves true，无拒绝 healing（invoke-lock-degradation 改写锁定） |
| P3 归因文本 | 排队委托注入文本 | 含「本条由「A」排队派发」「yield 交还「A」」（dispatch-chain-drain-e2e 锁定） |

- `tests/interface-adapters/yield-route-validation.test.ts` 13/13（新增 4）；`tests/usecases/conversation/dispatch-chain-delegation.test.ts` 11/11（新增 2）
- 回归：tests/usecases/conversation/ + tests/interface-adapters/agent-runtime/tools/ 全量 1060/1060 通过；`tsc --noEmit` 通过
- Golden gate：真机执行欠奉（LLM 端点配额阻塞，P1 时同一豁免）——豁免声明与后续触发条件以 PR body「证据分层声明」为准（配额恢复后补跑 golden 场景集 + talking-stone-routing + big-otter-dispatch 子集）；本行不指向任何「已跑记录」。
- 已过最简实现检查：复用 entry metadata 通道与既有 steerSession，无新依赖、无新概念

## 改动范围

| 文件 | 操作 | 说明 |
|---|---|---|
| src/interface-adapters/agent-runtime/tools/tool-factory.ts | M | yield schema 加 mode + 校验（interrupt 必填理由）+ 落 entry；P2：description 三档改路由语义、去 terminate:true（房间交棒豁免保留终结） |
| src/usecases/ports/otter-tool-client.ts | M | createYieldEntry 端口加 yieldMode/yieldReason + 返回加 roomHandover |
| src/usecases/conversation/send-entry.ts | M | CreateYieldEntryInput 加字段 + metadata 写入；P2：YieldEntryResult 加 roomHandover（房间 invoke 任意交棒皆终结）；死链方法退役 |
| src/usecases/conversation/dispatch-chain-engine.ts | M | ChainHop 加字段 + routeCommittedYield 读取 + delegateBusyHop steer 分支；P3：tryQueueFollowUp 多点 + buildQueueText 归因三要素 + 删 notifyDelegationRejection |
| src/bootstrap/platforms.ts | M | steerSession 装配进链引擎 |
| src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts | M | P2 成功判据放宽 + 带错不抢成功；P3 删 delegation_rejected case |
| src/usecases/conversation/agent-turn-orchestrator/exit-classifier.ts | M | P3 删 delegation_rejected 分类（ExitReason/exitKindToOutcome） |
| src/usecases/conversation/agent-turn-orchestrator/types.ts | M | TurnCallbacks.getInvokeById 去 hasUnterminatedSpeak 字段 |
| src/interface-adapters/agent-runtime/agent-invoker.ts | M | getInvokeById 回调去 hasUnterminatedSpeak 计算 |
| src/usecases/conversation/entry-repository.ts | M | 删 hasUnterminatedSpeak 接口方法（消费链退役） |
| src/frameworks/db/conversation/sqlite-entry-repository.ts | M | 删 hasUnterminatedSpeak 方法（SQL 谓词保留供 abort/续轮判定） |
| src/frameworks/db/conversation/invoke-terminal-writes.ts | M | 删 hasUnterminatedSpeak 导出封装 |
| src/entities/errors.ts | M | P3 删 DelegationInFlightError 类 |
| src/frameworks/agent/pi-session-factory.ts | M | P3 撤单飞行闸：in-flight 标记降为「有排队委托」，多点入队 |
| src/bootstrap/clients.ts | M | createYieldEntry 透传 roomHandover |
| tests/helpers/committed-yield.ts | M | 夹具 publish 支持额外 metadata |
| tests/usecases/conversation/dispatch-chain-delegation.test.ts | M | 新增 interrupt 两例；P3 改写「多委托放开」用例 |
| tests/interface-adapters/yield-route-validation.test.ts | M | 新增 mode 校验四例 |
| tests/interface-adapters/agent-invoker.test.ts | M | P2 新增回归钉：交棒后尾随发言自然收尾判成功 |
| tests/interface-adapters/agent-runtime/tools/{yield-handoff,review-round-yield,matter-yield-registration,pr-card-gate-speak-yield}.test.ts | M | P2 terminate 断言面改写（terminate:true → toBeUndefined） |
| tests/frameworks/agent/invoke-lock-degradation.test.ts | M | P3 单飞行拒绝用例改写为多点入队 |
| tests/usecases/conversation/dispatch-chain-drain-e2e.test.ts | M | P3 排队文本断言对齐归因三要素 |
| tests/frameworks/agent/durable-speak-yield.test.ts | M | P2 补 faux 收尾响应（yield 不再终止生成） |
