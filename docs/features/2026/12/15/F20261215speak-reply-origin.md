---
id: F20261215speak
title: 回复引用与我的发言回看
summary: 保留聊天时间线，在海獭发言中添加可验证的引用，也让用户从自己的原话查相关后续。标签区分明确回复、当次输入与接棒来源。
doc_type: feature
change_type: feature
created_at: 2026-12-15
causal_links:
  from:
    - F20261215rcvbt
intent:
  problem: 并发输入和多海獭发言把原话刷走，运行起点又不能证明每条发言的对象。
  expected_effect: 在真实 SDK 请求中，迟到的输入不能改写已生成的发言来源；用户可以跨主列表加载窗口打开自己的原话和直接关联后续。
  verify_by:
    type: behavior_check
capability_test: tests/frameworks/agent/durable-reply-evidence.test.ts

tags: [conversation, reply-origin, timeline]
modules: [src/frameworks/agent/durable-reply-evidence.ts, src/usecases/conversation/dispatch-chain-engine.ts, src/interface-adapters/http/controllers/entry-controller.ts, web/src/pages/conversation/ReplyReader.tsx]
---

# 回复引用与我的发言回看

并发会话不使用运行的起点或最近一条消息猜测哪句已被回答。气泡引用解决「看到这条，但在回哪句」；我的发言解决「我先找回原话，再看已关联的后续」。两者不重排聊天、不确认额外已读。

## 证据与边界

- 宿主绑定已提交的用户条目或核对过的交棒源 `speak` 到真实 SDK submission ID。只从活跃 SDK run 的 inputs 以及产生请求的 cutoff 中验证用户贡献，不将 transcript 里可见的旧历史当成本次输入。工具调用再经 generation owner、assistant 条目与 call ID 领回冻结快照；不扫描正文、历史日志或全量消息标题。
- 显式合法用户来源为 `declared_reply`；无显式选择，仅当来源完整且单一时推导 `direct_input`；交棒为 `handoff`。混合候选无声明、当次证据不齐、显式 `null`、旧工具任务、恢复与受限档都可以无标签；不把「输入」冒称模型回答了它。
- 会话结束即清理有界绑定。新归因元数据既不参与 SDK 接纳、排队、恢复、取消或 ack，也不当作授权。若在发送模型请求时还没有绑定，晚到绑定不追写旧调用。原话预览只作文本，卡片和附件只显示占位。
- SQLite 持久边无副本。写边时复核同会话、已完成、早于当前消息及合法类型；恢复旧数据不回填未知关系。读取继承会话业务鉴权，反查受会话与目标约束。我的发言用服务端认证身份，历史 Web 消息只有匿名发送标记时不能归为某人，不用昵称或请求参数推断；因此该入口初始可能为空。外部通道不传播引用。

普通新 Web 对话默认使用 room，共用存储而不共用模型子会话。room 只在宿主仍证明同一普通对话、在场成员及活跃代际、room epoch、绑定子会话和 invoke 一致时取证；旧路沿用原证据链。取证挂接跟随主干原生接纳路径（#2330 移除房间自建交棒账本后）：新轮次 `admitPrompt`、忙碌持有者交棒 `admitLegacyTeamInput`、用户插话 `steerRoomUser`/`steer` 与排队 `followUp` 各自在提交成功后绑定已核实的来源，清理随 `cleanupPrompt` 结束。房间交棒认本次已提交的发言锚点且该条实际进入接收方本次提交；混合房间上下文需要显式选。正式派工只对本次新提交绑定，上一次派工的重领/冷恢复不补证据。外部、专用、已过期的执行不提供 room 候选；缺证时原正文和投递照常。

## 点击引用的定位行为

- 原话已在当前主时间线渲染：直接在主聊天流滚动定位并高亮，浮出「回到刚才」恢复原视觉位置。
- 原话尚未加载：先按 50 条/批向前补齐主时间线（自动点击最多 5 批），补齐后在主聊天流定位高亮；超出预算或不可定位时回退打开「原话与附近消息」窗口，窗口内提供「在时间线定位」（最多 40 批）继续补历史。
- 「我的发言」与已关联后续仍在原回看窗口内呈现，关闭或 Escape 恢复原引用按钮焦点；受限外部档不挂引用、不注入候选、不持久化来源。

## 取舍与机制

- 不为 UI 建独立线程或第二个调度系统；只新增一条可空关系与有界 reader。已过最简检查：沿用 SDK 公开挂钩、SQLite 条目、原 SSE 及读取端口；前端用原聊天容器与原生 `dialog`，不引入依赖。
- 谁决定：发送者原有的输入、标急与回复选择不变；系统只能拒绝没有证据的标签，不能替人决定任务优先级。对同会话、cutoff、owner、来源与跨窗焦点有机械对照；模型实际答没答中仍要异体审视。人可以从正文沿 ID 深潜，无须在运行日志里猜。
- 拔掉关系写入和读端后，原发言、顺序、派工与回退照常。异常只少标签；误挂的信任损失大于留白。停止显示或回退应用不要求擦除兼容可空列。保留合入前数据备份与迁移检查，不对生产做实测。

## 验证入口

- `tests/capability/reply-origin-web.capability.test.ts`：普通 Web POST 的默认 room、旧路对照、受限档；本地 `RecordingGateway` 录音端点检验请求候选注入、工具参数、SQLite/API/SSE（纯离线，不调用真实模型）。`tests/frameworks/agent/room-runtime.test.ts` / `tests/usecases/conversation/room-dispatch-integration.test.ts`：共享 room 内的 actor、复用 call ID、正式交棒和冷恢复。
- `tests/frameworks/agent/durable-reply-evidence.test.ts`：真实 SQLite / SDK，A 已生成，后到 C 和两个同文不同 ID 的 FollowUp；取消输入无 placement；A 不被挪给晚输入，旧 A 不能被新一棒引用，晚绑定不补挂。
- `tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts`：原有接纳、拒绝、故障、串行、显式机器和醒 wait 回归；现在还验原接收 invoke 的两条不同回报各自和对应的交棒源 speak 建边。
- `tests/api/reply-reader.test.ts`：跨会话拒绝、guest 拒绝、两页“我的发言”、缺身份历史不冒认、坏边不挡正文、存量列迁移和纯文本读取。
- Web 同一条实时边不会被缺字段的旧历史快照擦掉；批查有界为 40，缺摘要时仍可单独查看原话。
- 浏览器验收：`bash scripts/e2e-server.sh run reply-reader.spec.ts`，用合成数据验证 414px/1190px 下已加载引用直跳、未加载近期原话自动补历史后在主时间线高亮及恢复焦点、深层原话回退窗口。
- 真实模型的明确引用质量属单独验收项。本轮按搭档 2026-12-24 决策不跑真实模型抽样（避免成本）；Golden 按仓库策略关闭（`config/golden-gate.json` `enabled=false`，状态为 `Golden Gate: disabled by repository policy`，不算通过）。确定性 faux 模型与本地录音端点证明取证链、写入、读取与跳转，不替代真实模型质量评判。
