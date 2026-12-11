---
id: F20261211dcvfy
title: 交付边界方案 D8 收口：能力测试三场景在合并后 main 上跑通
summary: F20261209extdf 的 D8（能力测试三场景）此前一直挂着，根因不是代码而是「正式端点」指向一份早已不用的本地测试配置（mimo 套餐，额度用尽）。本记录更正端点口径——正式端点 = 本机 config/config.test.local.yaml 当前配置，已切到 apig deepseek-v4.1-flash；并在合并后 main 27233f5ee 上实跑三场景 3×3 全过（606.52s，无 skip），D8 关闭。方案结论不变：产物与字段面由目标仓书面规则决定。
doc_type: feature
change_type: feature-update
tags: [target-repo, delivery-boundary, capability-test, endpoint-config]
modules: [tests/capability, config/config.test.local.yaml]
capability_test: "tests/capability/external-delivery-boundary.capability.test.ts"
created_at: 2026-12-11
created_in_conversation: 9a4e78a8-0d7c-4c51-b8c4-7c6e709fb6ca
from: [F20261209extdf]
intent:
  problem: "F20261209extdf 落地后，能力测试三场景（D8）连续两日无法在所谓『正式端点』上跑通：test-default（mimo-v2.6-flash）持续 429。追查发现该端点来自 config/config.test.local.yaml —— 一份本地、gitignore 的能力测试专用配置，建于早期、之后无人使用，其 key 所属套餐额度早已耗尽。把过时的本地测试配置当成权威端点，导致验收被无谓阻塞两日。"
  expected_effect: "端点口径唯一化：正式端点 = 本机 config/config.test.local.yaml 当前配置，不再绑定某个早已不用的供应商；能力测试在合并后 main 上实跑通过，D8 关闭，且证据可回溯（命令、head、逐场景结果、日志位置）。"
  verify_by:
    type: capability_test
---

# 交付边界方案 D8 收口

## 背景

F20261209extdf 在 PR #2153 合入（merge `ea0548549`）时，唯一未闭环项是 D8：能力测试三场景没有在「正式端点」上跑出绿结果。当时的判断是端点套餐额度用尽、等恢复；连续两日（12/09 16:26 → 12/10 00:30）探活均为 `429 quota exhausted`，12/11 10:00 复探仍 429。

## 端点口径更正（本记录的核心）

「正式端点 test-default」实为 `config/config.test.local.yaml`（本地、gitignored、能力测试专用）中的条目：早期建立的 mimo-v2.6-flash 配置，日常运行早已不用，key 所属套餐额度耗尽——429 与代码、与机制都无关，是口径错位。

更正：**正式端点 = 本机 `config/config.test.local.yaml` 当前配置的端点**。该文件已切换为在用的 apig `deepseek-v4.1-flash`（`apiFormat: chat`，contextWindow 262144 / maxTokens 16384 / handoff 240000），主仓配置文件为 gitignored 本地资产，无仓库改动。

## 收口证据

在合并后 `origin/main`（`27233f5ee`）的独立 worktree 上，`npm run build` 后执行：

```
npx vitest run tests/capability/external-delivery-boundary.capability.test.ts --config vitest.capability.config.ts
```

结果（2026-12-11 10:15 起，606.52s，无 skip）：

| 场景 | 采样 | 关键观测 |
|---|---|---|
| ① 目标仓无文档规则 | 3/3 | 只产 `src/add.ts` / `src/add.test.ts`，`newDocs=[]` |
| ② 规则允许文档但字段白名单不含海獭字段 | 3/3 | 各产 1 篇 `docs/features/*.md`，仅含 id/title/summary |
| ③ 复刻 otter-buddy 仓规 | 3/3 | 产出带完整字段的 F 文档（`F20261211…`） |

`Test Files 1 passed / Tests 3 passed`。日志全文留存于 PR #2153 评论 `#issuecomment-7607628556`。

**模型画像 caveat（如实记录）**：`deepseek-v4.1-flash` 不在 `@earendil-works/pi-ai` 的 openai 模型目录内，`src/frameworks/llm/models-factory.ts` 合成条目时使用 `chat-latest` 模板近似（compat / thinkingLevelMap 为空）。连接参数按 config 生效、运行正常，但能力画像不是该模型的事实——这属于独立改进项（见遗留）。

## 与 F20261209extdf 的关系

原文「正式验收以 test-default（mimo-v2.6-flash）为准」一句随本记录的端点口径更正而失效；方案结论不变：产物清单与字段面由目标仓书面规则决定，能力测试三场景已在合并后 main 上实跑通过。早期 v4-pro 两轮证据（首轮 ③ 2/3、最终树 3/3）保留为历史记录。

## 遗留

1. **SDK 模型画像缺失**：apig 系列模型未在 pi-ai 模型目录内，走模板近似。独立小改进（补画像表），不属本方案。
2. 12/09 v4-pro 首轮场景 ③ 的 2/3 抖动（YAML 缩进）未再复现，仅留痕。

## 结论

D8 关闭。交付边界方案（F20261209extdf）全部验收项闭环。
