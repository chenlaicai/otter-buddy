---
id: F20261224cmatb
title: 呈递回执按对话隔离：本对话待办主动提出、跨对话待办默认零出现
summary: "呈搭档拍板的 speak/yield 回执按对话隔离原则处理待办：主动提出本对话其他待拍板事项（全部列出供一次拍板），跨对话待办默认零出现（不列明细、不给计数行、不提跨对话工具）。BIG_OTTER 提示词同步改为本对话一并提出、跨对话仅显式打开或接手时拉取。"
change_type: fix
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: 海獭呈搭档拍板时，speak 与 yield 回执反复注入跨对话等待事项（数十件历史件），破坏本对话与其他对话的隔离边界，诱导海獭在处理当前对话时感知并合并其他对话的待办
  expected_effect: 默认回执只提出本对话其他待拍板事项（排除刚登记件全部列出）；跨对话待办在默认回执中零出现（连「其他对话另有 N 件」计数也不出现），仅在搭档明确要求打开或接手其他对话事项时由海獭主动调用跨对话工具拉取
  verify_by:
    type: behavior_check
---

# 呈递回执按对话隔离：本对话待办主动提出、跨对话待办默认零出现

## 背景与意图锚

- 关联问题：#2322（matters 聚合呈递默认把跨对话待办注入当前对话决策场景）。
- 搭档第一原则裁定（2026-12-24 对话区原话）：
  1. 凌晨裁定：「正常情况下只处理当前对话的代办，除非我明确要求或者当时的场景要求要跨对话处理，否则都不应该感知到其他对话的代办啊。」
  2. 下午纠偏（15:27 原话）：「本对话 和 其他对话 是要有隔离的，并不只是数量太多的问题啊。本对话的待办是要提出来的啊。但是其他对话的，正常不应该出现，除非说我显式让海獭去打开，或者让海獭接手其他对话的场景。」

### 第一性原理拆解

- **隔离的本质是边界而非数量**：本对话上下文默认只承载本对话信息。跨对话待办即使只给一行计数（「其他对话另有 N 件」）或工具指引，仍在每次呈递中提醒海獭「别处还有别的事」，持续破坏对话隔离并占用模型注意力。因此跨对话待办在默认回执中应**完全零出现**（连计数与拉取工具名都不写）。
- **本对话待办应主动提出**：12-23「把挂在待办上的也一并呈我」的本意是提出**当前对话**待办板上等拍板的事项，帮搭档一次处理本对话欠账。该行为应当保留并强化（全部列出、提示一并呈递给搭档），而不是收窄成「仅相关时参考」。

## 根因（两处注入点 + 一处提示词放大器）

1. `src/interface-adapters/agent-runtime/tools/tool-factory.ts` 的 `speakDecisionAgendaNote`：speak 正文含 `otterCard.submit` 卡片时即调用 `buildPartnerDecisionAgenda`，把跨对话清单塞进 speak 工具结果回执。
2. 同文件 `registerMatterOnTaggedYield`：L2 `yield` 登记 matter 后再次把同一跨对话清单塞进 yield 回执。
3. 原 `buildPartnerDecisionAgenda` 直接查全库 `findWaitingOnPartner()`（无 `conversation_id` 过滤），并附「建议并入本次决策卡」指引；`BIG_OTTER.md` 末句又要求模型把回执附注里的等待事项与本呈请一并带上。

## 方案与关键取舍

1. **`buildPartnerDecisionAgenda` 严格按当前会话过滤**：
   - 先校验 `opts.conversationId`：未传（无法确认会话隔离边界）或 `forOtterType === 'small'` 直接返回空串，不输出任何事项。
   - 在查询结果中仅保留 `m.conversationId === opts.conversationId` 且 `m.id !== justRegisteredId` 的事项；若为空返回 `''`（无本对话存量时回执零附注）。
   - 有本对话存量时全部列出（不做 5 条截断——同一对话内待拍板事项属于该对话边界内，数量截断会漏提本对话欠账），附注文案明确「请连同本次呈请一并提出（在正文逐条列出并附建议），让搭档一次看清本对话欠账」。
   - **议题总览 ≠ 合并授权**：检视发现（`merge-target.ts` 要求原始 `speak` 只含唯一 canonical PR，即使点其中一张卡，补证也按整条原始消息判唯一性），若把多个 PR 链接和合入按钮塞进同一条 `speak` 会导致授权证据无法绑定。因此附注与 `BIG_OTTER.md` 明确：本对话议题可一并列出附建议，但**每个需授权合入的 PR 仍须各自单独一条消息呈递（一条消息只含一个 PR 链接与一个对应该 PR 的合入按钮）**，不合并授权、不突破单次卡片预算。新增第 6 条单测用生产 `parseMergePresentationTarget` / `parseMergeConfirmationTarget` 实证：独立消息可绑定、合并消息后两张卡均返回 `null`。
   - **跨对话零出现**：不计算 `crossCount`、不输出「跨对话/其他对话」字样、不输出 `list_partner_pending_matters` 工具名。跨对话信息仅当搭档明确要求打开或接手其他对话事项时，由海獭根据工具自身描述主动调用 `list_partner_pending_matters` 拉取。
   - **数据读取层说明**：当前仍调用既有仓储 `findWaitingOnPartner()` 后在内存按 `conversationId` 过滤（输出层严格隔离，非 SQL 层下推）。该读取层下推留作后续优化，不影响本对话的模型上下文隔离。
   - 保留仓储异常捕获返回空串（best-effort，不阻断发言与交棒）。
2. **两个调用点**（`speakDecisionAgendaNote` 与 `registerMatterOnTaggedYield`）均传入 `conversationId: ctx.conversationId`。
3. **`prompts/identity/BIG_OTTER.md`** 待办裁决纪律末句改为：「呈搭档裁决时，回执附注里的本对话待办要一并提出（逐条附建议）；但需授权合入的 PR 仍各自用独立消息与按钮呈递（一条消息只放一个 PR 链接），不合并授权。跨对话待办默认隔离不出现；仅搭档明确要求打开或接手其他对话事项时，才查 list_partner_pending_matters。」（文件体积 8191B ≤ 8597B ratchet）。

**不做什么（非目标）**：不改 `list_partner_pending_matters` 工具本身（显式拉取通道保留，其描述已限定搭档明确要求/全局清账场景）；不改 `matter_sweep` 跨对话巡检职责；不新增配置开关或数据库 schema。

## 机制识别与修改类别

- 机制识别检查：未新增配置/枚举/开关、未新增状态生命周期、未新增定时任务、未新增消息格式、未新增持久化存储、未新增跨模块调用路径；仅收窄既有函数 `buildPartnerDecisionAgenda` 的查询过滤与输出范围，**不涉及净新增机制**（不触发机制预算四问与重对抗门）。
- Modification-Class：`scope-reduction`（将默认注入范围从全库跨对话收窄至当前会话）。

## 影响面与风险

- 改动文件：`tool-factory.ts`、`prompts/identity/BIG_OTTER.md`、`yield-agenda.test.ts`、`matter-dialog-confirm-scope.capability.test.ts`。
- 模型可感知变化：呈递决策卡或 L2 交棒时，回执只列出本对话其他待拍板事项并提示一并提出；他对话事项（含计数与跨对话工具指引）在默认回执中完全不出现。若搭档明确要求「看看其他对话待办」或让海獭接手其他对话事项，海獭仍可调用 `list_partner_pending_matters`。
- 风险：本对话待拍板事项较多时（如 >20 件），一并列出会拉长该次工具回执——这是按对话隔离主动提出欠账的预期行为，且严格局限在当前对话内。
- 回滚方式：revert 本 PR 的 squash commit 即可恢复原行为。

## Verification

### 失败用例证据（bugfix）

复现步骤：数据库中同时存在 `conv-1` 与 `conv-other` 的 `WAITING_PARTNER` 事项（跨对话 5~7 件、本对话 0 或 8 件），调用 `buildPartnerDecisionAgenda(repo, fresh.id, { conversationId: 'conv-1' })`。

- **两轮修复前失败输出**：
  - 第一轮（原始 `origin/main` 实现，全量跨对话明细 + 并入诱导）：`Tests 2 failed | 3 passed (5)`，返回串含 `「别家对话的历史决策点 5001」` 与 `建议在 yield 提交前把以上事项并入本次决策卡`。
  - 第二轮（仅收窄数量/保留跨对话计数行的中间实现，即搭档指出未按隔离第一性原理改的版本）：暂存新实现后运行 `yield-agenda.test.ts` → `Tests 3 failed | 2 passed (5)`：
    - `仅有跨对话等待事项` 失败：`expected '\n[跨对话待办边界] 其他对话另有 7 件等待事项——…' to be ''`（跨对话计数行仍在注入）；
    - `本对话与跨对话并存` 失败：`expected [ …(5) ] to have a length of 8 but got 5`（本对话 8 条被 5 条上限截断）；
    - `无本对话其他等待事项（即使跨对话有存量）` 失败：同样因返回 `其他对话另有 1 件` 而非 `''` 失败。
- **最终修复后通过输出**：
  - `npx vitest run tests/interface-adapters/agent-runtime/tools/yield-agenda.test.ts` → `Test Files 1 passed (1)`，`Tests 6 passed (6)`；
  - 先 `npx tsc && npx tsc-alias -f` 编译 dist，再 `npx vitest run --config vitest.capability.config.ts tests/capability/matter-dialog-confirm-scope.capability.test.ts` → `Test Files 1 passed (1)`，`Tests 2 passed | 1 skipped (3)`（脚本驱动用例同时覆盖 speak 决策卡回执与 `expects_partner_decision: true` 的 L2 yield 登记回执两条 tool_result wire，断言二者均含本对话旧件短锚，且不含他对话短锚/标题、`跨对话`、`其他对话`、`list_partner_pending_matters` 或并入诱导；跳过项为未配置 LLM 端点的采样用例，与 CI 口径一致）；
  - `node scripts/lint-prompt-size.mjs` → `0 超预算或协议冲突`（BIG_OTTER 8191B ≤ 8597B ratchet）。

### 机器锚点与 agent 陈述分层

- 机器锚点：本 PR diff、CI 各 job 结果（见 PR Checks，同 head 以 Checks 页为准）。
- agent 陈述（本地运行结果，未经独立第三方复验）：上述单测 6/6、capability 脚本驱动 2/2 已在作者 worktree 实跑通过；完整结果以同 head GitHub CI 为准。
