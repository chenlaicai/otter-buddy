---
id: F20261223sdkhf
title: start 启动前自动补打 SDK 补丁，check-sdk-patch 穿透 node_modules symlink
summary: start 脚本前置 patch-package 自愈补打；check-sdk-patch 的 git apply 校验前把 symlink node_modules 解析到真实位置，修复 #2307 symlink worktree 提交/启动必挂。
change_type: fix
created_at: 2026-12-23
capability_test: "n/a: 验收安装/启动期脚本行为，不经对话能力"
created_in_conversation: 216cbacd-8fe5-4c77-bdf4-c22a1f932cd7
intent:
  problem: "F20261223sdkpv 改用 git apply --reverse --check 后，node_modules 为主仓 symlink 的 worktree 里 git 拒绝穿越 symlink（beyond a symbolic link），pre-commit 的 npm run check 必挂卡死提交（#2307）；同时 start 只校验不自愈，补丁缺失时启动直接失败（搭档 2026-12-23 现场）。"
  expected_effect: "symlink worktree 中 check-sdk-patch 与真实安装行为一致（补丁落上则通过、缺失则失败）；start 前自动补打补丁，补丁缺失不再导致启动失败，补丁与 SDK 版本不匹配仍 fail-closed。"
  verify_by:
    type: behavior_check
---

## 根因（#2307）

`git apply` 面向 git 管理工作树，硬性拒绝目标路径任一级前缀为符号链接（防补丁穿越 symlink 逃逸仓库）。node_modules 不是 git 追踪内容而是安装产物，symlink 是其合法形态（worktree 共享主仓 node_modules 的既有惯例；pnpm 布局为包级 symlink）。F20261223sdkpv 把「补丁是否落上」的内容校验绑定到 git 的路径安全语义上，symlink 场景下不读内容即拒绝 → 假阴性。触发链：pre-commit → `npm run check` → `npm run build` 首步即 check-sdk-patch，symlink worktree 内任何提交必挂。

## 修法

1. `scripts/check-sdk-patch.mjs` 新增 `resolveGitApplyCwd(cwd)`：`lstatSync` 判定 node_modules 为 symlink 时，`git apply` 的 cwd 换为 `dirname(realpathSync(node_modules))`——补丁路径均为 `node_modules/**`，与真实位置天然对齐；真实目录/缺失时行为不变（缺失留给后续校验原样报错）。包级 symlink（pnpm 布局）不穿透，仍按预期失败（pnpm 不经 patch-package，补丁本就不会落上）。git 的路径安全保护在真实树内继续生效。
2. `package.json` 的 `start` 前置 `patch-package --error-on-fail`：启动前自愈补打；补丁能落上则后续 check 通过，补丁与 SDK 版本不匹配（hunk 对不上）时 patch-package 非零退出，start 仍 fail-closed。

## 设计取舍

- **机制识别检查点**：新增配置/状态生命周期/后台进程/信号/持久化/被记住的决策分支/跨模块调用——逐项判定全部未命中（patch-package 已是依赖且在 postinstall 运行；realpath 为纯运行时临时分支），走修法决策树① 既有语义内修（narrow-fix）。
- **自愈 vs 失败可见**：搭档 2026-12-23 拍板自愈（「肯定要加上，不然启动脚本没法用」）。代价：补丁被冲掉这件事不再以启动失败的形式被人感知（转为 patch-package 输出痕迹）；保留的防线是版本不匹配时仍 fail-closed。
- **最简实现检查**：候选①脚本内 realpath 穿透（采用，约 10 行，保留 git apply 全量核对语义零维护）；候选②纯内容比对替代 git apply（等于自研 patch 解析器，弃）；候选③废弃 symlink 惯例（每 worktree 真 install 数分钟，伤既有工作流，弃）。已过最简检查。
- **负面向条目（破坏了什么旧契约）**：start 从「纯校验闸」变为「先改写 node_modules 再校验」——启动路径新增对 node_modules 的写副作用（幂等补打，与 postinstall 同源）；symlink worktree 下补打会穿透写主仓 node_modules，这正是 symlink 惯例的共享语义，非新增风险。既有保护（补丁缺失/版本不匹配 → 启动失败）未削弱。

## 验收

| 场景 | 操作 | 预期结果 |
|---|---|---|
| symlink worktree + 补丁已落上（#2307 现场） | worktree 内 `node scripts/check-sdk-patch.mjs` | 修复前：`beyond a symbolic link` 退出 1；修复后：verified 退出 0（已取证，见下） |
| 真实目录 + 补丁未落上 | tests/scripts/check-sdk-patch.test.ts | 仍失败（真阴性不回退） |
| 真实目录 + 补丁已落上 | 同上 | 通过（行为不变） |
| symlink 解析函数 | 同上单测 | 真实目录→原 cwd；symlink→真实父目录；缺失→原 cwd |
| start 自愈 | worktree 内 `npx patch-package --error-on-fail` | 补丁幂等落上退出 0（已取证） |

### 失败用例证据（bugfix）

- 修复前（main 上旧脚本，symlink worktree 同 cwd）：`error: affected file 'node_modules/@earendil-works/pi-durable/dist/harness/types.d.ts' is beyond a symbolic link` ×6，退出 1。
- 修复后（本分支脚本，同 cwd）：`[sdk-patch] durable public runtime verified for @earendil-works/pi-durable@1.10.0`，退出 0。
- 固化回归：tests/scripts/check-sdk-patch.test.ts 含「原 cwd 必失败 + 解析后通过」的对照断言，6/6 通过。

## 影响范围

- `scripts/check-sdk-patch.mjs`（symlink 穿透 + main guard 导出重构，校验逻辑不变）
- `package.json`（start 前置 patch-package）
- `tests/scripts/check-sdk-patch.test.ts`（新增）
- 不改变 build/pre-commit 链路的 fail-closed 语义；主仓直接开发（真实 node_modules）行为不变。
