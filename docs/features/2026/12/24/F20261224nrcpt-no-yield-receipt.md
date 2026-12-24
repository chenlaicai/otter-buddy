---
id: F20261224nrcpt
title: 拆除 yield 回执（replyToYield）机制与硬授权闸：回归 speak 回答 / yield 指派下一干活者的纯正交语义
summary: "按搭档 2026-12-24 拍板拆除 replyToYield 回执机制：speak=回答问题说结论（内容留对话里，谁需要谁看），yield=指定接下来谁干活（谁接着干由当前任务决定，与谁派给我的无关）。删净软件层硬闸（replyToYield 参数/schema、invalidYieldReply 参数闸、verifyPlacedTeamInput 放置证明闸、teamReplyContext 与回执授权硬报错、executeReply 分支、yield-entry-commit validateReply、invoke-terminal-writes 与退场 SQL 的 reply 专属分支、invoker『不支持关联回执』补丁前缀），投递文本去掉『工作号/关联回执』话术改为中性『交棒 ID+来源+接收者』；保留普通 yield 的运行时归属保护（executeOrdinary/executeObserved/roomTeamDispatchContext）；历史 metadata.replyToYield 只读保留不迁移。"
change_type: refactor
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: 「yield 必须交回来源」的错误假设先引发 12/15 无限交棒循环事故（F20261215yloop/#2201），随后为防循环叠出 replyToYield 回执类型（#2225）→ 回执授权硬闸 → 『不支持关联回执』补丁前缀 → 三套 SQL 专属分支的跨 11 文件回执肿瘤；行为约束应交给系统提示词/skill/工具描述讲清楚，代码里不放『该不该回、有没有回执资格』硬闸
  expected_effect: 交棒链投递只携带中性上下文（来源/接收者/原因），回执与派工在语义层合一为普通交棒；软引导正面表述 speak/yield 分工；不再存在任何回执资格硬闸；正常派工与运行代际一致性保护不受影响
  verify_by:
    type: behavior_check
---

# 拆除 yield 回执机制与硬授权闸

## 背景与搭档裁决（2026-12-24 对话原话，跟踪 issue #2354）

> 「原始需求引出的应该是 speak 回答的是哪个问题、yield 给哪个人继续干活，但绝对不是『交回』。……所以，yield 的产品语义一定是让谁接下来要干点什么事情。所以，『回执』肯定不对。……这种硬闸一定要拆！」

> 「甚至我认为应该是调整系统提示词、skill、工具描述，但绝对不能是这种软件系统硬闸，否则也不会有现在这种肿瘤版的闸存在」

根因闭环：造出「交回」概念 → 引发无限循环（12/15 事故，117 次真实 LLM 调用）→ 发明回执类型防循环 → 叠授权硬闸 → 打提示词补丁绕闸 → 闸越叠越多。

## 拆除清单（代码层，全部删净）

- `src/interface-adapters/agent-runtime/tools/tool-factory.ts`：删 `replyToYield` schema 属性、`invalidYieldReply` 参数闸、`verifyPlacedTeamInput` 放置证明闸（「本轮未能证实对应工作已放置」）及 createYieldEntry 传参；`publishYieldPresentation` 不再因回执跳过收尾副作用；yield 工具描述改写为正面语义（speak=回答问题，yield=指定下一位干活者），删除「交还/无限循环」旧话术。
- `src/usecases/ports/`（agent-tools / otter-tool-client / yield-routing）：删 `verifyPlacedTeamInput` ToolContext 能力与 `replyToYield` 参数面。
- `src/usecases/conversation/send-entry.ts`：`CreateYieldEntryInput` 删 `replyToYield`。
- `src/usecases/conversation/yield-entry-commit.ts`：删 `ReplyBinding`/`validateReply`（「当前运行没有这件工作的回执授权」硬报错）与 metadata 写入；路由解析只剩 dispatch/binding 双路。
- `src/usecases/conversation/dispatch-chain-engine.ts`：删 ChainHop.`replyToYield`、`replyWorkId`/`readReplySource`、`canRouteLive` 的回执源校验；`renderCommittedYield`/`renderYieldWithoutSpeech` 去掉「工作号/原派工/关联回执」段，投递文本统一为中性「交棒 ID+来源+接收者+原因/上下文」。
- `src/frameworks/agent/durable-yield-execution.ts`：删 `executeReply` 分支与 `isLiveTeamTool` Host 能力；`args.replyToYield` 不再触发任何专用路径（普通归属保护 `executeOrdinary`/`executeObserved` 原样保留）。
- `src/usecases/conversation/room-user-attempt-context.ts`：删 `teamReplyContext`。
- `src/frameworks/agent/durable-team-input.ts` / `durable-session.ts` / `pi-session-factory.ts`：删 `verifyPlacedTeamInput` / `isLiveTeamTool` 定义与接线。
- `src/frameworks/db/conversation/invoke-terminal-writes.ts`：删 `yieldReply` 绑定、YIELD_WHERE 幂等键的 replyToYield 分量、claimYieldCommit 的 `@reply` 专属准入与 CASE 分支。
- `src/frameworks/db/otter/sqlite-routine-retirement.ts`：删 directedEntries `finished` 判定里的回执 EXISTS 匹配（历史回执不再消账退场——方向安全：宁保留不误退）。
- `src/interface-adapters/agent-runtime/agent-invoker.ts`：删 `receivedAssignmentId` 的回执排除条件与「【本次交棒…本次不支持关联回执】」补丁前缀注入。

## 明确不误伤的边界

- 普通 yield 的运行时归属保护全保留：`executeOrdinary` / `executeObserved` / `roomTeamDispatchContext` / `roomUserAttemptContext` / `currentTeamInputs` 普通追踪、`admitLegacyTeamInput` / `readCommittedTeamInput`。
- 历史 `entries.metadata.replyToYield` 数据只读保留、不迁移、不触发任何代码分支；旧 prompt 中残留字样无代码响应。
- 系统提示词与 skills 无 yield 回执话术（检索核过，命中均为检视回执——不同概念，不动）。

## 验证

- `tsc --noEmit` 通过；`eslint src tests` 除一处 main 既有 warning（circuit-breaker-helpers.ts，本分支未触碰）外干净。
- Modification-Class：`deletion`（修法决策树③删除机制——整体删除回执机制与配套硬闸，无新增机制）。
- 定向套件全绿（独立复核）：4 个核心套件（yield-teams-checkpoint 24 例、room-dispatch-integration、otter-retirement-race、dispatch-chain-engine）共 129 用例，加上游首屏区分相关 2 套件（yield-handoff、yield-agenda）50 用例，合计 6 个测试文件 179 用例通过。
- 负向契约变更：模型侧不再提供 `replyToYield` 参数；旧 `metadata.replyToYield` 仅作历史只读记录保留，不再驱动提交路由、终态结项或退场消账。回滚方式：合入后在 main 上 `git revert <squash合并提交>`（单父普通提交，直接 revert 无需 `-m`）。
- 全量 `npm test`：8296 通过；rebase 后基线 `ff1d213e0` 上 hub-connector-external-mode / mcp-oauth 同样失败（基线 8 例，本分支 2 例，均为既有/环境性）；早期 base `f30cb9c36` 的 13 例失败同样与基线一致——非本变更引入。
- 测试面同步重写：回执探针场景（wrong-reply/wrong-work/wrong-invoke 依赖被拆闸的）移除；「回执」场景改为普通交棒路由断言；退场 race 测试改用 roomTeamDispatchContext 的普通派工路径。
