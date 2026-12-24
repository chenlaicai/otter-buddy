---
id: F20261224flpgr
title: 移除 CI 与提交钩子中的文案/格式误拦闸
summary: 搭档拍板拆除 CI 与 git hooks 中对真实安全无直接收益、以误拦真实提交为代价的机械格式闸：CI 的 PR 追 main 排队闸、标题日期校验、测试删行声明闸、PR body 固定段名闸、注释锚点禁绝闸、issue 认领闸、历史文档不可变 CI 门、lint-intent CI 门；pre-commit 拆 lint-historical-docs / lint-prompt-anchors / lint-intent 并把全量 npm run check 换成 lint + tsc --noEmit 快速集；commit-msg 拆 claim gate、Modification-Class 与 MODULE_BANNED 硬拒降为提示。保留编译、eslint、前后端测试、PR 标题基本形态、禁直提/直推 main。
causal_links:
  relates:
    - "F20261223rgate"
change_type: fix
capability_test: "n/a：CI/hook 配置变更，由 CI 与元测试验证"
tags: [governance, ci, friction-removal]
modules:
  - .github/workflows/ci.yml
  - .githooks/pre-commit
  - .githooks/commit-msg
  - scripts/check-pr-title.cjs
created_at: 2026-12-24
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
intent:
  problem: "CI 与提交钩子里长出一批检查文案/格式/声明段名/编号的机械闸（强制 PR 时刻追 main、PR body 必须写固定段名、注释禁编号、commit-msg 词表硬拒等），反复把内容正确的提交卡红，修复闸本身的时间远超其防住的损失"
  expected_effect: "内容正确的提交不再被格式类闸误拦：CI 只保留编译/lint/测试等客观检查与 review-closure 闸；pre-commit 秒级到 30 秒级完成；commit-msg 保留模板形态、中文基本检查与 F 形态非法日期硬拦（validate-commit-date 不在本次拆除范围）"
  verify_by:
    type: static_only
---

# 预注册

## 背景与拍板

搭档裁决原话：「只要有误拦效果的闸都是坏闸，要么能保证一次性百分百修复好，要么就必须拆除！没别的选择」。本特性把 CI 与 git hooks 中以误拦真实提交为代价的文案/格式闸一次性拆除；文字纪律改由 skill 约束与异体对抗审视把关。

## 拆除清单

CI（.github/workflows/ci.yml，check job）：
- 删 `Check if PR is up to date with main`（强制分支时刻追 main 的排队闸）
- 删 `Check PR title feature ID date`（validate-commit-date.mjs 标题日期校验）
- 删 `Run test-weakening declaration gate (check-pr-tests)`（测试删行强制写声明）
- 删 `Run evidence-package gate (check-pr-evidence)`（PR body 固定段名硬卡）
- 删 `Run annotation-anchor gate (check-pr-anchor-discipline)`（注释禁编号硬拦）
- 删 `Run issue-claim gate (check-pr-claim)`（issue 认领 F-ID 匹配硬卡）
- 删 `Run historical docs immutability gate`（历史文档一字不可改机械拦截）
- 删 `Run intent lint gate`（lint:intent CI 门）
- `Run fast lint gates` step 内部删 `node scripts/lint-prompt-anchors.mjs --full` 一行（提示词锚点禁绝的 CI 全量扫描；step 其余行保留）

保留（客观检查，非文案闸）：dependency-sections 闸（客观依赖文件检查，防生产安装缺包真故障，实证 2026-11-19）、evidence-anchor lint（warn 级不阻断）、build/eslint/前后端测试、review-closure 闸（另线在改，本线不碰）。

pre-commit（.githooks/pre-commit）：
- 删 lint-historical-docs / lint-prompt-anchors / lint-intent 调用行
- 删 `npm run lint:docs` 调用（它依赖上一行 npm run check 的 dist 产物，check 换快集后一并撤下；CI 侧 lint:docs 保留——重复文档 ID、正向断链等检查反馈从本地 commit 时移到 CI）
- `npm run check`（全量编译+打包+smoke boot，分钟级）换成 `npm run lint` + `npx tsc --noEmit`（实测约 30 秒）；完整构建留给 CI

commit-msg（.githooks/commit-msg）：
- 删 commit-msg-claim-gate.mjs 调用
- Modification-Class 词表外值：exit 1 硬拒 → 一行提示不阻断
- MODULE_BANNED 模块黑名单：exit 1 硬拒 → 提示不阻断

scripts/check-pr-title.cjs：MODULE_BANNED 硬拒 → console.warn 提示不退出（保留基本 [F/R...] 形态检查）。

## 四栏退役接管表

| 被拆的格式闸 | 原想防什么 | 早期信号 | 接班人 |
|---|---|---|---|
| PR body 固定段名闸（Rollback/证据分层/测试声明） | 交付无回滚方式、证据自述冒充已验证 | PR 正文读不懂、回滚无从下手 | PR 正文可读性由独立检视獭与搭档终审把关 |
| 测试删行声明闸 | 测试被静默弱化 | 测试覆盖悄悄缩水 | 测试方向由异体对抗审视把关 |
| 注释锚点禁绝闸 / prompt-anchor 闸 | 注释/提示词里堆编号锚点变成噪音 | 注释里 F/issue 编号泛滥 | 提示词锚点由 worktree-isolation skill 文字纪律把关 |
| issue 认领闸（CI+commit-msg 双闸） | 无认领抢工、他线认领撞车 | 两条线改同一文件 | 认领纪律由派工编排（大獭）与 skill 文本把关 |
| PR 追 main 排队闸 / 标题日期校验 / 历史文档不可变 / lint-intent | 分支过期、ID 日期造假、历史文档被篡改、intent 块缺失 | PR 冲突频繁、编号日期错乱 | strict 分支保护已改 strict:false；日期/意图纪律由 skill 与异体审把关 |

**验证边界补充**：撤掉追 main 排队闸 + strict:false 后，CI 仍在 PR head 上跑检查——一个「落后但无冲突」的 PR 能用自己的旧 head 通过检查，这不等于「当前 main 与该 PR 的组合」已被验证；合入后风险由合入时点的 CI（push 到 main 触发的 run）兑底。commit-msg 侧 F 形态非法日期（bad_date）仍 exit 1 硬拦，不在本次拆除范围。

## 负面向验收（本次变更破坏/绕过了什么旧保护）

- 绕过了「测试删行必须登记声明」的保护——测试弱化从此无机械拦截
- 绕过了「PR body 必须含 Rollback 段与证据分层声明」的保护——证据化交付退化为纯纪律约束（SYSTEM.md R3 仍在，靠检视核对）
- 绕过了「历史文档一字不可改」的机械拦截——历史文档被篡改只能靠异体审发现
- 绕过了「issue 认领机械核验」——撞车风险回到编排层
- commit-msg/PR 标题的词表与日期硬拒降为提示——低质量声明值可入库，靠元测试保留词表镜像一致性

## 保留底座清单

编译（tsc/build）、eslint、前端测试、后端全量测试、扩展测试、PR 标题基本 [F/R...] 形态检查、pre-push 禁直推 main/master、pre-commit 禁直提 main/master、review-closure 闸、dependency-sections 闸全部保留。

## 元测试同步

- tests/scripts/check-pr-title.test.ts：黑名单模块用例改断言「仅提示不阻断（exit 0）+ 警告文案」
- tests/githooks/commit-msg-modclass.test.ts：词表外值用例改断言「仅提示不阻断」；词表镜像一致性测试保留（case 分支仍在）
- 其余 check-*.mjs 脚本本体与各自自测保留不动（脚本未被删，仅 CI/hook 接线拆除）
