---
id: F20261207tskfr
title: '让任务带着海獭跑：一间聊天室一个 Pi Harness'
summary: 把同一间聊天室的大獭、小獭放进同一个 Pi Durable Harness，各保留独立会话；在房间库里存下派活和工作进度，重启后能继续同一件活。
doc_type: feature
change_type: feature
capability_test: 'n/a: 本试点验证确定性的系统路由和持久化契约，不改变或评估模型行为'
created_at: '2026-12-07'
created_in_conversation: 82f71e1a-a8b0-4e0f-916e-5e219624483c
from: [F20261109pidrx, F20261116actlg, F20261117resum, F20261124memob, F20261203yldcl]
modules: [conversation, session, guard, web]
intent:
  problem: 现在海獭按獭开 Pi Harness，聊天室级派工由另一条链管理；已交棒和下一个可恢复工作未在同一个提交边界。
  expected_effect: 设计一个聊天室一个房间级 Harness、每只獭独立 Pi 会话和任务接续；普通使用、角色、审批和历史不被迁移意外改变。
  risk_note: 共用运行与存储必须证明工具隔离、单执行归属和可恢复投递；不自动切旧房，也不声明未测的崩溃恢复或性能。
  verify_by:
    type: behavior_check
---

# 让任务带着海獭跑：一间聊天室一个 Pi Harness

你在 `linky` 房请大獭核一份设计，大獭把两条证据交给 DS。新版中，大獭和 DS 在**同一个房间的 Pi Harness** 里工作，却各有自己的模型上下文。当页面显示「已交给 DS」，这个房间里就已经存好了让 DS 开始的工作。服务重启以后，系统接着做的是这件活，不是翻聊天猜要不要重新派一次。

**推荐终态：房间管运行边界，任务管工作进度，獭是执行者。** 一间聊天室一个 Harness、一份房间 Pi 库；每只獭各占一份 Pi Conversation，使用自己的模型、提示和权限。不是一房一个模型上下文，也不是一房一个常驻进程。

## 01 意图与现状：为什么重写

> 2026-12-07 20:26：「ok。你转变一下目标。现在来改造海獭系统；我觉得咱们的大小獭机制，是适合task > agent这种机制的，你先拉上ds一起来出一份改造方案」（`0a6c79e9-9521-4eba-955a-787436189fe7`）
>
> 2026-12-08 08:31：「等等，你们讨论的方案是什么啊，我想要的是一个海獭对话用一个pi harness，你们咋决策不变的？以及，你说的交棒异常场景我没理解你们要我决策什么，描述完整点」（`42ce502e-b181-45e9-ab9c-38bdf7e88844`）

前稿 v3.1 回答的是「保持每獭一个 Harness 时怎样保住接棒」，把一房一 Harness 当备选，未对题。原决策卡已打回 `M-6ab5a8f0`，不执行。修订把 **一房一 Harness** 设为约束；只比较该约束下谁保存派工，不重问方向。前稿 SHA-256 `1575e77a78947c5515aae36574108e26fce885c6214bae8cd2a87eb246c4b0f5` 在工作区留档，旧审视不等于本稿通过。

**原来的异常，从头走一遍。** 大獭提交「已交给 DS」，业务库记下消息和大獭本轮结束。下一跳先排在进程内存，之后才创建 DS 的运行记录。如果中枢在前者完成、后者尚未创建时停掉，聊天室的「已交给 DS」还在，但 DS 没有一条已经开始的运行让旧启动扫描找回。那条路径不会补出一个未创建过的接棒。这里没有让 chen 决定是否补派：它是新结构的验收断点。**置信度高：源码支持这个时序；尚未复现、也不是线上频率。**

| 核对对象 | 固定锚点 |
|---|---|
| 当前源码基线 | Otter Buddy `4533534cb804e55d3ff19eb41c87dfb24c5938da`，12/08 `ls-remote` 与工作副本一致；`package.json:59` 为 Pi Durable 1.7.0。 |
| 交棒与恢复 | `src/frameworks/db/conversation/sqlite-entry-repository.ts:173–186` 写交棒+收尾；`src/usecases/conversation/dispatch-chain-engine.ts:232–258` 接棒排内存；`src/bootstrap/database.ts:138–170` 恢复已存在的 running invoke。 |
| 现有 Pi 包装 | `src/frameworks/agent/pi-session-factory.ts:483–490,1645–1654` 按獭取库；`src/frameworks/agent/durable-session.ts:156–200,239–250,489–496` 单獭配置、根会话和冷开中止未完。 |
| 上游能力 | 本机 1.7.0 README `Concepts`、`More Conversations and Forks`；`dist/types.d.ts:361–366,420–431,961–969` 的 owner、会话与 Tx；`dist/harness/types.d.ts:868–876` 的会话事务内 `admit`。文档和代码证实 API 形状，不证明海獭的接线已跑通。 |

## 02 目标与边界

- **T1 同房共用底座，执行仍独立。** 在新结构中同一个房间只有一个有效的 Harness/存储所有者；大獭、小獭分别打开自己的 Pi 会话，并发不会互借上下文或工具权限。
- **T2 交得出去、接得回来。** 第一次回执说已派时就留下可恢复工作。可以从任务看负责谁、做了什么、原来向谁回报；合法换执行者不换任务或回报目标。再次开库不靠历史消息猜下一位。
- **T3 人仍决定人该决定的事。** 需要搭档答复就持久等待；普通收尾不是任务完成或搭档批准；错误需核实时界面能说明原因。命名身份、独立审视、合入与对外授权不变。

**非目标**：不改每条聊天输入的意义；不把所有会话合成一个 root；不同时运行两套路由处理同一房；不为原轮和未知副作用承诺任意重放或恰好一次；不在首期迁老房、上生产、接真实写入工具、自动召唤/改派或扩大外部受限权限。试点只在一间新隔离房；跨房和旧路测试另开隔离对照。真实旧房切换要验收保留历史并另批。

**未决**：房间激活/内存预算、跨会话提交的断点结果、逐獭工具路由实测；老执行 transcript 的保真迁移方式未证。未知不改变已确定的一房一 Harness 目标，也不视作允许丢弃历史。

## 03 目标架构：先认清哪一个「对话」

```text
海獭聊天室（业务房间 ID；人讲话、成员、授权）
└─ 该房间的一个 Pi Durable Harness（懒开；同一时间一名执行所有者）
   ├─ 大獭的 Pi Conversation：自己的历史/模型/工具
   ├─ DS 的 Pi Conversation：自己的历史/模型/工具
   ├─ 其他小獭的 Pi Conversation：各自独立
   └─ 该房的工作流 Task：派给谁，进行到哪，下一步是什么
```

**怎么定位一只獭。** 业务 ID/授权仍看房间成员和身份表。服务端用 `(roomId, otterId, generation)` 找房间库中已绑定的 Pi Conversation；`root()` 可留作不跑模型的内部工作流锚，不给任何普通小獭开 root 代替独立会话。会话平级建，不默认 `fork`；为已登记执行更换 generation 只切这一只獭的会话，不重开整房、不丢其他獭的状态。任务不拥有具名小獭的一生；任务取消只停自己登记的工作和执行，不删獭或清空它的历史。

**怎么保证真隔离。** 模型、提示和工具启用按 Pi 会话设置；注册表内工具实现可以共用，但现在的适配器把单獭配置封在对象里（`durable-session.ts:156–200,239–250`），不能只改数据库文件名。工具加载、发现、执行都通过服务端的房间/会话/尝试映射，并重验成员、角色、权限、设备及有效 generation；不信模型提供的 actor ID 或全局「当前海獭」。无绑定和过期绑定拒绝执行。要求同房不同角色、同獭跨房、外部受限三类负例，不能把共享 SQLite 当权限隔离。

**怎么开关房间。** 每房稳定库键，房间承载器对打开做同房合并和所有者登记；活跃进程重启、同房同库并发打开须有可核实的互斥，不靠 SQLite writer 串行替代谁可执行。同一 Harness 内允许不同会话并行推理，写入仍由其事务提交。闲房只在没有执行、待启动工作或需要当前进程处理的投影时才收拢；等待外部答复的记录保留，可信输入/恢复入口会打开同库。重新打开先装权限绑定与任务定义再恢复，经待办/副作用政策检查；不能把试验中的 `resume()` 用到旧单獭库。

## 04 派活到回报：谁说了算

推荐 **A：房间 Pi 库是新房的派工与结果权威**。业务库仍是用户消息、房间成员、权限、审批和外部效果的权威；给用户看的派工/结束/进度是 Pi 事件的幂等时间线投影。对新房，旧 `yield` 不独立启动目标；保留的业务 invoke 证据有持久的新模式标记，旧启动的置失败、入队、认领三关都不能把它当旧运行接管。两库不同事务：业务库先持久登记房间，Pi 结算事务内同笔落「有效结果 + 待发记录」，投影方按源端待发记录只读对账——靠源端待发记录给先后，不靠双写假装恰好一次。

### 4.1 一条路径贯穿：已派 → 等待 → 认领 → 开跑 → 结算 → 回报

| 阶段 | 唯一事实来源 | 有权推进的人 | 事务内先后 | 重启重读什么 |
|---|---|---|---|---|
| 已派 | 房间 Pi 同一笔 commit 落的「派工 Entry + 工作流 Task（state=assigned、assignee、回报接收者）+ 接棒待办」 | 派工獭（经业务鉴权） | 业务鉴权 → Pi commit 三样 → 确认 → 才发「已派」投影 | 工作流 Task（assigned）。**没收到回执 ≠ 没保存**：用稳定派工键查 Pi 权威记录，查到就续办原任务；只在当前唯一写所有者下确认不存在，才准用原键重试 |
| 等待 | 工作流 Task.state=waiting_person + 业务库「等待记录」（锚点+等谁） | 系统/派工獭（任务边界写） | 任务边界记等待+锚点 → 业务投影 | task.state 的等待锚点（不靠 matter 存在性当证据） |
| 认领 | 工作流 Task + 尝试凭据（attemptId） | 执行獭（房间所有者开闸后） | 查持有者/目标权限 → 同一次 Pi commit 内：正式占槽 + 稳定认领键 + 目标会话 `admit`（首写前）+ submissionId 一起成立 | attemptId + submissionId（断在提交前都没有；提交后按键重读配对，有 submissionId 跟已有提交走，不重送） |
| 开跑 | SDK 内建 Generation（`owned by conversation`）+ 尝试凭据 | SDK 调度（开闸后首次 admit 触发） | 房间开闸 → 会话闸 admit → startRun → Generation | Generation 状态 + `restarts`（restarts=跑过证据，非效果凭据） |
| 结算 | 工作流 Task.state（业务状态机），**不是** Generation 的 settle 态 | 执行獭（经业务状态机判定） | **整次 Run 结束且无带原输入的下一代** → 业务读结果判定 → task.state 推进 | task.state + 已持久 attemptId/submissionId（认业务；释放/结算看整次 Run 结束，不看某一代 Generation settle。**执行已结束、业务未结算时**用 submissionId 精确只读已结提交判定自然终结证据——不靠 `inspect` 列 `done` 提交、不重 admit、不 `wait`，见 4.4 结算证据） |
| 回报 | 工作流 Task + 结果 Entry（结算事务内同笔写「有效结果 + 待发记录」） | 执行獭 | 结算事务写结果+待发记录 → 按稳定结果 ID 对账 → 幂等投影 → 确认游标 | 结果锚 + 源端待发记录（按稳定结果 ID 对账） |

六阶段的先后不可跳：认领必在开跑前、结算必在回报前；「等待」是「已派」后合法停点，不是「认领」的替代。换人是「认领」阶段换 attemptId，不换 task、不换回报接收者。

**冷房发现（没人先进房也要有人接）**：服务重启后，**业务目录宿主的恢复扫描器**是发现游标的**唯一写者**，各房间执行 owner 才是认领、写 Pi、唤醒的**唯一权威**。扫描器用**业务房间目录**（每房首笔写前就登记库路径＋代际＋是否退役，各房间代际在可写前已有**不可变递增登记序号**）＋**源端只读待办索引**做限量补扫；它对 Pi 库严格只读，只在**业务库的房间目录恢复进度记录**里写自己的 `(扫描轮次/所有权版本, 已读目录键, 本轮上界)`，不改 Pi、不改任务/尝试状态、不发执行凭证、不写结果投影确认。一次扫描在固定上界内按序号取有限页、片尾继续，**读完每项（含无任务、读取失败）都推进发现位置**；读取失败记待重查、保留在周期扫描，任何一项不无限阻塞整页（预算后记失败并继续）；到上界后从头下一轮并重取上界，restart 从保存进度继续、不把一轮扫完当作以后不用扫。命中只给**现任 owner**（未开冷房走现有唯一 owner 获取入口）发带房＋代际的恢复提示，owner 重新查权威状态和闸门才认领/补结算；提示丢失、扫描进度先写就崩，任务仍在房库、下轮重看，不把游标当已领取，重复提示不派第二份。多宿主时业务库单扫描器持有者 / CAS 版本围栏保证旧扫描实例不覆盖进度，**不需要空房被打开才可推进**。它和 4.4 的结果投影补显示分工：这里推进的是「还没人认领/还没结算」的**发现位置**，4.4 推进的是「结果已存、只差投影显示」的**结果确认游标**——两者不是同一账，发现位置往前走，结果确认游标仍不跳任何未处置结果。

### 4.2 房间开闸（旧轮不误跑，房级）

房间重开或换执行所有者，**默认关闸**。**按能力关闸，不按接口点名**：可写 `Harness`/`Conversation`/`Submission` 句柄只存在于**现任房间执行所有者**的适配层内；关闭期间其他代码路径根本拿不到这些句柄，任何可能唤醒 SDK 的调用（`admit`/`submit`、`submission.wait`、`signal`、`waitForTask`、`waitForIdle`、`Conversation.abort`、`Conversation.compact`、`reset`、显式 `Harness.resume`/`wake`、迟到的旧所有者回调）都默认不通——不靠枚举清单挡，靠「关闸期间不发放可写句柄」挡住清单外的漏网入口（`compact` 在提交压缩前就 `resume`，`PD/harness/harness.js:48-51`；显式 `resume`/`wake` 是公开入口，`harness.js:182-189`；`reset` 走 submit，`harness.js:55-59`）。关闭期间只允许有静态依据的**不唤醒动作**：`inspect`、`status`、`abortTask`、`abortSubmission`（`harness.js:216` 直接 `#tasks.abort`，无 resume）。**排他的宿主所有权与版本围栏由海獭提供**，SDK 只串行一个 Session 的提交、不替宿主排除第二个执行所有者（`PD/types.d.ts:1162-1168`）。

闸的状态机 `closed → checking → open`，由**当前执行所有者**单点推进。**排他前提**：同一 store 同一时刻只一个可写 Session（SingleSession），执行所有者就是唯一写者；**失去所有权（进程崩溃或换所有者）立即回 `closed`**，不延用上一任的清单。读写之间若**不能证明清单仍有效**（所有权变化、库被别的 Session 打开过），就关闸重列，不据此放行。

1. **closed**：重开/换所有者进入，所有 resume 入口被拦。
2. **checking**：用 `Harness.open(..., { readOnly: true })` 读（SDK 已保证只读不写、拒绝 resume，`PD/harness/types.d.ts:777-784`），`inspect` 列 live 任务（含 Generation）与未结 submission；业务侧用「conversationId↔otter↔尝试」映射 join 出每个 Generation 的归属与效果已知/未知。**只读阶段不回拨、不增 `restarts`**：readOnly open 里 `running` 保持 committed 原状态（`PD/harness/scheduler.js:230-232` 读到只读即 `continue`）；回拨 `running`→`pending`、`restarts+1` 是下一步「圈住」的**可写 open** 才发生（`scheduler.js:245-265`）。`restarts` 只能说明写过盘、不能推知外部效果。
3. **圈住**：切可写 `open`（此时回拨 running→pending、调度仍未启用，`PD/harness/scheduler.js:245-289`），对「效果未知」的 Generation 逐个 `abortTask`（只落 abort mark，不 resume、不立即 terminal，`PD/harness/scheduler.js:406-438`）；归属不明的同样 mark 并留「归属待核实」。**`abandonOnRestart` 不能事后补**（创建时不可变，`PD/types.d.ts:700-701`）。
4. **open**：完成圈住后，才发生第一笔 resume 入口（通常是某只獭 admit）。被 mark 的 Generation 在 run-mode progress 前查 `abortRequested` 走 abort 分支，不再产生模型请求/工具调用。

**三条时序写死**：① **标一半又停**（检查/标记中途崩溃）→ 重开回 `closed`，从头检查，不沿用上次半份放行清单；② **旁路唤醒**（检查期间任何入口试图 `compact`/`resume`/`submit`/`wait`/迟到旧所有者回调）→ 可写句柄不在这些路径手里，closed/checking 时拿不到句柄、天然不通，不触达 SDK；③ **清理回执**：`marked` 非 terminal，须等 Generation settle 到 terminal 才算清理完；且 yield 阶段中止会把 inputs 结成假 `done`（`PD/harness/generation.js:327-332`）——清理≠继续跑≠正式回报，业务侧只认自己状态机。**标记只拦正常生成和工具执行；清理（abort）可能另有取消调用**（`PD/harness/generation.js:305-309,461-469`、`PD/harness/tool.js:185-190`），须按**清理身份核权限并单独记账**，不得当正式回报。

**1.7.0 做不到（A/B 共同，非 SDK 已证无解）**：无「暂停任务等核实」接口，只能 mark+等 terminal 或创建时 `abandonOnRestart`；`inspect` 不按业务凭证过滤，归属判定必须业务侧 join；yield 假 done 是 SDK 行为。这三条靠海獭侧闸 + 状态机覆盖，不靠 SDK 提供。

### 4.3 会话提交闸（普通不混正式，獭级）

同一 conversation 的普通追问与正式任务输入，**共用一个海獭侧提交闸**，分 `ordinary` / `formal` 两种占槽：

- **普通 Run（`ordinary`）**：只准同类的普通 `steer`/`followUp` 进 SDK，**保留现有「本轮追问」体验**——追问由 SDK 追加/合批进本轮（`PD/harness/generation.js:1050-1063`、`PD/harness/inbox.js:35-46`），conversation 忙时普通输入走 SDK 的原生 steering 排队，与现状一致。
- **正式任务（`formal`）**：只在 conversation 空闲且无残留（无 active Run、无排队 input）时，**在同一次 Pi commit 内**完成「正式占槽 + 稳定认领键 + `admit`（首写前）+ submissionId」——**没有「已占槽、Pi 还没收到」的持久中间态**：断在提交前，占槽与 admit 都没有；提交后按键重读配对。期间普通输入留在海獭侧持久队列，不碰 Pi inbox、不进正式 Run。释放不看某一代 Generation settle，看**整次 Run 结束且无带原输入的下一代**（SDK 会在同笔提交里让本代终结、把带原输入的 Run 交给下一代，`PD/harness/generation.js:1050-1066,1093-1096`）。
- **反向同理**：`formal` 占槽期间普通输入在队列等；`ordinary` 占槽期间正式任务也在队列等，不 claim 不 submit。
- **撤销与认领竞争同一持久状态**：认领键（attemptId）与撤销都对**同一个持久状态**（工作流 Task 的 attempt + submissionId）原子迁移，**不允许「认领说成功、撤销也说成功」两份并存**——断在 commit 前认领未成立，commit 后按键重读、撤销与认领竞争同一记录。入 Pi 后撤销走 `submission.abort` 三态（`PD/harness/submissions.js:103-116`）：`queued` 回 `aborted`（真撤销）、`placed` 回 `already_placed`（**执行照跑、不是取消成功**，业务侧记「作废」+ 迟到回报围栏挡结果）、`settled` 回 `settled`。逻辑作废≠执行已停。
- **不同獭并行**：闸按 conversation（=按獭）隔离，A 獭的闸不阻塞 B 獭。

### 4.4 结果回报只认一处

**唯一结果源 = 房间 Pi 库**：Pi 在**结算事务内**写「有效结果 + 可只读枚举的待发记录」，结果与待发记录同一笔落库，不存在「结果写了、待发记录没写」的断点；业务侧不再另设独立的结果/销账权威。

- **房间登记先提交**：业务库先持久登记该房间库（房间注册表：库路径 + 代际 + 是否退役），这是「发现要扫哪些房」的入口，不含逐尝试的销账状态。
- **只读直到文件层**：冷房投影读器用明确只读打开链路——`ReadonlySqliteDatabase(new Database(file, { readonly: true, fileMustExist: true }))`（参照既有只读入口 `src/frameworks/agent/durable-slice-source.ts:145`），**不调用会迁表的默认 `openNodeSqliteStorage`**（正常路径进 `CREATE`/`INSERT` 迁移，`durable-session.ts:156-160`、`PD/storage/sqlite/storage.js:68-73`、`chord/dist/sqlite/migrations.js:11-17`）。文件缺失、版本不符或读失败 → 留待补，不建库、不迁库。新待发记录如何从这条只读链读出仍要写清，不凭 `readOnly` 类比说已支持。
- **发现入口**：从登记表查所有**尚未退役的代际** → 按只读链枚举源端待发记录（订阅不补发无 observer 的旧提交，`PD/types.d.ts:1141-1158`）。
- **投影顺序**：读待发记录 → 幂等写时间线（按稳定结果 ID 去重）→ 确认（推进确认游标）。**每次正式回报按稳定结果 ID 对账，改派核当前 attempt**——不沿用旧尝试的确认。
- **两个断点**：① 待发记录已写、时间线未投影 → 枚举到源端待发记录、补显示一次；② 时间线已写、确认未落 → 幂等重写 + 推游标。都不二次派工、不为读账唤醒执行。正文、例子、验收都不称「两库同一笔」。
- **退役清回报账**：退役前先**停止产新** + 确定**最后一个合法待发位置** + 业务侧**连续确认覆盖到它**才可退出扫描；未确认的代际继续可扫描、旧尝试明确处置、游标不越过无处置记录。**「待发已处理」是退役前置**，不是「任务已终结」就能退役。

- **结算证据（执行已结束、业务未结算的恢复边）**：Run 已终结、submission 已 settle `done`+`answer` 并存好答案，但业务结算事务（task.state 终态 + 结果 entry + 待发记录）尚未提交就崩溃——重启后 `inspect` 只列 live 任务与 `queued`/`placed` 提交、**排除了已 `done` 的提交**（`PD/harness/harness.js:201-206`），工作流 Task 停在「认领/执行中」，也没有待发记录可补。**不发明第二个凭据写入者**，直接以 SDK 执行时已落下的**自然终结证据**为凭据，正常收尾和重启收尾走**同一条结算合同**：
  - **结算合同（唯一入口）**：经服务端已鉴权的正式回报入口，只认 `attemptId` 的现任执行所有者，稳定键 `(roomEpoch, attemptId, submissionId)`；证据成立才同笔写 task.state 终态 + 结果 entry + 待发记录。
  - **精确只读提交（单选 `Storage.submission`）**：用 `Storage.submission(submissionId, ctx)`（`types.d.ts:1229`，读已有库的原始 `SubmissionRecord`）或在现有事务内 `Tx.submission(id)`（`types.d.ts:957`）——**不用** `Session.submission(id)`（`harness/types.d.ts:944` 返回 Submission 活句柄，不是原始记录，也不等它的 `wait`）。按判别联合分支：`queued`（admitted 未进 transcript）→ 按待认领重开；`placed`（owned by active run，`entry` 有 `answer` 无）→ 移交 4.2 旧轮隔离；`done`（`answer` 在）→ 进「自然终结证据」核对；`unanswered`（terminal 无 answer，`reason` 在）→ 证据遗失记待核；`undefined`（查不到）→ 提交不存在/键错，记待核不启动执行。**无法只读或关联失败一律不启动执行**。
  - **自然终结证据（SDK 已落，不另写）**：`done.answer` 必须**唯一对上**「同一房间库、同一目标 Conversation」的一条 `kind="pi.generation"`、`state.status="terminal"`、`outcome.status="completed"` 且 `outcome.result.entryId == submission.answer` 的 Generation（`generation.js:23-25,748-775,878-892`、`live.js:68-79`、`types.d.ts:597-613,807-815`）。用 `Storage.scanTasks({conversationId, kind:"pi.generation", status:"terminal"}, limit, cursor)` 或同库事务等价读法找结果入口，**不靠首代 telemetry `submissionIds`**；按版本/有界分段和游标读，证据保持到业务结算。为什么不能取 raw `done` 或首代 `completed`：`abort` 的 yield 分支也把 submission 结成同形状 `done`+`answer`，但 Generation 落 `outcome.status="aborted"`（`generation.js:327-332`）；自然交下一代时，先前 `completed` 只带此前 answer、并未 settle 原 submission（`generation.js:762-770,1093-1096`）；Generation 仍 `completing` 不算终结（`scheduler.js:2355-2366`）。**唯一绑定失败 → 失败关闭（fail-closed）**：记待核/无正式回报，不自动重跑；没有扫完不当作「没证据」。
  - **结算判定（三件套）**：① `attemptId` 仍是当前有效尝试（业务侧 attempt 状态，未作废/失权/换人）；② 该 attempt 绑定的是**已授权目标 Conversation**（正式占槽上被承认的会话内结果——取与 `answer` 绑定的已保存正式回答，不拿普通回复或模型自称身份当凭据）；③ 唯一对上自然终结证据（`outcome.result.entryId == submission.answer`）。全过 → 同一条结算合同同笔写结果；任一不过 → 分型处分。
  - **作废围栏与分型处分**：清理路径（换人/撤销/abort）在 abort **之前**先按稳定键写「作废」标记（海獭应用级已有），恢复时看到「已标记清理/撤销」→ 即使有自然 evidence 也走已撤分支。三件套全过 → 同笔写结果；无自然终结或对不上 → 记待核/无正式回报、不自动重跑、可查为何停住；被撤换/有清理 → 标已撤/作废走迟到回报围栏；证据缺失 → 记待核。**没有一条永远停在「执行中」**。迟到通知/重复扫/回执丢失只按原结果 ID 核对原结果，不重写不同结果、不二次派工。

  恢复的成功条件与 Kimi 反例一致：**哪怕 SDK 原答案与自然 outcome 都已落、海獭任何回调都尚未跑就崩，重启仍能凭这份自然终结证据补成结算**——证据是 SDK 执行时自然写的，不依赖海獭回调。`SubmissionNotify` 留作之后优化，不是这轮必须新增的推进权威。此边不加第二套业务执行权威：工作流 Task 仍是唯一权威，`submissionId` + 自然 outcome 只是执行侧证据。

### 4.5 房间持有已接受的活

工作流 Task 的 SDK owner 绑**房间级工作流锚**（root 或专用锚会话，不给普通小獭），显式 `background: true`。这样派工獭停自己一轮（abort 自己的 conversation）不 cascade 中止任务（`background` 排除在 conversation abort/cascade 外，`PD/types.d.ts:396-404`、`PD/harness/scheduler.js:456-495`）——**任务比执行者长寿**。代价：`background` 也被普通 `waitForIdle` 跳过，所以 **SDK 见 idle ≠ 排空**；房间可带记录休眠，排空/退役判据仍是按任务权威查静止/结算，退役前另查终态 + 挡迟到回报。会话、提示、工具权限各獭独立，不把决策让给 SDK。

### 4.6 接口责任（标清谁保证）

| 接口 | 责任 |
|---|---|
| SDK 已有 | `readOnly`（**Harness 层**不写不 resume，`types.d.ts:777-784`，**不含文件层只读**）、`abortTask`（mark）、`abandonOnRestart`（创建时）、`inspect`（只读）、`createTask`/`createConversation`/`scanConversations`、`Conversation.configure`、`submission.abort`（三态）、`whenBusy:"reject"` |
| 海獭需实现 | 房间闸（**按能力关闸**：可写句柄只在现任所有者适配层内 + 宿主所有权围栏/版本围栏 + 失去所有权即关闸）、会话提交闸（占槽与 admit 同笔、释放看整次 Run 结束、撤销认领同持久状态）、业务状态机（与 Generation settle 分离）、房间注册表 + 目录恢复进度记录（**发现游标唯一写者=目录扫描器**，业务库进度记录 + 单扫描器持有者/CAS 版本围栏）、源端待发记录**文件层只读**枚举 + 退役清账、迟到回报围栏、身份→conversation 映射、归属 join |
| 当前未知 | `abortTask` 在未 resume 态是否确不触发调度（静态判断未实测）；`inspect` 能否看到回拨后的 Generation（实现未逐行核对）；从 `durable-slice-source.ts:145` 只读链读**新待发记录**的具体方式（未写、需落地） |

### 4.7 拿 DS 走一遍

大獭派「核一份设计」给 DS：① **已派**——大獭经鉴权，Pi commit 落派工 Entry + 工作流 Task（assigned、assignee=DS、回报=大獭）+ 接棒待办，确认后发「已交给 DS」；业务库此前已登记房间库。② **已写盘、返回前崩溃**——Pi commit 已落、回执未返回，重开进 `closed`，用稳定派工键查 Pi 权威记录：查到 task=assigned → 续办原任务，**不重派**（只在当前唯一写所有者下确认不存在，才准用原键重试）。若这步后、DS 认领前崩——readOnly 读到 task=assigned（无人认领、无 Generation 遗留），开闸后 DS 从「认领」继续，不漏。③ **认领**——DS 经房间所有者开闸，会话闸占槽，admit 单 input，同笔记 attemptId+submissionId。④ **开跑**——首次 admit 触发 resume，DS 的 Generation 跑。⑤ 中途崩——重启进 `closed`，readOnly 列 DS 的 Generation（running **保持 committed 不回拨、不增 restarts**）；切可写 open 才回拨 running→pending、restarts=1，若效果未知 → abortTask mark → 开闸；另一只獭接新活时，被 mark 的 DS 旧轮走 abort 分支，零新增正常生成/正常工具执行/正式回报，取消清理另计。⑥ **执行已结束、结算前崩**——DS 的 Run 已终结、submission settle `done`＋答案 entry 已存，但 task.state 停在执行中、还没有待发记录；重启后 `inspect` 不列 `done` 提交、任务卡住——用已持久 `submissionId` 精确只读该提交（`Storage.submission`），判三件套：attempt 有效＋已授权目标 Conversation＋自然终结证据唯一对上（`outcome.result.entryId == submission.answer`）；全过 → 同笔补写 task.state 终态＋结果＋待发记录；被撤换/有清理 → 标已撤走迟到围栏；无自然终结/对不上 → 标待核。**没有一条永远停在执行中**。⑦ **结算+回报**（正常收尾与⑥的重启补账是同一套逻辑）——DS 产出结果，业务状态机判定完成，task.state 推进（不是看 Generation 的 done）；结算事务内写结果+待发记录，按稳定结果 ID 对账，幂等投影到时间线，确认游标推进，回到大獭一次。

### 4.8 对照 #1578 反例（静态推演，未实跑）

| #1578 反例 | 为何不再成立 |
|---|---|
| 旧轮不误跑：旁路 `compact`/`resume`/迟到回调抢先唤醒、标一半又停 | **按能力关闸**：可写句柄只在现任所有者适配层内，closed/checking 期间旁路拿不到句柄、天然不通。标一半崩→重开回 closed 重查，不沿用半份清单 |
| 普通与正式混：正式 Run 开在前、普通 steer 随后被 push 进当前 Run | 提交闸 `formal` 占槽期间普通输入留在持久队列、不碰 Pi inbox，进不了正式 Run；`ordinary` 占槽才走 SDK steering 追加，保留追问体验 |
| 补投影：结果写了没人进房、改派换尝试归属 | 源端待发记录由 Pi 结算事务写、与结果同笔，无「结果写了待发记录没写」断点；发现靠房间登记表枚举未退役代际 + 只读直到文件层（不迁表）；改派核当前 attempt 的稳定结果 ID，不沿用旧确认 |
| owner 回归：工作流归房间锚 + background 被删 | 4.5 恢复显式约束；SDK idle≠排空、退役前查终态挡迟到回报 |

| 记录及消费方 | 边界 |
|---|---|
| 业务库房间与版本化成员/角色、可信用户输入、批准和动作回执；身份/批准守卫读取 | 人有权做什么，不用模型 transcript 推断。业务输入进 Pi 用稳定来源 ID 重放，重复/撤权需可证伪；不同时写两份授权。 |
| 房间 Pi 会话绑定、持久 Task 及其检查点；房间承载器、调度/权限适配器读 | 接单/重启/回报只从同一任务推进。任务 key、步骤版本、尝试凭据、接棒提交 ID、原请求与结果锚供审计；支持查「暂停/等人/已回到谁」，不把 UI 的 invoke 投影当第二写者。 |
| 房间投影游标与幂等键；时间线适配器读取 | Pi 出站提交后按来源 ID 补发；接受、启动、回复送达及批准分开显示。回执没送达不代表不存在，可靠查询可辨，投影过期不自动重跑。 |

## 05 切换：先新房，后存量，始终按房间整体

隔离试点从建房就绑定新承载器和一份房间库。现有房间照旧，停新入口不撤销已接任务；先让已接任务结束或显式保留等待，再切出或停该房。持久模式标识和同房所有者围栏使双路不能同时接新活；旧二进制/旧队列不得误消费已交付但末轮未终结的执行。

**不能每只獭换世时各搬一点。** 存量房须等写入、在途任务、副作用和回报可核实地停稳，在隔离副本验证历史、会话关联、后续可用上下文、权限及恢复。旧业务时间线和 Pi 库保留可读；旧 transcripts 不自动删除或忽略。是否可保真导入尚未核实，不能直接把旧库用 SQL 拼成新库（还要处理引用与 session 身份）。验证失败就留在旧模式，不能伪称这间房已迁完。切换控制点、不可逆事项、冷停窗口和数据保留另呈搭档，不在本稿批准范围。

**按房停写不等于按獭停写。** 旧库按 `otterId` 不按房分（`pi-session-factory.ts:483-490` 的 `durableFile` 产 `${otterId}.sqlite`），session 按 otterId 复用、只切 cwd 不换 transcript（`pi-session-factory.ts:1093-1124`），成员表只要求 `(conversation_id, otter_id)` 唯一（`schema.ts:599-610`）。因此 A 房排空不能证明同獭在 B 房不再写同一旧 transcript。保真判据改为：该獭在**所有房**都停写、其 otter 级旧 transcript 冻结只读后，才构成迁移证据；切换只建「(roomId, otterId, generation) → 新 conversation」，不延用 otter 级路径。不能证明历史和模型上下文只属于 A，就不切 A，不打断 B，不用整份旧 transcript 填新房。

**SDK idle ≠ 排空。** SDK 显示 idle 时，房间锚可能仍持未结的后台工作流 Task（`background` 任务被普通 `waitForIdle`/abort 跳过，`PD/types.d.ts:396-404`、`PD/harness/scheduler.js:456-495`）。房间可按规则带记录休眠，但不得据此宣告「排空」或退役；排空判据仍是按任务权威查静止/结算，不拿 SDK idle 作证。显式取消后仍要另查任务终态、挡迟到回报。

推广/回退同一条规则：再次开放旧版前，验证新任务和等待已按权威结算、没有旧启动会捡走的 invoke 或恢复行、同时核查格式兼容；若无法证明，停在当前模式只读核实。保留事实记录，不靠恢复接受任务以前的快照制造「已排空」。

## 06 取舍、风险与反证

| 候选（两者都一房一 Harness） | 理由与限制 |
|---|---|
| **A. Pi 管工作流，业务库管权限和投影（推荐试验）** | 能在保存派工的同一笔提交留下可恢复下一步，且能让任务绑定 Pi 提交与检查点。最大的未知是海獭的权限适配和旧恢复能否被隔离；另需验跨会话 admission/检查点写入是否确实原子。 |
| **B. 业务库事务管派工，同房 Pi 只执行** | 同样保住房间结构；业务库可以原子记接受和下一步，后续 Pi 通过带稳定键的交接来运行，且审批归属直接。代价是业务派工与 Pi 开跑分开，必须在每次断点证明不重复入 Pi、不重做未知效果；没有把现有 per-otter 布局当回退目标。 |

推荐 A 首先因为同一份权威负责接收与恢复，不会把「界面有回复」误当「下一位已启动」；对应根因是缺持久接棒，而房间共用存储让下一步可绑定到同一工作。用户不用反复补派/说明上下文，维护不留两套调度。**方案置信度中**：依据 Pi 1.7 声明和静态现状，尚无海獭接线和故障结果。如果 A 的原子事务/权限链证明不成立，而 B 在**同一个房间级承载器**下也通过同标验收，就重比边界。B 的「同标验收」必须含 §4.2-4.5 的完整等价协议（房间闸、会话提交闸、结果只认一处、房间持有已接受的活），不能只换结果权威、不留断点协议。若瓶颈是房间 Pi 的共用写路径，两案都会遇到，不能靠 B 逃掉；先测是通用房间负载还是 A 的额外操作，再报告能力上限和替代方案。拒绝仅把文件换到房间、仍把派工安全寄托在内存；也拒绝扩大人类审批的代办权。

作用范围：预计触及 `src/frameworks/agent/{durable-session,pi-session-factory}.ts`、`src/interface-adapters/agent-runtime/{agent-invoker.ts,tools/tool-factory.ts}`、房间派工/旧恢复、时间线投影。现文档只一份，不动守卫、hook、主目录、环境或生产；实现会变更共享路径，影响和兼容性不能按文档算。默认路由切换属不兼容变更，正式实现/上线须另审与批准。

## 07 机制预算、决策归属与零基重推

**净新增**：房间级承载生命周期、任务状态、房间所有者/合法性检查、可靠投影及灰度分流。设计和实现按重对抗门，不以 PD 支持 API 代替应用可用性。

**机制预算四问：**

① 谁需要：chen 可看工作是否已接，派工獭能在重启后确认去向，新执行者拿到原目标；随口聊天不用建跨獭任务。

② 失败后果：界面显示已派但无人接，或者两条调度链重复做，换人遗失结果、权限串台；现有发生频率未知。把模型上下文共享给错人属于失败，不是正常取舍。

③ 后续机制：房间单 owner、可验证待办与阻塞、失唤醒补投影、动作 unknown 停止、阶段/身份版本保护；发现越权/双跑停止当房，回到静止库和批准事实核对。

④ 退役条件：新房模式经过同标试验且旧房均按批准迁完/归档，旧派工路径无任务或恢复行才能删；若 Pi 原生将稳定任务与 UI 投影融合，先验证同一权限/故障矩阵，排空后再移除自有部分。未证的机制先留在隔离分支，不作为永久承诺。

**R8.5 准入三问：**

① 决策者不变：人决定产品、审批和风险；有权的派工者指定人选；Pi 只恢复已授权工作，不自动替人筛选、验收或排序。② 依同库事务、唯一键、模式和尝试围栏、身份验证守住硬事实；证据够不够仍人/独立审视判断，半机械+异体审。③ 深潜降成本：从聊天室一条派工点到原任务、源证据、执行者变更、批准与回报，不手工拼多个 transcript。未命中替代人类巡检/评审/抽查的 P0 负面清单。

**零基选择**：留下聊天室、独立獭身份、权限与人类审批、可追溯执行事实；用房间级运行和任务边界替代「每獭一库 + 内存接棒」；留下旧路径只为隔离兼容，排空按房退役，不永久保留双调度。当前修订待新的独立审视，旧 v3.1 结论不移用。

## 08 最小验收与停线（计划，未执行）

1. **两份独立会话同库，关开还在。** 一间新测试房创建大獭、DS，配置不同模型/工具，以固定夹具并发推进；核 token/会话、执行者绑定、同一房只有一个 Harness 执行所有者；停一只獭的一次执行不误关整房。
2. **按两个提交点断进程。** 先复现旧「已交棒、DS 未启动」时序，再对新房在接受任务和 admit 的提交前后各停进程、故意丢投影通知。直接读 SQLite 检查 Entry、Task 和接棒提交 ID 有/无符合事务规定；重开不做半写，不漏接或重复**正式领取**。测试同房守卫及 `admit` 合法排序；不宣称模型/外部效果任意恰好一次。
3. **平行房并发和权限负例。** 启两个模型循环（假模型）并重复投递；同房资格不是改派权，跨房消息不能读工具结果，受限配置看不见高权限工具。中途撤权、暂停、策略阻断、自重启、报进度无结果、等待用户投影丢失，均不得越权续跑。合法改派仍归一个任务；大獭重启后可查原去向与唯一回报。
4. **老房隔离和降级。** 旧房继续老路，新房只走新路；断在已有回报但接收轮未结束、待办未排空或投影尚未到达时，拒绝降级。等静止后在独立副本验证转回不会重复派，历史仍可查。暂不动真实旧库。
5. **执行边界反例（#1543 补）。** ① 恢复串跑：DS 执行已开始、退出原因与效果未落账时重启，同房另一只獭正常接活——新活能跑，DS 旧执行的正常模型请求/正常工具执行/正式回报均为零，取消清理调用另计可追，原任务仍可查为何停住（测「旧轮不处于可 resume 状态」，不测「有没有再 admit」）。② 排队合批：DS 忙时普通追问 + 正式派工同刻等待，先验二者各自凭据与结果归属，再撤正式派工——普通追问不被取消、普通回合不能提交任务回报。③ 任务长寿：派工刚提交、DS 未领，源獭单独停止执行——原任务仍只有一份、仍可接。④ 投影待补：断在结果已结、业务投影未写，重启后无人先进房——待补队列仍能找到、同一结果只显示一次、不重新派工。⑤ 老房隔离：同獭在两个旧房、A 申请切换、B 仍在运行——A 的历史/模型上下文不混入 B 夹具、不打断 B；证据不全不把 A 标已迁。
6. **断点协议反例（v4.2 补）。** ① 旧轮不误跑：DS 执行在 yield 前被中止、inputs 被 SDK settle `done`，重启后同房另一只獭接新活——旧轮零新增正常生成/正常工具执行、取消清理调用另计，业务侧不把这个 `done` 当业务完成、任务仍可查「为何停住」；`restarts` 可读但不等于「没跑过」也不等于外部效果凭据。② 撤销分级：正式派工 `queued`（未入 Run）撤销回 `aborted`（真撤销）；`placed`（已入 Run）撤销回 `already_placed`，执行照跑但业务侧标作废、迟到回报被围栏挡下、不正式回报。③ 分通道提交：正式任务 input 只在目标 conversation 空闲且无残留时以 `whenBusy:"reject"` 单独 admit，与同刻普通追问不在同一 Run。④ 投影两断点：断在「Pi 结果+待发记录已存、业务投影未写」→ 枚举源端待发记录补显示一次；断在「投影已写、确认未落」→ 幂等重写 + 推游标、不二次派工、不为读账唤醒执行。
7. **两个闸与结果只认一处（主协议重写补，v4.5 收口）。** ① 房间闸（按能力关闸）：两条未知旧轮只标一条即停、重启让另一路径请求 `compact`/`resume`/迟到旧所有者回调抢先——它不得提前启动（可写句柄不在这些路径手里）；核完后另一獭确实开工，旧轮零新增生成/零正常工具执行/零正式回报，清理回执单独计数（abort 可能调模型或工具的取消接口）。② 会话闸（占槽与 admit 同笔）：正式认领在 `admit` 前/后各断一次——断前占槽与 admit 都没有、断后按键重读配对，不留永久占槽；首个 Generation 交下一代、普通追问同刻到——正式输入还在 Run 里就不得放普通输入或结算，只有一份正式领取。③ 结果只认一处（只读到文件层 + 退役清账）：`readonly:true` 之外还要文件必须已存在、版本匹配、不进迁表；文件缺失/版本不符/读失败留待补；结果已存未投影→枚举源端待发记录补显示一次；投影已写确认未落→幂等重写推游标；改派核当前 attempt、不沿用旧确认。④ 退役：任务已终结但待发未处理时请求退役→拒绝或保留该代际可扫描，游标不越过无处置记录；SDK idle 但后台未结→可休眠不可退役。
8. **结算合同与冷房发现（v4.6 补）。** ① 执行已结、业务未结就崩：DS 的 Run 终结、`done`＋答案 entry 已存、task.state 停在执行中，重启后无人先进房、`inspect` 不列 `done`——宿主补扫按 `submissionId` 精确只读该提交，自然终结证据唯一对上（attempt 有效＋已授权目标＋`outcome.result.entryId == answer`）→ 同笔补结算、不重跑 DS；被撤换/有清理 → 标已撤不补结果；无自然终结/对不上 → 标待核不永远执行中。② 冷房已派与游标不饿死：limit=2、A/B 均无工作且无 owner、C 有 assigned——首页仍能在业务库推进发现位置、读到 C 后仅一原任务认领；提示丢失/读取失败不饿死后页、不永久跳过本房；服务重启、目标房始终无人进入，assigned 被补扫发现一次、只被认领一次，不重复派工；缺库/版本不符保留催办记状态。③ 打开语义：readOnly open 不回拨 running→pending、不增 restarts，可写 open 才回拨；`restarts` 可读不等于外部效果凭据。

第一阶段隔离验证给出房/会话/任务/提交 ID、失败点、重开后的记录、并发与延迟数据。两候选共用单 owner、身份权限、恢复、授权换人和固定回报的验收，不以有没有业务任务表作成绩。能跑完假模型不等于可切有数据或写副作用的房；未过任一硬闸就停下来汇报证据，未经授权不跑本计划。

## 09 修订决策史

- **目标纠正（08:31 #1525）**：保留旧故障分析为验收，撤掉「维持每獭一个 Harness」的推荐；房间级 Harness 是约束。前稿仅留档。
- **DS 修订输入（08:40，`7f6704d5-a4c0-4079-9b63-36a0e3f7e559`）**：同房多会话可行是 API 的能力，海獭的闭包/鉴权仍要改；采纳 Pi 单权威候选。它提出一次同时 `createTask` 和 `admit`，本稿改为「接受原子建可执行 Task」＋「接棒原子 admit/记检查点」，避免双触发并遵守 `admit` 的先写限制；不承诺顺序未验的跨会话路径。其「换世即可不搬」仅作未采纳对照：存量按整房处理、保留旧史，不能按獭分期切同一间房，也不称历史可丢。
- **执行边界修订（#1543 v4.1，09:01）**：Codex 首审指出「保存了接棒 ≠ 只有获准那次执行能开跑」——SDK 里 `admit` 即 `startRun`、`resume` 整房唤醒、`steer`/`followUp` 同 boundary 合批、`Conversation.abort` 会 cascade 拥有任务、`inspect` 不含已结结果流。采纳：§04 增「执行与恢复的 SDK 硬边界」（恢复闸落在开库后第一笔写前以结算/`abandonOnRestart` 挡 resume；任务分通道 + 三元映射挡合批混线；workflow task 绑房间锚 + `background` 挡 cascade 丢活；投影靠业务库待补队列不靠 `inspect`）；§05 增「按房停写≠按獭停写」保真判据；§08 增五条执行边界反例。SDK「无暂停任务等核实」接口为共同硬缺口，A/B 两案同列。
- **断点协议修订（#1562 v4.2，09:16）**：差异复核确认「加一道闸」不够，须写清每个断点后谁读什么、谁有权推进。核实到：SDK 每次执行就是 `GenerationTask`（`generation.js:1091-1093`）、`abandonOnRestart` 创建后不可变（`types.d.ts:700-701`）、yield 阶段中止会把 inputs 结成假 `done`（`generation.js:327-332`）、`submission.abort` 对已入 Run 只回 `already_placed`（`submissions.js:103-116`）、`observeCommits` 不补发无 observer 的旧提交（`types.d.ts:1141-1158`）。采纳：§04 重写为「执行、恢复与投影的断点协议」——旧轮圈住走「冷开列遗留→`abortTask` mark→才 `resume`」并区分 Generation settle 与业务状态；正式任务分通道 + 撤销分级（queued 真撤销 / placed 作废 + 迟到回报围栏）；投影写前登记 intent + 待补队列 + 幂等游标；§05 增「SDK idle ≠ 排空」；§08 增断点协议反例。SDK 三项缺口（无暂停接口、`inspect` 不按业务凭证过滤、yield 假 done）A/B 共同阻断，不得把整房不开当验收通过。
- **主执行协议重写（#1578 复核后，09:48）**：#1594 定下「只完成方案、不做隔离验证」。把 §04 从「五步 + 断点协议」重写为「一条推荐路径 + 六阶段表」，正文只留 A 一条路径、B 只写取舍。核实到：会 `resume` 的入口是六类（`admit`/`submit`/`submission.wait`/`signal`/`waitForTask`/`waitForIdle`/`Conversation.abort`），`abortTask`/`abortSubmission`/`inspect`/`status` 不 resume（`harness.js:216,218-228`）；`readOnly:true` 是读账不唤醒的 SDK 已有答案（`types.d.ts:777-784`）；`reject` 只查 active Run 不查残留 inbox（`submissions.js:193-205`）、postTools 边界把追问 push 进当前 Run（`generation.js:1050-1063`）。§04 新增 4.1 六阶段表、4.2 房间开闸（六类 resume 入口进闸 + closed/checking/open + 三条时序）、4.3 会话提交闸（SDK inbox 永不残留）、4.4 结果只认一处（intent 先写为 Pi 接受前置）、4.5 房间持有（owner 房间锚 + `background` 显式）、4.6 接口责任表、4.7 DS 走一遍、4.8 对照 #1578。
- **定点校对（09:58）**：消掉四个矛盾。① 已派阶段「没收到回执 ≠ 没保存」：稳定派工键查 Pi 权威，查到续办原任务、只在唯一写所有者确认不存在才重试，DS 例子加「已写盘、返回前崩溃」。② 会话提交闸改 `ordinary`/`formal` 两种占槽，保留普通 Run 本轮追问（ordinary 走 SDK steering），删「SDK inbox 永不残留」过强承诺；撤销与认领竞争同一闸状态。③ 投影改「源端待发记录」：Pi 结算事务内同笔写结果+待发记录，业务侧只读枚举、不叠第二套销账权威，移除逐尝试业务 intent 与「未开跑就销账」。④ 房间开闸补排他前提（SingleSession 唯一写者）、失去所有权立即关闸、清单失效关闸重列；清理的取消调用按清理身份核权限记账、不当正式回报。
- **v4.5 三个收口（#1618 复核后，10:12）**：① 按能力关闸，不按六类接口点名——`compact`（`harness.js:48-51`）、显式 `resume`/`wake`（`harness.js:182-189`）、`reset`（`harness.js:55-59`）都是漏网唤醒入口，可写句柄只在现任所有者适配层内、关闸期不发放，宿主所有权/版本围栏由海獭提供（`types.d.ts:1162-1168`，SDK 不排除第二所有者）；DS 中途崩效果未知停在可查待核态、不跳正式结果。② 占槽与 admit 同笔（首写前一起成立），消掉「已占槽 Pi 还没收到」的持久中间态；释放/结算看整次 Run 结束无带原输入下一代（`generation.js:1050-1066,1093-1096`），不看某代 settle。③ 投影只读直到文件层（`durable-slice-source.ts:145` 的 ReadonlySqliteDatabase+fileMustExist，不调会迁表的 openNodeSqliteStorage）；退役清账——「待发已处理」是退役前置，游标不越过无处置记录。④ §08 补「SDK idle 后台未结只能休眠不能退役」验收。删净旧业务 intent 合同残留（:72 推荐段、§08 第6条④）。
- **v4.6 结算证据 + 三处收口（Kimi fresh-eyes 首审 02244947 后，11:30）**：① 严重项——补「执行已结束、业务未结算」的恢复边：`inspect` 只列 live 任务与 `queued`/`placed` 提交（`harness.js:201-206`），`done` 提交被排除、且 raw `done` 不等于业务完成（yield 中止也结 `done`，`generation.js:327-332`；一代 `completed` 可能是 handOver 交下一代，`generation.js:1050-1066`）。落地为自然终结证据——`done.answer` 唯一对上 `pi.generation` `terminal`+`completed` 且 `result.entryId == answer`（`Storage.scanTasks` 找结果入口，不靠首代 telemetry `submissionIds`），不发明第二个凭据写入者；稳定键 `(roomEpoch, attemptId, submissionId)`，查提交单选 `Storage.submission`/`Tx.submission`（`types.d.ts:1229,957`）读原始 `SubmissionRecord`，不用 `Session.submission` 活句柄（`harness/types.d.ts:944`）。② 建议三项——校准打开语义（readOnly 不回拨不增 restarts，可写 open 才回拨，`scheduler.js:230-232,245-265`）、统一计数（取消清理另计）、补冷房发现（目录扫描器为发现游标唯一写者、房间 owner 才认领/写 Pi/唤醒；业务库进度记录 + 单扫描器持有者/CAS 围栏，不跳段、不需空房打开才可推进）。同时收窄两处到与 :80 认领行一致：4.3 formal 条从「先占槽再 admit」改「同一次 Pi commit 内占槽+admit」，三条时序旁路唤醒从 `signal`/`wait` 收窄为 `compact`/`resume`/迟到回调；DS 例子⑤ readOnly 表述校准为只读不回拨。

### 第二检查点：唯一房间 owner 与旧链防重派（仍未交付）

- `RoomPilotOwner` 先按规范化本地路径获取唯一锁；已有库以文件级只读列活任务，关只读句柄后才可写开库。对旧版或无法在本试点证明安全的活任务先放 abort mark，之后才发放房间操作能力。对象不泄露可写 SDK 句柄；close 先拒新作业、等已受理操作、再关库并释放互斥。此锁只覆盖同一宿主和同一受控目录，不能用于宣称跨宿主接管；本实现仅在合成夹具被构造。
- `room-pilot-v1` 为宿主写入的 invoke 所有权标记，不从工具参数取。旧 reconcile 不置失败；旧入队不消费该标记；对残存队列行，旧 CAS 认领原地拒绝且不增加尝试次数。旧 `DispatchChainEngine` 读已验证的来源 invoke 后，只认已提交事实、不按投影派发下一跳。当前没有应用入口写这个标记或启动新模式。
- `room-pilot-owner.test.ts` 的真实 SIGKILL 夹具：派工、认领均已落盘，假工具执行写临时标记后杀子进程；接管时以原键取回派工，第一次新认领后只跑新的模型请求，未重放旧工具。正常 close 的互斥/拒迟到请求、同路径重开与文件别名拒绝也已验证。这里只证一个 SIGKILL 场景；SDK 结束状态未用于业务结算，不是正式回报证据。带取消能力的效果清理授权、接管审计、无人进房扫描仍是后续工作。
- 应用交棒不能用「做一次 read-only SQL 查验，再直连 Pi」伪装为原有原子终结鉴权。现有 `claimSuccessfulInvokeEnd` 将 invoke/room/actor、speak 最新性、终态和受限角色条件与旧 SQLite 写终态相绑；新房必须让业务授权和取消走同一个有持久来源的仲裁点，再让 Pi 提交决定能否展示「已派」，且在跨库回执未知时仍能按原键对账。没有改动真实 `createYieldEntry` 的分流；已关闭的只有标记 invoke 误走旧路的支线，不能据此称已通业务端到端。

### 第三检查点：合成业务入口到目标认领

- `SendEntry.createYieldEntry` 依宿主 invoke 标记走新或旧入口（无 owner/无支持的角色则拒绝，不退回旧派工）。合成测试明确注入房间 owner，真实 SQLite 仓储通过同一事务复用现行终结归属及最新发言谓词，并查房间、成员及受限身份。成功授权只留下私有 fence，**不**先插已派或 invoke_end；派工键来自 `(房间, 来源 invoke, 来源发言)`，指令用事务内发言快照。提交顺序决定取消或新发言先成立；授权先成立则不允许旧终结或本 invoke 再发言覆盖。
- Pi 回执丢失时，按该派工键于持锁 owner 中先只读查已经接受的任务，不重新绑定、不另派。业务端凭同一组原始条目 ID 对账投影；目标此时已离房也不撤销历史已派。正式认领走当前业务成员及会话绑定；离房时拒绝认领，恢复权限后目标假模型执行一次。
- `room-pilot-yield.test.ts` 的 4 个用例分别覆盖取消先赢、发言先赢、成员变更先赢、授权先赢且 Pi 回执丢失；与房间、旧交棒、启动恢复回归共 5 文件 50 条通过。这里只从真实用例调度入口测试，未装配通用 `buildApp`，没有用户房启用、待派扫描、工作结果状态机、工具阶段权限、结果回报或完整故障矩阵。SQL 授权 fence 也不是 §08 所需的可浏览审计凭据；没有这些保护不扩大访问面。

### 第四检查点：从落盘答案补一次回报

- 合成登记路由的认领在 SDK 事务完成槽与重复提交检查之后、调用 `admit` 之前再次同步验证业务身份。测试让第一次解析返回旧的授权会话，但在它交回结果前提交撤权；第二道检查拒绝、模型不执行；不是仅先离房再发请求。这个检查验证同宿主路径上的竞态，不等同于跨库原子撤销协议：已经认领、已置入 Run、逐工具执行仍须分别设围栏。
- 结算从原 `Tx.submission` 的 `done`/`answer` 起查，验证同会话、正式槽、Run/Inbox 清空，以及唯一的 `pi.generation` 自然 `completed` 绑定。扫描最多八页，不能证明唯一则不产结果。当前仍缺待核/作废处置，不宣称超预算房间能自动收尾。结果条目和待发状态在同次房间事务写；时间线以稳定 ID 去重，用业务 SQLite 事务内授权检查保护补投影；确认单独回写，不把两库描述为同笔。
- 真 `SIGKILL` 夹具等原答案已存后杀掉 owner 子进程，从未调用业务结算。重开由测试直接调用后台补扫单页（不请求进入房），先验证权限不许则不回报，再成功补投影；刻意丢掉业务投影回执，再次并发补扫，时间线始终只有原答案一条，假模型/假工具重跑为零。此例没有运行常驻目录扫描器，也没有验证两条生命周期生产装配。
- `vitest` 相关 8 文件 84 条通过；编译、修改文件 ESLint 通过。§08 的常驻只读发现和游标、撤销分级、工具权限、普通/正式排队、换人和退役验收仍未齐，不开 PR。

🤖 Generated with [Otter Buddy](https://github.com/chenlaicai/otter-buddy) by 大獭

## 10 隔离试点 · 实施检查点（未交付）

**授权与底本。** 本文前部保留冻结 v4.6 正文；frontmatter 的验证口径随实现转为行为验收。冻结原件 SHA-256 `79af39908d7818b708eba8d68873da732d9f5cdb255e7e71d105ebecff0e2eda`。实施基线 `40393d9b2ae66f872c3b8f847bda6d1b87872c26`，依赖及本地 SDK 校验均为 Pi Durable 1.7.0。只使用合成房间、SQLite 临时库和假模型/工具；无生产启动、迁移、启用、外部效果或合入许可。

### 设计取舍与切口

- **前提成立**：旧路的 `completeInvokeAtomic` 是业务 SQLite 的最终落账边界，成功通知之后 `DispatchChainEngine` 才在内存 `pending` 里装入下一跳；启动 reconcile 针对已存在的 running invoke。当前代码仍存在「先落交棒、后造目标 invoke」的时序，未估计生产发生率。旧 `DurableSession.open` 共用实例中的闭包与 root 只服务一獭，不能只换文件名来支持新房。
- **保持 A 路**：Pi 事务保存一个任务接受事实和待认领状态，业务层继续负责成员、来源 invoke、收件角色与其他许可校验；不把业务链里的旧提交变成 Pi 权威的前置确认。真实 SDK 证实 `admit` 必须先于表写，并在调用时请求 scheduler resume；只有完成房间开闸后才能调用它，不能拿事务回滚替代执行闸。事务文档用已有 SDK 家族键，不加第二个业务数据库权威；会话创建在 `init` 同笔留下身份绑定，选精确扩展列表，非向所有已注册扩展做 `add`。
- **代价不隐去**：增加每个 `(otterId, generation)` 绑定、每份派工的持久状态和每目标会话的槽记录；会话关闭不能顺手关房；后续需管理单写所有权、投影/停写、失权和受理未确认。现有 `acquireInstanceLock` 只按中枢业务库路径在同一宿主做互斥，目前未接进试点房 owner，不拿 SQLite 串行提交冒充房间单 owner。
- **机制识别**：净增房间身份/任务寿命与恢复机制，判定为 `mechanism-addition`；机制预算四问及准入三问见 §07，正式接管前须用 §08 的正反例证明保护等价。此步不替换现行路径，没有生产接管或旧契约移除。

### 当前验证

| 验证 | 行为断言 | 边界 |
|---|---|---|
| 同房、两代绑定 | 同库两獭并发；同名工具分别返回自己的值；私信 transcript 不串；同一代并发建会话只留下一个；重开重新查绑定仍得原会话 | 不等于已用业务权限或真实工具路由；现任 owner 垮进程互斥待接线 |
| 接受与认领 | 在真实 SDK commit 回调中注入回滚：接受失败不留 Entry/Task，认领失败不留 submission/槽；两路并发认领得到同一 submission；错目标查领拒绝；重开读取同一提交，scheduler 仍 paused、无新增模型请求 | 对用例注入的回调回滚成立，不等于新房硬杀进程、无人进房发现或正式回报验收 |
| 回归与静态 | `vitest run tests/frameworks/agent/room-task-commit.test.ts tests/frameworks/agent/durable-runtime.test.ts tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts`：3 文件、59 条通过；`tsc --noEmit` 及新增文件 ESLint 通过 | 旧 runtime 有真实 SIGKILL 回归；新房的 SIGKILL 矩阵尚未执行 |

**下一步**：将能力仅授予已登记合成新房的现任 owner，接 `SendEntryUseCase.createYieldEntry` 的业务条件与派工分流，接房间级 `DurableSession` 装配及逐会话守卫。接线前必须切断该模式旧 `DispatchChainEngine` 和 startup retry 的接管，不把当前 SDK 测试入口当应用运行入口。§08 其余条目均未证。

🤖 Generated with [Otter Buddy](https://github.com/chenlaicai/otter-buddy) by Pi 实施獭
