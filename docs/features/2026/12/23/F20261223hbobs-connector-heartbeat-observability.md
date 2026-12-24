---
id: F20261223hbobs
title: Connector 心跳断线窄观测与末态定位日志
summary: 为 #2193 的 heartbeat-timeout 补充 connector 与中枢两侧生命体征：正常期按 20 跳采样 send/ack，异常时输出最后发送、最后 ack、RTT 与 tick 漂移；中枢超时日志补 lastSeen、扫描间隔和事件循环延迟，并单独记录真实 socket close/error。
causal_links:
  relates:
    - "F20261211wsoff"
    - "#2193"
change_type: fix
capability_test: "n/a：确定性日志元数据与调度判定，无 LLM 参与；由 connector 心跳接线/纯函数单测和 connector-ws-gateway 行为测试覆盖"
tags: [connector, heartbeat, observability, timeout, websocket]
modules:
  - src/connector/main.ts
  - src/connector/heartbeat-loops.ts
  - src/connector/heartbeat-timing.ts
  - src/frameworks/execution/connector-ws-gateway.ts
created_at: 2026-12-23
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
intent:
  problem: "现有 heartbeat-timeout/ack timeout 只有死亡事件，无法区分连接器停发、网络静默断和中枢事件循环卡死"
  expected_effect: "下次断线可对齐 connector 最后 send/ack/RTT/tick 漂移与中枢 lastSeen/扫描间隔/事件循环延迟，定位哪一端先停"
  verify_by:
    type: behavior_check
---

# 预注册

- 预期：connector 正常期每 20 跳输出一对 send/ack；每跳更新最后发送序号/时刻、最后 ack 序号/时刻和 RTT；ack timeout 与 tick drift 不受采样限制并携带这些末态。
- 预期：中枢 heartbeat timeout 输出 lastSeen 距今、扫描间隔和事件循环延迟；socket close/error 另记真实传输元数据，不改变既有 `heartbeat-timeout` 收尾分类。
- 非目标：不修改心跳间隔、90 秒超时、45 秒 ack 判死、重连或持久化行为；不记录帧内容、action 正文或用户消息；不部署、不重启、不关闭 #2193。

# 背景与证据

#2193 的本机 connector 多次出现 `heartbeat-timeout`。多数样本与合盖睡眠重合，但 12/22 12:04 的活动期掉线无法仅凭现有日志分型。原 connector 只记录 ack timeout，原中枢只记录 deviceId/sessionId 和死亡结果，缺少死亡前的生命体征。

# 方案

## Connector：逐跳更新，例行采样，异常全量

心跳间隔为 15 秒。逐跳同时落 send 和 ack 会产生 11,520 行/天，与数百行/天上限冲突，因此采纳正常期采样口径：

- 按连接内心跳计数每第 20 跳写一对 `heartbeat sent` / `heartbeat ack received`（独立于 wire 序号——序号会被 action 等帧消耗，按序号取模会漂移导致 send/ack 不成对），约 576 行/天；send 含 seq/sid/sentAt，ack 含 seq/sid/RTT。接线实现在 `heartbeat-loops.ts`，采样配对/ack 门控/drift/超时富上下文有行为级单测。
- 每跳都在当前连接的内存状态更新最后 send/ack/RTT；发送时刻映射只保留尚未 ack 的少量序号，连接收尾时清空。
- 定时器实际间隔超过理论间隔两倍时写 `heartbeat tick drift`；ack 超时写 `lastAckAgoMs`。两种异常都附最后 send/ack/RTT，不受采样影响。

## 中枢：超时富上下文与传输事实分离

- 每个 heartbeat 帧调用 debug 日志，记录 seq/sid 和距上一心跳的间隔；默认 `LOG_LEVEL=info` 时这些逐跳 debug 不落盘。
- 扫描踢下线时记录 `lastSeenAgoMs`、`sweepIntervalMs`、事件循环平均/最大延迟。直方图尚无样本时平均与最大延迟均为 `null`（不写 NaN，也不把零样本输出成零延迟——null 语义=该窗口无数据）。
- `close` 记录真实 close code/reason，`error` 记录真实错误；现有持久化和投影注销仍沿用 `heartbeat-timeout`，日志注明传输事件无法单独判定心跳死因。

# 影响范围与风险

- 仅修改 connector 心跳日志、中枢 WebSocket 观测及对应测试；无协议、数据库、配置、前端或命令面变更。
- 中枢启用 debug 后，逐跳接收日志会额外产生约 5,760 行/天/连接，只适合短期排障；默认 info 下无此开销。
- `monitorEventLoopDelay` 在 gateway 构造时启用、dispose 时关闭，并在每次扫描后重置，避免不同扫描窗口相互污染。
- socket close reason 是 WebSocket 协议元数据，不是 action 或消息正文；其余新增字段均为序号、会话/设备标识和时间数值。

# 验证

- `npm run build`：通过，含主 TypeScript 编译、connector 独立构建与闭包检查、应用/connector 打包。
- `npm run lint`：通过。
- `vitest run tests/connector tests/frameworks/execution/connector-ws-gateway.test.ts`：通过，覆盖采样配对与 ack 门控接线（heartbeat-loops）、采样边界、漂移阈值、异常末态、事件循环 null 语义、超时富上下文、heartbeat 间隔和真实 close/error 元数据（具体文件/用例数以最新 commit 的测试运行为准）。
- 全量 `npm test`：634 文件通过、2 skipped；8249 用例通过、14 skipped，另有 4 个未触及模块失败（未做 origin/main 基线对照，不归为既有或本 PR 引入），单独复跑结果相同：`hub-connector-external-mode` 的受管模式配置冲突、MCP OAuth 的非隔离路由错误文案，以及 golden-results 与 ECS 文档脚本各一个 5 秒超时。CI 结果在 PR 验证层回填，不以目标套件替代全量状态。

# 回滚

回滚本特性提交即可移除新增日志和事件循环直方图；无状态迁移、持久化数据或配置需要回滚。
