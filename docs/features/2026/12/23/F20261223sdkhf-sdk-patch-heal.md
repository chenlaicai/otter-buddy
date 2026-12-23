---
id: F20261223sdkhf
title: start 启动前自动补打 SDK 补丁，check-sdk-patch 穿透 node_modules symlink
summary: check-sdk-patch 的 git apply 校验改在仓库外中性环境对真实 node_modules 绝对路径只读核对，修复 symlink worktree 假失败与两类链接布局假通过；start 以 --fix 先校验、失败再补打、补打后复核。
change_type: fix
created_at: 2026-12-23
capability_test: "n/a: 验收安装/启动期脚本行为，不经对话能力"
created_in_conversation: 216cbacd-8fe5-4c77-bdf4-c22a1f932cd7
intent:
  problem: "F20261223sdkpv 改用 git apply --reverse --check 后，node_modules 为主仓 symlink 的 worktree 里 git 拒绝穿越 symlink（beyond a symbolic link），pre-commit 的 npm run check 必挂卡死提交；同时 start 只校验不自愈，补丁缺失时启动直接失败（搭档 2026-12-23 现场）。"
  expected_effect: "任意链接布局（symlink/改名目录/仓库子目录）下校验结果与真实安装一致；start 时补丁缺失自动补打，补丁与 SDK 版本不匹配仍 fail-closed。"
  verify_by:
    type: behavior_check
---

## 根因

`git apply` 的路径语义有三层都会伤到这个校验：
1. 拒绝穿越 symlink（`beyond a symbolic link`）——worktree 惯例的 node_modules 正是 symlink，直接校验必失败（原 issue 现象）；
2. 一旦在 git 仓库内运行，补丁路径按仓库根解释、找不到的条目「跳过」却仍退出 0——假通过；仓库发现对 TMPDIR 位置敏感（TMPDIR 被指向仓库子目录时同样中招，delta 审视实证）；
3. 若按「symlink 目标的父目录 + node_modules/ 前缀」拼路径，目标目录改名时会错验旁边的同名诱饵目录——假通过（初轮审视实证）。

本质：校验目标是安装产物内容，而 git apply 的路径安全与仓库语义是为受管理的工作树设计的——域不匹配。初版修法（realpath 父目录为 cwd）只解了第 1 层被 2、3 击穿；次版（固定 tmpdir + ceiling=自身）被 TMPDIR-in-repo 击穿；当前方案经两轮实证收敛。

## 修法

`scripts/check-sdk-patch.mjs`：
- `nodeModulesRealPath(cwd)`：`realpathSync` 把 node_modules 解析为真实绝对路径（symlink 穿透与目录改名免疫，解析的就是实际加载的那份）。
- `makeApplySandbox()` + `buildGitApplyCheck(patchPath, nmReal, sandboxDir)`：每次校验新建干净沙盒目录（保证无 .git），`GIT_CEILING_DIRECTORIES` 封在其**父目录**（实验证明 ceiling 必须封父目录，封自身仍会向上发现仓库）、剥离 `GIT_DIR`/`GIT_INDEX_FILE`/`GIT_WORK_TREE` 防 pre-commit 钩子环境串仓；`-p2` 剥掉补丁内 `node_modules/` 前缀，`--directory=<nmReal>` 直指真实路径；`--unsafe-paths` 放行绝对路径——本调用是 `--check` 只读核对、零写入，逃逸风险不适用。沙盒用完即清理。
- `checkSdkPatch(cwd)` 重构为返回结构化错误（install/version/patch 三类）的纯校验函数（main guard 保护 import 无副作用）。
- 错误分类口径：版本号与上游接口面（Harness/createCodingTools）缺失 = version 类；onSpawn 两段是补丁内容（上游无此接口），缺失 = patch 类（可自愈）；安装面读不出 = install 类；git 无法运行 = env 类（校验环境故障）。
- `--fix` 模式与 `shouldHeal`：仅当全部错误为 patch 类才补打——版本/安装面/环境错误补打修不了，不许为它们写 node_modules（堵住「版本不符仍先写后拒」；同版本整份缺补丁必须能自愈，二次 delta 实证分类口径曾误杀该正例）。补打走 `node_modules/patch-package/index.js` 本地入口（`patchPackageEntry`，不经 npx，离线/缓存缺失不会解析 npm 注册表），复核仍不过才退出 1。

`package.json`：`start` 改为 `node scripts/check-sdk-patch.mjs --fix && npm run build && node dist/src/main.js`（先校验、失败再补打、补打后复核——健康时零写副作用）。

## 设计取舍

- **机制识别检查点**：新增配置/状态生命周期/后台进程/信号/持久化/被记住的决策分支/跨模块调用——逐项判定全部未命中（patch-package 已是依赖且在 postinstall 运行；--fix 为命令行开关非配置项），走修法决策树① 既有语义内修（narrow-fix）。
- **自愈 vs 失败可见**：搭档 2026-12-23 拍板自愈（「肯定要加上，不然启动脚本没法用」）。代价：补丁被冲掉不再以启动失败被人感知（转为 patch-package 输出痕迹）。
- **写序**：--fix 是「先校验、失败才写」，健康启动零写入；且自愈仅限 patch 类错误——版本不符不再触发任何写入（delta 审视实证旧版会先写后拒，已堵）。symlink worktree 下补打穿透写主仓 node_modules，是 symlink 惯例的共享语义（多 worktree 共用一份安装面，修一处即修全部）。
- **pnpm 布局**：包级 symlink 不穿透（realpath 只解 node_modules 整目录），pnpm 安装仍按预期失败。
- **最简实现检查**：候选①中性环境 + 绝对路径只读核对（采用）；候选②纯内容比对自研（弃，等于重写 patch 解析器）；候选③废弃 symlink 惯例（弃，伤既有工作流）。已过最简检查。
- **负面向条目（破坏了什么旧契约）**：start 从「纯校验闸」变为「校验→必要时写 node_modules→复核」；写序边角如上披露。补丁缺失的 fail-closed 语义被自愈替代（预期变更，搭档拍板）；版本不匹配/补打失败仍 fail-closed。

## 验收

| 场景 | 操作 | 预期结果 |
|---|---|---|
| symlink worktree + 补丁已落上（原故障现场） | worktree 内 `node scripts/check-sdk-patch.mjs` | 修复前：`beyond a symbolic link` ×6 退出 1；修复后：verified 退出 0（已取证） |
| pre-commit 钩污染环境（GIT_DIR/GIT_INDEX_FILE 注入） | 同上手注环境变量 | verified 退出 0（已取证） |
| 真实目录 + 补丁未落上 | tests/scripts/check-sdk-patch.test.ts | 失败（真阴性不回退） |
| 链接目标改名目录 + 同名诱饵目录 | 同上 | 核验真实副本，未打标报缺（不错验诱饵） |
| 链接目标位于 git 仓库子目录 | 同上 | 未打标报缺（不被跳过条目退出 0 骗过） |
| 版本不符 / onSpawn 抽样缺失 | 同上 | 失败（fail-closed） |
| start 入口接线 | 同上 | start 以 `--fix` 开头（防自愈被移除/挪序） |
| 沙盒落入 git 仓库子目录（TMPDIR 极端布局） | 同上（显式 sandboxDir 注入） | 未打标报缺、已打标通过（不被仓库发现骗过） |
| 自愈约束 | shouldHeal 单测 | 仅 patch 类可补打；version/install/env 类（含混合）不写 node_modules |
| 自愈正例（同版本整份缺补丁） | 真实 1.10.0 SDK 夹具：逆向剥补丁 → check → --fix | 错误全 patch 类、shouldHeal=true、补打后 verified 退出 0（已取证） |
| 自愈反例（错误版本） | 成对回归单测 | 含 version 类，shouldHeal=false，不补打拒绝启动 |
| patch-package 入口 | patchPackageEntry 单测 | 本地 node_modules 入口，缺失返回 null（不经 npx/注册表） |
| 自愈补打 | worktree 内 `npx patch-package --error-on-fail` | 幂等落上退出 0（已取证）；缺补丁补回→复核通过（初轮审视者独立夹具实证） |

### 失败用例证据（bugfix）

- 修复前（main 旧脚本，symlink worktree 同 cwd）：`error: affected file 'node_modules/@earendil-works/pi-durable/dist/harness/types.d.ts' is beyond a symbolic link` ×6，退出 1。
- 修复后（本分支脚本，同 cwd）：`[sdk-patch] durable public runtime verified for @earendil-works/pi-durable@1.10.0`，退出 0。
- 固化回归：tests/scripts/check-sdk-patch.test.ts 15 例全过，含两类假通过布局 + TMPDIR-in-repo + 自愈约束的对照断言。

## 影响范围

- `scripts/check-sdk-patch.mjs`（校验环境重构 + --fix 自愈 + main guard 导出）
- `scripts/check-sdk-patch.d.mts`、`tests/scripts/check-sdk-patch.test.ts`（新增/重写）
- `package.json`（start 改 --fix 接线）
- 不改变 build/pre-commit 的 fail-closed 语义；主仓直接开发（真实 node_modules）行为不变。
