---
id: F20261224efjix
title: 清除小獭解散剩余的保留拦截闸（11 处 preserveOtter 全拆）
summary: 昨天 F20261223rgate 只删了 usecase 层的 confirmIdle 证明块，DB 层 sqlite-routine-retirement.ts 仍留 11 处「保留小獭」业务闸（在途 invoke、房间派工未投影、受理凭证、定向工作终态、代际/绑定证明、换世恢复/预留、未闭环待办、未结束定时任务、读回变化、同事务计数）。本特性把它们全部拆除：解散只剩四条机械底线（不自解散、大獭不可解散、不跨对话、真实异常如实报错），未闭环待办/定时任务/在途派工不再拦截退场。
change_type: refactor
capability_test: "n/a：拆除解散拦截逻辑，由 vitest 行为测试覆盖"
tags: [governance, safety-gate, friction-removal, dissolve]
modules:
  - src/usecases/otter/routine-retirement.ts
  - src/usecases/otter/dissolve-otter.ts
  - src/frameworks/db/otter/sqlite-routine-retirement.ts
  - src/interface-adapters/agent-runtime/tools/tool-factory.ts
  - tests/usecases/conversation/otter-retirement-race.test.ts
created_at: 2026-12-24
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
intent:
  problem: "小獭做完工作后仍可能被解散链路的业务闸锁死：DB 层保留 11 处 preserveOtter——在途 invoke、房间派工未投影、受理凭证不明、定向工作未精确终态、换世待恢复/预留、未闭环待办、未结束定时任务、代际或绑定证明不全都会拒绝解散，烂尾台账变成永久锁死退场的死锁"
  expected_effect: "解散只剩四条机械底线（不能解散自己、大獭不可解散、不能跨对话解散、真实异常如实报错）；有未闭环待办、未结束定时任务、在途 invoke、未投影派工的小獭照常解散成功且状态归档；错误文案不再出现「保留小獭」"
  verify_by:
    type: behavior_check
---

# 预注册

搭档裁决（多次一致）：「我不懂为什么解散小獭都要有安全闸」（12/23）、「我肯定要把那个闸下了」（12/23）、「只要有误拦效果的闸都是坏闸，要么能保证一次性百分百修复好，要么就必须拆除！没别的选择」（12/24）。

## 四栏退役接管表

| 被删保护 | 原想防的故障 | 早期信号 | 接班人 |
|---|---|---|---|
| 在途 invoke / isRunning 拒绝解散 | 解散一个还在跑的小獭丢掉未完成工作 | 解散回执出现真实异常 | 未完工作不再拦截解散、无任何运行中拒绝闸：retireRoutine 先 `stopRuntime` 仅停内存运行体（abort/evict/映射，`pi-session-factory.ts` stopRuntime；不碰任何数据库删除，不依赖 handoffWriteFence 装配），随后**单事务原子提交**：归档+退场+状态+agent_sessions 映射删除+otter 配置行删除（app.ts 布线注入 wipe）。停止失败在落库前中止、DB 完全未动；事务失败则全量回滚——配置不丢，「配置已删、事务回滚」的半态被结构性消灭（真实数据库回滚回归测试钉死）。DB 在途 invoke 记录不拦截、随解散留台账 |
| 房间派工未投影 / 受理凭证不明 / 定向工作未精确终态 | 已接纳的派工被解散吞掉、房间接棒凭据丢失 | 派工 entries 查不到接收 invoke | entries/invokes 台账不动、历史可查；signal-router 对 dissolved 目标按 skipped_inactive 跳过（有账可见），不吞不炸 |
| 换世工作待恢复 / 换世预留未完成 | 解散后 pending resume/预留成孤儿 | restart_pending_* 表残留行 | 台账保留可查；恢复扫描对 dissolved 目标自然跳过 |
| 未闭环待办 / 未结束定时任务 / 读回变化拒绝 | 小獭带着烂尾待办和活定时任务消失 | matters/scheduled_tasks 指向已解散獭 | 待办：WAITING_OTTER 转 OPEN 待重派（reopenMattersForDissolvedOwner 钩子，失败仅日志）；定时任务：解散不改写任务本体，任务保持 active，到点触发时 `resolveExecutorOtter` 因执行体不在名册返回 no-such-role-in-roster（`src/usecases/scheduler/resolve-executor-otter.ts:39-41`），scheduler-service 落 skipped 执行记录并 `degradeRosterMissToPending`（once 任务收「任务将按 once 语义删除」系统通知；cron 任务保持 active 持续产生 skipped/pending 台账直到人工改派或删除）——不会静默删除，也不会继续点火执行 |

## 保留的四条机械底线

1. 不能解散自己（dissolve_otter 工具层显式拒绝）。
2. 大獭（type=big）不可解散（DissolveOtter.execute 显式拒绝 + DB 层 `o.type='small'` 条件双保险）。
3. 不能跨对话解散（工具层在场名单守卫 + DB 层 binding 查询 `NOT EXISTS` 跨对话绑定、归属唯一性核实，失败报真实错误）。
4. 解散过程真实异常如实报错：事务写失败、执行体收尾失败、乐观并发冲突（快照读回后 generation 变化）都以真实错误呈递并整体回滚，不再包装成「保留小獭」死锁文案。

## 机制判定说明

本变更是拆除既有误拦机制，无净新增机制：不引入新决策者（第 1 问通过，解散决策权本来就在搭档/大獭）；保留的三禁与并发冲突全部走 DB 机械条件与事务原子性，不靠自觉（第 2 问通过）；乐观并发保护收窄为 generation 单键比对，删除的 roomKeys/lastInvoke/deliveryEntryId 等快照字段只为 preserve 收集证据存在（第 3 问通过——解散深潜证据改为 entries/matters/scheduled_tasks 台账本身）。

实现取舍：RoutineRetirementRuntime 接口删除 isRunning——解散链路无「先停运行体」的设施（halt_otter 只是打标不中断流式会话），真机运行中解散由底层会话写锁以真实技术错误拒绝；isRunning 业务闸对测试桩而言是无差别误拦源，删除后行为测试钉死「运行中照常解散」。

## 负面向验收（本次变更破坏/绕过了什么）

- 绕过保护一：解散不再等未闭环待办闭环——烂尾待办由 dissolve 钩子转回 OPEN 待重派，而非消失；若钩子注入失败仅日志，待办留 OPEN（可见、可手动处置）
- 绕过保护零：解散不再拒绝运行中目标——执行中会话被 abort 后解散完成；执行体停止失败时落库前中止（小獭完好），删库动作（会话映射+配置行）与解散三表同事务原子提交、失败全量回滚，无半态；若 stopRuntime 持续失败（如锁异常），解散无法进行，需人工排查。
- 绕过保护二：解散不再等定时任务结束——active 定时任务本体保留且目标执行体已不在名册，触发时 resolveExecutorOtter 判 no-such-role-in-roster 落 skipped 记录（once 任务收删除通知后自清，cron 任务持续留 skipped/pending 台账）；不会静默删除，需搭档/大獭手动改派或清理。
- 绕过保护三：解散不再要求房间派工精确交付终态——未完成的派工记录留在台账，不会丢，也不会被执行。
- 三禁与事务原子性、乐观并发保护未破坏（测试钉死）。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 未闭环待办 + active 定时任务 | `npx vitest run tests/usecases/conversation/otter-retirement-race.test.ts` | 「有未闭环待办与未结束定时任务：照常解散」PASS，解散成功、台账保留 |
| running invoke / isRunning | 同上 | 「目标执行体标记为运行中：不再以 isRunning 拒绝解散」PASS |
| 跨对话绑定 | 同上 | 「三禁：跨对话绑定的小獭拒绝解散」PASS，报归属核实失败 |
| 并发改写代际 | 同上 | 报乐观并发冲突真实错误，解散未生效 |
| 类型与全量行为 | `npx tsc --noEmit` / 相关 vitest | 无错误、全绿 |
