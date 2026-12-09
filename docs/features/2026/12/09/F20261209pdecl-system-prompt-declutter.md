---
id: F20261209pdecl
title: 系统提示词大扫除：逐字审计出清 + 全文文案重写 + 体积闸预算重设
summary: 对每轮注入的三个提示词文件（SYSTEM.md 24KB / BIG_OTTER.md 16KB / SMALL_OTTER.md 8.6KB）按五问判据（每轮牵引力/行为效应/内容类别/准确性/重复性）逐块审计出清——定时任务业务规则搬回任务 prompt、观测数据与决策史归特性文档、重复段归工具描述/skill 单点；全文文案重写说人话；lint-prompt-size 预算重设为出清后实测值并补「加 X 减 X」上调纪律。起因：搭档读完换世初始上下文全字段表后提 8 条批评并要求第一性原理逐字审视。
doc_type: feature
change_type: prompt
tags: [system-prompt, entropy-reduction, declutter, lint-prompt-size]
modules: [.pi/SYSTEM.md, prompts/identity/BIG_OTTER.md, prompts/identity/SMALL_OTTER.md, prompts/scheduled/daily-health-check.md, prompts/scheduled/每日-issue-处理.md, scripts/lint-prompt-size.mjs]
capability_test: "n/a: 提示词内容出清与重写，机械闸为 lint-prompt-size（预算重设）与 lint-prompt-anchors；行为保持由异体对抗审视逐条核对审计报告处置表的「删了谁受损」"
created_at: 2026-12-09
created_in_conversation: 9993f9b1-bea7-41b6-9313-bc33ba23f77e
intent:
  problem: "搭档读完换世初始上下文全字段表后提 8 条批评（文案电报体/定时任务业务规则入脑/观测数据冻结进规则/工具字段规范重复注入/元信息出戏/黑话段落/skill 级流程进系统提示词/注入机制归属疑问），并要求从第一性原理逐字审视每一句话。审计实证：SYSTEM.md 9/9 熵减至 7.9KB 后无牙回涨（9/17 砺剑实测 15KB，今天 24KB）；lint-prompt-size 闸已存在但预算锚定肿胀值（24,089B vs 现状 23,967B，余量 122B）；「净增熔断」细则唯一载体竟是 SYSTEM.md（任务 prompt 缺位）；BIG_OTTER 与 SYSTEM.md 存在逐字重复段（含错别字「小獭千在那儿」）。"
  expected_effect: "三个提示词文件 48.5KB → 约 29-31KB（降约 40%），每轮注入面只留每轮都需要的行为指令；定时任务规则单点归任务 prompt；观测数据/决策史归特性文档；体积闸预算锚定出清后实测值且上调须等量出清，回涨有牙。"
  verify_by:
    type: behavior_check
---

# 系统提示词大扫除：逐字审计出清 + 全文文案重写 + 体积闸预算重设

## 背景与起因

2026-12-09 对话「重启獭生优化2」：搭档要求把换世初始上下文逐字段全真贴出（40 字段一张表，session DB entry 299/296 实测导出），读完后提出 8 条批评，随后升级为「从第一性原理出发审视每一个字每一句话的合理性、准确性，不能局限于这 8 点」。

审计报告全文（40 余块逐块判定）：本对话工作区 context-audit-20261209.md（产物 9b626ba4）。关键锚点：

- 历史曲线：SYSTEM.md 7.9KB（9/9 F20260909sentr 熵减后）→ 15KB（9/17 砺剑体检实测，8 天回涨 91%）→ 24KB（今日 wc -c）
- 闸现状：scripts/lint-prompt-size.mjs CORE_PROMPTS 预算 24089/16291/8643B（只降棘轮锚定肿胀值，11/25 曾有带理由上调 +207B），接 CI（.github/workflows/ci.yml:85）
- 逐条溯源：issue 纪律=PR 861 引入、PR 1558 增补；空结果率=PR 1014；增长纪律=PR 861；自愈上报现形态=PR 1879；闭环口径=PR 1882；PR 后硬规则=PR 375
- 熔断缺位实证：daily-health-check.md 全文无「净增熔断」（grep），仅 每日-issue-处理.md 有同名概念

## 方案（搭档 2026-12-09 18:16 卡片拍板「批准整体执行（完整审计版）」）

两个 commit 分开可审：

1. **出清**（纯删/搬，行为等价为目标）：
   - R2「Issue 纪律」段 → 搬进 prompts/scheduled/daily-health-check.md「issue 产出规范」节（净增熔断细则先搬家再删，防规则丢失）；每日-issue-处理.md 核对同名概念合并
   - R4 删「空结果率约 1%」观测数据；R6 删事故史叙事；可用模型删「1x1 PNG 实测」观测注记
   - R5 自愈上报压成两行（字段规范单点归 speak 工具描述）
   - 「本文件的增长纪律」→ 移入 lint-prompt-size.mjs 报错文案
   - BIG_OTTER 删「闭环口径分类前置」（归 transition_matter 工具描述）、「呈搭档拍板的硬规则」（与 R8 逐字重复）、「獭间信号裁决义务」（与 SYSTEM.md 獭间信号协议逐字重复，含错别字）、「首哑处置」（移入 otter-summon skill）、「附录：术语说明」（11/25 已删过低频词条，本轮删完）、「PR 后/检视后的硬规则」留一行指针
   - 待办裁决纪律（BIG+SMALL）压成触发原则，程序细节归工具描述
   - SMALL_OTTER 同步压缩重复段
2. **文案重写**：三文件逐字润色，规则语义不变、电报体改人话
3. **闸重设**：lint-prompt-size.mjs CORE_PROMPTS 预算改为出清+重写后实测值；上调纪律补「加 X 减 X」等量出清要求

另起 PR 2（代码）：低频工具（archive_artifact_for_reconciliation、matter_sweep、manage_healing_events、upload_device_file、belief_dispute 等）改 exposure:"deferred"，预计移出 8-10K 字符。

## 影响范围

每轮注入面（三个 prompt 文件 + 两个定时任务 prompt + 一个 lint 脚本）。不改运行时代码行为；风险为误删仍在生效条款——缓释：处置表逐条附去向，异体对抗审视逐条核对。

## 取舍

- 否「只润色不出清」：错位照在、回涨照旧
- 否「出清不重设闸预算」：砺剑已实证 8 天回涨
- 否「一次性全量重写」：diff 不可审，采两阶段渐进

## 验证

- lint-prompt-size（新预算下通过）、lint-prompt-anchors、lint-skills 全绿
- 熔断规则搬家后 daily-health-check.md 含完整细则（grep 实证）
- 对抗审视逐条核对处置表「删了谁受损」

## 实施结果（2026-12-09）

三 commit 落地：e78db8343 出清 / c53ef1b65 全文重写 / b8f417db2 预算重设。
实测体积：SYSTEM 23967→21547B、BIG_OTTER 15930→8218B、SMALL_OTTER 8643→6254B
（合计 48.5KB→36KB，降约 26%；出清阶段降幅 35%，重写口语化略回升）。
预算棘轮已错定实测值，增量纪律（加 X 减 X + 牵引力三问）进 lint 报错文案。
途中criteria lint 拦下一宗字面 pattern 丢失（「验证断言」段表述合并事故），已恢复——
防线按设计工作。
