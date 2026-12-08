---
id: F20261208untfx
title: wait 条件探针复用执行机边界，取消不迟发
summary: until 改走经现有门禁和 Bash 安全守卫校验的显式执行机，以 argv 交给 connector。取消覆盖准备窗口，合法纯计时 wait(600) 不再与外层看门狗抢同一时刻。
doc_type: feature
change_type: fix
tags: [wait, execution-machine, connector, steer, timeout]
modules: [src/interface-adapters/agent-runtime/tools/wait-probe.ts, src/frameworks/agent/tool-builder.ts, src/frameworks/execution/remote-execution-machine.ts, src/connector/action-dispatcher.ts, src/connector/shell-action-executor.ts, src/frameworks/agent/circuit-breaker-helpers.ts]
capability_test: "n/a: 执行机落点、取消窗口和看门狗时序均由确定性测试及真实 connector WSS 测试覆盖"
created_at: 2026-12-08
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
from: [F20261022wtpr, F20261111tdead, F20261203stwwk]
intent:
  problem: "wait 条件探针在中枢直接运行命令，绕过工具执行机边界。接入 connector 后，取消可能早于动作正式执行而被丢掉；另外 600 秒纯计时和看门狗同预算会竞态。"
  expected_effect: "until 不经中枢 spawn，缺机、未知机、离线、恢复链错机或守卫拒止时零动作；成功探针在显式设备的对话工作区以 argv 运行。取消在下发/准备阶段无迟发命令。合规的 600 秒纯计时先返回结果，未收尾的动作仍按硬上限 abort。"
  verify_by:
    type: behavior_check
---

# wait 条件探针复用执行机边界，取消不迟发

## 背景与目标

- #2135 修的是等待时能否 Steer、小獭是否有纯计时工具；初轮独立审视发现大獭既有 `until` 的执行边界不同（`40393d9b2` 的 `tool-factory.ts:925–937`）。搭档要求顺手修复（M-1ba19c9f）；本 PR 独立，不修改 #2135 的角色白名单或拒止口径。
- 既有等 CI/服务/状态语义保留，包括 GH CLI 的 0（成功）、8（等待）及 exit 1 的 stderr/表格分类。改变的是命令执行落点和对未确认回执的处理。无新命令黑白名单、默认机、Bash 执行语义或 SDK 改动。

## 设计与迁移

### 条件属于指定设备

`wait-probe.ts:17–41` 对每次探测复用已有 `gateExecutionMachine`（包括恢复链原机约束），再用真实 argv 的同序词串交给 `tool-builder.ts:24–28` 的原 Bash 守卫；只有两者放行才由现有 `ActionRunner` 下发 `shell.exec`。缺少宿主守卫、池投影或动作路由时关闭条件支路，纯计时不受影响。已存在的命令词形限制保留，不新增规则。设备执行的是 argv 而不是拼接 shell 命令，超时、流式输出和退出码走既有 connector 协议。

迁移：纯计时调用继续用 `wait({seconds, reason?})`。#2135 的角色边界保持不变：小獭不展示条件参数，显式传 `until` 即拒止。大獭的条件等待额外指定在线 `machine`；工作目录是所选设备上的对话工作区，凭据取该设备已有环境，不继承中枢身份。等 CI 的示例：`wait({seconds: 120, machine: <在线设备 id>, until: "gh pr checks 123 --repo owner/name"})`。不要用 `--json` 或 `--watch`；在无仓工作目录写明仓库。公开 #2134 的只读验证：仓内隐式查询 exit 0，无仓目录隐式查询 exit 1，同目录指定 `--repo` exit 0。检索在用的 `prompts/`、`.pi/` 与非历史文档，未找到另需迁移的 `until` 模板；不改历史快照。

超时/输出失控时请求取消；每流最多保留 1 MiB，文本回显截断至 2048 字符。收到确定进程退出时才按退出码轮询；无法确认执行结局时本轮报错、不盲目重发。这样不会把连接失败当作 CI 未绿反复执行。没有在原中枢路径上再叠检查，因为那会继续借用中枢 cwd/身份；没有猜测默认执行机，因为这会在恢复或离线时换落点。

### 取消覆盖动作生命周期

- 中枢登记请求后、下发前复查取消；若已取消，台账落 interrupted，不发 `action.request`（`remote-execution-machine.ts:127–142`）。
- connector 从接收 shell 请求即跟踪查台账阶段；执行器在等待工作区与 `ledger.start` 前同步登记，已有进程仍由原控制器终止（`action-dispatcher.ts:93–133,174–187`、`shell-action-executor.ts:76–112`）。保留已成功动作不重放的回执。用户 Steer 可以先回到原轮，工具不会再派下一次探测。

### 纯计时结果先于外层兜底

`tool_execution_start` 先于工具内部定时器（`durable-event-stream.ts:94–98`）。当两者都是 600 秒，外层可能先 abort。`circuit-breaker-helpers.ts:209–220` 只对合法纯计时且请求不超过配置上限的调用允许有限收尾：`max(配置, 计时 + 30s)`。如果配置更紧（低于请求），保持配置；条件等待仍用原 560 秒上限与独立探针预算。合法数字字符串按 SDK 同值换算；无关 `timeout`、越界或条件形态不能借此延长默认兜底。

**机制判定：无净新增机制。** 复用原守卫、机器池、执行器、台账、取消帧和看门狗，只补覆盖边界与竞态窗口。不引入新机制开关或新拦截规则。

## 验收

| 证据 | 可机械断言 |
|---|---|
| `wait-tool.test.ts`、`durable-wait-steer.test.ts` | 小獭的模型可见说明和参数表不暴露 `machine` / `until`；纯计时可结束并回显，显式传 `until` 即使附带合法机器也拒绝、无派发；SDK 层传入空 `until` 仍拒绝。 |
| `wait-tool.test.ts`、`connector-shell-e2e.test.ts` | 大獭非空 `until` 必须指定在线 `machine`。缺机、离线、错恢复机、缺守卫或拒止时无动作；有权限时真 WSS 设备台账出现 `shell.exec` 及原 tool call，设备工作区的只读 fixture 收到字面参数而非 shell 展开。中枢 `execFile` 未调用。 |
| `remote-execution-machine.test.ts`、`action-dispatcher.test.ts`、`shell-action-executor.test.ts` | 分别在中枢写台账、设备查台账、准备和设备 `ledger.start` 阶段取消；无下发或无子进程，已登记行按 interrupted 结算。 |
| `durable-wait-steer.test.ts`、`wait-tool-real-probe.test.ts` | 在途探针和两次探针间均可被 Steer 打断；恢复到原轮，且无虚假确认。真子进程大于 2KB 的输出仍按退出码判定并截断。 |
| `circuit-breaker-tool-deadline.test.ts` | 600 秒合法纯计时（包括数字字符串与空白 until）跨过旧截止并能正常清理；未完成于 630 秒中断；更紧配置与非法调用不延长。 |

## 验证

- #2135 合入后，以 `d480725f5` 为基重验：相关 16 文件 478 测试通过，含两种角色的描述、参数、执行拒止和 SDK Steer，另含守卫回放、真实 connector WSS 与动作台账；`tsc --noEmit` 与冲突文件 ESLint 通过。最简检查：只有大獭的条件等待接到原执行机与守卫，无替代守卫、Windows 分叉、协议字段或自动换机。
- 修前对照：干净 `40393d9b2` 上只应用新的看门狗用例，三条合法 600 秒用例均因外层先 abort 而失败；变更态 20/20 看门狗用例通过。
- rebase 前 `npm run test:capability` 全套实跑：16 通过、1 失败、50 跳过（缺少测试 LLM 端点）；Golden selftest 15/15 通过。`memory-relations.capability.test.ts:216` 的 `synced` 期望 1、实得 0。在本 worktree `git stash -u` 后以干净 `40393d9b2` 重建并单跑同一能力测试（5 通过、1 失败），同一断言仍失败。全套未绿，不以 selftest 替代模型实测或独立锚点重放。

## 残余风险与回滚

- 复用 Bash 守卫不等于 `until` 变成只读工具；仅保证采用同一信任边界，不能撤回已开始命令的既有副作用。动作已交给 SDK 进程启动后属在途取消，不能承诺没有短暂执行。connector 更新后才具备准备阶段的取消修复；旧 v2 设备仍须更新，不隐式回落，也不改变协议版本。
- #2135 先合入；本变更只把执行机探针叠到大獭条件分支，小獭继续只注册计时，无 `until` 或条件 `machine`；合并到主分支前，以组合角色用例及新 head 的独立复核为准。此次不为小獭扩大权限。
- 代码/connector 修复无数据迁移，需回滚时一并回退 hub 和 connector 至一致版本；撤回安全修复会重新暴露原中枢执行边界，优先滚动修复而不是用回滚规避门禁。
