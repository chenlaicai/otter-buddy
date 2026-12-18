# ECS 部署 runbook（部署底座）

> 特性：F20261118cldep（#1868 阶段 6 三步切片之首）。
> 范围：把中枢以正式形态部署到阿里云 ECS（60.205.214.148）。
> **不含**：数据迁移与真实切换（migrate-* 脚本）、安全强化与演练。

## 目标拓扑

```
[本机] deploy.sh ──ssh 管道（.otter/deploy-keys/ecs-ssh.sh）──▶ /opt/otter-buddy（代码）
                            /var/lib/otter-buddy/config.yaml（配置——服务可写，设置页会写回）
                            /etc/otter-buddy.env（env 面：OTTER_EMBEDDING=off 等）
                            /var/lib/otter-buddy/data（数据物理根——6b 迁移 restore 目标；代码根 /opt/otter-buddy/data 为指向此处的 symlink，deploy.sh 创建）
[ECS]
  nginx(443, otter.60.205.214.148.sslip.io) ──▶ 127.0.0.1:3000
                                                  ├─ /            中枢 HTTP（web UI + API）
                                                  └─ /connector-ws connector WS（Bearer token 鉴权）
  otter-buddy.service（systemd，Restart=always，MemoryMax 1280M，ExecStartPost 探活）
```

## 资源定稿（搭档拍板）

- 机型现状：2 核 / 1.8G 内存 / 40G 盘（剩约 19G）；**线上关闭 bge 嵌入**（`OTTER_EMBEDDING=off`）——记忆检索降级 FTS-only，语义召回缺失；升配后放回模型文件+去掉开关即恢复
- swap 6G 已在（/swapfile）；迁移集约 12G（models 不迁）
- TLS：sslip.io 免域名方案，Certbot 自动续期

## 首次部署步骤

1. **确认海獭中枢实例**：本流程只发布 `otter-buddy`，不处理旧平台适配进程，也不迁移历史数据。
2. **配置面**：
   - `/var/lib/otter-buddy/config.yaml`（0600 otter:otter；`deploy.sh` 会在首次部署时把旧的 `/etc/otter-buddy/config.yaml` 迁过来）：沿 PoC 版（server.port 3000 / database.path `./data/otter-buddy.db`（相对 WorkingDirectory=/opt/otter-buddy，经 data symlink 落 /var/lib/otter-buddy/data 物理数据根）/ llm models 走本机 apig 回环或真实 key——**从本机主中枢 config.yaml 拷贝 llm 段，勿用 PoC 占位 key**）。数据迁移（6b 工具）restore 目标 = `/var/lib/otter-buddy/data`（物理根，与 symlink 布局对齐）
   - `/etc/otter-buddy.env`：
     ```
     OTTER_EMBEDDING=off
     # 登录口令写进 config 的 auth.ownerPassword（不再有 OTTER_OWNER_PASSWORD 这一层）
     OTTER_SERVICE_TOKEN=<openssl rand -base64 32>
     ```
     跨主机或经反代的通用外部集成通过 `Authorization: Bearer` 使用 `OTTER_SERVICE_TOKEN`。声明式身份头（`X-Otter-User-*`）仅允许本机直连。
3. **systemd 单元**：首次可用 `sudo cp deploy/ecs/otter-buddy.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable otter-buddy`；此后每次 `deploy.sh` 都会重新 install 该文件并 `daemon-reload`，并校验生效的 `ExecStart` 指向 `/var/lib/otter-buddy/config.yaml`（不指向即部署失败）
4. **TLS**：先装 nginx-otter.conf 的 80 段（或整文件）→ `sudo bash deploy/ecs/setup-tls.sh` → 确认证书路径 → reload nginx
5. **代码部署**：前置——本机 Node（见根 `package.json` engines，建议和远端一样用 Node 24），本机仓 `.otter/deploy-keys/ecs-ssh.sh`（免密 helper，私钥同目录、已 gitignore）与远端 `/opt/node24` 就绪。然后本机仓库根 `bash deploy/ecs/deploy.sh`（中枢 build → `npm --prefix web ci --include=dev` → 清空旧 `web/dist` 后构建并校验 SPA → tar+ssh 管道 → 远端 npm ci → restart → 探活；传输统一走 ecs-ssh.sh 单一身份 admin）
   - 打包排除 macOS resource fork（`._*`）与 `.DS_Store`：这类文件不是内容，带上线会让文档同步整片报 `Missing frontmatter`（2026-11-19 实证 7914 个）。
   - **成功判据**：中枢生产依赖闭包完整、unit 的 `ExecStart` 指向预期配置、重启后远端回环 `/api/ping`、SPA 首页与该页引用的同源 `/assets/*.js` 模块入口均成功。API 必须返回 HTTP 200、JSON 且 `ok === true`，不接受重定向。本地先校验完整 Vite 生成页结构（位于 `head` 的模块入口和 `body` 的挂载点）；远端必须原样返回本次构建的首页及其入口 JS，两者完整响应正文的 SHA-256 都必须与本地一致；两端均只解析 ESM 语法、不执行。只证明回环入口与本次构建一致，不核对整个版本，也不替代浏览器端到端或公网 Nginx/TLS 检查。
   - 探活失败时磁盘可能已经换装（不自动回滚）。先查 `otter-buddy` 日志和生效的 unit；按下文「回退」节恢复上一版。
   - **中枢 `npm ci` 失败时的回退**：这台机 `onnxruntime-node` 安装脚本要下载二进制、源不可达（云端 `OTTER_EMBEDDING=off`）。脚本先试 `npm ci`，失败退回「按 lock 就地安装 + 跳过安装脚本」，随后仍做依赖闭包校验和回环探活。
6. **验证**：
   - **先判入口是否存在**：`curl -sk -o /dev/null -w '%{http_code}' https://<中枢域名>/api/ping`——
     `404` 或证书错误时先排查中枢站点未装或未正确配置（如 nginx 落到默认 server），不要直接
     判成中枢进程故障；若确认站点未装，则中枢无公网入口。
   - `curl https://otter.60.205.214.148.sslip.io/api/ping` → `{"ok":true,...}`（前置：站点与证书已装）
   - 浏览器开 `https://otter.60.205.214.148.sslip.io/` 登录页。**登录口令**取 `/var/lib/otter-buddy/config.yaml`
     的 `auth.ownerPassword`；没配则使用 `/var/lib/otter-buddy/data/owner-password`（首启自动生成 0600，
     `sudo cat` 可读）——公开入口开了却不知道口令，等于把自己锁在门外
   - 登录后确认三件：会话 cookie 带 `Secure`（`Set-Cookie` 里看）、附件上传 >1MB 不 413、主聊天与牌局事件流逐帧推进（不攒批）
   - `systemctl status otter-buddy`（active + Memory 曲线）
   - connector 升级新包后改连 `wss://otter.60.205.214.148.sslip.io/connector-ws`（安装：`npm i -g otter-buddy-connector-<ver>.tgz`，命令 `otter-connector --hub https://otter...`——升级子协议 pin 生效后旧版客户端（仓内直跑形态）会被 400 拒，装包即解，配对身份不变）

## 单实例语义（阶段 6 红线）

数据库打开前进程先拿 `<db-path>.otter-instance.lock`：第二个进程启动会**拒绝打开同一数据域**并报持锁 PID（防滚动替换期间双写）。崩溃残留锁（stale）由下次启动自动接管（PID 判活）。部署脚本 restart 间隔（stop→start）由锁释放保底。

## 回退

- 代码回退（通用）：重跑 `deploy.sh`（上一版 git commit 检出后构建）。
  **注意版本差异**：`deploy.sh` 是「自动安装 unit + daemon-reload + 校验 ExecStart」这个能力**新增之后**版本才有的行为；回退到更早的版本（如 `4533534cb`）时，那版脚本只 `systemctl restart`，**不会**恢复 unit——unit 会停留在新版本装的那份，回退后仍指向 `/var/lib` 配置，而旧代码写的是 `<代码根>/config/config.yaml`，保存设置会重新变成 500。
- 配置位置回退（`--config` 从 `/etc/otter-buddy/config.yaml` 迁到 `/var/lib/otter-buddy/config.yaml` 之后）——**顺序不能调换**：
  1. 先把**当前**配置带回旧位置（用 `/var/lib` 的那份，不要用可能过期的 `/etc` 备份覆盖）：`sudo cp -p /var/lib/otter-buddy/config.yaml /etc/otter-buddy/config.yaml`
  2. 检出上一版 git commit，重跑 `deploy.sh`（换代码）
  3. **手工恢复该版本的 unit**（若该版脚本不装 unit）：`sudo install -m 644 deploy/ecs/otter-buddy.service /etc/systemd/system/otter-buddy.service && sudo systemctl daemon-reload && sudo systemctl restart otter-buddy`
  4. 核验两件事：`sudo systemctl show otter-buddy -p ExecStart --value` 的 argv 段应为 `--config /etc/otter-buddy/config.yaml`；`sudo cmp -s /etc/otter-buddy/config.yaml /var/lib/otter-buddy/config.yaml` 通过（回退后跑的就是第 1 步带回的最新设置）
  5. 不要把第 3 步省掉：只重跑旧脚本 + 核验会发现路径没切回，但**核验本身修不了它**。
- 生产依赖面红线：`npm ci --omit=dev` 要求 `dependencies` 与 `devDependencies` 零重叠——同一个包两边都写时 npm 取 dev 那份，生产安装直接跳过，服务启动即 `ERR_MODULE_NOT_FOUND`（2026-11-19 实证：`hono`）。机械闸 `scripts/check-dependency-sections.mjs` 在 CI `check` 段守着。
- 数据回退：迁移快照保留在本机（本方案下中枢数据迁移前仍在本地——ECS 上部署阶段是空库新起）
## 已知边界

- 部署阶段 ECS 是**空库新实例**（无历史对话）——真数据在数据迁移后才上云
- **对外入口**：`otter.<域名>` 反代中枢网页、API 和 `/connector-ws`。安装入口见第 4 步 TLS。
- 此脚本不会停用或清理任何旧适配进程、独立站点、凭据或数据；这些事项需要单独确认。
- **中枢重启可能间接影响仍在运行的旧适配**：旧单元声明依赖 `otter-buddy.service`，适配也要调用中枢 API。虽然脚本不直接操作旧 unit，中枢短暂不可用或宿主的 systemd 依赖关系仍可能使旧适配断连或改变其运行状态。未核实际宿主；下次部署前应另行核实遗留 unit、反代和消费者，切换或退役须另行授权。
- **把中枢网页开到公网时，反代层有四件事必须做对**（都在 `nginx-otter.conf` 里，改的时候别只改一半）：
  1. **清空声明式身份头**：`X-Otter-User-Id/Role` 置空。不清的话任何客户端自带一个
     `X-Otter-User-Role: admin` 就能绕过登录——反代后面所有请求在中枢看来都来自 `127.0.0.1`。
  2. **`client_max_body_size` 抬到 120m**：中枢自己允许单请求 120MB（单文件 25MB），nginx 默认
     1m 会让反代层先 413 掉，而上传失败在中枢日志里没有任何痕迹（请求根本没到）。
  3. **SSE 路径关 `proxy_buffering`**：会话订阅、发消息、两类重试与牌局事件流都是
     `text/event-stream`，默认缓冲会把事件攒批——表现是「页面很慢」，不是报错。
  4. **会话 cookie 的 `Secure`**：中枢按请求形态翻转（`X-Forwarded-Proto: https` → 标 Secure），
     所以 `proxy_set_header X-Forwarded-Proto $scheme` 必须留着；丢了就等于降级成不标 Secure。
- connector WSS 升级鉴权强化与 packages 化已落地：升级层三查（子协议 pin → Origin 白名单 → Bearer token，见 F20261119cwssp）；Origin 白名单 `OTTER_WS_ALLOWED_ORIGINS` 当前保持空（fail-closed 拒带 Origin 请求，connector node 客户端不受影响）
