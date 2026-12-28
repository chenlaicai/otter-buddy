---
id: F20261228healf
title: manage_healing_events 查询与批量过滤参数面对齐
summary: query 支持 filterSeverity 与 eventIds 精确查询，误传 batch 的 filter* 参数改为显式报错指路；batch_resolve 支持 filterSeverity 并补齐替代参数指引。
change_type: fix
capability_test: "n/a：纯工具参数校验与过滤逻辑，无 LLM 参与行为，由 vitest 行为测试覆盖"
created_at: 2026-12-28
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: manage_healing_events 的 query 静默忽略 filterSeverity、eventIds、filterStatus 等参数并返回另一批近期事件；batch_resolve 不支持 filterSeverity，已知 ID 集合被误以为只能逐条 resolve。
  expected_effect: query 按 filterSeverity 过滤、按 eventIds（含短锚）精确返回指定事件，误传异动作参数时报错并指明正确参数名；batch_resolve 按 filterSeverity 正确过滤（dryRun 与真实执行同口径）。
  verify_by:
    type: behavior_check
---

# manage_healing_events 查询与批量过滤参数面对齐

关联：#2367

## 核实后的问题边界

- `healing-tools.ts` 原 `handleQuery` 只读 `status`（默认 `open`）和 `errorType`，先 `findAll(status, 50)` 再 JS 过滤：
  - 传 `filterSeverity` / `eventIds` / `filterStatus` / `filterErrorType` 时被静默忽略，调用方拿到的是默认 open 池前 50 条——正是 #2367 报告「混含 low/medium」「返回未过滤近期列表」的根因；
  - `errorType` 过滤在 top 50 之后做，若目标排在 50 名之后会被静默漏掉。
- `batch_resolve` 的 `batchFields` 未列 `filterSeverity`（仓储 `buildBatchWhere` SQL 本身早已支持 `severity`，见 `sqlite-healing-event-repository.ts` `appendSimpleFilters`）。
- issue 原文猜测中两项经核实**不改**：`batch_bind` 拒绝只靠 `filterCreatedBefore` 单独定范围是既有显式设计（`healing-batch-filters.test.ts:57` 锁定，防时间窗异质归口），予以保留；「已知 ID 批量处置」现有 `action=resolve` 已支持 `eventIds` 数组一次传多个 ID，缺的是报错文案和描述说明而非新通道。

## 方案

- `query` 参数白名单与显式校验：支持 `status` / `errorType` / `filterSeverity` / `eventIds` / `includeProbe`；传 `filterStatus`（指路 `status`）、`filterErrorType`（指路 `errorType`）、`severity`（指路 `filterSeverity`）或其他 batch 专用参数时返回 `isError=true`，绝不静默返回错误池数据。
- `query` 的 `eventIds` 复用 `expandEventIds` 展开短锚；歧义/不存在/空白条目直接 fail-closed 报错且不夹带无关事件；只应用显式给出的条件（未显式传 `status`/`includeProbe` 时不限状态、不套默认探针过滤），避免查已解决或探针 ID 被默认池级过滤吞掉。
- `query` 非 ID 查询在显式给 `errorType`/`filterSeverity`/`includeProbe:false` 收窄条件时把拉取窗口放宽到 1000 再过滤并截取前 50 条（纯 status 查询保持原 50 窗口），消除 top-50 挤出漏检。
- `batch_resolve` 放开 `filterSeverity`（计入最低过滤条件），`validateBatchParams` 对 `severity` 别名与 `eventIds` 给出具体替代写法（`action=resolve` 一次传多个 ID）；工具 description 与字段 schema 描述同步标注各参数适用动作。

## 验证

- 修复前：新增 9 条断言失败（filterSeverity 混入低严重度、4 种误传参数未报错、eventIds 返回未过滤列表、60 条干扰项挤出目标、batch_resolve filterSeverity 被拒、eventIds 报错无替代指引）。
- 修复后：healing 相关 6 个测试文件 88/88 通过；`tsc --noEmit` 与改动文件 eslint 通过。
- 回滚：revert 本 PR 即恢复原工具参数处理，无数据库或配置迁移。
