---
id: F20261202dpbch
title: 统一升级依赖版本（2026-12-02 批次）
doc_type: feature

summary: |
  承接 2026-11-26 批次（旧批 PR 2043）顺延决策，统一处理 2026-12-02 Dependabot 新开的 8 个信号 PR
  中的 5 个、补齐旧批次顺延清单里 Dependabot 已无信号的三包，并把 @earendil-works 家族
  1.6.1 → 1.7.0 一并升级（家族整族 + overrides + 卫星包 pin 同步）。共 11 个包。

change_type: feature-update
tags: [deps, dependencies, upgrade, dependabot]
modules:
  - package.json
  - package-lock.json
  - packages/connector/package.json
capability_test: "n/a: 纯依赖版本升级（A 类），无 LLM 参与行为"
created_in_conversation: 3241317b-99d6-4d78-9248-ff208a7461bc
created_at: 2026-12-02

intent:
  problem: "旧批 2043 被搭档裁决顺延（原话「依赖升级这个，你顺延到下特性编号的日期」）；同期 Dependabot 新开 8 个信号 PR，旧批 lockfile 已落后，需按下一个特性编号日期重建一批"
  expected_effect: "低耦合依赖与 @earendil-works 家族统一升到 Dependabot 目标版本并通过全量验证；旧批顺延清单中的三包不因无信号而静默丢失"
---

## 背景

- 2026-11-26 批次（F20261126depup / PR 2043）于 2026-12-02 被搭档裁决**顺延**到下一个特性编号日期，未合入。
- 同日 11:25 Dependabot 新开 8 个信号 PR；同日 15:31 PR 2096 已把 @earendil-works 家族从 1.5.0 升到 1.6.1，Dependabot 相应把家族目标版本刷新为 1.7.0。
- 旧批顺延清单中的 `hono` / `@hono/node-server` / `croner` 在新信号里**没有对应 Dependabot PR**，若只按「Dependabot 覆盖的包」建批会静默丢失，故本批显式纳入。
- 搭档 2026-12-02 追问「为啥不升级 pi」后，把家族 1.7.0 纳入本批并实测验证（见「pi 家族升级决策」节）。

## 范围

| 包 | from → to | 类型 | 来源 |
|---|---|---|---|
| eslint | ^10.14.0 → ^10.16.0 | minor | Dependabot 信号 2085 |
| vitest | ^5.1.0 → ^5.1.2 | patch | Dependabot 信号 2086 |
| typescript-eslint | ^8.72.1 → ^8.74.0 | minor | Dependabot 信号 2088 |
| sharp | ^0.35.5 → ^0.35.6 | patch | Dependabot 信号 2089 |
| @types/node | ^26.6.6 → ^26.6.11 | patch | Dependabot 信号 2092 |
| hono | ^4.13.18 → ^4.13.23 | patch | 旧批顺延清单（无新信号） |
| @hono/node-server | ^2.1.7 → ^2.1.11 | patch | 旧批顺延清单（无新信号） |
| croner | ^11.0.0 → ^11.0.1 | patch | 旧批顺延清单（无新信号） |
| @earendil-works/chord | 1.6.1 → 1.7.0 | minor | Dependabot 信号 2090 |
| @earendil-works/pi-durable | 1.6.1 → 1.7.0 | minor | Dependabot 信号 2087 |
| @earendil-works/pi-mcp | 1.6.1 → 1.7.0 | minor | Dependabot 信号 2091 |

家族其余成员同步 1.7.0：`pi-ai` / `pi-coding-agent` 为直接依赖；`pi-agent-core` / `pi-codemode` / `pi-mcp` / `pi-tui` 由 overrides 钉版本；`pi-schema` / `pi-telemetry` 是 chord / pi-durable 的传递依赖（不在 overrides 清单内）。`packages/connector` 的 pi-durable / chord pin 同步 1.7.0（设备侧独立安装，与 hub 运行时对齐，沿用 F20261202pbump 的处理口径）。

**未纳入**：`extensions/colink-agent-app` 的 pi-mcp devDep（独立 lock、vendor 自带、与 hub 运行时无共享代码路径），留待该扩展统一升级。

## pi 家族升级决策（1.7.0）

初版曾以「同日刚合 1.6.1、缺变更面信息」为由暂缓，搭档质疑后改为实测验证，结论是**可以升**：

1. **onSpawn 面**：1.7.0 上游 `pi-durable` 的 `env/index.d.ts` / `env/node.js` 确实不含 `onSpawn`——但本仓 1.6.1 的同名能力同样来自 `patch-package`（`patches/@earendil-works+pi-durable+1.5.0.patch`），实测该补丁可应用到 1.7.0（patch-package 提示版本名不匹配，但 hunk 应用成功，`onSpawn` 声明与调用点均恢复），`check-sdk-patch` 四项面校验通过。
2. **tsc 面**：F20261202pbump 记录的「1.7.0 在 durable-mcp 的 `McpServerConfig` 类型面报错」本次**未复现**——`npm run build`（含主 tsc、connector tsconfig、connector closure）在 1.7.0 下全通过。该记录的时效性存疑，以本次实测为准。
3. **行为面**：全量 `npm test` 559 文件 / 7242 用例全绿（见验证节）。

风险仍如实保留：家族 minor 升级涉及 SDK 运行时行为面，测试与 e2e 是主要防线，合入后建议主服务重启冒烟。

## 实现

- 改 `package.json` / `package-lock.json` / `packages/connector/package.json`，本仓源码零改动。

### SDK 侧行为面变化（1.7.0 changelog，如实披露）

1. **Breaking**：移除安装 telemetry 上报、`SettingsManager.getEnableInstallTelemetry()/setEnableInstallTelemetry()` 与 `PI_TELEMETRY` 环境变量。
2. **provider 默认模型更换**：cloudflare-workers-ai / cloudflare-ai-gateway 默认改 `@cf/zai-org/glm-5.3`；ant-ling 换 `Ling-3.1-flash`；Qwen Token Plan 的 `qwen4-max-preview` → `qwen4-max`。
3. **行为修复（会改变 LLM 交互结果）**：GitHub Copilot 的 prompt cache 在切换 thinking level / tools 时保留；`!!` 命令不再计入上下文估算（不再触发过早 compaction）；Bedrock Kimi 不再把历史 reasoning 回传。

**本仓影响评估（实测核过，非推断）**：`getEnableInstallTelemetry` / `setEnableInstallTelemetry` / `PI_TELEMETRY` 在 src / scripts / config / extensions 全仓零引用；`config.yaml` 未配置 cloudflare / ant-ling / qwen 任一 provider；1.6.1 移除的 `showCacheMissNotices` 亦零引用。故上述 Breaking 面对本仓无作用点；但「行为面有变化」是事实，不以「无 LLM 行为改动」表述。
- 普通依赖逐包 `npm install <pkg>@<target>`，保持既有 caret 写法；家族按精确版本 + overrides 同步，不做全量 `npm update`。
- 工作区注意：fresh worktree 里 `npm install` 不会自动执行 `patch-package`（npm allow-scripts 门拦 postinstall），需手工 `npx patch-package`，否则 `npm run build` 在 check-sdk-patch 阶段即失败（本次现场实证，1.6.1 与 1.7.0 均适用）。

## 验证

- `npm run build`：PASS（check-sdk-patch / tsc / tsc-alias / connector closure / connector+app 打包，pi 家族 1.7.0 下实测）
- `npm run lint`：PASS（eslint 0 error，exit 0）
- `npm test`：PASS —— **559 文件 / 7242 测试全绿**（1.7.0 下实测，2m32s）
- `npm run lint:docs`：PASS（1170 docs OK，仅存量 warnings）
- 实装版本核验：eslint 10.16.0、vitest 5.1.2、typescript-eslint 8.74.0、sharp 0.35.6、@types/node 26.6.11、hono 4.13.23、@hono/node-server 2.1.11、croner 11.0.1、chord / pi-durable / pi-mcp / pi-ai / pi-coding-agent 1.7.0
- 环境注记：`npm test` 退出段有 `libc++abi: mutex lock failed` native crash，属既有环境问题（F20261125expot 记录「基线复跑同样崩溃：pre-existing」），非本批引入。

## 验证断言

- 断言：本批合入后 30 天内，上述 11 个包的实装版本回落到升级前版本、或构建/测试因本次升级失败的样本数 > 0 = 问题仍在（升级未兑现或引入回归）
- 检查方式：`git show <merge commit>:package.json` 核对版本；`node -p "require('./node_modules/<pkg>/package.json').version"` 核对实装；CI 失败记录按 head 归属筛查
- 到期：2027-01-01

## 风险与回滚

- 风险：eslint / typescript-eslint 次版本带来规则与传递依赖变化（全量 lint + 7242 测试已过）；@earendil-works 家族 minor 升级**确实改变 LLM 行为面**（见「SDK 侧行为面变化」：telemetry 移除、三个 provider 默认模型更换、prompt cache / compaction / reasoning 回传行为调整）——本仓对这些面零引用、未配置相关 provider，实测 build + 7242 用例 + e2e 通过；缓解措施是合入后主服务重启冒烟并观察 reasoning/compaction 相关日志。
- 回滚：revert 合入后的 squash commit，恢复旧 `package.json` / `package-lock.json` / `packages/connector/package.json` 并 `npm ci`；无源码、数据或外部状态迁移。

## Links

- 前序批次（顺延未合入）：PR 2043 / F20261126depup
- 家族前序升级：F20261202pbump（1.5.0 → 1.6.1）
- Dependabot 信号：2085 / 2086 / 2088 / 2089 / 2092 / 2087 / 2090 / 2091（本批全覆盖，关闭并入）
- 搭档裁决：2026-12-02「依赖升级这个，你顺延到下特性编号的日期」→ 本批为顺延落点；同日追问「为啥不升级 pi」→ 家族 1.7.0 纳入本批
