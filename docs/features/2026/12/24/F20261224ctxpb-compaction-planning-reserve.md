---
id: F20261224ctxpb
title: 压缩规划预留对齐模型输入感知的线缆输出额度，避免压缩候选被最终预算闸误杀
summary: 修复 pi-durable 预算补丁中 ordinaryPlanningReserve 用 policy.reserveTokens 封顶规划预留、而 pi-ai 默认按 model.maxTokens 并经输入感知收缩后写线缆输出字段的错位；规划取显式 stream maxTokens 或模型默认 maxTokens，并在 fitsContinuation 内按 pi-ai 同口径输入余量收缩输出预留，对 JSON 字节预算能容纳输入与常规 reserveTokens 下限的不可打捞保护段豁免预检硬拒，并将上限经 streamOptions.maxTokens 入口交给 pi-ai 适配器原生组装载荷（保留 thinking 预算等字段联动约束），在 onPayload 对实际序列化载荷强制执行同一最终载荷闸后再发送，模型原始输出上限不变。
change_type: fix
capability_test: "n/a: 纯代码预算口径修复（A 类），不改变 prompt 或工具选择逻辑；由 durable Harness 端到端夹具测试与既有压缩测试覆盖"
created_at: 2026-12-24
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
intent:
  problem: "k3.2-flash（contextWindow=262144，maxTokens=128000）未配置 stream.maxTokens 时，pi-ai 在线缆请求写入输出额度（默认基准 128000，大输入时按输入余量下调），但压缩规划只按 16384 预留；正常压缩保留大 pending 工具尾后生成候选，最终载荷闸按线缆输出额度核验失败，未提交压缩头且本轮 unanswered/model_error。"
  expected_effect: "未显式配置 stream.maxTokens 时，规划请求预算取模型有效默认输出上限（model.maxTokens>0 时为 model.maxTokens，否则回退 policy.reserveTokens），显式配置时取 options.maxTokens，并按当前规划上下文输入余量收缩到 pi-ai 将发出的线缆输出预留：放不进真实输出预留的大 pending 工具段在生成前走打捞压缩并成功续答；输入小、输出上限等于窗口的模型正常发送而不被预检误拒；不可打捞的 50k–54k 级 ASCII 保护输入虽被常规预检的口径差误拦，但在 JSON 字节预算下输入与常规预留均放得下，跳过预检硬拒并在发请求前把线缆输出额度上限经 pi-ai 原生参数收敛到最终闸可通过的范围后正常续答（200/done）；显式 thinking 预算模式下由 pi-ai 适配器保持 budget_tokens 小于 max_tokens 的合法组合；630k 字符级输入同样通过最终闸且 200/done；700k 字符级输入与工具段本身超窗的不可打捞段在预检本地拒绝、零请求发出；hook 放大后实际载荷若超预算也在 onPayload 被本地拒绝、零请求发出；最终闸仍能拒绝 hook 放大后的超预算候选且不提交头。"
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
2. pi-ai `api/simple-options.js` 的 `buildBaseOptions` 以 `options?.maxTokens ?? model.maxTokens` 为请求基准，并经 `clampMaxTokensToContext(model, context, maxTokens)` 按输入估算收缩：先从窗口扣除输入估算与安全余量（`max(4096, ceil(input*0.15))`），余量低于 32K 时退到 `min(32768, window - input - 4096)`，最后取 `min(maxTokens, max(1, room))`。`openai-responses.js` 将该结果写入显式 `max_output_tokens`（输入够小时即 `128000`）。
3. 本仓既有 SDK 补丁的 `assertPayloadBudget` 优先读取 `payload.max_tokens / max_completion_tokens / max_output_tokens`，只有请求体缺少这些字段时才使用传入的 fallback reserve。因此最终闸实际预留的是**线缆上的输出额度**（典型为 128K，大输入被收缩后更小），不是函数调用点的 fallback。
4. 但补丁里的 `ordinaryPlanningReserve` 写成 `Math.min(options?.maxTokens ?? Infinity, model.maxTokens > 0 ? model.maxTokens : Infinity, policy.reserveTokens)`，在 `policy.reserveTokens=16384` 时把规划预留压到 **16384**，且 `fitsContinuation` 不做输入感知收缩。
5. 结果：规划与压缩选点认为约 492 KB 的 pending 工具尾能在 16K 预留内容纳，正常阈值压缩保留了它并产出候选；候选进入适配器后带着约 128K 的 `max_output_tokens`，最终载荷闸按 2.8 字节/token 估算，输入估算加 128K 预留超过 262K 窗口，拒绝提交候选并判 generation 失败。

> 排查过程中曾怀疑“最终闸误把未显式传 maxTokens 的请求按 model.maxTokens 兜底，而载荷里没有输出字段”。核对 `assertPayloadBudget` 与 pi-ai `buildBaseOptions` 后确认：该请求经 pi-ai 默认填充后载荷已有输出字段，最终闸读取的是这个显式字段；错位在规划预留口径，而非最终闸 fallback 误算。因此本修复不降低最终闸预留、不改模型 `maxTokens`。

## 方案与取舍

改动 SDK 补丁 `compaction.js`（`ordinaryPlanningReserve` 与 `fitsContinuation`）和 `generation.js` 一处同口径 fallback 复用：

- `ordinaryPlanningReserve` 返回请求基准输出预算：`options?.maxTokens ?? (model.maxTokens > 0 ? model.maxTokens : policy.reserveTokens)`（显式 `stream.maxTokens` 优先，未设置取模型默认 `maxTokens`）。
- `fitsContinuation` 不再把该基准值原样当固定加数，而是经新增私有 helper `planningOutputReserve` 按当前规划消息集估算输入并做与 pi-ai `clampMaxTokensToContext` 相同的窗口收缩（margin 取 `max(4096, ceil(input*0.15))`，`room < 32768` 时回退 `min(32768, window - input - 4096)`，再取 `min(reserve, max(1, room))`），最后仍用 `fitsJson`（2.8 字节/token + 512 固定余量 + 收缩后预留 ≤ 窗口）判定。
- `planningOutputReserve` 的输入估算用 `estimateMessageTokens` 对规划消息逐个求和（含合并后的 system 与 `toolsAdded`），**不使用 last-assistant usage 锚点**：压缩摘要的时间戳晚于保留前缀中的助手消息，pi-ai 在真实续答上下文里同样会因摘要插入而放弃旧 usage 锚点改用逐条估算；规划侧直接固定用这个口径，可保证摘要生成前后两次 `fitsContinuation` 检查口径一致、单调可比，不随 usage 锚点有无而跳变。
- 保护段预检的不可打捞豁免与发送前收敛（`generation.js` + `fitsContinuation` 的 `wireClampFloor` 分支 + `wireClampMaxTokens`）：当保护段未过常规 `fitsContinuation` 且不可打捞（`salvage` 不存在、已做过一次压缩或摘要后仍放不下）时，仅当 `candidate === undefined` 且 `fitsContinuation(resolved, replay, pendingKept, reserve, undefined, policy.reserveTokens)` 返回 true 才置 `allowWireClamp = true`（跳过本次预检硬拒与打捞，写入 request checkpoint 的 `allowWireClamp` 字段；`threshold === "blocking"` 阈值压缩策略保持不变），否则照旧 `failModelError` 在预检本地拒绝、不发请求。
  - 预检豁免判据只用单一 `fitsJson` 口径：`jsonBytes(value)/2.8 + 512 + policy.reserveTokens <= contextWindow`（即输入 JSON 字节估算加常规预留与固定余量能放进窗口），不再混用字符估算与字节估算。
  - 发送前额度注入与最终核验：在 `request` 阶段、`beforeRequest` hook 应用 `messages` 之后、`streamResponse` 调用之前，当 `allowWireClamp === true` 时计算 `wireClampMaxTokens(model, messages, reserve, thinkingLevel, streamOptions?.thinkingBudgets)` 并作为 `options.maxTokens` 传给 pi-ai：
    - `wireClampMaxTokens` 按 `messages` 的实际 JSON 字节估算预留 `2 * REQUEST_RESERVE_TOKENS`（其中一份覆盖 `fitsJson` 的 512 余量，另一份预留给 `value` 未包含的 tools 与 provider envelope 字段，最终精确字节仍由 `assertPayloadBudget` 复核）得到 `wireCap`，再减去预算式 thinking 预算 `T`（`thinkingBudgetForLevel`），返回 `max(1, min(reserve, wireCap - T))`。pi-ai 的 `adjustMaxTokensForThinking` 会把 `thinkingBudget` 加回 `options.maxTokens` 并生成 `thinkingBudgetTokens = min(T, max(0, maxTokens - 1024))`，因此 `options.maxTokens = wireCap - T` 使线缆 `max_tokens` 不超过 `wireCap` 且 `budget_tokens < max_tokens` 由 pi-ai 适配器原生保证；自适应 thinking、嵌套 `inferenceConfig.maxTokens` 等非顶层字段形状也全部由各适配器自己处理，不在 `onPayload` 里对序列化 payload 做事后字段手术。
    - `onPayload` 中（`providerPayload` 即 `beforeProviderRequest` hook 之后、HTTP 发出之前），对 `candidate === undefined && allowWireClamp === true` 调用与候选路径同一个 `assertPayloadBudget(model, final, ordinaryPlanningReserve(model, streamOptions, policy))` 并 `throwIfAborted()`，原样返回 `final`。若 hook 放大（如 `beforeProviderRequest` 在 pi-ai 算完额度后再注入）导致真实载荷超出 `fitsJson`，本地直接抛错、零 HTTP 请求发出。
- `generation.js` 候选最终闸调用的 fallback 实参改为直接调用 `ordinaryPlanningReserve(model, streamOptions, policy)`（原内联表达式完全相同，仅消除重复写法，fallback 只在载荷无显式输出字段时使用）。

行为链：

- 输入较小而 `model.maxTokens` 接近甚至等于窗口（如 `maxTokens=262144` 对 262K 窗口）时，pi-ai 会把线缆输出字段收缩到窗口剩余空间；`planningOutputReserve` 同步收缩，短请求不会被固定大预留误拒。
- 大 pending 工具段或压缩保留尾在输入余量下仍挤占模型默认输出空间（如 128K）时，规划侧提前判为放不下：保护段预检走既有 `salvageCut` 打捞压缩，选点阶段优先选更紧切点，避免产出“规划放行、最终闸误杀”的候选。
- `assertPayloadBudget` 的判定公式、候选提交原子性、摘要请求预算和工具结果保护均不改。规划后才发生的 `beforeProviderRequest` hook 放大仍由最终载荷闸拦截，且不提交压缩头。

### 设计取舍与机制判定

- 修法：修法决策树①既有机制语义内修（`Modification-Class: narrow-fix`）。
- 机制识别检查点逐项判定：不新增配置字段/枚举/开关；不新增状态生命周期；不新增定时任务/后台进程；不新增信号类型/消息格式；不新增持久化存储；不新增被持久记忆并影响后续行为的决策分支（仅运行时预算数值）；不新增跨模块调用路径（`planningOutputReserve` 为补丁内私有纯函数）。七项均未命中，无净新增机制。
- 最简实现检查：改动集中在既有纯函数 `ordinaryPlanningReserve` / `fitsContinuation` 与一个内部计算函数，不改导出接口签名、配置或状态结构，已过最简检查。
- 被否替代一：把最终载荷闸的 fallback 降到 `ordinaryPlanningReserve`。被否原因：载荷已带显式输出字段时 fallback 不会生效；即便生效，也会用 16K 预留放过实际带更大线缆输出额度的请求。
- 被否替代二：把主请求 `maxTokens` 强制压到 16K 让候选通过。被否原因：会悄悄砍小模型回答与思考预算，改变用户可观察输出能力。
- 被否替代三：`ordinaryPlanningReserve` 固定返回 `model.maxTokens` 且 `fitsContinuation` 不做输入收缩。被否原因（首轮异体审视严重发现 1 实证）：当 `model.maxTokens == contextWindow` 时任何非空输入都会被固定满额预留误判超窗，原本 `max_tokens` 被 pi-ai 自动收缩后可正常发送的短请求变成零请求 `unanswered`。
- 被否替代四：在 `fitsContinuation` 内直接调 `clampMaxTokensToContext`（基于 `estimateContextTokens` 的 usage 锚点输入估算）。被否原因：规划摘要前后有无摘要消息会切换 usage 锚点、且输入估算超窗时被 `max(1, room)` 钳成 1 导致输出预留塌缩（1 token）放行，摘要前放行、摘要后才拒绝。
- 被否替代五：仅用字符口径收缩预留 + `fitsJson` 做唯一预检判据，不为不可打捞保护段提供线缆 clamp 豁免（即第二轮 delta 复审前的 `c5884d6dd` 状态）。被否原因（第二轮 delta 严重发现实证）：`fitsJson` 的输入按 JSON 字节 / 2.8 估算（偏保守），而 `planningOutputReserve` 按 `estimateMessageTokens` 字符估算（对纯 ASCII 偏低约 25%），两套输入口径相加在 50k–54k 个 ASCII 字符的单条用户输入下比窗口多约 200 token（实测 52,000 字符时 `charTokens=14,931`、`jsonTokens=18,720`、`outputReserve=243,117`，和为 `262,349 > 262,144`），预检在 `salvage` 不存在时直接 `failModelError`，而基线实际发出 `max_tokens=243,117` 并 `done`。也不能把 `planningOutputReserve` 的输入改成 `jsonTokens` 统一口径：此时 `input + room ≈ window - margin` 恒小于窗口，会导致所有输入都过得了预检，失去对大保护段提前拒绝的意义。
- 被否替代六：豁免路径只查字符口径或零预留 `fitsJson` 后原样透传 pi-ai 输出的 `max_tokens`（即 `5ac1c38cf` 的实现，第三轮 delta 严重发现）。被否原因：pi-ai `clampMaxTokensToContext` 按 `chars/3.5` 估算纯 ASCII 输入偏低约 22%，630k/700k 字符输入分别给出 `max_tokens=55,058`/`32,768`，且最终闸 `assertPayloadBudget` 只在 `candidate !== undefined` 分支调用，与 `allowWireClamp` 要求的 `candidate === undefined` 互斥，导致已知超窗请求实际发给供应商并收到夹具 400。
- 被否替代七：豁免请求在 `onPayload` 里只改写顶层 `max_tokens` 向下收敛（即 `34befc197` 的实现，第四轮 delta 严重发现）。被否原因：只降总上限不动适配器已组装好的 `thinking.budget_tokens`，会把 Claude 预算式推理变成 `budget_tokens(16,384) > max_tokens(4,241)` 的非法组合而收到供应商 400；且只认顶层字段、无法覆盖 Bedrock 等 `inferenceConfig.maxTokens` 嵌套字段。改由 `options.maxTokens` 入口交给 pi-ai 适配器统一组装根治两者。
- 代价（不写成收益）：`model.maxTokens` 大于 `policy.reserveTokens` 的模型，大工具段会更早触发打捞或更紧切点，更多原文进入摘要而非原样保留在尾部；源条目仍在归档中可检索。

## 负向验收：破坏或改变了什么旧契约

- 改变了旧代码隐含的“只要未显式设置 `stream.maxTokens`，规划基准预留就不超过 `policy.reserveTokens`”这一行为假设。该假设与 pi-ai 默认按 `model.maxTokens` 构造并收缩线缆输出额度的事实不一致，本 PR 有意不保留。
- 不破坏的保护：显式 `stream.maxTokens` 仍优先；模型默认输出上限不被下调；真超预算的候选仍拒绝且不推进压缩头；摘要失败、取消与工具回放语义不变。

## 测试调整理由

实现改动与新增回归用例同 commit 落地（首轮实现单独成 commit，本轮审视修复与新增用例单独成 commit）；新用例自身断言未改，先红后绿。两条既有用例在首轮实现 commit 后的独立测试 commit 中调整，理由如下。

| 文件 / 用例 | 原断言 → 新断言及理由 |
|---|---|
| `durable-compaction-budget.test.ts` / 原 `does not commit a compaction head when the real continuation budget rejects it`（`expandContinuation=false/true`） | 原断言“先发 summary:200，再由最终闸拒绝” → 新断言“只发 normal:200，在生成 `prepare` 保护段预检以 `protected user and tool turn exceeds the context window`（`[context-budget]`）unanswered 失败，且不产生任何摘要请求”。模型 `maxTokens=64_000` 与 5×123KB 保护工具段对齐后，保护段在规划阶段已超过收缩后输出预留且整轮工具不可分，提前拒绝避免白耗摘要；未提交压缩头、5 条工具结果完整、工具未重放等核心断言原样保留。 |
| 新增 `still rejects a hook-expanded candidate at the final payload gate after a summary` | 补足上述两条不再覆盖的“摘要已生成后由最终载荷闸拒绝”分支：候选规划预算内可过，但 `beforeProviderRequest` hook 增加 600KB 后超预算，必须报 `prepared provider request exceeds the context window estimate`，且不提交压缩头。 |
| 新增 `shrinks the planning reserve with pi-ai's input-aware output clamp when model maxTokens equals the window` | 覆盖首轮审视发现 1 的回归缺口：`model.maxTokens=262_144`（等于窗口）+ 短输入。修复前红灯：`shape` 为 `[]`（零请求，预检误拒 `unanswered`）；修复后绿灯：`normal:200`、`done`、`summaryCount=0`，实际发出 `max_tokens` 在 `(0, 262144)` 区间内。 |
| `durable-compaction-budget.test.ts` 的 `Scenario` 类型与 `run` 辅助函数 | 仅新增可选入参 `userText`（缺省仍为常量 `CURRENT`），`conv.submit` 与原文保留断言共用该值；所有既有断言原样保留、未削弱。 |
| 新增参数化 `does not preflight-reject a %d-byte ASCII input accepted by pi-ai clamp and the final budget`（50,000 / 52,000 / 54,000） | 覆盖第二轮 delta 严重发现：`maxTokens=262_144` 满额窗口下 50k–54k ASCII 输入，`c5884d6dd` 实测 52,000 字符红灯 `[]` vs `["normal:200"]`；修复后三档均为 `normal:200`、`done`、`summaryCount=0` 且 `0 < max_tokens < 262144`，并断言实际发出请求体满足 `ceil(bytes/2.8) + 512 + max_tokens <= window`（证明发送前最终闸确实执行并通过）。 |
| 新增 `caps an unsalvageable 630k-character input to its fitting wire budget and verifies it before sending` | 覆盖第三轮 delta 严重发现 630k 反例：实际发出唯一一次 `normal:200`（不再收到 400），`max_tokens` 从 pi-ai 原算的约 55,058 收敛到约 36,430，`done`、`summaryCount=0`，且满足 `fitsJson` 预算。 |
| 新增 `rejects a 700k-character protected input locally without sending a request` | 覆盖第三轮 delta 严重发现 700k 反例：输入 + 常规 `reserveTokens` 下限超 `fitsJson` 预算，预检直接本地拒绝，`shape=[]`（零 HTTP 请求）、`unanswered`/`model_error`、`summaryCount=0`。 |
| 测试辅助扩展 `thinkingLevel`、`hookExpandInput`（可选，缺省关闭）与夹具 `budget_tokens < max_tokens` 校验 | 仅新增可选场景参数；当请求带 `thinking.budget_tokens` 时夹具强制校验 `budget_tokens < max_tokens` 否则返回 400，模拟 Anthropic 协议约束。 |
| 新增 `keeps explicit thinking budget below max_tokens on an exempted 630k-character input` | 覆盖第四轮 delta 严重发现的推理联动：`thinkingLevel: "high"`（预算 16,384）+ 630k 字符豁免输入，断言 `normal:200`/`done`、`0 < budget_tokens < max_tokens` 且满足 `fitsJson`。 |
| 新增 `keeps explicit thinking budget legal or rejects locally without requests when a request hook expands input` | 覆盖第四轮 review 精确复现场景（`thinkingLevel: "high"` + 630k 输入 + `beforeRequest` hook 注入 90,000 字符）：所有发出的请求均 200、合法 thinking 组合且过 `fitsJson`；若预算不足则本地 `model_error`（`[context-budget]`）拒绝且 `calls` 为空（零 HTTP 请求）。实测为本地拒绝、零请求发出。 |

## Rollback

补丁直接落在 `node_modules` 的运行文件上，且 `patch-package` 默认对打补丁失败只打印错误并退出 0（首轮审视严重发现 2 实证：还原 patch 文件后在已打补丁的 `node_modules` 上跑 `patch-package` 或 `npm install` 可能“成功退出但仍是新公式”）。因此回滚必须干净重装依赖并显式校验运行文件内容：

1. `git revert` 本 PR 合入提交，恢复基线 `patches/@earendil-works+pi-durable+1.10.0.patch`（或直接 checkout 修复前版本）。
2. 在仓库根目录执行 `npm ci` 清空重装 `node_modules`（`postinstall` 会对干净包重打基线补丁）；若在不完整目录上手工补打，必须用 `npx patch-package --error-on-fail`，禁止依赖裸 `npm install` 的退出码。
3. 校验运行文件确实回到旧公式后再重启服务：
   `grep -A 3 'export function ordinaryPlanningReserve' node_modules/@earendil-works/pi-durable/dist/harness/compaction.js`
   预期输出包含 `Math.min(options?.maxTokens ?? Infinity, model.maxTokens > 0 ? model.maxTokens : Infinity, policy.reserveTokens)`，且 `fitsContinuation` 中无 `planningOutputReserve`。
4. 重启服务进程，并确认进程启动时间晚于本次安装时间。

## Acceptance Test

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 事故同型：128K 默认 `maxTokens` + 256K 窗口 + 大 pending 工具段 | `npx vitest run tests/frameworks/agent/durable-compaction-budget.test.ts -t "large pending tool span"` | 修复前返回 `unanswered`、只有摘要请求、无压缩头；修复后 PASS：走 `overflow` 打捞、生成摘要并提交头、最终续答 `done` 且 `max_tokens=128_000` |
| 输出上限等于窗口的短请求不误拒 | 运行本文件 `shrinks the planning reserve with pi-ai's input-aware output clamp` | 修复前 `requests=[]` 红灯；修复后 PASS：`normal:200`、`done`、发出的 `max_tokens` 被 pi-ai 收缩到窗口内 |
| 预检拦截不烧摘要 | 运行本文件 `rejects an unsalvageable continuation at preflight` 两条参数化用例 | 均 PASS：请求序列只有 `normal:200`，`summaryCount=0`，5 条工具结果与执行记录完整 |
| 规划后 hook 放大仍由最终闸拒绝 | 运行本文件 `still rejects a hook-expanded candidate at the final payload gate after a summary` | PASS：摘要返回 200 后候选在本地最终闸失败，`summaryCount=0` |
| 50k–54k ASCII 保护输入不被双口径误拒且过最终闸 | 运行本文件 `does not preflight-reject a` 三组参数化用例 | PASS：`normal:200`、`done`、`summaryCount=0`、`0 < max_tokens < 262144`，且 `ceil(bytes/2.8)+512+max_tokens <= window` |
| 630k 不发出超窗请求、700k 预检本地拒 | 运行本文件 `caps an unsalvageable 630k-character input` 与 `rejects a 700k-character protected input` | PASS：630k 单次 `normal:200`/`done` 且输出预算收敛过最终闸；700k 零请求预检拒绝 |
| 显式 thinking 预算下豁免请求组合合法 | 运行本文件两条 `keeps explicit thinking budget` 用例（夹具强制 `budget_tokens < max_tokens`） | PASS：630k 单次 200/`done` 且 `budget_tokens < max_tokens`；630k+90k hook 本地拒绝零请求，无非法组合发出 |
| 回归与类型检查 | 运行 `npx vitest run tests/frameworks/agent/durable-compaction-budget.test.ts`、`npx tsc --noEmit`、`node scripts/check-sdk-patch.mjs` | 全部退出码 0 |
