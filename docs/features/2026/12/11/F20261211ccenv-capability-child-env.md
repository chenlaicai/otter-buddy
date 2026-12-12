---
id: F20261211ccenv
title: 能力测试的工具子进程不继承模型凭证
summary: 公共能力测试给内联执行机的工具子进程单独构造最小环境；模型运行方仍按原配置取得凭证。回归只使用合成环境，不连接模型或服务。
doc_type: feature
change_type: fix
created_at: 2026-12-11
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: 能力测试内联执行机的工具子进程默认继承测试父进程环境，可能带入只供模型运行方使用的凭证。
  expected_effect: 工具子进程不接收模型测试凭证或其他父进程凭证，仍能在沙箱 cwd 执行命令并接收参数。
  verify_by:
    type: behavior_check
---

## 排查与取舍

预注册：若公共能力测试的内联执行机将父进程环境给到工具命令，合成凭证应能到达子进程；若缺少该入口、子进程已有独立环境，或只有修改生产保护才可处理，则不在本单实现。

在基线 `8f412cdc`，`tests/capability/helpers/boot.ts:86–95` 读取模型测试配置；同文件 `:193–202,267–268` 向显式启用的能力测试注册默认内联机器。`tests/helpers/execution-machine.ts:12–17` 创建默认 `NodeExecutionEnv`，SDK bash 默认继承父环境，经 SDK `env/node.js` 传给子进程；应用工具装配在 `src/frameworks/agent/machine-scoped-coding-tools.ts:139–146` 取对应执行环境。纯合成试验保留默认构造时命中此预期；这不是对 #2121 私有现场是否外传的验证。

复用 SDK 的 `inheritEnv: false`，只在能力测试内联入口构造 `PATH`（Node 目录与系统命令目录）及指向测试沙箱的 `HOME`、`TMPDIR`；不更改 cwd、命令参数、输出回调、超时等 exec 选项。没有按密钥名字做删减：未知凭证也不应通过环境继承。模型运行方的配置读法不变。最简检查：复用已有执行机、SDK 隔离开关和沙箱，不新增配置、状态、协议、依赖或生产保护；只在已有执行边界改传参。回滚可 revert 对应提交，无数据迁移。

这是测试工具的环境隔离，不是文件系统或网络沙箱。不覆盖其他测试夹具或生产执行机；依赖用户目录配置、自定义 PATH 可执行文件或额外环境变量的能力测试命令需要显式提供测试夹具。未运行带真实凭证的能力测试，未访问私有副本；#2121 的两周观察不以本回归代替。

## Acceptance Test

| 场景 | 操作 | 判据 |
|---|---|---|
| 合成父进程凭证隔离 | `npx vitest run tests/helpers/capability-tool-execution-env.test.ts`；测试以独立、显式构造的父环境运行，不读取宿主凭证 | 默认构造对照：1 失败，退出码 17 表示至少一个合成键可见；修复后：1 通过，两个键均不存在，Node 命令可通过 PATH 查找，cwd、HOME、TMPDIR 与命令参数符合预期 |
| 原执行机器工具装配 | `npx vitest run tests/frameworks/agent/{machine-scoped-coding-tools,durable-execution-machine}.test.ts` | 15 通过；现有定位和执行路径保持 |
| 启动注册接线 | 用内存库和真实执行机注册表调用能力测试的注册入口；从注册的执行机取环境、拦截 SDK exec 调用（不启动进程或模型） | 只恢复未接隔离的注册方式：原子进程测试仍通过、新接线测试失败；正确接线后两项均通过，exec 收到 `inheritEnv: false` 及最小环境 |
