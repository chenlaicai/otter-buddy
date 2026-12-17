---
task_name: 月度剪枝审视
---

# 月度剪枝审视

每月生成一份「哪些组件可能该删、降级或继续保留」的候选清单，交搭档裁决。本任务只查和报，不自行删除、关闭或新增规则；候选不足 3 项或证据不可靠时，如实写「本月无需剪枝」，不硬凑。

## 当前要检查的四类候选

每项都附检索方式、最近命中原文、静默天数、影响面和建议动作，方便搭档质疑。

### 1. skill：超过 90 天没有实质引用

- 对 `.pi/skills/` 逐个用 `search_memory` 查最后实质引用，再用 `list_messages` 核对近期对话。
- 命中可能只是「讨论」而非「使用」，必须把原文放进候选，不能只凭日期建议删除。

### 2. 机制：长期停滞或没有产出

用 sqlite3 只读查询 `otter-buddy.db`：

- 特性健康指标中标记为「停滞」或「出现倒退」的特性链；
- `scheduled_task_executions` 中长期零产出的任务。

### 3. 守卫：近 30 天拦截情况

按 `ruleId`、层级和保证等级聚合 `healing_events` 中的 `guard_intercept`，至少列出拦截数、涉及獭数、high 数、最近发生时间、已处置误报数；file-tool-guard 另按 toolName/operation 分组。没有分母时只报计数，不编造误报率。

参考查询：

```sql
SELECT json_extract(context,'$.ruleId') AS rule_id,
       json_extract(context,'$.ruleLayer') AS layer,
       json_extract(context,'$.assurance') AS assurance,
       count(*) AS hits,
       count(DISTINCT otter_id) AS otters,
       sum(severity='high') AS high,
       max(created_at) AS last_seen
FROM healing_events
WHERE error_type='guard_intercept'
  AND json_extract(context,'$.bounce') IS NOT true
  AND (
    json_extract(context,'$.ruleId') LIKE 'file-tool-guard%'
    OR json_extract(context,'$.ruleId') IN (
      'self_kill_main','self_kill_byname','self_kill_process_group','pr_merge',
      'cred_dir_access','download_exec'
    )
  )
  AND created_at >= datetime('now','-30 days')
GROUP BY rule_id,layer,assurance
ORDER BY hits DESC;
```

上面的 SQL 已限定**当前活跃规则**：file-tool-guard*（结构化前缀族）+ self_kill_main / self_kill_byname / self_kill_process_group / pr_merge / cred_dir_access / download_exec（guard-v4 七条）。查询结果只进入本节当前候选统计，不放进历史归因。活跃清单与 `src/frameworks/agent/guard-intercept-classify.ts` 的 FINGERPRINTS 同 PR 维护。

新增或解冻 bash 规则族必须呈搭档 L2 裁决，普通 PR 不得自批。已知缺口和超边界样本只记录核销，不自动转成新规则。

### 4. issue：超过 14 天没有实质推进

- 对 open issue 检查是否无人认领、无关联 open PR、无评论推进；例行 ping、补标签或重开不算实质更新。
- 用 `gh issue list --state open --json number,updatedAt,comments` 获取材料。最后评论日期只是代理信号，候选需说明局限。
- P0/P1 bug 是排期项，不作为剪枝候选。
- 可建议合并、关闭或保留，但批量操作必须呈卡获批后执行。

## 历史归因：只用于读懂旧数据，不进入活跃候选

下列 ruleId 已退役或改道，历史事件保留作审计，但单列「历史归因」，不再作为待归口或清理对象反复呈报：

- self_kill_indirect、self_kill_script_stop、main_write、script_file_exec、self_kill_nonliteral、network_exfil 等不在当前活跃清单的规则。
- `guard_bounce_flow` 是独立流程观测，不是拦截；旧的 `guard_intercept + context.bounce:true` 记录同样不进入拦截统计。
- self_kill_nonliteral 于 2026-11-05 随 kill 守卫政策 A 退役；network_exfil 于 2026-11-09 随 B 类外发域名表退役。这里只保留口径，执行时不必重读退役方案。

orphan 表示文档缺口，不表示僵尸组件；prompt 段落层剪枝本期不实现，均不进入候选。

## 呈报与后续

产出 html-card 候选清单，逐项写组件名、最后引用、静默天数、命中明细、影响面与「删 / 留观 / 保留」按钮。删除一律走可回滚 PR，并经过与功能变更相同的署名和独立审视。

连续 3 个月清单为空，或搭档连续 3 轮拒绝全部候选时，建议撤销本任务并记录原因。
