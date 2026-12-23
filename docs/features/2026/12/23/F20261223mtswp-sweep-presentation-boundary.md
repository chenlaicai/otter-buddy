---
id: F20261223mtswp
title: matter_sweep 呈报面分型：维护视图禁直呈搭档与待办呈报通路归位
summary: 修复 #2300（P0）：matter_sweep 跨对话维护扫描结果被直呈搭档（78 件他对话件涌入对话呈报面）。输出首行常驻「獭侧维护视图」禁呈横幅并给出正确呈报通路；list_matters 与 list_partner_pending_matters 的 When 认领「搭档问待办」呈报意图；超 14 天僵尸件输出归口引导，不进对话呈报面。
causal_links:
  relates:
    - "#2300"
    - "F20261008mlp3"
    - "F20261223mtred"
change_type: fix
capability_test: "n/a：工具描述与确定性输出文案变更，无 LLM 参与；由 matter-sweep-tool 单测（横幅存在性、僵尸归口引导有无）锁定"
tags: [matter, sweep, presentation-boundary, cross-conversation, incident]
modules:
  - src/interface-adapters/agent-runtime/tools/matter-tools.ts
  - src/interface-adapters/agent-runtime/tools/matter-partner-pending-tool.ts
created_at: 2026-12-23
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
intent:
  problem: "搭档问「把待办列清楚」时，獭把 matter_sweep 的跨对话维护扫描结果直呈搭档——呈报面（全系统 80 件）与认知面（本对话 2 件）错位，含 74 天僵尸件"
  expected_effect: "matter_sweep 输出首行常驻禁呈横幅与正确呈报通路；「搭档问待办」意图路由到 list_matters（本对话）+ list_partner_pending_matters（跨对话等搭档动作活件）；超 14 天僵尸件引导走维护通道"
  verify_by:
    type: behavior_check
---

# 预注册

- 预期：matter_sweep 任意输出首两行固定为维护视图横幅（禁直呈搭档 + 呈报通路指引）；存在超 14 天停滞件时追加归口引导行，不有时不出现。
- 预期：matter_sweep / list_matters / list_partner_pending_matters 三个工具描述形成互指路由——「搭档问待办」只落在后两个工具。
- 非目标：不改 sweep 扫描逻辑、停滞阈值、终态对账与输出主体内容；不做对话归档清板提示（方向 3，新增机制，另立跟进）；不做僵尸债自动归口（新建 issue 属新机制）。

# 背景与证据

#2300（2026-12-23 15:05 实证，对话 a23f0f4a）：搭档问「把所有的代办列清楚」，大獭调用 `matter_sweep` 全量扫描并把 78 件其他对话 matter（最老 1780h≈74 天僵尸件）呈进本对话——本对话板实际 2 件。搭档：「你这边就 2 个代办啊，你从哪里捞出来这么多的？！」

根因三件套（照 issue 认定）：

1. **呈报面与认知面错位**：matter 按对话隔离设计（搭档面板只见本对话板，该设计正确），但 sweep 输出跨对话全量，直呈即违隔离假设。
2. **工具双重用途未分型**：sweep 是「三省吾身」獭侧维护扫描（提醒 owner 清板），被误用作「回答搭档全量询问」的呈报工具。事故时工具描述只说「提醒素材不是处置指令」，没有禁止呈报搭档，也没有指出正确呈报通路。
3. **历史债无限累积**：僵尸件在 sweep 结果里堆积，放大任何一次误用的冲击面。

# 方案

机械优先于纪律：禁线写进输出本体（每次消费必见），路由写进三个工具描述（意图选择时互指）。

1. **输出横幅（机械闸，matter-tools.ts `buildMatterSweepReport`）**：首两行固定——「⚠️ 獭侧维护视图（跨对话全量，含他对话与超龄僵尸件）——禁止原样呈报搭档」+ 呈报通路指引（list_matters + list_partner_pending_matters）。
2. **僵尸归口引导（修复方向 2）**：停滞列表中存在 `stalledHours > 14*24` 的件时，追加一行归口引导——处置走维护通道（owner 转 issue / 日报段跟进 / 明确 ABANDONED），不在对话呈报面倾倒全量。
3. **工具描述路由（意图层）**：
   - `matter_sweep`：Not for 增「搭档呈报面（本输出禁止呈给搭档——#2300）」；GOTCHA ⑥ 写明呈报面禁线与正确通路。
   - `list_matters`：When 认领「搭档问『我有什么待办/把待办列清楚』时的本对话呈报面」。
   - `list_partner_pending_matters`：When 认领「搭档问『把所有待办列清楚』时的跨对话呈报面（等搭档动作的活件）」。

# 设计取舍

- **机制判定（issue 驱动，动手前完成）**：未命中机制识别检查点任一项——不新增机制、不删除机制、不迁移数据、不改权限模型；输出与描述文案在既有机制语义内修订。结论：narrow-fix，Modification-Class 声明 `narrow-fix`。
- **方向 3（对话归档清板提示）延期**：那是归档流程的新钩子，属 mechanism-addition（R8.5 准入三问 + 重对抗门），与本次 P0 呈报面修复不同风险级，捆绑会拖慢禁线上线。另立跟进 issue，不塞本 PR。
- **搭档延伸案例（两对话同 worktree）**：属「跨对话上下文归属误判」同族，但现场已有机械闸（worktree-isolation 认领协议双闸：commit-msg 认领闸 + CI check-pr-claim）与半途工作接手预检；本 PR 不重复造，PR Discovered Issues 记录观察。
- **最简实现检查**：横幅 2 行 + 引导 1 行 + 描述修订，无新文件无新依赖。已比较「拦截层改 usecase」方案——sweep 的纯数据语义不该背呈报约束，呈现层（report builder）是最小且正确的落点。已过最简检查。
- **负面向验收**：本次变更未绕过任何既有保护、未删除机制；唯一行为变化 = sweep 输出多 2 行固定横幅（+僵尸时 1 行引导）。sweep 输出消费者均为獭自然语言阅读，仓库内无对该输出做逐行机读的解析器（grep 无消费者），行数增加不构成契约破坏。

# Verification

## 失败用例证据（bugfix）

- 修复前（stash 暂存源码改动后跑新测试）：`呈报面禁线` 用例 FAIL——`AssertionError: expected false to be true`（输出首行无横幅），证明旧代码缺禁线。
- 修复后（stash pop 后复跑）：同用例 PASS。

## 测试证据

- `npx vitest run tests/interface-adapters/agent-runtime/tools/matter-sweep-tool.test.ts tests/interface-adapters/agent-runtime/tools/matter-partner-pending-tool.test.ts`：2 文件 18 用例全绿（含新增 2 用例：横幅存在性、僵尸归口引导有无的双向断言）。
- 既有用例零修改全部通过（输出为增量行，子串断言不受影响）。

## Golden Gate

Golden Gate: disabled by repository policy（`node scripts/golden-gate-policy.mjs` → disabled）。

# 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 横幅常驻 | 执行 matter_sweep（任意参数） | 输出首行以「⚠️ 獭侧维护视图」开头，含「禁止原样呈报搭档」与两个呈报工具名 → PASS |
| 僵尸引导出现 | 造一件 >14 天停滞件后执行 sweep | 停滞列表尾部出现「僵尸件归口」引导行 → PASS |
| 僵尸引导不出现 | 仅 48h 停滞件 | 输出不含「僵尸件归口」→ PASS |
| 描述路由 | 读三个工具 description | sweep 禁呈报面 + list_matters / list_partner_pending_matters 认领搭档问待办意图 → PASS（静态） |
| 负面向 | grep 仓库内对 sweep 输出的机读消费者 | 无逐行解析消费者 → PASS |

# 影响范围

- `src/interface-adapters/agent-runtime/tools/matter-tools.ts`：report builder 横幅与引导行、matter_sweep/list_matters 描述。
- `src/interface-adapters/agent-runtime/tools/matter-partner-pending-tool.ts`：描述。
- `tests/interface-adapters/agent-runtime/tools/matter-sweep-tool.test.ts`：新增 2 用例。
- 文档影响面：identity 注入面（SYSTEM.md 工具描述段）由构建从源生成，源改即生效，无失效文档；不触碰任何已合入历史文档。
