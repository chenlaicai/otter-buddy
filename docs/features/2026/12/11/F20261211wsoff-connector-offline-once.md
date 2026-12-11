---
id: F20261211wsoff
title: Connector 会话掉线只收尾和上报一次
doc_type: feature
summary: 心跳判死主动关闭 WebSocket 时，随后到来的 error/close 不得重复收尾。Connector 网关在首次收尾前原子移除会话，异步落库后只注销仍属于该会话的设备投影。
change_type: fix
created_at: 2026-12-11
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: 同一 connector 会话在心跳判死和 WebSocket 关闭回调中重复收尾、记 offline 日志和通知告警入口。
  expected_effect: 每个已登记的会话最多触发一次关闭持久化、会话下线通知和设备离线回调；旧会话收尾不得注销新的在线投影。
  verify_by:
    type: behavior_check
---

## 问题与证据

排查预注册：预期心跳扫描与同一会话的 WebSocket error/close 重入是根因；用隔离测试验证同一 sid 的关闭写入与各通知次数，另查重连投影和连通性；若没有重入或重复来自不同 sid/下游，放弃该假设。

[#2103](https://github.com/chenlaicai/otter-buddy/issues/2103) 记录同一会话两条 `connector device offline`、两条 high。基线 `6f81766133024f7015501399caae6371b93417ba` 的 `src/frameworks/execution/connector-ws-gateway.ts:169–174,284–319` 显示：心跳扫描进入 `shutdown` → 删除连接表项但忽略结果 → 收尾并主动 close → socket 回调持旧会话再次进入。SQLite 的同 sid 幂等更新保证不会覆盖首个持久化原因，却不能去重更新尝试或通知（`src/frameworks/db/execution/sqlite-connector-registry-repository.ts:161–172`）。实际复现命中预期：对同一 sid 注入 error 和 close 后，各收尾边界均从期望 1 次变成 3 次；重连投影也被旧收尾注销。现场只观测到其中两次；3 次来自测试刻意注入两个回调。

## 设计取舍

- **既有生命周期内修（`narrow-fix`）**：把现有 `connections.delete(sid)` 的结果用作进入收尾的唯一凭据，在通知和 `await` 前领取。覆盖心跳、主动下线、error、close 及网关销毁；不为每个事件分别去重，也不在告警消费者侧吞掉重复事件。机制识别七项均不命中：没有新增配置/枚举、生命周期、任务、信号、存储、持久决策或跨模块调用。
- 持久化完成后重新用 `deviceIndex` 比对 sid，仅当前会话拥有注销设备投影的权限。等待期间路由仍通过 `connections` 判活，不能向已开始下线的旧会话投递。保留对旧 sid 的一次持久化和通知，不因设备重连就跳过整个旧会话收尾。
- 网关日志与通知使用首次进入收尾的触发原因，后到回调不再发通知。库记录保留首次使会话行转为 offline 的原因，两者不必相同：重连先由 `openOnlineSession` 将旧会话标成 `device-offline`（`sqlite-connector-registry-repository.ts:136–145`）时，随后旧 socket 的首次收尾仍可通知 `heartbeat-timeout`，但不会改写库行。close/error 若先进入收尾，继续沿用既有 `heartbeat-timeout` 分类。精分 `socket-closed` / `socket-error` 涉及 `src/entities/execution/online-session.ts:11` 和 SQLite `src/frameworks/db/schema.ts:1423` 的白名单，还须保证 `src/frameworks/execution/remote-execution-machine.ts:93–103` 的非优雅下线仍裁决 `unknown`，建议另行设计而不在本单加枚举。旧会话的首次通知若晚于新会话已分发动作，现有消费者按设备遍历等待者（同一锚点），不在本单修改消费者；本单验证的是旧会话已开始收尾、新会话随后上线、旧回调晚到的路径。
- 不改心跳策略、实际掉线频率、告警规则、设备侧升级（#2166）或线上告警台账。不改变数据库 schema 和 WebSocket 协议。回滚方式为 revert 本修复提交或对应 squash 提交。

## Acceptance Test

| 场景 | 操作 | 预期及本地结果 |
|---|---|---|
| 心跳判死后 error/close | fake timer 触发扫描；主动关连接时合成 WS error + close | 同一 sid 的关闭持久化、会话下线通知、设备离线回调、offline 日志各一次，原因 `heartbeat-timeout`；通过 |
| 收尾等待期间重连 | 阻塞旧会话的关闭返回，完成同设备新 hello，放行旧关闭 | 新 sid 在线、投影保留，heartbeat.ack 与下行动作通道仍工作；通过 |
| 既有正常及掉线路径 | 运行网关、connector 执行/文件/shell、SQLite 会话及执行机注册表测试 | 六文件 50 测试通过；涵盖主动下线仍为 `device-offline`、未发 offline 的 socket 断线仍按 `heartbeat-timeout` 处理 |
| 线上验收 | 合入后连续观察两天，按网关 `connector device offline` 日志的 `sessionId` 分组，核对同一 sid 是否重复。中枢本机 high 事件仅能按 `deviceId`、`reason` 与时间窗口辅助对照（`src/app.ts:873–893`）；告警无 sid，不作每会话 high 次数断言 | 尚未开始；若窗口无掉线，只记录无样本，不能视为复验通过 |

## 验证

`npx vitest run tests/frameworks/execution/connector-ws-gateway.test.ts -t '同一会话被心跳判死后'`：在起点只加入测试时 `1 failed`，四项被观察的副作用各出现 3 次、预期 1 次，重连后投影列表实际为空；加入修复后原样运行 `1 passed`（21 skipped）。测试使用内存 SQLite 与合成 socket，不连接真实设备或告警库。

`npx vitest run tests/frameworks/execution/connector-{ws-gateway,execution-e2e,file-e2e,shell-e2e}.test.ts tests/usecases/execution/{connector-registry-repo,execution-machine-registry}.test.ts`：`6 passed` / `50 passed`。已过最简检查：复用连接表的原子移除和现有设备索引，无新增状态或依赖。
