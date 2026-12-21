---
id: F20261221mpxso
title: 远程 MCP 支持管理员通过 OAuth 登录
summary: 使用现有 Pi MCP SDK，让部署管理员为全局配置中的 HTTPS MCP 服务执行浏览器授权，海獭复用凭证连接并列出工具，以 Pixso 验证。
change_type: feature
created_at: 2026-12-21
created_in_conversation: 372e2764-b274-4b16-bee9-973ea68acfdf
capability_test: 'n/a: OAuth、凭证隔离和 MCP 工具发现由无 LLM 集成测试覆盖，不改变模型决策规则。'
intent:
  problem: 远程 MCP 桥只有静态请求头，无法连接要求浏览器授权的 Pixso。
  expected_effect: 原样加载管理员的 Pixso MCP 配置，管理员登录后，普通海獭会话能注册由 Pixso 返回的工具。
  verify_by:
    type: behavior_check
---

## 背景

搭档原话：「现在需要接入下PIxso。我看用的Oauth登录，你给咱们海獭系统加一下这个能力」。配置为 `{"mcpServers":{"pixso-oauth-mcp":{"url":"https://pixso.cn/mcp"}}}`。

`src/frameworks/agent/durable-mcp.ts:29–37` 的 HTTP 分支只传 URL、静态 headers，并在启动时立即连接和列工具。`src/frameworks/agent/pi-session-factory.ts:1884–1888` 从实际 session 目录读取全局配置。2026-12-21，Pixso `/mcp` 返回 401 和 `WWW-Authenticate: Bearer ... scope="mcp:connect"`；其保护资源和授权服务器发现文档公布同源 HTTPS OAuth、动态客户端注册、授权码 + PKCE S256 及 refresh。未进行账号授权。仓内 Pi MCP 1.10.0 已公开 `createMcpAuthProvider` 和完整 sign-in API；现有 Codex 登录 CLI（`scripts/codex-login.mjs`）可参考操作习惯，凭证存储类型并不相同。

## 目标

- T1：给定配置不增加静态 token 或 Pixso 特判；管理员从部署机私有终端显式发起登录，在 Pixso 页面确认权限。
- T2：服务用同一目录中的持久凭证连接，并在新建会话或服务重启后完成工具发现；过期可自动刷新，失效时可重新授权或清除本地凭证。
- T3：未授权的可选 MCP 不拖垮普通会话；旧 stdio、静态 header 和受限外部会话保持原契约。

## 非目标

不做聊天内 OAuth、Web 公网 callback、每房间/每人身份、自动开浏览器、代替搭档授权、OAuth SDK 自研或 Pixso 业务工具改动。全局接入是部署管理员共享一份 Pixso 授权给普通海獭会话，若目标部署不是这个信任模型，不启用全局接入。验收只列工具，不执行 Pixso 工具或读取设计数据。

## 方案设计

1. **配置来源与开关**：管理员仍把原样配置放在全局 `sessionDir/mcp.json`（默认 `data/sessions/mcp.json`）。桥由实际读取路径标记来源，不信任配置文件中的自报字段；保留普通会话的全局优先、按名称去重规则。仅非 restricted、非 read-only 的普通会话，可以给管理员全局文件中启用、无静态认证、无 URL 内嵌账号（userinfo）的 HTTPS 条目装配 OAuth。工作区、restricted、stdio、显式 `Authorization`（忽略大小写）或其他已配置 OAuth 方式的条目不触碰新凭证。read-only 完全排除符合 OAuth 条件的全局条目（连接、工具、resource、instructions 一并排除）；其余老条目沿原路径。全局凭证是部署服务的身份，不是聊天用户的个人身份；启用前应确认所有能使用该全局身份的普通会话都在同一信任域。如部署让非信任操作者通过 OS/执行工具拥有海獭进程账户的文件读取能力，0600 不提供这种隔离，不可启用。
2. **SDK 接口与目的地**：不用高层 `startMcpSignIn` / `completeMcpSignIn` / `createMcpAuthProvider`，因为它们不是全路径可注入 fetch，而且前者可能在浏览器打开前变动凭证。使用公开 `@earendil-works/pi-mcp/oauth` 的 `parseWwwAuthenticate`、`discoverOAuthServerInfo`、`registerClient`、`startAuthorization`、`exchangeAuthorizationCode`、`refreshAuthorization`、`OAuthCallbackServer`。`discovery.d.ts:3–27` 和 `flow.d.ts:72–100` 的出网调用均接受 `fetch`/`signal`；`startAuthorization` 只生成地址和 PKCE。OAuth 请求统一用受约束 fetch（关闭自动重定向、绝对 HTTPS URL、无 userinfo、初版仅允许与配置 MCP 同源）；验证发现文档 `resource` 与配置 URL 精确相符，验证 issuer，浏览器 authorize URL 也在展示前检查同源；代码交换/刷新只准打到发现并已校验的**精确 token URL**，从凭证记录拿同一地址，刷新不重新发现；客户端注册只打到已校验的精确注册 URL；access token 由自定义 SDK `AuthProvider.token()` 提供，SDK 按该 token 设置 bearer；桥的受约束 fetch 从不增补或替换认证头，只允许请求到**精确配置的 MCP URL**，检查 epoch 并禁止自动重定向。不支持跨域授权服务器、预分配 client、主动 scope 升级、DPoP；Pixso 的公开发现目前都是同源且支持 S256（2026-12-21 只读核验 `issuer=https://pixso.cn`，`/api/user/pixso/oauth2/{authorize,register,token}`，resource `https://pixso.cn/mcp`、scope `mcp:connect`）。不对全局 fetch 打补丁，也不改依赖。响应内容、cause、SDK 错误、授权 URL（CLI 私有终端主动展示除外）、回调参数均不透出日志、模型、错误链或 CLI 报错；合法 MCP 业务响应维持现有契约。
3. **登录与存储**：`mcp:login -- <server> [--session-dir <path>]` 从管理员文件按名称装配，先用无凭证 MCP HTTPS 请求取 Bearer challenge；未见合法 OAuth 挑战则停止。独立进程内生成 state；SDK 生成 PKCE 授权 URL，服务只绑定 `127.0.0.1` 的短时回环端口；回调按 state 和 path 验证，若响应带 `iss` 则检查等于已核实 issuer，并按发现文档是否要求该字段决定是否可缺省。浏览器不在部署机时使用 SSH 回环转发或把回调 URL 仅粘贴到自己关闭回显的同一私有终端，由 SDK `responseFromRedirectUrl` 校验（不接聊天、不做公网 callback）。取消、错误、超时关闭监听；用 SDK `renderPage` 显式覆盖回环页面，只显示已接收/失败的固定文案；不渲染来自回调的任何字段。浏览器等待与兑换阶段不持刷新锁、不持久化 state/verifier 或新客户端信息。凭证库使用现有 `better-sqlite3` 的独立数据库 `sessionDir/mcp-oauth/credentials.sqlite`，私有目录 0700、库文件 0600、回滚日志也留在同一私有目录；按规范化的 name+精确 URL 作主键，拒绝链接和不合适的权限。不复用业务/会话数据库。查看凭证不创建新授权。记录有 `epoch`（授权世代随机值）、已核实 token 地址、issuer、resource、客户端信息和 token；登录开始只读快照 epoch，成功才按 epoch 比较提交并切换 epoch，失败保持旧记录，两轮同时登录先成功提交的生效，退出也使等待中的旧登录失效。`mcp:list` 仅列工具；`mcp:logout` 在同一路径下更新为新 epoch 的无凭证墓碑而非删空记录；三命令都明确区分只列失败与成功。
4. **刷新与退出生命周期**：`AuthProvider.token()` 从当前 epoch 读取 bearer，SDK `StreamableHttpTransport` 设置请求头并将同一个被拒 token 传给 `onUnauthorized`（安装包 `transports/streamable-http.js:344–370`）。只有已知 token 的 401 才可尝试刷新；无 token、403 或其他不可处理的 challenge 明确结束（handler 抛出本地错误以阻止 SDK 继续重试），不自动注册、不升级 scope。SDK 独占一次重试，桥不二次重试。刷新用独立凭证 SQLite 连接的 `BEGIN IMMEDIATE` 持有写事务，事务内复读 epoch 与被拒 token：当前 token 已更新则直接结束，交 SDK 用新 token 重试；仍是同一枚才调用有独立短 deadline（≤2 秒、且不超过可选批次剩余预算）的 SDK refresh，提交前重查 deadline，未超时才保持 epoch 并原子提交；失败、取消或超时回滚、关闭连接。所有登录提交及退出也以 `BEGIN IMMEDIATE` 串行，事务内对照开始时 epoch；锁由 SQLite 持有，**不是可被其他写者接管的租约**。等待方使用 `busy_timeout=0` + 异步有界等待，超时返回不改状态；持锁进程暂停则其他写者只能等待或失败，进程退出后由 SQLite 释放锁/回滚，不允许另一个写者先提交后被暂停者覆盖。跨任何网络操作都不用业务库；普通读乃至写入竞争均不得卡住会话启动预算。建立连接时固定身份：快照无凭证（不存在或墓碑）即匿名，该连接始终不装载 bearer、不刷新且不能借用后来写入的授权；它可以向精确配置的 HTTPS MCP 作匿名请求。快照有凭证则绑定当时的 epoch，每次 dispatch 前读取并核对；缺失、墓碑或不同 epoch 拦截，不降级为匿名。SDK close 的缓存 bearer DELETE 本地结束且不出网。**通过该次本地 epoch 检查即纳入在途窗口**（包含此后尚未提交给网络的间隙）；退出提交后开始鉴权的请求被拒。logout 不回收在途请求/流、已展示数据或池化工具定义；如要立即清空运行态重启海獭，需真正吊销则在 Pixso 撤销授权。登录或重新登录后重启服务或使用明确新建而非池命中的会话。
5. **普通会话不等远端**：OAuth 候选（符合来源和配置；包括还没有凭证的候选）并行尝试，整个可选批次共用 3 秒上限（组内共用 deadline，而不是每条依次 3 秒）；网络和 SDK 通知、工具分页、获取凭证、挂起中的清理不能绕开预算。桥按原配置顺序汇总 deadline 前完整完成的候选，未完成的取消、本地清理且不得晚注册工具、resource、instructions；DNS/无响应、OAuth 挑战、凭证或锁错误只跳过该可选条目（短本地提示、无上游错误体）。对无凭证而成功公开访问的 HTTPS 条目保留工具发现能力，但也受此预算和禁止重定向约束；需要依赖重定向/既有慢服务的管理员可退回旧路径（配置显式静态认证，或对该条目加 `oauth: false`；禁用 OAuth 不能借到凭证）。stdio、静态认证、旧工作区、旧 restricted 不走这条可选/吞错路径。工具执行及资源访问也由桥保证网络错误、SDK 错误和刷新失败输出稳定、无远端响应体的本地描述。

## 设计取舍

| 取舍 | 推荐方案 | 未选及理由 |
|---|---|---|
| 协议归属 | 现有公开 Pi MCP SDK 负责 OAuth 原语、回环、刷新；海獭仅编排、固定目的地和持久授权 | 手写有协议错误风险；依赖 `pi-coding-agent` 私有文件/凭证格式会让两个版本绑死 |
| 交互归属 | 管理员私有终端、用户浏览器同意 | 聊天/公网 callback 需要增加会话身份、入口及访问控制；全局共享凭证不能无人批准 |
| 存储边界 | MCP 独立凭证目录，name+URL 隔离、锁与原子写 | 不写回 mcp.json；不与 LLM 凭证混用；name/URL 变更不复用，scope 变化不自动升级 |

### 机制预算四问

1. 谁需要：配好 Pixso 等 OAuth MCP 的部署管理员，以及他授权使用全局工具的普通海獭会话。
2. 失败后果：看不到设计工具；若错误连坐，会阻断普通会话；若边界不对，会把账号权限暴露给外部会话，因此隔离与错误处理都是验收项。
3. 后续机制：授权状态会到期、被 Pixso 撤销、或在部署间失配；SDK 刷新，失败时明确提示管理员重新登录，管理员可清除本地凭证；全局配置移除即停止使用。秘密仍属于管理员，文件不入库、不同部署不共享。
4. 退役条件：上游耐久会话可通过公开 API 接管同等的 MCP 登录、scope/来源隔离、持久化和会话可用性，或部署不再允许全局 OAuth MCP；届时迁移并验证，删除自有 CLI/适配器，不保留双写。

### 机制提案准入三问

1. 决策者变化：无；部署管理员决定配置与启用，账号持有人在 Pixso 决定授权，海獭不能自助登录。
2. 校验：配置来源、凭证隔离、状态校验和回调绑定、权限、锁、失败路径用代码和测试强制；部署的全局信任适用性及取舍属半机械+异体审。
3. 深潜：管理员可独立跑列工具命令，看出未授权/已授权但连接失败/已发现的状态，不需翻服务日志或查看 token。P0 负面清单不命中。

## 未决问题

实时 Pixso 授权及列工具需账号持有人确认；动态注册与回环兼容性需现场验证。部署位置及账号所选工作区不做假设。首轮独立审视为「信息不足」；经两次 delta，杉镜确认重对抗门「确认治本」，并要求开工前补明匿名 HTTPS 兼容规则（已补，见方案设计第 4 点）。实现与真实授权尚未验证。

### 首轮检视处置（待复核）

- 凭证出网：采纳。改用能注入有界 fetch 的公开原语（上文第 2 点），不用高层 API；新增不允许的目的地被拒、不会跟随重定向，以及所有 CLI/回环页/注册/工具错误的脱敏验收。Delta 再明确使用 SDK `AuthProvider` 提供 bearer 和实际被拒 token，transport 是唯一重试层。
- 登录事务：采纳。进程内临时状态，不用持久 store 承载 SDK 登录中间态；按 epoch 提交，区分 refresh 与重新授权/退出（第 3、4 点）。Delta 去掉租约式文件锁，独立 SQLite 写事务提供不被接管的写锁，争抢失败是显式结果。
- logout：采纳。明确 epoch 防旧连接继续 dispatch，禁止缓存 DELETE；已通过本地授权检查的请求、既有流和已展示数据不承诺即时撤销（第 4 点）。
- 普通会话离线：采纳。增加 OAuth 候选共用 3 秒时限，阻断晚注册，全链测试含通知尾部阻塞；旧路径不套新故障规则（第 5 点）。
- 独立信任域验收：采纳。以下按真实入口拆分，核验出网、凭证、工具、resource、instructions，而不只检查工具列表。

## 验收标准

| 场景 | 操作 | 预期 |
|---|---|---|
| 端到端模拟 | 有独立 HTTPS OAuth/MCP fixture，CLI 取 challenge、DCR、浏览器回调、换 token；新进程执行 list | 同名配置成功连通并列出工具，不执行业务；拒绝错误 state、path、issuer，不向非指定 URL 发凭证 |
| 凭证出网 | 分别给 metadata、DCR、换码、刷新、业务 MCP 返回重定向，分别注入不同源/错误路径；SDK 错误体和 OAuth 回调描述使用哨兵 | 零跨目的地请求；返回、日志与页面不含哨兵、token、回调参数 |
| 并发 | 两个相同旧 token 的 401 并发；暂停旧刷新写者，让 logout/新登录尝试提交，再恢复或终止持锁者；测试退出/新登录交错的迟到兑换 | 同一旧 token 只刷新一次，两次重试均用新 token；暂停时其他写者无法提交且有界失败，终止后 logout/新登录可提交；迟到旧登录 CAS 失败；中断不覆盖旧授权，无中间态落盘 |
| 退出 | 连接仍在池内，退出后尝试工具、resource、重连及关闭；另起新进程 list | 退出提交后新进入鉴权的旧 epoch 请求没有网络 dispatch、close 不发旧 bearer，新进程要求登录；已通过本地鉴权的交错归在途窗口（含尚未提交给网络），不声称即时取消 |
| 普通会话 | 多个 OAuth 候选，有不响应的 DNS/网络模拟、卡住通知和锁、也有正常 MCP | 普通工具首响应不被多个候选累计拖慢；3 秒预算只约束可选路径；未完成的不会晚注册；成功者可用；无凭证且未显式 `oauth: false` 的公开 HTTPS 服务可匿名注册工具，后来写入授权不改变该连接身份 |
| 隔离 | 分开运行 workspace、read-only、external restricted、旧静态头、stdio、显式 opt-out；另测同名改 URL | 不串 token；read-only 不连符合 OAuth 条件的全局远端、不暴露其 tool/resource/instructions；受限会话只连原允许的本地服务；旧静态头、stdio、工作区和 opt-out 正向通过 |
| 真 Pixso | 给真实配置，管理员浏览器授权后运行列工具，再在隔离海獭会话检查工具发现 | 打印非空 Pixso 工具列表且不调用业务工具；授权未进行时保持未验证状态 |

## 风险与回退

新增全局可选验证路径、凭证状态与管理员命令，没有 DB schema 迁移。凭证可代表真实账号，必须按密码管理；若需真正吊销，应在 Pixso 撤销授权，本地 logout 不代替服务端吊销。管理员可先移除/禁用该 MCP 条目并重启，代码按常规 PR 回滚，其他连接不用迁移。

## 实现与本地验收

- `durable-mcp.ts` 从实际配置文件区分全局与工作区；`pi-session-factory.ts` 只把共享凭证目录交给普通会话，read-only 不构造 OAuth 候选。远程候选共用 3 秒初始化预算，按配置顺序注册完整完成的项；旧连接仍按原来的失败规则。OAuth 连接固定为建立时的匿名身份或授权世代；若客户端连接已关闭，使用明确新建的会话，而不是为旧连接重新选身份。
- `mcp-oauth-login.ts`、`mcp-oauth-http.ts` 仅编排 SDK 的发现、注册、回环、授权码和刷新接口；Bearer 由 SDK 设置。`mcp-oauth-store.ts` 的独立 SQLite 事务负责串行写和世代比较；不持久化中间态，不修改会话库或配置。静态 `Authorization`、`Proxy-Authorization`、`Cookie`、`X-API-Key`、`API-Key` 不装配此适配器；其他自定义鉴权头的管理员应显式配置 `oauth: false`。
- 已过最简检查：复用现成 SDK transport/OAuth 原语、`better-sqlite3` 的事务、Node 文件和终端 API；无新运行依赖，没有第二套协议实现或业务库迁移。删掉固定目的地 fetch 或授权世代比较会失去方案的安全约束。

### Pixso 凭证隔离与管理员操作

仅支持由 `deploy/docker/compose.pixso.yaml` 开启的 Docker 部署。Hub 独占 `/mcp-private` 卷，OAuth 数据写入其中的 `mcp-oauth/credentials.sqlite`；执行器独立容器、独立 PID 命名空间、非 root、无 Linux capabilities、无 Hub 数据卷、无 Docker socket。不要配对能控制 Docker 宿主或挂载此卷的通用执行机。Hub 未开启该 profile 时不读取或写入授权库；启动强制拒绝 `managed` 和缺失私有挂载的声明。`external` 或同 UID 下的 `0600` 本身都不构成隔离。只读和受限外部会话仍不能使用授权身份。

在该 profile，普通会话仅加载管理员的全局 HTTP MCP，不在 Hub 内执行 stdio MCP 或装配工作区提供的 MCP。普通默认部署的旧 stdio、静态头及公开匿名 MCP 不受此 profile 影响。执行器用自己的工作区，已有 Hub 本地文件不自动共享。

构建 Docker 镜像后叠加 Compose 文件 `-f deploy/docker/compose.yaml -f deploy/docker/compose.pixso.yaml`。先起 `hub`，用现有设备配对流程在 `executor` 容器内配对（`node dist/src/connector/main.js --hub http://hub:3000 --pair <配对码> --name <设备名>`），再启动 `executor`。管理员在 Hub 容器的 `/data/sessions/mcp.json` 放全局条目，在同一容器私有终端执行：

```sh
npm run mcp:login  -- pixso-oauth-mcp
npm run mcp:list   -- pixso-oauth-mcp
npm run mcp:logout -- pixso-oauth-mcp
```

若浏览器回环无法到达容器，粘贴浏览器地址栏里的完整回调 URL 到命令的隐藏输入。不要复制到聊天或日志。列表成功时输出工具名 JSON（可能为空），不执行工具；失败非零退出。登录后新建会话。回退时**先 logout，再禁用或移除条目**；logout 只清除本地授权，需吊销时到提供方撤销。未部署该 profile，未授权真实 Pixso。

### 本地验证

```sh
npx tsc && npx tsc-alias -f
npx vitest run tests/frameworks/agent/mcp-oauth.test.ts tests/frameworks/agent/durable-runtime.test.ts tests/frameworks/agent/external-session-profile.test.ts tests/interface-adapters/http/workspace-mcp-external.test.ts
```

4 文件、65 测试通过。其中 31 项 MCP OAuth 测试使用独立回环 HTTPS 夹具，含真实管理员 CLI 的伪终端登录、回环回调、PKCE 对读、不同进程列工具和退出；覆盖重定向与错误脱敏、错误 state/path/issuer、两个旧 token 并发 401、持锁进程暂停后恢复/超时/终止、迟到授权无法覆盖、匿名连接身份不变、权限隔离和可选初始化并行预算。现有回归覆盖真实 stdio 耐久桥与受限外部会话入口。该夹具验证 HTTPS 阻塞与通知阻塞，不模拟操作系统 DNS 层单独挂起；跨主机 SSH 转发未实测，远端场景的粘贴路径用 SDK 校验测试。Golden Gate: disabled by repository policy。没有访问 Pixso、启用账号、修改实际配置或部署；真实 Pixso 动态注册和浏览器同意仍待授权后的另轮验收。

首次代码审视发现同 UID 的通用读文件工具绕过 MCP 路由限制；修订使用容器与挂载隔离取代对文件模式的依赖。Docker 本地只用无秘密标记核对 Hub 可读而无私有挂载的执行器不可读；没有验证生产身份配置，也没有把旧单机部署自动迁入隔离模式。
