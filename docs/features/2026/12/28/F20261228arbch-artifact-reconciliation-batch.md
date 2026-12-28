---
id: F20261228arbch
title: 跨对话产物对账归档批量模式（archive_artifact_for_reconciliation items）
summary: 为 archive_artifact_for_reconciliation 增加与单件模式互斥的批量 items 模式（单批 1-200 条，每项 { artifactId, evidence }），逐条复用原 archiveResourceForReconciliation 用例的类型/合入事实校验、状态迁移与审计三列写入；部分失败不阻断其余条目，返回 { total, archived, failed, results } 汇总与逐条结果；循环熔断签名对 items 批次按条数+ID 摘要区分；日报模板对账段入口改走批量（文件 12576B 低于 12800B 预算）。
change_type: feature
created_at: 2026-12-28
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
capability_test: "n/a: 工具 schema 与编排包装层改动，由 vitest 单测+真实 SQLite 集成测试覆盖（tests/interface-adapters/artifact-tools.test.ts、tests/usecases/conversation/manage-key-info-reconciliation.integration.test.ts、tests/frameworks/agent/tool-call-circuit-breaker.test.ts）"
modules: [src/interface-adapters/agent-runtime/tools, src/frameworks/agent, prompts/scheduled]
tags: [artifacts, reconciliation, batch, tool-schema]
intent:
  problem: "跨对话产物对账归档只有单件入口 artifactId+evidence，每日健康检查算出 349 条机械终态候选却需 349 次工具调用（且触发 LLM 参数面 schema 必填 artifactId），实际归档 0 条，active 存量只增不减（#2123）。"
  expected_effect: "一次 archive_artifact_for_reconciliation 调用可提交最多 200 条带各自机器证据的跨对话归档项；每条走与原单件完全一致的校验与审计三列写入；某条失败不影响其余条目归档且失败原因逐条可读；不同批次连续提交不被同构循环熔断误拦；日报对账段模板明确使用批量入口。"
  verify_by:
    type: behavior_check
---

# 跨对话产物对账归档批量模式

## 背景与根因

#2123 记录：全库 active 产物 2230 条，单轮机械判定可归档 349 条（313 fact + 34 pr + 2 worktree），实际归档 0。两个直接原因：
1. `archive_artifact_for_reconciliation` 只接受顶层 `artifactId` + `evidence`（JSON schema `required: ["artifactId", "evidence"]`），349 条候选需要 349 次工具往返，单次会话预算内不可行。
2. 每日对账段 prompt 未写明批量入口，执行獭逐条调用又慢又容易中断。

原认领对话 `a23f0f4a`（12-09 认领）只交付了证据目录迁移（PR #2142），批量入口从未开工；12-24 回收问询超 24h 未回应，本对话按公示规则代为发 release 并认领实施。

## 方案设计

### 1. 工具入参与返回（`src/interface-adapters/agent-runtime/tools/artifact-tools.ts`）

- 两种互斥模式：
  - **单件模式（向后兼容）**：顶层传非空 `artifactId` + `evidence`，返回原对象结构（`id/resourceType/conversationId/status/archivedByOtterId/archivedAt/archiveEvidence`）不变。顶层 `required` 移除，改由 `execute` 运行时精确校验（报错文案明确两种模式各自的必填项）。
  - **批量模式**：传 `items: [{ artifactId, evidence }]`（1–200 条，schema `maxItems: 200` + 运行时同判）。与顶层 `artifactId` 或顶层 `evidence` 同传均视为混传报错（`isError: true`），避免静默忽略其中一边。
- **批量执行语义**：
  - 逐条顺序调用 `ctx.client.resource.archiveForReconciliation({ artifactId, operatorOtterId: ctx.otterId, evidence })`——与单件模式走**同一个** client/usecase 方法，类型闸、合入 fact 的 `checkMergeFactResource` 证据判据、`canTransitionArtifactStatus` 状态闸、`archiveEvidence` 审计三列全部原样复用，不旁路、不放宽。
  - 每条 `evidence` 独立传独立写审计，杜绝「一条共享 evidence 套全部 fact 导致 PR 号张冠李戴」。
  - **部分失败语义**：单条参数残缺（非对象 / artifactId 或 evidence 空）或 usecase 抛错 → 记入该条 `{ artifactId, ok: false, error }` 并继续处理后续条目；整体返回 `textResponse({ total, archived, failed, results })`（不置 `isError`）。`isError: true` 只用于整体入参形态非法（items 空/超 200/非数组、混传、单件缺参）——这些情况下 0 条写库。
  - 不做批内隐式去重：若调用方传入重复 artifactId，第二条会撞 `canTransitionArtifactStatus`（已 archived 不可再归档）自然失败并如实回报 `failed`，行为透明可解释。

### 2. 循环熔断签名（`src/frameworks/agent/tool-call-circuit-breaker.ts`）

- `archive_artifact_for_reconciliation` 原签名取 `artifactId`；批量模式下 `artifactId` 为空会退化成裸工具名，导致连续发几批不同候选被误判「连续同构重复调用」而 steer。
- 在 `entityKeyedToolSignature` 为 `items` 数组特化签名：`<tool>: batch#<ids数>#<contentDigest(排序后 ids.join("\n"))>`（沿用同文件 `get_memory_detail` 批量 `ids` 的 `<n>#<digest>` 先例）。IDs 先 `sort()` 再摘要，集合相同换序重发得到同一签名、不形成绕过；不同批次签名不同，同一批重发仍累计并触发 steer。
- **签名刻意不含 `evidence`**（与单件 `artifactId` 签名忽略 evidence 一致）：`maxConsecutiveIdentical` 默认 5，换证据重试同一 ID 集合有 5 次余量；而真实对账失败重试通常只抽 failed 子集（条数与 ID 集合变化 → 签名自然改变），不消耗整批的连续计数。

### 3. 日报模板（`prompts/scheduled/daily-health-check.md`）

- 「产物清单对账段 → 入口」一行改为：本对话走 `update_artifact_status`；跨对话走 `archive_artifact_for_reconciliation` 批量 `items`（每条附各自 evidence，单批 ≤200，核对返回 archived/failed）。
- 模板字节数 `origin/main` 为 **12517B**，修改后为 **12576B**（+59B，< 12800B 预算，`lint:prompt-size` 0 超预算）。

### 4. 明确不做的事

- **不把小獭白名单加上 `archive_artifact_for_reconciliation`**：该工具是跨对话写归档（归档后不可在本状态机直接逆转），现有 manifest 只给 big 型（`*`）。瓶颈是单件调用次数而非角色权限——每日健康检查主对话（大獭）可直接以 2 批（200 + 149）完成 349 条归档。小獭做只读扫描、把候选清单交大獭批量归档更安全。
- **不改 `archiveResourceForReconciliation` 单件用例本体**：保持单一校验真相源，减少审计与判据漂移面。
- **DB 运行时模板同步**：PR 合入后需运行 `node scripts/update-scheduled-task-body.mjs --name "每日对话健康检查" --dry-run` 核对 diff 后再去 `--dry-run` 写入生产 DB（本 PR 代码合入不自动改线上 DB）。

## Verification

- **红绿对照**：
  - 修复前（新增 4 个批量/签名测试后、实现前）：`vitest run tests/interface-adapters/artifact-tools.test.ts tests/frameworks/agent/tool-call-circuit-breaker.test.ts` → exit=1，`Tests 4 failed | 75 passed (79)`（`/tmp/2123-red.log`）。
  - 修复后：上述 2 文件 + `manage-key-info-reconciliation.integration.test.ts` 共 3 文件 `107 passed (107)`（首轮 `/tmp/2123-green.log`；首轮检视建议处置后扩展混传/换序/失败子集断言再跑仍 `107 passed (107)`，日志 `/tmp/2376-green2.log`）。
- **真实 SQLite 集成覆盖**：`manage-key-info-reconciliation.integration.test.ts` 新增用例在两个不同来源 conversation 各 seed fact（其中一条故意给错 PR 号/非终态 evidence），一次 `items` 调用后查库核对：2 条 `status='archived'` 且 `archived_by_otter_id` / `archive_evidence` 各自对应正确，坏条保持 `active` 且审计列全 NULL。
- **lint**：eslint 复杂度 ≤12 通过；`lint:tool-manifest`、`lint:prompt-size`、`tsc --noEmit` 通过。

## 风险与回滚

- 风险：调用方在批量模式漏看 `failed` 计数误以为全成。缓解：返回顶层显式 `failed` 计数 + 每条 `ok` 布尔，工具描述与日报模板均要求「核对返回 archived/failed」。
- 回滚：`git revert` 本 PR squash commit（单件模式代码路径保持兼容，回滚后单件调用不受影响；已归档数据行无需回退）。
