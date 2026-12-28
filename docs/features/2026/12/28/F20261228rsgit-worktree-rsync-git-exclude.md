---
id: F20261228rsgit
title: skill 补充 worktree 复制到临时目录须排除 .git 指针的防写穿警告
summary: 在 worktree-isolation 与 adversarial-review 两个 skill 中补充机械化操作纪律：把 worktree 复制到 /tmp 等临时目录做隔离复跑时，rsync 会连同 .git gitdir 指针一起复制导致副本内 git 命令写穿原 worktree 共享 index；要求用 rsync --exclude=.git 加 git init（或 git clone --no-hardlinks）建独立仓库，已复制未剥离 .git 时先删除副本内 .git 再跑任何 git 命令，并新增 tests/lint 静态守护测试。
change_type: prompt
created_at: 2026-12-28
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
capability_test: "n/a: 纯文本防呆警告补充（不改工具代码与行为分支），由 tests/lint/worktree-copy-git-exclude.test.ts 做静态内容守护"
modules: [.pi/skills/worktree-isolation, .pi/skills/adversarial-review]
tags: [worktree, rsync, git-safety, skill]
intent:
  problem: "rsync -a 复制 worktree 到 /tmp 做隔离测试时把 .git gitdir 指针文件一并带走，副本内 git checkout 等命令静默写穿真实 worktree 的共享 index，『/tmp 隔离』成假象并险些污染真实 worktree（#2319）。现有 worktree-isolation 与 adversarial-review 文本未提示该陷阱。"
  expected_effect: "两个相关 skill 的独立核实/验证段落均明确写出 .git 指针写穿机理、正确复制命令（--exclude=.git + git init 或 git clone --no-hardlinks）、未剥离 .git 前的禁止项与先删副本内 .git 的顺序要求；静态测试在提示缺失时失败、补齐后通过。"
  verify_by:
    type: static_only
---

# skill 补充 worktree 复制到临时目录须排除 .git 指针的防写穿警告

## 背景

#2319 记录 12-23 healing 事件 `97cdf594`：`rsync -a` 把 worktree 的 `.git` 指针文件（`gitdir: <主仓>/.git/worktrees/<name>`）原样复制到 `/tmp` 副本，副本内执行 `git checkout -- <files>` 直接污染了原 worktree 的共享 index。issue 建议在 `worktree-isolation` 与 `adversarial-review` 的独立核实相关段落补充机械化警告。

## 修改内容

- `.pi/skills/worktree-isolation/SKILL.md`：在「临时副本隔离纪律」段补充 `.git` 指针写穿机理、两种安全做法（`rsync -a --exclude=.git` + `git init`；或 `git clone --no-hardlinks`）、已复制未剥离时的先删后做顺序，以及未剥离前的禁止命令范围（含会刷新 index 的 `git status`）。
- `.pi/skills/adversarial-review/SKILL.md`：步骤 4 清单第 5 项「独立核实」末尾补同一纪律的精简版，直接覆盖检视獭最常发生的「拷 worktree 去 /tmp 复跑构建/测试」场景。
- `tests/lint/worktree-copy-git-exclude.test.ts`：静态断言两份 skill 均包含 `gitdir`、`--exclude=.git`、`git init`、`共享 index` 与「先移除或删除副本内的 .git」/「未剥离 `.git` 前禁止…git」表述。

## 设计取舍

- 纯文本引导，不新增软件硬闸（对齐搭档「软引导优于软件硬闸」方向）：此类操作多发生在交互式 bash 内，守卫难以区分源目录与目标副本角色，硬闸误伤面大、提示词位置精准成本最低。
- 明确点名 `git status` 也属于「未剥离 `.git` 前禁止执行」：很多人会以为只读 `status` 安全，但 git 默认会 opportunistic 刷新 index（写 `.git/index`），对 gitdir 指针指向的共享 index 同样构成写穿。
- 提示词文本内不写 issue/PR 编号，避免进入 lint-prompt-anchors 拦截面。

## Verification

- 静态测试红绿对照：改 skill 前 `vitest run tests/lint/worktree-copy-git-exclude.test.ts` 失败（3 个用例失败，缺 gitdir/排除与顺序提示），补齐后 3/3 通过。
- `npm run lint:skills`（或仓内对应 skill lint）与 `check:doc-frontmatter` 通过。
