---
id: F20261215dsclr
title: 普通交棒已提交后不再误报漏派
summary: 同轮普通交棒提交后，按已提交交棒的目标 ID 清除待派标记；真正漏派的对象仍会被编排守卫提醒。
doc_type: feature
change_type: fix
created_at: 2026-12-15
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
modules: [src/interface-adapters/agent-runtime/tools/tool-factory.ts]
intent:
  problem: 普通交棒已经提交，同轮待派标记却仍包含交棒目标，导致编排守卫误报未获行动权。
  expected_effect: 普通交棒提交后不再提示该已提交的目标，仍提示同轮未提交的目标；未提交或迟到到另一轮的交棒不会清除当前的票。
  verify_by:
    type: behavior_check
---

## 范围与提交边界

关联 #2199，本次只修普通交棒已提交后的误报。提交不代表收件人已入队、唤醒或开工。待派标记由 `checkOrchestrationGuard` 读取；基线 `4ba9652f` 中，普通 `createYieldEntry` 在 `completeInvokeAtomic` 成功后返回，但工具直接转去处理回调及展示，没有清除本轮标记。复用工具上下文的新 invoke 会清空同一张 Map，不能拿对象引用判断回执属于哪轮。

## 设计取舍

`narrow-fix`：只恢复已有逐目标清理。普通提交结果返回后，确认返回 invoke 与调用来源一致、当前 invoke 与对话也仍是调用来源，在任何提交后回调或 `await` 之前按已提交条目目标清票。未提交、房间交棒、迟到到不同 invoke 或对话的结果不进这条清理路径。收件人资格、投递/去重、通知和台账均沿用原契约。

机制检查仅命中跨模块调用：调用既有 `confirmDispatchesClear`，不增加配置、状态生命周期、后台任务、消息、持久化或后续决策。既不按请求意图/台账清票（它们不是提交凭据），也不等接收者开工才清（开工是不同阶段）。清票依赖普通提交结果保留 invoke ID 与记录的目标 ID；将来改动这个契约要保留回归断言。已过最简检查：复用已有清理函数与工具已捕获的来源，无新依赖、接口或调度机制。

## 验收标准与验证

在隔离 worktree 运行：

```bash
node_modules/.bin/vitest run tests/interface-adapters/agent-runtime/tools/yield-handoff.test.ts tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts tests/frameworks/agent/pool-hit-path.test.ts tests/usecases/conversation/dispatch-guard.test.ts --reporter=verbose
```

| 场景 | 操作 | 预期 |
| --- | --- | --- |
| 同轮提交 | 从工具提交显示名，检查 SQLite 记录和编排守卫 | 记录使用目标 ID；接收者尚未开始也不误报 |
| 部分交棒 | 两票只交一位后模拟下一次 `bash` 守卫检查 | 只点名真正漏派的对象 |
| 迟到回执 | 挂起已提交结果，变更 invoke 或对话并复用原 Map 后才返回 | 新轮同 ID 的票仍能触发提醒 |
| 未提交、已离场 | 明确拒绝提交或从夹具名册移除收件人 | 不出现交棒记录，原待派票保留 |
| 附属回调抛错 | 在抛错回调内读取编排守卫并检查交棒结果 | 回调前已清票，工具仍认可已提交记录 |
| 既有契约 | 同命令跑普通链、池命中及派工软守卫套件 | 原去重、复用及软提醒断言仍通过 |

失败用例证据（修复前后同命令）：仅新增夹具回归的基线 3 失败、85 通过，失败分别为完整交棒仍提醒、部分交棒错误点名两者、回调内仍可看到误报；窄修后 4 个文件、88 条通过。原始输出见本次开发交接中的 `reviews/2199-red.log` 和 `reviews/2199-green.log`。未用真实派工、重启或回放验证；不声称已修历史的重复通知或离场恢复。无迁移和数据回填。若上线后需回退，通过受审 PR 反转本次单提交，不更改交棒记录或台账。
