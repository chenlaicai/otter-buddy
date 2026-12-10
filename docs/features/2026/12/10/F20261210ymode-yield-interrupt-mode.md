---
id: F20261210ymode
title: yield 加 mode 参数：派工獭自决排队或标急打断，interrupt 强制带理由
summary: 链式派工遇目标忙碌时的投递方式从「系统按发送者身份硬编码（獭派工强制排队）」改为派工獭在 yield 上用 mode 参数自决——queue（默认，SDK 队列消化）/ interrupt（steer 标急打断，机械校验必填理由）。恢复 F20260908rlcp 收敛模型「steer = 调用方标急」的獭侧标急权（10/26 锁事故后临时收走）。
doc_type: feature
change_type: feature
tags: [yield, dispatch-chain, signal-protocol, steer, followUp]
modules: [src/interface-adapters/agent-runtime/tools/tool-factory.ts, src/usecases/conversation/dispatch-chain-engine.ts, src/usecases/conversation/send-entry.ts, src/bootstrap/platforms.ts]
capability_test: "tests/usecases/conversation/dispatch-chain-delegation.test.ts"
created_at: 2026-12-10
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
from: [F20260908rlcp, F20261026cnsv, F20261027cnsv]
intent:
  problem: "2026-12-10 搭档对齐原话：「是steer还是followup，由发出獭决定，也就是说，给yield加一个参数，自行决定本次的发言应该是steer还是followup」。现状系统按发送者身份硬编码：用户消息默认打断、獭派工强制排队——急事派工没有不等队列的出口。"
  expected_effect: "派工獭 yield 时可声明 mode=interrupt 使忙碌目标被 steer 打断（注入文本带打断理由）；缺省 mode=queue 行为与现状完全一致（排队消化）；mode=interrupt 缺理由被机械拒绝。"
  verify_by:
    type: behavior_check
---

# yield 加 mode 参数：派工獭自决排队或标急打断

## 背景

搭档 2026-12-10 对齐原话（意图锚）：「是steer还是followup，由发出獭决定」「interrupt 约束够；不用日报」「消化顺序用pi自带的Followup，不需要做额外的优先级」。

历史脉络：9/8 收敛模型（F20260908rlcp）本是「followUp 默认 / steer 调用方标急 / abort」三动作；10/26 锁超时事故后（F20261026cnsv/F20261027cnsv）为安全把獭侧标急权收走，链式派工强制 followUp 排队。本特性把标急权按原模型还给派工獭。

## 方案

1. **yield 工具新增 `mode` 参数**：`"queue"`（默认）| `"interrupt"`。`mode=interrupt` 机械校验 `reason` 必填（打断理由是接收獭判断如何处置的唯一依据）。
2. **路由随 yield entry 走**：mode/reason 写入 yield entry 的 metadata（复用 assignmentRole 同款通道，链引擎只读已提交条目、不信工具参数）。
3. **链引擎投递分支**：hop 带 interrupt 且目标忙碌 → `steerSession` 注入「## 链式派工（标急打断）\n打断理由：…」；steer 未命中（恰好转空闲/房间会话）或异常 → 落回 followUp 排队，不丢任务。缺省 queue 路径零改动。
4. **装配**：bootstrap 把 PiSessionFactory.steerSession 接入链引擎 deps。

## 影响范围

yield 工具 schema 与校验、yield entry metadata、链引擎忙碌投递分支、bootstrap 装配。用户消息路径（signal-router）不受影响；空闲目标不受影响（直接 invoke）。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| 标急权归属 | 派工獭自决（mode 参数） | 系统按身份硬编码（现状） | 派工獭掌握任务紧急度上下文；9/8 收敛模型原设计即「调用方标急」 |
| interrupt 防滥用 | reason 必填（机械校验），不设额度 | 日报曝光次数 / 白名单 | 搭档 2026-12-10 拍板：「interrupt 约束够；不用日报」；10/29 哲学：先放通、出问题再收 |
| mode 传递通道 | yield entry metadata（复用 assignmentRole 通道） | DB 新列 | 链引擎已读 entry.metadata（L354 现状），零迁移 |
| steer 未命中兜底 | 落回 followUp 排队 | 直接 invoke / 报错 | 目标恰好转空闲时排队消息立刻被消化，任务不丢；直接 invoke 会撞锁 |

### 机制预算四问（机制识别命中：新增工具参数 = 新信号语义）

1. **解决什么问题**：急事派工无出口——忙碌目标只能排队，派工獭无法表达「这事等不得」。
2. **为什么是参数而非新机制**：9/8 模型本有「调用方标急」，10/26 是临时收权；mode 参数是恢复原设计的最小形态，不引入新概念（复用 steerSession 既有能力）。
3. **后续机制**：P2 yield 多次化、P3 队列多点（搭档 2026-12-10 对齐的三期路径）；本期不动这两者。
4. **退役条件**：若 interrupt 被滥用（獭间互相打断成灾），先收为「仅大獭可用 interrupt」再评估——届时日报/台账数据说话。

## 验证

| 场景 | 操作 | 预期结果 |
|---|---|---|
| interrupt 缺理由 | `validateYieldParams({to:["某獭"],mode:"interrupt"})` | 拒绝，提示 reason 必填 |
| interrupt 理由空白 | reason="   " | 同样拒绝 |
| mode 非法值 | mode="urgent" | 拒绝，提示 queue/interrupt 两档 |
| interrupt 正常 | 链引擎 hop 带 mode=interrupt + 目标忙碌 | steerSession 被调、文本含「标急打断」+ 理由、followUp 未被调 |
| steer 未命中兜底 | steerSession 返回 false | 落回 followUp 排队，任务不丢 |
| 缺省 queue 回归 | 既有委托测试套件 | 行为不变（9 既有用例全过） |

- `tests/interface-adapters/yield-route-validation.test.ts` 13/13（新增 4）；`tests/usecases/conversation/dispatch-chain-delegation.test.ts` 11/11（新增 2）
- 回归：tests/usecases/conversation/ + tests/interface-adapters/agent-runtime/tools/ 全量 1060/1060 通过；`tsc --noEmit` 通过
- Golden gate：子集（golden 场景集 + talking-stone-routing + big-otter-dispatch）真机执行记录见 PR Verification 节
- 已过最简实现检查：复用 entry metadata 通道与既有 steerSession，无新依赖、无新概念

## 改动范围

| 文件 | 操作 | 说明 |
|---|---|---|
| src/interface-adapters/agent-runtime/tools/tool-factory.ts | M | yield schema 加 mode + 校验（interrupt 必填理由）+ 落 entry |
| src/usecases/ports/otter-tool-client.ts | M | createYieldEntry 端口加 yieldMode/yieldReason |
| src/usecases/conversation/send-entry.ts | M | CreateYieldEntryInput 加字段 + metadata 写入 |
| src/usecases/conversation/dispatch-chain-engine.ts | M | ChainHop 加字段 + routeCommittedYield 读取 + delegateBusyHop steer 分支 |
| src/bootstrap/platforms.ts | M | steerSession 装配进链引擎 |
| tests/helpers/committed-yield.ts | M | 夹具 publish 支持额外 metadata |
| tests/usecases/conversation/dispatch-chain-delegation.test.ts | M | 新增 interrupt 两例 |
| tests/interface-adapters/yield-route-validation.test.ts | M | 新增 mode 校验四例 |
