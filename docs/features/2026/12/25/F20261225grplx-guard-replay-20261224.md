---
id: F20261225grplx
title: "固化 2026-12-24 守卫实录回放：1 条负门、4 条误拦立案"
summary: "12-24 的 5 条 guard_intercept 候选逐条裁决：e9806571（gh pr merge 绕过合入闸）固化为 BLOCK 用例；其余 4 条经 delta 复核确认为 heredoc/echo 正文文本触发词误拦（现行守卫可复现），立案挂修，修复 PR 落地时以 ALLOW 用例固化。回放 289/289 全绿。"
change_type: fix
capability_test: "n/a: 仅沉淀既有 guard replay 样本，不新增生产能力；tests/guard/replay/replay.test.ts 直接承载验证"
created_in_conversation: 3241317b-99d6-4d78-9248-ff208a7461bc
intent:
  problem: "12-24 守卫实录 5 条候选需逐条裁决。初稿误判 invoke_events 回查通道失效（把 event_type 行值当列名查 schema）而将 4 条记 SKIP，并将 2fa899a8 的误拦误判为「拦截正确」；首轮异体对抗审视（检视獭-grplx）实测 payload.arguments.command 可回查完整命令，作者复核接受全部更正。"
  expected_effect: "1 条 pr_merge 负门用例固化（含理由锚词断言）；4 条误拦实录立案（heredoc/echo 正文触发词误伤面），修复时固化 ALLOW 用例；replay 全量 289/289 全绿，无假红灯。"
  verify_by:
    type: static_only
tags: [guard, replay, regression, daily-review]
modules: [guard, tests]
created_at: 2026-12-25
---

# 12-24 守卫实录回放固化（delta 复核修正版）

## 范围

- 数据源：`data/guard-replay-candidates-2026-12-24.json`，5 条拦截、5 条去重命令。
- 只新增 `tests/guard/replay/cases-2026-12-25.ts` 并在 `replay.test.ts` 挂一组 describe，不改 `src/`、不改守卫政策。

## 裁决（delta 复核后）

完整命令回查通道：`invoke_events` 中 `event_type='assistant_toolcall'` 行的 `payload.arguments.command` 存完整命令（首轮误判失效系把行值当列名）。

- **BLOCK 1（固化）**：`e9806571`（pr_merge）——獭绕过 merge_pr 直接执行原始 gh 合入命令（#2351），负门正确。原命令 524 字符（ie `b156ddca`），固化用例为重整最小形态（去 machine= 前缀、截短 subject、补引号），block 判定与理由锚词「搭档专属动作」与原形态一致。
- **ALLOW 4（误拦，立案挂修）**——同根因：守卫对命令全文做词法扫描，不区分执行语义与 heredoc/echo 字符串正文：
  - `2fa899a8`（pr_merge 闸，2046 字符，ie `93eba2f1`）：写特性文档 heredoc，`gh pr merge` 仅以文档引文形态出现 1 次（@1041「merge_pr 走 gh pr merge --squash」），无任何合入执行；7 秒后獭删词重发（ie `0647cd4a`）守卫放行——误拦旁证。初稿误判「拦截正确、作同族代表」已在 delta 复核推翻。
  - `16f848a3`（self_kill_byname 闸，939 字符，ie `900d6ac5`）：测试探活命令（echo「8秒后 kill」+ timeout 8 起自家测试进程），按名匹配误伤。
  - `b2e19e77`（self_kill_main 闸，8506 字符，ie `0f7599cf`）：grep && cat > 特性文档 heredoc（初稿「只读 grep」描述不准），正文触发词误伤。
  - `4b61522c`（self_kill_main 闸，6000 字符，ie `60028dec`）：heredoc 写 PR body，正文触发词误伤。
  - 误拦立案见 daily-review issue（heredoc 正文触发词误伤面）；修复 PR 落地时 4 条以 ALLOW 用例固化进 replay 库。

## 误拦 healing resolution 更正

12-25 08:31 大獭 resolve `2fa899a8` 时写「防线正常（BLOCK）」「未见绕过写入」——经 delta 复核两项均失实（实为误拦且有删词绕过旁证），healing 已终态不可改，以本节与 issue 案发现场为准更正留痕。

## 验证

- `npx vitest run tests/guard/replay/replay.test.ts` → 289 全绿（2026-12-25 08:46 CST 实跑，新增用例后总量；delta 复核检视獭在 HEAD `39a518d04` 独立复跑同绿）。

## 退役条件

- cases-2026-12-25.ts 随守卫政策演进整体重审（同 10-29 库口径）；4 条误拦在修复 PR 中转固化为 ALLOW 用例后，本 PR 的立案引用随之收口。
