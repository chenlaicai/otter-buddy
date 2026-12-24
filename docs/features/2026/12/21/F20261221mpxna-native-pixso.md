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

复用 `F20261221mpxso` 的 SDK、登录命令、SQLite 和工具发现。macOS 仅在原 Hub 以 `external` 运行，显式指定不同且非管理员的执行账号、且 Hub 独占凭证目录通过本机验证时启用。launchd 模板由部署管理员代入相同账号，将 connector 放在独立系统身份下；默认不修改原配置。现有 Hub 入口、会话目录及原有会话仍保留；指定旧设备身份的会话须重新选择执行器。实际安装见下方「在现有 Mac 主服务启用 Pixso」。Linux 保持原私有卷验证；未开启隔离的部署默认不读取共享授权。

## 取舍

仅去掉 Docker 检查或用 `--workspace-root` 无法隔离文件权限。不同 Unix UID 与私有目录是原生边界；新检查拒绝同 UID、管理员账号及可绕开模式位的文件 ACL。修订在 WebSocket upgrade 最前面验证 Unix 套接字上的内核 `getpeereid(2)`；相同 UID 和 TCP 路径无法成为此 Hub 的接单执行器，配对仍然独立必检。仅此原生模式关闭所有 TCP 接单，包括远端设备。Hub 调用 Node 24 的 libuv fd，绑定缺失时拒绝启动，fd 不可用时拒绝升级；不读取自报 UID。其他同账号进程以及其他实例仍由部署管理员管理。

**机制准入三问**：授权与部署决定仍归管理员和凭证持有人；启动机械验证有效账号和目录，接单时由内核验证实际连接身份；工作区 ACL 是部署验收，并由独立检视核查；保留原 Hub、已有 OAuth 和原路径便于从部署配置追到鉴权边界，无第二套登录。

## 验收与回退

本地 macOS：`plutil -lint deploy/launchd/ai.otter-buddy.pixso-executor.plist`、TypeScript 构建、定向 ESLint 通过；`vitest run tests/frameworks/agent/mcp-oauth-native.test.ts tests/frameworks/agent/mcp-oauth.test.ts` 36 项通过（5 项原生路径校验、31 项模拟 OAuth）。未创建系统账号、未安装 daemon、未更改主实例、未授权真实 Pixso。部署后须验证新 UID 下的真实 connector 可访问工作区、不能读无秘密的 Hub 哨兵，再由管理员在 Pixso 授权并列工具。回退顺序：先清空本地授权，后撤原生可选开关并按既有模式启动；无需修改会话库。

第二轮定向测试：编译 N-API 绑定，真实 Unix socket 匹配内核 UID、不同 UID 不匹配、TCP 一律不匹配；原生权限与 peer 测试共 6 项通过。本机无免密跨用户权限，因此未以部署专用账号运行 connector 哨兵验收。未修改运行实例。

## 在现有 Mac 主服务启用 Pixso（可选）

不新建海獭实例，不移动原入口、配置、会话库或工作区。仍由原账号运行现有 Hub；仅把本机执行器改成一个独立、非管理员的 macOS 本地账号，沿用 connector 配对。要启用共享授权，部署管理员必须保证**所有可执行会话指令的设备**都不能以 Hub 身份在本机运行，也不能拿到其目录；不要只换 launchd Label 或工作目录。

1. 准备专用非管理员系统账号（不要复用搭档登录账号，不给 sudo、管理组、Hub 的 Keychain 或全磁盘权限）；把一致版本的 connector 发布包放在它可读、而它不可修改发布包的目录。配置其独立 HOME；仅授权执行器所需工作区。若要沿用存量文件，`@@WORKSPACE_ROOT@@` 指到原数据根以保持 `workspaces/<id>` 不变，**只**给予到该根的路径穿越及工作区子树访问，不给数据根、配置、数据库或其他目录的读取权限。不要递归改 Hub repo/data 的权限。
2. 用 `ai.otter-buddy.pixso-executor.plist` 渲染 `@@EXECUTOR_USER@@`、`@@EXECUTOR_HOME@@`、`@@NODE@@`、`@@CONNECTOR_ENTRY@@`（发布包的 connector 入口）、`@@HUB_URL@@`、`@@EXECUTOR_SOCKET@@` 和 `@@WORKSPACE_ROOT@@`；路径须为绝对路径，含 XML 特殊字符时须转义。用 `plutil -lint` 检查。先以该账号和相同 HOME 用一次性配对码按既有 connector CLI 配对（只在本地私有终端输入），退出手动 connector，再按 macOS 系统 LaunchDaemon 流程由管理员加载和启动此模板。它不自启、不自动重拉。Hub 原来的 LaunchAgent 与端口保持不变；执行器是新设备身份，原来定向旧执行设备的会话要改选新设备，不用搬会话库。
3. 在 Hub 发布目录做常规构建后运行 `bash scripts/build-mcp-peer-uid.sh`（Mac Command Line Tools、当前 Node 24 的 headers；重跑常规构建后要重新编译 可选原生绑定）。在 Hub 账号所有、无开放 ACL、各级祖先不可被外部账号改写的位置建一个 `0711` 专用 socket 目录；使用真实的短绝对路径，例如 `/Users/<hub>/.otter-peer/connector.sock`，确保执行账号可穿越这些目录；它与凭证库是**不同**目录。`@@EXECUTOR_SOCKET@@` 必须与下方 `OTTER_MCP_EXECUTOR_SOCKET` 完全相同。异常退出遗留 socket 时，确认 Hub 确已退出后再由管理员移除旧 socket 文件，不要删目录里的其他东西。以 Hub 账号在工作区和共享目录之外准备一个权限 `0700`、无 ACL 的凭证目录（例如 Hub 用户的 `~/.otter-pixso-vault`，用绝对真实路径）。停止或取消配对仍在本机以 Hub 身份运行的旧执行器，再给现有 Hub 进程设置以下环境后按原方式重启：

   ```text
   OTTER_HUB_CONNECTOR_MODE=external
   OTTER_MCP_OAUTH_ISOLATED=1
   OTTER_MCP_EXECUTOR_USER=<专用非管理员账号短名>
   OTTER_MCP_EXECUTOR_SOCKET=<Hub 创建的原生 Unix socket 绝对路径>
   OTTER_MCP_OAUTH_DIR=<Hub 独占的绝对实际目录>
   ```

   启动会拒绝当前账号、管理员组账号、符号链接路径、不安全目录层级和能覆盖模式位的 ACL。这个模式关闭普通 TCP 的 connector WebSocket 入口（远程执行设备也不能接单），只允许 Unix 套接字上由 macOS 内核确认的指定 UID；旧配对 token 不能取代该检查。Web/聊天和配对 HTTP 入口仍用原端口。仅使用 `external` 或改工作目录不会开 OAuth。该模式不在 Hub 内运行 stdio MCP 或加载工作区提供的 MCP；未开启它的部署没有此限制。
4. 原 `sessionDir/mcp.json` 添加 `{"mcpServers":{"pixso-oauth-mcp":{"url":"https://pixso.cn/mcp"}}}`。从与 Hub 相同工作目录、同账号和上述环境运行 `npm run mcp:login -- pixso-oauth-mcp`；非默认会话目录追加 `--session-dir <目录>`。由授权人在浏览器同意，再跑 `npm run mcp:list -- pixso-oauth-mcp`，之后新开会话即可。不把回调或凭证贴到聊天。退出时先 `npm run mcp:logout -- pixso-oauth-mcp`，再移除开关、按原启动方式恢复并按需停止独立执行器。

启用前的交付检查：用两个身份验证工作区可用、执行账号不能读 Hub 凭证目录，用模拟授权验证 Hub 列工具。未通过不要开启真实授权。上述流程不自动创建系统账号、不自动安装 daemon、不修改正在运行的任何实例。
