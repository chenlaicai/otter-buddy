---
id: F20261203duhri
title: 恢复健康面板对 Durable 会话的用量采集
summary: 现有 RHI 重扫读取普通 Durable 会话的实际逐模型用量和工具调用，同时保留旧 JSONL 历史。
change_type: bugfix
created_at: 2026-12-03
created_in_conversation: cf698fdc-2cfd-46d1-9afa-d6631e8cef31
modules: [health, session]
intent:
  problem: "逐模型用量和工具次数仍仅读迁移后停写的旧 JSONL，导致健康面板断档。"
  expected_effect: "在现有 RHI 重扫中合并历史 JSONL 和普通 Durable 模型记录；读取不全时保留旧快照。"
  verify_by:
    type: behavior_check
---

## 排查

- 预注册：仅采旧 JSONL 是缺数根因；用合成历史 SQLite 记录走真实应用扫描，预期修复前丢失该条用量；若扫描已产出该条用量，转查日界或报表。
- 现场：排查工作区报告 `health-token-gap-2026-12-03.md`，生产快照逐模型记录止于 11/09，11/10–12/03 的新存储有 76,927 条非零记录（仅只读排查，不作为账单对照）。基线 `eeb113b8a` 的 `src/app.ts:211,232,436` 使用不一致目录；`src/usecases/health/rhi-scan-worker.ts:295-323` 用 JSONL-only 采集同时重算用量和工具次数。

## 设计取舍（实现前）

- 大獭派工确认的边界：同一 RHI 调度、DI、窗口、快照、API；不改 per-turn 落账。app 向运行时和统计端传相同的 `sessionDir`，与写端共享 Durable 目录派生；统计端读取普通根目录中运行时本来就使用的每獭文件，不读取受限 `external/`，也不从内容猜身份。旧采集只枚举普通目录直属 JSONL，受限会话本来不是这条统计的数据来源。
- 框架读取端用只读 SQLite 投影提供异步迭代的标量调用记录（真实毫秒时间、provider/model、四类 token、费用、失败标志、工具块计数和文件归属）。不打开 Harness；SDK `SqliteStorage.open` 强制跑迁移检查，且 `scanEntries` 无日期/类型过滤、会带出整个 transcript，所以选择在单一框架适配器内约束 SQLite schema 耦合。代价是 schema 变化时要扩展该适配器；失读只发无路径诊断，不写替代值。每库一条只读连接，按主键推进有界批次、窗口内投影，生产进程让出事件循环。
- 物理 Durable entry 只评估一次，不按 head/世代/继承视图重复读；写端 reset 留在原库（`pi-session-factory.ts:632`、`durable-session.ts:503-517`），按运行时文件约定扫描而不依赖活跃账本。F20261109pidrx 的 §目标/迁移明确旧 JSONL 不导入，切换日两来源是不同调用；不以相同日/模型/时间/用量臆造重复键，不扫描非运行时目录的备份。
- 聚合还是 `date + otter + provider + model`，工具次数复用 `date → otter → count` 与发言的原有暴露维度。没有另建账本/快照/接口；发现失读整批成本/产出保留（其他扫描继续），代价是受影响时这组指标暂时不更新，不以部分值覆盖此前快照。先完整采集再跑既有失效钩子。
- 机制识别：命中跨模块调用路径；不命中配置、生命周期、任务、消息、持久层、持续决策。补现有采集缺失的数据源而不增加任何独立机制，归 `narrow-fix`。切换现有目录绑定没有移除旧格式、快照合约或保护。

## 验收标准

| 场景 | 操作 | 预期结果 |
| --- | --- | --- |
| 迁移日和 Durable 独占日 | 隔离 buildApp 经 `/api/health/scan` 后读报表及快照 | 旧/新同日均计入；隔日按真实上海时间归档；同名不同 provider 不合并，四分量/费用/失败和工具计数可复核 |
| 跨世代与重复扫描 | 同库写两个世代，复跑扫描 | 两代真实调用各计一次；复跑值不增加 |
| 负向：只读、限定域及失败保护 | 准备受限/错误路径/坏库及已有非空快照 | 不越域读取；扫描不改会话库；坏库失败可见且已有快照不被覆盖 |

## 验证

- 预期命中：以同一最终 `tests/app/build-app.test.ts` 叠到 `git archive eeb113b8a` 的隔离副本及修复 worktree，各跑 `vitest run tests/app/build-app.test.ts -t 'RHI 合并|RHI 保留'`。基线 `2 failed`：报表 `callCount=0,errorCalls=0,totalTokens=0`，而预期 `4/1/184`；当日 `total_tokens=4242` 行被换成 `fdoc_count`。修复后同命令 `2 passed`。真实 SDK 创建 fixture，包含两个物理世代，元数据跨 500 行分页、等时间戳的独立调用、以及上海零点前后各一组；读取前后 SQLite 文件内容一致。
- 验证口径取舍：最初的 provider 断言误从 `cost-output.models` 读取；该 API 合约只有 model，独立的 `model-efficiency.rows` 才按 provider + model，故只迁移该断言到正确的既有 API，不改变四个调用、184 tokens、失读保留等初始红断言，最终 fixture 回到基线复跑。未改报表合约。
- 当天快照的额外故障：装配根把 overview sink 接成按日全量删除，因此即使成本读取失败不调用其 sink，也会丢当天快照。改为 overview 自己的五种统计，同事务覆写；旧口径失效只在成功读完所有用量以后发生。已有 Cost/output 失败告警保留，不向 API 加新字段。
- 已过最简检查：复用 `better-sqlite3`、已存在日键与 `cost_output` 聚合、快照与 RHI 滚动回扫；旧 JSONL 仅需读一遍，保持其映射/丢弃畸形行/历史粗筛语义。没有新增依赖或回填作业。预估成本主要是对库内无时间索引的历史 entry 扫描，每批限定 500 个物理行、按打开时的最高 ID 止步，并在批次间交还事件循环；未在生产负载基准上复验。
- 不改会话写端内容、受限会话、每回合落账和旧历史文档。仅覆盖当前滚动窗口内能读取的记录；配置一个尚未创建的会话目录等同于空，不能从没有被保留的 SQLite 文件恢复历史。
- 回滚：revert 本 PR；不涉及源数据或 schema。回滚后旧采集缺口回归，且旧 worker 回扫可能覆盖回填快照。

## 独立检视后的处置

- 证据陈述：GitHub Actions `47098648371` 因测试改动声明缺失失败，`47099643070` 则在独立检视闭环门失败；两次都没执行整仓后端、Web 和扩展测试步骤，不能声称 CI 已覆盖全量。独立复跑确认原 head 的 33 文件、425 条相关测试通过；delta 的隔离 worktree `CI=true npm test` 退出 0，560 文件 / 7259 条后端 Vitest 通过；未包含 Web、扩展和能力测试，未运行生产扫描。日志已登记；末尾有两行 native mutex 退出诊断，测试运行器没有报告失败。
- 未归属日志：恢复普通旧 JSONL 前五个 session ID 的排障能力，不记录文件路径、原文，不涉及受限库。合成七份未知档案的用例 `vitest run tests/usecases/health/cost-output-collector.test.ts -t '只记录至多五个'` 在 `12c5a797d` 实现上为 `expected 0 to be 5`，同用例修复后通过。
