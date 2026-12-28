---
id: F20261224rlqfr
title: 识别 APIG 403 Consumer is forbidden 为配额耗尽并去除首哑文案写死 429 口径
summary: QUOTA_EXHAUSTED_PATTERNS 增加完整短语 /Consumer is forbidden/i 匹配，使 APIG 配额/token 耗尽进入既有 exhausted 链路（落 healing、发配额告警、新小獭首次调用挂 _firstDumb 唤醒大獭换模型）；首哑与配额告警/healing 文案把写死的「429 终态 / 终态 429 / 再次 429」改为「配额终态」，普通 403 Forbidden 不误判。
change_type: fix
capability_test: "n/a: 纯错误文案正则识别补充与告警文案口径订正，不改变工具触发语义；由 matchRateLimitError 单测、orchestrator 首哑单测与 AgentInvoker 全链路单测覆盖"
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "APIG 渠道额度/token 不可用时返回 403 Consumer is forbidden.，matchRateLimitError 返回 null，落入普通 api_error 静默终态，不触发首哑切换/告警与限流 healing（#2336 现场新小獭首回合静默夭折）。"
  expected_effect: "含完整短语 Consumer is forbidden 的错误识别为 exhausted=true，走既有配额耗尽告警、healing 与首哑 _firstDumb 唤醒链路；裸 403 Forbidden 或权限文案仍返回 null；配额告警与首哑 dispatch 文案不再写死 429。"
  verify_by:
    type: behavior_check
---

## 背景与根因

- 现场（#2336）：APIG 模型报 `403 Consumer is forbidden.`，`matchRateLimitError` 的 `QUOTA_EXHAUSTED_PATTERNS` 与 `TRANSIENT_RATE_LIMIT_PATTERNS` 均不命中，返回 `null`，orchestrator 走普通 `failTerminal`，`_firstDumb` 未挂、大獭未唤醒。
- 连带问题：`buildRateLimitSystemMsg`、`buildRateLimitDescription` 与 `agent-invoker` 首哑 dispatch 文案把「429 终态 / 终态 429 / 再次 429」写死，而既有 `access_terminated_error` 与本次 APIG 均为 403，文案误导。

## 方案与取舍

- `QUOTA_EXHAUSTED_PATTERNS` 新增 `/Consumer is forbidden/i`：只匹配完整短语，不裸匹配 `403`，因此 `403 Forbidden` / `permission denied` 等真实接口权限错误仍判 `null`。
- 命中后完全复用既有 `exhausted` 分支（healing、系统提示、`_firstDumb`），不新增分支或状态机。
- 文案口径：`配额耗尽（429 终态）` 与 `配额耗尽（终态 429）` 统一改为 `配额耗尽（配额终态）`；首哑 dispatch 中 `（429 终态…）` 改为 `（配额终态…）`，`再次 429` 改为 `再次配额耗尽`；瞬时限流文案保持原样。
- 机制判定：未命中机制识别检查点七项（无新配置/状态生命周期/定时任务/信号类型/持久化存储/被记忆的决策分支/跨模块新调用路径），属修法①既有语义内修（`Modification-Class: narrow-fix`）。
- 最简实现检查：在既有正则数组加一条规则 + 文案字符串订正，已过最简检查。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| APIG 错误识别 | 调 `matchRateLimitError('LLM API error: 403 Consumer is forbidden.')` | 返回 `{ exhausted: true }` |
| 普通权限 403 不误判 | 调 `matchRateLimitError('LLM API error: 403 Forbidden')` | 返回 `null` |
| 首哑链路触发 | 首次 small invoke 抛 APIG 403 错误跑 `executeTurn` / `invokeConversation` | 返回挂 `_firstDumb`，落 healing，且 dispatch 大獭消息含「配额终态」不含「429」 |
