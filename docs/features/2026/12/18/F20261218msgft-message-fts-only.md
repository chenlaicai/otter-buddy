---
id: F20261218msgft
title: 新消息只走 FTS，不再写入语义向量
summary: 按 message 类型收窄语义向量生产、补算和队列健康口径；保留已有向量和历史任务，缺向量时按条目查相似明确提示。
doc_type: feature
change_type: feature-update
created_at: 2026-12-18
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
tags: [memory, embedding, fts]
modules: [src/bootstrap/memory.ts, src/usecases/memory/store-memory.ts, src/usecases/memory/search-memory.ts, src/frameworks/db/memory/embedding-task-queue.ts, src/frameworks/db/memory/sqlite-memory-repository.ts, web/src/pages/memory/index.tsx]
capability_test: "n/a: 按类型的持久化与检索契约由本地数据库和 API/UI 测试覆盖，不改变 agent 行为协议"
intent:
  problem: 消息投影持续争用 live embedding 槽；把不生成向量的消息仍计为暗化会触发补算和误报告警。
  expected_effect: 新 message 仍可通过 FTS 召回且不消耗写入语义槽；历史向量可读；需嵌入但缺向量的其他条目仍可补算并计入覆盖率缺口。
  verify_by:
    type: behavior_check
---

## 决策与边界

#2241 承载本次实现：按搭档 2026-12-18 11:19 的决定直接实施，不做生产压测或召回盲评。#2122、#2236 的查询候位及写优先方案不在本次改动中。

`Modification-Class: scope-reduction`。收窄既有向量写入和补算的管辖类型，不引入配置、后台任务、迁移或新账本。跳过 live 但继续补算会把同一负载转移到 retry，不能达到目标；全量清旧向量会损害回滚和旧消息召回，因此不做。

## 行为

- 直接写入、源条目投影（含 outbox）、替换与批写仍然保存原有主表和 FTS；进入 embedding 前按 `content_type` 排除 `message`。任务登记再独立核对 entry 类型，守住其他生产者。
- 启动与空闲补登共享暗扫，按策略排除 message；旧 message 任务仍存原表，但不参加领取、token 预算、启动 attempts 重置、待处理/死信/年龄统计。不变更其状态，也不视为失败。
- 旧 message 向量仍用于语义召回和按条目查相似；既有真实内容变化导致向量失效、删除条目等操作不变。按条目查相似缺源向量时返回 `similarityUnavailable: source_vector_missing`，页面不再显示为正常空近邻。
- `vecCoverage.total` 仍是被统计的 topK 数量，`withVec` 是真实有向量数，`policyExcluded` 是其中按策略无向量的条目数量（为零省略）。`ratio` 的分母是 `total - policyExcluded`：非空 topK 若全部策略排除，`ratio=1` 表示没有欠算，并非全部有向量；空 topK 仍返回 `ratio=0`。执行状态继续由 `vecState` 单独报告。

## 验收与回滚

- 负面验收：新 message 无模型请求、无 vec、无任务，旧 pending/dead message 不领取、不报警、不被启动或空闲扫描复活；不删除历史向量，不改查询调度。
- 正面验收：新 message 能被 FTS 召回，缺向量有提示；旧向量能发起相似查询；非 message 的正常入队、重试、补算和暗化仍有效。
- 风险：新消息不能仅靠语义匹配（没有词面命中时可能漏召）；此次没有量化生产召回损失或槽位改善。原有 `vecState` 全局降级语义不变。
- 回滚：revert 本 PR，无 schema 或数据迁移要撤；旧 pending 任务重新可领取，期间缺向量的 message 恢复成暗条目，由原启动与空闲逻辑逐步补算。消息量大时可能短期恢复积压。

### 影响面与接管

| 原契约 / 不变量 | 原消费者 | 本次接管 | 边界 |
| --- | --- | --- | --- |
| 逐条新消息以前可在向量生成后参与语义召回；失败由 retry 兜底 | live 投影、相似搜索、启动与 idle 补登 | message 新写只保留 FTS；缺源向量时明确提示 | 有意撤掉 message 语义写入及失败兜底，不承诺纯语义命中新消息 |
| 其他条目仍需向量和既有失败恢复 | 启动扫描、空闲补登、retry | 复用原队列、补登与批量流程 | 不动 query lane 和优先级 |
| 历史有效向量可读；真实内容更新后旧向量不得误用 | 相似搜索、vec 召回和投影 | 不清旧向量；保留原内容代际失效逻辑 | 没有迁移、没有新的状态字段 |
| 覆盖率缺口和队列积压指向真实需要嵌入的条目 | 检索结果与运维健康 | 排除策略型缺失；明确返回 `policyExcluded` | 历史写入/队列文档描述其当时行为，不回改；当前边界以本文为准 |

已过最简检查：复用按类型判定、现有 FTS/向量表、扫描、队列与现有弹窗，不引入依赖、flag 或第二条回填路径。只在读口区分策略型缺失，避免给每条消息持久化额外状态。
