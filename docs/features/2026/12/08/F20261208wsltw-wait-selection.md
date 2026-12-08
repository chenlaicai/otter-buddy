---
id: F20261208wsltw
title: 主动等待优先走可 Steer 的 wait，小獭仅可计时
summary: Bash 工具说明在决策点解释长命令的阻塞代价；wait 说明覆盖通用等待。小獭能调用纯计时 wait，不获得条件探针权限；大獭继续用原有条件等待。
doc_type: feature
change_type: fix
tags: [wait, bash, steer, tool-selection]
modules: [src/frameworks/agent/machine-scoped-coding-tools.ts, src/interface-adapters/agent-runtime/tools/tool-factory.ts, config/tool-manifest.json]
capability_test: tests/capability/sleep-announce.capability.test.ts
created_at: 2026-12-08
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
from: [F20260928slan, F20261203stwwk]
intent:
  problem: "要让时间流逝时，模型仍会用阻塞会话的 bash sleep；Bash 描述没交代阻塞，wait 说明以场景切入，small 型的生产白名单又不提供 wait。"
  expected_effect: "Bash 描述指向可中断的 wait；实际 small 型白名单包含 wait，纯计时可完成并可由 Steer 提前结束，显式传 until 返回错误且不会启动子进程；big 型原有 until 行为保持。"
  verify_by:
    type: behavior_check
---

# 主动等待优先走可 Steer 的 wait，小獭仅可计时

## 背景与边界

12/08，搭档指出问题不只发生在等 CI：执行裸 `bash sleep` 时，用户插话无法在当前等待阶段及时交付给模型；已有可唤醒的 `wait`，但有的角色看不到它（本对话 seq 3857、3940；原轮唤醒见 F20261203stwwk）。`40393d9b2` 的真实 manifest 测试确认 `small` 不含 `wait`，实际 Bash 注册描述没有阻塞代价提示。

本次改变工具选择时看到的信息，并按角色开放已有计时能力。不加 Bash 拦截，不改 Bash 执行或 Steer 唤醒逻辑，不改 SDK、数据、后台任务或 healing 观测。

## 设计取舍

- **在现有描述接缝补信息。** `machine-scoped-coding-tools.ts:42–43,117–121` 保留四个工具共享的 `MACHINE_NOTE`；只对 Bash 在同一拼接点追加等待提示，`read/write/edit` 不继承它。不另建一层 description override，也不在离决策点更远的全局提示里补规则。
- **角色由宿主提供，不能由工具入参声明。** `pi-session-factory.ts:1609–1619` → `tool-builder.ts:172–185,211–225` 已经传 `ToolContext.otterType`。将其传给已有 `createWaitTool`：只有明确的 `big` 声明并允许 `until`；`small` 及缺失/未识别角色只可计时。仅隐藏 schema 不是授权校验；执行入口同样拒绝不允许的 `until`，错误指向短 Bash 检查和可中断的计时续等。这样增加了少量工具往返，但不让 `small` 新获得中枢子进程执行能力。
- **只改真实 manifest 的 `small` 条目。** `coding-tools.test.ts` 另有不传项目根目录的硬编码 fallback 测试；那条兼容路径不在此次修改范围，数量断言保留。原文检索命中已合入的 F20260928slan / F20260821a5cb 历史快照，旧快照不回改，本篇记录新契约。
- **机制判定：本 PR 无净新增机制（观测项已移出范围）。** 角色白名单与等待工具已存在；此次把小獭接入已有计时路径，并以同一角色信息收紧既有子能力的可用边界，不引入新守卫通道。

## 验收标准

| 场景 | 操作（仓根运行） | 通过条件 |
|---|---|---|
| Bash 决策面 | `npx vitest run tests/frameworks/agent/machine-scoped-coding-tools.test.ts` | 真工具描述包含排队消息延迟和可中断 `wait` 指引；其它三个文件工具不含该提示。在线机器上的正常 Bash 仍输出预期结果。 |
| 小獭可见性 | `npx vitest run tests/frameworks/agent/coding-tools.test.ts` | 真实 manifest 展开后 `small` 包含 `wait`，仍无大獭专属编排工具。 |
| 小獭权限与计时 | `npx vitest run tests/interface-adapters/agent-runtime/tools/wait-tool.test.ts` | `small` 不声明 `until`；显式传入返回角色错误，不启动子进程也不留计时器。合法纯计时完成并回显理由。 |
| 原轮 Steer | `npx vitest run tests/frameworks/agent/durable-wait-steer.test.ts` | 小獭正在计时，插话使等待提前结束且模型在同一轮收到；SDK 中显式传入未声明的 `until` 仍能收到角色错误。 |
| 大獭原有条件探针 | `npx vitest run tests/interface-adapters/agent-runtime/tools/wait-tool.test.ts tests/interface-adapters/agent-runtime/tools/wait-tool-real-probe.test.ts` | 立即探测、预算、重试、CI 真失败提前终止、取消及真实子进程输出截断契约仍通过。 |

## 验证

- **修复前后：** 在 `40393d9b2` 仅引入断言，首轮 4 文件得到 7 失败、55 通过；其中真实 manifest 用例报 `expected [...] to include 'wait'`。实现后，连同真实 manifest loader、工具全集与真实 SDK Steer 回归，7 文件、121 测试通过。
- **已过最简检查：** 沿用现有工具注册、角色、计时器和中断信号；复用同一条角色提示于描述和报错。不复制等待实现，不加模块、依赖或配置开关。
- **Golden Gate：** `npm run test:capability` 实跑全套：16 通过、1 失败、50 跳过（无测试 LLM 端点）；15 条 Golden selftest 均记录 `passed: true`。`memory-relations.capability.test.ts:216` 的 `synced` 期望 `1` 实为 `0`；变更态单跑复现，`git stash -u` 后干净基线 `40393d9b2` 重建并用相同命令复跑仍是同一断言失败。这条不在本 PR 修复范围，不能把全套说成全绿。
- **行为评估边界：** 确定性测试只证明工具可见、可执行、可拒绝和可 Steer；模型真实选择率不能从这些结果推出。异体锚点重放结果见 PR Verification，真实模型选择率另按方案样本验证。

## 残余风险

- **大獭的条件探针。** 大獭的 `until` 仍使用既有中枢 `execFile` 探针（`tool-factory.ts:926–937,1029–1043`）；现有校验是进程终止命令及 shell 元字符形态检查，不等于只读约束或执行机授权。检视獭在 PR #2135 初轮评估：「非本 PR 引入、暂可接受、值得单独立项收敛」。本 PR 未扩展该权限；是否立项由搭档终审决定。
- **锚点重放覆盖。** 初轮重放 8/8 为 YES，但 26 条既有语料没有覆盖「等待工具选择」，不能用这个结果证明 `wait` 的选用率。部分采纳建议：承认并记录缺口，不在本 PR 修改共享语料。直接补静态轨迹无法回答模型首选什么，同时改被测描述和用于比较的语料也不能得出同一基线下的差异。若另行验证，先固定前后共用的盲测样本和模型环境，覆盖无工具名提示的纯计时、条件等待和短命令子步骤，对照首个工具调用与原轮 Steer；本次不承诺排期或立案。
- 引导是软约束，无法保证模型从此不选长阻塞命令。小獭的条件检查是有间隔的逐次调用，不是 `until` 的一次调用内自动轮询。
- 回滚：revert 此 PR 的合入提交，恢复描述和生产 `small` 白名单；无数据迁移或后台状态清理。
