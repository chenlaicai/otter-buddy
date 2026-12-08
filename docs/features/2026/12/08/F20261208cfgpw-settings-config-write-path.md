---
id: F20261208cfgpw
title: 设置保存的默认模型写回与 --config 运行时路径同源
summary: SettingsController 注入的写默认模型函数此前固定写 <repoRoot>/config/config.yaml，与 `--config` 指向的外部配置文件脱节；deploy 形态下每次保存设置都 ENOENT 500（改名等字段一并失效）。修复把运行时解析出的配置路径绑定进写函数，读写同源。
change_type: bugfix
tags: [config, settings, deployment, regression]
modules: [src/frameworks/config-service.ts, src/bootstrap/controllers.ts, src/app.ts]
created_at: 2026-12-08
created_in_conversation: 6af46649-f93f-4c5b-a6d2-245a4ed33e9f
from: [F20260916fndv, F20260917alph]
intent:
  problem: "服务以 `--config <外部路径>` 启动时（ECS 灰度：`--config /etc/otter-buddy-gray/config.yaml`），PUT /api/settings 的默认模型写回仍固定指向仓库内 config/config.yaml；release 目录下没有 config/，于是保存设置（UI 必带 defaultModelAlias）整包 500，用户名等其它字段根本没执行到。"
  expected_effect: "写回落点等于运行时解析出的配置路径：`--config` 外部文件时写该文件；缺省时仍写仓库默认 config/config.yaml。设置保存不再 ENOENT 500，同请求里的用户名同时生效。"
  verify_by:
    type: behavior_check
---

# 设置保存的默认模型写回与 --config 运行时路径同源

## 问题

搭档 2026-12-08 08:14 报「设置里改名称提示保存失败」。排查结论：**所有**设置保存都会失败，不止改名。

生产证据（ECS 灰度，journal）：

| 时间 | requestId | 结果 |
|---|---|---|
| 08:12:51 | `126659c7-4790-4f69-9bb1-8c5b34e44364` | PUT /api/settings → 500 |
| 08:13:04 | `db2e2752-8aa6-4c57-bd7b-34a7aad87b1d` | PUT /api/settings → 500 |

两条错误的 message 一致：

```
ENOENT: no such file or directory, open
'/opt/otter-buddy-gray/releases/4533534cb804e55d3ff19eb41c87dfb24c5938da/config/config.yaml'
    at Module.readFileSync (node:fs:483:20)
    at SettingsController.updateDefaultModelInYaml [as writeDefaultModel] (…/dist/src/frameworks/config-service.js:35:34)
    at SettingsController.updateSettings (…/dist/src/interface-adapters/http/controllers/settings-controller.js:44:22)
```

## 根因

读路径与写路径不同源：

- **读**：`loadConfig(logger, configPath)` 支持 `--config`（`src/frameworks/config-service.ts` 的 `loadConfig`），灰度就是用 `--config /etc/otter-buddy-gray/config.yaml` 启动的，所以模型列表、端口等全部正确。
- **写**：`updateDefaultModelInYaml` 的 `configPath` 默认参数是模块常量 `CONFIG_PATH = path.resolve(getRepoRoot(), "config/config.yaml")`（`src/frameworks/config-service.ts`，写函数签名见同文件 `updateDefaultModelInYaml`）。而组合根 `src/bootstrap/controllers.ts` 把**裸函数**直接注入 SettingsController：`new SettingsController(..., updateDefaultModelInYaml)` ——运行时的 `--config` 路径从未参与绑定，写回永远落在 `<repoRoot>/config/config.yaml`。
- release 布局下 `<repoRoot>/config/` 不存在 → `readFileSync` ENOENT → 500。

为什么「改个名字」也会炸：`SettingsController.updateSettings` 先处理 `body.defaultModelAlias`（UI 提交设置时总会带上），写文件抛错后整个 try 进 catch，`body.userName` 的落库根本没执行到——用户看到的是「保存失败」，实际是前置的写回先炸。

## 修法

读写同源：把运行时解析出的配置路径显式绑定进写函数，三处改动。

1. `config-service.ts`：新增 `resolveConfigPath(configPath?: string)` ——显式路径优先（`path.resolve`），否则仓库默认 `CONFIG_PATH`。读写统一从这里取。写回同时保留原文件 mode（取不到时保守 `0600`）：临时文件默认 mode 受 umask 影响，`rename` 后会把含凭据的 `0600` 配置放宽成 `0644`。
2. `bootstrap/controllers.ts`：新增并导出 `createDefaultModelWriter(configPath?)`，闭包绑定 `resolveConfigPath` 结果；`ControllerDeps` 增加可选 `configPath` 字段；`initControllers` 用工厂结果注入 SettingsController，不再注入裸函数。
3. `app.ts`：`buildApp` 里 `const resolvedConfigPath = resolveConfigPath(options.configPath)`，同时用于 `loadConfig`、`ensureWeixinConfig` 与 `initControllers` 的依赖注入——三处配置路径来源收敛为一个变量。

行为差异只在「`--config` 指向仓库外路径」的部署形态：此前写回错位（ENOENT 或写到仓库副本），现在写回目标就是运行时配置文件。不传 `--config` 的形态行为不变（仍写 `<repoRoot>/config/config.yaml`）。

4. **部署契约同步**（只修代码不够——仓库声明的两种部署都把配置放在只读位置，路径对齐后仍会写失败）：
   - `deploy/ecs/otter-buddy.service`：`--config` 改指 `/var/lib/otter-buddy/config.yaml`（`ReadWritePaths` 已只开放该目录，无需放宽 `ProtectSystem=strict`）。
   - `deploy/ecs/deploy.sh`：每次部署 install 该 unit 到 `/etc/systemd/system/` + `daemon-reload`，并校验生效的 `ExecStart` 指向新配置路径——只换文件不换活动 unit 会出现「部署成功但设置仍 500」。
   - `deploy/ecs/deploy.sh`：首次部署把旧 `/etc/otter-buddy/config.yaml` 迁到新位置。
     - **落点确定性**：用 `mv -T` 强制把目标当普通文件（目标若是遗留目录则直接失败，而不是把文件挪进目录里），迁移后 `cmp -s` 比对源/目标内容，并要求最终落点是普通文件且非 symlink——避免「打印迁移成功、文件却不在预期位置」。
     - **权限边界**：root 的写/改名只作用在 root 控制的路径（`/var/lib/otter-buddy.config.import`），最后一步 `rename` 进服务可写目录——`rename` 替换目录项且不跟随 symlink，服务账号无法借目录内条目把 root 的写引向别处（避免 root 对服务可置换目录项做 `chown`/`chmod` 的经典提权面）。
     - 迁移是原子的（中断不会留下「半截普通文件」被下次误判已迁），旧文件留作备份；权限归位改为**以服务账号身份** `chmod 0600`（失败仅告警不阻断，避免服务账号制造部署 DoS），随后校验 `otter` 对配置**可读**、对**父目录与文件**均可写（write-to-temp + rename 要求父目录可写），不通过直接部署失败。
   - `deploy/ecs/README.md`：拓扑图与登录口令位置同步。
   - `deploy/docker/{Dockerfile,compose.yaml,lab-up.sh}`：配置从「单文件只读挂载 `/config/config.yaml`」改为「Lab 目录子目录挂载 `/lab-config/config.yaml`」——写回要在同目录建 `.tmp` 再 `rename`，单文件 `:ro` 既不能写、`rename` 也会 `EBUSY`。`lab-up.sh` 迁移旧布局文件并沿用原口令。
   - 兼容性：ECS 升级路径是「首次部署自动迁移」；Docker Lab 清场/重建是既有语义，旧 Lab 目录启动时自动搬迁配置。

## 设计取舍

- **机制识别检查点**：未命中（不新增机制、不改默认值语义、不替换既有保护，属既有 write 函数的路径绑定修正）→ `Modification-Class: narrow-fix`。
- **被否替代 A：把裸函数本身改成读全局变量**（`setRuntimeConfigPath()` 模块级 setter）。否掉理由：进程级可变状态要额外考虑「测试并行/多次 buildApp」的串扰（仓库里 `resetConfigForTests` 已是这类债），且组合根已能拿到路径，显式注入更省。代价是 `ControllerDeps` 多一个可选字段。
- **被否替代 B：只改部署**（把 release 的 `config/` 软链到可写目录）。否掉理由：那是临时止血，任何 `--config` 指向外部文件的部署（alpha 实例、灰度）都还会踩；根因在代码，必须在代码层修。部署侧本次已做临时处置（见下），PR 落地后应改为正规布局。
- **最简实现检查**：已过。无新增依赖、无新模块——一个 4 行解析函数 + 一个 10 行工厂，替代原「裸函数 + 写死路径」。

## 灰度实例（唯一非仓库部署形态，临时处置记录）

ECS 灰度（`otter-buddy-gray`）与仓库 `deploy/ecs` 模板同构，处置方式也一致：

- 配置从 `/etc/otter-buddy-gray/config.yaml` 迁到 `/var/lib/otter-buddy-gray/config.yaml`（该目录本就是 unit 唯一可写路径，未放宽 `ProtectSystem=strict`）。
- systemd drop-in `10-config-path.conf` 把 `--config` 指到新路径。
- release 目录下建 `config` → `/var/lib/otter-buddy-gray` 的目录软链；那是**修复合入前**给旧代码止血用的（旧代码写死 `<repoRoot>/config/config.yaml`）。部署本 PR 后软链不再被使用，可随下次发布清理——不清理也无害（写路径已改走 `--config`）。

## Verification

### 失败用例证据（bugfix）

新增回归测试 `tests/app/settings-config-path.test.ts`：用外部临时配置 `buildApp({ configPath })` 起全栈（真 sqlite + faux LLM），PUT /api/settings 切换默认模型。

**证据边界**（避免过度声称，审视 S2 采纳）：判别点是「传入的外部配置文件出现新 default」；repo 默认配置文件只做「未被创建/未被改写」快照断言（开发机通常已有该文件，它的存在与否不是产品行为）。测试传入的 `config` 是 `loadConfig(configPath)` 的同一份派生结果（仅 `embedding.workerPath` 为程序内注入的测试覆盖项），所以本测试证的是**写回落点绑定**这一环，不声称覆盖了 `buildApp` 的文件读取分支。

**修复前**（worktree 无 `config/config.yaml`，与 release 布局同形）：

```
FAIL  tests/app/settings-config-path.test.ts > buildApp --config：设置写回落点 > 切换默认模型写到 --config 指定的文件（而非 repo 默认路径）
AssertionError: expected 500 to be 200
PUT 失败 body: {"error":"ENOENT: no such file or directory, open '/Users/orca/ai/otter-buddy/.otter/worktrees/settings-config-path/config/config.yaml'"}
× 同日保存用户名与默认模型：两者都生效（不因写回失败整包 500）— AssertionError: expected 500 to be 200
```

**修复后**：

```
✓ tests/app/settings-config-path.test.ts (2 tests)
✓ tests/frameworks/config-service.test.ts (71 tests：resolveConfigPath 2 例 + 写回 mode 保留 2 例)
✓ tests/api/settings.test.ts (5 tests)
✓ tests/app/build-app.test.ts (11 tests)
npx tsc --noEmit → 无输出（通过）
npx eslint . → 无输出（exit 0）
node scripts/check-pr-anchor-discipline.mjs --base origin/main → 无发现
```

### 验收断言

断言逐条对应 `tests/app/settings-config-path.test.ts` 与 `tests/frameworks/config-service.test.ts` 里**真实存在**的断言（未执行的不进表）：

| 场景 | 操作 | 预期结果（对应断言） |
|---|---|---|
| 外部配置形态下切换默认模型 | `PUT /api/settings {"defaultModelAlias":"faux-b"}`（configPath 指向临时文件） | 200；临时配置文件出现 `default: faux-b`；repo 默认配置文件**未被创建或未被改写**（快照比对存在性+内容，不假设它不存在） |
| 同时校验权限不放宽 | 同上（目标文件起始 `0600`） | 目标文件写回后仍为 `0600` |
| 同请求带用户名字段 | `PUT /api/settings {"userName":"回归测试名","defaultModelAlias":"faux-a"}` | 200；响应 `userName` 与 `defaultModelAlias` 均为新值；临时配置文件出现 `default: faux-a` |
| 写回 mode 保留（单测） | `updateDefaultModelInYaml` 写回（原文件 `0600` / 原文件不存在两种情况） | 临时文件以原 mode（或保守 `0600`）写入并 `chmod`，`rename` 后不放宽 |
| 缺省形态不回归 | 不传 `--config` | `resolveConfigPath()` 返回 `<repoRoot>/config/config.yaml`（单测断言，与旧行为一致） |
| ECS 部署契约（脚本内校验，未在真机执行） | `deploy.sh` 执行 | 配置迁到 `/var/lib/otter-buddy/config.yaml`（root 写落在 root 控制路径，末端 `rename` 原子落位）、`otter` 对配置可读/对**父目录与文件**可写、unit 已 install + `daemon-reload` 且生效 `ExecStart` 的 **argv 段**精确指向 `--config /var/lib/otter-buddy/config.yaml`（不是子串命中）；任一不满足即部署失败 |
| 迁移落点确定性 | 目标路径预置为目录 / 迁移中断 | `mv -T` 直接失败（不把文件挪进目录）；`cmp -s` 内容一致；最终落点 `-f` 且非 symlink，否则部署失败 |
| 回退对称性（文档化步骤，未执行） | 按 `deploy/ecs/README.md` 回退段 | 先把 `/var/lib` 当前配置带回 `/etc` → 检出上一版跑 `deploy.sh` → **手工 install 该版 unit + `daemon-reload` + restart**（旧版脚本不装 unit）→ 核验 `ExecStart` 回 `/etc` 且 `cmp -s` 两处配置一致 |
| Docker Lab（未实跑） | `lab-up.sh` + `compose up` | 配置挂在 `/lab-config/config.yaml`（目录挂载，非单文件 `:ro`）；旧布局文件启动时自动搬迁 |

## 风险与回滚

- 风险：`ControllerDeps.configPath` 是可选项，未来新增调用方（另一个组合根）忘记传 → 回落仓库默认路径（与修复前同旧行为），不会更坏；`app.ts` 是唯一装配点，已显式传。
- 风险（部署迁移）：ECS 首次部署会迁移配置位置，`deploy.sh` 迁移失败即部署失败（fail-closed，不会留下半迁移实例）——修复方式是把 `/etc/otter-buddy/config.yaml` 补到目标位置后重跑。Docker Lab 旧目录启动时自动搬迁配置并沿用原口令。
- 风险（回退不对称）：unit 会被 deploy.sh 持续覆盖，只回退代码而不重跑脚本会留下「旧代码 + 新启动参数」。更麻烦的是**版本差异**：回退目标若早于「deploy.sh 自动装 unit」这个能力，那版脚本只 `restart`、不恢复 unit。回退步骤已写进 `deploy/ecs/README.md`：带回最新配置 → 重跑旧版脚本 → **手工 install 该版 unit + `daemon-reload` + restart** → 核验 `ExecStart` 与配置内容一致；并写明「核验能发现问题但修不了，别省第 3 步」。
- 风险（凭证权限）：历史 0644 配置由部署脚本以服务账号 `chmod 0600` 归位；若条目异常导致归位失败，只告警不阻断（可能留下 0644 既有文件，需人工检查）。
- 回滚：revert 本 PR 即回到原注入方式；灰度侧临时处置（软链/drop-in）与本 PR 正交，可单独保留或清理。部署契约回滚需把 `--config` 与挂载一起回退（只回退其一会出现「读旧位置写新位置」）。
