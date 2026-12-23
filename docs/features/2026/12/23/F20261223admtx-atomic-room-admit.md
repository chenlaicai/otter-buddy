---
id: F20261223admtx
title: 交棒忙闲判定下沉 SDK 原子 admit，消灭串行槽拒收
doc_type: feature
summary: |
  房间派工冷路径不再以 RoomFormalSlot 互斥锁 + run/inbox 预检拒绝交棒（ConversationBusy），
  改为 SDK admit 的原子 whenBusy 语义（interrupt→steer / queue→followUp，空闲自动开新回合）。
  slot 从容量 1 的互斥锁改为在途 key 集合（v1→v2 migrate），归属判定锚定事务内绑定的 attempt.submissionId。
  12/21 定下的「占用拒收」语义有意收窄为「占用仅观测、不阻塞新派工」——旧语义下任何一次模型失败都会
  永久卡死该獭后续全部冷派工，是「天天 ConversationBusy」的结构性来源。
change_type: fix
intent:
  problem: 交棒冷路径用「先查空闲再 reject」的 TOCTOU 结构，slot 残留/run/inbox 非空即抛 ConversationBusy，一次失败永久卡死后续派工
  expected_effect: 交棒任意时刻不抛 ConversationBusy——目标在跑则 steer/followUp 注入或排队，空闲则开新回合；归属与结算按 submissionId 各自锚定不错乱
  verify_by:
    type: behavior_check
tags: [conversation, durable, dispatch, room]
modules: [conversation, session]
capability_test: "n/a: 只修改派工接纳与归属判定路径，不测试模型选择或行为"
created_at: 2026-12-23
created_in_conversation: 216cbacd-8fe5-4c77-bdf4-c22a1f932cd7
---

# 交棒忙闲判定下沉 SDK 原子 admit，消灭串行槽拒收

## 排查预注册

- 预期：交棒路径存在海獭自造的串行化机制（独立于 SDK 的 steer/followUp），ConversationBusy 报错由该机制抛出。
- 验证：通读 yield → 链引擎 → factory → durable-session → room-task-commit 全链路，定位全部 ConversationBusy 抛出点与「队列」结构。
- 反证：若所有 yield 都直接转为 SDK steer/followUp 调用、ConversationBusy 仅来自 SDK 层自然占用，则放弃「存在自造队列」的预期。
- 结果：**预期命中**。四处队列/串行结构见下；ConversationBusy 全部来自海獭层 reject 语义，SDK 只在 `whenBusy: "reject"` 时被要求抛出。

## 问题现象

海獭运行中日均大量「Conversation ... is busy」报错（`发言链目标调用失败`），交棒在目标忙碌时被拒绝而非排队/打断。

## 根因（file:line 锚点均相对本分支）

**交棒路由实况**（yield → 目标獭）：

1. yield 提交 → `dispatch-chain-engine.ts` 链引擎（ChainInbox 进程内事件泵 + pending hops，非任务队列）
2. room 模式下 hop 全带 `serialYield`（`:479`）；有 committedText 先试 `admitLiveYield` 热注入
3. **热路径**（holder 命中）：`admitHotRoomAssignment` → SDK `admit({ whenBusy: interrupt?steer:followUp, whenIdle: "reject" })`（`room-task-commit.ts:148-168`）——符合搭档设计
4. **冷路径**（holder 未命中）：invokeFn → prompt → `reacquireRoomSubmission` → `claimRoomAssignment`：
   - `assertIdleFormalSlot`（`room-task-commit.ts:88-94`）：**RoomFormalSlot 被占（容量=1）、或目标有 run、或 inbox 非空 → 抛 ConversationBusy**
   - admit `whenBusy: "reject"`（`:126`）
   - 幂等重入遇排队 submission（unanswered + 无 run）→ 抛 ConversationBusy（`:131` 旧码）
5. 獭间回棒路径：`admitSerial`（`durable-prompt-admission.ts:29`）`whenBusy: "reject"` 同样抛

**holder 判定是进程内的**（`pi-session-factory.ts` findLiveHolder：锁 + invoke 寄存器），不以 SDK LiveDoc 为准。判定落空场景（锁交接、寄存器空窗、followUp 消化间隙）全部退到冷路径撞串行槽。

**永久卡死链**：`RoomFormalSlot` 只在 settle 成功时清理（`settleRoomAssignment`）。一次模型失败/abort/中断 → slot 残留 → 清理路径 `settleRoomModelFailure` 要求 `roomHasNoUnsettledEffects`（房间全局绝对安静，含「其他 actor slot 为空」）等严苛条件 → 条件常不满足 → **slot 永久残留 → 该獭后续全部冷派工 ConversationBusy，不自愈**。这是「天天报错」的结构性来源。

## 搭档设计基准（记忆锚点）

- 12/10（`c9e323f0`）：steer/followUp 由发出獭决定；followUp 队列必须多点
- 12/14（`5982ffcb`）：接收獭在跑→信号投进当前会话（普通 FollowUp / 标急 Steer）；空闲→开新回合；**不等其它獭、不设收集窗**
- 12/23（本对话）：「海獭是 pi harness，信号就是 Steer/followup，根本不可能存在什么队列」「修复干净」

## 设计取舍（实现前）

**修法决策树**：②收窄问题机制管辖边界为主——RoomFormalSlot 从「互斥阻塞闸」收窄为「在途观测标记集」；忙闲判定职责整体交还 SDK 原子 admit（`whenBusy: steer|followUp` 在 SDK 事务内原子判定，忙则入队/打断、闲则开 run）。含 ③成分（删除 `assertIdleFormalSlot` 的拒收职能）——其原始问题（防同獭并发 run、防冒领）由两件既有机制接管：SDK run 天然 one-at-a-time（followUp 排队 drain 保证串行）；归属判定锚定 claim 事务内与 `otter.formal:<key>` 绑定的 `attempt.submissionId`。

**机制识别检查点**（逐项）：新增配置□无；新增状态生命周期□无（slot 是既有 doc 的 shape 迁移 v1→v2）；新增后台任务□无；新增信号/消息格式□无（复用 SDK 既有 steer/followUp）；新增持久化存储□无（字段替换+ migrate，非新增表）；新增被记住的决策分支□无（删除分支）；新增跨模块调用路径□无（yieldMode 沿既有 invokeFn→invoke→prompt 链透传）。**全部未命中 → 轻对抗，commit 声明 Modification-Class**。

**Modification-Class**: `scope-reduction`（收窄串行槽管辖 + 删除拒收检查）。

**12/21 语义的有意变更（呈终审显著标注）**：F20261221rbusy 定下「占用拒收、不清理、不重投」。本次收窄为：**slot 占用不再阻塞新派工**（新旧工作各自锚定 submissionId，归属无混淆——`settledAnswer` 按 submissionId 精确定位答案）；占用保留作观测与失败结算闸（`settleRoomModelFailure`/`roomHasNoUnsettledEffects` 语义不变）。理由：旧语义下 slot 残留=永久拒收且不自愈，违背搭档 12/10/12/14/12-23 反复强调的二分支设计；拒收保护的对象（归属混淆）已由精确锚定覆盖。

**最简实现检查**：SDK `admit` 的 whenBusy 原子语义天然覆盖「忙则排队/打断、闲则开跑」——不新增任何排队结构，反而净删一个检查函数。已过最简检查。

**锁超时路径不动**（如实声明边界）：`pi-session-factory.ts:1190` serialYield 锁超时仍抛「目标海獭状态异常」。该路径触发需「holder 未命中 + 锁被持有超 30s/120s」，频率低；改造涉及热归属协议（attempt.hotInvokeId 绑定），超出本轮范围。若修复后该报错仍频发，另开特性处理。

**多点在途乱序 settle 的静默悬空**（如实声明边界，对抗审视发现后补记）：`settledAnswer` 要求目标静止（无 run 无 inbox）才物化结果。若同獭两点正式工作真正同时在途（A 的 run 结束边界 SDK 原子 drain 出 B 的 run），A 的 settle 查得 run 存在→静默返回 undefined，无 hold、无日志、无重试；恢复扫描不覆盖「已 claim 未结算」，后果为 result 永久缺失、slot key 残留、退休闸阻塞。该机制为 pre-existing（热路径 followUp 早已可排队），本 PR 未扩大暴露面；且当前单写者模型下同獭 invoke 串行化，正式-正式重叠实际不可达，仅在将来多点并发 claim 落地时才可能触发。后续方向：settle 顺延重试（目标静止边界重扫 slot keys 的未结算 claim）或恢复扫描覆盖已认领未结算态，需要时另开特性。

## 接管表（retirement-handover-checklist）

| 被删/替换物 | 原保护的不变量全集 | 原消费者 | 新机制如何接管 |
|---|---|---|---|
| `assertIdleFormalSlot` 的 slot 占用拒收 | 同獭同时至多一个冷派工执行；slot 占用=有未了结正式工作 | claim（拒收）；room-runtime.test.ts「keeps the original formal slot」系列；room-dispatch-integration.test.ts busy 场景 | run 串行不变量由 SDK one-at-a-time + followUp drain 接管；「未了结」语义保留为 slot.keys 观测集合（settleRoomModelFailure/roomHasNoUnsettledEffects 继续消费）；两测试断言改为新语义（见「测试调整理由」） |
| 同上的 run/inbox 非空拒收 | 目标忙时不接受新冷派工 | 同上 claim | SDK admit 原子 whenBusy：忙→followUp 入队（多点 FIFO）或 steer 打断；闲→开新 run |
| claim 幂等分支的 ConversationBusy（unanswered+无 run） | 同 key 重入遇排队 submission 报错 | claim 重试路径 | 排队 submission 直接认领（attempt 绑定既有 submissionId），drain 后正常 settle |
| `admitSerial` 的 whenBusy:"reject" | 獭间回棒在目标忙时报错 | `flushTeamInput`（invoke 收尾提交回棒）；ConversationBusy catch 后遗留 inboxEntries | whenBusy:"followUp"——回棒忙时入 SDK 队列，不再报错不遗留 |
| RoomFormalSlot `{key}` 单值结构 | 容量 1 互斥锁 | 上述全部 + settle 归属判定（`assertSettlementOwner`）+ `holdMissingReceipt` 清理 | v2 `{keys: string[]}` 在途集合 + migrate（v1 非 null→单元素数组）；归属判定改 `keys.includes(key)`；清理改 filter |

## 负面向验收

**本次变更破坏的旧契约**：「同一獭存在未了结冷派工（slot 占用）时，新冷派工被拒收」——破坏后新派工正常入队/开跑。接管论证：归属按 `attempt.submissionId`（与 `otter.formal:<key>` 在 claim 事务内原子绑定）各自锚定，`settledAnswer` 按 submissionId 精确取答案，新旧工作不混淆；旧占用继续阻塞的是「失败自动结算」（`settleRoomModelFailure` 保守语义不变），不再阻塞新工作。
**绕过的既有保护**：assertIdleFormalSlot 的 inbox 非空拒收——原保护「有排队消息时不叠加新工作」，由 SDK followUp FIFO 顺序消化接管（队列顺序即处理顺序，无叠加）。

## 预期 vs 实际对照

预注册预期全部命中：
- **存在自造串行结构**：`RoomFormalSlot` 容量 1 互斥锁 + `assertIdleFormalSlot` 拒收是 ConversationBusy 的全部来源；SDK 本身具备原子 admit（whenBusy: steer/followUp），海獭层无需自造队列或互斥。
- **报错全部来自海獭层 reject 语义**：claim 幂等分支、`admitSerial` 的 `whenBusy:"reject"` 均在 SDK 有能力安全消化（排队/注入）时提前抛错，且 slot 残留导致永久拒收不自愈。
- 修复后实测：全量测试 639 文件 8261 用例通过（含改写的 room-runtime「keeps the original formal slot」11 场景与 room-dispatch-integration busy 场景）；`npx tsc --noEmit` 与 `npm run lint` 零错误。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 目标在跑且 holder 未命中 | room 派工冷路径 claim | 不抛 ConversationBusy；mode=queue→SDK followUp 入队，mode=interrupt→steer 注入 |
| 目标空闲 | 同上 | admit 开新 run（SDK idle 语义），attempt 建立 |
| slot 有在途占用（可验证） | 第二把 key 不同的冷派工 claim | 成功：keys=[A,B]；A settle 后 keys=[B]，B settle 后 keys=[] |
| slot 残留死占用（旧 attempt 未结算） | 新冷派工 claim | **成功**（语义变更点——旧码抛 ConversationBusy）；死占用 keys 保留至人工/失败结算 |
| 同 key 重入、submission 排队中 | 重复 claim | 幂等认领既有 submissionId，不抛错、不重复 admit |
| 獭间回棒目标忙 | flushTeamInput → admitSerial | followUp 入队，不抛 ConversationBusy、不留存 inboxEntries |
| 多点在途 settle 归属 | A、B 先后 claim，乱序 settle | 各自按 submissionId 取答案，assertSettlementOwner 不误判（归属精确性）；⚠️ 例外见「已知边界」：先完成方在对方 run 在途时 settle 会静默顺延但无重试机制，同獭多点在途在当前单写者模型下实际不可达 |
| 库迁移 | v1 `{key:"x"}` 存量库打开 | migrate 为 `{keys:["x"]}`；`{key:null}`→`{keys:[]}`（回归网：tests/frameworks/agent/room-formal-slot-migrate.test.ts） |

## 测试调整理由（5a 记录）

- `room-runtime.test.ts`「keeps the original formal slot …」系列末段：原断言「新派工 next-formal 被拒（Conversation busy）、模型不调用、attempt 不建立」→ 改为「新派工成功（开 run）、旧 slot 占用保留在 keys 中、attempt 正确建立」。理由：搭档 12/23 明示拒收语义偏离设计（见「12/21 语义的有意变更」）。
- `room-dispatch-integration.test.ts` busy 场景：原断言「恢复遇占用不计 dispatched、报 busy 系统消息」→ 改为「恢复 claim 真实成立（attempt+submission 原子建立）、dispatched 计 1」。理由：占用不再拒收；恢复计数以真认领为正证据（12/21 核心语义——认领事务为正证据——不变，变的是占用不再阻挡认领）。
- 新增 `room-formal-slot-migrate.test.ts`：v1 单值存量库双版本读取回归网（对抗审视建议采纳——验收表迁移行此前无测试锚定，行为已被独立验证，本测试防未来 migrate 改动无网）。
