---
id: F20261223ptbrc
title: 保护段超窗降级为工具结果确定性截断，杜绝对话卡死
summary: "修复 #2301：F20261222cmpbd 把「未答保护段本身超预算」做成显式硬失败（环路 bug 修复的必要终态），但巨型工具结果（实测 0.7-1.4MB/条）在保护段内时对话永久卡死、消息无应答，12/23 当天 5 个对话高频报错。修复：prepare 阶段保护段超预算时，先对保护段内超大 toolResult 文本做确定性截断（保留首尾+截断标记，原始条目不动，仅裁剪发给模型的副本）再放行；截后仍超（如用户文本本身超大）才维持硬失败。"
change_type: fix
created_at: 2026-12-23
created_in_conversation: ffb4b3ad-2df8-4158-85a1-0d8960e5ed1b
causal_links:
  - https://github.com/chenlaicai/otter-buddy/issues/2301
  - F20261222cmpbd
intent:
  problem: "kimi-256k 对话在保护段（未答用户输入+关联工具轮）含巨型工具结果时永久卡死：372e2764（pixso MCP）房间存储实测多条 0.7-1.4MB pi.tool-result，256k 窗口装不下；12/23 当天 a9260c50×5、3e928c99×4、216cbacd×2、372e2764×1 次 [context-budget] 硬失败，獭对任何新消息都无应答。"
  expected_effect: "保护段含巨型工具结果的对话恢复响应：发给模型的副本中超大 toolResult 文本被截断（头 8000+标记+尾 2000 字符），turn 正常完成；原始条目全文保留可回查；用户文本本身超窗等无工具结果可裁的场景维持显式硬失败（不静默、不丢输入）。"
  verify_by:
    type: behavior_check
---

## 问题与边界

**现象**（#2301 报案，数据复核）：12/23 高频 `[错误] Durable turn unanswered: model_error ("[context-budget] protected user and tool turn exceeds the context window")`；372e2764 房间存储 entries 表 kind=pi.tool-result 按 LENGTH(record) 排序前列为 1.39MB/1.19MB×2/0.90MB/0.74MB/0.69MB。

**根因**：F20261222cmpbd（#2273）在 pi-durable 补丁的 generation.js prepare 阶段加入保护段预算闸 `fitsContinuation(resolved, replay, contributions.slice(pending).flat(), reserve)`，判负即 failModelError——修好了压缩环路 bug，但没给「保护段物理超窗」留降级路径。工具结果是保护段体积的主要来源，而其全文对模型回答通常非必要（可回查），硬失败等于让最大的一件行李决定全船沉没。

**边界**：只裁 toolResult 角色的文本块（string content 与 text block 两种形态），图片块本就不计入预算（base64 剥离）不动；assistant/user 文本不裁（用户输入保护是 #2273 的核心语义，动不得）；截断只作用于请求期 LLM 副本，durable 条目全文不动；截后仍超窗维持原硬失败文案与终态。

## 设计取舍

**修法决策树①（既有机制语义内修）**，Modification-Class: narrow-fix。预算闸机制合法且必要，缺的是判负后的降级路径，补在同一判定点的同层。

**机制识别检查点**：新配置？无（截断参数为补丁内常量，与既有 REQUEST_RESERVE_TOKENS 等同级）。新状态生命周期？无（checkpoint 增加一个布尔 protectedShrink 透传位，无新状态机）。新持久化？无（不写任何条目）。新决策分支且结果被记住？命中——截断判定影响发给模型的内容。**命中但不涉净新增机制的论证**：判定与裁剪都发生在既有「请求前预算闸」的同一函数域内，无新存储面、无新配置面、无新跨模块调用；checkpoint 布尔位与既有 compacted/candidate 透传位同构。

**被否替代**：①host 侧 beforeRequest 钩子截断——prepare 阶段硬失败先于 request 阶段执行，钩子永远没机会跑，必须改补丁；②工具结果写入期外置落盘换引用——动写入面与所有读面，是大机制，远超本次卡死修复的必要水线（可作为后续方向）；③调大 reserve/窗口——治标不治本，MCP payload 体积无上限。

**最简实现检查**：新增一个纯函数 shrinkProtectedToolResults（compaction.js）+ prepare 判负后的一次重试 + request 阶段按 checkpoint 位复算同一函数；确定性、无迭代、无新依赖。已过最简检查。

**修复层级论证**：架构层（预算闸的降级语义）——同类问题（任何未来超大工具结果）由同一判定防住；测试层锁定新旧两个契约。

**负面向条目**：本次变更破坏的旧契约——「工具轮单独超预算 → 不发第二请求、硬失败」（F20261222cmpbd 的验收断言之一）被替换为「→ 截断降级放行」。影响面核对：旧契约保护的是「不把装不下的请求发给 API」，新路径在发送前已完成确定性截断+预算复检，API 侧不会收到超窗请求，保护目的以更小代价达成；旧契约的另一意图「不发第二请求」本身不是目的而是当时唯一出路。「continuation 精确载荷闸」（deferred candidate 的 assertPayloadBudget）不受影响，既有测试（hook expansion 场景）原样通过锁死。

**文档影响面**：F20261222cmpbd 文档的验收表对应行由本文件取代语义（不retro改旧文档，因果链以 causal_links 与本文件为准）。

## Acceptance Test

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 巨型工具结果截断放行 | `npx vitest run tests/frameworks/agent/durable-compaction-budget.test.ts -t "shrinks oversized protected tool results"` | 同场景（5×160k 字符工具结果）修复前硬失败，修复后第二请求发出、turn done、5 处截断标记、tool_use/tool_result 配对完整、转录 5 条原文保留 |
| 用户文本本身超窗仍硬失败 | 同文件 -t "still refuses the turn" | 无工具结果可裁时维持 unanswered + [context-budget]，零请求发出 |
| 既有压缩契约不回归 | 同文件全量 | 11/11 绿（含 continuation 精确载荷闸 hook expansion 场景原语义） |
| 补丁完整性 | `node scripts/check-sdk-patch.mjs`（CI 环境） | 补丁可逆校验通过 |

## 失败用例证据（bugfix）

**复现步骤**：`run({ old: 1, size: 1_000, resultSize: 160_000 })`（5 条 160k 字符工具结果的保护轮）。

**修复前行为**（由 main 上既有契约测试锁定，本 PR 重写该测试）：`shape = ["normal:200"]`，settled = unanswered / model_error / [context-budget]，无第二请求——对话卡死。

**修复后行为**（2026-12-23 15:35 实测）：`shape = ["normal:200", "normal:200"]`，settled=done，follow 请求含 5 处「工具结果截断」标记、不含完整 160k 原文，配对完整，转录 5 条 tool-result 原文全保留。

**契约更新对照**：修复后运行全量套件，唯一失败项为旧契约测试「does not issue a second request…over budget」（断言 unanswered），以预期方式翻转为成功路径——该测试已重写为新契约「shrinks oversized protected tool results…」；另新增反向守卫「still refuses the turn…」（用户文本 900k 字符无工具结果可裁，维持硬失败）。durable-runtime.test.ts 的 SIGKILL 用例本地因 worktree 未 build 缺 dist 产物跳过（环境项，CI 带 dist 执行）。
