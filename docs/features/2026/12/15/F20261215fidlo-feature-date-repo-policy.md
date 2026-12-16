---
id: F20261215fidlo
title: 定稿日期退出通用合入工具
summary: 海獭通用合入工具不再查询 PR 标题以判定编号日期。仅在目标仓书面要求合入日编号时，按仓规核对和顺延。保留合入授权、目标与状态校验、检视闭环、审计、原生 GitHub 合入及失败诊断。不改海獭自仓编号规则、CI 日期窗口或历史文档。
doc_type: feature
change_type: fix
created_at: 2026-12-15
created_in_conversation: 9a4e78a8-0d7c-4c51-b8c4-7c6e709fb6ca
from: [F20261210fiddr, F20261103prdbg, F20260914prdb]
capability_test: tests/capability/golden/golden.capability.test.ts
intent:
  problem: "通用 merge_pr 把海獭自仓合入日编号政策外推给所有目标仓，并在额外查询标题失败时拒绝合入。"
  expected_effect: "在目标与状态合法、搭档授权有效、独立检视闭环通过的 mock 条件下，有无 repo 的跨日 F 标题均不触发标题查询，直接走已有审计与原生 gh pr merge 路径。"
  verify_by:
    type: behavior_check
---

# 定稿日期退出通用合入工具

## 背景与设计取舍

2026-12-15 14:53 改造规格第 04 项，搭档 15:01 授权实施；基线 `4ba9652f06e8729987702b11b7c76bc3e1c3823d`。基线 `tool-factory.ts:1546–1592,1607–1624` 将海獭自仓的上海时区合入日规则作为通用工具闸；非 F 标题也会先查标题，查询出错即拒绝。问题是仓库政策管辖越界，不是日期运算有误。

`Modification-Class: deletion`。删工具专属日期查询、算法和拒绝指引；仅同步检视、终审技能中的适用条件。按仓名特判仍会让通用工具维护目标仓政策；把严格日期检查移进仓端属于不同决策，不在本次实现。无净新增机制：未新增配置、开关、存储或仓端门禁；合入授权与风险接受仍归人。自仓规则继续由既有检视、终审和合入前核对执行；`.github/workflows/ci.yml:33–45` 的日期窗口不等价于精确合入日硬闸。

## 退休接管

| 被删/替换状态或路径 | 原保护的不变量与异常 | 原旁系消费者 | 接管或残余 |
|---|---|---|---|
| 合法 OPEN PR：同日 F 或无 F 前缀进入 merge；跨日、未来日期 F 被拒 | 旧闸将 Shanghai 当日作为统一精确比较基准，不读取文档 | 合入点 `performMerge`；纯函数与全链测试；历史实现文档 | 不在通用工具接管标题规则。目标仓书面要求合入日时，检视/终审/合入前沿用该仓流程；自仓精确合入日不再由运行时机械兜底。其他平台保护不变。 |
| 单独标题查询：成功才走比较；异常时拒绝 | CLI 查询失败、超时或返回不可解析会阻断；查到的 JSON 缺标题则旧实现按空标题跳过 | `execFileAsync` 调用、拒绝回执和日期专项 mock；基线 `git grep` 检得日期 helper 仅在生产实现及该测试中被引用；两个 live skill 的改名指引仍为流程消费者 | 无标题请求，因此没有对应的标题查询失败；不是放宽状态查询。目标/状态错误、状态查询失败仍拒绝，平台合入失败仍走现有诊断。 |
| 双向验收与保留保护 | 授权缺失/过旧不合入；目标不匹配、不合法状态、闭环失败不合入；合法授权审计先落，平台可拒绝 | 既有 `merge-pr-tool.test.ts`、检视闭环脚本与审计、平台失败诊断 | 均维持原调用与测试；A/B 独立工作线形成的改动不在本分支引入。 |
| 检视、终审、隔日核对 | 未顺延回退、三处一致、隔日提示，以前写成所有 F 标题通用要求 | `review-dimensions.md`、`review-protocol/SKILL.md`、自仓 `docs/README.md:19` | 两处 live skill 仅在目标仓明文要求时继续核对；新提交仍需复核。若实际合入日比终审日晚，合入前重核；漏检时可能合入旧日期编号，不与 CI 窗口混称。 |

## Acceptance Test

| 场景 | 操作 | 预期与本地结果 |
|---|---|---|
| 模拟跨日 F（默认仓和显式 repo）与无 F 标题 | 保留基线生产代码，仅应用本 PR 新测试；运行 `npx vitest run tests/interface-adapters/agent-runtime/tools/merge-pr-tool.test.ts -t '不代目标仓'`；再跑实现后同测试 | 旧 3 个用例全红：跨日两例 `view --json title` 取代预期 `merge`；非 F 额外查询 title。新 3 个全绿：`view --json state,createdAt` 后即调用 `merge --squash`，显式 repo 两次均保留；无任何标题查询。 |
| 合入入口与呈递旁系回归 | `npm test -- tests/interface-adapters/agent-runtime/tools/merge-pr-tool.test.ts tests/interface-adapters/agent-runtime/tools/pr-card-gate-speak-yield.test.ts` | 73/73 通过：授权、状态、目标、闭环、审计、平台失败诊断及呈递保留。全程 mock，不合入实际 PR。 |
| 目标仓政策 | 对照两处 live skill 与未改的 `docs/README.md:19`、CI 33–45 行 | 只有书面规定要求合入日编号才顺延；保留精确日期不等价提示。需异模型重放；现存自动化相邻锚点 `date-before-feature-id`（生成 ID）与 `b5-yield-requires-delta-review`（处置后复核）不判定跨仓顺延。本地尝试运行相邻两场景，因测试 LLM 端点未配置被跳过，未取得真模型证据。 |

最简检查：保留原生 `gh pr merge` 和现有流程；没有另写日期替代实现，不引入依赖或新入口。负面验收：明确退役工具对自仓的精确合入日强制拒绝及查询失败拒绝；这两项不能从仓端 CI 的日期窗口推导为仍有机械接管。

## Rollback

按本 PR 提交做正常 revert：恢复工具标题查询、上海日期比较、对应测试和两处原 skill 口径，不需要数据迁移。回退会重新对所有仓应用旧规则，并恢复额外标题查询失败即阻断的行为。
