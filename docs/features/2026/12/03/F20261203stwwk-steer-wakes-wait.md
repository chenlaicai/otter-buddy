---
id: F20261203stwwk
title: 让运行中的 Steer 提前结束等待，原轮接话
summary: 搭档在海獭长时间 wait 时发 Steer 已入队，但 SDK 要等工具结束才能给模型；在既有受理与工具边界补上仅限 wait 的协作唤醒，不改变工作轮或 CI。
change_type: fix
created_at: 2026-12-03
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
from: [F20261022wtpr, F20261110drain]
tags: [steer, wait, durable-runtime, conversation]
intent:
  problem: "长时间 wait 期间新 Steer 只能受理入队；用户不能在等待截止前和当前海獭对话。"
  expected_effect: "运行中的用户 Steer 入队后可提前结束当前 wait，原轮收到插话；FollowUp 和整轮 Abort 保持不同语义。"
  verify_by:
    type: behavior_check
---

## 背景与目标

12 月 3 日现场抽样：Steer 48 毫秒已受理，工具自然返回前约 350 秒仍未进入模型上下文。代码基线 `deb78a7bd`：`DurableSession.steer()` 提交 `whenBusy: "steer"`，pi-durable 在 postTools 边界放入输入；`wait` 的定时和轮询共用一个工具调用。真实 SDK + 项目 `wait` + 脚本化模型的本地复现符合该顺序。用户已确认「可以继续长等；发 Steer 时原轮接话」并授权实现。

目标：仅对已被现有热路由受理的用户 Steer，使对应会话的该次可取消等待提前回到同一 SDK 工具边界。等待结果明确未就绪，下一次原轮模型请求包含 Steer。保持运行中语义、CI 外部任务、显式 FollowUp、整个 Invoke 的显式 Abort/重试不变。不主动取消普通 Bash、其它工具或其它会话；若同批另有阻塞工具，仍受 SDK 批次边界约束。

## 设计取舍（实现前）

大獭确认边界：可信用户入口决定是否允许唤醒，SDK 已持久承认的输入是否仍在等待放置由 SDK 判断；仅运行时的 `wait` 注册/释放本工具的协作取消，复用现有 wait 定时器与探活信号。只在 durable 受理成功后促成早返回，不能在入队失败后叫醒，不能因唤醒分支失败重路由/重放已受理消息。优先通过现有 SDK 的 `Submission` 状态或内建 inbox 认定 pending，覆盖 Steer 先到及等待先启动两种顺序；不靠固定轮询、文本前缀或永久 sticky flag。每次等待独立作用域，保留真实上游 Abort。实际接口及生命周期如下。

| 路径 | 判断依据 |
|---|---|
| 仅结束 `wait`，借既有工具完成边界放入 Steer | 采用。执行前后原轮拥有同一上下文和工具结果，SDK 仍是队列及消费的唯一事实源；等待受理可另等或改方向由用户决定。增加的是等待与已受理消息之间的本地衔接及竞态测试。 |
| 缩短计时、频繁 `wait` 或提示词约束 | 不采用。会增加模型轮次和探活，仍不能叫醒正在执行的等待。 |
| Abort + 重跑，或者并发起新模型 | 不采用。显式 Abort 可能撤回在队 Steer，且会引入副作用错位或多写者，破坏同轮预期。 |
| 所有工具都立即打断 / 单纯换 SDK 里的停放状态 | 不采用。任意工具未必可安全终止；仅停放还没到 postTools，不能将消息交给模型。 |

机制识别：命中「单次工具取消生命周期/现有路由跨边界衔接」。不引入独立调度、持久信号/配置、任务或协议，属既有 Steer 行为补齐（`narrow-fix`），以真实运行时验证和异体审视而非自觉保证。

- ①谁需要：在长等待中要问进度或改方向的搭档。
- ②失败代价：漏醒要等原截止时间，误醒可能打断错轮或误宣告 CI 就绪；不能混淆工具局部唤醒和整轮 Abort。
- ③后续：生命周期随工具和已有运行会话释放；交错测试锁住先后、取消清理、重复 Steer、正常耗尽与目标隔离，保留既有路由和 SDK 消费证据。
- ④退役：SDK 若提供原子的受理后定向唤醒，并覆盖同样的边界和回归，再删本地衔接。
- 准入：没有改变决策者；明确的运行时断言 + 异体审视验证安全边界；可用同一原轮证据对照受理、等待早返回、模型收到消息三步，不再拿 `steered` 受理字样替代已读。未命中负面清单。

### 实现边界

- 信号路由只从同一对话已落库的 user entry 生成 `wakeWaitInConversationId`，且只沿既有热 Steer 路径发送。工厂按被选中的活跃 invoke 的对话校验，范围不匹配仍沿用既有 Steer 受理行为，但不授予唤醒能力。外部受限档不走热旁路，系统直投和守卫不携带唤醒权限，FollowUp 仍使用原队列路径。
- `DurableSession` 仅在 SDK `submit` 成功后、仍属于原 `prompt` 时，记下允许唤醒的 Submission ID；没有内容副本、配置、定时器或重放队列。检查由 wait 注册或新用户 Steer 受理触发；读取 SDK 公共 `InboxDoc` 快照，只有当 ID 仍是 `steer` 项才唤醒。快照前截取仍在执行的 wait，返回时再检查该 wait 还在场；后一次 wait 必须自行核对 SDK，不复用上一次检查。已出队的 ID 清理，结束/Abort 丢弃整轮本地关联。
- 只包装受现有权限门控制的 `wait`；组合本调用的 AbortSignal 和 SDK 上游 AbortSignal。只转换精确的局部唤醒原因，若已有真实 Abort 则由真实 Abort 优先。固定等待、探活命令及轮询间隔复用原工具取消流程。探活子进程可被中断，CI 任务本身不被取消。纯计时（无 `until` 或只有空白）回「因插话提前结束等待。」；带检查才回「因插话提前结束等待，还没确认检查结果。」。早到插话能打断已排定的 wait，但在其查询 inbox 时，首个本地探测可能已开始；不新增任何探测。
- SDK 仍按其顺序一次放置一条 Steer；同批其它阻塞工具或已有更早入队的消息均可能延迟目标插话被模型看到。唤醒失败只记运行日志；已受理消息保留原顺序按自然边界交给 SDK，不触发额外 invoke。绑定范围失效时保守回到自然边界，不跨轮结束不相干的等待。

## 验收标准

| 场景 | 操作 | 预期 |
|---|---|---|
| 固定长等待 / 条件轮询 | 运行 `npx vitest run tests/frameworks/agent/durable-wait-steer.test.ts`：真实 SDK、实际 `wait`、脚本化模型；把 Steer 投给活动目标 | 无需推进到等待截止，原轮下一次生成得到 Steer，可发出回复；纯计时回执只说提前结束；带检查另说明没有确认结果，不虚报就绪。 |
| 入队早于等待执行 / 连续 Steer | 在工具交接窗口投递，绕过墙钟猜测 | pending Steer 不漏醒、不重复唤醒被新模型了解后的等待；不重放输入。 |
| FollowUp / 无插话 / 显式 Abort / 另一目标或其他工具 | 同一集成测试加 `steer-session.test.ts`、`signal-router-entries.test.ts`、`wait-tool.test.ts` 和 `external-restricted-surface.test.ts` | 不触发局部唤醒，原状态和工具取消语义维持；轮询无孤儿后续探测。 |

## 验证

### 失败用例证据（bugfix）

1. 先启动真 SDK（SQLite 临时库）与实际 `wait(300)`；观察工具开始后依次提交 FollowUp、带唤醒意图的用户 Steer。脚本模型记录原轮下一请求是否有 Steer、无 FollowUp。给测试设置 1 秒上限，不推进或等待实际 300 秒截止。
2. 规则加入业务代码前运行 `npx vitest run tests/frameworks/agent/durable-wait-steer.test.ts`：`1 failed (1)`，`AssertionError: expected 'still blocked in wait' to be true`。已受理但没有下一模型请求，不是导入/类型失败。
3. 同断言修后首次执行：`1 passed (1)`，该文件 90ms。后续补上早到、重复、自然结束、新轮、探活执行中和间隔、真 Abort、非 wait、拒绝受理及可选 inbox 读故障。脚本模型证明请求的顺序和内容，不证明真实模型回复措辞。

### 回执文案复验

纯计时之前也提示「条件未确认」，容易让人以为还在等一项检查。只区分局部唤醒成功时的回执文案，判断依据是 `wait` 是否传入非空检查命令，不改插话、整轮取消、探活或 CI 语义。`npx vitest run tests/frameworks/agent/durable-wait-steer.test.ts` 先加返回值断言再改实现：改前 `3 failed | 5 passed`，固定计时和两个条件探活场景都返回同一句旧文案；改后原断言 `8 passed`，随后增测只有空白的 `until` 仍用纯计时回执。

### 本地复验

- `node scripts/check-sdk-patch.mjs` 验证真实 `pi-durable@1.7.0`；`npx tsc && npx tsc-alias -f` 在工作副本生成测试需要的 dist，`npx tsc --noEmit` 也通过。
- `npx vitest run tests/frameworks/agent/durable-*.test.ts tests/frameworks/agent/steer-session.test.ts tests/usecases/conversation/signal-router-*.test.ts tests/interface-adapters/agent-runtime/tools/{wait-tool*,external-restricted-surface}.test.ts` → `Test Files 14 passed (14)`、初轮 `Tests 129 passed (129)`，文案修订后 `Tests 130 passed (130)`。未运行全仓测试。
- 修改文件 ESLint、`git diff --check`、`npm run lint:intent` 均通过；intent 当期 `1/1 = 100%`，存量 638 条非阻断 warning。

### 最简检查

已过最简检查：沿用既有路由、Submission ID、SDK 公共 `InboxDoc`、`AbortSignal.any` 和原 `wait` 的取消逻辑；没有 SDK 改动、依赖、额外轮询或待办。仅 `Submission.status()` 也可判定 pending，但多消息要逐个读取，且不同读点的状态不能作为一次 inbox 快照；使用 `watchDoc` 则要处理未物化文档和订阅清理，事件触发点已由受理及 wait 注册覆盖，不额外订阅。

### 四段证据包

1. **变更**：业务侧路由及 active-session 装配增加可信意图；运行时只给 wait 加局部取消，并以原 SDK inbox 检查。
2. **验证证据**：红→绿见上，测试源见 `tests/frameworks/agent/durable-wait-steer.test.ts`，路由和目标边界见 `tests/usecases/conversation/signal-router-entries.test.ts` 和 `tests/frameworks/agent/steer-session.test.ts`。生产端真实模型表述和线上延迟未复验。
3. **影响与风险**：变更触及同一 worktree 的路由/会话/工具衔接和测试，无 prompt、工具描述、守卫、CI、配置或数据结构改动；运行时发布后所有匹配的可信 Steer 生效。最大残余风险是 SDK 后续改变 inbox 或工具边界（依赖版本锁定，真实 SDK 集成测试兜住）。同批其它工具、排在前面的 Steer 不会被跳过，不保证用户在这类场景下一定是紧接的一条模型输入。
4. **回滚**：revert 本 PR 即回到 wait 自然结束后再交付；无数据迁移或新增持久记录需要清理。
