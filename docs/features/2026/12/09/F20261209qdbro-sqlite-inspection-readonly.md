---
id: F20261209qdbro
title: 系统 SQLite 只读查询入口：服务自报权威路径、只读打开、证明不了即拒
summary: 给海獭查系统 SQLite 一个机械安全的脚本入口——库路径不由脚本猜或复刻配置，而是经既有本机声明式身份通道询问运行中的服务，由服务进程自报绝对路径（settings 投影新增 dbPathAbsolute 字段）；拿不到权威路径/路径不绝对/文件不存在均报错退出且不读任何库；better-sqlite3 readonly+fileMustExist 打开（永不建文件）。发现层挂 core-workflow/troubleshooting skill 与定时体检提示词。不恢复通用守卫/白名单，不开匿名接口，不扩大 SQL 权限面。
change_type: feature
capability_test: "tests/scripts/query-system-db.test.ts"
created_in_conversation: f3567df1-e24b-49cd-a020-cdb39572f853
created_at: 2026-12-09
causal_links:
  from: [F20261028sqldb, F20261030gblkv]
tags: [sqlite, readonly, scripts, guard, diagnosis-entry]
modules:
  - scripts/query-system-db.mjs
  - tests/scripts/query-system-db.test.ts
  - src/bootstrap/controllers.ts
  - src/interface-adapters/http/controllers/settings-controller.ts
  - api-contract/api/settings.ts
  - .pi/skills/core-workflow/SKILL.md
  - .pi/skills/troubleshooting/SKILL.md
  - prompts/scheduled/daily-health-check.md
intent:
  problem: "海獭手写 sqlite3 直查系统库时猜错库名（通配符未匹配/后缀写错），SQLite 默认创建 0 字节空文件污染主仓 data/（11/26、12/1 两起实证）；配置里是相对路径、服务按各自 cwd 解析，脚本侧无法证明打开的就是运行服务正在用的那份库。"
  expected_effect: "查系统库走 scripts/query-system-db.mjs：权威绝对路径由运行服务自报（拿不到即拒），只读连接，不创建任何文件；两类事故形态有自动化回归钉。"
  verify_by:
    type: behavior_check
---

# 系统 SQLite 只读查询入口

## 背景

搭档原话（2026-12-03 15:23，意图锚）：「祝贺你找到问题了，那你开始分析、修复吧，走研发流程」。

排查结论（本对话产物 `9b4790a5`，工作区 `2026-12-03-sqlite-empty-files-diagnosis.md`，只读追查未动任何文件）：

- 11/26 19:17 CoLink 对话查连带资源，`sqlite3` 收到未匹配的通配符路径，原样创建 `data/*.sqlite*`（0 B，invoke `bd44ad67`）。
- 12/1 19:06 issue 处理对话看表结构，把 `.db` 误写为 `.sqlite`，创建 `data/otter-buddy.sqlite`（0 B，invoke `66fa9f2e`，连接器 hub）。
- 两次均为**手动对话里的临时直查**，不被定时体检约定（`prompts/scheduled/daily-health-check.md:10`）覆盖。
- 旧守卫规则（F20261028sqldb / #1684）随 #1702 拆除、#1711 重写未恢复；现守卫 v4 管辖只有杀进程 + 黑名单三类（`src/frameworks/agent/bash-safety-guard.ts:802-833`）——sqlite3 建文件不在其管辖是 10/29 搭档定调后的设计内状态。

路径与鉴权事实链（r3 修订后核实，@ deb78a7bd）：

- 配置值：`config/config.yaml:20-22` `database.path: ./data/otter-buddy.db`（相对路径；默认 `./otter-buddy.db`，`config-service.ts:642`）。
- 服务消费：`bootstrap/database.ts:53-61` 原样使用该字符串，better-sqlite3 按**服务进程 cwd** 解析成实际文件。
- 运行值暴露：`GET /api/settings`（`router.ts:201`）返回 `dbPath` = 配置字符串原样投影（`controllers.ts:216`）——**是相对路径，不含 cwd 信息**。
- 鉴权：`/api/settings` 为 **admin 档**（`identity-middleware.ts:188-191`），裸 curl **401**（方案阶段真机实测：`curl -s http://localhost:3000/api/settings` → 401）。daily-health-check.md:10 的既有裸 curl 纪律因此**已失效**（检视发现 1 附带结论，本特性迁移时顺带修掉）。
- **既有本机授权链**：声明式身份通道——`X-Otter-User-Id`（格式 `[\w.:@-]{1,128}`，`identity-middleware.ts:42`）+ `X-Otter-User-Role: admin` 请求头，来源闸仅放本机回环直连（`allowsDeclaredIdentity`，`identity-middleware.ts:226-233`；通道注释明写「本机运维脚本/测试」，`identity-middleware.ts:283-284,312-314`）。真机实测（方案阶段，只读 GET）：带声明头 → **200**，返回 dbPath `./data/otter-buddy.db`。本特性不造身份、不分发新凭据——用的是系统设计给本机运维的既有通道；其安全模型（任何本机进程可自声明 admin）是既有系统设计，非本特性引入。

大獭审查边界（15:38、15:58 两轮）：打开的必须是**运行中的目标服务正在用的那份库**——配置字符串相同不等于文件相同（各自 cwd 解析）；弱代理（锁文件诊断 PID、YAML 默认值复刻）不得充当同源判据；优先复用既有运行通道，不开匿名接口、不扩大 SQL 查询权限、不回退猜路径。

## 目标

- T1: 查系统 SQLite 有机械安全入口——`readonly: true, fileMustExist: true` 打开（永不创建文件），目标不存在即报错退出。
- T2: **权威路径**——库绝对路径由运行中的服务进程自报（settings 投影新增 `dbPathAbsolute`，服务进程内 `path.resolve`），脚本每次调用现场询问（服务重启换 cwd 后自动跟随）；拿不到权威路径（不可达/401/403/缺字段/非绝对）即报错退出，**不读任何库**。
- T3: 11/26 与 12/1 两类事故形态固化为回归用例（临时库 + fixture 服务，不碰活库）。
- T4: 发现层按两个手动工作流的实际触发 skill（core-workflow / troubleshooting）分别挂指引；定时体检提示词同步修正（原裸 curl 已 401 失效）。
- T5: 不恢复通用守卫/白名单；不开匿名接口；不扩大 SQL 权限面（脚本只在 hub 本机 bash 执行，无 HTTP 查询面）。

## 非目标

- 不拦任意手写 bash（含手写 `sqlite3`）——10/29 定调排除的守卫管辖，本方案是入口治理不是护栏。
- 不改守卫代码、不改 `.gitignore`。
- 服务停机状态下的库检查（拿不到权威路径即拒——见设计取舍）。
- 不做 HTTP SQL 查询接口、不注册 agent 工具、不做结果集导出工具。
- 不动两份未跟踪 0 字节文件与活库。

## 未决问题

- 无。（cwd 前提随「服务自报绝对路径」消除——脚本不再假设任何 cwd；服务进程 chdir 的极端情形在服务自报语义内自然正确。）

## 方案设计

### 选项比较（先找反对）

| 选项 | 判断 | 理由 |
|---|---|---|
| A. 复用既有 audit 脚本模式 | 否（单采不够） | 模式可取（readonly+fileMustExist 实测有效），但它们硬编码相对路径，解决不了「开的必须是活库」。 |
| B. **服务自报权威路径 + 本机只读入口**（推荐） | **采** | 唯一不猜、不复刻、不假设 cwd 的路径源是运行服务自己；授权用既有本机声明式通道（已实测 200）；只读与资源边界由 better-sqlite3 机械托底。 |
| C. 纯提示词 | 否 | 两次实证不够（手动场景不覆盖），且原提示词依赖的裸 curl 已 401 失效。 |
| D. 恢复 F20261028sqldb 式守卫规则 | 否（管辖取舍） | 旧规则树外放行（「树外数据库仍披露写事实，但不命中主仓」），不拦 /tmp；真否决理由：恢复=重新扩张 10/29 已收敛的守卫管辖，且治症状（建文件）不治根因（猜名+拿不到活库）。 |
| E. 进程内 agent 工具（服务代执行只读查询） | 否 | better-sqlite3 同步 API 在服务事件循环里跑任意 SELECT 有阻塞 hub 风险；新增工具面=更大的权限面扩张，违「不扩大 SQL 查询权限」。 |
| F. 新 HTTP 只读 SQL 端点 | 否 | 即使挂 admin 档也是新网络查询面，违「不开新接口扩大 SQL 面」；脚本本机执行已够。 |

### 设计（选项 B）

**① 服务侧最小增量（权威源自报）**：settings 投影新增一个只读字段——

- `src/bootstrap/controllers.ts` `buildSettingsConfig`：`dbPathAbsolute: path.resolve(appConfig.db.path)`（在服务进程内解析，天然携带服务 cwd——服务自证它打开的是哪份文件）。
- `src/interface-adapters/http/controllers/settings-controller.ts` `SettingsConfig` 接口 += `dbPathAbsolute: string`。
- `api-contract/api/settings.ts` `SettingsDTO` += `dbPathAbsolute: string`。
- 既有 `dbPath` 字段保留不动（web UI 消费方不受影响，纯增量）。信息披露面评估：绝对路径仅向 admin 档暴露，同接口已暴露相对 dbPath 与模型路径，增量小。

**② 脚本 `scripts/query-system-db.mjs`**（纯脚本，不进运行时接线）：

1. **定位服务**：读脚本所在仓库根 `config/config.yaml` 的 `server.port`——唯一保留的配置直读，仅用于**定位**服务而非判定库路径。缺配置文件/非法 YAML/显式非法端口 → 报错退出不发请求（认不准就停，不猜缺省）；有效配置显式省略端口 → 沿用服务同款缺省 3000。已声明为维护债（见设计取舍表）。
2. **取权威路径**：`GET http://127.0.0.1:<port>/api/settings`，头 `X-Otter-User-Id: otter-db-inspect` + `X-Otter-User-Role: admin`（既有本机声明式通道）。**传输纪律（N1 处置）**：固定回环直连——实现用裸 `http.get`（不经全局 fetch/代理环境变量），显式禁环境代理与重定向（3xx 一律当失败，不跟随），超时（默认 3s）与非 2xx 均报错；身份头只发 `127.0.0.1` 本机端点，任何情况下不带出本站。**拒绝条件**（任一命中即非零退出、不读任何库，报错含 HTTP 状态/缺失项，不含库内容）：
   - 连接失败 / 非 200（401/403/5xx）→「无法从运行服务取得权威库路径」；
   - 响应缺 `dbPathAbsolute` 字段 →「服务版本过旧，需含 F20261209qdbro 投影字段」（不给回退到相对 dbPath 自行 resolve——那是 cwd 陷阱）；
   - `dbPathAbsolute` 非绝对路径 → 拒绝。
3. **只读打开**：`fs.existsSync` 前置 + `new Database(P, { readonly: true, fileMustExist: true })`——不存在即报错且**不创建任何文件**；写语句被 SQLite 层 SQLITE_READONLY 拒绝（已实测）。
4. **SQL 形状早错（UX 层）**：trim 后须以 `SELECT`/`WITH`/`EXPLAIN` 开头；不放行裸 `PRAGMA`（表结构走 `SELECT sql FROM sqlite_master` 或 `pragma_table_info()` 表值函数，已实测可用）；单语句由 `db.prepare()` 机械保证（多语句抛错，已实测）。
5. **资源边界**：`stmt.iterate()` 逐行取，默认上限 200 行、硬上限 1000 行，截断输出 `truncated: true`；输出 JSON `{ db, rowCount, truncated, rows }`。
6. **CLI 零覆盖参数**：无任何路径/端口/配置/身份覆盖项——正式调用无法偏离「问服务、开它说的那份」。测试走内部接缝：脚本导出 `fetchAuthoritativeDbPath(deps)` / `runReadonlyQuery(db, sql, limit)` 等函数，jest 注入 fixture HTTP 服务与临时库驱动全部用例。

**为什么不是固定诊断动作**：两类实案不同质（11/26 行过滤查询 vs 12/1 元数据内省），未来诊断问题不可枚举，固定子命令随问题类型膨胀；机械安全来自「权威路径 + readonly 连接」，不来自语句白名单。

**「不创建库文件」与 WAL/临时文件**：本入口永不创建库文件/WAL/SHM（readonly+fileMustExist；服务在线是前提，WAL 文件由服务持有）；SQLite 查询的临时排序文件落 OS 临时目录，不在 `data/` 旁；服务停机 → 步骤 2 即拒，根本到不了打开环节。

### 发现层（T4，文案引导 ≠ 机械保证）

- 11/26 CoLink 查连带资源 → 命中 **core-workflow** 触发词；12/1 issue 处理看表结构 → 命中 **troubleshooting** 触发词。指引进这两个 skill 各一小节 + `prompts/scheduled/daily-health-check.md:10` 修正（原裸 curl 已 401 失效，改为指向脚本）。
- 分层声明：机械保证（权威路径/不建文件/只读）全在脚本内；skill 与提示词只是发现层文案——獭无视指引手写 sqlite3 仍无任何机制拦截（残余风险，如实声明）。

## 影响范围

- 服务侧：settings 投影 +1 只读字段（3 文件小改，纯增量，web UI 不受影响）。
- 新增脚本 + 测试；修改 2 个 skill + 1 处定时体检提示词。守卫零改动，配置 schema 零改动。
- 对既有 audit/cleanup 脚本无影响。

## 风险与约束

- **残余风险（如实声明）**：手写 `sqlite3 data/xxx.sqlite` 依然可行且不被拦（遵 10/29 定调不设全局拦截）。缓解 = 正道省事 + 双 skill 发现层。
- **服务停机即拒**：权威路径不可得 → 查不了。取舍记录（设计取舍表）；停机场景属搭档人工路径（sqlite3 -readonly），非獭自治面。
- **声明式身份通道的安全模型**：任何本机进程可自声明 admin——既有系统设计（来源闸=回环直连），本特性未扩大之；脚本不在日志/输出中携带身份信息以外的敏感内容。
- **端口是地址不是身份（N2 处置）**：`server.port` 仅作寻址坐标，不构成实例身份（端口可被 alpha/隔离实例改写，配置值与实际监听可漂移）。脚本语义是「问该端口上监听的服务，开它自报的库」（问谁谁答）；诊断输出指明选中的本机端点与其自报的库路径。缺配置/旧接口（缺字段）/不通/非绝对路径均明确报错——不扫描、不回退。严格「认主实例」需另立实例身份机制，不在本特性范围。
- **多执行机**：服务在 hub；其他机器跑脚本 → 定位/授权失败报错（fail-closed）。发现层注明 hub 本机执行。
- **绝对路径披露**：仅 admin 档增量，同接口已披露相对路径与模型路径。

## 不兼容更新

无（settings 响应纯增量字段）。

## 机制识别检查点（逐项）

- □ 新增配置字段/枚举/开关：否
- □ 新增状态生命周期：否
- □ 新增定时任务/后台进程：否
- □ 新增信号类型/消息格式：否
- □ 新增持久化存储：否
- □ 新增决策分支（结果被记住）：否
- ☑ **新增跨模块调用路径：命中**——脚本 → HTTP settings 接口 → 服务配置投影，形成持久查库入口；settings DTO 增字段（大獭 15:38 裁定命中，维持）

**判定：涉及净新增机制** → 四问 + 准入三问已答（下两节），commit 声明 `Modification-Class: mechanism-addition`，重对抗门待过。

### 机制预算四问

① **谁需要它**：手动对话与定时任务中执行排查的獭——实案：11/26 CoLink 查连带资源、12/1 issue 处理看表结构、定时体检直查（其现有纪律已 401 失效，本机制顺带修复）。
② **失败后果**：缺失时——獭猜路径直查 sqlite3，实证后果为主仓 data/ 0 字节污染 + 拿错同名库得出错误结论（更危险，无报错信号）；入口自身失败——一律报错退出，「查不了」而非「查错」，fail-closed 方向正确。
③ **后续机制**：新状态=脚本 + settings 投影字段 + 三处发现层文本。可能出错：(a) 服务投影字段缺失/改名 → 脚本运行时报「服务版本过旧」暴露；(b) 声明式身份通道收紧（如 admin 档改要真凭据）→ 脚本 401/403 报错暴露，届时升级授权链；(c) skill 指针文本腐化 → 对抗审视核对。接受这些未来问题类。
④ **退役条件**：出现正式内置只读查询工具/端点（经完整鉴权与资源治理）；或系统存储迁离 SQLite；或声明式身份通道退役且替代链就位——任一发生即重估。

### 机制提案准入三问（R8.5）

① **决策者变了么**：**空**。查什么、何时查、查到后怎么做仍属执行獭与搭档；入口只降「安全地查」的成本。
② **靠自觉还是靠守卫**：执行层机械托底（权威路径拿不到物理拒绝、readonly/fileMustExist 在 SQLite 引擎层强制）；发现层文案引导，明确标注**半机械**——机械保证不管「獭是否走入口」，只管「走了入口就不会建文件、开错库、写库」。
③ **深潜成本降了吗**：降。报错指明失败环节（定位/授权/字段/路径/文件），回归钉使「入口是否还安全」一条测试命令可复查；settings 增量字段本身也提升人对「服务在用哪份库」的可见性。

P0 负面清单核对：不巡检、不审计、不预审、不跳过——未命中。

### 爆炸半径锚点（R8，如实归档，档由检视/搭档核）

- 变更规模：新增 2 文件 + 修改 6 文件（3 服务侧 + 2 skill + 1 prompt）。
- 路径杠杆：`api-contract` 与 `src/bootstrap`/`controllers` = 运行链路（高杠杆）；`.pi/skills/**`、`prompts/scheduled/**` = agent 行为引导面（prompt 高杠杆）；`scripts/` 独立脚本仅显式调用生效。
- 可逆性：git 可回滚；settings 字段纯增量，删除即回退。
- 影响面：settings 响应所有 admin 消费方可见新字段（无行为变化）；发现层文本影响所有獭。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| 权威路径源 | 运行服务自报绝对路径（settings +dbPathAbsolute） | 脚本解 config + 锁文件/PID 三证（r2） | r2 三证被独立审视击穿：相对路径不含 cwd、锁文件仅诊断展示（`instance-lock.ts:17-18`）、裸 curl 401。服务自报是唯一不猜、不复刻、不假设 cwd 的源 |
| 授权链 | 既有本机声明式身份通道（admin 头） | 裸 curl（已 401）/ 新凭据分发 / 开匿名接口 | 通道为本机运维脚本设计（middleware 注释），来源闸限回环；真机实测 200。不造身份、不分发凭据、不开新接口 |
| 服务停机 | 拒绝查询 | `--allow-offline` 开口 / 回退 config 解析 | 大獭边界：证明不了就报错；停机直查属搭档人工路径 |
| 端口定位 | 直读 config.yaml `server.port`（缺省 3000），声明为维护债 | CLI `--port` / 服务发现 | 仅用于定位不用于判库；定位失败=报错（错误方向安全）。复刻范围最小化到单标量 |
| SQL 面 | 通用 SELECT/WITH/EXPLAIN + 行数上限 | 固定诊断子命令 | 两类实案不同质、未来问题不可枚举；安全边界在权威路径+readonly，不在语句白名单 |
| 查询执行位置 | 本机脚本（新进程） | 服务内 agent 工具（E）/ HTTP SQL 端点（F） | E 有同步驱动阻塞事件循环风险；F 扩网络查询面；均违约束 |

## 验证

### 失败用例证据（bugfix 子块，实现前固化，临时目录）

- **事故复现（原命令形态，不改一字）**：`sqlite3 "<tmpdir>/*.sqlite*" "SELECT 1"` 与 `sqlite3 "<tmpdir>/otter-buddy.sqlite" ".schema"` → 断言各创建 0 字节文件（事故机制的实验室固化）。
- **修复后对照**：新入口对「服务自报的不存在路径」→ 非零退出、不创建任何文件。
- **方案阶段已完成的真机只读证据**：裸 curl /api/settings → 401；声明式 admin 头 → 200 且 dbPath 为相对路径（同时证明授权链可用 + 绝对路径字段的必要性）。

### 验收测试 `tests/scripts/query-system-db.test.ts`（临时库 + fixture HTTP 服务 + 依赖注入）

1. **正例**：fixture 服务返回临时库绝对路径 → SELECT 返回 JSON，行数正确。
2. **同名两库不错读**（大獭点名场景）：`dirA/data/otter-buddy.db` 与 `dirB/data/otter-buddy.db` 内容不同，fixture 声明 dirB 绝对路径 → 返回 dirB 的数据，dirA 文件零接触（内容/mtime 不变）。
3. **授权失败三态**：401 / 403 / 连接拒绝 → 各非零退出、不读任何库、报错含状态。
4. **缺 `dbPathAbsolute` 字段**（旧服务模拟）→ 非零退出「服务版本过旧」，不读库。
5. **非绝对路径** → 拒绝。
6. **非直连传输**（N1 钉）：fixture 返回 302 重定向 → 不跟随、报错；注入代理环境变量 → 请求仍直连回环（fixture 断言收到身份头且来源未被代理改写）。
7. **目标不存在**（含通配符形态字面路径）→ 非零退出、不创建文件（11/26、12/1 回归钉：新入口无路径输入面，钉的是「不存在即错不建文件」）。
8. **只读拒绝写**：INSERT/CREATE/DROP → 形状早错；绕形状由 readonly 兜底 SQLITE_READONLY。
9. **多语句 / 行数截断 / CLI 未知参数** → 各非零退出或截断标志正确。

服务侧：`buildSettingsConfig` 投影测试补 `dbPathAbsolute` 字段断言（含相对配置解析为绝对的用例）。

### 真机只读核对（实现阶段）

对 hub 活实例端到端跑一次正例（`SELECT count(*) FROM sqlite_master`）——授权链 + 绝对路径 + 只读打开全链路，输出计入 PR Verification。

### 机械假设实测记录（方案阶段已完成，临时目录，已清理）

better-sqlite3@^13：missing+fileMustExist 抛 `SQLITE_CANTOPEN` 且不建文件；多语句 `prepare` 抛错；readonly 连接上 INSERT 抛 `SQLITE_READONLY`；`pragma_table_info` 表值函数在 SELECT 内可用。

## 实现自检结果（2026-12-03，实现者自报）

### 失败用例证据（bugfix）

- **修复前**（临时目录 `/tmp/qdbro-repro-*`，已清理）：`sqlite3 "$T/data/*.sqlite*" "SELECT 1"` → exit=0 且创建 0 字节 `*.sqlite*`；`sqlite3 "$T/data/otter-buddy.sqlite" ".schema snapshots"` → exit=0 且创建 0 字节 `otter-buddy.sqlite`（两起事故机制实验室复现）。对照：`sqlite3 -readonly <不存在>` → exit=1 不创建。
- **修复后**：新入口对「服务自报的不存在路径」→ 非零退出 + 「库文件不存在」+ 断言未创建（测试「目标不存在 → 报错且不创建文件」覆盖，含通配符字面形态）。

### 验证执行记录

| 项 | 结果 |
|---|---|
| 新增/受影响测试 | `tests/scripts/query-system-db.test.ts` 15 条 + `tests/bootstrap/settings-projection.test.ts` 2 条 + `tests/api/settings.test.ts` 5 条，22/22 绿 |
| 全量 A 类 | `npm test`：561 文件 7259/7259 绿（首轮 1 失败 = #791 纪律锁测试锁定旧纪律文本，属本特性计划内迁移——测试意图（先确认在用库+双源验证）保留、断言更新为入口形态，复跑全绿） |
| tsc / eslint | `npx tsc --noEmit` 0 error；改动文件 eslint 0 error |
| lint 套件 | lint:skills OK / lint:prompt-anchors 通过 / lint:prompt-size 0 超预算 / lint:capability OK（81≤81）/ lint:tests OK（allow-ddl 上限 20→21，理由入 lint 注释）/ lint:intent 1/1 |
| 真机只读核对 | worktree 脚本对 hub 活实例跑一次：旧版服务缺 `dbPathAbsolute` → 正确拒绝「服务版本过旧」exit 1（同时实证授权链可达 200、拒绝对旧服务回退猜相对路径）；data/ 目录核对零新增文件 |
| Golden Gate | **环境阻塞，如实不报成功**：专用测试配置隔离已核实（base=config.test.yaml：__TMPDIR__ 库/port 0/本地 embedding/收紧熔断；local overlay 仅 llm 段指向测试提供方端点；不指回活数据；工作副本副本 gitignored）。但 a1 场景在 **worktree（17:43/17:49 两次）与主仓基线 deb78a7bd（17:54 对照）均**「等待獭消息终态超时（300000ms）」——pre-existing 环境问题（harness 等终态超时，与 LLM 端点响应有关），非本特性引入。全量 15 场景首轮 30 分钟仅推进 2 个场景（r4 同样三连超时）。结论：Golden Gate 本环境不可用，阻塞证据如上；软代码行为门禁由已通过的锚点重放评审（8/8 YES）承担 |
| 锚点重放评审（异体） | 检视獭-查库只读 17:09：8/8 VERDICT YES（坏 5 含 A1 实质相关锚点通过——权威路径自报杜绝错库、缺口必报、双源纪律原样保留）；附带发现 1 条（引号错位）已修复并加断言 |

### 最简实现检查

已过。阶梯核对：仓库已有 audit 脚本模式（readonly+fileMustExist）复用；配置解析只留 `server.port` 单标量（dist loadConfig 复用被否——旧 dist 语义漂移风险，见设计取舍）；传输用 stdlib `node:http`（零新依赖）。

### 负面向验收（本次破坏了什么旧契约）

- 每日体检模板的「裸 curl /api/settings 取 dbPath」约定被替换（该写法实际已 401 失效——本特性是修死条款不是破坏活条款）；#791 纪律锁测试同步迁移，教训意图保留。
- settings DTO 纯增量字段，旧消费方（web 前端）不读不受影响。
- 不绕过任何既有保护：鉴权复用既有声明式通道（未放宽），守卫零改动。

## 独立审视处置记录

### 重放后修复（17:10 大獭批）

- 引号错位修复：`daily-health-check.md` pending 滞留命令补闭合引号（`'-24 hours')"`）；四条迁移命令逐一静态核对引号/反引号平衡（grep 提取全部 code span 验证）。
- 新增断言：纪律锁测试补「查库入口命令引号闭合」用例（code span 内双引号数为偶），同类错位可被机械拦截；8/8 绿。
- A1 双源核验纪律原样保留（重放评审确认项）。

### 第 4 轮（代码审视 PR #2108，大獭批 N1/N2 + 补发现，均「接受，更好」）

- **N1（代理继承风险）**：`http.request` 缺省走 globalAgent，Node ≥24.5 启用环境代理支持时 globalAgent 会读代理配置——不是只改注释：显式传自建 `LOOPBACK_AGENT`（不继承代理语义），附 Node 文档依据注释；测试加 globalAgent `addRequest` 哨兵（被调即炸），保留不跟随跳转与环境代理直连断言。
- **N2（非 JSON 防御分支无覆盖）**：补「2xx 但非 JSON → 报错且不回显响应正文」用例（marker 字符串断言不出现在错误信息）。
- **补发现（readServerPort 静默回缺省）**：改为缺配置文件/非法 YAML/显式非法端口一律报错不发请求；仅「有效配置显式省略端口」才沿用服务同款缺省 3000。顺带实证修复：yaml `parseDocument` 默认不抛错（错误收 `doc.errors`），已显式检查。回归用例入测试。文档「定位服务」按实际行为改写。

### 第 1 轮（大獭方案审查 15:38，四点）
撤销初稿「机制未命中」自判 → 命中「新增跨模块调用路径」，补四问+准入三问、重对抗门；撤销 config 解析+锁文件三证设计初稿；CLI 撤 `--db/--config`；发现层按实际触发 skill 核实。处置见 r2 版 diff。

### 第 2 轮（检视獭-查库只读 r2 审视 15:56，2 严重 + 2 建议，重对抗门「方向治本但不达准」）
- 发现 1（settings 裸 curl 401，严重）→ **接受，更好**：改用既有本机声明式身份通道（真机实测 bare 401 / 声明头 200）；测试补授权失败三态。附带确认 daily-health-check.md:10 裸 curl 纪律已失效，本特性迁移时修正。
- 发现 2（cwd 未锚定，严重）→ **接受，更好**：服务自报绝对路径（settings +`dbPathAbsolute`），脚本不 resolve、不回退；同名两库用例入验收。
- 发现 3（锁文件弱代理，建议）→ **接受，更好**：锁文件/PID 全撤出判据。
- 发现 4（复刻事实源，建议）→ **接受，更好**：撤 `database.path` YAML 解析；仅留 `server.port` 定位（声明维护债）。

### 第 3 轮（检视獭 delta 复核 16:11，重对抗门「确认治本且达准」，2 建议级新增）
- N1（身份头可能经环境代理带出本站）→ **接受，更好**：脚本固定回环直连（裸 `http.get`）、显式禁代理与重定向、超时/非 2xx 报错；测试钉「重定向不跟随 + 代理环境下身份头不出站」。
- N2（「端口一致即同一实例」把端口当身份）→ **接受，更好**：表述修正为「端口仅寻址、不构成实例身份；问谁谁答；严格认主需另立实例身份机制（不在本特性范围）」。

## 改动范围

| 文件 | 操作 | 说明 |
|---|---|---|
| `src/bootstrap/controllers.ts` | M | `buildSettingsConfig` += `dbPathAbsolute: path.resolve(appConfig.db.path)` |
| `src/interface-adapters/http/controllers/settings-controller.ts` | M | `SettingsConfig` 接口 += `dbPathAbsolute: string` |
| `api-contract/api/settings.ts` | M | `SettingsDTO` += `dbPathAbsolute: string` |
| `scripts/query-system-db.mjs` | A | 只读查询入口（问服务取权威绝对路径 / readonly+fileMustExist / 形状早错 / 行数上限；CLI 零覆盖参数，内部函数导出供测试） |
| `tests/scripts/query-system-db.test.ts` | A | 上节 8 条机械断言（fixture 服务 + 临时库） |
| `.pi/skills/core-workflow/SKILL.md` | M | 查库入口发现小节（11/26 类工作流归属） |
| `.pi/skills/troubleshooting/SKILL.md` | M | 查库入口发现小节（12/1 类工作流归属） |
| `prompts/scheduled/daily-health-check.md` | M | 第 10 行修正（原裸 curl 已 401 失效 → 指向脚本） |
| `docs/features/2026/12/09/F20261209qdbro-sqlite-inspection-readonly.md` | A | 本文档 |

## 12/09 救活与定稿顺延

- **接管**：原驱动对话超过 24 小时无活动，搭档在对话 a23f0f4a 选择全做方案，由开发獭-2114 接续；PR Driver 与接管声明已更新。
- **main 对齐**：四个原提交无冲突 rebase 到 `35f51245f`（含 #2114 与 #2142）。自动合并保留 #2142 的证据落点约定与 prompt 预算，同时保留本 PR 的只读查库入口；目标、纪律锁与日期测试 5 文件 64 用例全绿，build 与 prompt 体积闸通过。
- **定稿改名**：按 F20260914prdb 与 F20261103prdbg，在合入前把 PR 标题、特性文档路径、frontmatter `id`/`created_at` 和运行时旧版本提示统一顺延至 2026-12-09。旧分支名与中间提交标题保留历史；#2142 已合入文档中的创建日编号是历史快照，按历史文档不可变规则保留。
- **验收边界**：既有三轮代码审视发现全部闭环；Golden Gate 继续按原主仓同错证据标为环境阻塞、非通过，不因 rebase 或改名改写历史。
