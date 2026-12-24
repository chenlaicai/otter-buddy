---
id: F20261224cmatb
title: 呈递回执议程按对话边界收窄：跨对话待办默认不注入明细与并入诱导
summary: "呈搭档拍板的 speak/yield 回执不再附带跨对话待办明细（短锚/标题/PR 号）与「建议并入本次决策卡」诱导；跨对话仅保留一行计数与边界提示，本对话存量事项限 5 条供参考。同步修正 BIG_OTTER 提示词中的跨对话并入指令。"
change_type: fix
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: 海獭呈搭档拍板时，speak 与 yield 回执反复注入跨对话全量等待事项（数十件历史件）明细并诱导并入当前决策卡，干扰当前对话的裁决边界
  expected_effect: 回执附注只含本对话参考事项（最多 5 条）与跨对话计数边界提示；跨对话明细默认不进模型上下文，仅在搭档明确要求或清账场景由獭主动拉取
  verify_by:
    type: behavior_check
---

# 呈递回执议程按对话边界收窄：跨对话待办默认不注入明细与并入诱导

## 背景与意图锚

- 关联问题：#2322（matters 聚合呈递默认把跨对话待办注入当前对话决策场景）。
- 搭档裁定（2026-12-24，对话区原话要点）：「我记得明明要求过，不要轻易去动其他对话的代办啊。不是不允许，而是系统必须让海獭感知清楚，正常情况下只处理当前对话的代办，除非我明确要求或者当时的场景要求要跨对话处理，否则都不应该感知到其他对话的代办啊。」

### 与 2026-12-23「把挂在待办上的也一并呈我」的关系

12-23 的原意是把**挂在当前对话待办板上的事项**一并带到搭档面前；原实现把口径做成了 `findWaitingOnPartner()` **跨对话全量清单**（含数十天前他对话历史件），并在 speak 与 yield 两处回执反复附上「建议在 yield 提交前把以上事项并入本次决策卡（多事项多按钮）」。本次修订保留「同对话事项可参考」的合理内核，切断跨对话明细默认注入与并入诱导。

## 根因（两处注入点 + 一处提示词放大器）

1. `src/interface-adapters/agent-runtime/tools/tool-factory.ts` 的 `speakDecisionAgendaNote`：speak 正文含 `otterCard.submit` 卡片时即调用 `buildPartnerDecisionAgenda`，把跨对话清单塞进 speak 工具结果回执（模型在提交 yield 前就会读到）。
2. 同文件 `registerMatterOnTaggedYield`：L2 `yield` 登记 matter 后再次把同一跨对话清单塞进 yield 回执。
3. `prompts/identity/BIG_OTTER.md` 待办裁决纪律末句要求「呈搭档裁决类内容时，把回执附注里的等待事项与本呈请一并带上（决策卡多事项多按钮）」，从模型行为侧放大上述注入。

## 方案与关键取舍

1. **`buildPartnerDecisionAgenda` 按对话拆分存量等待事项**（排除 `justRegisteredId`）：
   - 本对话（`m.conversationId === opts.conversationId`）事项：最多列前 5 条（短锚/标题/状态/PR 号/已等天数），附注明确「仅在与本次呈请相关时参考，无关事项不强行并入」；超 5 条提示查 `list_matters`，不再指向跨对话全量工具。
   - 跨对话事项：只输出一行 `[跨对话待办边界] 其他对话另有 N 件等待事项——默认不在本次呈递处理或合并；仅当搭档明确要求或进入跨对话清账场景时，才调用 list_partner_pending_matters 拉取明细。` 不含任何明细、不含「并入决策卡/多事项多按钮」字样。
   - 未传 `conversationId` 的调用：保守把全部存量视为跨对话，只给计数不列明细（防未来新调用点漏传参数导致跨对话明细泄漏）。
   - 保留既有边界：`forOtterType === 'small'` 返回空串（跨对话权限口径不变）；仓储异常捕获返回空串，不阻断发言与交棒。
2. **两个调用点**（`speakDecisionAgendaNote` 与 `registerMatterOnTaggedYield`）显式传入 `conversationId: ctx.conversationId`。
3. **`prompts/identity/BIG_OTTER.md`** 末句改为聚焦当前事项、跨对话默认不并入，仅搭档明确要求或清账时查询 `list_partner_pending_matters` 呈报（文件体积 8040B，未超原 8050B 只降 ratchet）。

**不做什么（非目标）**：不改 `list_partner_pending_matters` 工具本身（显式查询通道保留）；不改 `matter_sweep` 的跨对话巡检职责；不新增配置开关或过滤规则表（纯代码路径边界收窄）。

## 机制识别与修改类别

- 机制识别检查：未新增配置/枚举/开关、未新增状态生命周期、未新增定时任务、未新增消息格式、未新增持久化存储、未新增跨模块调用路径；仅收窄既有函数 `buildPartnerDecisionAgenda` 的输出范围与调用参数，**不涉及净新增机制**（不触发机制预算四问与重对抗门）。
- Modification-Class：`scope-reduction`（收窄跨对话信息进入当前对话回执与提示词的范围）。

## 影响面与风险

- 改动文件：`tool-factory.ts`、`prompts/identity/BIG_OTTER.md`、`yield-agenda.test.ts`、`matter-dialog-confirm-scope.capability.test.ts`。
- 模型可感知变化：呈递回执中不再出现他对话待办的短锚/标题/PR 号，也不会收到「并入本次决策卡」的指令；若搭档临时要求「把其他对话等我的也一起看看」，模型仍可显式调用 `list_partner_pending_matters`（能力未删）。
- 回滚方式：revert 本 PR 的 squash commit 即可恢复原议程文案。

## Verification

### 失败用例证据（bugfix）

复现步骤：在含 `conv-1` 与 `conv-other` 两个会话、且 `conv-other` 存在 `WAITING_PARTNER` 事项的数据库上，调用 `buildPartnerDecisionAgenda(repo, fresh.id, { conversationId: 'conv-1' })`。

- **修复前失败输出**（未改实现、先写新契约测试，`npx vitest run tests/interface-adapters/agent-runtime/tools/yield-agenda.test.ts`）：
  - `Tests 2 failed | 3 passed (5)`；
  - 失败 1（跨对话不注入明细）：实际返回含 `「别家对话的历史决策点 5001」(WAITING_PARTNER · PR #5001 · 已等 0 天)` 及 `建议在 yield 提交前把以上事项并入本次决策卡（多事项多按钮）`，断言 `toContain('list_partner_pending_matters')` / `not.toContain(短锚)` 失败；
  - 失败 2（同对话与跨对话区分）：实际返回混入 `「跨对话决策点 4003」`，`AssertionError: expected ... not to contain '跨对话决策点 4003'`。
- **修复后通过输出**：
  - `npx vitest run tests/interface-adapters/agent-runtime/tools/yield-agenda.test.ts` → `Test Files 1 passed (1)`，`Tests 6 passed (6)`（首轮 5 条契约用例之上补入第 6 条：同对话 12 条只列前 5 条、提示「另有 7 件，查 list_matters」、跨对话 3 条只给计数不列明细的封顶回归保护）；
  - 先 `npx tsc && npx tsc-alias -f` 编译 dist，再 `npx vitest run --config vitest.capability.config.ts tests/capability/matter-dialog-confirm-scope.capability.test.ts` → `Test Files 1 passed (1)`，`Tests 2 passed | 1 skipped (3)`（脚本驱动用例同时覆盖 speak 决策卡回执与 `expects_partner_decision: true` 的 L2 yield 登记回执两条 wire 路径，断言全场景 wire 不含他对话短锚/标题与并入诱导；跳过项为未配置 LLM 端点的采样用例，与 CI 口径一致）；
  - `node scripts/lint-prompt-size.mjs` → `0 超预算或协议冲突`（BIG_OTTER 8040B ≤ 8050B ratchet）。

### 机器锚点与 agent 陈述分层

- 机器锚点：本 PR diff、CI 各 job 结果（见 PR Checks，同 head 以 Checks 页为准）。
- agent 陈述（本地运行结果，未经独立第三方复验）：上述单测 6/6、capability 脚本驱动 2/2 已在作者 worktree 实跑通过；pre-commit 钩子触发的 `npm run check` 与 `lint:criteria` 本地 PASS（详细结果以同 head GitHub CI 为准）。
