---
id: F20261215rshnd
title: 水位交接的应用世代写入保护（隔离原型）
summary: 在隔离原型中，旧重启与补建世代在修改应用库前取得与 Pi 写入共用的所有权。未接入生产启动和恢复队列。
doc_type: feature
change_type: fix
created_at: 2026-12-15
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
tags: [session, recovery, durable]
modules: [src/usecases/otter/manage-session.ts, src/frameworks/agent/handoff-write-fence.ts, src/frameworks/agent/pi-session-factory.ts]
intent:
  problem: 水位交接持久保留新世时，仅在 Pi 写入前检查会留下应用写入窗口；旧重启可能先归档源世，补建也可能抢占目标位置。
  expected_effect: 保留存在时，旧重启和补建都在修改应用库前被拒；没有保留时仍执行正常归档、Pi reset 和新世写入。
  verify_by:
    type: behavior_check
---

## 隔离验证结果

基线 `4ba9652f0` 上的原型只在 Pi 适配器保护写入时，旧重启收到拒绝，但源世已标记 `restarted`，active 变空。现在 `ManageSession` 在第一次应用写入之前通过生命周期网关持有同一文件所有权；Pi reset 与后续新世登记沿用此次持有，不另做独立预检查。补建走相同的 `createSession` 入口。`DurableSession` 保留写前和热注入检查；后台提交若已经入场，则计入在途，直到 SDK commit 结束。所有权只在单中枢进程内有效，跨重启以应用库已提交的保留阻止其他入口。

- `HANDOFF_FENCE_STRICT=1 ./node_modules/.bin/vitest run tests/frameworks/agent/handoff-write-fence.test.ts -t 'red control'`：源世仍 active，Pi transcript 前后相等。补建反例也验证不会先插入 active。
- `./node_modules/.bin/vitest run tests/frameworks/agent/{handoff-write-fence,durable-handoff-reset}.test.ts`：13 项通过，独立 SIGKILL 用例在默认执行跳过；无保留的正常对照在归档到 reset 的窗口仍持有票，随后确切写入一条 reset、新世链接源世。
- 对话工作区 `drafts/20261215-colink5-fence-prototype.sh` 使用临时双库和 `SIGKILL` 单跑保留重启，再跑其余原型测试。

## 边界与后续

原型没有接入 app 装配，也没有恢复者、原交棒绑定或 @ 入队；原两条续跑红测尚未转绿，消息已提交未路由、释放已提交未唤醒都尚未验证。不要将适配器拒绝用于已经接纳但未持久待派的用户动作。后续仍需按原裁决在消息和准确派发入场处建立事务边界，复用一个消费器，不从现有旧轮 `done` 或其他较新 invoke 推断本工作已恢复。无生产迁移、SDK 升级或新模型请求。

机制判定：原型新增持久保留与本地写门，尚无生产状态机。没有改变接纳和放弃的决策归属；保留拒绝、在途与可见写入由库断言和实测覆盖，覆盖所有入口仍须异体审；保留关联 work key 与两世代便于检查，但上线前仍须补齐工作键到真实恢复 invoke 的证据链。

## 独立预审 delta（仍不得装配）

在 Pi session 锁之后取得单一应用世代票，区分普通 SDK 写计数。同键嵌套 reset 沿用已有票；正常调用或既有 handoff 不能倒序等待。竞争的补建遇到排他票立即拒绝；切换发现未解释的新行时不再采用旧的认领逻辑。`isRunning` 拒绝前移到两个层均已握有所有权时，早于第一次应用写入。隔离验证见 `handoff-write-fence.test.ts`：两个预审反例、Pi 锁在前的并发屏障、错绑定以及正常重启使用真实入口和临时双库。

**未关闭**：旧 reset 还没有按工作键落盘的提交凭据。真实 Pi 提交后模拟应用插入失败，再走旧重试，仍可追加第二条 reset。`HANDOFF_FENCE_REQUIRE_RECEIPT=1 ./node_modules/.bin/vitest run tests/frameworks/agent/handoff-write-fence.test.ts -t 'known gap'` 是预期红；不能把这版当作通用 reset 错误原子化，也不能因预审两个窄复现转绿而装配此入口。恢复队列 WIP 已独立封存，本 delta 不改变队列。
