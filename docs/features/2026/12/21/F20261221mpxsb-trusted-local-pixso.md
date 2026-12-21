---
id: F20261221mpxsb
title: 受信任的原生 Mac 海獭共用一份 Pixso 授权
summary: 保留现有 Mac 账号与受管执行器，使用已实现的 OAuth，让这一套海獭一次浏览器授权后共用 Pixso。
change_type: feature
created_at: 2026-12-21
created_in_conversation: 372e2764-b274-4b16-bee9-973ea68acfdf
capability_test: 'n/a: 在无模型集成测试中验证共享授权与路由。'
intent:
  problem: 原生 Mac 接入要求额外系统账号，阻碍本机统一使用 Pixso。
  expected_effect: 已有原生 Mac 海獭保留执行器、入口和会话，授权一次即供普通对话共用。
  verify_by:
    type: behavior_check
---

## 使用

在**信任同一 Mac 系统账号下所有进程**的个人原生部署中，给现有 Hub 设置 `OTTER_PIXSO_TRUSTED_LOCAL=1`，保持默认 `managed` 执行模式，按原方式加载配置。原 `sessionDir/mcp.json` 加入 `{"mcpServers":{"pixso-oauth-mcp":{"url":"https://pixso.cn/mcp"}}}`。在相同部署目录和账号下，从私有终端执行 `OTTER_PIXSO_TRUSTED_LOCAL=1 npm run mcp:login -- pixso-oauth-mcp`，由账号持有人在浏览器授权；同样的环境中运行 `npm run mcp:list -- pixso-oauth-mcp` 核对工具名。其他会话目录用 `--session-dir`，与 Hub 一致。然后在这套海獭的新会话中使用，不用每房间或每执行机再授权。

## 信任边界

本机共用被定义成一个信任域，不保证凭证对同 UID 的程序隔离；同账号的通用文件/命令工具、旧 stdio 与其他同账号程序拥有该账号已有的文件权限。不要在多人或不可信执行环境使用本模式；那类部署保留 #2248/#2251 的隔离选项。未显式开启时行为不变。本模式只允许全局原样 Pixso 条目读写授权；工作区条目、其它服务器、read-only 路由和公网受限会话不会经 MCP 路由拿到共享授权。保留 HTTPS 固定目的地、反重定向、既有 SQLite 权限和退出语义。删除或覆盖本地授权不会撤回已发出的请求或提供方授予的权限。

## 取舍与证据

不是新平台或新隔离机制：复用既有管理员 CLI、SDK、凭证库和工具桥。只新增原生个人部署的显式信任模型，不扩展到其他服务。操作授权仍由管理员/账号持有人决定；路由、目标与模式冲突是机械校验，同 UID 的部署信任由本机管理员负责；本文件给出完整配置和回退步骤。

定向测试用合成凭证和 stub fetch 验证两个会话读取同一授权，工作区和旁路目标不获得授权，受限外部会话不加载全局条目。另跑既有回环 HTTPS/原生权限回归。没有联系真实 Pixso、改运行实例或读取真实凭证。回退：用相同环境先 `npm run mcp:logout -- pixso-oauth-mcp`，再移除环境开关和条目；无需换账号或迁移会话库。
