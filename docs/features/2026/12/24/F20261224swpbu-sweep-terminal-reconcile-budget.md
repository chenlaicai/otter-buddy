---
id: F20261224swpbu
title: matter_sweep 终态对账前置并限制各节明细展示条数，防超 50KB 截断丢失对账
summary: 将强制消费的终态对账段紧随横幅前置并附带 fullCoverage 布尔值；无载体、停滞、yield 候选各节明细超 20 条仅展开前 20 条并附全量计数，终态明细超 30 条仅展开前 30 条，单行标题限长 100 字；格式化逻辑拆至独立模块 matter-sweep-report.ts。
change_type: fix
capability_test: "n/a: 纯工具输出排版与截断策略修正，由真实 SQLite 仓储+工具执行测试覆盖"
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "matter_sweep 把终态对账段放在报告末尾，前面的停滞清单（上限 200 条、每条 2 行且标题不限长）、无载体清单和 yield 候选清单在积压超过数十件时即可超过单响应 50KB 显示预算，导致终态对账段与游标被截断（调 terminal_batch_size 无效）。"
  expected_effect: "单响应在 80 件长标题停滞事项或 45 件无载体事项场景下 UTF-8 字节数小于 50KB，前 50KB 内即包含完整终态对账段（本次覆盖/页数/全集扫描完整/fullCoverage=true/五态计数/游标）与终态证据明细；各列表节超 20 条时显式输出全量总数与前 20 条并注明省略件数，汇总计数与僵尸件判定仍按全量数组计算。"
  verify_by:
    type: behavior_check
---

## 背景与根因

#2321 案发现场：跨对话停滞 76 件时 `matter_sweep` 单响应两次被 50KB 显示预算截断，排在末尾的「终态对账」与游标完全无法返回；调 `terminal_batch_size` 只改对账分页，动不到排在它前面的列表长度，因此无效。

根因（`src/interface-adapters/agent-runtime/tools/matter-tools.ts` 原 `buildMatterSweepReport`）：
1. 终态对账段排在 `carrierlessOpen`（最多 200 条）→ `stalled`（最多 200 条）→ `unregisteredYields` 三节之后，位置在最后；
2. 各节均全量逐行拼接，标题无长度上限，单行 `formatStallLine` 可达数百字节，数十件即可逼近 50KB；
3. `formatTerminalReconciliationSection` 内部把游标与续扫提示放在明细行之后，若明细本身过长连游标也会落到后段。

## 方案与取舍

- **前置终态对账**：`buildMatterSweepReport` 在固定两行呈报面禁线横幅后立即输出 `formatTerminalReconciliationSection`，使强制消费节与游标始终落在响应最前 2KB 量级内，不再依赖后方列表长度。首行末尾附 `fullCoverage=${result.fullCoverage}` 显式布尔值，保留原有中文标签 `全集扫描完整` 等。
- **明细条数与标题长度双层封顶**：
  - 无载体节、停滞节、yield 候选节明细各限展开前 20 条（`SWEEP_SECTION_DISPLAY_LIMIT = 20`），超出时输出全量总数、已展开数、省略数三件套说明；节标题中的总数、`已达 200 件上限` 原始 repo 截断提示、僵尸件归口判定（基于完整 `result.stalled.some(...)`）均按未截断数据计算；
  - 终态明细（按 PR 分组的条目行）限展开前 30 件，汇总行（本次覆盖、五态 `状态计数`、`MERGED 且仍 WAITING_PARTNER`）仍在明细之前按全量 `result.items` 计算，`中断原因` / `续扫游标` 移到明细之前；
  - `formatStallLine` 与 `formatTerminalItemLine` 的标题统一经 `truncateDisplayText(..., 100)` 限长，防单条超长标题击穿预算。
- **模块拆分**：格式化函数整体迁至 `src/interface-adapters/agent-runtime/tools/matter-sweep-report.ts`（`matter-tools.ts` 原文件已逼近 450 行 eslint 上限），`matter-tools.ts` 只保留工具定义与参数解析并调用 `buildMatterSweepReport`。`matter_sweep` 工具 description 的 `Output` 顺序说明同步更新。

取舍：采用 issue 方向中的「轻改截断 topN + 计数」叠加「前置终态对账」，未引入分页参数或复杂动态字节预算降级——前置 + 固定上限在默认与最大分页参数下均有确定性的字节上界，逻辑简单可测。`terminal_batch_size` 参数语义不变。

## 验证

- 新增 `tests/interface-adapters/agent-runtime/tools/matter-sweep-budget.test.ts` 3 例（含空库基线与 80 长标题停滞、45 无载体 OPEN 两场景）：修复前新 2 条预算用例失败（前 50KB 截断模拟下不含终态对账段、全文字节超预算）；修复后 3/3 通过，`matter-sweep-tool.test.ts` 12 条既有用例零修改全部通过。
- 变异验证：将报告恢复为「终态对账排末尾 + 无 20 条切片」，2 条预算用例变红；恢复实现后转绿。eslint 检查 `matter-tools.ts` / `matter-sweep-report.ts` / 两测试文件全部通过（含 max-lines 450 与 max-lines-per-function 220 闸）。
