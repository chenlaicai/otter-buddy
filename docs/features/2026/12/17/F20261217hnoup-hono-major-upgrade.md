---
id: F20261217hnoup
title: hono 主版本升级 4.13.23 → 5.0.2（2026-12-17 批次）
doc_type: feature

summary: |
  hono 4.13.23 → 5.0.2 主版本升级（Dependabot #2218 信号），按主版本纪律单独 PR。
  项目运行环境、TypeScript 配置与 @hono/node-server 2.1.11 均兼容 v5；逐条审计破坏性变化后，
  无需修改业务代码或测试。全量 7881 条测试通过，HTTP 路由、静态资源与 SSE 专项回归通过。

causal_links:
  from:
    - F20261210depup

change_type: feature-update
tags: [deps, dependencies, upgrade, dependabot, hono, major]
modules:
  - package.json
  - package-lock.json
capability_test: "n/a: 纯依赖升级，无 LLM 参与行为"
created_in_conversation: 3241317b-99d6-4d78-9248-ff208a7461bc
created_at: 2026-12-17

intent:
  problem: "hono 4 停留在主版本旧线，Dependabot 发出 5.0.2 升级信号；v5 的 ESM、请求类型、路由和错误处理破坏性变化需要独立核对，不能混入常规 minor/patch 批次"
  expected_effect: "在 hono 5.0.2 下，现有 HTTP API、通配中间件、SPA/静态资源、SSE 与错误响应保持可用；构建、lint、全量测试及真实隔离实例冒烟通过"
  verify_by:
    type: behavior_check
---

# F20261217hnoup: hono 主版本升级 4.13.23 → 5.0.2

## 背景与决策

Dependabot #2218 发出 hono 4.13.23 → 5.0.2 主版本信号。按主版本纪律，
本 PR 独立于同日常规批 F20261217depup；Dependabot 原 PR 与分支保持不动，由本 PR 覆盖其升级范围。

上游依据：hono 官方 v5.0.0 / v5.0.1 / v5.0.2 release notes 与 `docs/MIGRATION.md`
（本任务通过 `gh api repos/honojs/hono/...` 重新拉取通读，而非仅依赖 Dependabot 摘要）。

## 使用面与设计取舍

- 运行面：`src/bootstrap/server.ts` 使用 `@hono/node-server`、`serveStatic` 与 `Hono`；
  `src/interface-adapters/http/router.ts` 注册全部 API 与 `*` 中间件；
  `src/interface-adapters/http/sse-streamer.ts` 使用 `hono/streaming` 的 `streamSSE`；
  cookie 仅使用普通 `getCookie` / `setCookie` / `deleteCookie`，未使用 signed cookie。
- 环境面：本机 Node v24.14.1，`package.json` 允许 Node `^22.12.0 || ^24.0.0 || >=26.0.0`；
  `tsconfig.json` 为 `module: ESNext` + `moduleResolution: bundler`；
  `@hono/node-server@2.1.11` peer range 为 `hono: ^4 || ^5.0.0-0`。
- 机制识别检查点：不命中。本特性是既有依赖的主版本升级，没有新增/收窄/删除项目机制；
  代码审计未发现需要兼容适配的调用，因此不新增抽象、配置或兼容桥。
- 迁移方式：仅将直接依赖声明与 lockfile 从 4.13.23 升至 5.0.2；业务代码与测试零改动。
  已使用独立 `@hono/node-server`，无需迁移 runtime adapter import；普通 cookie 与 Node 自带
  `node:crypto.timingSafeEqual` 不受 hono 对应 API 变化影响。
- 最简实现：仅修改 `package.json` 与 `package-lock.json` 即可达到目标；不新增代码、文件型兼容层或依赖。
  已过最简检查。

## v5 破坏性变化逐条对照

| 上游破坏性变化 | 本仓命中？ | 审计依据与迁移处置 |
|---|---|---|
| ESM only；移除 CJS build；Node >=22.12；TS 需 bundler/node16/nodenext | **否（环境已满足）** | 当前 Node v24.14.1；`package.json` engines 已含 22.12/24/26+；`tsconfig.json` 已是 ESNext + bundler。构建通过，无配置迁移 |
| runtime adapters 移至 `@hono/*`；`hono/cloudflare-pages` 删除 | **否** | 生产与测试均从 `@hono/node-server` / `@hono/node-server/serve-static` 导入；没有 `hono/bun`、`hono/cloudflare-*` 等旧 adapter import |
| `c.req.json()` 从 `any` 改为 `unknown` | **是（调用面），无需适配** | `inbound-controller.ts` 原本就以 `unknown` 接收并走 DTO 校验；`parse-json-body.ts` 与其余 controller 在读取字段前显式断言请求形状。升级后 `npm run build` 零类型错误；JSON null/非法 body 既有回归通过 |
| 无 key 的 `c.req.query()` / `queries()` 值可为 `undefined` | **否** | 全仓没有无 key 的 `.req.query()` / `.req.queries()` 调用；现有调用均按 key 读取，本来就可能缺值并做 `??` 或显式校验 |
| 官方 Migration 称请求 body 统一缓存来源、重复 `json()` 返回同一对象；5.0.2 实测缓存 text/bytes 但每次重新 `JSON.parse`，返回不同对象；重建 bytes 时可能移除旧 Content-Length | **否（未依赖缓存/引用差异）** | `node_modules/hono/dist/request.js:56-67` 与双调探针证实 `sameRef:false`；本仓每个 handler 只调用一次 `json()`，没有跨调用共享可变对象或手工重建带 BOM body 的依赖；现有 inbound、JSON null 与附件/API 测试通过 |
| `c.json()` 对 undefined/function/symbol 等不可序列化值抛 TypeError | **否（未发现此类调用）** | 调用点返回对象、数组或已存在 DTO；未发现 `c.json(undefined)`。类型构建与全量 API 测试通过；对象内可选 undefined 字段仍按 JSON 语义省略，不是本项顶层不可序列化输入 |
| handler/middleware 抛非 Error 值会进入 `onError` 并包装为 Error | **否（无显式非 Error throw），错误语义更稳** | HTTP 层显式抛出的是 `Error` / `DomainError` / `HttpError`；`server.ts` 的 `app.onError` 已统一返回 500 JSON 与 requestId。v5 只把意外非 Error throw 也送入该既有兜底，无需修改 |
| 官方 Migration 称段尾 `*` 可匹配空、段中 `*` 不是 wildcard、独立 `*` 段匹配一个非空段；5.0.2 实测整条 `app.get('*')` 是特例，仍匹配任意深度 | **是（路由调用面），目标行为保持** | RegExpRouter/TrieRouter 双测：`app.get('*')` 对 `/`、`/im`、`/im/settings`、`/a/b/c/d` 均 200；中间独立段 `/abc/*/def` 仅匹配单个非空段。仅使用 `app.use('*')`、`app.use('/*')`、`app.get('*')` 与 `/mahjong/assets/*`；没有段中 wildcard。SPA 深链接仍由 fallback 接住，16 条静态路由测试通过 |
| wildcard 后可选参数（如 `/files/*/:name?`）不再支持 | **否** | 路由注册扫描无此形态 |
| v5.0.1：LinearRouter 拒绝 regex 参数后文字后缀；RegExpRouter/PatternRouter 拒绝以 `^` 开头的 regex 参数 | **否** | 未直接实例化这些 router，也无 regex 参数路由 |
| v5.0.2：拒绝 named group/backreference regex 参数；所有 router 拒绝 `__proto__` 参数名 | **否** | 路由仅使用普通命名参数与上述 wildcard；无 regex 参数或 `__proto__` 参数 |
| signed cookie 签名包含 cookie 名；v4 签名 cookie 在 v5 验证失败 | **否** | 未使用 `setSignedCookie` / `getSignedCookie` / `serializeSigned` / `parseSigned`；会话 cookie 由本仓 HMAC 实现，普通 hono cookie API 不变，因此不存在 v4 signed-cookie 会话失效迁移 |
| JSX 属性类型接受 signal，读取 `JSX.IntrinsicElements` 属性需先 narrow | **否** | 项目未使用 hono JSX |
| 删除 `app.fire()` / `app.mount()` | **否** | 全仓无调用 |
| 删除 `req.matchedRoutes` / `req.routePath` | **否** | 全仓无调用 |
| 删除 Bearer Auth 三个废弃 message 字段 | **否** | 未使用 hono Bearer Auth |
| Serve Static 删除 `pathResolve` | **否** | `serveStatic` 仅用 `root` 与 `rewriteRequestPath` |
| SSG：删除 `SSG_DISABLED_RESPONSE` 与 `toSSG()` 旧 hooks | **否** | 未使用 hono SSG |
| `timingSafeEqual()` 仅接受字符串；Basic/Bearer `hashFunction` 类型同步收窄 | **否** | 两处同名调用均来自 `node:crypto`，不是 `hono/utils/buffer`；未使用 hono Basic/Bearer Auth |
| 删除 `getQueryStrings()` / `UnOfficalStatusCode` / `getColorEnabledAsync()` / `checkOptionalParameter()` | **否** | 全仓无这些 hono API 调用 |
| `hono/streaming` 的 `streamSSE`（本仓关键使用面） | **保留，回归通过** | v5 包仍导出该入口；`subscribe-sse.test.ts` 两条真实流式广播测试通过，真实实例另做 SSE curl 冒烟 |

## 负面向验收：破坏了什么旧契约 / 绕过了什么保护

- 本 PR 没有删除或绕过本仓任何机制、保护或默认路径，也没有旧文件/配置需要退役。
- 上游 v5 自身不再接受部分旧路由形态、废弃 API 与 v4 signed cookie；逐项审计确认本仓不依赖这些旧契约。
- 非 Error throw 从可能逃逸 `app.fetch()` 改为进入 `onError`，属于上游明确的安全兜底变化；本仓统一 500 响应继续生效。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 依赖范围 | 查看 `package.json`、lock diff 与 `npm ls hono @hono/node-server --depth=0` | hono 为 `^5.0.2` / 5.0.2；node-server 保持 2.1.11；lock 仅 hono 条目变化 |
| 类型与打包 | `npm run build` | exit 0，TypeScript、connector closure 与打包通过 |
| 静态检查 | `npm run lint`、`npm run lint:docs`、`npm run lint:intent`、`npm run check:doc-frontmatter` | 全部 exit 0 |
| 全量行为 | `npm test` | 无失败；现有 API、路由、cookie、SSE 等回归保持绿色 |
| HTTP 专项 | 跑 `server-static-routes`、`http-error`、`subscribe-sse` 三个测试文件 | 静态/SPA/API 404、错误响应与 SSE 共 26 条通过 |
| 真实服务 | `bash scripts/alpha.sh start` 后 curl API、SPA、静态资源与 SSE，再 stop | 服务监听成功；API 返回预期 JSON；页面/资源可取；SSE 返回 `text/event-stream`；日志无未处理异常；实例停止 |

## 验证

以下为本次 worktree 内实际执行结果，完整日志存于 `data/evidence/F20261217hnoup-*`（主仓数据目录，仅作证据，不进 diff）：

- `npm ci`：✅ 560 packages，postinstall patch 与 hooks 正常。
- `npm install hono@5.0.2`：✅ changed 1 package；`npm ls` 显示 hono 5.0.2 + @hono/node-server 2.1.11。
- `npm run build`：✅ exit 0（含 `tsc`、`tsc-alias`、connector closure、connector/app 打包）。
- `npm test`：✅ **609 passed + 1 skipped files；7881 passed + 13 skipped tests**，248.55s，无失败。
- HTTP 专项：✅ 3 files / **26 tests** 全通过（静态路由 16、错误处理 8、SSE 2）。
- v5.0.2 行为探针：✅ 整条 `*` 在 RegExpRouter/TrieRouter 下均匹配任意深度；中间独立 `*` 段仅匹配单个非空段；同请求双调 `json()` 值相等但 `sameRef:false`。输出存于 `data/evidence/F20261217hnoup-review1-*probe*.log`。
- `npm run lint`：✅ exit 0。
- `npm run lint:docs` / `npm run lint:intent`：✅ exit 0；本期文档 intent 与 verify_by 声明率均 1/1。
- `node scripts/golden-gate-policy.mjs`：`disabled`；Golden Gate 按仓库策略未执行，不记为通过。
- 真启动冒烟：首次启动因 worktree 的 `web/node_modules` 未安装而被脚本 fail-closed 拒绝；执行
  `cd <worktree>/web && npm ci` 后重试成功（并非绕过构建）。alpha 实例在 **3174** 端口启动：
  - `GET /api/ping` → 200，`{"ok":true,...}`；
  - 带本机声明式身份头 `POST /api/conversations` → 201，随后 GET 该会话 → 200；
  - `GET /im` → 200 HTML（`<title>Otter Buddy</title>`）；CSS 静态资源 → 200 / 88007 bytes；
  - 未命中 API → 404 JSON，确认没有被 SPA fallback 吞成 200；
  - 会话 subscribe → 200 / `content-type: text/event-stream`，2 秒有界 curl 后主动断开；
  - 日志无 `Unhandled HTTP error` / uncaught / TypeError / ReferenceError；`bash scripts/alpha.sh stop` 正常停止。
- `npm run check:doc-frontmatter`：✅ `[PASS] 1 个候选文档全部在允许集内`。

## 风险与回滚

- 残余风险（低）：上游路由与请求缓存的边界语义覆盖不可能由本仓测试穷举；本仓实际路由形态和调用面已逐条核对，且全量测试与真实服务冒烟覆盖主要运行路径。
- 部署环境必须使用项目既有 Node >=22.12 约束；低于该版本将不满足 hono v5 运行要求。
- 回滚：revert 本 PR 即恢复 `hono ^4.13.23` 与对应 lockfile；无数据迁移、配置迁移或业务代码适配需要逆向处理。

## Dependabot PR 处置

本 PR 覆盖 Dependabot #2218 的同版本升级范围。原 PR 与其分支在本任务中保持不动，不关闭、不删除；后续是否关闭由搭档终审/合入流程决定。
