---
id: F20261215yhint
title: 在界面区分交棒记录、待裁决和确认收尾
summary: 普通交棒是路由记录；真实待办继续可见，确认回执只说明收尾，不改变路由或关闭权限。
doc_type: feature
change_type: fix
created_at: '2026-12-15'
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
intent:
  problem: 普通交棒看起来像待处理，真实待确认又沿用旧裁决标题，搭档分不清现在需要做什么。
  expected_effect: 首屏可区分通知、真正的待裁决和确认收尾；打开收尾只发原事项的关闭请求。
  verify_by:
    type: capability_test
    command: 'node_modules/.bin/vitest run --config vitest.capability.config.ts tests/capability/matter-loop/matter-confirm-scope.capability.test.ts'
---

# 在界面区分交棒记录、待裁决和确认收尾

## 范围和取舍

现场的普通交棒 `c0b96eb9` 没有登记新待办；实际要确认的是已显式更新为 `DONE_PENDING_CONFIRM` 的原事项 `M-e08b8975`，交付正文 `403f9f38` 漏了动作。此切片只消除界面和回执的歧义，不把路由和待办强绑，不根据 `reason` 猜意图，不改作者工具说明、生产路由或关闭权限。

- 普通交棒显示为记录，不表示需要回复；与本次无关的真实待办仍显示。等待加载或读取失败不从空数组推断无待办；切会话不露上个会话的快照，同会话刷新失败保留已读数据并提示。
- 已有裁决与确认按自身状态呈现。确认写清原事项、结果、待办入口及只关闭本件的影响。回执仍由现有路由送至 owner，以原短锚请求 `DONE_PENDING_CONFIRM → CLOSED`，不乐观关板；同轮独立裁决不被吞掉。
- Web 与双模式离线测试共享纯回执构造和 Web DTO；服务响应类型独立，字段或可空性仍可能漂移，HTTP 回归只覆盖关键字段。回执文字说明不构成执行硬闸，不声称任意 owner 都不会误续做。
- 不纳入作者工具提示，不修正文主动漏报，不关闭自由模型行为验收 B3；没有修改 Golden Gate。原 issue 继续 OPEN，后续若呈递仅用 `Refs #2207`。

## 验证、风险与回退

- 用组件回归验证记录和两类操作共存、会话快切、迟到响应、轮询失败仍可操作；用隔离 SQLite/HTTP 确认普通交棒不登记及原关闭权限不变；用离线 recorder 分别跑老模式和房间的真实消息入口、owner 收尾、其他事项及同轮独立裁决。预写回复仅验证管线，不算模型行为。
- 已有 Chromium 首屏截图可在 Web/回执代码逐字节一致时复用；其 mock API 不能替代真实发送验证。未验默认真实模型的自主表达，亦无意借此关闭 B3。
- 采用后可回退单个提交，无 schema、路由、或历史待办变更。
