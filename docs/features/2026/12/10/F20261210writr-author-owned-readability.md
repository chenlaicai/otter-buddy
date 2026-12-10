---
id: F20261210writr
title: 汇报可读性由作者负责，不召唤小獭试读
doc_type: feature
change_type: prompt
created_at: 2026-12-10
created_in_conversation: 22384d0b-d5c6-4601-83c8-2531994f022f
modules: [prompts/identity/BIG_OTTER.md, .pi/skills/review-protocol, .pi/skills/otter-summon]
summary: 取消为作者自己的文字召唤小獭试读、等待回执的流程；先按读者背景写，再由作者自检。
tags: [readability, prompt, collaboration]
capability_test: 'n/a: 写作纪律；没有对应现成 Golden Gate 场景，措辞与边界走异体审视，实际模型遵守情况需观察。'
intent:
  problem: '2026-12-10 搭档指出，仅为判断自己写的文本是否可读而召唤小獭过重；应先优化作者怎么写。'
  expected_effect: '大獭不为自己的文案召唤试读小獭；作者先补读者缺失的上下文，自查首屏、正文与卡片。实质审视与搭档拍板不变。'
  verify_by:
    type: human_judge
---

# 汇报可读性由作者负责

## 决策

搭档在 2026-12-10 本对话说：「为了 自己写的文本是否可读 然后拉一个小獭进来的行为 过于重了」；「应该是 优化 作者如何写好这段文本，而不是事后拉个小獭来看」。旧规则来自 #1715 与 #1789；排查在 Codex 和 DeepSeek V4.1 Flash 均见主动召唤。

## 改动与边界

- 身份提示、召唤入口、决策简报规范和模板同步取消纯文案试读流程，包括回执等待和降级标记。
- 作者动笔前先区分读者已知背景、新增事实和下一步；发前同读正文与卡片标题、首屏、按钮。搭档说没看懂时当场重写。
- 紧急预警先于完整报告。代码、设计方案的独立审视、终审和授权门均不变；不改运行时或工具权限。

## 验证与回滚

核对四个生效入口无旧回执流程并保持实质审视要求。规则靠提示执行，非运行时拦截；合入后用下一次真实汇报观察是否仍有仅为试读的召唤。不把文案检查声称为模型行为已验证。

需要回滚时以独立 revert PR 还原本次变更；无数据迁移。
