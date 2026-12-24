---
id: F20261224sqlag
title: 议程附注按会话下推 SQL 过滤，避免全库拉出等待拍板事项
summary: findWaitingOnPartner 增加可选 conversationId 参数并下推 matters.conversation_id 到 SQL WHERE；buildPartnerDecisionAgenda 传入 opts.conversationId 只读本对话行；list_partner_pending_matters 不传参保持跨对话全量入口不变。
change_type: fix
capability_test: "n/a: 纯 SQL 查询下推与参数透传优化，不改变模型可见议程内容与 prompt 语义；由仓储单测与议程行为单测覆盖"
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "buildPartnerDecisionAgenda 每次调用 findWaitingOnPartner() 拉取全库 WAITING_PARTNER / DONE_PENDING_CONFIRM 行再在内存按 conversationId 过滤；跨对话积压事项较多时，每次带决策卡 speak 或 L2 yield 都全量读取无关行（#2333 遗留非阻断优化 #2337）。"
  expected_effect: "传 conversationId 时 SQL 带 AND conversation_id = ? 条件，只返回本对话等待事项；不传参时仍返回跨对话全量清单；按有效等待起点升序的规则、议程输出文案与异常降级行为均不变（同起点并列次序不作契约承诺）。"
  verify_by:
    type: behavior_check
---

## 背景与目标

#2333 将 `buildPartnerDecisionAgenda` 的输出收敛为「只含本对话待办、跨对话零出现」，但仍调用无参 `findWaitingOnPartner()` 全库拉取后在内存过滤（#2337）。本次把会话条件下推到 SQL，保持有效等待起点升序规则、议程集合与文案不变；排序键仅 `COALESCE(waiting_since, created_at)`，同起点并列行在索引扫描与全表扫描下的相对次序可能不同，不作契约承诺。

## 方案与取舍

- `MatterRepository.findWaitingOnPartner(conversationId?: string)`：可选参数，向后兼容既有调用与 mock。
- `SqliteMatterRepository.findWaitingOnPartner(conversationId)`：`conversationId !== undefined` 时在 `WHERE state IN ('WAITING_PARTNER', 'DONE_PENDING_CONFIRM')` 后追加 `AND conversation_id = ?` 并绑定参数；不传参时 SQL 与排序保持原样。`list_partner_pending_matters`（`matter-partner-pending-tool.ts`）继续无参调用，跨对话全量入口不变。
- `buildPartnerDecisionAgenda`：传 `opts.conversationId`（前置早退已保证非空），并保留 `m.conversationId === opts.conversationId` 内存守卫作为防御。
- 机制判定：未命中机制识别检查点——无新增状态机、守卫、定时任务或流程环节，仅既有 SQL 查询条件参数化（修法①既有语义内修，`narrow-fix`）。
- 最简实现检查：复用既有 `findWaitingOnPartner` 方法加可选参数，不新增仓储方法，已过最简检查。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 仓储按会话过滤（含下推判别） | 两对话各有等待事项时调 `repo.findWaitingOnPartner('conv-1')`，同时观察 `Statement#all()` 交给 JS 的原始行 | 仅返回 `conv-1` 行，且 `Statement#all()` 原始行全为 `conv-1`（排除 SQL 全量读再 JS filter） |
| 跨对话全量入口不变 | 无参调 `repo.findWaitingOnPartner()` | 返回全部对话 `WAITING_PARTNER`/`DONE_PENDING_CONFIRM` 行并按等待起点升序 |
| 议程按会话下推 | 调 `buildPartnerDecisionAgenda(repo, id, { conversationId: 'conv-1' })` | `findWaitingOnPartner` 以 `'conv-1'` 调用，议程仍只含本对话待办 |
