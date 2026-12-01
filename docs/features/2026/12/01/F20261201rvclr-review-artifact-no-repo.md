---
id: F20261201rvclr
title: "审视报告不进代码仓：定例落地与存量清理"
summary: "搭档拍板（2026-12-01 卡片）：审视报告一律不进代码仓（只落对话/worktree 本地，PR 页面只留闸门简短回执）——删除 main 存量 .review/review-2065.md，.gitignore 加 .review/ 防再犯，docs/README.md 成文定例。"
change_type: fix
capability_test: "n/a: 纯仓库卫生改动（删存量文件 + gitignore 一行 + 成文一行），无运行时行为"
intent:
  problem: "审视报告曾随 PR commit 进仓库 .review/ 目录：#2065 合入带入存量 review-2065.md；#2068 的旧报告亦曾混入 PR diff（被搭档裁定「错的离谱」并重置检视线）。bot 审视快照持续积累进永久仓史且内容过期不可追溯。"
  solution: "搭档拍板定例：审视报告一律不进代码仓。删除存量 .review/review-2065.md；.gitignore 增加 .review/；docs/README.md 成文定例（报告落对话/worktree 本地，PR 页面仅闸门简短回执）。"
  expected_effect: "main 不再含审视报告文件；.review/ 被 gitignore 屏蔽（新报告不会意外进仓）；定例成文可被后续 PR 直接引用。"
  verify_by:
    type: behavior_check
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
causal_links:
  - {type: "relates-to", id: "F20261126mrprs", note: "清理该特性 PR（#2065）合入时带入的 .review 存量"}
tags: [repo-hygiene, review-policy, gitignore, docs]
modules: [.gitignore, docs/README.md]
---

# 审视报告不进代码仓：定例落地与存量清理

## 预注册

- 背景：检视獭对抗审视报告过去随 PR commit 进 `.review/` 目录（#2065 存量在案；#2068 曾混入 PR diff，搭档裁定「错的离谱」后重置检视线，新检视亦独立列建议）。
- 决策来源：搭档 2026-12-01 卡片拍板「定例不进仓 + 清理 main 存量（出小PR删2065报告+gitignore）」（回执 `{"matter":"report-policy","choice":"policy-and-clean"}`）。

## 修法

1. 删除存量 `.review/review-2065.md`（main 唯一审视报告文件）。
2. `.gitignore` 增加 `.review/`（机械防再犯）。
3. `docs/README.md` 路径格式节成文定例：审视报告一律不 commit 进仓——落对话（可检索）+ worktree 本地（untracked）；PR 页面仅保留检视闸要求的简短结构化回执。

## 验证

- `git ls-tree main --name-only .review/` 修复前 1 文件（review-2065.md）→ 本 PR 合入后 0（`git ls-tree <new-main> --name-only .review/` 为空）
- `.gitignore` 含 `.review/` 行（`git check-ignore .review/x.md` 命中）
- 定例成文可见：docs/README.md 路径格式节新增 blockquote

## 影响范围

- 纯仓库卫生：无运行时行为、无依赖、无迁移。检视流程本身不变（闸门回执仍发 PR 评论，全量报告落对话）。

## 残留与后续

| 项 | 需要搭档介入 | 说明 |
| --- | --- | --- |
| 无 | 不需要 | 定例已机械化（gitignore）+ 成文（docs/README.md） |

## Rollback

单 commit revert 即可（无迁移、无配置、无数据变更）。
