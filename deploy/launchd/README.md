# otter-buddy 部署契约（launchd 单实例门闩）

## 背景

PR #1783（pi-durable 迁移）按搭档定调删除了会话文件锁（proper-lockfile）：
**会话单主人 = 运行环境责任，海獭系统不做锁**（#1791 契约条目）。

删除后防护矩阵重排：

| 防护层 | 责任方 | 机制 |
|---|---|---|
| 单实例（同数据域只有一个驱动进程） | **部署层（本配置）** | launchd Label 单实例保证 |
| 数据完整性 | 存储层（免费） | SQLite busy_timeout + WAL + pi-durable commit 一致性校验 |
| 进程内互斥 | 海獭系统 | SimpleLockManager（既有） |

## 设计边界（搭档 2026-11-06 定调，勿改）

- launchd **只做单实例门闩**，不做生命周期管理：
  - ❌ 无 RunAtLoad（开机不自启）
  - ❌ 无 KeepAlive（进程死不自动拉起）
  - ✅ 服务启停完全由用户手动控制
- 多环境 = 多数据域 = 多 Label：主服务 `ai.otter-buddy.main`、alpha `ai.otter-buddy.alpha`，互不隶属
- **配置就绪前勿对同一数据域双开进程**（两个不同数据域的进程共存是合法的，如 main + alpha）

## 文件

- `ai.otter-buddy.main.plist`——主服务（3000）
- `ai.otter-buddy.alpha.plist`——alpha 测试环境（3001，worktree 数据域）

## 安装（主服务为例）

```bash
cp deploy/launchd/ai.otter-buddy.main.plist ~/Library/LaunchAgents/
kill <现有 nohup 进程 PID>    # 先停手动进程，防双开
launchctl load ~/Library/LaunchAgents/ai.otter-buddy.main.plist
```

## 日常操作

```bash
launchctl kickstart gui/$(id -u)/ai.otter-buddy.main    # 启动
launchctl kill TERM gui/$(id -u)/ai.otter-buddy.main    # 停止（不会被拉起）
launchctl list | grep otter-buddy                        # 状态
```

双开验证：服务已运行时再 `kickstart`，launchd 不会创建第二个实例（同 Label 唯一性）。

## 迁移前状态

主服务此前为 nohup 手动启动（无进程管理器）。本配置落地即完成「部署前置项」
（PR #1783 特性文档「单主人与部署前置」节所述）。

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
