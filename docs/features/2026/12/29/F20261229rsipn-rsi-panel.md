---
id: F20261229rsipn
title: RSI v1 软指标观察面板与独立 /rsi 健康子界面
summary: 落地经多轮异模型重对抗定稿的 RSI v4 十二项软指标（Q1–Q12）采集与独立观察面板：新增 src/usecases/rsi/ 采集层与按月 JSONL 快照（data/rsi/），复用现有 PatrolWorker 末位 PatrolDuty 1h 预热与手动 POST /api/rsi/scan（admin，共享 in-flight 互斥），独立挂载 /api/rsi/*（读面 write 档）与懒加载前端 /rsi 子界面；v1 只观察不作硬闸、无综合总分、不伪造状态机倒计时，现有 /health 页面、/api/health/* 与 health_snapshots 表零改动。
change_type: feature
created_at: 2026-12-29
created_in_conversation: cf698fdc-2cfd-46d1-9afa-d6631e8cef31
capability_test: "n/a: 纯只读观测指标与独立前端看板（不改系统提示词/模型工具路由/能力行为面），由 vitest 单测（tests/usecases/rsi/、tests/interface-adapters/http/rsi-controller.test.ts）与 web 组件测试（web/src/pages/rsi/index.test.tsx）覆盖"
modules: [src/usecases/rsi, src/interface-adapters/http/controllers, src/interface-adapters/http, src/bootstrap, web/src/pages/rsi]
tags: [rsi, observability, soft-metrics, patrol, dashboard]
intent:
  problem: "搭档 chen 要求借鉴 Clowder RSI 结合海獭真实数据形成一版可共同观察几天的 RSI 指标，并明确首个版本不作硬闸、同时重造一个独立健康子界面而不动当前健康面板。此前讨论的粗糙指标存在多处假绿/误伤风险（前端 max-lines 默认 off 却显示 0 超标、P90 被 200k 桶顶压扁掩盖超 200k 占比、t.skip 环境守卫被粗 grep 误算成漏洞、静态指标与 git 窗口基准混标、面板伪造 14 天观察倒计时）。"
  expected_effect: "海獭服务在后台 1 小时巡检末位或手动 admin 扫描时异步采集 12 项离散 level + 正交 quality 指标并落盘 data/rsi/ 按月 JSONL 与 latest.json；搭档打开 /rsi 能一眼看到机械灯数分布、本地 HEAD 与 origin/main 双基准偏差、每张卡人话归因与真实快照趋势（不足 2 点不画线）、下钻 commit/file 证据与 SOP；任何单项采集失败或过期只降级该卡质量不污染其他卡，现有 /health 与 /api/health/* 行为与 health_snapshots 表完全不变。"
  verify_by:
    type: behavior_check
---

# RSI v1 软指标观察面板与独立 /rsi 健康子界面

## 背景与目标

搭档任务原话（本对话 `cf698fdc-2cfd-46d1-9afa-d6631e8cef31`）：「你再次拉上其他两个模型，再来一轮对抗性审视，然后最终讨论出一版咱们的 rsi指标。然后开始落地实现，第一个版本，不作为硬闸，但必须顺带着做好 健康面板（可以直接重头开始新造一个子界面、不动当前的健康面板），然后运行几天，咱们一起来观察指标实践情况」。

方案期经观复（glm-flash）、听澜（XIAO-GPT）两个异模型多轮独立对抗审视与 delta 复核收敛出 v4 定稿（对话工作区 `discussion/06-rsi-v4-final-spec.md`、双 delta 报告 `discussion/delta-rsi-v4-guanfu.md` 与 `discussion/delta-rsi-v4-tinglan.md` 均判定通过）。本特性把该定稿实现为可运行、可下钻、可诚实降级的 v1 软指标面板。

目标边界（硬约束）：
1. **v1 不作硬闸**：不拦 CI、不拦 BugFix 修复、不拦 PR 合入、不自动派单给海獭。
2. **零触碰现有健康面板**：不改 `web/src/pages/health/` 任何文件、不改 `/api/health/*` 路由与控制逻辑、不写 `health_snapshots` 表。
3. **诚实优先于好看**：无综合健康总分；`level`（red/orange/yellow/blue/green/unknown）与 `quality`（ok/partial/stale/unavailable/insufficient）正交；未采集/样本不足不填 0 假绿；v1 无持久化状态机，严禁伪造「48h 倒计时 / 14 天观察第 N 天 / 已自动摘牌」。

## 方案设计

### 1. 目录与边界（为什么不用 `health_snapshots` 也不建 SQLite 表）

- 现有 `HealthReport` 在 `src/usecases/health/health-report.ts` 调用 `snapshotRepo.replaceForDate(snapshotDate, rows)` 不传 `metricType`，`health-snapshot-repository.ts` 对应实现在事务内先执行 `DELETE FROM health_snapshots WHERE snapshot_date = ?`——若 RSI 把快照寄存在该表，每次旧健康报告生成都会把当天 RSI 行抹掉。故听澜在 v4 delta 阶段撤回了复用 `health_snapshots` 的建议。
- 新建独立目录 `src/usecases/rsi/`（采集器、纯函数、共享 JSONL 直方图解析器、快照仓库、`RsiScanService`）与独立控制器 `src/interface-adapters/http/controllers/rsi-controller.ts`。
- 快照落盘在 `<dataDir>/rsi/`（主进程 `dataDir` 下的 `rsi/` 子目录）：按月 append-only `snapshots-YYYY-MM.jsonl`（每行一份完整 `RsiSnapshot` JSON），`latest.json` 采用「写 `.tmp-<pid>-<seq>` 临时文件后 `rename`」原子覆盖供 overview 毫秒级读取；`writeSnapshot` 内部串行 Promise 链防并发交错脏行；`initAndCleanup` 每次扫描清理 mtime 超过 90 天的月文件。零新增数据库表与 schema 迁移。
- 路由在 `src/interface-adapters/http/router.ts` 以可选 `controllers.rsi` 独立注册（未注入时不挂路由，最小测试 `Controllers` 桩不受影响）；`src/bootstrap/controllers.ts` 增加可选 `rsiScanService` 依赖接线；`src/app.ts` 构造 `RsiScanService`（真实模型 `handoffThresholdTokens`/`contextWindow`/SDK reserve 来自模型配置与 registry、`listAllToolSummaries()` 提供工具描述字节、`ResourceLoader.getSkills()` 提供 skill 索引文本）并注册进现有 `PatrolWorker`。

### 2. 进程模型、调度与性能（防主进程假死）

- **外部命令全部异步子进程**（`src/usecases/rsi/exec.ts` 封装异步 `execFile`，支持超时与 `allowExitCodes`）：
  - Q1 ESLint：`process.execPath` + `node_modules/eslint/bin/eslint.js`，`--no-inline-config` + `--rule` 显式注入 `max-lines`（max 450，跳空白与注释）与 `max-lines-per-function`（max 60），`--format json`，超时 120s；先单独跑一次带完全相同 `--rule` 参数的 `--print-config <前端文件>` 校验 `rules.rules['max-lines'][0] !== 0`（兼容数字 severity `2`）。实测全量 ESLint 约 12.6s，若在主进程用同步 Node API 跑会冻结 HTTP/SSE/模型流，故严禁主进程内同步执行。
  - git 命令超时 30s；Q4/Q5/Q6/Q7 **共用一次** `git log --first-parent -M --diff-merges=first-parent -n 400 --numstat` 子进程解析结果在内存重放，禁止逐 commit `git show`。
  - Q9 GitHub Jobs API 通过 `gh api` 子进程拉取，超时 60s，分页硬上限 ≤12 页，成功结果 4h TTL 缓存，过期前不重复打 GitHub API。
- **调度不自造常驻定时器**：实现 `PatrolDuty` 接口的 `{ name: 'rsi-scan', run: () => rsiScanService.scanOnce() }` 追加在 `app.ts` 现有 `PatrolWorker` `duties` 数组最后一位——PatrolWorker 串行 `for await` 执行，放最后保证 RSI 的十几秒扫描不拖延排在前面的 scheduler-reconcile、RHI 等职责；复用 PatrolWorker 的 1h 周期、`unref`、停机等待 in-flight 以及 `startRhiWorker` 测试开关。扫描区间若 HEAD 变化记录于快照元信息，读面如实标 codeRef。
- **互斥**：`RsiScanService.scanOnce()` 以共享 `inflight` Promise 互斥去重，手动扫描、1h duty、首屏冷启动后台扫描并发触发只跑一趟；`requestManualScan()` 立即返回 `{ started, scanning }` 供 HTTP 202 异步响应。
- **Q1 与 Q4–Q7 的双 codeRef 基准**：静态/AST 扫描（Q1/Q2/Q3/Q8 及 Q11 静态部分）扫 `process.cwd()` 工作树，锚 `HEAD`；git 窗口（Q4–Q7）锚本地 `origin/main`（不主动 `git fetch` 改 git 状态）；顶部横幅并列展示工作区 HEAD sha、`origin/main` sha 与 `HEAD..origin/main` 落后/领先笔数。

### 3. 12 项指标口径与阈值（与 v4 定稿一致）

| ID | 名称与基准 | 主灯核心口径 | 当前/初始基线说明 |
|---|---|---|---|
| Q1 | 文件与函数规模（本地 HEAD） | 业务 `src/**/*.ts` 与 `web/src/**/*.{ts,tsx}` 排除测试与 `.d.ts`，`--no-inline-config` 有效行 >450 文件与 >60 行函数；7d 基线外新超线文件 red；首周超 32 黄、≤32 绿（增量积累中）；存量 ΔL>50 或函数净增>0 黄 | 基线 32（后端 19 + 前端 13）；`rulesActive=false` 强制 unavailable |
| Q2 | 前端组件状态复杂度（本地 HEAD） | AST 统计组件函数体直接 `useState(S)`/`useEffect(E)`（排除自定义 hook 与非组件），热点线 S≥25 或 S+E≥15；有 7d 基线且新增热点或单组件 S+E 净增 ≥5 黄；存量热点蓝标 | 识别出的合规组件数分母；分母 0 判 unavailable 禁绿 |
| Q3 | 新增运行时文件环（本地 HEAD） | AST 值引用图（剔除 `import type`/`export type`）求 SCC，剔除聚合桶伪环；基线外新环 red；基线 1 组存量环在则蓝标、消除则绿 | 基线 B0 = `remote-execution-env.ts`/`remote-reader-proxies.ts`/`remote-execution-machine.ts` 环；`trendKind: 'none'` 慢变量不画平线 |
| Q4 | 反复返工文件（origin/main 7d） | `add+del<10` 微触碰不计 touch 也不刷新 lastTouch；rework = 序号差 ≤20 且（标题命中 `BugFix` 或含「修复」或 `deleted>=20`）；rework≥8 橙、5–7 黄；`fixCount` 仅展示不进阈值；已删文件与窗外交叠不计 | 灯只由机械 reworkCount 决定；卡面固定标注「会诊与 14 天观察由大獭人工推动；滑出窗口转绿 ≠ 根因已根治」 |
| Q5 | 短期推翻重写率 churn（origin/main） | 未按 7d 过滤的原始序列末尾 20 笔，先算 shortDel（seqGap≤15 删除行）后更新 lastTouch；`churnRate = shortDel/winBizAdd`；`winBizAdd>=500 且 mass20>0` 时 churn≥45% 橙、≥35% 黄；净出清 `mass20<=0` 免灯 | 窗口不足 20 笔或无新增行 → unknown + insufficient |
| Q6 | 跨业务域影响半径（origin/main 7d） | 13 垂直业务域最长前缀映射 + 2 横向公共层单列；`C_biz>=3` 蓝标；`tagDrift` 仅标题第二段 `[域]` 标签可映射垂直域时计算（非标签域毛行/vTot），`>=50% 且 vTot>=200` 黄标；无映射标签 `tagDrift=null` | 不催拆 PR；不读 PR body 伪造自动消标，随 7d 滚动窗自然更新 |
| Q7 | 单 PR 体量与借修复大改（origin/main 7d） | 业务 `netBizLoc = Σ(add-del)`（排除测试与 `.d.ts`，测试净增 `testNetLoc` 单列）；普通 `netBizLoc>800` 黄；`BugFix` 且 `netBizLoc>500` 橙（优先级高于黄） | 纯软提示不拦合入 |
| Q8 | 测试跳过与豁免压制（本地 HEAD） | TS AST 匹配属性名 `skip`/`todo`（含 `t.skip`/`vitestCtx.skip`），首参非文本非回调条件或祖先 `If` 守卫归条件跳过；主灯只盯默认 CI（`tests/**/*.test.ts` 且非 `tests/capability/`）无条件跳过（基线 0，>0 或毛新增黄） | 非 CI 无条件跳过与初始 2 处 capability 基线比毛新增；`skipIf`/`runIf` 仅附列；行内 ts-ignore/eslint-disable 比上次快照毛新增（首周只展示存量） |
| Q9 | CI 验证耗时（GitHub Jobs API） | `Run tests` step（含 pretest lint）recent5 成功 push run 中位 vs 剔除近 5 次后 4 周 base4w 中位（样本需 ≥10）；涨幅 ≥20% 且 ≥60s 黄；4h TTL | 样本不足或 gh/API 失败 → insufficient/unavailable，不填 0 不亮假绿 |
| Q10 | 工具耗时退化（本地 metrics） | 共享 `metrics-parser.ts`：字符串 `le:'+Inf'` 桶算 `n`（跳过无 `le` 的 `_sum`/`_count` 撞键行）、序列级原子丢弃回退重启对、跳过 `dt>15min` 空档、首现 prev=0；近 2h `[T-2h,T]` vs 前 22h `[T-24h,T-2h]`；n2≥20 且 nBase≥100 才达标，P90 涨 ≥50% 且 ≥500ms 黄 | 0 个工具达标 → unknown + insufficient；低频工具只展示不混绿；`dataTimestamp` 超 15min → stale |
| Q11 | 上下文预算（metrics + 静态） | `over200kRatio = (Δ(+Inf) - Δ(le=200000)) / Δ(+Inf)`（避开被 200k 桶顶压扁的 P90），任一 24h n≥20 模型占比 ≥20% 且覆盖 ≥50% 黄；`skillsIndexBytes>12000` 或较 7d 增 ≥20% 黄；3 核心 md 7d 净增 >2000B 黄；压缩次数过滤 `aborted !== 'true'` 仅附列 | 展示真实 handoffThresholdTokens（如 k3.2 240k）与 SDK 兜底 `contextWindow - 50000`（212,144）线；低频模型只列读数 |
| Q12 | 数据缺失与过期诚实（自诚实） | 统计 Q1–Q11 quality 并计入自身三元组自检：有 unavailable/stale 黄、仅 partial/insufficient 蓝、全 ok 绿；输出双基准 notes 与 `nonOkList` | 固定分母 12；`levelCounts` 排除 unavailable 卡（前端单独报「未采集」数）；永不产综合分 |

**假绿拦截与读时降级（`staleness.ts`）**：
- 写时（`runOneCollector`）：`applyFalseGreenGuard` 拦截 Q1 `rulesActive !== true`、业务绿但 `quality==='unavailable'`、分母 `<=0` 却亮绿、缺 `codeRef`/`collectedAt` 三元组（降 partial）。
- 采集器抛错（`fallbackOnCollectorError`）：上轮存在有效结果（分母 >0 且非 unavailable）时沿用上轮值并置 `quality:'stale'`、reason 写明失败原因，分母不改成 0；首轮无旧值返回 `unavailable`。
- 读时（`getOverview` → `applyStalenessAtRead`）：静态类采集超 2h 或本地 HEAD 已变、git 窗口类超 2h 或 `origin/main` 自统计 codeRef 前进 ≥5 笔、Q10/Q11 的 `dataTimestamp` 超 15 分钟、Q9 超 4h TTL → 改 `quality:'stale'` 并在 reason/summary 标「过期快照待复验」，保留业务 level 数值供参考。

### 4. HTTP 接口与身份策略

| 方法 | 路径 | 鉴权 policy | 行为 |
|---|---|---|---|
| GET | `/api/rsi/overview` | `write`（并入 `activity|health|rsi` 读面规则） | 读 `latest.json` + 实时 refs 做读时 stale 与重算 Q12；无快照时若允许自动启动则后台触发 `scanOnce()` 并立即返回 `{ status:'collecting', snapshot:null }` |
| GET | `/api/rsi/history?days=7` | `write` | 读取覆盖区间的按月 JSONL（days 收敛到 1–90），返回 `[{ collectedAt, values: { Qx: primaryNumber } }]`（排除 unavailable 点） |
| GET | `/api/rsi/detail?metric=Qx` | `write` | `metric` 不在 Q1–Q12（含缺失、小写 `q1`）直接 400；合法返回该卡最新结果与 7d 数值序列 |
| POST | `/api/rsi/scan` | `admin`（显式规则 `POST ^/api/rsi/scan$`） | 默认 `requestManualScan()` 异步触发返回 **202** `{ ok:true, started, scanning }`；`?wait=1` 同步 `await scanOnce()` 返回 **200** `{ ok:true, started:true, scanning:false, collectedAt }` |

- `POST /api/rsi/scan` 设为 `admin` 是因为它会触发全量 ESLint（~12s CPU）与多路 git/gh 子进程扫描，属重负载操作，档位与现有 `POST /api/health/scan` 对齐。前端「立即重算」与卡片内「立即重算」按钮统一走异步 POST（202 立即返回），随后靠每 2.5s 轮询 `overview` 直到 `scanning=false` 拿到结果，不在前端阻塞长请求，并避免等待超时。
- 身份中间件通用读规则限定 `methods: ["GET","HEAD"]`，不会覆盖 POST；scan admin 规则置于兜底之前，矩阵测试已钉住 GET/HEAD=write、POST scan=admin。

### 5. 前端 `/rsi` 独立子界面信息架构

- 路由：`api-contract/web/pages.ts` 的 `SPA_ROUTES` 在 `/health` 后新增 `{ path: "/rsi", label: "RSI 观察" }`；服务端 SPA fallback 直接覆盖（`server-static-routes.test.ts` 动态遍历所有 `SPA_ROUTES` 验证深链接 200 返回 `index.html`）。`web/src/main.tsx` 懒加载 `./pages/rsi/index`；`TopBar.tsx` 图标映射加 `Gauge` 图标。
- 前端不 import `pages/health/` 任何内部组件；DTO 在 `web/src/api/client.ts` 按后端契约声明镜像（纯类型 + 四个 `request` 封装，避免跨边界运行时引用）。
- 首屏两条横幅 + 固定标识：
  1. 状态归因横幅：`N 项正常 · M 项需留意 · K 项优先处理`（附 `U 项未采集`），明示公式 `green / blue+yellow+unknown / red+orange` 与「非综合健康总分」，并展示 `quality=ok` 计数。
  2. 基准与新鲜度横幅：采集时间、扫描耗时、本地 HEAD 与 `origin/main` 短 sha、落后/领先笔数；落后 >0 时显示琥珀色提示说明「静态扫 HEAD、git 窗口扫 origin/main」。右上角常驻「观察期 v1 · 软指标不作硬闸（不拦 CI / BugFix / PR 合入）」。
- 分组与信号优先：按 A/B/C/D 四组渲染，组内按 `red > orange > yellow > blue > unknown > green` 排序（unavailable 灰卡排在非绿之后）。默认开启「绿灯折叠为精简行」（一行显示 Q 编号、绿灯、主数值与归因，点击展开完整卡），另提供「只看非绿信号」开关。
- 每卡四层：灯色与 quality 徽标（unavailable 时不渲染业务 level 徽标，灰显原因和「立即重算」按钮）→ 人话归因 `summary` → 主数值 + 趋势区（`trendKind==='line'` 且真实快照点 ≥2 才画纯 SVG sparkline；不足 2 点显示「趋势积累中 N 个点（不足 2 点不画线）」；`trendKind==='none'` 如 Q3 显示慢变量说明与距上次变化时间）→ 点击展开下钻抽屉（反映什么、精确计算、3–4 步处理 SOP、根治/退出标准、分母口径、后端 `details` 结构化表格；Q4 `reworkEvents` 支持一键复制 `git show` 复验命令）。
- Q4 卡片在收起态也固定显示「会诊与 14 天观察由大獭人工推动；滑出窗口转绿 ≠ 根因已根治（v1 无持久化倒计时/自动摘牌状态机）」。

## 设计取舍与机制自审

| 取舍点 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| 快照存储介质 | `<dataDir>/rsi/` 按月 JSONL + 原子写 `latest.json` | 复用 `health_snapshots` 表 / 新建 SQLite 表 | `health_snapshots` 会被 `replaceForDate` 按日整表 DELETE 抹掉；新建 SQLite 表引入 schema 迁移维护债，而 v1 只需读最新 + 7–90 天序列 |
| 定时采集入口 | 复用现有 `PatrolWorker` 末位 `PatrolDuty` | 自造 `setInterval` 或 cron 定时任务 | 遵循闹钟瘦身裁决：复用 1h 定时器、`unref`、stop 等待与 `startRhiWorker` 测试开关，零新增常驻闹钟 |
| ESLint 执行方式 | 异步 `execFile` 子进程 + `--rule` + `--no-inline-config` + `--print-config` 验证 | 主进程 `new ESLint()` API / 直接读仓库 `npm run lint` | 主进程 Node API 同步冻结事件循环 ~12s；仓库默认配置对 `web/src` 的 `max-lines` 为 off 且无 `--no-inline-config` 穿透豁免 |
| Q11 水位灯分子 | `over200kRatio = (infΔ - le200kΔ)/infΔ` | `histogram_quantile` 的 P90 | `agent_context_tokens` 最高有限桶就是 200k，超 200k 样本全进 `+Inf`，P90 恒被压成 200,000 假绿 |
| 会诊与观察进度 | 面板只展示实时机械返工读数 + 固定人工推动声明 | 实现数据库观察状态机 / 前端按首次见灯时间倒计时 | 返工窗口滚动与「根因是否除净」不是同一语义，无持久化落账时倒计时和自动摘牌都是伪造状态 |
| Q12 定位 | 独立自诚实卡（分母固定 12 个核心指标），无总分 | 给 12 项加权算一个 RSI 总分 | 加权总分会掩盖红灯（如安全/返工红灯被其他 9 盏绿灯平均掉），且本阶段没有证据支持权重 |

### 机制识别检查点与机制预算四问

本特性新增后台指标采集职责（PatrolDuty 新成员）、本地 JSONL 快照存储与独立 HTTP/SPA 观察面，属修法决策树④ **新增机制**（commit 声明 `Modification-Class: mechanism-addition`）。

1. **谁需要它**：
   - 搭档 chen：一眼看清代码规模膨胀、返工热点、跨域影响半径、PR 体量、测试防线、CI 耗时与上下文负载的真实状态与趋势，并能一键下钻到可复验的 commit sha / `file:line` 证据，不被无出处的健康分或假绿误导。
   - 大獭：在根因会诊（Q4/Q5）、拆巨石派单（Q1×Q4）、测试防线审查（Q8）、长会话主动换世交接（Q11）时获得量化信号与证据。
2. **失败后果（用户可感知损害）**：
   - 若采集在主进程同步跑 ESLint 会冻结整个海獭服务 >12 秒（发消息、SSE 流、HTTP 假死）——已通过异步子进程 + 超时 + in-flight 互斥消除。
   - 若面板假绿（前端 max-lines 未开显示 0 超标、样本不足亮绿、P90 桶顶封顶假绿）或伪造 14 天观察倒计时，搭档会基于虚假安全感做技术判断——已通过 `rulesActive` 校验、`over200kRatio` 精确分子、`applyFalseGreenGuard`、质量与灯色正交渲染、固定人工推动文案消除。
   - 若按粗 grep 把 48 处 `.skip` 当成漏洞派小獭「清理 skip」，会误删 42 处 `!ctx.llmAvailable` 与 4 处 `E2E_REPLICA_DATA` 环境保护阀直接跑挂测试——已通过 AST 守卫分类与默认 CI `inDefaultCi` 归属隔离消除。
3. **后续机制（新状态里什么会出错、怎么修）**：
   - `data/rsi/` 磁盘累积 → 启动时清理 mtime >90 天的月文件；单行 append + 串行写链 + `latest.json` rename 原子替换 + 读时坏行跳过。
   - 子进程超时挂起或反复手动点击叠加扫描 → ESLint 120s / git 30s / gh 60s 超时强杀；共享 `inflight` Promise 互斥；手动 POST 202 后台跑，前端每 2.5s 轻量读缓存。
   - 本地 `origin/main` ref 随时间陈旧 → 卡片标 `refName` 与 `codeRef` 短 sha、origin/main 前进 ≥5 笔自动打 stale 水印、Q9 对比 GitHub 远端 main 超 5 笔时 Q12 提示本地 ref 偏旧（不自动 `git fetch` 写状态）。
   - Q9 GitHub 限流或断网 → 单指标独立 try/catch 降级为 unavailable/stale，不影响其余 11 项；4h TTL 缓存避免每小时打 API。
   - 观察期内若某指标被证明误报多或无增量价值，允许按下方退役条件降频或撤卡，不为保指标而保指标。
4. **退役条件（非永久承诺）**：
   - **指标级**：试跑 2–4 周后若某指标人工抽看 diff 复验真阳性率 <30%，或连续 2 周无信号且无下钻价值，在复盘中从大卡撤下或降为纯下钻脚本。
   - **机制级**：若 RSI 子界面连续 30 天无查看访问，或核心信号已被后续正式机制覆盖无增量价值，移除 `app.ts` 的 `rsi-scan` duty、`src/usecases/rsi/`、`rsi-controller.ts`、`web/src/pages/rsi/`、`SPA_ROUTES` 中的 `/rsi` 项并删除运行数据目录 `data/rsi/` 即彻底卸载——零残留数据库表、零 CI 阻断逻辑。

### R8.5 准入三问与负面清单核查

1. **决策者变了么**：没有变（答案为空）。本面板只降低「了解代码与运行健康状态、定位证据」的信息成本：不自动派单、不自动审计处罚、不限制提交速率、不自动跳过测试或检查、不拦 CI 或 PR 合入。根因三分类、拆不拆 PR、换不换世、摘不摘牌全部仍由大獭与搭档决定。
2. **靠自觉还是靠守卫**：指标采集、阈值分档、离散二维状态枚举、假绿拦截（分母=0、`rulesActive=false`、坏行率/覆盖率超标降级）为机械计算并有单测覆盖；亮灯后的根因 A/B/C 分类、是否拆 PR、是否属于同根因复发属语义判断，明确标注「半机械 + 人工判断」，v1 不作硬闸、不假称机械托底。
3. **深潜成本降了吗**：降了——搭档与大獭可从汇总状态与趋势线一键下钻到超线 `file:line` 与函数名、返工 commit sha 及 `git show <sha>` 复验命令、AST 定位的精确 skip 位置与条件文本、跨域 PR 的域分布与 `tagDrift`（未映射明确为 null）、上下文超 200k 精确占比与真实 handoff/压缩参照线。
- **P0 负面清单核查（不命中）**：后台 1h `PatrolDuty` 采集只是数据缓存预热（避免打开页面现等 15–20s）与连续趋势采样，不做「自动巡检替人盯优先级、随机审计替人看、产出限速替人排优先级、自动跳过检查」。
- **为何不能用既有机制**：现有 `/health` 聚焦 RHI 五维评分与 healing 链路且搭档明确要求不动它，底层 `health_snapshots` 又有按日全表覆盖写冲突；现有 CI 硬闸只管后端单文件行数与 prompt 字节上限，不覆盖前端 `max-lines`、行内豁免穿透、返工根因、运行时工具耗时与上下文超 200k 趋势下钻。

### 第一性三关核查

1. **这事存在吗**：存在——搭档明确提出「落地 v1 RSI 软指标 + 新造独立健康子界面 + 跑几天观察」。12 项指标的分子分母均在实现前用真实仓库与真实 `data/metrics/` 数据复算验证过（例如真实 SCC 1 组 3 文件、`tool-factory.ts` rework=9 入橙、k3.2-flash 超 200k 占比约 25.5% 而 P90 恒 200,000），非凭空虚构问题。
2. **方向对吗**：候选路径为「塞进现有健康面板并写 `health_snapshots`」（被否：违反不动现有面板指令且会被 `replaceForDate` 抹表）vs「纯脚本离线报告、不做页面」（被否：搭档要求可直接观察的健康子界面）vs「独立 `/api/rsi/*` + 按月 JSONL + `/rsi` 懒加载子页 + PatrolDuty 末位预热」（采纳：边界干净、无 schema 迁移、不冻结主服务）。量化代价见下。
3. **代价认了吗**：选定方向的自身代价如实承认——① 每次全量扫描需约 15–30s 子进程 CPU（通过 1h 低频 duty、in-flight 互斥、Q9 4h 缓存摊薄）；② `data/rsi/` JSONL 每天 24 份完整快照会产生磁盘写放大（按单份约百 KB 估算每天约 2–3MB，靠 90 天文件清理兜底，若实测单份偏大后续可只落数值摘要而非全量 details）；③ 首周 7 天前对比项与长趋势处于积累期，只能看存量读数，已在 UI 明示不冒充已验证增量。

### 最简实现检查

- 复用仓库已有组件与库：图表 sparkline 直接用轻量纯 SVG（引入项目已有依赖即可，但只为 7 天单序列折线引入 recharts 会拉入额外体积与嵌套配置，且本卡已有 lucide-react 图标，故 sparkline 用纯 SVG 实现）；表格用原生 `<table>`；HTTP 客户端复用 `client.ts` 既有 `request` 包装；路由复用 `SPA_ROUTES` 单一真相源与服务端既有 SPA fallback，不新增服务端页面路由分支；后端复用 `typescript` AST（项目已依赖）、既有 `PatrolWorker`、`Logger` 与 `execFile`，未新增任何 npm 依赖或数据库依赖（已过最简检查）。

## 验收标准

| 场景 | 操作 | 预期结果（PASS/FAIL 判据） |
|---|---|---|
| `/rsi` 深链接可访问 | 启动带 `staticRoot` 的 HTTP 服务并请求 `GET /rsi` | HTTP 200 且响应体含 SPA `index.html`（`tests/bootstrap/server-static-routes.test.ts` 动态遍历 `SPA_ROUTES` 覆盖） |
| 鉴权档位正确 | 以 guest/user/admin 不同 role 请求 `GET /api/rsi/overview` 与 `POST /api/rsi/scan` | `resolvePolicy("GET","/api/rsi/overview") === "write"`，`resolvePolicy("POST","/api/rsi/scan") === "admin"`；user 档 POST scan 被中间件 403 |
| 首次冷启动不阻塞 HTTP | 无 `latest.json` 且开启自动启动时请求 `GET /api/rsi/overview` | 立即返回 HTTP 200 `{ status: "collecting", snapshot: null }`，后台扫描完成后再次读取为 `status: "ready"` |
| 手动重算互斥与异步契约 | 连续调用 `POST /api/rsi/scan` 两次或直接并发 `scanOnce()` 两次 | 共享同一 in-flight Promise、底层采集器只执行 1 次；首次手动扫描 HTTP 202 立即返回 |
| 前端规则未开拒绝假绿 | 令 `eslint --print-config` 返回 `max-lines: [0]` 跑 Q1 | 返回 `quality: "unavailable"`、`level: "unknown"`，绝不返回绿灯 |
| 分母为 0 不画绿 | 让组件扫描识别出 0 个组件或 `applyFalseGreenGuard` 输入 `denominator=0, level='green'` | 结果 `level !== 'green'`（unknown/unavailable） |
| 单指标失败不污染其他卡且不清零旧分母 | 第一轮成功（Q1 分母 692），第二轮令 Q1 collector 抛错再 `scanOnce()` | 第二轮 Q1 `quality='stale'`、`denominator=692`、`primaryNumber` 沿用上轮；其余 10 项正常刷新，Q12 反映非全 ok |
| Q6 无映射标签不算偏离 | 标题第二段 `[web]`/`[ci]` 且改动跨多个域的 commit 重放 Q6 | 该项 `tagDrift === null`，不触发 tagDrift 黄标 |
| Q8 环境守卫不被误伤 | 测试源含 `if (!ctx.llmAvailable) t.skip(...)` 与 `test.skip(!env.X, ...)` 跑 AST 扫描 | 均归为条件守卫（ifGuard/conditionArg），默认 CI 无条件跳过计数为 0，不亮黄灯 |
| Q11 不被 200k 桶顶压扁 | 构造 24h 样本中 25% 调用 `>200k`（落在 `+Inf` 与 `200000` 差值）的 metrics JSONL 跑 Q11 | `over200kRatio ≈ 0.25` 且卡片 `level === 'yellow'`；压缩次数只累计 `aborted !== 'true'` 的行 |
| 不伪造观察倒计时 | 查看 `/rsi` 的 Q4 卡片文本 | 固定出现「会诊与 14 天观察由大獭人工推动；滑出窗口转绿 ≠ 根因已根治」，无任何「剩余 X 天」或「自动摘牌」文案 |
| 现有健康面板零改动（负向声称对照证据） | 对照 `git diff origin/main -- src/usecases/health src/interface-adapters/http/controllers/health-controller.ts web/src/pages/health api-contract/health` 以及跑既有健康面板测试 | 上述既有健康目录/文件 diff 为空（`git diff --stat` 输出 0 文件）；`tests/` 下既有 `health` 相关测试与 `web` 端测试全量通过，路由 `/api/health/*` 行为等价 |

## Verification

实现与测试验证命令（在 worktree 执行；提交前与 CI 完整结果随 PR 证据包更新）：

- 类型检查：`npx tsc --noEmit`（0 错误）与 `npm --prefix web run build`（含 `tsc --noEmit` + vite 构建成功）。
- 新增后端单测：`npx vitest run tests/usecases/rsi tests/interface-adapters/http/rsi-controller.test.ts tests/interface-adapters/http/identity-middleware.test.ts tests/bootstrap/server-static-routes.test.ts` → 全绿（覆盖 Q1 假绿拦截与基线对比、Q2/Q3/Q8 AST 与守卫分类、Q4/Q5 重放边界、Q6 `tagDrift=null`、Q7 BugFix 大改、Q10 重启/首现/空档差分与低频不冒充健康、Q11 over200kRatio 与压缩过滤、JSONL 跨月/坏行/90d 清理、in-flight 互斥、失败 stale 沿用分母、读时 >2h stale、控制器 400/202/wait=1 同步返回与超时降级 202 轮询、身份矩阵）。
  - 测试驱动修复实证：编写 `RsiScanService.scanOnce` 单测时抓到 `applyReadTimeStaleness` 在 `doScan` 阶段遍历含 Q12 的 `RSI_METRIC_IDS` 而 `collected` 仅含 Q1–Q11，导致对 `undefined` 读 `quality` 使每轮真实扫描必崩（`src/usecases/rsi/scan-service.ts`）——已改为只迭代当前 `out` 中存在的键并回归验证。
- 前端单测：`cd web && npx vitest run src/pages/rsi/index.test.tsx src/components/TopBar.test.tsx` → 全绿（机械计数横幅、软闸标识、双基准落后提示、unavailable 不渲染 level 徽标、stale 水印与 insufficient 徽标、≥2 点画线/1 点积累中/Q3 慢变量不画平线、下钻 SOP 与表格、手动重算调用与首次 collecting 态）。
- 全量与快速闸实测（本地 worktree，命令在括号内，退出码均为 0）：
  - `env -u OTTER_PIXSO_TRUSTED_LOCAL npm test`：`Test Files 663 passed | 2 skipped (665)`，`Tests 8395 passed | 14 skipped (8409)`（注：宿主常驻环境变量 `OTTER_PIXSO_TRUSTED_LOCAL=1` 会让未清理 env 的既有 MCP OAuth 测试触发部署模式守卫报错，GitHub CI 无此变量，本地以 `env -u` 对齐 CI 环境验证；期间另将 `tests/app/settings-config-path.test.ts` 与 `tests/app/build-app.test.ts` 的 `startScheduler: false` 夹具补上 `startRhiWorker: false`，避免测试拆卸 `PatrolWorker.stop()` 等待首轮全量 RSI 子进程扫描超过 10s afterAll 超时，测试断言未改）。
  - `npm --prefix web test`：`Test Files 97 passed (97)`，`Tests 967 passed (967)`。
  - `env -u OTTER_PIXSO_TRUSTED_LOCAL npm run check`：exit 0（含 build、eslint 0 error、`lint:schema`、`smoke:boot`、`test:script-arg-parse`、`test:port-identity`、`test:otterbar-probe`）。
  - `npm run lint:docs`（先 `npm run build` 刷新 dist）：1305 docs OK，warnings 3（全部为存量已知枚举警告，本新文档新增 0 警告）；`node scripts/lint-intent.mjs`：本期文档 intent 与 verify_by 均 1/1；`node scripts/lint-capability-docs.mjs`：83 warnings 未超存量上限（新文档为 n/a 说明，0 新增悬空指针）；`npm run lint:criteria`、`npm run lint:skills`、`npm run lint:tool-manifest`、`npm run lint:prompt-size`、`npm run lint:date-bombs` 全部退出码 0。
- 最简实现检查：见「最简实现检查」节（复用既有依赖与路由机制，零新增 npm 包）。

## 跑几天观察期的三个可证伪问题

1. **Q4/Q5 真阳性复验**：观察期每天新触发的返工文件中，大獭抽看 commit diff 复验属于「真同根因打地鼠 / 职责过载」的比例有多少？若复验大多是误报，调整阈值或口径，而不是逼海獭多写方案。
2. **采集可用率与主服务无感**：12 项指标在 1h 自动巡检 + 手动扫描下的 `quality='ok'` 可用率是否足够高（`unavailable`/`stale` 灰标时间占比是否低），ESLint 与 git 子进程采集是否从未拖慢海獭主服务（HTTP/SSE/对话响应）？
3. **上下文与慢工具行动出口**：Q11 的 `over200kRatio` 与 Q10 慢工具提示能否在不拦任何 BugFix 的前提下帮大獭更早做主动换世交接或定位慢工具（每条黄灯是否都能落到具体动作出口，还是沦为没人看的常亮灯）？复盘不拿「绿灯比例」当成功标准。

## 文档影响面

- 新增本文件记录 RSI v1 落地与边界；现有 `/health`、RHI 与 `health_snapshots` 相关历史特性文档描述的行为未被本次改动改变（未改其代码与表），无需回改历史文档。
- 两个既有 `buildApp` 测试夹具（`tests/app/settings-config-path.test.ts`、`tests/app/build-app.test.ts`）各追加一行 `startRhiWorker: false`（纯新增无删除断言），与二者已有的 `startScheduler: false` 一致，显式关闭后台巡检使拆卸不受新增 RSI duty 影响。
- 运行数据目录 `<dataDir>/rsi/` 为新增非 git 追踪目录，不写入 git；`web/dist` 为构建产物不进 git。
