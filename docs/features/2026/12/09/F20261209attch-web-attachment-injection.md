---
id: F20261209attch
title: web 主路径附件注入补回信号路由器（entries 重构丢失修复）
summary: web 带附件消息走信号路由器时注入载荷整段丢失——控制器侧只校验不组装（validateForSendOnly），路由器 invokeTarget 调 executeChain 不传 images、正文不拼 documentBlock，图片与文档附件均不达模型。entries 重构（PR #886）删掉 09-07（PR #829）实现的附件注入重建后未补回。修复：SignalView 增加附件 ID 持久投影，消费信号时从 entry.attachments 重建 InjectionPayload——invoke 路径图片透传 executeChain + 文档块拼正文；热池 steer/followUp 文档块拼注入文本（图片受 SDK 文本接口限制降级 + warn 留痕）。与 IM buildCommittedInjection 同模式。
change_type: bugfix
tags: [signal-protocol, multimodal, injection, regression, web]
modules: [src/usecases/conversation/signal-router.ts, src/app.ts, tests/usecases/conversation/signal-router-attachment-injection.test.ts]
created_at: 2026-12-09
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
from: [F20260907mmcl, F20260913ctlv]
intent:
  problem: "web 主路径带附件消息（图片/文档）经信号路由器派发时注入载荷丢失：durable session 的 user message content 退化为纯文本，模型既看不到图也读不到文档正文——用户视角附件已发送成功，模型实际从未收到。IM（飞书/微信）直连链不受影响，web 是唯一受影响入口。"
  expected_effect: "web 带图消息派发后，目标獭 durable session 的 user message content 含 image 块（base64 真图）；带 txt/md 文档附件消息正文末尾含附件内容块；无附件消息、附件注入服务未装配、载荷重建失败三类场景降级为纯文本且不阻断链路（warn 留痕）。"
  verify_by:
    type: behavior_check
---

# web 主路径附件注入补回信号路由器（entries 重构丢失修复）

## 问题

issue #2095。web 端带附件消息：附件上传、绑定、落库全成功，前端预览正常，但模型侧收到的只有纯文本——图片不进上下文（`"type":"image"` 块数量为 0），文档附件的 documentBlock 同样丢。12-02 排查者实测确认与网络/上传/前端无关，是 web 主路径把注入载荷丢了。

### 断点链复核（本任务在 41fd19c20 逐条独立核实，全部成立）

| # | 断点 | 位置 | 复核结论 |
|---|---|---|---|
| 1 | 路由器在位时控制器只校验不组装，injection 恒 undefined | src/interface-adapters/http/controllers/message-controller.ts:131-133（`validateForSendOnly` 返回 `string \| null`，无载荷） | ✅ 成立 |
| 2 | 路由器分支不使用 injection，仅降级直连链消费 | message-controller.ts:304-326（`streamDispatchResponse` 内 `signalRouter.routeSignals` 分支不引用 injection；`dispatchTurnLoop` 分支才用 `injection?.images` / `injection?.documentBlock`） | ✅ 成立 |
| 3 | 路由器调 executeChain 不传 images | src/usecases/conversation/signal-router.ts invokeTarget（修复前 :401-426）executeChain 入参无 images；`SignalRouterInvokeFn` = `InvokeFn`（dispatch-chain-engine.ts:72），`InvokeFnParams.images`（:40-43）与 `ChainInput.images`（:81）本就存在且在 invokeHop（:445）透传——下层链路支持 images，是路由器不传 | ✅ 成立 |
| 4 | 回归时间线 | `git log -S rebuildInjection`：ba1d367b4（2026-09-07 PR #829，F20260907mmcl）引入 → b1d11c5fc（2026-09-13 PR #886，F20260913ctlv entries 彻底切换）删除，新路径未补 | ✅ 成立 |

影响面：web 端全部带附件消息。飞书/微信走 agent-dispatch-service 直连链（`buildCommittedInjection` 从已提交 entry 重建），不受影响——修复后与 web 对齐同一模式。

## 设计取舍

### 第一性三关

**① 这事存在吗**：存在。断点链 4 条在 41fd19c20 逐条复核成立（上表）；且可自动化复现——构造带附件 user entry 走 routeSignals，executeChain 收到的载荷无 images、正文无 documentBlock（修复前失败基线：6 failed / 2 passed，证据见验证节）。

**② 方向对吗**（候选路径取舍）：

| 候选 | 内容 | 结论 |
|---|---|---|
| A（选定） | SignalRouter 内重建：SignalView 加附件 ID 持久投影（entry.attachments），消费信号时经 AttachmentInjectionService.buildInjectionPayload 重建载荷；invoke 传 images + 拼 documentBlock | 选定。恢复 09-07 已合入的「载荷持久化重建」设计——信号可能被 resume 补扫 / routeDirectSignal 等入口消费，内存载荷只活在 sendMessage 请求里，持久化重建才覆盖全部 invoke 场景；与 IM buildCommittedInjection 同模式，行为对齐 |
| B | 控制器侧把内存 payload 传给 routeSignals（加参） | 淘汰。载荷只覆盖 sendMessage 内存生命周期；resume 补扫 / scheduler 直投 / retry 拿不到 → 今天的 bug 换皮重现；每个入口都要改签名，漏一处回到现状 |
| C | 会话层统一从 entry_attachments 重建 | 淘汰。跨 SDK session 边界的深改动，远超最小修，>300 行/3 个新模块风险面 |

修法决策树：① 既有机制语义内修（缺啥补啥——把被重构删掉的注入重建补回原消费点）。

**③ 代价认了吗**（选定方向引入的债，如实记录）：

- **多目标重复读盘**：载荷重建在每目标一次（N 个 @ 目标 = N 次读盘 + base64 编码）。图 ≤2 张/轮、文档 16KB/文件截断，量级小；与 09-07 原设计一致。未做 per-signal 缓存——债：目标数多时读盘写放大（量级上限受每轮附件硬限制约束，可接受）。
- **热池图片降级**：steer/followUp 是 SDK 文本接口，图片无法注入——带图信号命中运行中獭时图片仍丢，warn 留痕（`[signal-router] 热池注入仅文本，图片附件降级丢失`）防静默。要根治需 SDK 扩展 steer/followUp 支持 images 或「带附件降级为 invoke」语义变更——两者均改变热池会话语义，超出本 issue 边界，列为后续候选。文档附件不受影响（本质是文本，已拼入注入文本）。
- **session 存储体积**：base64 图片进 durable session user message content（修复目标的预期行为，与直连链一致；≤2 图/轮硬限制约束体积）。
- **未装配降级面**：attachmentInjection 为可选依赖，未装配/重建失败 → 纯文本 + warn，不阻断链路（与装配前行为等价）——回滚通道 = 摘除构造与注入点。

### 机制判定（机制识别检查点逐项，issue 驱动动手前判定）

| 检查点 | 命中 | 说明 |
|---|---|---|
| 新增配置字段/枚举/开关 | 否 | attachmentInjection 是可选装配依赖（降级面），非配置字段 |
| 新增状态生命周期 | 否 | — |
| 新增定时任务/后台进程 | 否 | — |
| 新增信号类型/消息格式 | 否 | SignalView 加可选字段是既有视图结构的字段扩展，非新信号类型 |
| 新增持久化存储 | 否 | 读既有 entry_attachments / attachments 表，无写路径新增 |
| 新增决策分支（结果被记住并影响后续） | 否 | 重建失败降级是纯运行时临时分支，不落库 |
| 新增跨模块调用路径 | **命中** | SignalRouter → AttachmentInjectionService。论证「为何命中但不涉净新增机制」：该调用路径是 2026-09-07 PR #829 已合入机制的恢复（`git log -S rebuildInjection`：ba1d367b4 引入、b1d11c5fc 删除），AttachmentInjectionService 自 Phase 1 起就是为此消费面设计的服务，现由 message-controller / IM 两入口在用——属既有机制语义内补回，非机制净新增 |

结论：修法决策树① narrow-fix，不涉净新增机制。

### 设计面确认

允许的最小改法内：接口加可选字段（SignalView.attachmentIds）+ 可选装配依赖 + 传参（injection 贯穿 routeSignalForTarget → 热池/invoke），不改变既有调用方语义。无模块边界/关键接口/核心数据结构的新增决策——无需三样汇报。

## 变更说明

| 文件 | 变更 |
|---|---|
| src/usecases/conversation/signal-router.ts | SignalView 加 attachmentIds 持久投影（attachmentIdsOf 投影纯函数）；新增 rebuildInjection（消费信号时从 attachments 重建载荷，降级语义：无附件/未装配/失败 → undefined + warn）与 withDocumentBlock（与控制器/ADS 同语义拼接）；routeSignalForTarget 每目标重建一次载荷，热池分支抽 tryHotPoolInjection（文档块拼注入文本、图片降级 warn），invokeTarget 接 injection 参数——images 透传 executeChain、documentBlock 拼正文；retrySignal 同款重建 |
| src/app.ts | 补回 AttachmentInjectionService 装配（entries 重构时被注释摘除），注入 SignalRouter deps |
| tests/usecases/conversation/signal-router-attachment-injection.test.ts | 新增 8 用例：图+文档 invoke 注入（含附件 ids 编织断言）、仅文档、仅图片、无附件不重建、重建失败降级、未装配降级、热池 steer 文档块+图片降级 warn、热池 followUp 文档块 |

行为对照：

| 场景 | 修复前 | 修复后 |
|---|---|---|
| web 带图消息 → 空闲獭 invoke | executeChain 无 images，模型收不到图 | images 透传 executeChain，durable session user message 含 image 块 |
| web 带 txt/md 消息 → invoke | 正文无 documentBlock | 正文末尾拼附件内容块 |
| 带文档消息 → 运行中獭 steer/followUp | 注入文本无文档内容 | 文档块拼注入文本 |
| 带图消息 → 运行中獭 steer/followUp | 静默丢图 | 仍丢（SDK 文本接口限制），warn 留痕——见设计取舍③ |
| 无附件 / 未装配 / 重建失败 | 纯文本 | 纯文本（行为等价），失败与未装配有 warn 留痕 |

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 带图+文档附件 entry 路由 invoke | 跑 tests/usecases/conversation/signal-router-attachment-injection.test.ts | executeChain 收到 images（base64+mimeType），userMessageContent 含原文 + 文档块 + 附件 ids 编织段；PASS |
| 仅文档附件 invoke | 同上 | executeChain 无 images 字段、content 含文档块；PASS |
| 无附件 entry | 同上 | 不重建载荷，纯文本；PASS |
| 重建失败 / 未装配 | 同上 | warn 留痕 + invoke 照常纯文本，不阻断；PASS |
| 热池 steer/followUp + 文档附件 | 同上 | 注入文本含文档块；steer 带图时 warn 留痕；PASS |
| **外部可观察行为断言**（issue #2095 验收方向①②的自动化落点） | web 发带图消息后读该獭 durable session | user message content 含 image 块——自动化等价物：invoke 路径 executeChain images 断言（executeChain→invokeFn→sdk session 是同一条已验证链，dispatch-chain-engine.ts:445 透传）；发带 txt 消息后正文末尾含附件内容块——等价物：userMessageContent documentBlock 断言 |
| 类型与静态守护 | `npx tsc --noEmit`、`npx eslint src/app.ts src/usecases/conversation/signal-router.ts tests/...` | 0 error |
| 无回归 | `npx vitest run tests/usecases/conversation tests/interface-adapters/http tests/app tests/bootstrap` | 88 文件全过 |

## 验证

- **失败用例证据（bugfix）**：修复前基线（41fd19c20 + 测试文件，无实现）`npx vitest run tests/usecases/conversation/signal-router-attachment-injection.test.ts` → **6 failed / 2 passed**——失败点精确落在 executeChain 无 images、正文无文档块、steer/followUp 文本无文档块（完整输出存对话工作区 baseline-red-20261209.txt）；修复后同文件 **8 passed**。用例本体修复过程零改动（实现使它转绿，未改断言）。
- `npx tsc --noEmit`：0 error。
- `npx eslint`（3 个改动文件）：0 error。处置：复杂度拆分（tryHotPoolInjection / attachmentIdsOf 纯函数）、max-params options bag、调用参数断言改行为衍生编织断言（仓库 no-restricted-syntax 约定）。
- `npx vitest run tests/usecases/conversation tests/interface-adapters/http tests/app tests/bootstrap`：88 文件全过（含既有 signal-router-entries 20 例、sender-label 4 例无回归）。
- **已过最简检查**：复用既有 AttachmentInjectionService.buildInjectionPayload（IM buildCommittedInjection 同模式），不新增依赖、不新增模块；下层链路（ChainInput.images → invokeFn）本就支持 images，最小改法 = 路由器传参。
- **负面向条目**：本次变更未绕过/删除任何既有保护——纯补回：新增行为仅「带附件信号消费时重建载荷并注入」；降级面（未装配/失败）保持修复前行为。旧代码引用清零检查：`git log -S rebuildInjection` 删除方 b1d11c5fc 的残留注释（app.ts 注释块「attachmentInjection not needed」）已随本变更清除。无旧文件/旧默认值替换，无 DB/运行时副本同步面。
- **影响面当场自检**：本次改动使哪些既有文档失效？——F20260913ctlv 文档「附件展示不变，仅表名迁移」的表述不含注入重建（正是缺失源头），属已合入历史文档不回改，本新文档 via from 关联说明；F20260907mmcl 文档描述的机制被删除后由本文档恢复，同样 from 关联。signal-router.ts 文件头「改动摘要」注释已就地补记回补原因。
- Golden Gate：n/a（硬代码改动，verify_by=behavior_check，非 prompt/skill 软代码）。
- 真机行为验证（durable session 含 image 块）：单测断言到 executeChain 边界；executeChain→invokeFn→SDK session 的 images 透传链（dispatch-chain-engine.ts:445 → sdk-invoke-port）为既有未改动代码，web 直连链曾长期使用同一透传——链内行为由既有覆盖保障，本变更不新增该段的验证义务。

## 对抗审视处置

（预留——处置记录由对抗审视轮次追加）

## 后续候选（债）

- 热池 steer/followUp 图片注入（SDK 扩展）或「带附件信号降级为 invoke」语义——需另行评估，见设计取舍③。
- 多目标共享一次重建（per-signal 缓存）——目标多时读盘写放大优化，当前量级可接受。
