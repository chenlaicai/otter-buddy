---
id: F20261228lksub
title: 锁超时降级 pool-unavailable healing 补子原因可观测（阶段 1 不改行为）
summary: 在 pi-session-factory 的锁超时降级与委托 followUp 内部把「池不可用」细分为具体子原因写入 healing context.subReason（serial-yield-skipped / handoff-mode / pool-missing / session-not-streaming / delegate-gate-mismatch / sdk-disposition-not-queued / sdk-followup-error），保持 followUp 公开布尔返回、单件排队/丢弃行为、抛错文案与 healing description/context.reason 完全不变，使后续裁决排队/延迟重排前能区分设计性禁借用与瞬时空窗。
change_type: fix
created_at: 2026-12-28
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
capability_test: "n/a: 内部私有返回结构与 healing context 附加字段，由 tests/frameworks/agent/invoke-lock-degradation.test.ts 直接验证各分支 subReason 与行为不变"
modules: [src/frameworks/agent]
tags: [session-lock, pool-unavailable, observability, healing]
intent:
  problem: "#2318 的 pool-unavailable healing 把两类完全不同的失败混在同一条 description 与 context.reason 下：①serialYield 交棒按设计跳过 followUp（如不可借用的独立 reviewer 连跑 48 分钟，后续交棒 30s 等锁超时直接判死）；②普通调用尝试 followUp 但池缺失/非流式/执行机闸/SDK disposition 失败。台账无法区分两者，直接放开 serialYield 排队又会破坏 F20261215rcvbt 的隔离语义。"
  expected_effect: "pool-unavailable healing 的 context 额外携带精确 subReason；既有排队成功路径返回 { text: '', queued: true }、既有失败路径抛同文案错误、公开 followUp 返回布尔不变，既有测试与新增 5 个子原因用例全绿。"
  verify_by:
    type: behavior_check
---

# 锁超时降级 pool-unavailable 子原因可观测（阶段 1）

## 预注册（排查动手前冻结）

- **预期根因方向**：锁 30s 超时进入 `degradeLockTimeout` 后，一类被 `!options?.serialYield` 跳过 `followUp`（交棒/精确交接路径），另一类 `followUp` 在 `enqueueDelegatedFollowUp` 内因池条目、流式态、执行机/会话闸或 SDK 返回非 `queued` 而返回 false；两类共用同一 healing 文案导致看似「池不可用却无解释」。
- **验证标准**：从 DB 读到近期 `pool-unavailable` 对应 invoke 均为约 30s 超时且 `tool_call_count=0`，且代码中 `serialYield` 分支与 `enqueueDelegatedFollowUp` false 分支在 `:1079` / `:2008` 确实存在；用真实锁超时测试能分别复现 `serialYield` 不调用 SDK `followUp` 与池缺失走 `followUp` 返回 false。
- **放弃条件（最强反例）**：若 12-26 复发记录实际是 handoff 冻结窗或锁已被新 epoch 合法 steal 后注入旧世导致，则改查交接锁管理器而非 `degradeLockTimeout`。

## 证据与结论（预期 vs 实际：预期命中）

只读核查（详见 #2318 评论，主仓 `origin/main` `7c3b89d3` 锚点）：
- 复发未随 F20261224dqrem 消失：`healing_events` 中该 description 精确匹配 12-26 仍有 2 条（`9a2c8a3a` / `81c5c311`）。
- 两条 12-26 事件对应 invoke `277624bf` / `c0691290`：`traceSource: chain`、`assignmentRole: reviewer`，起止均恰好 30.0s、`tool_call_count=0`，失败落 `[错误] 目标海獭状态异常，消息未能送达，请稍后重试`。同 otter 前一个 reviewer invoke `de428667` 从 06:15:19 持锁跑到 07:03:09（48 分钟）。
- 机理 1（`src/frameworks/agent/pi-session-factory.ts:1079`）：`!options?.serialYield` 由 `afeb8949d`（PR #2198 / F20261215rcvbt）加入，为禁止跨模式重投；而 `dispatch-chain-engine.ts:485` 在 `liveRoute` 回退串行时也设 `serialYield: true`，独立 reviewer 因 `yieldHolderExcluded`（`pi-session-factory.ts:1670`、`:1987`）不能被 `admitCommittedYield` 借用，撞长任务必在 30s 后落入 `pool-unavailable`。
- 机理 2（`pi-session-factory.ts:2008-2036` 原实现）：`enqueueDelegatedFollowUp` 把池缺失、非流式、闸拒绝、SDK 未 queued、异常全部折叠成 `boolean false`。
- 实际对照：命中预期方向（①②均存在且混写同一台账）；补充事实——调用方并非完全「无回执」，而是拿到失败 invoke 与会话内系统错误条，缺的是自动延迟重排与原因区分。

## 本 PR 范围（修法决策树① narrow-fix：阶段 1 只做可观测）

- 只改 `src/frameworks/agent/pi-session-factory.ts`：
  - `degradeLockTimeout` 非 `serialYield` 分支直接取 `enqueueDelegatedFollowUp` 的结构化结果，失败把 `subReason` 写入 `context.subReason`；`serialYield` 分支写 `serial-yield-skipped` 且仍不调用 SDK `followUp`。
  - `enqueueDelegatedFollowUp` 返回 `{ ok: true } | { ok: false; subReason }`，`followUp` 公开入口 `.then(outcome => outcome.ok)` 映射回 `Promise<boolean>`（handoff 检查并入私有方法，行为与原先一致）。
  - `recordLockDegradation` 第 4 参由 `queued: boolean` 收为 `state: { queued: boolean; subReason?: string }`（满足 max-params ≤5）；`description`、`context.reason`、`context.queued` 原值不动，仅 `pool-unavailable` 多一个 `context.subReason`。
- **刻意不改**：不放开 `serialYield` 的 followUp 排队（保护 exactHandoff / signalClaim / 独立 reviewer 隔离）；不改 30s 超时与锁接管判据；不新增自动重排状态机（阶段 2 候选方向在 #2318 评论列出，待子原因数据与裁决）。
- 子原因枚举：`serial-yield-skipped`、`handoff-mode`、`pool-missing`、`session-not-streaming`、`delegate-gate-mismatch`、`sdk-disposition-not-queued`、`sdk-followup-error`。

## Verification

- 红：实现前在 `invoke-lock-degradation.test.ts` 新增 5 个分支用例 → 5 failed / 10 passed（`/tmp/2318-red.log`，失败原因均为 `subReason` 为 undefined 而非预期值）。
- 对抗审视第 1 轮处置（仅建议 2 条）：补齐剩余 2 个子原因断言用例——`handoff-mode`（构造 `SessionLockConflictError(handoffMode=false)` 且抛出后置位交接标志的竞态时序，验证走 `pool-unavailable` + `subReason=handoff-mode` 且不注入旧 session）与 `sdk-followup-error`（SDK `followUp` reject 时 healing subReason 与公开布尔 false 双断言），并在 `handoff-mode` 分支补竞态窗口语义注释；现 7/7 子原因均有断言，`invoke-lock-degradation.test.ts` 17/17 通过。
- 绿：实现后同文件 15/15 passed（`/tmp/2318-green.log`）；`npx eslint` 改动文件 0 error；`npx tsc --noEmit` rc=0。
- 周边回归：`tests/frameworks/agent/` 目录首轮 84 passed / 3 failed（8 例失败为 worktree 未 build `dist/` 导致 durable SIGKILL fixture 与 bge-m3-worker 产物缺失，与改动无关）；`npm run build` 后重跑 4 个文件（`durable-model-visible` / `durable-runtime` / `mcp-oauth` / `invoke-lock-degradation`）：71 passed / 1 failed——唯一失败 `mcp-oauth.test.ts:322` 为本地 macOS 环境特有（`trustedMacPixsoEnabled()` 为真使 `mcp-oauth.mjs` 走 `sessionDir` 分支，worktree 无 `data/sessions` 配置而抛 `McpOAuthError('config')` 而非预期的 `'isolation'`），与 `pi-session-factory.ts` 无引用关系，交由 CI（Linux runner）权威核验。

## Rollback

`git revert` 本 PR squash commit 即恢复原布尔私有返回与无 subReason 的 context；已落 healing 行的 `context` 含附加字段向后兼容（读取方按需取值），无需数据迁移。
