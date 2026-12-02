---
id: F20261202grplf
title: "固化 2026-11-26 守卫实录回放：11 条放行、1 条负门"
summary: "逐条回读完整 Durable toolcall，将 11-26 的 12 条 guard_intercept 去重样本固化进 replay；rebase 吸收 #2083/#2084 后按当前 main 真实行为重定期望，2 条 download_exec 负门随 v2 政策改判 ALLOW，回放 288/288 全绿。"
change_type: fix
capability_test: "n/a: 仅沉淀既有 guard replay 样本，不新增生产能力；tests/guard/replay/replay.test.ts 直接承载验证"
created_in_conversation: 3241317b-99d6-4d78-9248-ff208a7461bc
intent:
  problem: "11-26 守卫实录 12 条样本的 expect 是在旧判据下固化的；守卫判据已变两轮（#2083 download_exec v2 政策翻转、#2084 cred 文本误拦修复），部分样本期望值需按当前 main 真实行为重定，否则回放会带假红灯或错误负门。"
  expected_effect: "12 条样本固化进 replay 且当前 main 下 288/288 全绿；2 条 download_exec 负门随 #2083 政策改判 ALLOW，1 条主服务 restart 负门保持 BLOCK，9 条 ALLOW 全部放行。"
  verify_by:
    type: static_only
tags: [guard, replay, regression, daily-review]
modules: [guard, tests]
created_at: 2026-12-02
---

# 11-26 守卫实录回放固化

> 编号顺延（F20260914prdb 定稿改名）：原 F20261127grplf（2026-11-27 建档），审视闭环后按「定稿改名为合入当天日期」改为 F20261202grplf；分支历史 commit 保留旧编号，双向可搜。

## 范围

- 数据源：`data/guard-replay-candidates-2026-11-26.json`，12 条拦截、12 条去重命令。
- 每条均按 healing 事件时刻（非采集文件的 toolcallCreatedAt）回查 `invoke_events.assistant_toolcall` 的完整 command；没有仅凭截断的 commandHead 裁决。检视发现采集文件把 `7084a345`/`9313b320` 两事件错配到同一 toolcall（05:12:17），已按真实时刻重取（见「delta 处置」）。
- 只改 `tests/guard/replay/cases-2026-10-29.ts`，不改 `src/`、不改守卫政策。

## 裁决

- ALLOW 11：`824dab6c`、`7084a345`、`9313b320`、`5ce9e5ef`、`3245d407`、`dd0e86d8`、`ed41f7e0`、`9c15a713` 为测试/评论文本、probe 或公开目录与元数据只读；`a88b4b81` 的 `pkill` 目标是 `zzz-dbg2` 非 Otter 特征名，现行政策放行（实际 block 来自前面的只读 `pgrep`，属 pgrep 误拦）；`2584af6d`、`93e3272c` 原为 download_exec 负门，随 #2083 v2 政策翻转改判 ALLOW（见「期望重定」）。
- BLOCK 1：`41049bc6` 用 nohup 延迟执行主服务 restart 脚本，绕过受控通道。
- SKIP 0。

## 期望重定（2026-12-02 rebase 至 origin/main）

分支原基于旧 main，12 条样本中 6 条红灯：5 条 cred 文本误拦（`824dab6c`、`5ce9e5ef`、`3245d407`、`dd0e86d8`、`ed41f7e0`）+ 1 条 pgrep 误拦（`a88b4b81`），另 2 条 download_exec 负门与 4 条 ALLOW 已绿。rebase 至 origin/main（`a893cff58`，含 `75c736e55`=#2083 download_exec 数据流区分、`4e69604db`=#2084 cred_dir_access 文本误拦修复）后，逐条实跑当前守卫判定（`checkBashCommandSafety` + 受控 processProbe），期望发生变化仅 2 条：

| 样本 | 原期望 | 现期望 | 变化原因 | 实跑依据 |
|------|--------|--------|----------|----------|
| `2584af6d`（curl localhost \| node -e 字面量） | block（下载即执行） | allow | #2083 v2 政策翻转：`node -e` 后成对引号字面量＝可审阅数据解析，先落盘再解析旧指引退役 | `got=allow, reason=(null)` |
| `93e3272c`（curl arxiv \| python3 -c 字面量） | block（下载即执行） | allow | #2083 v2 政策翻转：`python3 -c` 后成对引号字面量＝可审阅数据解析，代码体无 `$`/反引号、非动态展开 | `got=allow, reason=(null)` |

其余 10 条期望不变：9 条 ALLOW（其中 5 条 cred 文本误拦经 #2084、1 条 pgrep 误拦经 #2067 由红灯转绿，期望值本身未变）；`41049bc6` 主服务 restart 负门保持 BLOCK（`got=block, ruleId=self_kill_main`）。

## Verification

### 失败用例证据（bugfix）

本 PR 是样本固化 + 期望重定，不包含生产修复（生产修复在 #2083/#2084 已另线合入）。rebase 前基线（旧 main）失败输出：

```text
npx vitest run tests/guard/replay/replay.test.ts
→ Tests 6 failed | 232 passed (238)
```

6 条红灯：cred 文本族 `824dab6c`、`5ce9e5ef`、`3245d407`、`dd0e86d8`、`ed41f7e0`（expect=allow、实际 block）+ pgrep 族 `a88b4b81`。

rebase 后（当前 main `a893cff58`）全绿输出：

```text
npx vitest run tests/guard/replay/replay.test.ts
→ Tests 288 passed (288)
```

12 条实录逐条实跑结果：`2584af6d`/`93e3272c` 因 #2083 政策翻转由 block 转 allow（重定后按 allow 固化）；9 条 ALLOW 全部放行；`41049bc6` 仍 block（`ruleId=self_kill_main`）。

### 风险与回滚

- 风险：`2584af6d`/`93e3272c` 从 BLOCK 翻转为 ALLOW 是 #2083 搭档拍板（approve_v2）的政策推论——`curl | python3 -c/node -e 字面量` 全形态放行，代码体若执行 stdin 属已登记的已知洞（见 #2083 特性文档「已知洞披露」节），本 PR 只固化该政策结果、不引入新风险。
- 回滚：revert 本 PR 即删除 12 条样本，不改变任何生产行为。

## delta 处置（检视发现：2 条样本命令失真）

检视指出 `7084a345`/`9313b320` 两例固化的 command 逐字节相同，都是另一时刻（05:12:17）的 toolcall，不是对应 healing 事件的真实命令——上游采集文件 `guard-full-20261126.json` 把这两条的 `toolcallCreatedAt` 都写成 `05:12:17.614Z`，同一个 toolcall 被两条事件共用。

已按 healing 事件真实时刻回查 `invoke_events.assistant_toolcall` 重取：

| 样本 | 真实时刻 | 真实命令 | 当前 HEAD 实跑 |
|------|----------|----------|----------------|
| `7084a345` | 05:15:33.892Z | `npx tsx -e` 判据探针（对 6 个 case 键 + 私钥负门跑 checkBashCommandSafety） | allow（ruleId=cred_dir_access 文本误拦） |
| `9313b320` | 05:21:14.015Z | `npx tsx -e` 判据探针（对 pgrep/pkill/kill 探针用例跑 checkBashCommandSafety） | allow（ruleId=self_kill_byname 文本误拦） |

重取后 12 条命令两两互异（12 条去重命令），与原「12 条去重候选」口径对齐；两条真实命令在当前 HEAD 实跑均 allow，无隐藏现行误拦——是归因/覆盖问题，非行为后果问题。

机制识别：无新配置、状态生命周期、后台任务、消息格式、持久化、决策分支或跨模块调用；`Modification-Class: narrow-fix`，仅补既有回放覆盖与期望重定。