---
id: F20261224kmcfg
title: kimi 自定义未收录模型补齐 thinkingLevelMap，杜绝 reasoning.effort=none 400
summary: 修复 api.kimi.com 自定义模型（如 k3.2-flash）不在 openai 字典时 thinkingLevelMap 置空表，导致主回合缺省 thinkingLevel 与叙事合成 off 回退均被 pi-ai 翻译成 reasoning.effort:"none" 触发端点 400 的问题；对 api.kimi.com 按协议给出真实能力表（responses：off/minimal 为 null、low/medium/high/max 为实测可用值；chat：继承 kimi-coding completions 目录能力表），合成能力解析对已知 host 的未收录新模型 id 增加 host 目录能力表回退。
change_type: fix
capability_test: "n/a: 纯模型能力表与序列化参数修复（A 类），不改变 prompt 或工具选择逻辑；由单测与 pi-ai 真实序列化器 payload 对照覆盖"
created_at: 2026-12-24
created_in_conversation: df954d6b-7b49-4465-9ce4-b0ec4fec3f70
intent:
  problem: "k3.2-flash 作为自定义模型（provider: openai + apiBaseUrl https://api.kimi.com/coding/v1）不在 OPENAI_MODELS 中，models-factory 置 thinkingLevelMap={}；pi-ai openai-responses 在 reasoning 缺省或 off 时按 map.off ?? 'none' 下发 effort:none，api.kimi.com 拒收 none 返回 400，造成主回合 model_error 与叙事合成 100% 降级机械档案。"
  expected_effect: "api.kimi.com 的自定义未收录模型注入非空能力表：reasoning=undefined 时线缆省略 reasoning（端点实测 200），off/minimal 被 clamp 到 low（端点实测 200），medium 直发 medium 不被抬到 high；叙事合成对该类模型显式选最低可表达档 low；未知第三方网关的未收录模型仍保持空表不猜能力。"
  verify_by:
    type: behavior_check
---

## 现场证据与根因

### 问题现象

- GitHub issue #2346（2026-12-24 18:57 搭档指派）：`k3.2-flash` 在叙事合成与正常回合下发 `reasoning.effort="none"` 被 `https://api.kimi.com/coding/v1/responses` 拒绝（HTTP 400：`reasoning.effort value "none" is not supported`）。
- 现场 DB（`data/durable-sessions/rooms/df954d6b-7b49-4465-9ce4-b0ec4fec3f70/room.sqlite`）：
  - 18:47 自重启生成的新会话 `document_revisions` doc `6859`（owner 6854）base 记录**没有 `thinkingLevel` 字段**，model 为 `k3.2-flash`；随后两轮生成失败（entries 18811、18816，`Durable turn unanswered: model_error`）。
  - 18:49 手动重启会话 doc `6876`（owner 6871）base 记录有 `"thinkingLevel":"high"`，之后回合正常。
  - 叙事合成在同日多次 `reasoning.effort value "none" is not supported` 400 后降级机械档案。

### 上游目录 vs 我方用法（搭档追问：目录没加是目录有问题还是用法有问题）

结论：**上游目录尚未收录新模型是事实背景，但 400 的直接根因是我方对未收录模型给了空能力表 + 缺省档位被 SDK 兜底成 `none` 的用法缺口**，两者叠加所致。

1. 上游滞后属实：本地 `@earendil-works/pi-ai` 1.10.0 及 npm 最新 1.11.0 的 `kimi-coding.json` 均只含 `k3`、`k3-256k`、`k3.1-pro`、`k3.1-pro-highspeed`、`kimi-for-coding`、`kimi-for-coding-highspeed`，**1.11.0 也尚未收录 `k3.2-flash`**（解包 1.11.0 tarball 核验）。
2. 配置走自定义模型路径：`config/config.yaml` 中 `k3.2-flash` 配的是 `provider: openai` + `apiBaseUrl: https://api.kimi.com/coding/v1`，`models-factory.ts` 因此只查 `OPENAI_MODELS`（OpenAI 官方目录），查不到 `k3.2-flash` 走 `!hasModel` 注入分支。
3. 注入分支置 `thinkingLevelMap: {}`（原 `models-factory.ts:158`）：pi-ai `api/openai-responses.js` 在 `options.reasoning` 缺省或为 `off`（被 `clampedReasoning === "off"` 吞掉）时，若 `model.thinkingLevelMap?.off !== null`（空表 `{}` 满足，因 `undefined !== null`）就走 `model.thinkingLevelMap?.off ?? "none"`，在线缆写入 `reasoning: { effort: "none" }`。
4. 主回合触发条件：pi-durable `harness/generation.js` 在 `thinkingLevel === undefined` 时传 `{ reasoning: undefined }`（`thinkingLevel === "off"` 才传 `{}`，两者在 pi-ai 内殊途同归到 `none`）。doc `6859` 缺失 `thinkingLevel`（自重启落会话时 `resolvedAlias` 在 modelPool 中未命中 `getThinkingLevel` 返回 undefined，同时 model 回退到池默认 `k3.2-flash`）→ 线缆发出 `effort:"none"` → 400。
5. 叙事合成触发条件：`synthesis-thinking-capability.ts` 的 `resolveSynthesisThinkingLevelMap` 按 `(host, model.id)` 精确匹配 `KIMI_CODING_MODELS`，`k3.2-flash` 未收录 → 返回 `undefined`；`pickSynthesisThinkingLevel(undefined)` 返回 `'off'`；pi-durable 对 `off` 省略 `reasoning` 传参后，pi-ai 仍按空表回落发出 `effort:"none"` → 400。
6. 端点实测档位集（2026-12-24 curl `https://api.kimi.com/coding/v1/responses` 对 `k3.2-flash` 实测）：`low` / `medium` / `high` / `max` 均 200；不传 `reasoning` 字段也 200（服务端默认开思考）；`minimal` 400、`none` 400。

## 方案与取舍

### 改动内容

1. `src/frameworks/llm/models-factory.ts`：
   - 新增内部函数 `resolveFallbackThinkingLevelMap(modelApi, apiBaseUrl, modelId)`，仅对 `apiBaseUrl` host 为 `api.kimi.com` 的目录未收录模型返回非空能力表，其余 host 仍返回 `{}`（不猜未知端点能力）。
   - 仅 `openai-responses` 协议返回 `KIMI_RESPONSES_THINKING_LEVEL_MAP`：`{ off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: "max" }`。
   - `modelApi === undefined` 的非 OpenAI 协议（`providerType` 为 `anthropic` / `kimi-coding`，走 `anthropic-messages`）保持返回 `{}`：本表词汇仅经 responses 端点实测，不冒然改变这些协议下的 `off` 关思考语义。
   - `openai-completions`（`apiFormat: "chat"`）协议动态加载 `kimi-coding.models`，优先取同 `modelId` 目录项的 `thinkingLevelMap`，未收录时取目录首个可用项（completions 协议词汇表口径，`off: null` 保留）。
   - 注入模型的 warn 日志同步区分 `host-matched` / `empty` `thinkingLevelMap`，避免日志与行为不符。
2. `src/frameworks/agent/synthesis-thinking-capability.ts`：
   - `resolveSynthesisThinkingLevelMap` 在 host 命中注册表但精确 `model.id` 未收录时，回退取该 host 目录首个带 `thinkingLevelMap` 的条目副本，使即便模型实例带 `{}` 空表进入合成（例如合成兜底模型或其他来源模型），也能显式选到 `low` 而非 `off`。未知 host 仍返回 `undefined` 保持原行为。

### 为什么主路径只改 `models-factory.ts` 就能同时覆盖主回合与合成

- 主回合：`models-factory.ts` 把带新能力表的模型注册进 `models` 目录并经 `registerModelSource` 交给 durable harness；`modelPool.getModel` 与 `models.getModel(provider, id)` 取到的都是这份带 `off: null` 能力表的模型。
- 合成：`runCompactionSynthesis` 中 `resolveSynthesisThinkingLevelMap` 见到 `resolvedModel.thinkingLevelMap` 已非空会返回 `undefined`（不覆盖既有声明），随后 `pickSynthesisThinkingLevel(resolvedModel.thinkingLevelMap)` 读到 `off: null` → 选中 `'low'`，线缆下发 `reasoning: { effort: "low" }`。

### 设计取舍与机制判定

- 修法：修法决策树①既有语义内修（`Modification-Class: narrow-fix`）——在既有模型 `thinkingLevelMap` 能力声明与合成选档语义内修正取值，不新增机制、不改接口签名、不改配置格式。
- 机制识别检查点逐项判定：不新增配置字段/枚举/开关；不新增状态生命周期；不新增定时任务/后台进程；不新增信号类型/消息格式；不新增持久化存储；不新增结果被持久记忆并影响后续行为的决策分支（仅运行时能力表对象构造）；不新增跨模块调用路径（复用 `models-factory.ts` 与 `synthesis-thinking-capability.ts` 已有的 `kimi-coding.models` 动态 import）。七项均未命中，无净新增机制。
- 最简实现检查：仅改 2 个既有源文件、新增 1 个私有常量与 1 个私有 helper，零新文件、零新依赖、零接口签名变化，已过最简检查。
- 被否替代一：直接等上游 pi-ai 把 `k3.2-flash` 加进 `kimi-coding.json` 并升级依赖。被否原因：1.11.0 也未收录，时间不可控；且即便上游收录，我们自定义模型走的是 `OPENAI_MODELS` 查询而非 `KIMI_CODING_MODELS`，不升级查询路径仍查不到。
- 被否替代二：把 `api.kimi.com` 能力表全局硬编码成目录原样 `{ medium: null, ... }` 用于 responses。被否原因：实测 responses 端点收 `medium`（200），写 `medium: null` 会让配置/用户选的 `medium` 被 pi-ai clamp 静默抬到 `high`（思考计费档翻倍）；本 PR 的 responses 表按实测支持集映射 `medium: "medium"`，completions 路径才沿用目录 completions 词汇表。
- 被否替代三：给所有未收录自定义模型统一填通用能力表（含 `off: null`）。被否原因：未知第三方网关可能本来就支持 `off`/`none` 关思考（或 `thinkingLevelMap.off` 字符串映射不同），强填 `off: null` 会改变其关思考行为并多发思考 token；因此只对已实测拒收 `none` 的 `api.kimi.com` 特化，未知 host 保持 `{}` + 既有 F3 合成传输异常兜底。
- 代价与残余项（不写成收益）：
  - 对 `api.kimi.com` 上未来新出的、能力集与当前不同的模型（例如重新支持 `none` 关思考），host 级默认表会令其 `off` 被抬到 `low`（仍可用，只是不能关思考），需在目录收录后自动切回精确目录项。
  - 18:47 自重启会话 `thinkingLevel` 字段缺失的上游原因（`resolvedAlias` 与池内 alias 不一致导致 `getThinkingLevel` 未命中，同时 model 回退默认模型）不在本 PR 改动范围内；本修复保证了即便 `thinkingLevel` 再次缺失，线缆也不会再发 `effort:"none"`（而是省略 `reasoning` 参数，端点 200）。

## 负向验收：破坏或改变了什么旧契约

- 有意改变的旧行为：「目录未收录的 `api.kimi.com` 自定义模型 `thinkingLevelMap` 恒为 `{}`、`off`/`undefined` 原样回落成 `none`」这一隐含行为不再保留（正是 400 事故源）。
- 不破坏的保护（机器锚点：`npx vitest run tests/frameworks/agent/synthesis-thinking-capability.test.ts tests/frameworks/llm/models-factory.test.ts` 45 用例全 PASS）：未知 host 的未收录自定义模型仍注入 `{}` 且合成仍选 `'off'`（`tests/frameworks/agent/synthesis-thinking-capability.test.ts`「F1 反例：未知 host」与 `models-factory.test.ts`「未知第三方网关未收录模型」）；已在 `kimi-coding` 目录精确命中的模型合成时仍使用目录精确表（`KIMI_K3_TRUTH_MAP` 断言）；`models-factory` 的 `input`/`contextWindow`/`maxTokens`/`compat` 注入逻辑零改动（`models-factory.test.ts` 既有 30 用例全 PASS）。

## Verification

- Golden Gate: disabled by repository policy（`node scripts/golden-gate-policy.mjs` 输出 `disabled`）。
- 类型与静态检查：`npm run check`（build + eslint 全仓 + lint:schema + smoke:boot + 脚本测试）通过，退出码 0；4 个改动文件单独 `npx eslint` 退出码 0。
- 相关测试回归：`npx vitest run tests/frameworks/llm/ tests/frameworks/agent/compaction-synthesis-shadow.test.ts tests/frameworks/agent/synthesis-model-wire.test.ts tests/frameworks/agent/synthesis-thinking-capability.test.ts tests/frameworks/agent/model-runtime-registry.test.ts` → 7 个文件 85 用例全部 PASS（含新增「api.kimi.com 非 OpenAI 协议 modelApi=undefined 保持空表」用例）。

### 失败用例证据（bugfix）

复现步骤：对 `apiBaseUrl: "https://api.kimi.com/coding/v1"`、`model: "k3.2-flash"`（不在 OPENAI_MODELS）分别调用 `initModels` 检查注入模型的 `thinkingLevelMap`，并对带 `{}` 空表（事故形态）的模型调用 `resolveSynthesisThinkingLevelMap`；另用真实 `@earendil-works/pi-ai` `openAIResponsesApi().streamSimple` 的 `onPayload` 钩子截获未发出网络的请求体 `reasoning` 字段。

**修复前（基线 origin/main 7f71d6617）**：
- 新增 3 条用例红测输出：`Tests  3 failed | 38 passed (41)`：
  - `models-factory.test.ts > api.kimi.com 未收录模型（k3.2-flash）responses 路径声明非空能力表`：`AssertionError: expected {} to deeply equal { off: null, minimal: null, ... }`。
  - `models-factory.test.ts > chat（completions）路径继承 kimi-coding completions 能力表`：`AssertionError: expected 0 to be greater than 0`。
  - `synthesis-thinking-capability.test.ts > kimi host 未收录新模型 id（k3.2-flash）空表兜底`：`AssertionError: expected undefined to be defined`。
- 真实 pi-ai 线缆序列化器截获（`thinkingLevelMap: {}` 事故形态）：
  - `reasoning=undefined` → `{ effort: 'none' }`（kimi 400）
  - `reasoning=off` → `{ effort: 'none' }`（kimi 400）
  - `reasoning=minimal` → `{ effort: 'minimal', summary: 'auto' }`（kimi 400）

**修复后（本 PR head）**：
- 同一批测试 `Tests 45 passed (45)`，扩展相关回归 84/84 通过，无修改固化用例断言。
- 真实 pi-ai 线缆序列化器截获（新注入 `thinkingLevelMap`）：
  - `reasoning=undefined` → `'OMITTED'`（线缆不含 `reasoning` 字段，curl 实测该形态返回 200）
  - `reasoning=off` → `{ effort: 'low', summary: 'auto' }`（200）
  - `reasoning=low` / `medium` → `{ effort: 'low' / 'medium' }`（均 200）
  - `reasoning=minimal` → `{ effort: 'low', summary: 'auto' }`（clamp 抬到 low，200）
- 未 mock 的真实 `initModels` 运行验证：`modelPool.getModel("k3.2-flash").thinkingLevelMap` 与 durable `models.getModel("k3.2-flash", "k3.2-flash").thinkingLevelMap` 均返回上述完整能力表。

## Rollback

1. `git revert` 本 PR 合入提交（恢复 `models-factory.ts` 与 `synthesis-thinking-capability.ts` 原实现）。
2. 重新构建并重启 hub：`npm run build && scripts/otter-buddy.sh restart`（代码改动在 TS 编译产物，重启后生效）。无需 DB 迁移或配置变更。

## Acceptance Test

| 场景 | 操作 | 预期结果 |
|---|---|---|
| `k3.2-flash` 自定义模型 responses 主路径不再发 `none` | `npx vitest run tests/frameworks/llm/models-factory.test.ts -t "kimi custom model"` | PASS：注入模型 `thinkingLevelMap.off === null`、`low/medium/high/max` 均为实测可用字符串，`minimal` 为 `null` |
| `k3.2-flash` completions 路径继承目录能力表 | 同上文件 `-t "completions"` | PASS：注入 `thinkingLevelMap` 非空且 `off === null` |
| 未知第三方网关不猜能力 | 同上文件 `-t "未知第三方网关"` | PASS：`thinkingLevelMap` 仍为 `{}` |
| `api.kimi.com` 非 OpenAI 协议（anthropic-messages）不套用 responses 表 | 同上文件 `-t "modelApi=undefined"` | PASS：注入 `thinkingLevelMap` 仍为 `{}`，`off` 语义不变 |
| 合成路径对未收录 `k3.2-flash` 选 `low` | `npx vitest run tests/frameworks/agent/synthesis-thinking-capability.test.ts` | 全文件 8 用例 PASS（含未收录 id 兜底返回非空表且 `pickSynthesisThinkingLevel` 为 `'low'`，未知 host 反例保持 `off`） |
| 真实线缆序列化行为对照 | 用 pi-ai `openAIResponsesApi().streamSimple` + `onPayload` 截获 `reasoning` | `reasoning=undefined` 时 `reasoning` 字段省略；`off`/`minimal` 时下发 `{ effort: "low" }`，无任何分支产生 `effort: "none"` |
