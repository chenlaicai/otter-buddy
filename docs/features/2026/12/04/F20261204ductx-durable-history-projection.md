---
id: F20261204ductx
title: durable 发送前历史投影接线（图片外置 + 长文本工具结果收缩恢复）
summary: pi-durable 迁移（F20261109pidrx）遗漏——F20260915iext / F20260922txre 的发送层历史投影（历史图片外置、历史长文本 toolResult 收缩）只挂在旧 coding-agent context hook（model-runtime-registry.ts:112），durable 的 GenerationTask.beforeRequest 只接了 kimi 净化，导致 11/09 起所有 durable 会话历史图片 base64 与超大 toolResult 每轮全量重发。本特性把两个既有纯函数接入 durable beforeRequest（净化后执行），不改存储、不接 thinking 剥离（provider 约束未核实，记录为残余）。
change_type: bugfix
tags: [durable, context-projection, migration-gap, token-cost]
modules: [src/frameworks/agent/durable-session.ts, src/frameworks/agent/durable-history-projection.ts, src/frameworks/agent/image-externalizer.ts, src/frameworks/agent/toolresult-externalizer.ts, tests/frameworks/agent/durable-history-projection.test.ts, tests/interface-adapters/tool-helpers.test.ts]
created_at: 2026-12-04
created_in_conversation: cf698fdc-2cfd-46d1-9afa-d6631e8cef31
from: [F20261109pidrx, F20260915iext, F20260922txre]
intent:
  problem: "durable runtime 未接发送前历史投影，历史图片 base64 与超千字符 toolResult 文本每轮全量重发给 LLM（旧链 F20260915iext/F20260922txre 已解决，迁移时未接管），token 成本系统性偏高、更快撞 contextWindow 触发 compaction。"
  expected_effect: "durable 第二轮及以后请求中，历史图片块投影为文本占位符、历史超门槛 toolResult 文本块收缩为头 400 字符+标记；当轮内容、消息角色/toolCallId/邻接关系不变；sqlite 原文不动；kimi 净化（碎片聚合/空块剥离）继续工作。"
  verify_by:
    type: behavior_check
    evidence:
      - "红绿钉 tests/frameworks/agent/durable-history-projection.test.ts：faux provider factory 捕获第二轮请求 messages，修复前历史大文本/图片全量在（红），修复后投影（绿）；当轮内容不投影；rawContext 原文未改。"
---

# durable 发送前历史投影接线

## 预注册（troubleshooting 步骤 1）

- **预期根因**：durable 第二轮请求的 messages 中，上一轮 toolResult 的 image 块（base64）与超门槛文本块原样全量存在——因为投影函数唯一调用点是旧链 `model-runtime-registry.ts:112` 的 `pi.on("context")`，durable 侧从未接入（`git log --all -S externalizeHistoricalImages -- durable-session.ts pi-session-factory.ts` 零命中）。
- **验证标准**：用 pi-ai `fauxProvider` 的 response factory（签名含 `TranscriptContext`）捕获 durable 第二轮实际送出的 `context.messages`，直接观测历史块形态。
- **放弃条件**：若捕获显示历史块已被投影/压缩（pi-durable 内置机制已履约），则不修。

**预期 vs 实际对照**：预期命中——faux factory 捕获证实第二轮请求中历史大文本全文（含 TAIL-MARKER）与历史 image 块原样在（红）；接线后同断言转绿，当轮内容、存储原文、kimi 净化均不受影响。放弃条件未触发。

## 案发现场与证据

| 断言 | 锚点 |
|---|---|
| 投影三函数唯一生产调用点是旧链 context hook | `src/frameworks/agent/model-runtime-registry.ts:112`（`pi.on("context")` → `externalizeHistoricalToolResults(externalizeHistoricalImages(stripHistoricalThinking(...)))`） |
| durable beforeRequest 只挂 kimi 净化 | `src/frameworks/agent/durable-session.ts:119-127`（aggregateFragmentedToolCalls + stripEmptyAssistantText） |
| 迁移文档无接管/退役记录 | `docs/features/2026/11/09/F20261109pidrx-*.md` 全文 130 行无 externalize/投影/图片外置字样 |
| durable 时代图片 toolResult 仍真实存在 | pi-durable read 工具含 image-processor（`node_modules/@earendil-works/pi-durable/dist/tools/image-processor.d.ts:33`「read uses one」） |
| 消息形状兼容 | 两个 externalizer 均 import `@earendil-works/pi-ai` 类型、按 `role/content` 块处理，与 beforeRequest 的 `readonly Message[]` 同形；`toolresult-externalizer.test.ts` 构造的即为该形状 |
| 问题量级 | `toolresult-externalizer.ts` 文件头实测：单条 8.9K/12.9K/16.8K 字符、「长任务下上下文第一大头」；`image-externalizer.ts` 文件头：某 session 29.6MB 中 97% 为 9 张截图 |

## 机制识别检查点（troubleshooting 修法决策树前置）

- □ 新增配置字段/枚举/开关——无
- □ 新增状态生命周期——无
- □ 新增定时任务/后台进程——无
- □ 新增信号类型/消息格式——无（marker 文案修改是既有模板文本订正，非新格式）
- □ 新增持久化存储——无（存储不动是原契约）
- □ 新增决策分支（结果被记住影响后续）——无（beforeRequest 投影是纯运行时发送层变换，不写库、不记忆）
- □ 新增跨模块调用路径——严格说命中：durable-session.ts 新增 import 两个同目录既有纯函数。**论证为何不涉净新增机制**：投影机制本体（F20260915iext/F20260922txre）已存在并验证两个月，本变更只把既有纯函数接到新 runtime 的既有 hook 点，机制语义、状态面、持久化面零新增——属修法决策树①（既有机制语义内修，缺啥补啥：缺的是接线）。

**Modification-Class: narrow-fix**

## 设计取舍

| 决策点 | 选择 | 被否路线与理由 |
|---|---|---|
| 接入位置 | 既有 `GenerationTask.beforeRequest` hook 内组合 | 新建 worker/持久化/配置（决策树④）——投影是纯函数实时计算，无状态可管，新机制是纯浪费 |
| 执行顺序 | kimi 净化（聚合碎片→剥空块）→ 图片外置 → 长文本收缩 | 投影先于净化——净化保证 kimi 协议邻接（fc 紧邻 output，400 防线），必须先做；投影只替换块内容不动角色序列，后置安全。两个投影间顺序与旧链 `externalizeHistoricalToolResults(externalizeHistoricalImages(...))` 一致 |
| 落库时改写 | 否——只投影发送层 | 落库改写违 F20260915iext「存储不动」原契约，丢审计原文与 UI 回放素材 |
| thinking 剥离（stripHistoricalThinking） | **本轮不接** | 大獭派工指令：不能盲目移植旧「只保留最后一条 assistant」规则——google thoughtSignature 挂空块的教训（assistant-message-sanitizer.ts 注释）证明各 provider 对 reasoning 块有硬约束，未核实前接入可能断推理链。记录为残余（见下） |
| marker 文案 | 改为「完整原文留存在本会话历史记录中（未随本轮发送）」 | 原文案「在 session 历史 jsonl，可按 toolCallId 检索回读，或重新执行原工具获取」——11/09 后 jsonl 停写（指引扑空），「重新执行原工具」可能触发副作用工具（大獭禁令）。新文案不指向具体存储、不引导重跑 |
| 归属证明落点 | 独立 `durable-history-projection.ts`；会话类只提供公共 Conversation 的 view 读取 | 塞进 DurableSession 会让发送 hook 与持久化归属扫描耦合，且函数复杂度超限；helper 不持状态、不写库，两 externalizer 也不反向 import durable 侧 |

## 残余（如实交代）

1. **历史 thinking 块仍全量重发**：旧链 stripHistoricalThinking 未接，需先核实各 provider 对 reasoning/signature 块的约束（anthropic redacted_thinking、google thoughtSignature、kimi 等）再决策，另行立项。
2. **marker 文案变更的前缀缓存一次性成本**：投影模板文本是前缀缓存稳定性面（toolresult-externalizer.ts:23-25 注释），文案变更使首轮请求前缀变化、缓存一次性失效，之后重归稳定。知情接受。
3. **user 消息中的图片不投影**：DurablePromptOptions.images 附加的用户图片在旧契约中同样不属外置范围（外置只针对 toolResult 图片），维持原契约不扩。
4. 真实生产 token 降幅未测量（本轮无外网/付费模型验证）——只有 faux 捕获的行为证据。

## 验证

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 历史长文本收缩（红/绿主钉） | durable-history-projection.test.ts「历史大文本」用例：round1 产生 5000 字符 toolResult → round2 factory 捕获 messages | 修复前：全文在含 TAIL-MARKER（红）；修复后：收缩为头 400+标记，不含 TAIL-MARKER，toolCallId/role 不变（绿） |
| 历史图片外置（红/绿主钉） | 「历史图片」用例：round1 产生 image 块 toolResult → round2 捕获 | 修复前：base64 全量在（红）；修复后：变「图片已外置」占位符、含 mimeType/尺寸；后续 assistant 有 toolCall 归属证据时保留所见摘录，否则安全降级 |
| 当轮内容不动（负向） | 「当轮不投影」用例：单 prompt 内 tool 链，第二次请求捕获 | 当轮新产生的大文本/图片原样保留 |
| 存储不动（负向） | 上述用例 round2 后读 rawContext | sqlite 中原文（base64/全文）原样保留 |
| kimi 净化回归（负向） | 「净化顺序」用例：openai-responses api + 空 text 块历史 | 空块仍被剥除，投影组合不破坏净化 |
| 零拷贝快路径 | 纯函数既有幂等用例（toolresult-externalizer.test.ts/image-externalizer.test.ts） | 无历史可投影时返回原数组引用 |

最简实现检查：复用既有纯函数、既有 hook 与公共 Conversation/ContextView；新增一个无状态 helper 承担归属证明，无新依赖、持久化或配置。原始历史倒扫方案会重复读取已淘汰条目，未采用——已过最简检查。

**失败用例证据（bugfix）**：见 PR Verification 节（修复前红输出 + 修复后绿输出）。

## 影响面自检

- 旧链 model-runtime-registry.ts:112 的调用**保留不动**（旧 runtime 代码路径仍存在，行为不变）。
- marker 文案变更同步影响旧链投影产物（纯提示文本，无协议影响）。
- 本次改动使以下既有描述失效并当场处理：toolresult-externalizer.ts:28 marker 文案与 :11 注释（jsonl 措辞 → 中性「会话历史记录」）；image-externalizer.ts:10 注释同改。已合入历史文档（F20260915iext/F20260922txre）不回改，本新文档承接。

## 第一轮审视处置（镜舟首审，4 严重发现）

### 发现 1（运行正确性，真问题）：活跃 run 内边界被 steer/tool_search 移过

旧 findTurnBoundary 以「最后一条非 assistant/toolResult 消息」为界。pi-durable 活跃 run 内会在刚返回的 toolResult 之后新增这类消息：steer 在 postTools 放入 user（pi-durable generation.js:1049-1063、inbox.js:39-46）；tool_search addTools 触发 system 声明（generation.js:88-105,1007-1016、prompt.js:65-72）。边界后移 → 模型第一次看到刚返回的工具结果时已丢图片/文本尾。

**修复**：边界改用 pi-durable 公共契约 ContextRange 的 settled/open 语义（context.d.ts：settled = 最后一条 assistant 之前的消息，之后的条目不可再变）——新增 `findSettledBoundary`（最后一条 assistant 的 index），两个 externalize 函数加可选 boundary 参数（缺省保持旧 findTurnBoundary 语义，旧链零行为变化），durable beforeRequest 传 settled 边界。降级方向安全：边界误判只会少投影（多费 token），不会错投影当轮内容。steer/tool_search 两条 repro 先固化为红用例（修复前红、修复后绿），原 4 用例保持绿。

### 发现 2/3/4（PR 契约）

测试改动声明补「方向：收紧」逐文件说明；证据包按闸契约重组为独立 H2（Rollback / 证据分层声明）+ 失败用例证据子块；新增注释的 5 处特性编号锚点移除（技术理由保留，关联归特性文档 causal_links/from）。

**预期 vs 实际对照（第二轮）**：预期「settled 边界可同时守住 steer 与 tool_search 两条路径」——命中：两条 repro 红转绿；tool_search 用例首轮实现即绿（system 声明在 open 区），steer 用例首轮因 toolresult-externalizer 的 boundary 参数未实际接入（编辑遗漏）仍红，补齐后转绿——编辑遗漏被红用例当场抓住，正是固化红测的价值。

## 第二轮审视处置（镜舟 delta，发现 1 修正）

### 发现 1（接受）：settled 语义误用——排序稳定 ≠ run 已结束

镜舟多步反例：同一活跃 run 的第 3、4 次请求仍丢第一次工具结果的图文。根因：`findSettledBoundary`（最后一条 assistant 为界）把同 run 多步工具链的早期结果划入 settled 区——settled 保证的是「之后条目不可再变」（排序稳定），不是「该 run 已结束」。同时发现引用方案不成立：hook 的 messages 来自 generation 的 view（at: cutoff 快照），hook 内另读 `conversation.context()` 是独立装配（storage 重扫 + JSON 反序列化产生新对象），跨快照引用不一致。

**最终方案（可见 entry 的 run 归属证据集）**：
1. `api.snapshot(LiveDoc)` 取 `run`——`run.taskId !== api.taskId` 或 `run.first` 缺失 → 整体不投影（fail-closed）；
2. 由会话已有的公共 `Conversation.context()` 读取 `ContextView`，按 SDK 契约将 `entries[i]` 与 `contributions[i]` 配对；长度不一致或读取失败 → 整体不投影；
3. 对 stage 中每个 toolCallId 收集全部可见归属证据：任一 `owner >= run.first` → 同 key 全部保留；全部 `owner < run.first` → 已结束 run，可投影；无证据 → 保留。ID 跨 run 复用不靠「最新一条」猜归属，新增三轮用例证明当前/历史两份结果先同时保留、全部进入历史后再同时投影；
4. assistant 经其 toolCall 块 id 归属（供 findExcerpt 摘录判定）；纯文本 assistant/user/system 无证据 → 证不出；
5. 成本：仅存在投影候选（图片块/超门槛文本）时触发一次 snapshot + 一次当前可见 ContextView 读取；不分页扫描已压缩/重置淘汰的原始历史。投影不写库，所以历史原文在后续请求仍会是候选，不能声称「投影一次后不再是候选」。

**恢复与降级**：新增真实 SQLite close/reopen 用例，上一 run 大文本在重开会话后的下一 run 正常投影（未覆盖独立操作系统进程恢复）。历史图片的「所见」摘录依赖其后 assistant 的归属证明——纯文本 assistant（无 toolCall）证不出 → findExcerpt 保守停扫 → 占位符退化为纯元数据形态；后续 assistant 带 toolCall 时摘录正常恢复。

**基线矩阵（同一份 11 用例夹具实跑；历史提交用 git archive 隔离解压 + 符号链接 node_modules）**：

| 基线 | 失败 | 通过 | 日志 |
|---|---:|---:|---|
| `eeb113b8a`（迁移后 main，无投影） | 6 | 5 | `/tmp/otter-2113-author-baselines.DqLwpv/eeb113b8a.log` |
| `88b54b31f`（首轮，旧 turn 边界） | 4 | 7 | `/tmp/otter-2113-author-baselines.DqLwpv/88b54b31f.log` |
| `3fb9df591`（settled 边界） | 3：多步第 3/4 次、ID 复用、图片摘录安全降级断言 | 8 | `/tmp/otter-2113-author-baselines.DqLwpv/3fb9df591.log` |
| 当前归属证明版 | 0 | 11 | `/tmp/otter-2113-author-baselines.DqLwpv/current.log` |

矩阵中「图片摘录安全降级断言」是本轮有意放宽的断言，不把该红计成旧实现丢当轮内容；多步与 ID 复用红则是旧实现真实错投影。

## 12/04 叠加定稿与验证

- 主线已依次合入面板读取与回合用量修复；本 PR 无冲突 rebase 到 `6de38ed863095289b2a33633efe22f8c5c5623de`。`range-diff afb1f0e9f..b11e77070 → 6de38ed86..b9b821cc1` 三个业务提交均等价，无额外冲突解法。
- 合并后 `durable-session.ts` 同时保留用量测量的 `undefined` 初始语义和本 PR 的 run 归属证明；业务语义范围未变。
- 叠加回归：15 文件 / 150 测试通过，覆盖本 PR 多步/steer/tool_search/ID 复用/重开、面板 Durable+JSONL 合并与失读保留、回合单写/异常不串账/部分已知+缺口、committed-yield；日志 `/tmp/otter-2113-author-baselines.DqLwpv/final-20261204-stacked.log`。
- 定稿前构建与全量：build 通过；564 文件 / 7306 测试通过，日志分别为 `final-20261204-build.log` / `final-20261204-full.log`。
- 文档随定稿日顺延为 `F20261204ductx`，仅改未合入文档路径、frontmatter `id/created_at` 与本验证记录。镜舟对 `b11e77070` 的通过回执属历史证据，新 head 仍须 delta 复核与 CI。
