---
id: F20261209erbom
title: yield 参数截断故障的三处引导修复：拒绝文案点破传输丢失、重试提醒给熔断出口、终态气泡区分死因
summary: kimi 流式间歇性只交付 yield 参数首键（outcome/reason 静默丢失），模型无法区分「没传」与「传了但丢了」而空转重试 8-13 次直至 invoke 失败。在既有校验拒绝文案、no_yield 重试提醒、终态失败文案三处附传输丢失识别与 restart_otter 熔断引导，并把终态文案从「未调用 yield」修正为按 toolCallCount 区分真实死因。
doc_type: feature
change_type: fix
tags: [yield, kimi-streaming, truncation, retry-guidance, dx]
modules: [src/interface-adapters/agent-runtime/tools/tool-factory.ts, src/usecases/conversation/agent-turn-orchestrator/retry-policy.ts, src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts]
capability_test: "n/a: 仅工具错误文案与重试提醒文案（运行时文本，非 system prompt/skill 触发语义）；行为断言见单元测试"
created_at: 2026-12-09
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
from: [F20261203yldfx, F20261208yldmg]
intent:
  problem: "2026-12-09 对话 82f71e1a 二连发：kimi-256k 间歇性只交付 yield 参数首个键（落地存档为合法 JSON {\"to\":[\"user\"]}，无 argumentsError），outcome/reason 丢失 → 路由校验拒绝 → 模型原样重试 13 次（09:41）/ 8 次（14:09）均失败 → no_yield 耗尽 invoke failed 靠自重启恢复；终态气泡「重试后仍未调用 yield 工具」把排查方向带偏（实际调用了 8 次都被拒）。"
  expected_effect: "同症再发时：①校验拒绝文案点破「参数在传输中丢失」并给出熔断出口（完整重写一次 → 连续 2 次失败 restart_otter），模型不再无引导空转；②no_yield 重试提醒在 toolCallCount>0 时附同样引导；③终态失败气泡按 toolCallCount 区分「未调用」与「有调用但未形成有效交棒」，排查不再被误导。"
  verify_by:
    type: behavior_check
---

# yield 参数截断故障的引导修复

## 预注册（补记）

本修复由搭档 2026-12-09 14:18 报障驱动（「yield 信号重复投递又出现了」+「outcome 参数落地故障连续 8 次重试失败」），14:46 明确「根治修复，不用问要不要修」。排查先行（troubleshooting），根因定位后才定修复范围；动代码前未单独写预注册段，此处补记并如实说明：预注册纪律本轮漏执行，下不为例。

## 案发现场（根因证据链）

**现象**：对话 82f71e1a 的大獭（kimi-256k）今天两次 yield 落地故障——上午 09:41-09:46 连续 13 次、下午 14:09-14:18 连续 8 次，仅 `to` 参数到达服务端，`outcome`/`reason` 丢失。第二次把 invoke 打到 failed 终态，獭自重启（14:18:22）后立刻恢复（重启后 yield 全参数正常落地）。搭档侧观感：大獭反复发言、一次自交棒、失败气泡、重启后同一段内容讲两遍——被误认为「yield 重复投递复发」。

**根因**（置信度高，存储证据链完整）：

1. 封存会话存档（`data/durable-sessions/30288072-*.sqlite` entries 表）中，失败调用的落地参数清一色是 `{"to":["user"]}`——**合法 JSON、无 argumentsError**（如条目 id 18556，call_id `yield_205_...`；同族失败条目 18556-18660、上午 18230-18310）。
2. pi-ai 流式最终解析是严格 `JSON.parse` + 控制字符修复（`node_modules/@earendil-works/pi-ai/dist/utils/streaming-json.js:440` → `json-parse.js:91 parseToolCallArguments`），不会自动闭合截断 JSON——所以原始流里它就是「完整且只有 to」。**截断发生在 kimi 服务端/模型侧，我方管道如实交付。**
3. 与 11/13 空 text 块、11/25 碎片聚合（`src/frameworks/agent/assistant-message-sanitizer.ts` 头注）同族——kimi 流式协议副作用第四形态；但本形态无碎片块、无解析错误，静默截断，现有 sanitizer 完全不可见。
4. 如实标注的未分流点：「kimi 服务端截断」与「模型本身只生成了 to」现有证据无法区分；两种可能下我方修复策略相同（不可防，只能快识别快恢复）。

**加重因素（我方可修，本次修复对象）**：

- 校验拒绝文案（`tool-factory.ts` validateFullYieldRoute）只描述「参数不合法」，不点破「传了但丢了」的可能——模型只能原样重试，而截断对同形同参数调用近乎确定性地复现（8-13 连发实证）。
- no_yield 重试提醒（`retry-policy.ts` buildYieldRetryMsg）「你上一次行动未用 yield 结束」对被拒场景同样误导。
- 终态失败气泡「重试后仍未调用 yield 工具」（原 `orchestrator.ts:1058`）与事实相反（调用了 8 次），直接误导搭档当天的排查方向。

**预期 vs 实际对照**：预期=yield 参数完整到达、校验通过、交棒落地；实际=参数静默截断、校验拒绝、模型空转重试、invoke failed、搭档看到重复发言。

## 设计取舍

修法决策树①（既有机制语义内修），Modification-Class: `narrow-fix`。不改任何校验规则、重试次数、闸门口径——只改三处文案的信息质量，并新增一个纯函数承载终态文案分流。

机制识别检查点（动手前判定，逐项）：新配置项？无。新持久化状态？无。新信号/通知通道？无。新存储/台账？无。判定：全部未命中，不触发机制预算四问。

- **拒绝文案附引导（tool-factory.ts）**：六处截断症状面错误统一附引导——四条路由类错误（validateFullYieldRoute）+ to 非数组/缺失 + 受限档收件人缺失（delta 2 起引导含**实收参数键回显**：报错点持有实收参数这一可观测事实，回显「本次实收参数键：…」让模型与自己的意图客观对账，不靠自述）。类型错误（decision 非布尔等）与受限档禁参错误不附——那不是截断症状，附了是噪音。`validateFullYieldRoute` / `validateYieldParams` 从模块私有改为导出（纯函数，为直测；仓内 resolveTargetRepo 有同型先例）。
- **重试提醒附引导（retry-policy.ts buildYieldRetryMsg）**：仅 `toolCallCount>0` 分支附——无工具调用时无截断嫌疑，不附。orphan-text 分支不动（旁白流失是另一死因）。
- **终态文案按死因分流（新纯函数 buildNoYieldFailBody）**：`truncated`（stopReason=length）原文案不变；`toolCallCount>0` 新文案「重试后仍未形成有效交棒：本轮有 N 次工具调用但 yield 未落地——若 yield 连续被参数校验拒绝……属已知间歇性参数传输丢失故障，restart_otter 重启该獭可恢复」；`toolCallCount=0` 保留「重试后仍未调用 yield 工具」（确证未调用时原文案准确）。orchestrator 内联构造改为调用该函数；终态的 toolCallCount 用**跨 attempt 累计值**（RouteContext.cumulativeToolCallCount）——末次 attempt 零调用时不回退误标（重试提醒保留末次口径，「你上一次行动」语义正确）。
- **被否替代**：①在 pi-ai 层检测截断——不可行，落地参数是合法 JSON，语法层无信号可检；②自动熔断（系统替獭 restart）——新机制，且自动重启是有副作用动作，归人/归獭自主，不做；③重试提醒里回显上一次拒绝原因——需要把工具结果穿到编排层，接口改动与收益不成比例，拒绝文案本身已带引导。

## 对抗审视处置

### delta 1（检视獭-yield引导，3 严重 5 建议）

- 严重 1（注释编号夹带 4 处）：已除——代码/测试注释改用日期 + 特性文档指引，编号只留在特性文档；check-pr-anchor-discipline 本地复跑绿。
- 严重 2（PR body 缺强制段）：已补齐 Rollback / 证据分层声明 / 测试改动声明（方向：收紧）。
- 严重 3（分支落后 main）：已 rebase 到 35f51245f 之后，复跑验证。
- 建议 1（to 非数组与受限档同属截断症状面）：采纳——两处错误同附引导，validateYieldParams 导出直测，新增 3 测试。受限档「禁内部编排参数」错误不附（模型真填了禁参，非截断症状）。
- 建议 2（判别客观性取舍）：见下方「终态」。
- 建议 3（「speak 后忘 yield」场景也见到引导）：接受为可容忍噪音——同为条件句（「若你调用过 yield 但被参数校验拒绝」），不构成错误指令。
- 建议 4（toolCallCount 口径是末次 attempt）：采纳并实现——新增 RouteContext.cumulativeToolCallCount（跨 attempt 累计），终态文案改用累计值；重试提醒保留末次口径。
- 建议 5（pre-existing 基线证据不足）：补强——main 仓单跑 7/7 绿 + worktree 单跑 7/7 绿 + 仅并行全量超时，三点支持负载型抖动。

### delta 2（同检视獭复核，1 新严重 2 建议）

- 严重 B2（文档未同步 delta 实现，4 处不一致）：本次一并修订（六处错误面/双函数导出/测试数 54→58/风险段/验收表补三行）。过程教训如实记：delta 1 的文档处置段当时因一次多编辑原子失败未落盘，回执声称「已写入文档」失据——本次先落文档再回执。
- 建议 1（建议 2 处置终态不成立 + 实收参数是可观测事实）：**终态 = 采纳实现**——检视意见成立：报错点持有实收参数（可观测事实），不应只回静态建议。落地为「实收参数键回显」：六处引导文案从静态常量改为 `buildYieldTransmissionLossHint(receivedKeys)`，回显「本次实收参数键：to/…」——模型把自己的意图与回显客观对账即可自判「没传 vs 传了但丢了」，不靠自述（现场 entry 18310 thinking 实证自述会误归因）。原「判别不可判」结论收窄为：语法层不可判，语义层靠实收回显可判，本 PR 已落地后者。
- 建议 2（cumulativeToolCallCount 无测试锁定）：采纳——新增 orchestrator 级回归测试 2 例（attempt1=8 次/末次=0 → 终态带累计数「未形成有效交棒」；两 attempt 均零 → 保留「未调用 yield」原文案），改回单 attempt 口径会红。

## 影响范围

所有獭的 yield 工具错误返回、no_yield 重试系统提醒、no_yield 耗尽终态气泡。合法调用路径零变化（校验规则、通过条件、事件、落账均未动）。无 DB/配置迁移。

## 验证

最简实现检查：已过——三处均为文案级改动 + 一个纯函数抽取，无更少代码路径。

### 失败用例证据（bugfix）

- 修复前：`npx vitest run tests/interface-adapters/yield-route-validation.test.ts tests/usecases/conversation/agent-turn-orchestrator/retry-policy.test.ts` → 10 failed / 41 passed（validateFullYieldRoute 未导出、buildNoYieldFailBody 不存在、三处文案无引导）。
- 修复后：同命令（route + retry 两文件）→ 54 passed（delta 2 后 55）；三目标文件口径见下节「回归」（59）。
- 现场复现不可行说明：截断发生在 kimi 服务端/模型侧，无法在测试环境复现真实截断流；固化的失败证据 = 对「截断症状参数形」（仅 to 到达 / reason 缺失 / close 带非 user 目标）的新断言修复前全红、修复后全绿。

### 回归

- `npx vitest run tests/interface-adapters/ tests/usecases/`：rebase 前时点跑 270 文件 / 3391 用例 → 3389 passed / 1 skipped / 1 failed，唯一失败 `tests/interface-adapters/github/issue-binding.test.ts > OPEN 放行` 为并行负载下 5s 超时；**pre-existing 基线证据**：main 仓单跑该文件 7/7 绿 + 本 worktree 单跑 7/7 绿 + 失败仅出现在并行全量跑（三点共同支持负载型抖动，与本次改动路径无耦合）。当前 head 同命令复跑：**275 文件 / 3486 用例 / 0 failed**——反向佐证上述抖动结论。
- `npx tsc --noEmit`：通过；`npm run lint:intent`：100%。
- `tests/interface-adapters/agent-runtime/tools/yield-close.test.ts`（既有 yield 行为锁）13/13 通过。
- delta 1 复跑（rebase 后 + 建议 1/4 落地）：目标 16 文件 187 用例全绿；check-pr-anchor-discipline 本地复跑绿。
- delta 2 复跑（实收回显 + 累计口径测试落地）：目标三文件 59 用例全绿（yield-route-validation 10 + retry-policy 45 + toolcall-count-fallback 4）；tsc 通过。新增用例：空参数对象回显「（空）」1 例 + orchestrator 累计口径 2 例；另在既有两例补实收键断言（to 非数组/缺失例 →「实收参数键：outcome」；受限档 to=[] 例 →「实收参数键：to」）；第一例（to=["user"]+outcome 缺失 →「实收参数键：to」）的断言在 delta 1 已落地。

### 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 截断症状：to=['user'] 无 outcome | 单测 `validateFullYieldRoute({to:["user"], receivedKeys:["to"], ...})` | 返回错误同时含「真需搭档行动才请求接棒」「参数在传输中丢失」「restart_otter」与实收回显「实收参数键：to」→ PASS/FAIL |
| 截断症状：request_user 缺 reason | 单测 | 错误含「非空 reason」+ 传输丢失引导 → PASS/FAIL |
| 截断症状：to 非数组/缺失 | 单测 `validateYieldParams({outcome:"close"}, false)` | 错误含「to 必须是参与者名称数组」+ 引导 + 实收回显 → PASS/FAIL |
| 截断症状：受限档收件人缺失 | 单测 `validateYieldParams({to:[]}, true)` | 错误含「只能 yield 给 'user'」+ 引导；受限档禁参错误不附 → PASS/FAIL |
| 合法调用 | 单测四组合法参数 | 全部返回 null（零行为变化）→ PASS/FAIL |
| 类型错误 | decision 传非布尔 | 报错但**不**附传输丢失引导（防噪音）→ PASS/FAIL |
| no_yield 重试提醒 | `buildYieldRetryMsg(5,false)` | 含「参数在传输中丢失」+「restart_otter」；`buildYieldRetryMsg(0,false)` 不含 → PASS/FAIL |
| 终态气泡分流 | `buildNoYieldFailBody` 三态 | truncated→截断文案；toolCallCount>0→「未形成有效交棒」+故障名+恢复路径；=0→原「未调用 yield」→ PASS/FAIL |
| 终态累计口径 | orchestrator 级：attempt1=8 次调用、末次=0 | 终态气泡写「未形成有效交棒」且带累计 8 次，不回退「未调用 yield」；两 attempt 均零调用则保留原文案 → PASS/FAIL |
| 外部可观察行为 | 修复后若同症再发，对话流终态气泡 | 显示「未形成有效交棒…参数传输丢失…restart_otter」而非「未调用 yield 工具」（人工判读：依赖 kimi 侧间歇故障复现，无法机械触发） |

## 风险与回滚

风险：错误文案变长（六处错误各附一句引导 + 实收键回显），对模型注意力有轻微稀释；类型错误与受限档禁参分支刻意不附以控制噪音。回滚：`git revert` 本 PR 即恢复原文案，无状态/无迁移。
