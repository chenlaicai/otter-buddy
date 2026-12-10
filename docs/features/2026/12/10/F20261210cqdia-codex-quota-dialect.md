---
id: F20261210cqdia
doc_type: feature
change_type: fix
capability_test: "n/a: 纯代码路径（rate-limit-error 识别正则），非 prompt/skill 软代码，无 LLM 行为 golden 场景可跑；验证载体 = rate-limit-error.test.ts 新增 2 用例（修复前红/修复后绿）+ 既有 18 用例零回归 + tsc 0 error"
title: "Codex 配额耗尽方言识别：修复「usage limit has been reached」宾语在前语序未命中致首哑兜底链静默"
summary: "2026-12-09 Codex 渠道配额耗尽报「Codex error: The usage limit has been reached」（宾语在前、动词在后语序），matchRateLimitError 两条相关正则均要求动词在前或下划线连写，全部 MISS → 返回 null → healing 落账 / 会话告警 / 首哑兜底（F20260916fst4）/ 定时任务降级（F20260922smfb）四条下游全静默，检视獭首哑无人收尸。修复＝QUOTA_EXHAUSTED_PATTERNS 补一条双向语序正则（/usage[ _]?limit[^\n]{0,40}(reached|hit|exceeded)/i），其余行为零改动。同族第三次方言补丁（9/18 kimi、12/02 GLM、本次 Codex）。"
intent:
  problem: "Codex 渠道配额耗尽时报「Codex error: The usage limit has been reached」——usage limit 在前、动词 reached 在后；现有 /usage_limit_reached/i 要求下划线连写（原文空格分词）MISS，/(reached|hit|exceeded)[^\\n]{0,40}usage[ _-]?limit/i 要求动词在前 MISS。matchRateLimitError 返回 null，首哑信号不构造、大獭不被唤醒、healing 不落账，小獭首哑即死无人收尸。"
  expected_effect: "同一错误串（含 Durable turn unanswered: model_error 包裹形态）matchRateLimitError 返回 exhausted=true；首哑场景（count=1 + small + exhausted）重新触发大獭唤醒；既有方言（kimi 403 / GLM 1113 / OpenAI insufficient_quota）与瞬时限流负向用例全部零回归。"
  verify_by:
    type: behavior_check
    assertions:
      - "新增 2 用例修复前红（返回 null）/ 修复后绿（exhausted=true）"
      - "真实错误串实跑：Durable turn unanswered: model_error (\"Codex error: The usage limit has been reached\") → {exhausted:true}；裸文本 Codex error: The usage limit has been reached → {exhausted:true}"
      - "既有 18 用例零回归（kimi 403 / GLM 1113 / OpenAI insufficient_quota / 瞬时限流负向 / 非限流 null）"
      - "npx tsc --noEmit 0 error"
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
created_at: 2026-12-10
tags: [rate-limit, quota, first-dumb, codex, error-classification]
modules:
  - src/usecases/conversation/agent-turn-orchestrator/rate-limit-error.ts
  - tests/usecases/conversation/agent-turn-orchestrator/rate-limit-error.test.ts
---

## 预注册（排查阶段，HARKing 防护；本次如实记录）

- 我预期根因方向是：识别器正则表缺 Codex 方言（大獭亲查已给出精确锚点，本次独立复现确认）。
- 验证标准是：`matchRateLimitError` 对 Codex 方言原文返回 null，补正则后返回 `exhausted=true`。
- 若证据指向其他断点（如首哑判定 gate 缺失），则放弃原方向——实测未反转。

**预期 vs 实际**：命中。复现确认 `matchRateLimitError("Codex error: The usage limit has been reached")` 返回 `null`（修复前）；补正则后返回 `{"exhausted":true}`（修复后）。首哑兜底链代码完好（orchestrator.ts:363 `if (match?.exhausted)` → detectFirstDumb），断点纯在识别器。

## 问题现象

2026-12-09 15:16 新建检视獭（模型 codex）首次 invoke 即失败，invoke_end 条目 880：

```
[错误] Durable turn unanswered: model_error ("Codex error: The usage limit has been reached")
```

首哑信号未构造、大獭未被唤醒、healing 未落账——搭档 15:17 手动发现并要求换模型。对照：12/07 实现獭J kimi 429 首哑 → 换 codex 复活链完整生效（对话 ba86f8eb 实证），restart_otter 换模型能力本身正常；失效的是「识别 → 唤醒」上游环节。

## 根因分析（附 file:line）

`src/usecases/conversation/agent-turn-orchestrator/rate-limit-error.ts` 的 `QUOTA_EXHAUSTED_PATTERNS` 对 Codex 方言 `The usage limit has been reached` 全部 MISS：

- `/usage_limit_reached/i`（file line 23）要求下划线连写，Codex 原文是空格分词 `usage limit` → MISS
- `/(reached|hit|exceeded)[^\n]{0,40}usage[ _-]?limit/i`（file line 38）要求动词在前，Codex 语序是宾语在前（`usage limit ... been reached`）→ MISS

`matchRateLimitError` 返回 null → 三条/四条下游全静默：

1. **healing 落账**（orchestrator.ts:332 `if (match)` → recordRateLimitHealingEvent）
2. **会话告警**（orchestrator.ts:333 `notifyRateLimit`）
3. **首哑兜底**（orchestrator.ts:363 `if (match?.exhausted)` → detectFirstDumb → `_firstDumb` 挂载 → 大獭唤醒）
4. **定时任务降级**（scheduler-service.ts:2361 `matchRateLimitError(errorMessage)` → exhausted 才降级）

**这是同族第三次方言补丁**：9/18 kimi 403 `access_terminated_error`（F20260918k43q）、12/02 GLM 1113「余额不足」（F20261202qbaln）、本次 Codex。

## 设计取舍（第一性三关 + 机制判定）

### 第一关：这事存在吗——存在（独立复现确认）

用 tsx 实跑 terminal 形态原文，修复前两例均返回 null：

```
"Codex error: The usage limit has been reached" => null
"Durable turn unanswered: model_error (\"Codex error: The usage limit has been reached\")" => null
```

### 第二关：方向对吗——补正则（唯一可行），结构字段优先本次不可做

候选路径：

| 候选 | 结论 | 理由 |
|---|---|---|
| A. 补双向语序正则 | **采用** | 缺啥补啥，单文件改动，不碰接口 |
| B. 结构字段优先、文本兜底（issue 中期建议） | **本次不做，写 Discovered Issues** | 见下三点硬约束 |

淘汰 B 的三点硬约束（已核实 pi-ai `@earendil-works/pi-ai` 源码）：

1. **`matchRateLimitError` 收的是 `string` 终端形态**，不是错误对象。`code`/`status` 结构字段在 `formatProviderError` 压平时已丢失（rate-limit-error.ts:12-13 注释自述数据源是「formatProviderError 格式化后的终端字符串」）。
2. **Codex 的错误结构字段根本不被提取**。`CodexApiError`（openai-codex-responses.js:501）挂的是 `code` 字符串字段，但 `normalizeProviderError`（error-body.js）只探 `status`（HTTP 数字状态码，extractStatus）和 `body`（body/error.error/$response.body，extractBody）——**不探 `code` 字段**。Codex 走 websocket 事件流（非 HTTP 响应），无 status/body，压平后只剩 `message` 文本 `"Codex error: The usage limit has been reached"`。
3. **即便做了结构字段优先，Codex 本条仍要文本正则兜底**。Codex 的 `code` 来自 websocket 事件流的 `event.code`（openai-codex-responses.js:564 `Codex error: ${message || code || ...}`），是 Codex 引擎私有错误码，非 OpenAI API 标准 code 族（1310/insufficient_quota）。结构字段优先只能覆盖有标准 code 的 HTTP 路径，Codex 这条兜不住。

结论：结构字段优先需改上游 SDK（normalizeProviderError 增 code 提取）+ `matchRateLimitError` 签名（string → 结构化对象）+ orchestrator/scheduler 两个调用点，是明确的跨模块接口改动（远超 30 行），本次不做。

### 第三关：代价认了吗——正则表持续维护债（如实记录，非收获）

本次修复引入的债：`QUOTA_EXHAUSTED_PATTERNS` 是按 provider 方言逐家补洞的文本正则表，每家新文案都要搭档手动发现一次（同族三次实证）。这是**持续维护债**，本次补入第 15 条 pattern，债被延续而非消解。真正的根治是第二关的结构字段优先（中期），但需跨模块接口改动，不属本次小改范围。

### 机制判定（issue 驱动，未过 requirement-analysis，当场完成）

机制识别检查点逐项打勾：

- ☐ 新增配置字段/枚举/开关 —— 否
- ☐ 新增状态生命周期 —— 否
- ☐ 新增定时任务/后台进程 —— 否
- ☐ 新增信号类型/消息格式 —— 否
- ☐ 新增持久化存储 —— 否
- ☐ 新增决策分支（结果被记住并影响后续）—— 否（补正则只扩展既有匹配逻辑对更多文本返回 exhausted=true，不写库/不新增分支）
- ☐ 新增跨模块调用路径 —— 否（只改 rate-limit-error.ts 内部正则表 + 测试）

**全部未命中 → 默认走修法决策树 ①②③**。本次选 **①（在既有机制语义内修，缺啥补啥）**——补一条 Codex 方言正则即既有识别机制的语义内扩展。`Modification-Class: narrow-fix`。

### 修复层级论证（同类问题第三次出现）

按「架构 → 类型 → lint → CI → 测试 → 文档」自顶向下找最高可行层级：本次最高可落实层是**测试层固化**（单测固化 Codex 错误原文，防回退）+ 文本正则补洞（识别层）。更高层是「类型/架构层」的结构字段优先（错误 code 契约），需跨模块接口改动，本次不可做，列入中期建议。一句话：本次在测试层 + 文本识别层防住它，类型层的结构化识别留待中期。

## 验收标准断言行

| 场景 | 操作 | 预期结果 |
|---|---|---|
| Codex 配额耗尽方言识别 | `matchRateLimitError('Durable turn unanswered: model_error ("Codex error: The usage limit has been reached")')` | 返回 `{exhausted: true}` |
| Codex 裸文本（宾语在前语序）识别 | `matchRateLimitError("Codex error: The usage limit has been reached")` | 返回 `{exhausted: true}` |
| 既有方言回归 | 跑 rate-limit-error.test.ts 全量（kimi 403 / GLM 1113 / OpenAI insufficient_quota） | 18+2=20 用例全绿 |
| 瞬时限流负向不误报 | `matchRateLimitError("LLM API error: 429 Too Many Requests")` | 返回 `{exhausted: false}`（非 null） |
| 非限流不误报 | `matchRateLimitError("LLM API error: invalid api key")` | 返回 `null` |
| 类型检查 | `npx tsc --noEmit` | 0 error |

## 验证

### 失败用例证据（bugfix）

修复前（复现脚本实跑匹配器原文）：

```
"Codex error: The usage limit has been reached" => null
"Durable turn unanswered: model_error (\"Codex error: The usage limit has been reached\")" => null
```

修复后（同脚本同一输入重跑）：

```
"Codex error: The usage limit has been reached" => {"exhausted":true}
"Durable turn unanswered: model_error (\"Codex error: The usage limit has been reached\")" => {"exhausted":true}
```

### 测试与构建

```
npx vitest run tests/usecases/conversation/agent-turn-orchestrator/rate-limit-error.test.ts
  ✓ (20 tests) 29ms
npx tsc --noEmit  → EXIT 0
```

### 最简实现检查（已过）

本方案在既有正则表内追加一条 pattern，零新增文件、零新增依赖、零接口改动，是最简形态——阶梯检查：仓库已有实现（本轮直接复用既有 `QUOTA_EXHAUSTED_PATTERNS` 数组）→ 无需 stdlib/新依赖/新代码。结构字段优先虽更治本但需跨模块接口改动（第二关），不在「同等效果」范围内。已过最简检查。

### 首哑兜底链 / 定时任务降级触发核实（读代码路径，无需额外改动）

- **首哑兜底**（F20260916fst4）：识别修好后 `match?.exhausted === true`（orchestrator.ts:363），进入 `detectFirstDumb`（orchestrator.ts:412），其内部两道门（count==1 + otter.type=='small'）为既有逻辑、与识别器无关，Codex 首哑场景（新建检视獭首次 invoke）满足。**无需额外改动**。
- **定时任务降级**（F20260922smfb）：scheduler-service.ts:2361 `matchRateLimitError(errorMessage)` → `exhausted` 才降级，本次修复后恢复。**无需额外改动**。
- **content_filter 换模型续跑**（F20261110cfrec）：走独立识别器 `isContentFilterError`（content-filter-error.ts），不依赖 `matchRateLimitError`，与本次修改正交。issue body「影响」段将其列为受影响项属分类表述不精确——配额耗尽走的是首哑兜底 + 定时任务降级，不涉及 content_filter 专属续跑路径。此处仅澄清，无代码改动。

## 已知局限

- **否定语义可误判**（与整表既有设计同病，非本次引入）：`QUOTA_EXHAUSTED_PATTERNS` 为文本正则表，不做否定语义过滤，「usage limit was NOT reached」会被判 exhausted=true。但匹配面仅限终态 api_error 文本（非任意文本），provider 终态错误中出现否定句的概率极低；既有动词在前正则对「You have NOT reached your usage limit」同样误命中。经对抗审视，收紧（动词侧加否定前瞻）会漏掉真实方言语序变体、且只治单条正则反致表内不一致，故不做、不立 issue（写不出值得排期的完成条件）。若未来出现否定句实证，再转结构化判定（见 Discovered Issues 中期方向）。

## 对抗审视处置

首轮（检视獭-codq，apig-glm-5.3，异模型）结论：0 严重、3 建议。处置如下：

| # | 发现 | 大獭裁决 | 处置结果 |
|---|---|---|---|
| 1 | 否定语义可误判（「usage limit was NOT reached」→exhausted:true，整表既有同病） | 不修，反驳 | 如实记录于「已知局限」段，不立 issue（写不出值得排期的完成条件） |
| 2 | URL 连字符形态误命中（`…/usage-limit-reached` 被当配额耗尽，新正则独有扩大面） | 修 | 新正则去连字符分隔符 `[ _-]?`→`[ _]?`，配负向测试锁住（`Visit https://x.com/usage-limit-reached` → null） |
| 3 | 特性文档根因段行号漂移（引 24/41，实为 23/38/39） | 修 | 行号修正为 23/38（新正则 :39），summary 中新正则 pattern 同步 `[ _]?` |

回读证据：处置 2 后 tsx 实跑 `"Visit https://x.com/usage-limit-reached for details"` → null；`"Codex error: The usage limit has been reached"` → `{"exhausted":true}`（未回归）；目标测试 21/21 绿；tsc 0 error。