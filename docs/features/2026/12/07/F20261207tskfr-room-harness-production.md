---
id: F20261207tskfr
title: '一间聊天室一个 Pi Harness：生产路由与恢复'
summary: 新对话持久登记房间路由；同房共享一个 Durable Harness，各獭保留独立 Conversation、模型和工具面；派工、进度、结果落房间账，冷开续接未认领任务。
doc_type: feature
change_type: feature
capability_test: 'n/a: 路由、账本和恢复是确定性代码逻辑，使用 A 类集成测试与真实模型端到端验收'
created_at: '2026-12-08'
created_in_conversation: 82f71e1a-a8b0-4e0f-916e-5e219624483c
from: [F20261207tskfr]
modules: [conversation, session]
intent:
  problem: 旧运行时按獭开 Harness，已交棒与下一项可恢复工作不在同一持久边界；上一版只验证了合成试点，未证明真实对话能走房间路由。
  expected_effect: 新对话只创建一个房间 Harness 库，各獭独立执行且派工/进度/结果落房间账；进程重启后未认领任务由启动扫描续接，存量对话仍走 per-otter 路径。
  risk_note: 不迁移旧对话，不承诺未知外部副作用恰好一次；效果不明的已认领中断执行冷开后进入 needs_review，不自动重放。
  verify_by:
    type: behavior_check
---

# 一间聊天室一个 Pi Harness：生产路由与恢复

## 01 实现范围

本次把设计文档 §02–§05 的「新房走房间、旧房不迁」接入真实生产入口，不携带试点的合成库、假模型、假工具或目录轮询。

- **持久路由**：`conversation_runtime_routes` 在新建对话的同一事务写 `mode=room, epoch=1`。没有路由行的存量对话不猜、不迁，继续 per-otter。
- **共享底座**：`RoomRuntimeManager` 每房持有一个可写 Harness 和共享 registry；每只獭以 `(otterId, otterSessionId)` 绑定独立 ownerless Pi Conversation。池键与锁键含 `conversationId`，同獭跨房不共用 session。
- **工具隔离**：房间模式持久化本獭扩展数组，而不是 `{ add: [...] }` 的整房默认全集；扩展按 otter 唯一命名。模型、prompt、工具白名单、MCP 与 invoke 寄存器仍逐獭构造。
- **派工事务**：应用库先 `reserveRoomYield` 预留授权，房间库接受 assignment 后才投影 yield/invoke_end。派工键为 `(conversationId, invokeId, speakEntryId)`，目标 assignment 再含 otterId；回执丢失按稳定 fence/receipt 对账。
- **执行与结果**：目标 invoke 从 yield 的 `roomAssignments` 取得 receipt，同一 Pi commit 完成 formal slot + `admit`；池命中逐轮刷新或清空 assignment key。speak 落 progress，submission 自然终结后落 result 与 applicationEntryId。
- **冷开**：启动只读扫描 `accepted && !attempt && !result && !hold` 的工作，直接携带 Pi 权威 assignment key 回到正常 invoke/claim；业务 yield 已投影时必须与 receipt 相符，未投影时不再反查业务库。恢复链的 invoke 失败计入 `failed`，不计入 `dispatched`。已认领工作仍由既有 invoke 恢复队列处理；冷开对效果不明的 active work 标 `needs_review`，不重放。
- **换世**：新 otter session 世代在房内重新绑定 Conversation；交接读取带 conversationId，读对应房间 transcript 与 `room.sqlite`，不回退旧 per-otter 文件。

## 02 设计取舍与机制检查

本特性经过 requirement-analysis，机制识别与预算已在设计文档 §07 完成；实现未改变该判定，commit 仍声明 `mechanism-addition`。

1. **决策者不变**：路由只恢复已授权派工，不自动验收、改派、合入或扩大 wake/工具权限；成员、活跃 otter session、当前 invoke 与角色仍由应用库核验。
2. **机械边界优先**：持久路由行、稳定 assignment key、房间 formal slot、应用授权 fence、单房间写 owner 和独立扩展数组是硬边界。证据充分性仍由测试与异体审视判断。
3. **深潜成本下降**：可从应用 yield 的 `roomAssignments` 下钻到房间 assignment、attempt、progress、result 和 submission，不再翻多个 per-otter transcript 拼接。

关键实现取舍：

- **共享 registry ≠ 共享工具面**：SDK 的 `{ add }` 会默认选择整房扩展，因此房间模式改为显式本獭数组；共享 registry 只负责解析代码，Conversation 负责权限与启用面。
- **两库不做假原子**：应用授权预留与 Pi 接受是不同事务，投影按源端 receipt 对账；未接受就不显示「已交棒」。
- **恢复单写者**：未认领扫描和已认领 invoke 队列分工，避免同一任务被两个恢复机制重复执行。
- **冷房发现采用全量重扫，未实现设计游标**：当前每次启动按 `conversation_id` 顺序只读扫描全部房间，没有目录序号、分页进度或失败待查游标。这是对本 PR 设计 §4.4 的显式偏离：单进程启动扫描下，全量重扫不会因游标提前推进而永久漏房，且失败会在下次启动重试；代价是每次启动 O(rooms) 读取。房数增长后的分页与持久进度需另审，本实现不声称已完成该协议。
- **结果投影没有独立确认游标**：当前应用 speak 先落业务库，随后 Pi settle 在同一事务写 result、`applicationEntryId` 与 `projected=true`；不存在本实现已支持的「Pi result 先落、业务投影后补」路径。因此删除无调用点的 `confirmRoomResult`，不伪装有第二段确认。设计的源端待发记录补显示与确认游标仍是未实现项。
- **等待与撤销收窄到已接线语义**：删除没有生产赋值点的 `personWait`、`attemptEpoch`、`cleanup`、`receiverInvoke`、`receiverHeld`，以及从未产生的 `revoked`；本 PR 不提供持久等待搭档、换人 epoch 或撤销分级。`needs_review` 是有读取与拦截语义的 fail-closed 停点，不是自动恢复状态；当前没有自动或人工解除接口，需后续经产品授权设计处置入口，绝不为消除停点而重放未知副作用。
- **不用兼容桥迁移旧史**：旧路由行保持缺失即旧路径，不按创建时间或文件存在性反推；新旧不按獭混合搬库。

机制预算四问沿用设计：需要者为派工双方与重启后的接收者；失败会造成漏接、双跑、串工具或结果丢失；后续仍需房间 owner、权限/世代围栏与 unknown-effect 停止；旧路径只能在全部旧房经另审迁完或归档且恢复行排空后退役。未命中替代人类审批/巡检的 P0 负面清单。

## 03 验收标准（可机械验证）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 新/旧路由分流 | `npx vitest run tests/frameworks/db/conversation/conversation-runtime-route.test.ts` | 新建对话有 `room/epoch=1`；直接写入的存量行无路由 |
| 同房独立会话 | `npx vitest run tests/frameworks/agent/room-runtime.test.ts tests/frameworks/agent/room-task-commit.test.ts` | 同库不同 transcript/模型；稳定 claim 重试只执行一次模型调用；重开找回同一 submission |
| 授权断点 | `npx vitest run tests/usecases/conversation/room-yield.test.ts` | Pi commit 前无可见 yield；回执丢失重投不产生第二份 assignment；user-only 不走房间派工 |
| 真实生产装配链 | `npx vitest run tests/usecases/conversation/room-dispatch-integration.test.ts` | 大獭→小獭→大獭全 completed；只有一个房间库；assignment/progress/result 各 2 条；换世读取命中房间 transcript |
| 冷开续接与失败显报 | 同一集成测试后段：Pi accept 成功后、业务 yield 投影前注入崩溃 | 业务 yield 不存在；新工厂仍从 Pi assignment key 续接同一件工作；注入 invoke 失败时返回 `found=1, dispatched=0, failed=1`，真实续接返回 `found=1, dispatched=1, failed=0`，无第二份派工 |
| 真模型端到端 | alpha API + 真 SQLite 读账（证据见 §04） | 新房只有一个 Harness 文件；大獭、小獭各自 Conversation 与工具执行；三枚 invoke completed |
| 真冷开 | alpha 停止→启动（证据见 §04） | 启动日志 `found:1, dispatched:1`；小獭输出「冷开续接成功」，大獭收尾 |
| 老库启动 | 11/26 生产静态备份→当前 `dist/src/main.js --config` 完整启动 | 服务监听成功、日志无 `SqliteError`；路由表存在；老对话无路由行 |
| 负向隔离 | 集成测试 + alpha | 无 per-otter `big.sqlite/small.sqlite`；同獭跨房不串池；受限 external 不走房间全权档；已认领 unknown work 不自动重放 |

## 04 验证证据

### 聚焦与回归

- `npx tsc --noEmit`：通过。
- `npm run build`：通过，含 SDK patch、TypeScript、connector closure、前端构建。
- 聚焦 5 文件 9 测试：`room-task-commit`、`room-runtime`、`conversation-runtime-route`、`room-yield`、`room-dispatch-integration`，全部通过；含 open 失败重试、同 invoke 连续派工，以及「Pi accept 已落、业务 yield 未投影」断点的失败显报与原键续接。
- 相关旧套件：125 文件中 123 通过、1562 测试通过；另外 2 文件当时仅缺 `dist`，构建后全量已覆盖。
- `npm test`（构建完成后串行重跑）：574 文件中 573 通过，**7413 通过、1 skipped、1 个 pre-existing golden 边界失败**。
  - 失败：`tests/usecases/memory/golden-eval.test.ts` 的 additive 全中性化反事实，`abs(ndcg5-0.7792)=0.001258360094592681`，阈值 `0.001`。
  - **基线证据**：执行 `git stash push -u -m room-harness-baseline-check && npm run eval:golden` 后，`origin/main` 在同一断言以完全相同的 `0.001258360094592681` 失败；`git stash pop` 已恢复全部实现文件。因此该条不是本分支引入，未修改 golden 阈值或语料。

### 真实 alpha：生产链

实例：`scripts/alpha.sh start`，端口 3102，数据根 `/Users/orca/ai/otter-buddy/data/hub-connector-home/.otter/alpha/093b4c4d`。

对话 `d6c5974c-1a1e-4c9f-ad8d-d69dbe424679` 经真实 API 创建，大獭用 `create_otter(modelAlias=kimi)` 召唤小獭并派工。结果：

- 三枚 invoke（大獭、小獭、大獭）全部 `completed`，metadata 均为 `executionMode=room-v1`。
- `conversation_runtime_routes` 为该房登记 `room/epoch=1`。
- `data/durable-sessions/rooms/<conversationId>/` 只有 `room.sqlite`（及 SQLite WAL/SHM），无 per-otter 库。
- 房间有 3 个 Conversation（root + 大獭 + 小獭）；`otter.assignment=2`、`otter.progress=2`、`otter.result=2`，result 带 applicationEntryId。
- 小獭内容审查的是旧试点目录，其结论不作为本实现证据；上述真实系统状态才是本条验收依据。

### 真实 alpha：冷开

先以生产 API/用例构造断点：`ManageParticipant.join` 加成员，`SendEntry.createYieldEntry` 提交应用 receipt，`acceptRoomAssignment` 接受房间任务；不调用链发布器，故保持 `accepted` 且无 `attempt`。这不是 UI 抢停，文档不把它描述成 UI 断点。

对话 `7fad1fe9-9977-4e37-b23b-c122c78fde2e`，assignment taskId=23、entryId=22。启动前只读扫描恰有这 1 件未认领工作。再次 `alpha.sh start` 后：

- 日志：`Room cold-open recovery finished`，`found=1, dispatched=1`。
- 小獭 `116a1f9d-cfbe-49fc-a98d-b007e7fa6ee7` 输出「冷开续接成功」并回交；大獭 `03b550d1-1548-4e72-a011-7d7f6ad1ba9b` 输出「冷开续接验证完成」并收尾。
- 源 invoke 与两枚续接 invoke 全 `completed`，assignment key 未改变。

验证结束已 `alpha.sh stop`，无验证实例残留。

### 生产副本真启动

在线备份 5.7G 当前库超过 300 秒未完成，未使用半截副本。改用现有静态生产备份 `otter-buddy.db.bak-vec-hygiene-2026-11-26T06-20-37-044Z`（11/26）：

1. 复制到 worktree `.tmp/production-copy/otter-buddy.db`。
2. 执行 `node dist/src/main.js --config .tmp/production-copy/config.yaml`，完整 bootstrap 后监听 3104，`GET /api/ping` 返回 `ok=true`。
3. 日志 `SqliteError=false`；`conversation_runtime_routes` 表已创建；备份中 295 个老对话全部无路由行，路由行总数 0。
4. 验证进程已终止。

## 05 负面向：改变了什么、没绕过什么

- **新契约只作用于新房**：新房默认房间路由是行为变化；旧房、旧 transcript、旧 invoke 恢复行不迁移、不回写。
- **旧保护仍生效**：成员/角色校验、当前 invoke 归属、assignmentRole、external restricted、bash/halt/loop 守卫、异体审批均保留；房间工具扩展不是共享授权。
- **有意收紧**：房间 formal assignment 禁止走 SDK followUp 旁路，防止已派工绕过 claim；无 receipt 的 yield hop 拒绝执行。
- **未承诺恰好一次**：已认领且效果不明的中断不是自动续跑成功案例，冷开标 `needs_review`；本验收只覆盖未认领续接。该状态当前无解除接口，不自动重放，也不声称完成人工核查闭环。
- **未实现的设计分支**：冷房发现是全量重扫而非持久游标；结果只有「业务 speak 已落后 Pi settle 记投影回执」路径，没有 Pi 结果待补投影的确认游标；持久等待、撤销分级与换人 epoch 不在本 PR 的支持面，未接线字段已删除。
- **普通追问**：没有 assignment key 的 invoke 仍走普通 `submit`；每轮池命中会清掉上一棒 key，防止普通输入混入正式 Run。
- **历史文档**：未修改任何已合入文档；本文件是新增实现记录。

## 06 最简实现检查

已过最简检查。复用现有 `DurableSession`、Pi Conversation、SendEntry/entries/invoke 恢复队列与试点验证过的 assignment/claim/cold-open 原语；新增仅房间生命周期、路由登记和生产接缝，没有引入第二套应用时间线、另一份结果权威、另一套模型或工具沙盒。共享 registry 和按房键控是共用 Harness 的必要最小改动；未做旧房迁移、通用多宿主锁、自动改派或未授权的 wake 扩张。
