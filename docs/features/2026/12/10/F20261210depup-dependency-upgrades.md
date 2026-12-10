---
id: F20261210depup
title: 统一升级依赖版本（2026-12-10 批次）
doc_type: feature

summary: |
  定时任务「依赖升级自动化」于 2026-12-10 触发，Dependabot 当日有 10 个开放信号 PR
  （#2143–#2152）。全部关闭并入本批：低耦合依赖 5 包（croner / playwright / ws /
  @larksuiteoapi/node-sdk / tsc-alias）与 @earendil-works 家族 1.7.0 → 1.8.0（chord /
  pi-ai / pi-coding-agent / pi-durable / pi-mcp + overrides 同步）。
  家族 1.8.0 引入 `FileSystem.flushDir` 强制接口与会话库 schema 迁移，本批同步补齐
  hub/connector 文件动作链的 `file.flushDir`，并用生产会话库副本验证迁移。

change_type: feature-update
tags: [deps, dependencies, upgrade, dependabot]
modules:
  - package.json
  - package-lock.json
  - packages/connector/package.json
  - patches/@earendil-works+pi-durable+1.8.0.patch
  - src/frameworks/execution/remote-execution-env.ts
  - src/connector/file-action-executor.ts
  - src/connector/action-dispatcher.ts
  - src/usecases/ports/execution-machine.ts
capability_test: "n/a: 依赖版本升级 + 上游接口适配，无 LLM 参与行为"
created_in_conversation: 3241317b-99d6-4d78-9248-ff208a7461bc
created_at: 2026-12-10

intent:
  problem: "Dependabot 12-09 新开 10 个依赖升级 PR（家族 pi 1.8.0 与 5 个低耦合包），若逐条合入会形成版本碎片；家族 1.8.0 还带来 FileSystem.flushDir 强制接口与会话库 schema 迁移，需要统一按研发流程一批验证"
  expected_effect: "10 个 Dependabot 信号全部关闭并入统一 PR；升级后构建/全量测试/真启动冒烟通过；生产会话库副本迁移到 schema v3 且数据行数与完整性不变"
  verify_by:
    type: behavior_check
---

## 背景

- 定时任务「依赖升级自动化」（2026-08-25 PR #419 决策：只处理 Dependabot 信号，不主动 `npm update`）于 2026-12-10 01:00 触发。
- `gh pr list --author "dependabot[bot]"` 显示 10 个开放信号 PR：#2143–#2152，均为 2026-12-09 03:23–03:25 创建。
- 上一批（F20261202dpbch / PR 2100）已把家族升到 1.7.0；Dependabot 随后把家族目标版本刷新为 1.8.0 (2026-12-03 发布)。

## 范围

| 包 | from → to | 类型 | 来源 |
|---|---|---|---|
| croner | ^11.0.1 → ^11.1.0 | minor | 信号 #2152 |
| playwright | 1.65.0 → 1.65.2 | patch | 信号 #2151 |
| @earendil-works/pi-mcp | 1.7.0 → 1.8.0 | minor | 信号 #2150 |
| ws | ^8.21.0 → ^8.23.1 | minor | 信号 #2149 |
| @earendil-works/pi-ai | 1.7.0 → 1.8.0 | minor | 信号 #2148 |
| @earendil-works/pi-durable | 1.7.0 → 1.8.0 | minor | 信号 #2147 |
| @larksuiteoapi/node-sdk | ^1.76.0 → ^1.77.0 | minor | 信号 #2146 |
| @earendil-works/pi-coding-agent | 1.7.0 → 1.8.0 | minor | 信号 #2145 |
| tsc-alias | ^1.9.10 → ^1.9.12 | patch | 信号 #2144 |
| @earendil-works/chord | 1.7.0 → 1.8.0 | minor | 信号 #2143 |

家族整族同步 1.8.0：`pi-agent-core` / `pi-codemode` / `pi-mcp` / `pi-tui` 由 overrides 钉版本；`pi-schema` / `pi-telemetry` 是 chord / pi-durable 的传递依赖（不在 overrides 里）。`packages/connector` 的 `pi-durable` / `chord` / `ws` pin 同步（设备侧独立安装，与 hub 运行时对齐，沿用前两批口径）。

**未纳入**：`extensions/colink-agent-app`（独立 lock + vendor，pin pi-mcp 1.5.0，无 Dependabot 信号），留待该扩展自行升级。

## 上游破坏面与本仓适配

### 1. pi-durable 1.8.0：`FileSystem` 新增必填 `flushDir(path, context)`

上游 changelog 原文：`FileSystem` has a required `flushDir(path, context)`；`JsonlStorage` 在 `fsync: true` 且文件系统是 pi-env 的 `RemoteExecutionEnv` 时，需要 daemon 有 `flushDir`，否则打开时报 `not_supported`。

本仓的 `RemoteExecutionEnv` 是跨机文件面（hub → connector 设备），实现 `ExecutionEnv/FileSystem`，因此在 `npm run build` 的 tsc 阶段直接报错（`Property 'flushDir' is missing`，同时导致两处测试类型断言失效）。按既有 `file.*` 动作族模式补齐四层：

| 层 | 文件 | 变更 |
|---|---|---|
| 动作类型表 | `src/usecases/ports/execution-machine.ts` | 新增 `"file.flushDir": { input: FilePathInput; result: void }` |
| connector 白名单 | `src/connector/action-dispatcher.ts` | 加入 `"file.flushDir"` |
| connector 执行器 | `src/connector/file-action-executor.ts` | 分发到 `env.flushDir(path, BACKGROUND_CONTEXT)` |
| hub 远程环境 | `src/frameworks/execution/remote-execution-env.ts` | 新增 `flushDir()`，走 `file.flushDir` 动作（路径跨机映射与错误还原复用 `fileCall`） |

对应测试：connector 执行器路径测试补 flushDir 正/负门（目录成功且不入账；文件路径 `not_directory`）；远程环境回环测试补 `flushDir("d")` 成功与 `flushDir("d/f.txt")` → `not_directory`。

### 2. pi-durable 1.8.0：会话库 schema 迁移

Indexed strings（task kind / submission request ID / document kind & key）从 JSON 字符串字面量改为纯文本存储：`SqliteStorage` 迁移到 schema v3，`StoreStorage` 迁到 tasks/submissions v2，并在每次打开时重写 `chord_documents` 里旧版本编码的文档地址（每个副本自迁移）。本仓 durable session 直接使用 `openNodeSqliteStorage`，所以**生产会话库重启后会跑迁移**——已用生产库副本验证（见验证节）。

### 3. pi-coding-agent 1.8.0：`getShellConfig()` Windows 传输改环境变量

Breaking：Windows Git Bash 的 shell 命令改由 `SHELL_COMMAND_ENV_VAR` 传递（bash argv 里只剩 runner，命令文本进环境变量）。**引用级 grep 不足以判定作用面**：本仓 `grep getShellConfig` 零引用成立，但 `scripts/spike-win32-sdk.mjs` 的树杀探针正是通过 `NodeExecutionEnv.exec` 在 Windows 上跑，并依赖「命令文本出现在 shell 命令行」来清点进程——传输改环境变量后这条取证失效。CI 实证（2026-12-10）：`windows-connector` 首跑红、复跑仍红，`probe-tree-kill` 报 `marker 未检出（before=0）`，其余 exec/identity/ppid 探针全过。

根因反过来在探针自身：孙进程脚本用 `process.argv[1]`（脚本路径）与 marker 比较，每次 `exit(2)`，树从来没真正长出来；1.7.0 上的 PASS 靠 shell 自身命令行含命令文本（含 marker）计数假绿。修复：marker 改比 `argv[2]`，清点改取 pid 并要求存在 `pid !== shellPid` 的孙进程，收尾 `rmSync` 容错 EBUSY（失败路径不再 crash 盖掉结论）。生产面复查：`src/` 无 `CommandLine` / `Win32_Process` 依赖，`onSpawn` 消费方 `src/connector/shell-action-executor.ts:155` 只取 pid，与传输方式无关——「生产无作用点」的结论不变，但依据从「grep 零引用」改为行为面复查。

其余 breaking（`SessionManager.open` 默认目录语义、`openrouter-images` 重命名为 `openrouter-chat-images`）同样在仓内零引用。

### 4. chord 1.8.0：ticks 取代 flags/grantable、链接协议 v4

上游为**同版本两端**的设计变更（hosts of version 3 are refused at their hello）——本仓 hub 与 connector 同批升级，二者皆为新协议；跨版本设备（旧 connector 二进制）与新 hub 的配对需重新配对/升级，属设备侧运维口径，已写入风险节。`self.ordered` / `listOf` / 缓存表等新能力本仓未使用。tsc 通过说明无被删导出（`grantable` / `flags`）的引用。

### 5. onSpawn 补丁重生成

本仓对 `pi-durable` 的 `onSpawn` 能力来自 patch-package。1.8.0 中 `dist/env/node.js` 的 spawn 段有调整，旧 `patches/@earendil-works+pi-durable+1.5.0.patch` 无法应用（patch-package 报 conflict）。本次手工在新版 dist 上恢复同一语义（`ShellExecOptions.onSpawn?` 声明 + spawn 成功后回调，回调抛错走 `failCallback`），生成 `patches/@earendil-works+pi-durable+1.8.0.patch` 并删除旧的 1.5.0 补丁；`scripts/check-sdk-patch.mjs` 四项面校验在新补丁下通过。

## 设计取舍

- **机制识别检查点判定**：未命中——本批不新增自选机制、不改默认路径语义；`file.flushDir` 是上游 1.8.0 强制接口的本仓补齐（缺它连 build 都过不去），按既有 `file.*` 动作族形状落地，属既有机制语义内修（`narrow-fix`），不涉净新增机制。故不填机制预算四问。
- **为何不逐条合 Dependabot PR**：本仓口径（任务定义 + 2026-08-25 PR #419 决策）是关闭信号、建统一批；逐条合入会让 lockfile 反复重排且家族包必须整族同步。
- **flushDir 走远端动作 vs 只在本机实现**：`RemoteExecutionEnv` 是 hub 侧对象，实际文件系统在 connector 设备侧；不在 hub 侧伪造 fsync（那会给出假的持久化承诺），必须过 `file.flushDir` 动作落到设备侧 `NodeExecutionEnv.flushDir`。
- **最简实现检查**：flushDir 复用既有 `fileCall` 路径映射与错误还原，未引入新抽象、未新增依赖、未加并行入口；无更简实现可替代。

## 验证

- `npm run build`：PASS（check-sdk-patch 在 1.8.0 + 新补丁下通过；主 tsc、tsc-alias、connector closure、connector/app 打包全部通过）
- `npm run lint`：PASS（`npm test` 的 pretest 阶段 eslint exit 0）
- `npm test`：PASS —— **588 文件 / 7591 通过 / 1 skipped**（154s）
  - 首次跑有 4 个失败（`tests/game/game-harness-tools.test.ts` ×3、`tests/web-mahjong/page-visual.test.ts` ×1），原因是 playwright 1.65.2 需要 `chromium_headless_shell-1255` 而本机缓存只有 1234（环境侧缺浏览器，非代码回归）；`npx playwright install chromium` 后两个文件分别 5/5、7/7 通过，随后全量复跑全绿。CI 用 `npx playwright install --with-deps chromium` 安装对应版本。
- `npm run lint:docs`：PASS
- `npm run lint:intent`：PASS
- **生产会话库副本迁移验证**（pi-durable 1.8.0 真库迁移）：
  - 取 `data/durable-sessions/` 三个真实会话库副本，用 `openNodeSqliteStorage` 打开后关闭
  - `2d459a15-…`：`durable_schema` **2 → 3**，tasks 38 → 38，`pragma integrity_check` = ok
  - `004b595b-…`：tasks 1244 / documents 5 / entries 1252 迁移前后不变，integrity ok
  - `005523b7-…`：tasks 1161 / documents 5 / entries 1208 迁移前后不变，integrity ok
- **真启动冒烟**：`cd <worktree> && bash scripts/alpha.sh start` → 监听 `http://localhost:3116`；日志出现 `connector device online`（`protocolVersion: 2`）；全日志 `grep -iE "SqliteError|uncaught|fatal"` 零命中；随后 `alpha.sh stop` 干净退出。
- **CI `windows-connector` 探针**（2026-12-10）：升级后首跑 `probe-tree-kill` 红（`before=0`），根因是探针自身 argv 下标错误 + 旧计数法在 1.7.0 上的假绿（详见第 3 节）；修复后复跑 PASS——`before=[9200] descendants=[9200] shellPid=1840`，cleanup 后 `→0`、shell gone，`SPIKE-RESULT: ALL PASS`（run 48439376825 / job 148786642356）。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 版本落地 | `node -p "require('./package.json').dependencies['@earendil-works/pi-coding-agent']"` | `1.8.0` |
| 补丁生效 | `node scripts/check-sdk-patch.mjs` | exit 0，输出 `durable public runtime verified …@1.8.0` |
| 跨机 flushDir | `npx vitest run tests/frameworks/execution/remote-execution-env.test.ts tests/connector/file-action-executor.test.ts` | 全绿（含 flushDir 正/负门） |
| 旧补丁不残留 | `ls patches/` | 只有 `@earendil-works+pi-durable+1.8.0.patch` |

## 验证断言

- 断言：本批合入后 30 天内，若 `package.json` 家族版本回落到 1.7.0、或 `check-sdk-patch` 在 CI 失败、或生产会话库打开报 `SqliteError` = 问题仍在
- 检查方式：`git show <merge commit>:package.json` 核对家族版本；CI `build` job 的 check-sdk-patch 步骤；服务日志 `grep SqliteError`
- 到期：2027-01-09

## 风险与回滚

- **风险①（家族 minor）**：chord 1.8.0 链接协议升到 v4，旧版本 peer 在 hello 会被拒——hub 与 connector 需同批升级；已配对设备使用旧 connector 二进制时需重新配对/更新 device 包（本仓 `npm run build` 产出新 connector tarball/zip）。
- **风险②（会话库迁移）**：schema v3 迁移不可逆（数据重写）。已在三个生产会话库副本上验证行数与完整性；仍建议合入后先重启一个低风险实例观察。
- **风险③（pi-coding-agent 行为面）**：OpenRouter 图片 API 命名 breaking 仓内零引用；Windows Git Bash 命令传输的 breaking **命中了 CI 探针**（`scripts/spike-win32-sdk.mjs` 靠 shell argv 取证），已按 pid 级断言修复；生产侧无命令行取证依赖；MCP 新增 2026-07-28 协议版本（本仓未显式配置 `protocol`，走既有 initialize 路径）。
- **回滚**：revert 合入后的 squash commit，恢复 `package.json` / `package-lock.json` / `packages/connector/package.json` / patches 并 `npm ci`。注意：已迁移到 v3 的会话库不能随代码回滚而降版——旧版代码打开 v3 库需评估（上游只在 1.8.0 写 v3），回滚前应先备份 `data/durable-sessions/`。

## Links

- 定时任务：依赖升级自动化（2026-12-10 触发）
- 前序批次：F20261202dpbch / PR 2100（1.6.1 → 1.7.0）、F20261126depup / PR 2043（顺延未合入）
- Dependabot 信号：#2143 #2144 #2145 #2146 #2147 #2148 #2149 #2150 #2151 #2152（全部关闭并入）
- 决策依据：2026-08-25 PR #419 关闭评论——本任务只处理 Dependabot 信号，不主动 `npm update`
