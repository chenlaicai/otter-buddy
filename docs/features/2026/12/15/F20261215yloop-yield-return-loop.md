---
id: F20261215yloop
title: 交棒注入文本去除命令式交还，破除互交棒自续环
summary: |
  修复合入后多会话海獭无限互交棒烧 token 的事故。根因：注入文本与 yield 工具描述把「消化后 yield 交还派工方」写成无条件命令，回传被接收方当成新派工再交还，环自续。修复：注入文本只带归因与原话引用，工具描述明确「回传即终点」，行为由接收獭按上下文自决。
doc_type: feature
change_type: fix
created_at: 2026-12-15
tags: [conversation, yield, dispatch-chain, prompt]
modules: [src/usecases/conversation/dispatch-chain-engine.ts, src/interface-adapters/agent-runtime/tools/tool-factory.ts, src/frameworks/agent/pi-session-factory.ts]
causal_links:
  from: [F20261215rcvbt, F20261210ymode]
intent:
  problem: 交棒投递文本命令接收者「speak 结果再 yield 交还来源」，回传也被同样命令，两只獭互认对方为新派工方，无限互交棒。
  expected_effect: 交棒投递只携带归因与原话引用；回传不再触发新的交还命令，A↔B 互交棒在回传到达后自然终止。
  verify_by:
    type: behavior_check
---

# F20261215yloop: 交棒注入文本去除命令式交还，破除互交棒自续环

## 背景与需求

### 问题描述

2026-12-15 主干重建（含 #2198）上线后，多个会话的海獭陷入无限互交棒：两只獭持续向对方提交新 yield，每轮都是真实 LLM 调用。生产日志 `data/logs/otter-buddy.log`：11:33–11:51 共 117 次 "Committed yield admitted"，会话 ba86f8eb 占 109 次且 yieldEntryId 次次不同（非重投，是新生成交棒），事故时仍在继续。

### 根因分析

三处同形态叠加，把「交还」写成无条件命令：

1. `dispatch-chain-engine.ts` `renderCommittedYield`（#2198 新增）：每条被投递的交棒都附 `处理本条后，请 speak 结果，再 yield 交还「来源」。`——**去程（派工）与回程（回传）不加区分**。
2. `dispatch-chain-engine.ts` `buildQueueText`（#2109/#2171 旧逻辑）：`消化完后：speak 结果，并 yield 交还「name」。`，同形态。
3. `tool-factory.ts` yield 工具描述站位规则：`消化排队派工时：每消化完一条，speak 结果并 yield 交还该条的派工方。`——接收方把注入的「回传」识别为「排队派工」后，按此规则再次交还。

旧代码不成环是因为回程交棒到达时派工獭多已空闲，走普通 invoke（读未读上下文、无注入命令）。#2198 把回程**实时注入仍在运行的派工獭 invoke 并附命令**，派工獭把回传误认成新派工再交还，环闭合并自续。

语义根因：系统未区分「派工（去程）」与「回传（回程）」。回传是终点，不应再触发交还。设计本意是把原话**引用**给接收者做上下文，行为由獭自决；命令式交还是实现偏差。

### 数据实锤

- 日志：117 次 admitted / 18 分钟，两只獭 holderInvoke 各自稳定，逐次新 yieldEntryId。
- 复现路径：A yield→B（#2198 忙碌接纳，注入命令）→ B speak+yield 回 A（同样注入命令）→ A 按工具描述规则「每消化完一条交还派工方」再 yield→B → 无限。

## 方案设计

### 技术方案

1. `renderCommittedYield`：删除行为命令行，保留归因头（交棒 ID/来源/接收者/mode/理由）+ 原话引用。是否回应、是否交还由接收獭按上下文自决。
2. `buildQueueText`：`消化完后：speak 结果，并 yield 交还「name」` → 只留 `本条由「name」排队派发。`。
3. yield 工具描述（大獭全量档）：补「回传即终点」语义——消化派工后交还派工方；收到别人交还回来的结果时是终点，自己接着推进或自然停手，不再交还。

主手段是让 LLM 理解「派工 vs 回传」的语义区别（概念层修复），不加机械防环频率闸；若后续仍观察到自发循环再议兜底。

### 目标

- T1：注入文本（renderCommittedYield / buildQueueText）不含任何行为命令，仅归因+引用。
- T2：工具描述明确回传是终点。
- T3：既有接纳、串行兜底、房间账本、标急理由等 #2198 能力不受影响。

### 成功标准

定向回归全绿；投递文本断言不含「yield 交还」；tsc 通过。

## 验收标准

### 验收场景

| 编号 | 需求 | 复现步骤 | 预期结果 |
|------|------|---------|----------|
| AT-1 | 排队派工注入只带归因 | dispatch-chain-delegation / drain-e2e 跑忙碌目标排队分支 | 注入文本含「本条由「X」排队派发」，不含「yield 交还」 |
| AT-2 | 已提交交棒投递文本无命令 | dispatch-committed-yield-e2e 同链错峰回执场景 | 接收文本含原话与归因，不含「yield 交还」；逐条接纳与消费断言不变 |
| AT-3 | 回归无破坏 | 上述 4 测试文件 + yield-handoff / room-dispatch / steer-session | 全部通过 |

### 能力测试映射

纯注入文本与工具描述措辞修正，由定向单测/e2e 夹具覆盖；线上行为观察（互交棒不再自续）作为合入后验证。

## 实现细节

### 代码修改

- `renderCommittedYield`：删 `处理本条后，请 speak 结果，再 yield 交还「from」。`，注释说明为何不注入行为命令。
- `buildQueueText`：归因句去行为命令，注释更新（原「三要素含交还谁」作废）。
- `tool-factory.ts` yield 工具描述末句：`消化排队派工时：每消化完一条派工，speak 结果并 yield 交还该条的派工方。但收到的是别人交还回来的结果时，它就是终点——自己接着推进或自然停手，不要再交还，否则双方互认派工会无限循环。`
- 两处失效注释同步（`fromOtterId` 用途、pi-session-factory 队列多点注释）。

### 改动范围

| 文件 | 操作 | 说明 |
|------|------|------|
| src/usecases/conversation/dispatch-chain-engine.ts | 修改 | 两处注入文本去命令化 + 注释 |
| src/interface-adapters/agent-runtime/tools/tool-factory.ts | 修改 | yield 工具描述补「回传即终点」 |
| src/frameworks/agent/pi-session-factory.ts | 修改 | 队列多点注释与新规约一致 |
| tests/usecases/conversation/dispatch-chain-delegation.test.ts | 修改 | 断言归因保留、命令缺席 |
| tests/usecases/conversation/dispatch-chain-drain-e2e.test.ts | 修改 | 同上 |
| tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts | 修改 | 新增投递文本无交还命令断言 |

## 验收结果

### 测试结果

- 定向回归：dispatch-chain-delegation / dispatch-chain-drain-e2e / dispatch-committed-yield-e2e / dispatch-chain-engine（4 文件 133 用例）+ yield-handoff / room-dispatch-integration / steer-session（3 文件 23 用例）全绿。
- `npx tsc --noEmit` 通过。

### 证据判定

| 需求 | 证据状态 | 判定 |
|------|---------|------|
| 注入文本无交还命令 | 测试断言（含 not.toContain）通过 | ✅ |
| 回传即终点语义进工具描述 | 代码改动 + tsc 通过 | ✅ |
| 既有 #2198 能力不破坏 | 133+23 定向用例全绿 | ✅ |
| 线上环终止 | 待合入部署后观察日志（无新增互交棒 admitted 序列） | ❓ |
