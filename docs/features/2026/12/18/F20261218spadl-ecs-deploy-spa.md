---
id: F20261218spadl
title: ECS 发布成功必须包含 SPA 可用
summary: 正式 ECS 发布显式从前端 npm lock 安装并重建 SPA，传输前校验本次产物；重启后以真实回环 HTTP 验证 API、首页及 JS 入口。
doc_type: feature
change_type: bugfix
created_at: 2026-12-18
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
tags: [deployment, ecs, spa]
modules: [deploy/ecs/deploy.sh, deploy/ecs/check-spa.mjs, deploy/ecs/README.md]
intent:
  problem: ECS 发布只构建中枢且只探测 API 存活，首页或静态 JS 缺失时仍可能报成功。
  expected_effect: 产物缺失时不上传；API 正常而首页或入口 JS 不可用，发布也不报成功。
  verify_by:
    type: behavior_check
---

## 根因与边界

12 月 17 日的发布恢复记录 `b96df5f2`：补建前端后首页和静态 JS 恢复。基线 `e8ca5b31` 的正式入口 `deploy/ecs/deploy.sh` 只跑中枢 `npm run build`；`web/package.json` 才提供 Vite 构建。旧脚本打包时未检查 `web/dist`，重启后 `/api/ping` 通过即可退出。问题和修复范围见 #2237。

1. 保留只读 preflight；本地中枢构建后，按 `web/package-lock.json` 用 `npm ci --include=dev` 安装 SPA 构建依赖。清空旧 `web/dist`，只校验当次 build 的 `index.html` 和该页引用的同源 `/assets/*.js` 模块。缺失、空或 ESM 语法非法的产物不会进入 tar/SSH 换装。按完整生成页的封闭结构验收本地 HTML，要求模块是 `head` 的直接子节点而非惰性内容；从 `index.html` 与 JS 的完整本地字节生成两个 SHA-256 和受限入口路径，校验后作为单个固定格式参数传到远端；远端不使用自己的文件生成期望。
2. 保留原 API 探活，在同一重试轮次加远端回环首页和模块资源 GET；要求实际 200、正确响应类型，API 的 JSON 必须严格为 `ok === true`；首页和模块的完整响应正文必须分别匹配本地 SHA-256，入口请求路径取自本地预期而非远端页面。两端用当前 Node 的 `--input-type=module --check` 只解析、不执行；远端固定使用 `/opt/node24/bin/node`。按生成页的 `#root` 和 Vite 模块入口判定，不把任意 200 当 SPA；资源只允许预期同源路径，不跟随重定向。保留 45 次、两秒间隔，限制不在约 90 秒启动窗后发起新探活轮次；三个 HTTP 请求共享 3.5 秒预算，单次语法检查另有 2 秒上限。
3. 不改目标主机、Nginx、systemd、灰度或 connector 发布、不引入自动回滚。这是 `127.0.0.1:3000` 检验，不代表公网 Nginx/TLS 可达，也不执行浏览器 JS 或逐个校验懒加载分块。

## 验收、影响与回滚

- 隔离夹具用 stub npm/tar/SSH；只执行实际的探活循环，临时回环端口运行 HTTP fixture。不连接远端，不执行 sudo/restart。
- 启动前拦：lock 安装或构建失败，构建未生成任何新产物但存在旧 dist，空首页或缺模块。成功时确实把当次产物交给上传管道。
- 启动后拦：API 200 而首页 404/任意 200、非法外部 URL；模块 404、返回 SPA fallback、伪标 JS 的 HTML 或 302；另测 API 302/错误 JSON 字段/HTML、两端语法错误、仍可用的旧路径、同路径旧字节和非法指纹；本地仅有 `<template>` 惰性入口、远端把入口包进 `<template>` 但 JS 未变、以及仅改变首页空白，均不能报成功。成功 fixture 的 JS 含顶层抛错，确认检查不执行代码。既有 preflight 和 SSH 字符串转义测试继续约束原链路。
- 影响：正式发布首次构建需能从现有 npm registry 或缓存拿到锁定依赖；非预期 Vite 输出或 HTTP 类型失败时不声明发布成功。部署端消费者仍走原始脚本和服务单元。
- 如果构建或本地产物校验失败，远端只发生只读 preflight；如果重启后探活失败，远端可能已经换装，按 `deploy/ecs/README.md` 的回退节人工恢复。未做生产发布。

`Modification-Class: narrow-fix`：在既有发布流程补构建和验收的缺口。共用一个零依赖检查脚本，不增服务、状态或外部探测目标。

### Linux CI 夹具兼容修正

预期与实际一致：失败发生在 mock helper 进入回环探活前，而不是生产探活逻辑拒绝响应。`229dd4ca` 同头的 CI jobs `154978120835`、`154978122102` 都报 `helper: 12: export: Illegal option -f`，各有 16 例失败。正式入口用 `sh` 调 helper；GitHub Ubuntu 的 `sh` 不支持夹具依赖的 Bash `export -f`，其 shebang 在显式 `sh` 调用下不生效。

用 CI 同版 Node `v22.24.0` 的 Debian Linux/dash 容器，修前复制原测试复现同一 stderr 和 16/24 失败。将夹具的单次重试和免等待改为临时 PATH 下的 `seq`、`sleep` stub，仍走原命令、真实回环、实际文件及所有请求/退出断言；Linux 和本机部署回归各 47 项通过。不改发布脚本、探活逻辑或 CI 配置。
