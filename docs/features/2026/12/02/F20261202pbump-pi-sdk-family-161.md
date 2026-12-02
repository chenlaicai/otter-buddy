---
id: F20261202pbump
title: pi SDK 家族升级 1.5.0 → 1.6.1 解锁 codex gpt-6.2-sol
doc_type: feature

summary: |
  升级 @earendil-works 全家桶 1.5.0 → 1.6.1，修复主服务启动即崩。
  根因：config.yaml 配置了 codex 模型 gpt-6.2-sol，但 pi-ai 1.5.0 的 openai-codex 模型目录只到 gpt-6.1-sol，getModel 返回空抛错导致进程退出。
  机制：整族同步升 1.6.1（含 gpt-6.2-sol 目录），check-sdk-patch 版本断言改为与根 package.json 联动。

change_type: fix
tags: [llm, sdk, deps]
modules:
  - package.json
  - scripts/check-sdk-patch.mjs
  - src/frameworks/agent/durable-session.ts
capability_test: "n/a: 依赖版本升级（A 类），无 LLM 参与行为"
intent:
  problem: "主服务启动即崩：config 的 codex 模型 gpt-6.2-sol 不在 pi-ai 1.5.0 的 codex 模型目录，initModels 抛错退出"
  expected_effect: "主服务用 gpt-6.2-sol 配置可正常启动，模型池初始化成功"
  verify_by:
    type: behavior_check
---

# F20261202pbump: pi SDK 家族升级 1.5.0 → 1.6.1 解锁 codex gpt-6.2-sol

## 背景与需求

### 问题描述

2026-12-02 主服务启动失败：`LLM model not found: alias=codex, provider=openai-codex, model=gpt-6.2-sol`，进程在 model 初始化阶段退出。

### 根因分析

F20261202codxs（#2093）接入 openai-codex 内置 provider。内置 provider 的模型 lookup 走 SDK 静态目录 `openai-codex.json`，**不走 loadCustomProvider 的未知模型注入路径**（该路径仅在配置 apiBaseUrl/apiKey 时触发）。pi-ai 1.5.0 的 codex 目录最新只到 `gpt-6.1-sol`，而 config.yaml 配置了 `gpt-6.2-sol`（SDK 发布后再出的新模型），`models.getModel()` 返回 undefined，models-factory 抛错，启动中止。

### 数据实锤

- 崩溃日志（data/logs/otter-buddy.log）：`model_init_failed ... provider=openai-codex, model=gpt-6.2-sol`，stack 指向 models-factory initModelPool
- pi-ai@1.5.0 `dist/providers/data/openai-codex.json`：最新 id 为 `gpt-6.1-sol` / `gpt-6.1-terra`
- pi-ai@1.6.1 同文件：新增 `gpt-6.2-sol` / `gpt-6.2-astra`（1.7.0 亦含，但带破坏性变更，见下）

## 方案设计

### 技术方案

1. 全家桶 1.5.0 → **1.6.1**（不直接上 1.7.0，经独立检视实测核正的论据：1.7.0 的 pi-durable `env/index.d.ts` 恰好删除 `onSpawn` 声明且 node.js 调用点同步消失——check-sdk-patch 四项面校验必炸、ShellActionExecutor 集成断裂；且 1.7.0 实测 tsc 在 durable-mcp 的 `McpServerConfig` 类型面报错，来源类型面未细查。chord index.d.ts 在 1.6.1↔1.7.0 逐字节相同——index 重构实际发生在 1.5.0→1.6.x，本 PR 已吸收；pi-mcp dist 两版整体相同）
2. chord 1.6.1 把 `WatchHandle` 从 index 挪到 `./watch` 子路径导出，改一处 import（API 语义逐行比对一致）
3. `scripts/check-sdk-patch.mjs` 的 pi-durable 版本断言从硬编码 `1.5.0` 改为读根 `package.json` 的 dependencies——1.6.1 的四项面校验（Harness / createCodingTools / onSpawn 声明 / node.js 调用点）全部依旧成立，硬编码版本号是每次升级的假障碍
4. 卫星包处置（首轮检视发现 2）：`packages/connector` 的 pi-durable/chord pin 同步 1.6.1（设备侧独立安装，应与 hub 运行时对齐）；`extensions/colink-agent-app` 的 pi-mcp devDep（独立 lock、vendor 自带、与 hub 运行时无共享代码路径）不在本次范围，留待统一升级

### 目标

- T1: 主服务用现有 config.yaml（codex/gpt-6.2-sol）正常启动
- T2: 全量测试不回归

### 成功标准

- `initModels` 对 codex 条目解析出 `gpt-6.2-sol` 模型对象
- `npm test` 全绿、`npx tsc --noEmit` 干净

## 验收标准

### 验收场景

| 编号 | 需求 | 复现步骤 | 预期结果 |
|------|------|---------|----------|
| AT-1 | gpt-6.2-sol 可解析 | 用 codex 条目调 initModels | 返回 model.id=gpt-6.2-sol |
| AT-2 | 无回归 | npm run build && npm test | 构建通过、全部测试绿 |
| AT-3 | 主服务启动 | 主目录升级后重启 | 不再 model_init_failed |

### 能力测试映射

| 验收场景 | 能力测试文件 |
|---------|-------------|
| AT-1~3 | n/a（A 类依赖升级，单测 + 冒烟脚本覆盖） |

## 实现细节

### 改动范围

| 文件 | 操作 | 说明 |
|------|------|------|
| package.json / package-lock.json | 修改 | earendil 全家桶（含 overrides）1.5.0 → 1.6.1 |
| packages/connector/package.json | 修改 | pi-durable/chord pin 1.5.0 → 1.6.1（设备侧与 hub 对齐，首轮检视发现 2 处置） |
| src/frameworks/agent/durable-session.ts | 修改 | WatchHandle import 改为 `@earendil-works/chord/watch` 子路径 |
| src/frameworks/agent/pi-session-factory.ts | 修改 | 2 处注释版本号 1.5.0 → 1.6.1（首轮检视发现 3 处置） |
| src/connector/shell-action-executor.ts | 修改 | 2 处注释版本号 1.5.0 → 1.6.1（同上） |
| scripts/check-sdk-patch.mjs | 修改 | 版本断言联动根 package.json，消除升级假障碍 |

## 验收结果

### 测试结果

- AT-1 ✅ 冒烟：`initModels` 返回 `gpt-6.2-sol openai-codex`（input=["text","image"]）
- AT-2 ✅ `tsc --noEmit` 干净；`npm test` 559 文件 / 7237 用例全绿
- AT-3 待主目录合入后重启验证

### 证据判定

| 需求 | 证据状态 | 判定 |
|------|---------|------|
| 模型可解析 | 证明完成（冒烟输出） | ✅ |
| 无回归 | 证明完成（7237 绿） | ✅ |
| 启动恢复 | 待合入后实测 | ❓ |

## 对抗审视记录

首轮（检视獭-2096，head e779e87）结论「需要修改（轻量）」，三发现及处置：

1. **「不上 1.7.0」论据失实（2/3 条）**——实测：chord index.d.ts 在 1.6.1↔1.7.0 逐字节相同（重构发生在 1.5→1.6.x）；pi-mcp dist 两版整体相同；仅 `onSpawn` 移除属实（1.6.1→1.7.0 env/index.d.ts 恰删一行）。处置：本文「技术方案」论据已核正，保留真实理由（onSpawn 移除 + durable-mcp 类型面实测报错）。
2. **卫星包残留 1.5.0 pin**——`packages/connector`（pi-durable/chord）已同步 1.6.1；`extensions/colink-agent-app`（pi-mcp devDep，独立 lock + vendor）声明出范围，理由写入「技术方案」第 4 条。
3. **src 注释版本号陈旧 4 处**——pi-session-factory ×2、shell-action-executor ×2，已全部改 1.6.1。

独立核验通过项：deps/overrides/lock 全 1.6.1、chord watch.d.ts 子路径导出、WatchHandle 接口两版逐行一致、check-sdk-patch 联动逻辑、pi-durable 四项面校验、gpt-6.2-sol 目录在场、tsc 独立复跑干净。

## 设计决策

- **选 1.6.1 而非 1.7.0**：目标是以最小破坏恢复启动；1.7.0 实测的破坏面（onSpawn 移除、McpServerConfig 类型报错）需要独立适配工作，不应和止血混在一起。
- **check-sdk-patch 版本联动**：硬编码版本号在每次升级时必然误报，改为读 package.json 保持「面校验」本意。
