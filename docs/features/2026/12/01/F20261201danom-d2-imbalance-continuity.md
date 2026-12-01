---
id: F20261201danom
title: D2 失衡惩罚连续化：布尔阶跃致单日 ±20 破带误报（#2021 排查修复）
summary: D2 的 bugfix:feature 失衡项从布尔阶跃（ratio≥2 全扣 20）改为连续惩罚（2.0 起线性爬升、2.5 封顶 20），压线微扰从 ±20 分降回 ±4 分内；attribution 补比值与扣分明细；日报噪声带对照补反向指标方向判定。
change_type: fix
capability_test: "tests/usecases/health/d2-imbalance-continuity.test.ts + tests/usecases/health/health-score.test.ts（60 用例全绿）"
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
created_at: 2026-12-01
modules:
  - src/usecases/health/health-score.ts
  - tests/usecases/health/health-score.test.ts
  - tests/usecases/health/d2-imbalance-continuity.test.ts
  - prompts/scheduled/daily-health-check.md
causal_links:
  - F20260920hcal（D2 返工率公式与失衡扣 20 的搭档裁决原点）
  - F20260829hscx（五维健康分引擎）
  - "#2021（本排查对应的 issue）"
intent:
  problem: "D2 的 bugfix:feature 失衡项是布尔阶跃（ratio≥2 全扣 20），ratio 压线时单日翻转造成 D2 ±20 分跳变（11-23/11-24 实测 7.75→26.38），超噪声带误报 issue"
  expected_effect: "压线邻域（ratio 2.0±0.1）微扰的 D2 日间跳幅 ≤4 分；ratio 2.5 以上惩罚仍为 20 分封顶与原布尔等值；attribution 含比值与扣分数"
  verify_by:
    type: capability_test
---

# D2 失衡惩罚连续化（#2021）

## 预注册（动手前冻结，troubleshooting 步骤 1）

- **预期根因方向**：D2 从 7.75 跳 26.38 是口径效应——失衡布尔项（±20 阶跃）在 bugfix:feature 比压线时翻转是主力，reworkRate 本身变动不大。
- **验证标准**：用快照元数据反推公式各分量能精确命中快照值（误差 0）；找到 Feature Update 或不同根因计入「重复修复」的具体实例。
- **放弃条件**：证据显示同一缺陷在同一模块真实反复修复 → 放弃口径假设，回模块立项。

**预期 vs 实际对照**：命中。失衡阶跃为主力（+20 分中占 18.6 净跳幅的全部方向性变化），reworkRate 微涨 0.55pp 是次因（−1.4 分）；未发现 Feature Update 混入重复修复计数（bug_recurrence 信号口径只数 BugFix，Feature Update 仅进 evidence 时间轴展示）。

## 案发现场

`health_snapshots` 实测（2026-11-25 issue #2021 立案）：D2 近 7 日序列 2.54 / 4.13 / 4.30 / 6.12 / 6.79 / 7.75 → **11-24 单日跳 26.38**（+18.62），超噪声带上带触发 issue。

## 排查结论（三窗口重放，误差 0）

用 dist 编译产物全链路重放（collectGitLogWithFiles → parseCommits → calculateMetrics → D2 公式），窗口端点枚举校准到快照值：

| 快照日 | 扫描时刻(UTC) | bugfix:feature | 失衡(旧口径) | reworkRate | D2 快照 | 重放 |
|---|---|---|---|---|---|---|
| 11-22 | 11-22T11:15Z | 268:133=2.0150 | 触发（−20） | 29.28% | 6.7896 | ✓ |
| 11-23 | 11-23T08:00Z | 264:131=2.0153 | 触发（−20） | 28.90% | 7.7535 | ✓ |
| 11-24 | 11-24T12:00Z | 269:139=1.9353 | **解除（−0）** | 29.45% | 26.3771 | ✓ |

**根因（主，+20 分）**：`scoreD2` 的失衡项是布尔阶跃——`isImbalanceTriggered`（原 src/usecases/health/health-score.ts:156）ratio≥2 全额扣 20。11-23 ratio 压线 2.0153（仅超阈值 0.015，约 1 个 commit 的当量），11-24 集中合入 6 个 BugFix + 8 个 feature 类 commit 后跌破 2.0（1.9353）→ 扣分瞬间消失，D2 +20。

**次因（−1.4 分）**：reworkRate 28.90%→29.45%。11-23T10Z~11-24T16Z 右端新增 6 个 BugFix PR（#1992/#1995/#2004/#2009/#2011/#2014）：分母 +27 文件、分子 +13 文件。13 个「返工文件」中高扇入共享文件占大头（tool-factory.ts 23→25、clients.ts 3→5、pi-session-factory.ts 20→22、sqlite-memory-repository.ts 6→8）——**不同根因的 bugfix 各碰一次同文件即计「返工」**，这是该指标的定义性行为（宏观统计口径），非误计；左端滚出 0 个 commit，无对冲干扰。

**分流（真实复发 vs 口径效应）**：6 个 PR 主题各异（durable 前世/prompt 收口/池复用/connector 配对码/检索降级/memory 向量 CAS），无同根因系列。RHI bug_recurrence 信号（#688/#690/#691）计数口径只含 BugFix commit 且同 PR 去重（detect-signals.ts collectBugfixByFile），evidence_detail 中的 Feature Update 是展示时间轴不进计数；#688 三次修复主题不同，属「跨 issue 分散热点」（warning 级），信号 severity 分级已正确处理。**结论：纯口径效应，无真实复发。**

**告警机制缺陷**：D2 是反向指标（越高越健康），但本次跳变是口径缺陷（布尔阶跃）造成的分数畸变而非改善——噪声带规则不分方向把它当 bug 上报，是误报；反向指标的真实改善型上涨不应立案，但大跳幅需保留口径核查出口。

## 修复方案（修法决策树①，既有语义内修）

1. **失衡惩罚连续化**（health-score.ts）：`isImbalanceTriggered`（布尔）→ `imbalancePenalty(bugfix, feature)` = `clamp((ratio−2)×40, 0, 20)`。锚点：2.0→0、2.125→5、2.25→10、**2.5→20 封顶（与原布尔全额等值）**。
   **如实声明（检视修正）：这是惩罚幅度的实质变化，不是纯技术修**——判失衡阈值（≥2）语义不变，但 2.0~2.5 区间的扣分从「压线即罚满 20」变为线性爬升（2.0 扣 0、2.015 扣 0.6）；≥2.5 与原布尔全额等值。设计判断：压线失衡（程度轻微）不该承受与重度失衡同额的惩罚——但此为搭档裁决公式的实质修改，**随 PR 终审呈搭档确认新基线**。
2. **attribution 带明细并落快照**：失衡归因从「bugfix:feature ≥2 失衡」改为「bugfix:feature 2.50 失衡（−20.0 分）」；且 buildHealthIndexRows 的**维度行补 metadata（attribution）**——此前只有 overall 行落归因，D2 非最低维度时快照无任何明细可查（本次排查只能重放反推的根因之一）。修复后任何维度非满分都能从 health_snapshots.metadata 直接读归因。
3. **噪声带方向判定**（daily-health-check.md）：反向指标涨超带=「改善」不立案（跳幅 >10 分仍核口径——口径缺陷也能造成上涨，防止本次同类告警被新规则抑制）；跌超带按异常处理。

**机制识别检查点**：无新增配置/生命周期/定时任务/信号类型/持久化/记忆性决策分支/跨模块调用——纯函数改写，`narrow-fix`。

## 验证

**Golden Gate 落账记录**（检视修正后按现行口径执行）：verify_by=capability_test 按 daily-health-check 对账段现行口径应落账不豁免（检视獭指出首版豁免声明所引口径为旧版）。已本地跑 golden 套件 selftest 层落账：`PR_NUMBER=2079 npx vitest run --config vitest.capability.config.ts tests/capability/golden/golden.capability.test.ts` → 15 场景 selftest 全过（good_ok=true/bad_ok=false），results.jsonl 含 pr:2079 记录 15 条（2026-12-01T12:11Z）。

**失败用例证据（bugfix，两层）**：
- **行为级失败证据（缺陷真实存在于生产）**：health_snapshots 实测序列 6.79→7.75→26.38（相邻扫描日跳幅 18.62，超 7 日噪声带上带）——sqlite `SELECT metric_value FROM health_snapshots WHERE metric_key='D2'` 可复验；三窗口重放精确命中（误差 0），证明跳变由布尔失衡项翻转驱动。
- **新增验证面缺失证据**：修复前 `tests/usecases/health/d2-imbalance-continuity.test.ts` 9/9 红——`imbalancePenalty` 未导出（SyntaxError 编译期失败），vitest 输出 "Test Files 1 failed (1), Tests 9 failed (9)"（2026-12-01 19:13 本地跑）。如实声明：编译期红证明的是新验证面缺失，非旧行为的断言失败；旧行为缺陷由上一条快照证据承载。修复后 9/9 绿 + health-score.test.ts 51/51 绿（60/60，19:14）；第二轮检视修复后健康域全量 367/367 绿（19:40）。

**真实数据重放对照**（新公式）：

| 快照日 | 旧 D2（快照） | 新 D2 |
|---|---|---|
| 11-22 | 6.79 | 26.19 |
| 11-23 | 7.75 | 27.14 |
| 11-24 | 26.38 | 26.38 |

新序列日间波动 ±1.6 分（自然漂移量级）；旧序列单日 +18.6（破带）。

## 影响与风险

- **历史序列口径断点**：health_snapshots 历史行不重算，切换日后新扫描用新口径——趋势图在合入日之后与历史不可直接比（11-22~24 形态的旧值 ~7 vs 新值 ~26）。**这是指标基线变更，按 issue #2021 关闭标准需搭档批准新基线**——随 PR 终审一并呈。
- D2 消费方：面板五维卡与 overall 加权（D2 权重 0.2）——压线失衡日的 overall 会相应抬升（更真实反映当日无结构突变）。
- 回滚：revert 本 PR 即恢复布尔口径，无数据迁移。

## 后续

- 合入后次日观察 D2 序列是否回到可解释区间（≤±3 分/日漂移）。
- 2026-12-31 到期回查（regression-verify）：确认噪声带对照不再因 D2 阶跃误报。
