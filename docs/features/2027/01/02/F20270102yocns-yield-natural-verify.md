---
id: F20270102yocns
title: 修复长会话 yield 成功交棒后误报 SDK 无已验证结束
summary: hasNaturalAnswer 原先在最多 8 页（512 个终态 generation 任务）内枚举匹配，超长会话扫不完恒返回 false；与「显式 witness 列表存在非本 run 终止项」（并行混合工具轮或跨 successor run 共享 witness 数组）叠加时，误抛 Yield requested termination but the original SDK run has no verified successful end 并把已完成交棒标成 failed。改为凭 answer 条目的 byTaskId 做 O(1) 精确溯源核验，保持原有语义与 fail-closed 边界不变。
doc_type: feature
change_type: bugfix
created_at: 2027-01-02
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
causal_links:
  from:
    - F20261215ypari
    - F20261224dqrem
capability_test: "n/a：仅修改会话持久化终态核验查询实现，不改动 prompt/skill/工具 schema/工具选择协议；由真实 pi-durable Harness 集成测试与既有 yield-teams 套件验证"
tags: [session, yield, durable, prompt-outcome]
modules:
  - src/frameworks/agent/room-task-commit.ts
  - src/frameworks/agent/durable-prompt-outcome.ts
  - tests/frameworks/agent/durable-prompt-outcome.test.ts
intent:
  problem: "海獭已 speak 交棒给搭档并写入交棒记录、durable submission 已 done 的情况下，长会话 invoke 仍报 failed，错误为 Yield requested termination but the original SDK run has no verified successful end（2027-01-02 库内实测 14 条真实 system error）。"
  expected_effect: "原 submission 已 done 且 answer 由本对话已 completed 的 pi.generation 任务产出时，无论会话历史 generation 数是否超过 512、也无论 explicitExits 是否混有并行非终止项或其他 run 的 witness，都不再误抛该错误；显式 yield 终止核验、异常终态 fail-closed 拒绝与团队终态核验语义保持不变。"
  verify_by:
    type: behavior_check
---

## 预注册

- 预期：任何 `status === "done"` 且 `answer` 为本对话已完成 `pi.generation` 任务结果条目的 `input` submission，在 `hasNaturalAnswer` 核验中返回 `true`（与历史长度无关、与表内其他 generation 无关）；非本对话条目、用户输入条目、工具结果条目、生产者任务未完成或 `outcome.result.entryId` 不等于 `answer` 时恒返回 `false`。
- 非目标：
  - 不改变 `yield(terminate:true)` 与其他工具并行调用时「全部工具结果均请求 terminate 才终止 run」的 pi-durable 既有规则，也不新增执行前拦截（既有 `mixed-end` 测试契约明确允许并行 `yield` 后轮次自然回答并标记 invoke `completed`）。
  - 不改动 `durable-prompt-outcome.ts` 的抛错条件与错误文案——真正「既无匹配显式终止、又无自然完成答案」时仍应抛错并 fail-closed。
  - 不修改 pi-durable 依赖源码，不迁移持久化 schema。

## 根因分析

报错唯一抛出点：`src/frameworks/agent/durable-prompt-outcome.ts` `verifyExplicitOrNatural`：

```ts
if (input.explicitExits.length && !explicit && input.settled.type === "input" && !await hasNatural(input, input.settled)) {
  throw new Error("Yield requested termination but the original SDK run has no verified successful end");
}
```

抛错需要三个条件同时成立，而前两条只是「有没有显式 witness」，真正决定真假的是第三条 `hasNatural`（底层即 `hasNaturalAnswer`）：

1. **`explicitExits.length > 0` 且 `explicit === false`（常见诱因，非 bug 本身）**：
   - **并行混合工具轮**：同一 assistant 消息同时调用 `yield(terminate:true)` 与 `speak`/`set_context` 等工具时，`yield` 自身返回 `terminate:true` 使 `durable-yield-execution.ts` 记录了 witness；但 pi-durable `endToolRound` 要求全批 `control.terminate === true`（`ordered.every(...)`）才终止 run，因此 run 继续执行并在下一轮自然产出文本答复，`submission.answer` 指向最终文本而非 yield 轮，`verifyYieldExit` 的 `original.answer === witness.assistant` 与全 slot `terminate` 检查为 false。
   - **跨 successor run 共享 witness 列表**：`DurableSession.submitPrompt` 先 `await submission.wait(context)`，随后 `await this.conversation.waitForIdle(context)`（`durable-session.ts`）。final 边界放出的排队 followUp 会启动后续 run 并向同一个 `this.explicitYieldExits` 数组 push 新 witness；`settleDurablePromptOutcome` 拿到的 `explicitExits` 因而混入后续 run 的 witness，没有一个与原 `settled` 匹配。
   - 以上两种情形下，原 `settled` 本身均已 `status === "done"`、交棒与 `speak` 内容均已落库，本质是「自然完成兜底」应当接住。
2. **共同根因（真 bug）：`hasNaturalAnswer` 用固定页预算枚举证明唯一性，长会话恒失败**（`src/frameworks/agent/room-task-commit.ts` 原 57–73 行）：
   - 原实现循环最多 8 页 × 每页 64 = **512** 个 `status: "terminal"` 的 `pi.generation` 任务（默认升序游标），扫到 8 页仍有下一页就直接返回 `false`，只有完整扫到底且 `matches === 1` 才返回 `true`。
   - 涉事会话 `pi.generation` 任务总数实测为 1,205–16,480，目标答复条目排在数万序号之后，永远不在前 512 条内。生产同构 SQL 重放 14 条样本全部返回 `false`。
   - 该错误一旦被抛出，`settleDurablePromptOutcome` 后续的 `observer.natural` 收尾也被跳过，`durable-session` 整轮被判 `failed`，形成「搭档收到了交棒、系统却报失败」的矛盾状态。
   - 附带影响：`durable-prompt-outcome.ts` 的 `hasVerifiedTeamEnd` 同样调用 `hasNatural`，长会话下的团队自然结束核验也会被同一 512 上限误判为 false。

## 第一性三关与方案取舍

### 第一性三关

- **存在吗**：问题真实存在且可重复——生产 14 条报错 100% 为已 `done` 误报；修复前用真实 `pi-durable` `Harness` + SQLite storage 造 515 轮真实 `noop` 工具历史（516 个真实 `pi.generation` 任务），在并行 yield 与跨 run witness 两个场景下稳定复现同一报错原文（修复前失败用例提交 `87ba74266`）。
- **方向对吗**：第一性追问「判断一次提交是否成功自然结束，需要证明什么」。答案不是「全表只有一个 generation 碰巧产出了它」，而是「`settled.answer` 这个具体条目，是否由本对话一个已 `completed` 的 `pi.generation` 任务作为结果产出」。pi-durable 在生成条目写入时已盖戳 `byTaskId`（`EntryRecord.byTaskId`，由事务在 `appendEntry` 时自动盖章），因此沿 `answer → tx.entry(answer).byTaskId → tx.task(...)` 做 O(1) 正向溯源，比反向全表扫描更准确、更便宜，且彻底消除页预算上限。无需另建「witness 按原 run 过滤」新机制——当 `hasNatural` 能可靠回答自然完成事实时，非本 run 的不匹配 witness 本就不应阻塞自然结束判定。
- **代价认了吗**：改动仅 1 个函数（约 8 行）+ 回归测试 + 本文档，无新状态、无新表、无迁移、无对外接口变化。对个别无 `byTaskId` 的历史/异常条目返回 `false`（fail-closed），不会误放行伪造答案。真实生产库实测不变量覆盖率：`647e4f96` 会话全部 805 个 `done` 的 `input` submission（含显式 yield 与自然结束）100% 满足 `answer.byTaskId` 指向本对话 `completed` 的 `pi.generation` 且 `result.entryId === answer`；另抽 7 个会话 99 个 submission 亦 99/99 命中。

### 候选方案对比

| 方案 | 内容 | 结论 |
|---|---|---|
| A（采用） | `hasNaturalAnswer` 改为 `entry.byTaskId → task` O(1) 精确核验，保留原 `verifyExplicitOrNatural` 判据 | 直击共同根因，同时治愈并行混合轮与跨 run witness 两类诱因；`hasVerifiedTeamEnd` 的长会话误判一并痊愈 |
| B（不采用） | 在 `executeDurableYield` 对「与其他工具并行且 `terminate:true`」做执行前 `toolError` 拦截 | 改变既有产品语义：既有 `mixed-end` 用例与 `yield-teams-outcome.ts` 明确断言并行 yield 后自然收尾应判 `completed`；且只治诱因 A，治不了跨 run witness 叠加 512 上限，不能根治 |
| C（不单独采用） | 仅按 `settled.entry` 过滤 `explicitExits` | 只是隐藏诱因，不修 512 上限下 `hasNatural` 的误判；与 A 叠加属于多余代码 |

### 机制识别检查点与修法决策树

- 修法分类：**决策树①（既有机制语义内修）**，`Modification-Class: narrow-fix`。
- 检查点逐项：未新增/修改配置项、未改状态机与生命周期状态定义（仅读取既有 `task.state` 终态字段）、无定时器、无新信号格式、无持久化 schema/存储位置变更、无持久决策分支新增、跨模块调用签名不变（`hasNaturalAnswer(tx, conversationId, answer)` 签名与调用方均不变，仅内部由 `scanTasks` 改为 `entry`/`task` 读取）。
- 未命中净新增机制项：读写范围严格限于原事务内同一份持久数据的只读查询方式替换，符合 `F20261224dqrem` 「保留 `hasNaturalAnswer` 供非 room 路径使用」的约束。

## 方案设计

`src/frameworks/agent/room-task-commit.ts` `hasNaturalAnswer`：

1. `const entry = await tx.entry(answer)`：条目不存在、`entry.conversationId !== conversationId` 或 `entry.byTaskId === undefined` → 返回 `false`。
2. `const task = await tx.task(entry.byTaskId)`：任务不存在、`task.kind !== "pi.generation"`、`task.conversationId !== conversationId`、`task.state.status !== "terminal"` → 返回 `false`。
3. 核验 `task.state.outcome.status === "completed"` 且 `outcome.result` 为对象、`result.entryId === answer` → 返回 `true`，否则 `false`。

复杂度：固定 2 次主键查询（O(1)），替代原最多 8 次分页扫描（最多读 512 行），长会话下延迟同时下降。

## 验证证据

- 失败用例固化 commit：`87ba74266`（仅新增 `tests/frameworks/agent/durable-prompt-outcome.test.ts`，修复前运行 3 失败 2 通过；两个主要失败均抛出原文 `Yield requested termination but the original SDK run has no verified successful end`，直接定位 `durable-prompt-outcome.ts:37`；另 1 个失败为 >512 任务后 `hasNaturalAnswer` 返回 false）。
- 修复后同一测试文件（断言零改动）5/5 通过，并连同 `room-task-commit.test.ts`（2 通过）、`yield-exit-evidence.test.ts`（7 通过）、`tests/usecases/conversation/yield-teams-checkpoint.test.ts`（24 通过）全部绿。
- 第 1 轮对抗审视建议发现处置（与修复分属不同 commit）：检视獭指出跨 run witness 用例原注释称「as DurableSession.explicitYieldExits holds」但用例构造的是前驱 run 的 witness（生产为后继 run 混入）。按 5a 约定仅修订测试注释表述并在此说明理由，未改动任何测试断言（用例对被测代码路径等价、红跑判别力不变，已由检视者独立复跑确认）。
- 真实库不变量核验：只读查询 `data/durable-sessions/*.sqlite`，805/805 与 99/99 命中 `byTaskId` 溯源谓词。
