---
id: F20261216nocol
title: 移除海獭侧 CoLink 专用适配
summary: |
  海獭不再维护面向 CoLink 的专用扩展。移除包、部署接线和外部项目扫描入口；
  保留通用外部会话、MCP、连接器及海獭中枢部署。现网遗留另行处理。
change_type: feature-update
tags: [colink, deployment, lifecycle]
modules:
  - deploy/ecs/deploy.sh
  - scripts/service-lifecycle-sweep.sh
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
created_at: 2026-12-16
capability_test: "n/a: 删除专用适配和部署接线，不改变 LLM 行为；由隔离进程和现有合同测试覆盖。"
intent:
  problem: "海獭已不再对接 CoLink，但代码仍携带专用扩展，标准部署仍安装并启用它，进程扫描还会选择外部项目。"
  expected_effect: "部署命令只安装和重启 otter-buddy 并验证 /api/ping；默认和显式扫描只选择海獭，旧 CoLink 项目名被拒绝。"
  verify_by:
    type: behavior_check
---

# 移除海獭侧 CoLink 专用适配

退役的是海獭仓库内的专用适配，不是外部系统，也不是通用外部会话能力。删整套而不是关功能：仅加开关仍会留下独立包、旧 SDK、发布步骤和未来重启适配的入口。无兼容路由、数据迁移或自动停服动作。

- 删除 `extensions/colink-agent-app/` 源、专用测试、独立依赖、配置样例与 vendored SDK。根 `pi-mcp` 及共享依赖不变。
- ECS 只发布 `otter-buddy`：保留权限预检、打包和传输、配置导入、依赖闭包、unit 校验、重启及 `/api/ping`。`nginx-otter.conf` 除旧说明外不变，包括 `/connector-ws`。配置示例只更改标题，`external:` 段及默认值保留。
- 生命周期扫描默认和显式选择均只扫描海獭，拒绝旧外部项目名；保留本仓孤儿判据和原有清理机制。历史 F/R、已被本变更取代的跨项目生命周期设计（原文保留）、通用合同用例中的合成标签及原有历史注释不作产品接线。

## Acceptance Test

1. `git ls-files extensions/colink-agent-app` 无输出；按专用包名、端口、环境变量前缀和发布常量扫描追踪树，活跃配置、发布、启动路径无命中。
2. 运行 `npm test -- tests/deploy/ecs-deploy-otter-only.test.ts tests/scripts/service-lifecycle-sweep.test.ts`：stub 记录发布命令而不执行，验证只有海獭 unit 重启且 `/api/ping` 保留；临时目录覆盖默认扫描、显式扫描和旧项目拒绝，不读宿主进程，也不传 `--kill`。
3. 复跑既有 ECS、外部会话与身份、MCP、启动和连接器合同；`npm run check`、intent 和文档字段面检查通过。不要把 fixture 验证视为现网退役或部署验证。

## 待另授权核实的现网遗留（非实时盘点）

| 类别 | 旧配置指向的对象 | 边界 |
| --- | --- | --- |
| 进程与发布产物 | `colink-agent-app.service`、`/opt/colink-agent-app` 及旧 `.bak-*`，HTTP `31130`、专用 MCP `31131` | 查 unit、实例和旧文件是否仍在；本 PR 不停用也不删文件 |
| 入口与注册 | 独立 App vhost、旧回调 URL、外部平台 App/事件注册 | 旧站点不会随中枢配置更新自动撤除；不动海獭 vhost、连接器反代或证书 |
| 凭据和状态 | `/etc/colink-agent-app.env`、专用凭据与 `/var/lib/colink-agent-app/state.enc`，以及备份 | 查归属、共享凭据调用方和保留要求，不读取密钥、不轮换、不删数据 |

旧适配若仍运行，合入或部署本补丁不会主动关闭它。若必须退回仓代码，单独 revert 本 PR 的 squash 提交；这会恢复旧打包和发布行为，不应因此自动部署、恢复注册或操作数据。

## 门禁与机制准入

- 决策者不变：搭档决定退役；仓规仍决定哪些产物可改。能力测试棘轮只入账 `F20261118clkid`、`F20261118clkpt` 两条旧测试指针（81→83），历史快照不改。夹具加一条警告必须在 84/83 失败。
- 用守卫而非自觉：现役 ECS 手册只准正文；两份准确列名的退役 README 只准真实 Git D。逐提交检查仍执行，重加、修改、改名进出、未登记删除与非法字段均拒绝。没有选择通配符、全局忽略删除、恢复占位旧测试或跳验证；这些办法会扩权或掩盖事实。
- 降低深潜成本：派生源明确列出两份路径，测试覆盖真实 Git 操作和中间提交，PR 留正负例证据。授权语义另由独立对抗审视及重对抗复核确认。本次仅补齐删除状态，不把它扩展到其他仓或类型。
- 门禁回滚伴随整份 PR 回滚，恢复原阈值和允许集。不要单独回滚阈值而仍删除旧测试，也不要自动恢复、发布旧适配。
