---
id: F20261202rtign
title: Git 不再列出本机执行器目录和向量清理备份
summary: 本机执行器的独立 HOME 和向量清理脚本生成的在线备份没有匹配仓库的忽略规则，12/2 主仓一度列出六万多个未跟踪文件。补充两条针对默认 HOME 和备份后缀的 Git 规则，保留原文件，不改变程序的写入位置。
change_type: fix
intent:
  problem: 本机执行器默认把独立 HOME 放在仓库 data/ 下，向量清理备份以时间戳而非 .bak 结尾，两者均可能进入批量暂存，且让真实未提交文件难以发现。
  solution: 在现有 .gitignore 中补默认 HOME 目录及向量清理脚本的精确备份后缀。
  expected_effect: Git 默认不列出这两类运行文件，其他未跟踪文件仍可见；数据和备份仍在原处。
  verify_by:
    type: behavior_check
    assertions:
      - 在无仓库本地排除项的临时 Git 仓库中，新规则命中执行器缓存、登录配置路径和带时间戳的向量清理备份。
      - 其他备份后缀、相似名称的目录、普通 data/ 文件和特性文档仍不被忽略。
causal_links:
  from:
    - F20261126expot
    - F20261126mvhyg
    - F20261201hmfix
created_in_conversation: f3567df1-e24b-49cd-a020-cdb39572f853
tags: [gitignore, runtime-data, connector]
modules:
  - .gitignore
---

# Git 不再列出本机执行器目录和向量清理备份

## 排查

- 预期：运行时产物被 Git 列为未跟踪文件。验证：主仓的已跟踪差异为空，未跟踪路径与实际 `HOME` 或备份生成逻辑一致，且 `git check-ignore` 无匹配。若看到成批的已跟踪修改或规则已经命中，就放弃该解释。
- 实际：已跟踪差异为空，未跟踪项中 63,134 个位于 `data/hub-connector-home/`。`src/app.ts` 的默认 `dataDir` 是 `./data`，并将 `<dataDir>/hub-connector-home` 交给本机执行器做 HOME。`scripts/cleanup-memory-vec.mjs` 默认追加 `.bak-vec-hygiene-<时间戳>`；4.65 GiB 的那份备份不匹配已有 `*.bak` 或 `*.db`。此外还有两个空文件和一份跨项目文档，均不归这两类。

## 改动与取舍

- `/data/hub-connector-home/` 整目录忽略：既包括缓存，也包括执行器状态及 CLI 配置；限定仓库根的默认运行目录，不全仓忽略同名目录。
- `*.db.bak-vec-hygiene-*` 只匹配该脚本为 `.db` 文件生成的备份后缀；脚本支持 `--db=`，源库可不在 `data/`，因此不把备份规则绑死在 `data/`。
- 不忽略整个 `data/` 或 `docs/`，不改自定义数据路径或备份命名，也不搬移或删除文件。沿用 Git 已有忽略机制，没有新增运行时机制。回滚可 revert 本变更；被忽略的文件会重新出现在列表中，数据本身不受影响。

## Verification

### 失败用例证据（bugfix）

从目标版本的仓库根执行：

```sh
scratch=$(mktemp -d)
git -C "$scratch" init --quiet --template=
cp .gitignore "$scratch/.gitignore"
git -C "$scratch" -c core.excludesFile=/dev/null check-ignore -v -n -- \
  data/hub-connector-home/Library/pnpm/store/sample \
  data/hub-connector-home/.config/gh/hosts.yml \
  data/otter-buddy.db.bak-vec-hygiene-2026-11-26T06-20-37-044Z \
  data/example.db.bak-unrelated-2026-11-26 \
  data/hub-connector-home-not-runtime/note.txt \
  data/note.txt docs/features/example.md
```

临时仓不继承主仓的 `.git/info/exclude`。路径都是探针，不需要本机有对应文件，更不需要读取真实数据。

- 修复前（基线 `096cecb9f`）：三条应忽略路径均为 `::`（无匹配）；其余四条仍可见，合计 4/7 通过。
- 修复后：前两条命中 `/data/hub-connector-home/`，第三条命中 `*.db.bak-vec-hygiene-*`；其余四条仍无匹配，合计 7/7 通过。
- 本机单独加了两条临时 `.git/info/exclude` 规则，同步验证主仓仅剩前述三个不在范围内的文件，且备份尺寸未变。本机设置不在 PR 内，也不作为仓库规则验证的依据。
