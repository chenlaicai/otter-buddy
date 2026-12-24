---
id: F20261224pkfix
title: patch 演进后旧版补丁残留自愈重装并接入 build 链路，修正补丁失败 pnpm 误诊文案
summary: check-sdk-patch 的 --fix 在原「干净包补打」失败或复核未过时，增加只针对补丁涉及包目录的还原重装并用当前 cwd 的 patches 重打新补丁；build 脚本接入 --fix 使启动脚本走构建步骤时可自动自愈；去掉补丁失败文案中的 pnpm 误诊与删除 lockfile 建议。
change_type: fix
created_at: 2026-12-24
capability_test: "n/a: 验收安装/启动期脚本行为，不经对话能力"
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
intent:
  problem: "patches/*.patch 内容演进（包版本不变）后，npm install 因依赖已满足不重装该包，node_modules 残留旧补丁导致新补丁 hunk 对不上；patch-package 默认静默失败，启动脚本 otter-buddy.sh 走 npm run build（未带 --fix）直接在 check-sdk-patch 处失败，手动 --fix 也只调 patch-package 而不清旧补丁残留，必须人工删包目录重装才能恢复。"
  expected_effect: "补丁未打或旧版补丁残留两类 patch 类失败均可在 npm run build / --fix 中自动恢复；自愈只删除 patches/*.patch 对应的包目录，不碰其他包；symlink node_modules 的 worktree 用当前分支的 patches/ 重打而非主仓旧补丁；非 patch 类错误仍 fail-closed 零写入。"
  verify_by:
    type: behavior_check
---

## 根因

案发现场见 issue #2306（2026-12-23 主仓启动脚本 [2/5] 必炸）。本次在 origin/main（`7f71d6617`）逐行复核确认问题仍存在：

1. **npm 不追踪 patch 文件演进**：包版本未变时 `npm install` 不重装该包，node_modules 里留的是旧版补丁改过的文件；新补丁 hunk 上下文与旧补丁结果对不上。
2. **patch-package 只能打在干净原版包上**：对残留旧补丁的包重跑 `patch-package --error-on-fail` 会因 hunk 不匹配退出非零；不带 `--error-on-fail` 的 postinstall（`package.json:51`）失败后整体 `npm install` 仍退出 0，把故障推迟到构建阶段。
3. **--fix 自愈只覆盖「干净包未打补丁」，覆盖不了「旧补丁残留」**：F20261223sdkhf 引入的 `healWithPatchPackage` 仅调用 `patch-package --error-on-fail` 后复核（原 `scripts/check-sdk-patch.mjs` 第 113–121 行），没有在补打失败时先把脏包还原为干净包。
4. **启动主路径根本没走自愈**：`scripts/otter-buddy.sh:196` 调用 `npm run build`，而原 `build` 脚本是 `node scripts/check-sdk-patch.mjs && ...`（无 `--fix`），直接报 `[2/5] Backend build failed`。
5. **失败文案误诊 pnpm 并引导删 lockfile**：原补丁不符文案固定写「pnpm 安装的依赖不会带 patch-package 补丁」，末尾提示 `rm -rf node_modules pnpm-lock.yaml && npm install`——现场是 npm 安装且只是旧补丁残留，全量删 node_modules 与 lockfile 既误诊又放大代价（worktree 重装成本高）。

## 修法

- `scripts/check-sdk-patch.mjs`：
  - `packageNameFromPatch(patchFileName)`（第 117 行）：按 patch-package 命名 `@scope+pkg+version.patch` / `pkg+version.patch` 解析包相对路径；严格白名单校验字符与段数，拒绝 `..`、斜杠、空段与非标准多层路径，返回 `null`。
  - `runPatchPackage(entry, cwd)`：统一封装本地 `patch-package --error-on-fail` 调用（不经 npx，离线不访问注册表）。
  - `reinstallPatchedPackages(cwd, nmReal)`（第 148 行）——仅处理 `--fix` 已判定的 patch 类错误：
    1. 从当前 `cwd/patches/*.patch` 解析待重装包集合；解析结果为空直接返回 `false` 拒绝删目录。
    2. 用 `nodeModulesRealPath(cwd)` 解析真实 `node_modules` 绝对路径 `nmReal`（穿透 worktree symlink 指向主仓共享安装面）；对每个包目录 `resolve(nmReal, pkgName)` 做 `startsWith(nmReal + sep)` 包含性复核后才 `rmSync` 删除，绝不全量删 `node_modules`。
    3. 在 `dirname(nmReal)`（真实 node_modules 所属根目录）执行 `npm install --no-audit --no-fund --ignore-scripts` 还原干净包；加 `--ignore-scripts` 防止触发主仓 `postinstall` 按主仓旧 `patches/` 打标。
    4. 回到原始 `cwd` 执行 `patch-package --error-on-fail`——`patches/` 与 `node_modules` 都按 `cwd` 解析，worktree 场景用的是**当前分支的新补丁**打真实安装面。
  - `healWithPatchPackage(cwd)`（第 194 行）：先跑幂等补打且 `checkSdkPatch(cwd)` 复核为 0（干净包未打补丁场景零重装开销）；补打失败或复核未过再调 `reinstallPatchedPackages` 兜底，最终以 `checkSdkPatch(cwd).length === 0` 为准返回。
  - `main()`（第 212 行）：`shouldHeal(errors) && fix` 时执行 heal 后**无条件重新读取 `checkSdkPatch(cwd)` 当前磁盘真实现状**，不靠 heal 返回值当真；失败文案改为区分「未打补丁 / 旧版补丁残留」，修复建议改为 `node scripts/check-sdk-patch.mjs --fix`，删除 `pnpm-lock.yaml` 全量清理引导。
- `scripts/check-sdk-patch.d.mts`：同步导出 `packageNameFromPatch` 类型声明。
- `package.json:17`：`build` 改为 `node scripts/check-sdk-patch.mjs --fix && ...`——`otter-buddy.sh` 启动链路、alpha 隔离实例、worktree 本地构建全部自动获得补丁自愈；`start` 原 `--fix` 前缀保持不变。

## 设计取舍

- **机制识别检查点判定**：新增配置字段/开关？无（`--fix` 是既有开关）。新增状态生命周期？无。新增后台进程/定时任务？无。新增信号/消息格式？无。新增持久化存储？无（恢复既有依赖安装面，不新增表/字段/持久化协议）。新增被记住并影响后续行为的决策分支？无（`--fix` 分支是纯运行时临时修复分支，不留决策状态）。新增跨模块调用路径？无（脚本仍只在本地子进程调用既有 `npm` / `patch-package` / `git apply`，不新增应用模块间接口）。全部未命中，走修法决策树① 既有机制语义内修，`Modification-Class: narrow-fix`。
- **最简实现检查**（候选对比）：
  - 候选①：在现有 `check-sdk-patch.mjs --fix` 内补「脏包还原重装」兜底并给 `build` 接上 `--fix`（采用）。复用已有校验函数、错误分类 `shouldHeal` 与本地 `patchPackageEntry` 入口，净新增代码约 60 行，无新依赖。
  - 候选②：把 `postinstall` 改为 `patch-package --error-on-fail`（被否）。脏补丁现场会让 `npm install` 在 [1/5] 直接非零退出，`otter-buddy.sh` 遇 `npm install` 非零即退出 1，反而把自愈入口挡在门外；issue 正文也只是把它列为与「自动靶向重装」二选一的「或」选项。
  - 候选③：每次构建全量重装 `node_modules`（被否）。写放大与构建耗时剧增，worktree 共享安装面时波及其他在途对话，且违反 issue 明确的「只删补丁涉及包」约束。
- **写面收敛**：只删 `patches/*.patch` 解析出的包目录（有 `nmReal` 边界检查），其他已安装包目录一个字节不动（测试用无关包内自定义标记文件实证未被重写或删除）。
- **已知代价与残余风险**：
  - 脏包重装会在真实 `node_modules` 父目录执行 `npm install`（带 `--ignore-scripts`），若 lockfile 与 `package.json` 不同步，npm 可能顺带更新 lockfile 或补齐其他缺失包；正常情况下 lockfile 与 `package.json` 同步时只补回刚删掉的包。
  - 重装依赖本地 npm 缓存或 registry 可达。若离线且缓存无该 tarball，`npm install` 失败 → 自愈返回失败并退出 1，不会放行未过校验的构建（fail-closed 底线保留）。
  - 共享 symlink `node_modules` 的多个 worktree 同时跑 `--fix` 自愈没有跨进程文件锁，并发自愈同一包存在理论竞争；本次未新增锁机制，超出最小修复范围。
- **负向验收与四栏接管表**（`build` 脚本契约由「纯只读校验」变为「patch 类失败时可写 node_modules」）：

  | 不变量 | 原消费者 | 原保障 | 新机制接管 |
  |---|---|---|---|
  | 版本不符 / 安装面不可读 / git 不可用绝不写 node_modules | CI、本地构建 | `shouldHeal` 仅放行全 patch 类 | `shouldHeal` 逻辑原样保留并有既有单测锁定 |
  | 健康环境（补丁已完整落上）构建零写入、行为不变 | `npm run build`、CI、pre-commit | 校验通过直接进 tsc | `--fix` 仅在 `errors.length > 0` 时进入 heal（`main()` 原判断保留），健康路径不触发 patch-package 也不触发 npm install |
  | 补丁修不好必须退出非零，不能带病编译 | `otter-buddy.sh`、`npm run build` | check 非零退出 | `main()` 在 heal 后重新跑 `checkSdkPatch(cwd)`，仍有错误即 `process.exit(1)`——终闸仍在 |

## 失败用例证据（bugfix）

命令（worktree 根目录执行）：

`npx vitest run tests/scripts/check-sdk-patch.test.ts`

修复前（HEAD `7f71d6617` 原 `scripts/check-sdk-patch.mjs` / `package.json` 跑同一测试文件，全量输出留存对话工作区 `prefix-final.txt`）：

```text
FAIL  ... > packageNameFromPatch 解析 scoped/非 scoped 包名并拒绝越界与畸形文件名
AssertionError: expected 'undefined' to be 'function'
FAIL  ... > 补丁失败文案不误诊 pnpm（区分未打补丁与旧版补丁残留）
AssertionError: expected true to be false   （errors 文案含 pnpm）
FAIL  ... > build 脚本接 check-sdk-patch --fix（restart 走 npm run build 可自愈）
AssertionError: expected 'node scripts/check-sdk-patch.mjs && n…' to contain 'check-sdk-patch.mjs --fix'
FAIL  ... > 真实 npm + patch-package：symlink node_modules 下旧补丁残留经 --fix 自愈为新补丁，且不碰无关文件
AssertionError: expected false to be true   （expect(healWithPatchPackage(cwd)).toBe(true)，旧 --fix 在旧补丁残留上返回 false）
Tests  4 failed | 15 passed (19)
```

修复后（命令 `npx vitest run tests/scripts/check-sdk-patch.test.ts`，输出 `Test Files 1 passed (1)` / `Tests 19 passed (19)`，留存对话工作区 `postfix-test-output.txt`）：

```text
✓ tests/scripts/check-sdk-patch.test.ts (19 tests)
  ✓ patch 文件演进（旧版补丁残留）自愈——#2306 (4)
    ✓ packageNameFromPatch 解析 scoped/非 scoped 包名并拒绝越界与畸形文件名
    ✓ 补丁失败文案不误诊 pnpm（区分未打补丁与旧版补丁残留）
    ✓ build 脚本接 check-sdk-patch --fix（restart 走 npm run build 可自愈）
    ✓ 真实 npm + patch-package：symlink node_modules 下旧补丁残留经 --fix 自愈为新补丁，且不碰无关文件 (4294ms)
Test Files  1 passed (1)
     Tests  19 passed (19)
```

**固化后夹具调整说明（未改失败断言本体）**：首次跑基线时集成用例 `before` 因夹具缺 `package.json` 被判 `install` 类、且 fixture 的 `node_modules` 未提供 `patch-package`，失败原因偏了。在首次实现前即把夹具补齐为真实 `pi-durable` 包结构（版本 1.0.0 对齐、含 Harness/createCodingTools/onSpawn 接口文件）并把真实 `patch-package` 以 `file:` 依赖写进夹具 `package.json`（防 `npm install` 清理 extraneous 链接包），同时把无关文件哨兵放进声明依赖 `keep-pkg` 目录内（避开 npm 对 `node_modules` 根散文件的例行清理）。四条核心断言（解析结果、文案不含 pnpm、build 接 `--fix`、`healWithPatchPackage(cwd) === true` 且新补丁落上）自固化起未改动；最终基线重跑确认旧代码下 `healWithPatchPackage` 恰因旧补丁冲突返回 `false`。

## 验收标准（断言化）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 外部行为：symlink worktree 下 `pi-durable` 残留旧补丁、当前分支补丁已演进 | `npx vitest run tests/scripts/check-sdk-patch.test.ts` 中真实 npm + patch-package 集成用例 | `healWithPatchPackage` 返回 `true`，`checkSdkPatch` 为 `[]`，真实包文件变为 `line2-NEW-patch`（外部可观察行为 PASS） |
| 负向：无关包未被重写或清理 | 同一集成用例断言 `node_modules/keep-pkg/custom-marker.txt` 与 `index.js` 原样保留 | 两个文件内容均与原值完全一致（证明未全量删 `node_modules`、未触碰非补丁包） |
| 外部行为：正常主仓健康安装面 | 在 worktree 执行 `node scripts/check-sdk-patch.mjs` | 输出 `verified for @earendil-works/pi-durable@1.10.0`、退出 0，且不进入 heal 日志 |
| 负向：版本不符仍 fail-closed 不写 node_modules | 既有单测「错误版本（含补丁缺失）→ 含 version 类，禁止补打」 | `shouldHeal` 为 `false`，既有断言全部通过（测试未放宽） |
| 报错文案无 pnpm 误诊 | 断言 `errors.some(e => e.message.includes("pnpm")) === false` | PASS |
| 打包入口接线 | `package.json` `build` / `start` 脚本检查 | 两者均带 `check-sdk-patch.mjs --fix` |
