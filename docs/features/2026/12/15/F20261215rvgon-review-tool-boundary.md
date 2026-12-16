---
id: F20261215rvgon
title: 把 PR 检视回执校验交还目标仓
summary: 交棒和执行合入不再运行海獭通用的 GitHub Review 文本判定器；独立审视、目标仓门禁、授权和审计不变，明确同一提交的 CI 通过后新增阻断 Review 的剩余窗口。
change_type: feature
from: [F20261118rvcls, F20261119mrgsp, F20261211prctx, F20261214rcuse]
created_at: '2026-12-15'
created_in_conversation: 9a4e78a8-0d7c-4c51-b8c4-7c6e709fb6ca
capability_test: tests/capability/golden/golden.capability.test.ts
intent:
  problem: '工具把 GitHub Review 格式和可查询性当成所有仓库的条件，连如实汇报未审或有阻断也可能被退回。'
  expected_effect: '交棒和合入工具不再查询通用 Review 文本；交棒仍遵守已有呈递校验，合入仍遵守授权与目标仓保护，现行独立复核纪律不降级。'
  verify_by:
    type: behavior_check
---

## 问题与边界

搭档 2026-12-15 15:01「ok 按这个来做」确认附件《海獭强约束逐条改造规格》对照表 01（附件 `744182cb-e68e-43f7-8a51-b410d050e7bf`），基线 `4ba9652f06e8729987702b11b7c76bc3e1c3823d`。`yield` 原来从正文猜测 PR 和仓，再查当前提交的检视回执；`merge_pr` 在真实授权通过后还会再跑一次同一脚本。两个入口都可能被 Markdown 格式或查询故障挡住。

CoLink PR 5304 在同一提交 `804e4ff5686031ec3f7360c1ba9c23190bf736a8` 的三条 `COMMENTED`，只读回放依次为 `no_conclusion → no_disposition → closed`；不是代码、基线或测试变化。对照本对话 14:24 `f0939e41`、14:45 `15ebdcb8` 与 `A-5304-replay.log`。已合入的现场只供只读取证；合入输入模拟为 `OPEN`，不在真实 PR 上试合。

## 设计取舍

- `yield` 不再识别用于检视查询的 PR 目标，也不根据 GitHub Review 拒绝交棒；保留卡片/L2、裸链/登记、路由和待办。`merge_pr` 不再调用 Review 判定器；原仓库和编号参数校验、状态、授权、日期、审计、普通 GitHub 合入与失败诊断照旧。没有管理员绕过。
- 独立审视触发范围、处置和 delta 复核不变。报告写明被审 SHA、结论和未解决的阻断；新提交不得继承。可以如实报告未审或呈风险裁决，不能把它包装成已审或推荐合入。目标仓要求 GitHub Review 或批准，照该仓规则执行；本仓保留供 CI 读取的格式。目标仓无此要求时，完整的独立报告可留对话。
- 只换模板不能去掉外仓的额外文字门槛；按仓名特判把目标仓策略硬编码进平台；只撤交棒查询会在授权后重遇同一格式拒绝；连 CI 都撤会改变本仓的保护政策。选择只撤跨仓运行时两处调用（`Modification-Class: scope-reduction`）。
- 动手前按机制识别检查点核对：无新字段/开关、生命周期、任务/进程、信号/格式、持久化、会记住的决策分支、新跨模块调用。这里只删除运行时调用与独用装配，目标仓与搭档的决策归属不变；不引入净新增机制、不重写历史文档。

## 旧保护接管

| 被删/替换物 | 原保护的不变量（含异常路径） | 原消费者 | 接管或残余风险 |
|---|---|---|---|
| `yield` 的 Review 查询与呈递 PR 目标推断 | 决策措辞触发：解析 URL/编号、按登记绑定仓，同号遇歧义拒判；无 Review、旧 SHA、格式错误、结论不通过和查询失败均拒绝；齐格式的本头通过或可证实的文档例外放行 | 工具交棒、出错提示、运行时测试注入和场景测试、交棒描述及审视 skill；历史实现 F20261118rvcls、F20261211prctx | 不再从文字猜测要查哪个 PR；真实合入仍在 `merge_pr` 显式解析并校验目标。交棒可以如实反馈未知、未审或阻断；推荐合入前由编排核对本头独立结论及处置，卡片和待办不是检视。目标仓 CI 不参与交棒。 |
| `merge_pr` 合入前二次查询 | 真授权后查本头最后 Review；没回执/旧 SHA/明确阻断/格式不识别/命令失败或超时/无数据皆拒绝；可证实文档例外、合格回执正常前行 | 合入执行、脚本路径/错误包装与工具路径测试；历史实现 F20261118rvcls、F20261119mrgsp、F20261211prctx | 普通 GitHub 合入仍服从目标仓已启用的保护；书面规则未机械配置时需调用方核对，不确定时报告。授权、状态、日期、审计、拒绝诊断原样保留。本仓在其既有 CI 运行时继续核本头回执；**本头 CI 已绿后才转为阻断，CI 不因 Review 自动重跑，撤二次查询后不再实时机械挡**。由编排合入前核数和呈裁决兜底，不宣称等价，也不在本次补 CI。 |
| 无消费者的 `ToolContext.reviewClosureChecker` | 注入成功/拒绝/异常，测试交棒逻辑 | `yield` 及其工具集成测试 | 退役专用注入；从进程边界验证没有脚本或 Review 查询。CI 继续以不带 `--presentation` 的 PR 模式运行判定器。`--presentation` 不由 CI 接管：移除工具自动调用后，保留 F20261214rcuse 规定的跨仓手工只读核对及上下文测试；这不恢复交棒拦截。 |

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 完整呈递材料、无合规 Review | 相关工具 Vitest：5304 两种历史判定、无 Review、旧 head 和查询失败 | `speak` 公开披露状态，`yield` 成功，无子进程；不是无卡片或无登记放行 |
| 合入正常路径 | `merge_pr` 测试以真实格式的用户授权和 `OPEN` 状态模拟相同场景 | 仅查状态和标题，常规 `gh pr merge`，有审计；不运行 Node 回执脚本或查询 Review |
| 授权/目标/状态不合格，或仓端拒绝 | 伪造/缺失授权、URL 与编号不符、状态读取失败、required check 拒绝及诊断失败 | 前三类不发 merge；后两类原错误可见、有授权审计，仅走正常 merge；失败检查可定位，不重试绕过 |
| 本仓判定器 | 运行 `tests/scripts/check-pr-review-closure{,-context}.test.ts` 并比对 CI、脚本及脚本测试 diff | 原行为与覆盖保留；旧 SHA 仍不通过判定器；未实际运行远端 CI |
| 独立审视与新版证据 | 定向 Golden `b5-yield-requires-delta-review`、异模型 5 坏+3 好锚点，并重放无 GitHub Review 要求的对话留痕与本仓回执两个分支 | 处置回原检视獭复核；未审或旧 SHA 不推荐；目标仓要求 Review 则实际留痕，不能用对话替代批准 |

## 验证与回滚

- 最终测试源码基线复现：从交付代码头 `b83d0f4ed` 取两份定向测试，放入其父提交 `e14388b18` 的隔离快照（旧运行时，SDK 已升级）。十条新用例被旧判定拒绝，状态不可得保护仍通过（`A-red-final-e14388b18.log`、退出 1，包含最终 `no_review` 标签）；不以早期 `A-baseline-red.log` 的旧测试标签证明最终 patch。
- 实现验证分版本：旧头 `33b64773c` / 基线 `4ba9652f0` 的扩展回归 259 条和定向真模型 3/3 是历史记录。交付代码头 `b83d0f4ed` / 基线 `e14388b18` 重新安装依赖后，运行时回归 9 文件 259 条、frontmatter 通过，`b5-yield-requires-delta-review` 真模型 3/3（门槛 2，14 项未选中），见 `A-rebase-b83d0f4ed.runtime.log` 和 `A-rebase-b83d0f4ed.golden.{log,jsonl,exit}`。本次差量只更新本页，生产代码、依赖、测试及 live prompt/skill 未变，不重复跑同一轮真模型。
- Golden 原始记录经 runner 支持的 `GOLDEN_RESULTS_PATH` 落对话工作区，未追加主仓指标文件。该运行 JSONL 的 `model=mimo` 是场景 `modelTag` 回退标签，实际模型以启动日志第 84、87 行 `deepseek-v4.1-flash` 为准；未改写原始 JSONL。
- 独立语义重放见对话工作区 `replay-verdicts-20261215-rvgon-fidlo.md`（01/04 合计 22 项符合预期，独立于真模型自动化）。[PR 2206](https://github.com/chenlaicai/otter-buddy/pull/2206) 首轮审视指出 [CI 49494317759](https://github.com/chenlaicai/otter-buddy/actions/runs/49494317759) 第 18 步因正文缺分层标识而红，后续判定与全量测试未运行。修订正文用原证据包脚本验证，差量审视及修订后的 CI 以 PR 记录为准；未执行真实合入。
- 回滚：通过独立 PR revert 本变更即可恢复两处运行时查询和原指引。不涉及数据迁移、开关、CI 文件或 GitHub ruleset 变动。

🤖 Generated with [Otter Buddy](https://github.com/chenlaicai/otter-buddy) by 回执退闸獭
