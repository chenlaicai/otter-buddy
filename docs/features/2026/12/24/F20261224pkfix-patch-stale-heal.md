---
id: F20261224pkfix
title: patch 演进后旧版补丁残留自愈重装并接入 build 链路，修正补丁失败 pnpm 误诊文案
summary: check-sdk-patch 的 --fix 在原「干净包补打」失败或复核未过时，增加隔离暂存取包预打补丁、同盘备份替换并自动回滚的事务式恢复兜底；build 脚本接入 --fix 使启动脚本走构建步骤时可自动自愈；去掉补丁失败文案中的 pnpm 误诊与删除 lockfile 建议。
change_type: fix
created_at: 2026-12-24
capability_test: "n/a: 验收安装/启动期脚本行为，不经对话能力"
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
intent:
  problem: "patches/*.patch 内容演进（包版本不变）后，npm install 因依赖已满足不重装该包，node_modules 残留旧补丁导致新补丁 hunk 对不上；patch-package 默认静默失败，启动脚本 otter-buddy.sh 走 npm run build（未带 --fix）直接在 check-sdk-patch 处失败，手动 --fix 也只调 patch-package 而不清旧补丁残留，必须人工删包目录重装才能恢复。"
  expected_effect: "补丁未打或旧版补丁残留两类 patch 类失败均可在 npm run build / --fix 中自动恢复；兜底只针对补丁涉及的包目录，在隔离暂存区按补丁版本取干净包并用当前分支 patches 预打成功后同盘替换，失败完整保留原目录，不碰宿主 lockfile 与其他包；非 patch 类错误仍 fail-closed 零写入。"
  verify_by:
    type: behavior_check
---
## 根因

案发现场见 issue #2306（2026-12-23 主仓启动脚本 [2/5] 必炸）。本次在 origin/main（`7f71d6617`）逐行复核确认问题仍存在：

1. **npm 不追踪 patch 文件演进**：包版本未变时 `npm install` 不重装该包，node_modules 里留的是旧版补丁改过的文件；新补丁 hunk 上下文与旧补丁结果对不上。
2. **patch-package 只能打在干净原版包上**：对残留旧补丁的包重跑 `patch-package --error-on-fail` 会因 hunk 不匹配退出非零；不带 `--error-on-fail` 的 postinstall（`package.json:51`）失败后整体 `npm install` 仍退出 0，把故障推迟到构建阶段。
3. **--fix 自愈只覆盖「干净包未打补丁」，覆盖不了「旧补丁残留」**：既有 `healWithPatchPackage` 仅调用 `patch-package --error-on-fail` 后复核，没有在补打失败时先还原干净包再打新补丁。
4. **启动主路径根本没走自愈**：`scripts/otter-buddy.sh:196` 调用 `npm run build`，而原 `build` 脚本是 `node scripts/check-sdk-patch.mjs && ...`（无 `--fix`），直接报 `[2/5] Backend build failed`。
5. **失败文案误诊 pnpm 并引导删 lockfile**：原补丁不符文案固定写「pnpm 安装的依赖不会带 patch-package 补丁」，末尾提示 `rm -rf node_modules pnpm-lock.yaml && npm install`——现场是 npm 安装且只是旧补丁残留，全量删 node_modules 与 lockfile 既误诊又放大代价。

## 修法

- `scripts/check-sdk-patch.mjs`：
  - `packageSpecFromPatch(patchFileName)`（第 141 行）与 `packageNameFromPatch`（第 172 行委托）：按 patch-package 命名 `@scope+pkg+version.patch` / `pkg+version.patch`（含多补丁序列号后缀）解析包相对路径与精确语义化版本。包名段走严格白名单（拒绝 `..`、斜杠、空段、非标准多层），版本段走严格 semver；不可解析返回 `null`。
  - `assertSafeTargetDir(nmRealReal, spec)`（第 189 行）：在任何写入前对每个目标包目录做**真实文件系统**预检——字符串前缀检查之外，核验 `lstat` 为普通目录且非 symlink、父目录 `realpath` 未因符号链接逃逸出真实 `node_modules`、包 `realpath` 与 `parentReal/basename` 一致、且已安装 `package.json` 的 `name`/`version` 与补丁目标完全一致。任一不符即拒绝。
  - `restorePatchedPackagesStaged(cwd, nmReal, entry)`（第 221 行）——事务式暂存恢复，仅处理 `--fix` 已判定的全 patch 类错误：
    1. 读取当前 `cwd/patches/*.patch` 并解析全部包名+版本（全部可解析、同包版本一致、非空才继续，拒绝部分恢复）。
    2. 在真实 `node_modules` 内建独立暂存目录 `.sdk-patch-heal-XXXX`（同文件系统，保证后续 `renameSync` 原子且跨设备问题为零）。写入最小 `package.json` 与 `package-lock.json`（使 `patch-package` 的 `getAppRootPath` 停在暂存根、`detectPackageManager` 识别为 npm），并把当前分支补丁文件**复制**到暂存 `patches/`。
    3. 在暂存根逐个执行 `npm pack <name>@<version> --json --ignore-scripts --no-audit --no-fund --prefer-offline --pack-destination <tarDir>`（超时 120s），再用 `tar -xzf --strip-components=1`（超时 60s）解包到暂存 `node_modules/<pkg>` 并核对解包后 `package.json` 的 `name`/`version`。**绝不运行宿主根项目级 `npm install`**，不读也不写宿主 lockfile，不调和无关包，也不触发主仓 postinstall。
    4. 以 `cwd: stagingRoot` 跑本地 `patch-package --error-on-fail`（限时 120s，入口来自原 `cwd` 的绝对路径）在**暂存副本**上预打当前分支补丁。拉包、解包或预打任一步失败 → 直接清理暂存目录返回 `false`，**原已安装目录从头到尾零改动**。
    5. 预打全部通过后才进入替换：对每个目标执行 `renameSync(pkgDir, backupDir)`（旧目录移入同盘备份，不删除）→ `renameSync(stagedDir, pkgDir)`（新目录就位），随后立即执行完整 `checkSdkPatch(cwd)` 复核。
    6. 回滚保障：替换阶段任何异常或替换后 `checkSdkPatch` 复核未过，按逆序把已移出备份的原目录恢复回 `pkgDir`（回滚前先移除刚放入的新目录）。只有当全部回滚成功才删除暂存目录；若极端情况下回滚本身失败，**保留暂存目录与备份**并在 stderr 打印备份绝对路径供手动恢复，绝不把最后的备份删掉。
  - `healWithPatchPackage(cwd)`（第 389 行）：先跑幂等 `patch-package --error-on-fail`（限时 120s）且 `checkSdkPatch(cwd)` 复核为 0（干净包未打补丁场景零重装开销）；未过再调 `restorePatchedPackagesStaged` 事务兜底（其内部已含替换后全量复核）。
  - `main()`（第 406 行）：`shouldHeal(errors) && fix` 时执行 heal 后**无条件重新读取 `checkSdkPatch(cwd)` 当前磁盘真实现状**，不靠 heal 返回值当真。失败文案区分「未打补丁 / 旧版补丁残留」，修复建议为 `node scripts/check-sdk-patch.mjs --fix`，删除 `pnpm-lock.yaml` 全量清理引导与 pnpm 误诊。
  - `checkSdkPatch` 读取 `patches/` 目录改为捕获异常并返回 `{ kind: "env", message: "patches/ 目录读取失败…" }`（第 100 行）：缺目录/权限故障不再抛未捕获堆栈，且 `env` 类错误由 `shouldHeal` 拦截、绝不触发目录替换（A1 修复）。
- `scripts/check-sdk-patch.d.mts`：同步导出 `packageNameFromPatch` 与 `packageSpecFromPatch` 类型声明。
- `package.json:17`：`build` 为 `node scripts/check-sdk-patch.mjs --fix && ...`——`otter-buddy.sh` 启动链路、alpha 隔离实例、worktree 本地构建全部自动获得补丁自愈；`start` 原 `--fix` 前缀与 `postinstall` 非严格模式保持不变。

## 设计取舍

- **机制识别检查点判定**：新增配置字段/开关？无（`--fix` 是既有开关）。新增状态生命周期？无（暂存目录在单次函数调用 `finally` 内清理）。新增后台进程/定时任务？无（仅同步子进程调用，自带 timeout）。新增信号/消息格式？无。新增持久化存储？无（不新增表/字段/持久化协议）。新增被记住并影响后续行为的决策分支？无（纯运行时临时修复，不留决策状态）。新增跨模块调用路径？无（脚本本地子进程调用既有 `npm` / `tar` / `patch-package` / `git apply`）。全部未命中，走修法决策树① 既有机制语义内修，`Modification-Class: narrow-fix`。
- **候选方案与演进记录**（首轮实现曾选「删包+宿主 npm install」，经独立对抗审视否决后改为「隔离暂存恢复」）：
  - 候选①：隔离暂存区 `npm pack` 精确版本 + 预打补丁 + 同盘备份替换与回滚（本轮采用）。不运行宿主项目级安装，不调和依赖图，不写宿主 lockfile；失败发生在写入前或受备份回滚保护。
  - 候选②：删除目标包目录后，在真实 `node_modules` 父目录跑项目级 `npm install --ignore-scripts`（首轮实现，`b915a7da`；经首轮独立审视后放弃）。审视指出三个结构性缺陷：scoped 中间目录若为 symlink，字符串前缀检查挡不住 `rmSync` 越出真实安装树（S1）；`dirname(nmReal)` 的宿主清单/lockfile 版本可能与发起分支分叉，`npm install` 会按宿主依赖图装错版本或重写无关包（S2）；先删后装一旦 registry/网络失败，原包目录消失、下次校验变成 `install` 类且 `--fix` 不再尝试恢复（S3）。
  - 候选③：把 `postinstall` 改为 `patch-package --error-on-fail`（被否）。脏补丁现场会让 `npm install` 在启动脚本 `[1/5]` 直接非零退出，反而走不到构建期自愈。
  - 候选④：每次构建全量重装 `node_modules`（被否）。写放大、构建慢，worktree 共享安装面时波及其他在途对话。
- **两级自愈统一边界与完整性约束**：
  - 第一级原地 `patch-package` 前先执行与暂存替换同一套目标预检（`collectPatchSpecs` + `assertSafeTargetDir`：真实路径未逃逸 `node_modules`、包目录非 symlink、父目录 realpath 未逃逸、包名/版本一致），任一目标不满足即零写入拒绝自愈；消除「兜底路径严、主路径松」的双重标准。
  - 暂存 `npm pack` 落盘 tarball 后，读取分支 `cwd/package-lock.json`（缺则回退安装根 `dirname(nmReal)/package-lock.json`）中该包的 `integrity`：**仅当 lockfile 条目版本与补丁版本一致时**，按 SRI（sha512 优先、兼容 sha1）校验 tarball 实际字节哈希，不符即拒绝替换（防 registry 镜像/换料把「恢复」变「换料」）；lockfile 缺该条目或锁定版本与补丁版本分叉（前述 S2 场景，已明确按分支补丁版本恢复）时不拿错误版本的哈希硬套，打印诊断后继续按补丁精确版本拉取。

- **已知代价与残余风险**：
  - 拉干净 tarball 依赖本地 npm 缓存或 registry 可达（带 `--prefer-offline` 优先用缓存）。若离线且缓存无该 tarball，`npm pack` 失败 → 原包目录原样保留、自愈返回失败并退出 1，绝不留下缺包或放行未过校验的构建。
  - 保守边界：目标包目录本身是 symlink、父目录 symlink 逃逸、包名/版本与补丁不一致、`patches/*.patch` 有解析不了的文件名时，第一级与第二级均拒绝写入并返回 `false`（交由人工 `npm install` 处理），不做激进修复。lockfile 缺条目或版本分叉时无法绑定 SRI 哈希，残余风险是 registry 与缓存同时被换料（本地已装版本仍经全量补丁复核）。
  - 并发窗口未归零：替换阶段「旧目录 rename 到备份」与「新目录 rename 就位」之间是极短的目录空缺窗口（微秒级，且没有跨进程文件锁）；多个共享同一真实 `node_modules` 的 worktree 若同时跑 `--fix` 并发恢复同一包，仍有理论竞争（已在代码注释与 PR Risks 披露）。相比候选②「先删再跑数十秒项目级 npm install」的暴露面大幅收敛，但不声称已解决跨进程互斥。
- **负向验收与四栏接管表**（`build` 脚本契约由「纯只读校验」变为「patch 类失败时可写 node_modules 目标包目录」）：

  | 不变量 | 原消费者 | 原保障 | 新机制接管 |
  |---|---|---|---|
  | 版本不符 / 安装面不可读 / git 不可用 / patches 目录不可读绝不写 node_modules | CI、本地构建 | `shouldHeal` 仅放行全 patch 类 | `shouldHeal` 逻辑原样保留并有单测锁定；`patches/` 读取失败归为 `env` 类不触发自愈 |
  | 健康环境（补丁已完整落上）构建零写入、行为不变 | `npm run build`、CI、pre-commit | 校验通过直接进 tsc | `main()` 仅在 `errors.length > 0` 且全 patch 类时进入 heal；健康路径零写入（worktree 实跑 `node scripts/check-sdk-patch.mjs` 输出 verified、退出 0） |
  | 补丁修不好必须退出非零，不能带病编译 | `otter-buddy.sh`、`npm run build` | check 非零退出 | `main()` 在 heal 后重新跑 `checkSdkPatch(cwd)`，仍有错误即 `process.exit(1)`；事务兜底在替换后复核未过时还会主动回滚原目录 |
  | 拉包/预打失败不破坏原有可运行的旧补丁安装面 | 共享 `node_modules` 的其他 checkout | 原 `--fix` 只在原目录幂等尝试 | 所有下载、解包、补丁预打均在隔离暂存目录完成并全过后才备份替换；失败路径原目录零写入（S3 用例实证） |

## 失败用例证据（bugfix）

命令（worktree 根目录执行）：

`npx vitest run tests/scripts/check-sdk-patch.test.ts`

**第一轮（相对基座 `7f71d6617` 原实现）**：旧实现跑初始 19 个测试 → `Tests 4 failed | 15 passed (19)`（输出留存对话工作区 `prefix-final.txt`）：

```text
FAIL ... > packageNameFromPatch 解析 scoped/非 scoped 包名并拒绝越界与畸形文件名 → expected 'undefined' to be 'function'
FAIL ... > 补丁失败文案不误诊 pnpm（区分未打补丁与旧版补丁残留） → expected true to be false
FAIL ... > build 脚本接 check-sdk-patch --fix（restart 走 npm run build 可自愈） → expected '...' to contain 'check-sdk-patch.mjs --fix'
FAIL ... > 真实 npm + patch-package：symlink node_modules 下旧补丁残留经 --fix 自愈为新补丁，且不碰无关文件 → expect(healWithPatchPackage(cwd)).toBe(true) 为 false
Tests  4 failed | 15 passed (19)
```

**第二轮（首轮实现 `b915a7da` 面对本轮为对抗审视 S1–S3/A1 新增的边界测试）**：在首轮实现代码不变的前提下加入上述 6 个新/扩展用例（共 24 个）→ **`Tests 6 failed | 18 passed (24)`**（完整输出留存对话工作区 `prefix-r2-review-findings.txt`）：

```text
FAIL ... > 真实 npm + patch-package：... 且不碰无关文件 → healWithPatchPackage 返回 false（首轮项目级 npm install 清掉了宿主未声明的 patch-package 链接）
FAIL ... > scoped 中间目录为符号链接指向真实 node_modules 外部 → 兜底拒绝替换，外部目录原样保留 → ENOENT: outside-scope/pi-durable/outside-marker.txt（外部目录被越界删除）
FAIL ... > 真实安装目录非标准命名且宿主清单版本分叉 → healWithPatchPackage 返回 false（按宿主 9.9.9 依赖图安装导致与分支 1.0.0 版本不符）
FAIL ... > registry 拉取干净包失败 → existsSync(realPkgDir/package.json) 为 false（先删后装失败把原共享包变成缺包）
FAIL ... > patches/ 目录缺失 → checkSdkPatch 抛出 ENOENT scandir 异常（未结构化分类）
FAIL ... > packageSpecFromPatch 同时解析包名与严格语义化版本 → expected 'undefined' to be 'function'
Tests  6 failed | 18 passed (24)
```

**修复后**（当前 worktree 修复实现，命令同上，输出 `Test Files 1 passed (1)` / `Tests 24 passed (24)`，留存对话工作区 `postfix-r2-test-output.txt`）：

```text
✓ tests/scripts/check-sdk-patch.test.ts (24 tests) ~8.7s
  ✓ patch 文件演进（旧版补丁残留）自愈——#2306 (9)
Test Files  1 passed (1)
     Tests  24 passed (24)
```

**第三轮（第二轮实现 `be2694c5` 面对 delta 复核 D1/D2 新增用例）**：在未处置 D1/D2 的实现上加入 2 个用例（共 26 个）→ **`Tests 2 failed | 24 passed (26)`**（完整输出 `prefix-r3-d1-d2.txt`）：

```text
FAIL ... > 直接补打主路径：包目录是指向外部干净包的 symlink 时先预检拒绝，不穿透 symlink 改写外部文件
  → outside-clean-pkg/dist/env/data.js 被第一级原地 patch-package 穿透 symlink 改成 line2-NEW-patch
FAIL ... > 暂存取包 integrity 校验：lockfile 锁定版本一致但哈希不符时拒绝替换
  → lockfile integrity 故意写错哈希，healWithPatchPackage 仍返回 true 并替换进 node_modules
Tests  2 failed | 24 passed (26)
```

**第三轮修复后**（当前实现，26 个用例全过，输出 `postfix-r3-test-output.txt`）：

```text
Test Files  1 passed (1)
     Tests  26 passed (26)
```

**夹具与测试改动说明（未删弱任何既有断言）**：首轮新增的集成用例原来用 `file:./tarball` 依赖 + 安装根 `npm install` 搭建，而新机制不再在宿主根跑 `npm install`、改按 `<name>@<version>` 从 registry/cache 取 tarball；因此把该用例及新用例统一改为**本地子进程 mock npm registry**（提供带真实 sha1/sha512 校验值的 packument 与 tarball，隔离临时 `npm_config_cache`、离线可控故障注入）+ 预置真实包目录，原集成用例的全部断言逐字保留并追加宿主 `package.json`/`package-lock.json` 字节不变、无暂存残留断言；其余 18 个既有测试全部原样未动。`测试改动声明` 方向为「收紧」。

## 验收标准（断言化）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 外部行为：symlink worktree 下 `pi-durable` 残留旧补丁、当前分支补丁已演进 | `tests/scripts/check-sdk-patch.test.ts` 集成用例 | `healWithPatchPackage` 返回 `true`，`checkSdkPatch` 为 `[]`，真实包文件变为 `line2-NEW-patch` |
| 负向：宿主 manifest/lockfile 与无关包零改动、暂存目录零残留 | 同一集成用例断言宿主文件字节一致、`keep-pkg` 标记不变、无 `.sdk-patch-heal-*` 残留 | 全部一致 |
| 负向 S1：scoped 父目录 symlink 指向 `node_modules` 外部 | 对应单测 | 拒绝替换返回 `false`，外部目录内容与哨兵文件完整保留 |
| 负向 S2：真实目录非标准命名且宿主依赖版本分叉 | 对应单测 | 按分支补丁版本 `1.0.0` 恢复成功，宿主 `9.9.9` 声明与 lockfile 不变 |
| 负向 S3：registry 故障拉不到干净 tarball | 对应单测 | 返回 `false` 且原旧包目录/标记完整，`checkSdkPatch` 仍全为 `patch` 类（不退化 `install`）；恢复 registry 后再次 heal 成功 |
| 负向 A1：`patches/` 目录缺失 | 对应单测 | `checkSdkPatch` 不抛异常，返回 `env` 类错误，`shouldHeal` 为 `false` |
| 负向 D1：包目录 symlink 指向外部干净包 | 直接补打主路径单测 | `healWithPatchPackage` 返回 `false`，外部包文件保持未打补丁内容 |
| 正/负向 D2：lockfile integrity 错/对 | lockfile integrity 单测 | 哈希不符返回 `false` 且原目录不变；写入正确 integrity 后恢复成功、无暂存残留 |
| 负向：版本不符仍 fail-closed 不写 node_modules | 既有单测「错误版本（含补丁缺失）→ 含 version 类，禁止补打」 | `shouldHeal` 为 `false` |
| 打包入口接线与健康路径零写入 | `package.json` `build`/`start` 检查 + worktree 实跑 `node scripts/check-sdk-patch.mjs` | 脚本均带 `--fix`；健康实跑退出 0 输出 `verified for @earendil-works/pi-durable@1.10.0` |
