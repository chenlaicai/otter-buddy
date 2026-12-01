---
id: F20261201wincn
title: "Windows connector：跨平台适配层与无真机受限验证方案"
summary: "第二台电脑为 Windows，connector 需要 Windows 形态才能开始多入口补验。本方案盘点 connector 十一处平台差异面（进程组/信号/孤儿判定/崩溃回收/bash 依赖/启动器/发布物路由），设计单一平台适配层（posix.ts/win32.ts 双实现）+ Windows CI 构建矩阵（windows-latest 上 build/test/package/smoke/协议级 e2e 五拍）+ Windows 安装包（.cmd 启动器 + 内嵌 node.exe）；无真机期间以 GitHub Actions windows runner 扛协议级验证，真机形态欠账（SmartScreen/杀软/OneDrive 路径/自启/跨机网络）显式列清单留待第二台电脑到位补验。"
change_type: feature
capability_test: "n/a: CI windows job（build/test/package/smoke + 四套协议级 e2e）承担实测验收，见 PR #2075 check runs；真机五拍形态调整见本档实现进展节；无 tests/capability/ 用例"
created_in_conversation: 6af46649-f93f-4c5b-a6d2-245a4ed33e9f
created_at: 2026-12-01T14:40:00+08:00
tags: [connector, windows, cross-platform, ci, verification]
modules: [connector, execution, ci]

intent:
  problem: "connector 全链（会话/动作/台账/崩溃恢复/打包分发）建立在 POSIX 语义上：进程组 kill、SIGTERM 优雅退出、ppid===1 孤儿判定、.command 启动器、发布物平台段跟随 hub 机。搭档第二台电脑是 Windows，多入口补验被阻塞；台账回收在 win32 显式 unsupported_platform，优雅退出与孤儿兜底在 Windows 语义失效。"
  expected_effect: "单一平台适配层收拢平台差异（POSIX 行为零回归）；Windows CI job 在 windows-latest runner 上完成构建/测试/打包/冒烟/协议级 e2e（配对→上线→bash 动作→双侧台账→崩溃恢复→优雅退出）；产出 Windows 安装包与分发路径；真机形态欠账显式留档。"
  verify_by:
    type: behavior_check
    evidence:
      - "windows CI job 四步全绿（build/test/package/smoke）+ e2e 五拍全绿（D2 节所列）"
      - "POSIX 零回归：全量 vitest + dclab lab 环境 V2/V6 冒烟复跑"
      - "otter-connector-windows-x64-<ver>.zip + sha256 清单 + 内嵌 node 版本一致断言"

---

# Windows connector 方案（方案先行，呈搭档过目后开工）

## 背景（意图锚）

搭档原话（2026-12-01）：
- 「先把其余所有的功能点、完善点都做完」→ Windows connector 是端云完善点的最大单块。
- 「第二台电脑是windows」→ 多平台从「可缓」升级为「多入口补验的硬前置」。

大獭派工（2026-12-01）：方案先行——跨平台设计（进程管理/信号语义/路径/服务安装的抽象层）+ Windows 实现 + CI Windows 构建矩阵 + 发布物；**无真机前（第二台电脑晚一点到位）的受限验证策略（GitHub Actions windows runner 能扛多少）**；成稿呈搭档过目再开工。

历史脉络锚（先搜反对，再找支持）：
- **F20261125expot「未覆盖边界」**：ppid=1 受管孤儿兜底盘 macOS 实测，「Windows 的父进程句柄语义未在真实 Windows 验证」——本方案偿还此欠账（D1-④）。
- **F20261124conon / F20261124conex（#1981）**：npm tarball 分发 + .command 双击启动器 + 内嵌 Node 运行时（macOS 实测）——分发链已有完整 macOS 形态，Windows 是同一链路的第二形态，不另起炉灶。
- **F20261126corph（PR #2056 已合入）**：PGID 进程组身份回收（台账 + boot sweep）——POSIX 专属，Windows 需等价物（D1-⑤）。
- **#1981 关闭留痕**：「未签名/未公证、Windows、多平台分发和自更新不在本次覆盖，按可拆子项保留边界」——本方案 = 该边界清单的第一刀（自更新是第二刀，另行立项）。

## 需求结晶（五问）

- **C1** 为谁解决什么：搭档的第二台 Windows 电脑接入中枢成为执行机（角色具体：搭档本人 + 未来任何 Windows 设备用户）。
- **C2** 现状与代价：无 Windows 版 connector → 第二台电脑闲置，多入口补验（多设备同一中枢的真实形态验证）无法开始。
- **C3** 成功长什么样：Windows 机装 connector → 配对上线（Web 设备列表可见）→ 对话选中它 → shell/file 动作真实执行 → hub 与 connector 双侧台账可对账 → 崩溃后动作可回收。
- **C4** 明确不做：代码签名证书、Task Scheduler 自启、自更新、手机 Web 适配、WSL、Linux connector（见非目标）。
- **C5** 最小交付：Windows 安装包（zip + .cmd 启动器）+ CI windows job 验证链全绿 + 协议级 e2e 在 runner 通过。

## 目标

- **T1** 平台适配层落地，POSIX 行为零回归（现有 vitest 全绿 + dclab lab V2/V6 复跑）。
- **T2** Windows CI job：build / test / package / smoke 四步全绿。
- **T3** Windows 协议级 e2e（windows-latest runner 上五拍，见 D2）全绿。
- **T4** Windows 安装包发布物定稿（zip + sha256 + 分发路径随 U1 拍板）。
- **T5** hub 分发路径按拍板选项落地（D4 三选一）。

## 非目标

- 自更新机制（下一项工作；本方案的平台适配层为其预留落点，不实现）。
- 代码签名（Windows 证书）与 macOS notarization（Apple 凭据未到位；开发验证期无签名，来源信任由搭档本机放行）。
- conpty 交互式终端会话（shell.exec 协议契约 = 非交互管道 stdio；交互终端是未来独立项）。
- Task Scheduler / 开机自启（真机到位后按需）。
- WSL、Linux connector（架构不排斥，不在本刀）。
- WSS 协议 v2 / 配对语义 / hub 崩溃恢复语义的任何改动。

## 现状与平台差异地图（逐项带证据锚点）

| # | 面 | 现状锚点 | POSIX 现状 | Windows 差异 | 本方案处置 |
|---|---|---|---|---|---|
| 1 | shell 执行底座 | `src/connector/shell-action-executor.ts:4`（NodeExecutionEnv：进程组 kill/timeout） | detached+进程组，组杀 | Node on Windows 无进程组语义；`child.kill()`=TerminateProcess 单进程 | D1 平台适配层：win32 树杀（见取舍表） |
| 2 | bash 语义 | `shell-action-executor.ts:231`（hub SDK bash 面的远程投影） | bash 即系统 shell | Windows 无预装 bash | 前置 Git for Windows（含 bash.exe）；缺失 → spawn_error + 人话提示；协议 bash-face 不变 |
| 3 | 优雅退出 | `src/connector/main.ts:246-247`（SIGINT/SIGTERM → offline 帧） | SIGTERM 优雅链 | SIGTERM 不存在；taskkill（无 /F）对 console app 无效 | supervisor--managed 改走 IPC shutdown 消息（D1-③）；交互 Ctrl+C 的 SIGINT 保留 |
| 4 | 孤儿兜底 | `main.ts:418-426`（--managed ppid===1 → 自退） | 父死 → init 收养 ppid=1 | 无收养语义；父 pid 被复用后存活探测失效（残留 miss：永不自退） | 三重判定可移植化：`ppid===1 ‖ !isPidAlive(ppid) ‖ 父进程 creation_time 身份漂移`（启动时锚定父 pid 启动时间，复用即检出）——macOS 主战场行为不变，subreaper 环境为行为改善（披露见 D1）；偿还 F20261125expot 欠账 |
| 5 | 崩溃动作回收 | `src/frameworks/execution/ledger/sqlite-action-ledger.ts:297-322`（win32 → unsupported_platform） | pgid+启动时间身份核验 → kill(-pgid) | 同 #1 无组语义 | win32 实装：pid+creation_time 身份 → taskkill /PID x /T /F；unsupported_platform 分支退役 |
| 6 | 数据路径 | `main.ts:107,292`（os.homedir() → .otter/connector） | ~/.otter | homedir()=USERPROFILE ✓；.otter 无隐藏语义（外观差异）；OneDrive 重定向风险 | 代码不变；OneDrive 路径列入真机欠账清单 |
| 7 | 实例锁 | `src/connector/instance-lock.ts`（O_EXCL + kill(pid,0)，EPERM 视为存活） | ✓ | NTFS O_EXCL ✓；EPERM 语义已兼容 | 代码不变，windows 单测覆盖 |
| 8 | 原生依赖 | `scripts/package-connector-app.mjs` 头注（better-sqlite3 含全平台 prebuilds） | darwin prebuilds | win32-x64 prebuilds（npm ci 下载） | windows CI 实证加载；失败回退本地编译（runner 有 VS 工具链） |
| 9 | 发布物路由 | `src/app.ts:804-808`（平台段=hub 机 process.platform） | hub 机自举自给 | hub 是 Mac 时，Windows 设备拿不到 Windows 包 | T5：分发路径三选一（D4） |
| 10 | 启动器 | `scripts/package-connector-app.mjs:183-211`（LAUNCHER=.command bash 脚本） | Finder 双击 → Terminal | 需 .cmd/.bat | windows LAUNCHER 分支：OtterConnector.cmd（同语义人话提示 + pause） |
| 11 | supervisor stop() | `src/frameworks/execution/hub-connector-supervisor.ts:112-131`（SIGTERM → 超时 SIGKILL） | 优雅链 | child.kill() = 硬杀 | stop() 平台分支：win32 先 IPC shutdown，宽限超时再硬杀 |

## 方案设计

### D1 平台适配层（新增 `src/connector/platform/`）

接口（伪签名，POSIX 语义为契约源）：

```
PlatformProcessOps {
  spawnDetached(argv, { cwd, env }) → { pid, groupId }
  killTree(groupId | pid): Promise<void>
  readProcessStart(pid): string | null      // 身份锚（防 pid 复用误杀）
  isPidAlive(pid): boolean
}
```

- `posix.ts`：现状搬运——detached spawn / `kill(-pgid, "SIGKILL")` / 既有 readProcessStart 实现。
- `win32.ts`：spawn（windowsHide）/ 树杀 taskkill /T /F（取舍见下）/ PowerShell `(Get-Process -Id).StartTime` 身份锚 / `kill(pid,0)` 存活探测。

消费点改造（四处）：

- **shell-action-executor**：执行底座经 adapter（S1 结论定形态）。
- **sqlite-action-ledger `recoverStaleProcessGroup`（win32 分支实装）**：pid + creation_time 身份核验 → `taskkill /PID x /T /F`；**同构移植 POSIX 既有自杀防护分支**（`sqlite-action-ledger.ts` recoverStaleProcessGroup 内 `pgid===process.pid → identity_mismatch`——identity 校验防复用误杀，自指防护防把回收器自身列为击杀目标，两者缺一不可）；`unsupported_platform` 分支退役。
- **main.ts ppid watch（三重判定可移植化）**：启动时捕获 `parentStart = readProcessStart(ppid)`，轮询条件 `ppid===1 ‖ !isPidAlive(ppid) ‖ (parentStart && readProcessStart(ppid) !== parentStart)`——父 pid 被复用时启动时间漂移即检出，闭合「复用 → 永不自退」残留缺口；parentStart 不可得（权限/接口缺失）时降级为双判定并如实报告。win32 侧 readProcessStart 为 PowerShell 调用（较重）：身份核验低频步进（每 N 次轮询一次），存活探测保持轻量——具体节奏实现 PR 定。**subreaper 披露**：Linux systemd 用户会话/容器内孤儿收养目标是 subreaper 而非 pid 1，`ppid===1` 臂不触发——三重判定使孤儿自退，属行为改善（macOS 主战场 launchd=pid1 行为不变）。
- **supervisor stop()（win32 先 IPC shutdown）**：宽限超时再硬杀；POSIX 路径保持 SIGTERM 链不变。

**S1（已实证，2026-12-01 windows runner 三轮）**：pi-durable 1.5.0 的 Windows 语义**源码级与实测双重确认**——killProcessTree 已有 win32 分支（taskkill /F /T，env/node.js:214-235，detached fire-and-forget）、shell 解析已搜 Git Bash 候选路径（:190-194，实测命中 C:\Program Files\Git\bin\bash.exe 5.3.15）、spawn 已带 windowsHide。探针 B1（基础 exec）/B2（树杀：marker 2→0，bash+node 孙进程全灭，cleanup+settle≈2s）全 PASS——**最坏情形（adapter 直采）不需要，shell 执行继续走 SDK env**。适配层收窄为：台账回收（killProcessGroup+win32 readProcessStart）、孤儿 watch 三重判定、supervisor IPC 停机、打包分支。

### D2 Windows CI job（ci.yml 新增 `windows-build`，windows-latest）

1. `npm ci` → `tsc` build → vitest（平台守卫：POSIX-only 用例 `describe.skipIf` 反向标注，win32-only 用例正向标注）。
2. `package-connector-app.mjs`（D3 windows 分支）→ staging 冒烟（内嵌 node.exe + 隔离 HOME，exit 2 usage 断言——与 mac 包同规）。
3. **协议级 e2e 五拍**（脚本语义参照 dclab 六项验证形态）：
   - 起本地 hub（127.0.0.1 随机端口 + 隔离 data dir）；
   - 配对码 → 打包产物 connector `--pair` → devices/online_sessions 落库断言；
   - shell.exec 真实 bash（runner 预装 Git for Windows——**留槽 S2 实证项**）→ hub/connector 双侧台账对账；
   - 崩溃恢复：taskkill /F connector → 亚秒 offline 断言 → 重启 → boot sweep 断言（被杀动作落 interrupted/unknown）；
   - IPC shutdown 优雅退出 → offline 帧 → 进程退出码断言。

### D3 打包扩展（scripts/package-connector-app.mjs）

- `LAUNCHER_WIN`：OtterConnector.cmd——`@echo off` + 缺文件人话提示 + `runtime\node.exe app\dist\connector\main.js` + `pause`。
- zip 工具平台分支：win 用 PowerShell Compress-Archive；sha256 清单同规。
- 产物 `otter-connector-windows-x64-<ver>.zip`（archLabel=process.arch）+ `.sha256`。
- 构建声明：deploy/build 面新增可运行分支，commit 带 `Modification-Class: mechanism-addition`（两层如实声明：运行时语义变化由实现 PR 特性文档单独评估）。

### D4 hub 分发路径（T5，三选一呈拍板 = U1）

| 选项 | 内容 | 代价 | 影响 |
|---|---|---|---|
| (a) GitHub Release 手动下载 | CI 产物挂 artifact → 合入后手动传 Release → Web 页给 Release 链接 | 每次发布手工两步；hub 零改动 | 最小闭环，可作为过渡 |
| (b) hub 多平台分发目录（**推荐**） | hub 侧 `dist/connector-app/<platform>/` 目录扫描 + 下载路由按平台分发 + Web 添加设备页双平台下载项；Windows zip 由部署脚本放入 | 中等改动（app.ts 路由 + web 页）；无手工发布步骤 | 设备端体验闭环：下载页按平台给包 |
| (c) 自动发布流水线 | tag → 全平台 CI 构建 → Release API 自动上传 → hub 拉取 | 大工程 | 非本刀，方向预留 |

推荐 (b)：理由按序——①设备端用户代价最低（下载页即得正确平台包，无需识别 Release 页）；②分发正确性由 hub 缺包 503 兜底（既有语义，fail-closed）；③为后续自更新（版本检查端点）铺同一路由面。(a) 的手工步骤会让「hub 一升级 Windows 包就过期」成为常态运维债。

### D5 凭据与额度

无新增凭据需求（windows-latest 在 GitHub Actions 免费额度内；无代码签名证书——SmartScreen 提示属真机欠账清单）。

## 影响范围

- 改：`src/connector/`（platform 适配层 + 注入点）、`src/frameworks/execution/ledger/sqlite-action-ledger.ts`、`src/frameworks/execution/hub-connector-supervisor.ts`、`scripts/package-connector-app.mjs`、`.github/workflows/ci.yml`；T5-b 时加 `src/app.ts` 下载路由 + Web 添加设备页。
- 不动：WSS 协议 v2、配对语义、dclab 验证基建、hub 崩溃恢复。
- POSIX 零回归是硬约束：全量 vitest + dclab lab V2/V6 复跑作回归闸。

## 风险与约束

- **R1** pi-durable SDK win32 语义未知（S1 spike 前置；接口已隔离，最坏走 adapter 直采）。
- **R2** better-sqlite3 win32 prebuilds 加载未实证（windows job 首个验证点；失败回退本地编译）。
- **R3** Git bash 在 windows runner 预装属公开文档（S2 实证）；真机上需装 Git for Windows（C4 已声明为前置）。
- **R4** Windows 路径形态（盘符根、大小写不敏感、反斜杠）——file executor 校验逻辑补 win32 测试；**长路径 260 上限**（MAX_PATH，file.write 深路径动作面；长路径启用与否属系统形态）；**文件锁语义差异**（append 目标被其他进程占用 → EBUSY/EPERM，动作回执须映射为诚实 failed 而非重试风暴；Windows 打开中的文件不可删除/改名——logger 保留策略在 win32 不得依赖 delete-while-open）。
- **R5** 无真机：SmartScreen/防火墙首启、杀软误报、OneDrive 重定向 USERPROFILE、Task Scheduler 自启、跨机真实网络（runner 是同机回环）、文件锁竞争与深路径动作面（R4 两项在 runner 浅路径无竞争下验不出）——**真机欠账清单**，第二台到位后按 dclab 六项形态补验。
- **R6** IPC shutdown 触及 mac 现有 --managed 链——POSIX 路径保持 SIGTERM 链不变（ipc 通道共存），回归由现有 supervisor 测试 + dclab V6 冒烟兜住。

## 不兼容更新

无。协议 v2 不动；mac 包结构不变（windows 为新增形态）；T5-b 路由为增量（缺包 503 语义保留）。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| bash 前置 | 要求 Git for Windows | PowerShell/cmd 语义映射；WSL | bash-face 协议语义零破坏；PS 映射是语义翻译黑洞（每条命令两种行为）；WSL 重且文件系统边界怪 |
| 树杀 | taskkill /T /F | Job Objects（原生 addon） | 零原生编译面；Job Object 隔离更强但引入 node-gyp 构建链——真机阶段再评估升级 |
| 优雅退出 | IPC shutdown 消息 | 命名事件 / 文件信号 / 本地 socket | Node ipc 通道现成、双向、与 spawn 原生集成；文件信号有竞态与清理债 |
| 孤儿判定 | 三重判定（ppid===1 ‖ 存活探测 ‖ 父进程身份锚） | 仅披露复用缺口为已知边界；Job Object breakaway 通知 | 复用缺口用既有 readProcessStart 身份锚机制闭合（corph 同款模式）——披露只把洞告诉人，锚把洞补上；「POSIX 行为不变」如实收窄为「macOS 主战场行为不变」（subreaper 环境为改善，已披露）；Job 通知需原生编译面，不为本刀引入 |
| conpty | 不做（管道） | node-pty + conpty | shell.exec 契约即非交互管道；pty 归未来交互终端项 |
| 方案先行 | 文档 PR 呈搭档过目 | 直接开工 | 搭档原话「成稿呈你过目再开工」；跨平台是方向性投入，方向权在搭档 |

### 机制识别检查点

逐项核对：新增配置字段——无；新增状态生命周期——无；新增定时任务——无；新增信号类型/消息格式——**是**（IPC shutdown 进程内控制消息，非 WSS 协议面）；新增持久化——无；新增决策分支——**是**（adapter 平台分支）；新增跨模块调用路径——**是**（platform adapter 引入三个消费点）。→ 净新增机制 → 四问 + 准入三问：

- ① 谁需要它：搭档的第二台 Windows 电脑（多入口补验硬前置）+ 未来任何 Windows 设备用户。
- ② 失败后果：Windows 设备无法上线 / 动作执行失败 / 崩溃后孤儿动作残留——搭档可直接感知。
- ③ 后续机制：双实现漂移（POSIX 改动漏 win32 分支）→ 以 windows CI job 全绿为机械兜底；check-connector-closure 扩展 win32 引用核查。
- ④ 退役条件：多平台战略取消（当前无此信号）；或未来统一执行运行时层吸收 adapter（届时 adapter 变为其内部实现细节）。

准入三问：① 决策者不变——平台选型、分发路径仍由搭档拍板（本方案即呈其过目）；② 机械校验绑定：windows CI job + closure 扩展为机械闸；SDK 语义为 spike 实证；分发选项语义判断标「半机械+异体审」；③ 深潜成本：方案锚点化（file:line）+ e2e 可复跑，把控链路完整。

## 未决问题（留槽，不猜满）

- ~~**U1** 分发路径三选一（D4）——呈搭档/大獭拍板~~ **已定稿（2026-12-01 搭档）：选 (b) hub 多平台目录**——搭档原话「这个不就是非常明确的先打开 web、然后下载执行机程序啊（也就是b）」；Web 下载/配对路径本就是已验证产品流程，按其愿景延伸。
- **U2** 搭档 Windows 机版本/架构/能否装 Git for Windows——真机到位时确认（本方案假设 Win10/11 x64——**假设，未确认**；windows-latest runner 已实证 Git Bash 5.3.15 在场——S2 结论）。
- **U3** pi-durable SDK win32 实测——S1 spike（实现 PR 首个任务）。
- **U4** 第二台电脑与 hub 的网络拓扑（局域网直达/公网/中继）——多入口阶段定。

## S1/S2 spike 结论（2026-12-01，windows-latest runner 实录）

| 项 | 结论 | 证据（CI job windows-connector，run 46599161157） |
|---|---|---|
| S2 | windows-latest 预装 Git Bash 5.3.15（C:\Program Files\Git\bin\bash.exe），可执行 | PASS probe-shell-present / probe-shell-exec |
| S1-exec | SDK NodeExecutionEnv 在 Windows 正常解析 shell 并执行 bash -c 链 | PASS probe-exec-basic（exit=0） |
| S1-tree | cleanup 树杀完整：bash + node 孙进程全灭（marker 2→0，cleanup+settle≈2s） | PASS probe-tree-kill（首轮探针自匹配 bug 修正后取证） |
| S1-identity | PowerShell StartTime.Ticks 双读一致、纯数字——win32 readProcessStart 数据源可用 | PASS probe-identity-ticks |
| S1-ppid | kill(ppid, 0) 存活探测语义可用（孤儿 watch 第二臂） | PASS probe-ppid-alive |

探针工程教训（两轮实录，供后续 CI 探针引以为鉴）：①Win32_Process 命令行清点会命中查询进程自身（其命令行含 marker 字符串）——查询必须排除自身（$PID）；②CIM 冷启动可挂——spawnSync 必须带超时；③异步段必须带看门狗（首轮 cleanup 挂死致未设防的 top-level await 拖死探针，轻量探针前置才保住已得结论）。

## 实现进展（随实现推进更新）

- **平台语义层已落地**：process-identity.ts 平台化（readProcessStart 双实现 + killProcessGroup 状态对齐 signaled/process_not_found/signal_failed）+ orphan-watch 三重判定 + supervisor IPC 优雅停机 + 台账 win32 unsupported_platform 分支退役；本域 176 例全绿（POSIX 零回归 + win32 分支注入式单测，macOS 上可测 win32 路径）。
- **适配层落点调整（设计面记录）**：平台操作落 `src/frameworks/execution/process-identity.ts` 而非方案原拟的 `src/connector/platform/`——分层约束：台账在 frameworks/execution 域不能反向依赖 connector，两个消费点（台账回收/孤儿 watch）共用同一实现，connector 正向引入方向不变。落点属 L1 自治（方向与 D1 语义一致）。
- **D3 打包已落地**（commit d3dcf803a）：OtterConnector.cmd 启动器（CRLF）+ 内嵌 node.exe 平台后缀 + 冒烟 HOME+USERPROFILE 双覆（Windows os.homedir() 先读 USERPROFILE，单写 HOME 隔离不住——与 supervisor 同规）+ zip 平台分支（PowerShell Compress-Archive）。真 runner 出包：`otter-connector-windows-x64-0.1.0.zip` sha256 `d44fc8a0adaa3666…`（CI run 46603081945 windows job）；mac 路径零回归本机实证。
- **D2 windows 验证形态（落地时简化并如实记录）**：协议级验证复用既有四套 in-process e2e（execution/shell/file/ws-gateway——双端 harness 无 bash 宿主依赖，shell-e2e 走真 SDK spawn 即平台面验证）纳入 windows job vitest 步骤；「打包产物 --pair 对真 hub 的五拍」属产品形态全链，runner 上无法驱动对话动作（无 LLM）且跨机网络/真实配对属真机形态——划入多入口补验阶段的真机欠账清单（与 R5 同清单），不在 CI 伪造。
- **T5-b 下载路由已落地**（U1=b 定稿执行）：ConnectorOnboardingController 增多平台清单（appArtifacts，boot 时扫 release 目录 otter-connector-*.zip，扫描失败降级为 hub 自有平台单包）+ downloadApp 按 ?platform= 路由（白名单外 400 / 白名单内缺包 503 fail-closed，与既有缺包同码）+ GET /api/connector/download/app/platforms manifest；web 添加设备页按 manifest 渲染「下载 macOS 版 / 下载 Windows 版」（manifest 不可得回落单按钮兜底）。controller 11 例 + web 面板 9 例全绿。

## 验证

- **V-a** POSIX 零回归：全量 vitest 绿 + dclab lab V2/V6 复跑绿。
- **V-a2** 孤儿 watch 三分支单测（假时钟 + 假 readProcessStart）：父死自退、pid 复用（身份漂移触发自退）、parentStart 不可得降级双判定。
- **V-b** windows job：build / test / package / smoke 四步全绿。
- **V-c** windows e2e 五拍全绿（D2 第 3 条所列）。
- **V-d** 发布物核对：zip + sha256 + 内嵌 node 版本一致断言。
- 实现阶段的逐项实测证据由实现 PR 特性文档承接（对照本档 T1-T5）。

## 改动范围（实现 PR 预估）

| 文件 | 操作 | 说明 |
|---|---|---|
| `src/connector/platform/`（新目录） | 新增 | posix.ts / win32.ts / index.ts（契约类型） |
| `src/connector/shell-action-executor.ts` | 修改 | 执行底座经 adapter（S1 结论定形态） |
| `src/connector/main.ts` | 修改 | ppid watch 三重判定（含父进程身份锚）；IPC shutdown handler |
| `src/frameworks/execution/ledger/sqlite-action-ledger.ts` | 修改 | win32 回收分支实装（退役 unsupported_platform） |
| `src/frameworks/execution/hub-connector-supervisor.ts` | 修改 | stop() 平台分支（win32 先 IPC） |
| `scripts/package-connector-app.mjs` | 修改 | windows launcher/zip/冒烟分支 |
| `.github/workflows/ci.yml` | 修改 | windows-build job（含 e2e 五拍） |
| `src/app.ts` + `web/` | 修改（仅 T5-b） | 多平台下载路由 + 设备页 |
| `tests/` | 新增/修改 | adapter 单测、ledger win32 用例、平台守卫标注 |
