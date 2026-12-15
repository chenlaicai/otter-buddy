---
id: F20261216clpin
title: 对齐 CoLink 扩展独立测试的 MCP 客户端版本
doc_type: feature
summary: |
  主仓已使用 pi-mcp 1.10.0，CoLink 扩展独立安装仍以 1.5.0 运行 MCP 合同测试。
  将扩展的测试依赖与独立锁文件对齐至 1.10.0，不更改扩展运行时、SDK 或部署。
change_type: fix
tags: [colink, mcp, dependencies]
modules:
  - extensions/colink-agent-app/package.json
  - extensions/colink-agent-app/package-lock.json
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
created_at: 2026-12-16
intent:
  problem: "CoLink 扩展的独立安装锁定 pi-mcp 1.5.0，使 MCP 合同测试仍使用旧客户端，而主仓使用 1.10.0。"
  expected_effect: "在符合扩展引擎要求的 Node 下，独立 npm ci 后从扩展自己的 node_modules 解析到 pi-mcp 1.10.0，原有 68 项扩展测试全部通过。"
  verify_by:
    type: behavior_check
---

# 对齐 CoLink 扩展独立测试的 MCP 客户端版本

## 背景与范围

#2099 已有主仓和连接器升级（#2100 与 #2202）；扩展的 `test/colink-tools.test.mjs` 直接导入 MCP 测试客户端（`@earendil-works/pi-mcp`），但扩展有自己独立的 `package.json` 和 `package-lock.json`，不会继承主仓的 pin。

只将扩展的 `devDependencies` 精确 pin 到 `1.10.0`，独立锁文件新增它要求的 `pi-schema@1.10.0`、升级它要求的 `cross-spawn@7.1.2`。不改现有测试、扩展 SDK、运行时依赖、根锁或配置。

## Acceptance Test

1. 在 `extensions/colink-agent-app` 内，用 Node `>=24.15.0` 执行 `npm ci --engine-strict`，而非在仓库根安装后借用根依赖。
2. 在扩展目录中执行以下命令。两行分别应为 `1.10.0` 和扩展自身 `node_modules/@earendil-works/pi-mcp/dist/index.js` 的文件 URL，而不是仓库根安装的副本。

   ```sh
   node --input-type=module -e 'import {readFileSync} from "node:fs"; console.log(JSON.parse(readFileSync("node_modules/@earendil-works/pi-mcp/package.json", "utf8")).version); console.log(import.meta.resolve("@earendil-works/pi-mcp"));'
   ```

3. 在同一目录运行 `npm test`；预期 68 项全过，包含现有离线测试与使用本地回环的 MCP 合同测试。

## 验证与边界

macOS x64、Node `24.15.0`、npm `11.17.0`：变更前后独立 `npm ci --engine-strict` 均成功，解析路径均在扩展自己的 `node_modules` 下，版本从 `1.5.0` 变为 `1.10.0`，原有测试前后均为 68/68。未启动真实 CoLink 扩展或连接真实平台。根仓 CI 不替代扩展独立安装验证。

主要残余风险是本地单平台无法覆盖不同系统上的包安装差异。回滚用 PR 的 squash commit revert，同时还原扩展 manifest 与锁文件即可；无服务部署或数据迁移步骤。
