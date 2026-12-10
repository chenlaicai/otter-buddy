---
id: F20261210cyfix
title: capability 测试适配 yield 收敛与 status 退役，恢复 main 全绿
summary: |
  issue #2167：main 上 3 个 capability 测试红，归因两处测试夹具漂移。① A3
  （model-visible-parity）两项断言挂在 2160 之前的旧 yield 收尾协议上：收尾信号
  原由 invoke.end SSE 携带 invokeEndEntryId，2160 删除 closeYieldTurn/closeInvoke
  后收尾统一走 createYieldEntry，invoke_end entry 仍落库但 invokeEndEntryId 迁到
  entry.yield 事件，invoke.end 只剩终态统计，且 yield 现必然发射 entry.yield。
  ② AT-13（memory-relations）夹具 frontmatter 写死 status: draft，该字段已随
  #2054 退役、validator 现 error 阻断。均为测试该更新而非代码回归。
change_type: fix
capability_test: tests/capability/model-visible-parity.capability.test.ts, tests/capability/memory-relations.capability.test.ts
causal_links:
  relates:
    - "F20261209yldrb"
    - "F20261126stfmr"
    - "#2167"
tags: [capability, test-drift, yield, sse, frontmatter, status-retired]
modules:
  - tests/capability/model-visible-parity.capability.test.ts
  - tests/capability/memory-relations.capability.test.ts
created_at: 2026-12-10
created_in_conversation: 9993f9b1-bea7-41b6-9313-bc33ba23f77e
intent:
  problem: "issue #2167：PR 2162 合并 origin/main 后 main 上 3 个 capability 测试红（A3 两项 + AT-13 一项），后续所有 PR 的 capability 验证信号被污染，无法区分失败是自己引入还是存量"
  expected_effect: "main 上 model-visible-parity 与 memory-relations 两个 capability 测试文件全绿；断言重新对齐当前 yield 收尾协议与 frontmatter 现状，不再误报"
  verify_by:
    type: behavior_check
---

# capability 测试适配 yield 收敛与 status 退役

## 现场

issue #2167（P1，chen 2026-12-10 立案）。PR 2162（prompt-declutter）合并 origin/main
后，capability 测试 3 项复现失败：

- `tests/capability/model-visible-parity.capability.test.ts`：
  - 「两轮对话各完成两次模型请求，收尾事件与历史对齐且无接棒」——`expect(detailed).toHaveLength(1)` got 0（`invoke.end` 事件不再带 `invokeEndEntryId`）
  - 「快照模式」——`expected 2 to be 4`（请求次数减半，第一项失败的连锁：第一轮没跑完第二轮就 abort）
- `tests/capability/memory-relations.capability.test.ts`：
  - AT-13+AT-8 完整链路——`expect(syncResult.synced).toBe(1)` got 0

大獭对照实验归因（issue 原文）：merge origin/main（带入 2160 a6e19cc6d「yield 收敛
[Incompatible]」+ 2159 fb9539ceb「附件注入」）之前全 pass，之后 100% 复现。2160 嫌疑最大。

## 排查结论（预注册 vs 实际）

**预注册**（动手前冻结）：
- 预期根因方向 X：A3 两项 = 2160 删除 `closeYieldTurn`/`closeInvoke` 后，`invoke.end`
  SSE 不再带 `invokeEndEntryId`（改为 `entry.yield` 事件承载），A3 断言挂在旧 SSE 形状上；
  AT-13 = 夹具 frontmatter 用了已退役的 `status: draft` 字段（#2054 退役，validator error 阻断）。
- 验证标准 Y：跑 A3 应见 `invoke.end` 断言 got 0 + 快照 got 2；跑 AT-13 应见 `synced` got 0
  且 errors 含「status 字段已退役」。
- 反例 Z：若 `invoke.end` 现仍带 `invokeEndEntryId`、或 `entry.yield` 未发射、或 AT-13
  errors 为空，则说明是代码回归，需转修代码。

**实际**：预期 X 全中。证据：

1. A3 第一项 SSE 事件流（复现时 dump，`tests/capability/model-visible-parity.capability.test.ts`）：
   - `invoke.end` 事件 data 现为 `{ invokeId, otterId, status: "completed", duration, endedAt, toolCallCount, tokenUsage, otterName, otterType, otterColor }`——**无 `invokeEndEntryId`**
   - `entry.yield` 事件 data 现为 `{ entryId, invokeId, otterId, otterName, otterType, otterColor, yieldTargets: ["user"], invokeEndEntryId }`——**承载了 `invokeEndEntryId`**
   - history 里 invoke_end entry 仍落库（id 与 entry.yield 事件的 invokeEndEntryId 一致），`createdAt` 与 yield entry 相同。
2. AT-13 复现 `SYNC_RESULT_DUMP`：`synced: 0, errors: ["feature 文档的 status 字段已退役……请删除 frontmatter 中的 status 行（#2050）"]`。

根因代码锚点（2160 a6e19cc6d 与现状对照）：
- `src/interface-adapters/agent-runtime/tools/tool-factory.ts` 删除 `closeYieldTurn` 函数（旧 emit `invoke.end` 带 `invokeEndEntryId`），yield 统一走 `createYieldEntry` + `emitYieldEvent`（`emitYieldEvent` 里 `invokeEndEntryId: yieldResult.invokeEndEntry.id`）。
- `src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts:237` completed 路径 `emitInvokeEnd` 不再传 `invokeEndEntryId`（只传 `toolCallCount/tokenUsage/otterName` 等统计字段）。
- `src/entities/document/frontmatter-validator.ts` `validateStatusRetired`：`status` 属 `RETIRED_FRONTMATTER_KEYS`（#2054 起），出现即 error。

## 结论：测试该更新，非代码回归

2160 是 [Incompatible] 语义变更（issue 与特性文档 F20261209yldrb 均明示），收尾信号承载点的
迁移是设计意图，不是 bug。`status` 字段退役也是 #2054 的既定决策。两个测试文件的夹具/断言
漂移了，需要按新语义更新，而不是回退代码。

## 修复

1. `tests/capability/model-visible-parity.capability.test.ts`（A3 第一项断言）：
   - 收尾信号断言对象从 `invoke.end && invokeEndEntryId` 改为 `entry.yield` 事件：断言有且仅 1 条 `entry.yield`，且其 `invokeEndEntryId` 非空。
   - 「无接棒」表达从「无 `entry.yield` 事件」改为「`entry.yield` 的 `yieldTargets` 恰为 `["user"]`（无其他獭）」+ 仍断言无 `entry.retry`。
   - `invoke.end` 终态仍存在：断言有且仅 1 条 `invoke.end` 且 `status === "completed"`（只是不再断言它带 `invokeEndEntryId`）。
   - history 对齐断言：invoke_end entry 的 id 改用 `entry.yield` 事件的 `invokeEndEntryId`；`createdAt === endedAt` 时序对齐被丢弃——真因是 `endedAt` 语义解耦：旧协议 `closeYieldTurn` 里 `endedAt: end.createdAt`（指向 invoke_end entry 的创建时刻），新协议 `emitInvokeEnd` 里 `endedAt: new Date().toISOString()`（emit 时刻），不再等于 entry 的 `createdAt`，时序对齐失去可对齐的 entry 时刻锚点，故降级为「id 对齐 + `entryType === "invoke_end"` 存在性」断言（此项弱化见 PR body 测试改动声明）。
2. `tests/capability/memory-relations.capability.test.ts`（AT-13 夹具）：删除 frontmatter 里的 `status: draft` 行。

## 验证

修复后实跑（worktree，config.test.local.yaml 已就位，录音网关 + 真 app + 真 DB）：

```
npx vitest run tests/capability/model-visible-parity.capability.test.ts tests/capability/memory-relations.capability.test.ts --config vitest.capability.config.ts
→ Test Files 2 passed (2)；Tests 9 passed (9)
```

失败证据（修复前，固化于排查阶段）：
- A3：「expected [] to have a length of 1 but got +0」（`invoke.end` detail）+「expected 2 to be 4」
- AT-13：「expected +0 to be 1」（synced）

修复后上述命令 9/9 全绿。

## 影响范围

- 仅两个 capability 测试文件的断言/夹具，零生产代码改动。
- 不改变任何运行时行为；不触碰 2160 的 yield 语义与 #2054 的 status 退役决策。

## 关闭标准（issue #2167）

- main 上 `npx vitest run tests/capability/model-visible-parity.capability.test.ts tests/capability/memory-relations.capability.test.ts --config vitest.capability.config.ts` 全绿——本 PR 已达成。
- 确认 2160 合入时为何 CI 未拦：capability 采样层 CI 是否不跑——本 PR 未涉及，属 issue 内记录项，不在本次测试修复范围内。
