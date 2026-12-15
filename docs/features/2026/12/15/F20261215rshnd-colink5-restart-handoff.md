---
id: F20261215rshnd
title: 水位自交棒与 Web 提及的停机续派（隔离验证）
summary: 水位自交棒与交接受阻的 Web @ 按原键持久入队，经现有恢复消费者派发。默认不接纳新交接；关停仍排空已有工作。
doc_type: feature
change_type: fix
created_at: 2026-12-15
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
tags: [session, recovery, durable]
modules: [src/usecases/otter/manage-session.ts, src/frameworks/agent/handoff-write-fence.ts, src/frameworks/agent/pi-session-factory.ts]
intent:
  problem: 水位交接持久保留新世时，仅在 Pi 写入前检查会留下应用写入窗口；旧重启可能先归档源世，补建也可能抢占目标位置。
  expected_effect: 保留存在时，旧重启和补建都在修改应用库前被拒；没有保留时仍执行正常归档、Pi reset 和新世写入。
  verify_by:
    type: behavior_check
---

## 当前结论与关停／回滚

已接入 `buildApp` 的隔离路径，生产没有启用。原两个水位停机点、两个受阻 Web `@` 停机点，以及已登记恢复轮但尚未提交 Pi 输入的停机点，均已隔离复跑。**未验证**「可能进入 SDK 的标记已写但 Pi 尚未接收」及「Pi 已接收、模型尚未首调」；不承诺模型层恰好一次，不覆盖飞书／微信直连或 room/外部对话。

`enableExactWatermarkRecovery=false` 只停止新水位原键的接纳。启动发现仍有持久保留或 Web 待派项，会继续装配世代写门、原消费者、以及受在途保留阻挡的 Web 目标接纳。临时保留拒绝入场时，只用本轮 token 归还尚未绑定 invoke 的项；若保留仍在，由其释放唤醒，否则同进程让原消费者再次认领。权限失效或已入场均不重派。

**关开关不是回退到旧版本。** 先关闭新接纳，保留支持排空的版本运行；只有确认保留表无行、`restart_pending_resumes` 无 pending 精确键、相关 invoke 无 running，且 failed/exhausted 项已人工核对后，才允许回退。用 `prototype_handoff_reservations.work_key`、Web 侧记录的 work key 和队列 `recovery_invoke_id` 追溯，不通过删除保留来制造「排空」。若未排空，保持新版并处理阻塞；旧版本无法接管该账本。

复跑（对话工作区）：`bash drafts/20261215-colink5-drain-regression.sh`（关停三窗、同 boot 临时保留、权限负控），`bash drafts/20261215-colink5-web-mention-dispatch.sh`（Web 两窗），`bash drafts/20261215-colink5-watermark-reenter.sh`（Pi 输入提交前再次停机）。

## 历史阶段记录（不代表当前能力）

### 最初的世代写门原型

基线 `4ba9652f0` 上的原型只在 Pi 适配器保护写入时，旧重启收到拒绝，但源世已标记 `restarted`，active 变空。现在 `ManageSession` 在第一次应用写入之前通过生命周期网关持有同一文件所有权；Pi reset 与后续新世登记沿用此次持有，不另做独立预检查。补建走相同的 `createSession` 入口。`DurableSession` 保留写前和热注入检查；后台提交若已经入场，则计入在途，直到 SDK commit 结束。所有权只在单中枢进程内有效，跨重启以应用库已提交的保留阻止其他入口。

- `HANDOFF_FENCE_STRICT=1 ./node_modules/.bin/vitest run tests/frameworks/agent/handoff-write-fence.test.ts -t 'red control'`：源世仍 active，Pi transcript 前后相等。补建反例也验证不会先插入 active。
- `./node_modules/.bin/vitest run tests/frameworks/agent/{handoff-write-fence,durable-handoff-reset}.test.ts`：13 项通过，独立 SIGKILL 用例在默认执行跳过；无保留的正常对照在归档到 reset 的窗口仍持有票，随后确切写入一条 reset、新世链接源世。
- 对话工作区 `drafts/20261215-colink5-fence-prototype.sh` 使用临时双库和 `SIGKILL` 单跑保留重启，再跑其余原型测试。

### 当时的边界（历史）

原型没有接入 app 装配，也没有恢复者、原交棒绑定或 @ 入队；原两条续跑红测尚未转绿，消息已提交未路由、释放已提交未唤醒都尚未验证。不要将适配器拒绝用于已经接纳但未持久待派的用户动作。后续仍需按原裁决在消息和准确派发入场处建立事务边界，复用一个消费器，不从现有旧轮 `done` 或其他较新 invoke 推断本工作已恢复。无生产迁移、SDK 升级或新模型请求。

机制判定：原型新增持久保留与本地写门，尚无生产状态机。没有改变接纳和放弃的决策归属；保留拒绝、在途与可见写入由库断言和实测覆盖，覆盖所有入口仍须异体审；保留关联 work key 与两世代便于检查，但上线前仍须补齐工作键到真实恢复 invoke 的证据链。

## 独立预审 delta（仍不得装配）

在 Pi session 锁之后取得单一应用世代票，区分普通 SDK 写计数。同键嵌套 reset 沿用已有票；正常调用或既有 handoff 不能倒序等待。竞争的补建遇到排他票立即拒绝；切换发现未解释的新行时不再采用旧的认领逻辑。`isRunning` 拒绝前移到两个层均已握有所有权时，早于第一次应用写入。隔离验证见 `handoff-write-fence.test.ts`：两个预审反例、Pi 锁在前的并发屏障、错绑定以及正常重启使用真实入口和临时双库。

**未关闭**：旧 reset 还没有按工作键落盘的提交凭据。真实 Pi 提交后模拟应用插入失败，再走旧重试，仍可追加第二条 reset。`HANDOFF_FENCE_REQUIRE_RECEIPT=1 ./node_modules/.bin/vitest run tests/frameworks/agent/handoff-write-fence.test.ts -t 'known gap'` 是预期红；不能把这版当作通用 reset 错误原子化，也不能因预审两个窄复现转绿而装配此入口。恢复队列 WIP 已独立封存，本 delta 不改变队列。

## 有键交接：隔离注册已实证，整链未装配

旧手动重启不承诺按相同参数去重。本轮只承诺隔离层的明确自交棒身份：事务保留精确来源和预定新世，同时写入同一个恢复表；校验 Pi 文件、ledger 和 conversation ID 后，用现有 `commit/admit` 提交、重读不进入模型的 keyed reset 回执。应用 source 直到 Pi 提交后才归档；应用事务内复核 claim 和 source/target，登记预定 active 和回执。另一个请求键、过期认领和无键旧重启不能借用保留。

`tests/frameworks/agent/handoff-write-fence.test.ts` 的 `reserved keyed registration` 及工作区 `drafts/20261215-colink5-keyed-registration.sh`：真实 Pi 提交后、应用事务前 SIGKILL，新进程拿同一工作键补登记预定目标，Pi reset 仍一条。exact SQLite 接纳、真实 invoke 与 claim 绑定也有事务回滚/重复对照。测试未使真实 invoker 使用这些接口：现有消费者仍不处理 exact 项；未接冻结锁到实际 keyed 路径、保留释放与 `@` 唤醒，四个停机点尚无首调或旧工具计数。不应装配或部署此局部实现。

## 第一段应用接线：交接前持久接纳当次自交棒

`AgentInvoker` 在水位门实际命中后、写交接进度或调用换世前，只认同房内已完成且发送者和目标均为当前獭的 `yieldEntryId`。链的首个 `triggerMessageId` 不参与工作键；它仍是旧 invoke 字段的来源。测试装配将接纳口接到 `KeyedHandoffRegistration.admitWatermark`，用上文的保留与同队列事务，并在冻结锁内按预定世代登记，不在有键接纳后降级为旧无键重启。无键或忙而未接纳走原路径。现有 hub 不装配此端口；已接纳路径不能越过尚未实现的准确 invoke 入场检查。

`bash drafts/20261215-colink5-watermark-admission.sh`：临时双库走实际 invoker，写进度后、尚未换世停机，或者真实换世已登记、新 invoke 尚未创建时停机；重开运行 `postInitDatabase`，各有且只有一条 `exact-resume:v1:["conv","otter","fixture-yield"]` pending，再跑扫描也不变。无键、误用首消息 ID、已有在途写而未接纳均为零候选。复跑脚本用 `SIGKILL` 和不同 PID 校验，测试归档使用假的合成输入、不调用模型。未验证消费者认领后的派发、首调或 `@`；不能上线。

## 第二段：真实启动消费精确自交棒（仅隔离启用）

隔离 `buildApp({ enableExactWatermarkRecovery: true })` 让水位接纳与已有恢复消费者共用 boot 纪元；默认关闭，生产入口未启用。真实 `createYieldEntry` 的发送者列为空，应以 `yield.invoke_id` 指向的已完成来源轮和目标列表判断自交棒。已有完成回执只复用预定新世；没回执则拿 Pi 冻结锁，再用保留登记，旧缓存先离池，恢复只生成机械档案。消费者核对原交棒、同一来源轮的原发言和原目标，只把 claim 交给首 hop，不委托给其他正在运行的 invoke。

`SendEntry.createInvoke` 在 SQLite 将所有权校验、实际 running invoke、精确项 `done` 以及该世代保留释放合成一个事务。`done` 在这里表示**派发入账**，不是模型成功；用户继续看实际 invoke 终态。无关 invoke 即使复用同一触发条目也无权结算。旧扫描仍按已有的 running invoke 语义运行，不重新消费已经结算的 exact 项。

### 设计取舍与机制边界

- **判定**：这是前段明确接纳机制的消费端，不增第二条扫描/调度路径。复用启动扫描、原 claim CAS、现有链引擎、原落库入口；不按时间猜测“最近的 invoke 已续上”。保留不因扫描或普通新消息而释放，避免把运行错配当成功。
- **预算四问**：① 水位后正等自交棒续跑的搭档和目标獭需要此保障；② 失败可见为界面看见换世却没有下一轮，或重复跑旧任务；③ claim 和释放只在精确账本内推进，注册前失败留待下次启动重认领，达原尝试上限的保留需人工核对，不能自动烧掉；④ 完成隔离验证并补齐 `@` 两窗与失败退场后，撤掉隔离选项；若 SDK 将来提供涵盖应用触发与世代派发的等价回执，才可退役本地保留，须有同窗证据再替换。
- **机制准入**：没有改变谁决定派工或放弃；CAS、原条目与落库原子性可机械验证，原文是否足以续办与上线风险仍是半机械＋异体审；可从精确键直接追到原交棒、目标世代、实际新 invoke 及失败终态。
- **未覆盖**：不处理 `@` 接纳、释放后的下一条唤醒、或另一个崩溃窗口（精确 invoke 已注册但尚未开始调用模型）。后者已进入既有 running invoke 的中断恢复边界，不宣称模型调用上的跨进程 exactly-once。本段默认关闭，不推送、不上线。

### 验收与复跑

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 已写进度未换世 / 已换世未登记 invoke | `bash drafts/20261215-colink5-watermark-dispatch.sh`（对话工作区） | 真实 SIGKILL 后，由新进程 `buildApp` 各派一个新 invoke 并到达一次假模型首调；首调的事务快照中原工作已 `done` 并绑定这条 running invoke；fake `speak`、`yield` 和收尾均在这一轮 |
| 无关 invoke / 再次启动 | 同一脚本插入更新的同触发无关 invoke，再冷重启 | 无关 invoke 不结算；二次启动无新 invoke、无模型调用、旧轮工具计数仍为 3，原预定 active 世代和 Pi reset 数量不变 |
| 历史负向对照 | 使用旧的、关停不消费的隔离实现 | 首调等待断言失败（0 而不是 1）；现版关停必须排空，改用顶部 drain 脚本验证 |

### 恢复的新轮在提交 Pi 输入前再次停机

仅对隔离水位精确轮，登记时在 invoke 元数据绑定原工作键；紧贴 `DurableSession.admitPrompt`、在调用 Pi submit 之前标记可能已投递。一旦启动发现旧轮仍 `running` 且没有这个标记，单事务把旧轮置 `failed`，核对仍是同一预定 active 世代和 Pi 绑定，重置原工作项为 `pending` 并恢复保留，不追加传统子队列。发生冲突则归为失败，既不覆盖新保留，也不猜新世。重领保留此前尝试次数。

对话工作区 `bash drafts/20261215-colink5-watermark-reenter.sh`：真实进程在恢复轮登记后、调用 Pi submit 前二次 SIGKILL；再次冷启动按同原键续到一次假模型首调，再冷启动零次；旧轮工具计数不变。应用标记与 Pi submit 是两次写，**标记后到 Pi 接收／模型首调之间的其他断点未证明**；标记不是 Pi 接纳凭据，已有标记的轮仍按原中断规则处理。未动生产默认开关。

真实 Web 接纳红例（`REPRO_MODE=web-mention-probe`）：在同獭保留存在时发 `@`，`SendEntry` 提交完成时 entry 已在库且目标正确，但精确工作项还不存在，首调为零。尚未实现 `@` 接纳、release 同事务 ready 和 commit 后唤醒；不能用记日志、只告知重试或把所有普通热态 `@` 强制改成新轮替代。

### Web `@`：按原消息和原目标恢复

隔离开关打开时，Web 用户条目、已校验附件关系、受同獭世代保留影响的逐目标恢复项一起提交。正在交接的同一只獭之外，其他目标仍走原路；保留若在消息提交之后、路由前出现，则路由复核并先事务补接纳。只认现行有效的会话、原目标及普通 Web 入口；不扩到房间、外部对话或飞书/微信直连链。恢复不重建消息，也不读取历史聊天猜测哪些消息待派。原 sender、条目顺序与附件按 ID 回读；精确派发落库前重核活跃目标、对话类型与保留状态。普通未被接纳的热态 `@` 保留 steer/followUp。

水位轮实际登记时，释放保留与把它阻挡的恢复项标为可派在同一事务；本进程在水位轮收尾后唤醒原消费者，漏掉唤醒则冷启动从同一队列接管。精确 invoke 绑定 claim 后结算，未提交 Pi 前的再停机可重认领同一项。为让真实附件到模型，按 SDK `UserInput` 类型把图片送成 content 数组，而非二次包装；文档附件仍按既有文本注入处理。没有新的派发器或扫描历史消息的后台任务。

`bash drafts/20261215-colink5-web-mention-dispatch.sh`：分别在真实 Web 发言入库但还未路由、释放已提交但尚未唤醒时停进程。冷启动派发原消息和图片一次，二次冷启动不再派发；旧工具计数不增。无凭据/无效附件走既有 HTTP 拒绝，逐目标 SQLite 事务回滚及路由对照（其他目标的 steer/followUp）分别覆盖。**Pi 已可能收到输入、模型尚未首调的窗口未验证。** 默认关闭，未推送/上线。

### 已释放、`invoke_start` 落库失败的补偿

主 invoke 已绑定且保留已释放，而展示用 `invoke_start` 写失败时，不再往模型派发。按原 claim 校验，在同一事务将这次未提交 Pi 的 invoke 和队列项标为失败，同时保留原绑定供追溯；随后唤醒同一消费者处理已就绪的 Web `@`。若失败收口也不可写，报告两个错误，不假报补偿成功；唤醒不依赖第二次写成功。回滚仍按首屏先排空，不删除保留或补写假完成记录。

复跑 `REPRO_MODE=review-start-write`：真实 SQLite 临时触发器只在保留已释放且 Web 待办已就绪后拒绝指定 `invoke_start`。旧实现首调为零并留下 running；修复后同进程 Web 首调恰一次，发起轮失败且没有假开始条目。

### 水位恢复：撤权后只补账，不派发

实际 invoke 入场事务重新核验目标仍是活跃成员、对话和目标均有效且仍处于支持的普通对话路径。撤权后没有新 invoke、开始记录、SSE 或模型输入；如新世已登记，则按原 claim 关闭旧恢复项，释放精确保留，同时标记被阻挡的 Web 目标可派。认领后尚未登记世代时，在原 Pi 会话锁和保留写门内只读查原键回执：无回执则保留原世并取消；已有精确回执，只补必要的应用世代记录，不再 reset、不交付原对话内容。跨库遇到无法验证的凭据保留待处理，不猜测或释放。其他对话/目标仍各自验权，不以这个水位项失权为由统一丢弃。

隔离复跑 `bash drafts/20261215-colink5-watermark-permission.sh`：入场事务前撤权（原独立探针）；Pi 未重置即撤权；Pi 已重置但应用未登记即撤权。后两组核对 Pi reset 零增量、选中正确世代，并验证另一对话仍获准的 Web 待派项到假模型一次。回滚仍需先停新接纳、排空并核对失败项；不直接删除保留。

Pi 的提交事务若按当次权限拒绝了 reset（尚未接纳该键），就在原世代写权内按原 token 关闭旧任务、释放保留并标记相关 Web 待派项可用。之后重新加入只授权后续消息，不会复活这次已被拒绝的任务。待 Pi 会话锁释放后唤醒原消费者；冷启动仍可接管。`bash drafts/20261215-colink5-reauthorization.sh` 用真实成员状态写入复现拒绝后立即重新加入，验证旧轮不入账、等待中的 Web `@` 和后来新发的 `@` 在同进程各到一次首调。
