---
id: F20261224dqrem
title: 移除海獭自建持久化交棒队列层——投递统一收敛到原生 followUp / steer（#2295）
summary: 删除 room 模式下獭间交棒专用的 RoomWorkflows 持久化工作流账本（预落 otter.assignment + claim 认领 + 启动重扫重派），獭间交棒与回棒统一走 ChainInbox 进程内泵 + SDK 原生 admit/followUp/steer（requestId 幂等），消除重启重放、Assignment is not bound 与投递期 Conversation is busy。
change_type: feature
capability_test: "n/a: 投递通道与存储层重构，不涉及模型选择行为；由 room 交棒零账本写入、重启零重放、SDK followUp/steer 原生投递的行为与集成测试覆盖"
created_at: 2026-12-24
created_in_conversation: 22384d0b-d5c6-4601-83c8-2531994f022f
intent:
  problem: "room 模式獭间交棒不走老模式的原生 followUp/steer 通道，而是先落自建持久化账本 RoomWorkflows（otter.assignment entry + RoomWorkflowTask + accepted doc）再异步 claim；followUp 在 room 模式被硬禁（pi-session-factory.ts:2155），重启时 recoverRoomAssignments 重扫未 attempt 的 accepted 记录重新 executeChain，导致重启旧交棒重放、重复派工、Assignment is not bound 刷屏（issue #2294/#2295）。"
  expected_effect: "獭间投递只有两种：默认 followUp（SDK 原生会话内排队消化）与显式 steer（interrupt 打断）；不存在海獭自建的持久化任务队列与跨重启重放；新交棒投递不再产生 Assignment is not bound / Conversation is busy。"
  verify_by:
    type: behavior_check
---

## 定调（搭档原话与 #2295 目标状态）

- 「海獭收消息要么是 Steer 要么是 followup，怎么会无法投递进去呢？根本就不应该存在海獭系统中还有个队列啊！」
- 目标投递模型只有两种，全部走 harness 原生机制：
  1. **followup**：目标忙碌时的默认投递——随会话生命周期消化；
  2. **steer**：需要立即插话时的显式打断（对应 yield `mode="interrupt"`）。
- #2295 四项移除/改造清单：① `mode=queue` 持久化队列路径与默认 followup 语义；② durable 交棒重放路径；③ `Conversation is busy` / `Assignment is not bound` 投递期错误产生条件；④ 「排进对方任务队列」等 UI/工具文案。

## 现状核实结论（为什么病灶是 RoomWorkflows 而不是 ChainInbox）

- **ChainInbox（`dispatch-chain-engine.ts`）是进程内事件泵 + pending 数组**，随链生命周期存在，不持久化——F20261223admtx 亦已确认此定性。这一层保留。
- **自建持久化队列层是 room 模式专属的 `RoomWorkflows` 正式工作流账本**（`room-task-commit.ts` + `room-runtime.ts`）：
  1. **提交预落账**：`yield-entry-commit.ts` 的 `commitRoomYield`（roomHandover / liveDispatch 分支）→ `pi-session-factory.acceptRoomYield` → `acceptRoomAssignment` 在 root 写 `otter.assignment` entry + 建 `RoomWorkflowTask` + 写 `RoomWorkflows.accepted`，并把 key 写进 yield metadata.roomAssignments。**投递还没发生，持久任务先落盘。**
  2. **热/冷认领强绑账本**：热路径 `admitHotRoomAssignment` 先查账本校验绑定/yieldEntryId（不符抛 `Unverified room work` / `incompatible prior admission`）再 admit；冷路径 `durable-prompt-admission.ts` 见 `roomAssignmentKey` 走 `reacquireRoomSubmission` → `claimRoomAssignment` 校验 `state.accepted.assignee === target.id`（不符抛 `Assignment is not bound to this conversation`，room-task-commit.ts:106）。且 `pi-session-factory.followUp` 在 room 模式硬编码返回 false（:2155），逼迫全部流量进账本。
  3. **重启重扫重派（#2294 重放主凶）**：`app.ts:550` 启动调 `agentGateway.recoverRoomAssignments` → 扫所有 room 库 `otter.assignment` 中 `accepted && !attempt && !result && !hold` → 重新 `executeChain` 派工。落账与认领之间的窗口（或异常未 claim）在重启后被当成「没投过的新任务」重放，哪怕原交棒早已过期或回执已交付。
  4. **settle 账本反锁路由**：invoke 收尾 `settleRoomAssignment` / `settleHotRoomAssignments` 写 result / hold=needs_review；`dispatch-chain-engine` 的 `isRoomLedgerYield`（:522-525）对任何 `isRoom(conversationId)` 的对话一律返回 true，强制 room 会话所有交棒走上述账本分支。

## 目标方案（统一交棒通道，不是修账本）

核心原则：**room 模式只是底层数据模型映射到 pi durable 的分路，协作投递语义与普通模式完全一致**（搭档 12/15 口径）。獭间交棒在 room 模式下与普通模式走同一条「应用库 `entries` 原子提交 → 链引擎事件泵 → SDK 原生 steer/followUp」通道。

### 1. 提交端：`yield-entry-commit.ts`
- 獭间交棒（含 `replyToYield` 回棒）统一走 `commitYield`（`entryRepo.commitYieldAtomic`），**不再走 `commitRoomYield` 预落账本**（不再产生新的 `metadata.roomAssignments`，不再调 `acceptRoomYield`）。
- 不再为獭间交棒生成 `roomHandover` 强制收轮的 `endEntry`（收轮与否回归普通模式语义：模型自然结束或已有普通规则处理；注意 `isRoomInvoke` 下 `commitYield` 的 `roomUserAttempt` / `roomTeamAttempt` 既有参数若仅服务账本可一并清理，但 **user 目标 / 搭档消息进房间的 `RoomUserAttempt` 链路不许误删**——实现时核对 `isRoomInvoke` 相关字段的消费者，凡服务 `RoomUserAttemptObserver` 的保留）。
- `replyToYield` 照旧写入 yield metadata（`chain-engine.replyWorkId` 靠它渲染「关联回执（不是新派工）」并路由回执，纯 metadata 不依赖账本）。

### 2. 路由端：`dispatch-chain-engine.ts`
- `isRoomLedgerYield` 去掉 `|| this.deps.isRoom?.(input.conversationId) === true`（不再因 room 会话强制走账本）；新交棒没有 `roomAssignments`，自然落入普通 `liveRoute` 分支。
- 普通 `liveRoute` 分支已走 `admitCommittedYield` → `admitLegacyTeamInput`（SDK 原生 `admit({ whenBusy: interrupt?'steer':'followUp', requestId: otter.team:<yieldId>:<convId> })`），**保留**这条路径。`protectedRoute`（reviewer 角色或 `requiredExecutionMachineIds`）既有 `serialYield` 路径保留（它走 `admitSerial` 原生 followUp，不经账本）。
- 旧 `roomAssignmentKey` 分支只为兼容历史 `roomAssignments` entry 保留只读或一并清理——不得让新交棒产生或进入它。
- 文案清理（#2295 第④项）：
  - `renderCommittedYield` / `buildQueueText` 中「排队消化」改为「followUp 投递」（`标急打断` 改 `steer 打断` 或保留均可，建议 `steer 打断` 与术语一致）。
  - `yield` 工具 description / 参数 `mode` 描述（搜 `mode=queue（默认）排进对方任务队列`，在 tool-factory.ts 或 yield 工具定义处）改为明确说明：`queue`（默认，参数名向后兼容）= 目标忙碌时以 harness 原生 followUp 追加到对方会话（随会话消化，不建独立任务队列、不跨重启重放）；`interrupt` = 以 steer 立即插话（必须带 reason）。不删 `"queue"` 枚举值以免打断既有模型调用习惯，但契约语义描述收敛到 followUp。
  - `src/usecases/ports/yield-routing.ts` 等处的 `mode: "queue"` 类型注释如有「任务队列」字样一并校准。

### 3. 投递期错误源头消除：`pi-session-factory.ts` / `durable-prompt-admission.ts`
- 删除 `pi-session-factory.ts` `followUp` 中 `if (this.roomRuntime.isRoom(conversationId)) return Promise.resolve(false);` —— room 模式允许原生 SDK `followUp`（注意保留 `isHandoffMode` 锁交接期不排队与 `canDelegateInput` 执行机约束的既有校验）。
- `durable-prompt-admission.ts` `admitPrompt` 最后的兜底分支 `whenBusy: "reject"` 改为 `whenBusy: "followUp"`（消除普通冷路径 busy 报错）。`admitSerial` 已是 followUp 不动。
- 新流量不再带 `roomAssignmentKey` / `roomRecovery` → `reacquireRoomSubmission` / `claimRoomAssignment` 的 `Assignment is not bound` 不再可能在新流量发生。代码层面清理不再可达的冷路径调用（`reacquireRoomSubmission` / `roomRecovery` 分支若已死代码可删，类型与透传参数同步收敛，减少后人误用）。

### 4. 删除启动重放路径（#2295 第②项硬要求）
- 删除 `app.ts` 启动块 `void agentGateway.recoverRoomAssignments(...)` 整段。
- 删除 `pi-session-factory.ts` 的 `recoverRoomAssignments` / `recoverRoomAssignment` 方法与 `#roomRecoveryInFlight` 字段（若他处无引用）。
- 删除 `room-runtime.ts` 的 `recoverableAssignments()` / `readRecoverableAssignments` / `recoverableFromEntry` / `recoverableState`（或降为仅供诊断只读且**无任何调用方**——建议直接删除死代码，保持单一真相）。
- **SDK 原生恢复边界（重要）**：SDK 自己已通过 `admit` 写入 inbox/run 的消息由 pi-durable 原生机制恢复，这是搭档要的「随会话生命周期」。我们删的只是海獭在 SDK 之外额外做的「扫 assignment entry 重新 executeChain」。

### 5. 存量库兼容红线（不可破坏）
- **不要直接删 `RoomWorkflows` / `RoomFormalSlot` 的 `defineDoc` 与 `RoomWorkflowTask` 的 `defineTask` 定义与 registry 注册**：存量 room `.sqlite` 里已有 `otter.room-workflow` sleeping task 和 `otter.room-workflow` doc，删除 schema 定义会导致 `Harness.open` 读旧 task/doc 失败。
- 做法：`room-task-commit.ts` 保留 doc/task 类型定义与 `RoomRetirement` 等打开兼容所需 schema；`room-runtime.ts` 保留 `#open` 里打开旧库所需的冷开校验（或按需简化，但必须跑通「含存量 assignment/task 的旧库能正常 attach 读写新消息、不抛错、不重放」的测试）。`room-task-commit.ts` 里只服务于新写入/认领/结项且已无调用方的函数（`acceptRoomAssignment` / `settleRoomModelFailure` 等）若确认死代码可删，但**不要触碰 `hasNaturalAnswer`**——`durable-prompt-outcome.ts` 的非 room 路径也在用它校验自然结束！

## 退役接管表（retirement-handover-checklist）

| 被删/替换物 | 原保护的不变量 | 新机制如何接管 |
|---|---|---|
| `commitRoomYield` 预落 `RoomWorkflows` + `otter.assignment` + `RoomWorkflowTask` | 交棒意图在进程崩溃后可追溯 | 交棒事实已由应用库 `entries`（`commitYieldAtomic`）原子落账并广播 SSE；消息本体投递走 SDK 原生 inbox/submissions（随会话生命周期持久） |
| `recoverRoomAssignments` 启动扫库重派 | 重启后不丢未派任务 | 已 `admit` 进 SDK inbox 的 followUp/steer 由 pi-durable 原生恢复；未进 SDK 的悬空预落账不再重放（消除旧回执重放风暴，代价是重启瞬间恰好卡在两次写之间的极窄窗口不再由海獭补投——由派工方可观察接收方未响应显式处理，搭档已定调「不要这个队列」） |
| `claimRoomAssignment` 认领与 `Assignment is not bound` | 防同 key 重复认领、防跨会话错投 | `admitLegacyTeamInput` 用稳定 `requestId: otter.team:<yieldEntryId>:<convId>` 由 SDK `submissionByRequest` 幂等去重；目标会话由 poolKey(otterId, conversationId) 绑定 |
| `pi-session-factory.followUp` 的 room 禁用 | 强制走 formal 账本 | 允许 room 会话走 SDK 原生 followUp（与 holder 同会话、同代际 epoch 校验保留） |
| `admitPrompt` 兜底 `whenBusy: "reject"` | 防同 conversation 并发提交冲突 | SDK 原子 `whenBusy: "followUp"` 排队消化，one-at-a-time 由 SDK run 保证 |

## 验收标准

1. **无自建队列反证**：room 模式对话中 A 交棒给 B，检查 room 库 root entries **不新增** `otter.assignment`、不新增 `RoomWorkflowTask`；yield 正常写入应用库 `entries` 并投递到 B（模型收到交棒文本）。
2. **重启零重放**：构造 room 库中含历史未消费 `RoomWorkflows`（`accepted` 且无 `attempt`）的旧数据，启动/attach 后**不发生任何针对该 key 的自动重派**，不刷 `Assignment is not bound`，旧库正常打开并可收发新消息。
3. **忙碌默认 followUp / 显式 steer**：B 正在运行时，A `mode` 默认（queue）→ B 的 SDK conversation 收到 `whenBusy: "followUp"` 输入（不抛 ConversationBusy、不走 invokeFn 重复建轮）；`mode="interrupt"` → `whenBusy: "steer"`。
4. **回棒关联正常**：B 用 `replyToYield` 回给 A → 文本以「关联回执（不是新派工）」格式投递给 A，不经账本。
5. `npx tsc --noEmit` rc=0；变更 TS 文件 eslint rc=0；`tests/frameworks/agent/room-*`、`tests/usecases/conversation/*yield*`、`tests/capability/matter-loop/*` 等相关测试套件全绿。
6. 所有因语义变化而改写的测试断言，逐条在特性文档「测试调整理由」登记（锁旧账本行为 → 改锁无账本原生投递行为），不得静默删测试。
