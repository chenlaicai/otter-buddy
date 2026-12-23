---
id: F20261223sdkpv
title: SDK 补丁校验改按补丁文件整体核对并拦截非 npm 安装
summary: check-sdk-patch 由抽样字符串改为 git apply --reverse --check 核对 patches/ 全量落标；新增 preinstall 拦截 pnpm/yarn。
change_type: fix
created_at: 2026-12-23
capability_test: "n/a: 验收安装期脚本行为，不经对话能力"
intent:
  problem: "pnpm 安装后补丁只落上前半段，check-sdk-patch 抽样点恰好命中已打标部分仍报 verified，tsc 才在缺字段处报难懂的 TS2322。"
  expected_effect: "补丁面任何缺失都在 check-sdk-patch 处明确失败并给出修复命令；非 npm 安装在 preinstall 即被拒。"
  verify_by:
    type: behavior_check
---

未升级 SDK、未改补丁内容、未新增依赖。

## 根因

`patches/*.patch` 是补丁面唯一真相源，但 `check-sdk-patch.mjs` 只抽样核对了补丁前半段的 `onSpawn` 两处标记。pnpm 安装复用了带旧版补丁（仅 `onSpawn`）的 store 副本且不重跑 `patch-package`，补丁后半段（F20261222cmpbd 的压缩预算面，含 `summaryRequestMaxBytes`）缺失。抽样点全部命中已打标部分，校验报 verified 放行，`npx tsc` 才在 `durable-harness-options.ts` 报 TS2322，表象与根因隔了一层。

## 修法

1. `check-sdk-patch.mjs` 保留既有版本与公开面校验，新增对 `patches/` 每个补丁跑 `git apply --reverse --check`：仅当补丁完整落上时退出 0，任何 hunk 缺失（含部分打标）即失败，错误信息直接给出 `rm -rf node_modules pnpm-lock.yaml && npm install`。补丁文件日后增删内容，核对面自动跟随，不再需要人工同步抽样字符串。
2. 新增 `scripts/check-installer.mjs` 挂 `preinstall`：`npm_config_user_agent` 非 `npm/` 开头即退出 1，pnpm/yarn 装依赖在第一步就被拦下并说明原因。

## 验收

- 完整打标的 node_modules：`node scripts/check-sdk-patch.mjs` 通过。
- 模拟部分打标（删除 `types.d.ts` 中 `summaryRequestMaxBytes` 一行）：校验失败并给出修复命令；恢复该行后复绿。
- `npm_config_user_agent` 置 pnpm 跑 `check-installer.mjs`：退出 1；置 npm：退出 0。
- `npx tsc --noEmit` 干净，`npm run build` 通过。

## 限制

`git apply` 依赖构建环境有 git（仓库 pre-commit 与 CI 前提已含）；未覆盖未来新增非 git apply 格式补丁的情形。preinstall 只拦显式 `pnpm install`/`yarn`，不拦他人以 tarball 手工铺 node_modules；该类路径仍由 check-sdk-patch 在 build/start 兜底。
