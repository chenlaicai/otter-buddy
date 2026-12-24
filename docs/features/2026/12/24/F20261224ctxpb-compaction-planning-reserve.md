---
id: F20261224ctxpb
title: 压缩规划预留对齐模型默认输出额度，避免压缩候选被最终预算闸误杀
summary: 修复 pi-durable 预算补丁中 ordinaryPlanningReserve 用 policy.reserveTokens 封顶规划预留、而 pi-ai 默认按 model.maxTokens 构造请求输出字段的口径错位；规划与保护段预检改用显式 stream maxTokens 或模型默认 maxTokens，保留最终载荷闸与原始输出上限不变。
change_type: fix
capability_test: "n/a: 纯代码预算口径修复（A 类），不改变 prompt 或工具选择逻辑；由 durable Harness 端到端夹具测试与既有压缩测试覆盖"
created_at: 2026-12-24
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
intent:
  problem: "k3.2-flash（contextWindow=262144，maxTokens=128000）未配置 stream.maxTokens 时，pi-ai 在线缆请求写入 max_output_tokens=128000，但压缩规划只按 16384 预留；正常压缩保留大 pending 工具尾后生成候选，最终载荷闸按 128000 输出额度核验失败，未提交压缩头且本轮 unanswered/model_error。"
  expected_effect: "未显式配置 stream.maxTokens 时，ordinaryPlanningReserve 返回模型有效默认输出上限（model.maxTokens>0 时为 model.maxTokens，否则回退 policy.reserveTokens）；显式配置时返回 options.maxTokens。超出该预留的大 pending 工具段在生成前走既有打捞压缩并成功续答，最终闸仍能拒绝 hook 放大后的超预算候选且不提交头。"
  verify_by:
    type: behavior_check
---

## 现场证据与根因

### 现场锚点

- 房间「严重问题3」对应的獭会话库：`data/durable-sessions/769a58c5-2d50-4bc6-9860-f31dec1c5ce6.sqlite`。
- `tasks.id=5341`（`pi.generation`）终态失败：`[context-budget] prepared provider request exceeds the context window estimate`，`detail.reason=model_error`；`entry.id=5343` 的 `durationMs=9`，`api=openai-responses`、`provider=k3.2-flash`、`model=k3.2-flash`。
- 同一轮 `tasks.id=5342`（`pi.compaction`，`reason=threshold`）已完成摘要并返回候选：`firstKept=5091`。保留区间（5091 之后至生成截止）有 124 个带 `model` 的条目，`model` 字段 JSON 合计约 492 KB。
- 该压缩头未在失败请求中提交；随后用户重试触发了更紧的压缩并成功返回模型答案，因此现场不是永久死锁，而是压缩候选被误杀后白耗一次摘要并失败一轮。

### 两套预留为什么错位

1. `src/frameworks/agent/durable-harness-options.ts` 的 `settings.stream` 只配置超时和重试，不设置 `maxTokens`。
2. pi-ai `api/simple-options.js` 的 `buildBaseOptions` 使用 `options?.maxTokens ?? model.maxTokens`；`openai-responses.js` 因而构造显式 `max_output_tokens`（本例模型模板 `maxTokens=128000`）。
3. 本仓既有 SDK 补丁的 `assertPayloadBudget` 优先读取 `payload.max_tokens / max_completion_tokens / max_output_tokens`，只有请求体缺少这些字段时才使用传入的 fallback reserve。因此最终闸实际预留的是 **128000**，不是函数调用点的 fallback。
4. 但补丁里的 `ordinaryPlanningReserve` 写成 `Math.min(options?.maxTokens ?? Infinity, model.maxTokens > 0 ? model.maxTokens : Infinity, policy.reserveTokens)`，在 `policy.reserveTokens=16384` 时把规划预留压到 **16384**。
5. 结果：规划与压缩选点认为约 492 KB 的 pending 工具尾能在 16K 预留内容纳，正常阈值压缩保留了它并产出候选；候选进入适配器后带着 128K `max_output_tokens`，最终载荷闸按 2.8 字节/token 估算，输入估算加 128K 预留超过 262K 窗口，拒绝提交候选并判 generation 失败。

> 排查过程中曾怀疑“最终闸误把未显式传 maxTokens 的请求按 model.maxTokens 兜底，而载荷里没有输出字段”。核对 `assertPayloadBudget` 与 pi-ai `buildBaseOptions` 后确认：该请求经 pi-ai 默认填充后载荷已有 128000 输出字段，最终闸读取的是这个显式字段；错位在规划函数把预留压小，而非最终闸 fallback 误算。因此本修复不降低最终闸预留、不改请求 `maxTokens`。

## 方案与取舍

只改 SDK 补丁 `compaction.js` 的 `ordinaryPlanningReserve` 一行：

- 原：`Math.min(options?.maxTokens ?? Infinity, model.maxTokens > 0 ? model.maxTokens : Infinity, policy.reserveTokens)`
- 新：`options?.maxTokens ?? (model.maxTokens > 0 ? model.maxTokens : policy.reserveTokens)`

行为链：

- 显式设置 `stream.maxTokens` 时按显式值预留；未设置时按 pi-ai 默认采用的 `model.maxTokens` 预留（`model.maxTokens<=0` 时回退 `policy.reserveTokens`）。
- 规划预留与请求声明的输出额度一致后，若当前未答工具段本身放不进该预留，生成前已有的保护段检查会走 `salvageCut` 打捞压缩，保留有界协议完整尾段并摘要前文，再带着同一 `maxTokens` 成功续答。
- `assertPayloadBudget`、候选提交原子性、摘要请求预算和工具结果保护均不改。规划后才发生的 `beforeProviderRequest` hook 放大仍由最终载荷闸拦截，且不提交压缩头。

### 设计取舍与机制判定

- 修法：修法决策树①既有机制语义内修（`Modification-Class: narrow-fix`）。
- 机制识别检查点逐项判定：不新增配置字段/枚举/开关；不新增状态生命周期；不新增定时任务/后台进程；不新增信号类型/消息格式；不新增持久化存储；不新增被持久记忆并影响后续行为的决策分支（仅运行时预算数值）；不新增跨模块调用路径。七项均未命中，无净新增机制。
- 最简实现检查：只改一处已有纯函数公式并补测试，不改接口、配置或状态结构，已过最简检查。
- 被否替代一：把最终载荷闸的 fallback 降到 `ordinaryPlanningReserve`。被否原因：载荷已带显式 128K 输出字段时 fallback 根本不会生效；即便生效，也会用 16K 预留放过带 128K 输出额度的请求，违背最终闸覆盖适配器实际输出额度的设计。
- 被否替代二：把主请求 `maxTokens` 强制压到 16K 让候选通过。被否原因：会悄悄砍小模型回答与思考预算，改变用户可观察输出能力。
- 代价（不写成收益）：`model.maxTokens` 大于 `policy.reserveTokens` 的模型会更早触发保护段打捞或更紧切点，更多原文进入摘要而非原样保留在尾部；源条目仍在归档中可检索。

## 负向验收：破坏或改变了什么旧契约

- 改变了旧代码隐含的“只要未显式设置 `stream.maxTokens`，规划预留就不超过 `policy.reserveTokens`”这一行为假设。该假设与 pi-ai 默认向线缆发送 `model.maxTokens` 的事实不一致，本 PR 有意不保留。
- 不破坏的保护：显式 `stream.maxTokens` 仍优先；模型默认输出上限不被下调；真超预算的候选仍拒绝且不推进压缩头；摘要失败、取消与工具回放语义不变。

## 测试调整理由

修复公式先在独立实现提交中与新增回归用例一起落地，新增回归用例本身从红灯到绿灯未改断言；下列两条既有用例因保护段按真实输出额度提前判定为不可打捞而在预检阶段失败，按排查纪律独立提交调整并在下表说明。

| 文件 / 用例 | 原断言 → 新断言及理由 |
|---|---|
| `durable-compaction-budget.test.ts` / 原 `does not commit a compaction head when the real continuation budget rejects it`（`expandContinuation=false/true`） | 原断言“先发 summary:200，再由最终闸拒绝” → 新断言“只发 normal:200，在预检阶段以 `[context-budget]` unanswered 失败”。模型 `maxTokens=64_000` 与 5×123KB 保护工具段对齐后，保护段在规划阶段已超过输出预留且整轮工具不可分，提前拒绝避免了原先白耗一次摘要；未提交压缩头、5 条工具结果完整、工具未重放等核心断言原样保留。 |
| 新增 `still rejects a hook-expanded candidate at the final payload gate after a summary` | 补足上述两条不再覆盖的“摘要已生成后由最终载荷闸拒绝”分支：候选规划预算内可过，但 `beforeProviderRequest` hook 增加 600KB 后超预算，必须报 `prepared provider request exceeds the context window estimate`，且不提交压缩头。 |

## Acceptance Test

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 事故同型：128K 默认 `maxTokens` + 256K 窗口 + 大 pending 工具段 | `npx vitest run tests/frameworks/agent/durable-compaction-budget.test.ts -t "large pending tool span"` | 修复前同一用例返回 `unanswered`、只有摘要请求、无压缩头；修复后 PASS：走 `overflow` 打捞、生成摘要并提交头、最终续答 `done` 且 `max_tokens=128_000` |
| 预检拦截不烧摘要 | 运行本文件 `rejects an unsalvageable continuation at preflight` 两条参数化用例 | 均 PASS：请求序列只有 `normal:200`，`summaryCount=0`，5 条工具结果与执行记录完整 |
| 规划后 hook 放大仍由最终闸拒绝 | 运行本文件 `still rejects a hook-expanded candidate at the final payload gate after a summary` | PASS：摘要返回 200 后候选在本地最终闸失败，`summaryCount=0` |
| 回归与类型检查 | 运行 `npx vitest run tests/frameworks/agent/durable-compaction-budget.test.ts`、`npx tsc --noEmit`、`node scripts/check-sdk-patch.mjs` | 全部退出码 0 |
