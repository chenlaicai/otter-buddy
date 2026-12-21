---
id: F20261221mpxna
title: 原生 macOS 海獭支持 Pixso OAuth
summary: 保留原 Hub 和会话数据，复用外置 connector，以独立 macOS 执行账号隔开 Pixso 凭证。
change_type: feature
created_at: 2026-12-21
created_in_conversation: 372e2764-b274-4b16-bee9-973ea68acfdf
capability_test: 'n/a: 无模型策略变更，OAuth 回环和文件权限校验由无 LLM 测试覆盖。'
intent:
  problem: 已合入的 Pixso OAuth 只能在 Docker 隔离部署开启，搭档现有原生 Mac 不应被要求迁入 Docker。
  expected_effect: 管理员用独立的低权限执行器账号给原生 Hub 启用共享 Pixso 授权，不更改现有服务入口和会话库。
  verify_by:
    type: behavior_check
---

## 实现与边界

复用 `F20261221mpxso` 的 SDK、登录命令、SQLite 和工具发现。macOS 仅在原 Hub 以 `external` 运行，显式指定不同且非管理员的执行账号、且 Hub 独占凭证目录通过本机验证时启用。launchd 模板由部署管理员代入相同账号，将 connector 放在独立系统身份下；默认不修改原配置。现有 Hub 入口、会话目录及原有会话仍保留；指定旧设备身份的会话须重新选择执行器。实际安装见 `deploy/launchd/README.md`。Linux 保持原私有卷验证；未开启隔离的部署默认不读取共享授权。

## 取舍

仅去掉 Docker 检查或用 `--workspace-root` 无法隔离文件权限。不同 Unix UID 与私有目录是原生边界；新检查拒绝同 UID、管理员账号及可绕开模式位的文件 ACL。修订在 WebSocket upgrade 最前面验证 Unix 套接字上的内核 `getpeereid(2)`；相同 UID 和 TCP 路径无法成为此 Hub 的接单执行器，配对仍然独立必检。仅此原生模式关闭所有 TCP 接单，包括远端设备。Hub 调用 Node 24 的 libuv fd，绑定缺失时拒绝启动，fd 不可用时拒绝升级；不读取自报 UID。其他同账号进程以及其他实例仍由部署管理员管理。

**机制准入三问**：授权与部署决定仍归管理员和凭证持有人；启动机械验证有效账号和目录，接单时由内核验证实际连接身份；工作区 ACL 是部署验收，并由独立检视核查；保留原 Hub、已有 OAuth 和原路径便于从部署配置追到鉴权边界，无第二套登录。

## 验收与回退

本地 macOS：`plutil -lint deploy/launchd/ai.otter-buddy.pixso-executor.plist`、TypeScript 构建、定向 ESLint 通过；`vitest run tests/frameworks/agent/mcp-oauth-native.test.ts tests/frameworks/agent/mcp-oauth.test.ts` 36 项通过（5 项原生路径校验、31 项模拟 OAuth）。未创建系统账号、未安装 daemon、未更改主实例、未授权真实 Pixso。部署后须验证新 UID 下的真实 connector 可访问工作区、不能读无秘密的 Hub 哨兵，再由管理员在 Pixso 授权并列工具。回退顺序：先清空本地授权，后撤原生可选开关并按既有模式启动；无需修改会话库。

第二轮定向测试：编译 N-API 绑定，真实 Unix socket 匹配内核 UID、不同 UID 不匹配、TCP 一律不匹配；原生权限与 peer 测试共 6 项通过。本机无免密跨用户权限，因此未以部署专用账号运行 connector 哨兵验收。未修改运行实例。
