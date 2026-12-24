---
id: F20261215astra
title: pi SDK 家族升级 1.10.0 支持 GPT-6.3 Astra
doc_type: feature
summary: 将 @earendil-works 家族从 1.7.0 整族升级到 1.10.0，适配 flushDir 与 durable 补丁，解锁 OpenAI Codex 的 gpt-6.3-astra 模型目录。
change_type: feature-update
tags: [llm, sdk, deps, codex]
modules:
  - package.json
  - package-lock.json
  - packages/connector/package.json
  - patches/@earendil-works+pi-durable+1.10.0.patch
  - src/frameworks/execution/remote-execution-env.ts
  - src/usecases/ports/execution-machine.ts
  - src/connector/action-dispatcher.ts
  - src/connector/file-action-executor.ts
  - src/frameworks/agent/durable-slice-source.ts
  - tests/frameworks/agent/durable-slice-source.test.ts
capability_test: "n/a: 依赖升级与远程文件系统接口适配；无本仓 prompt 或 LLM 编排改动，上游行为面由全量测试与 CI 覆盖"
created_in_conversation: 46b7a6af-b37c-47d7-bbdc-64dae9b6f24a
created_at: 2026-12-15
intent:
  problem: "搭档要求本地加入 GPT-6.3 Astra；当前 pi-ai@1.7.0 的 openai-codex 模型目录不含 gpt-6.3-astra，只写 YAML 会在模型初始化时失败"
  expected_effect: "pi 家族整族升级 1.10.0 后可注册 GPT-6.3 Astra；hub 与 connector 保持同版，既有 durable onSpawn 与远程文件语义不回归"
  verify_by:
    type: behavior_check
---

## 背景

- 本地已有 `openai-codex` OAuth 条目 `codex / gpt-6.2-sol`，新模型应作为独立条目加入，保留旧模型可回选。
- `pi-ai@1.7.0` 不含 `gpt-6.3-astra`；`1.10.0` 目录包含该模型，公开属性为 272K context、128K max output、text/image 输入。
- 前序 `F20261202pbump` 已实证：模型目录缺条目会导致启动失败；家族拆升会产生运行时混版风险。本次沿用整族同步升级口径。
- 实际主仓 `config/config.yaml` 不在本 PR 中修改：合入前主服务仍为 1.7.0，提前写入新模型会让任意重启失败。合入后再添加并启用 `codex-6.3-astra` 本地条目。

## 范围

- 根依赖：`chord` / `pi-ai` / `pi-coding-agent` / `pi-durable` / `pi-mcp` 1.7.0 → 1.10.0。
- overrides：`pi-agent-core` / `pi-codemode` / `pi-mcp` / `pi-tui` / `chord` 同步 1.10.0。
- connector：`pi-durable` / `chord` pin 同步 1.10.0，保持 hub 与设备侧同版。
- 其他依赖升级不重复实现：PR #2166 已提供全绿的 1.8.0 基线、其他依赖升级和 Windows 探针修正，本 PR 合并该基线。由于 #2166 落后当前 main，直接改 base 会把 main 的新变化误算进本 PR，因此保持 base=main；#2166 合入后，本 PR diff 自然只剩 1.10.0/Astra 增量及新增兼容修复。
- 不修改既有模型 alias、默认模型或 OAuth 凭证。

## 不兼容与适配

1. **durable 本地补丁**：旧 `1.5.0` 补丁在 1.10.0 上冲突。上游仍未提供 `ShellExecOptions.onSpawn`，按 1.10.0 上下文重生成 `1.10.0` 补丁；`check-sdk-patch` 继续机械校验声明与运行调用点。
2. **新增 `FileSystem.flushDir`**：1.8.0 起为必需接口。hub 的 `RemoteExecutionEnv` 新增 `file.flushDir` 远程动作，经 action map、dispatcher 白名单到 connector 的 `NodeExecutionEnv.flushDir`；不在 hub 模拟 fsync，也不静默降级。
3. **旧 Durable 库只读冷开**：SDK 1.10.0 的 v2→v3 迁移含 DDL/UPDATE，直接物理只读打开会以 `SQLITE_READONLY` 失败。`openExistingDurableStorageReadOnly` 改为先用 SQLite backup 创建一致性临时副本，再在副本上执行 SDK 迁移；原库字节与 schema_version 不变，Storage close 回收副本。正常可写打开仍会迁移原库，因此回滚备份必须在升级首次打开前取得，而不是等到产生新对话之后。
4. **上游存储/任务版本前进**：1.8.0 起包含存储迁移，1.10.0 的 `pi.tool` 版本继续前进。升级后的新数据不应直接回滚给旧版本；回滚需先停写并使用升级前备份。
5. **Astra thinking 档位**：上游说明其拒绝 `none` / `minimal` reasoning effort，因此 `off` 不可用；本 PR 不伪造该档位。
6. **其他 breaking 面**：`codemode.reachesTools`、Windows shell 配置、SessionManager 新会话目录、Chord 插件/页面构建均有变化。本仓生产代码未引用相关扩展点；`SessionManager.open` 用于打开既有会话，不依赖新会话落目录变化。Windows 不再靠推导：#2166 修正孙进程 argv[2] 与按 PID 识别孙进程的探针，并以该基线的 Windows CI 为证据，本 PR 新 HEAD 仍需重跑。
7. **Modification-Class**：`file.flushDir` 是新增跨模块、可线上分发的调用路径，符合 mechanism-addition，不再以 narrow-fix 概括。它是 SDK 必需接口的适配，但适配方式仍按新增机制审视。

## 机制预算（mechanism-addition）

### A. `file.flushDir` 跨线动作

- **谁需要**：1.8.0 起 SDK 将 `FileSystem.flushDir` 设为必需接口；使用远程 `RemoteExecutionEnv` 的 hub/connector 全链需要目录 fsync，而不是仅让本地类型检查通过。
- **失败后果**：设备侧 fsync 失败会显式返回 FileError；旧 connector 不认识动作会失败，不能假装目录已持久化。部署不同步会阻断依赖该语义的文件完成路径。
- **后续如何维护**：action map、dispatcher、executor 与 RemoteExecutionEnv 必须同面修改；connector 与 hub 同版发布，保留成功回环和跨线 `not_directory` 测试，SDK 升级时复核 FileSystem 契约。
- **何时退役**：仅当上游取消该必需接口，或以覆盖同等语义的原生远程 ExecutionEnv 替代整条动作链，并确认所有 hub/connector 已升级后，才能成组移除；不能单边删白名单或静默 no-op。

### B. Durable 只读临时副本

- **谁需要**：历史切片和 `readColdInventory` 的调用方需要读取既有 Durable 库；旧 v2 库在新 SDK 下必须迁移才可解析，但原库冷开必须保持物理只读。
- **失败后果**：临时目录不可写、容量不足、备份或迁移失败会让本次读取失败；启动恢复扫描可跳过该房、历史合成可能缺原料，但源库不被改写。正常 close、源文件缺失、SDK 迁移失败均回收副本；进程崩溃/断电无法执行 close，可能留下 `/tmp/otter-durable-readonly-*`，当前依赖 OS 临时目录清理，没有新增 janitor。
- **后续如何维护**：`openExistingDurableStorageReadOnly` 持有副本生命周期，返回 Storage 后由调用方 `finally close`；v2、WAL、异常清理是升级必跑回归。每次读取都会复制全库，连当前 v3 也不例外，临时盘需求约为源库与未 checkpoint WAL 的一致性快照加迁移开销，并随并发读取成倍增长。当前以 I/O/容量换统一且正确的 SDK 读取语义，不保留「v3 直接读、v2 复制」双路径；若生产测量显示容量不可接受，应另立受管缓存/只读快照方案，而不是绕过迁移。
- **何时退役**：只有 SDK 提供官方、无需写迁移的只读旧 schema 入口，或系统彻底取消 Durable 冷读/历史切片消费面，才能移除副本路径；「所有库已升 v3」本身不足以退役，因为后续 schema 仍可能前进。退役前需证明原库只读和异常清理有等价保障。

## 验证

- `npx tsc --noEmit` 与 `npx tsc -p tsconfig.connector.json --noEmit`：通过。
- `node scripts/check-sdk-patch.mjs`：通过，验证 durable 1.10.0 与 onSpawn 补丁面。
- `npm run build`：通过，含主仓编译、connector closure、connector 与 app 打包。
- 定向测试：`remote-execution-env` + `file-action-executor` 21/21 通过；跨线 `not_directory` 映射有断言。成功路径的 `machine.run` 参数 spy 虽能提高假成功判别力，但违反本仓禁止绑定调用参数的 lint，保留返回值/跨线错误与静态全链审查，不引入该测试。
- 旧库回归：`durable-slice-source` + `room-runtime` + `room-dispatch-integration` 13/13 通过；v2 用例同时走历史投影与 `readColdInventory`，并校验原库 SHA-256、schema_version=2 不变。
- 模型注册：经 `openaiCodexProvider()` + `createModels().setProvider()` 注册后，`getModel("openai-codex", "gpt-6.3-astra")` 返回 GPT-6.3 Astra，272K context、128K output、text/image。
- 全量测试：首轮 595/597 文件、7768 个测试通过，仅浏览器可执行文件未安装导致 2 文件/4 用例失败；安装 Playwright Chromium 后复跑这 2 文件共 12/12 通过。合并基线与旧库修复后的最新本机全量为 597 文件、7780 通过、1 skipped。最终 CI 另行验证。
- `npm run smoke:boot`：通过，全新库与存量库双形态均通过。
- `npm run lint:intent` / `npm run lint:docs`：通过，仅存量警告。

## 本地配置口径

建议 alias 为 `codex-6.3-astra`，provider/model 分别为 `openai-codex` / `gpt-6.3-astra`。`handoffThresholdTokens: 240000` 仅沿用现有同 272K 窗口的 6.2 Sol 本地配置，留 32K 余量；它不是 Astra 压测结论，也不代表每轮需要预留 128K 最大输出。启用后应观察长回复、工具输出与下一轮增长，再按实测调整。

## 风险与回滚

- SDK 跨 3 个 minor，包含存储、codemode、prompt 发布与模型行为变化；不能仅凭类型检查宣称零行为变化。
- 新 `flushDir` 要求 connector 同步升级；旧 connector 不认识该动作，部署时需按既有设备更新流程升级。
- 回滚代码可 revert 本 PR；可写打开本就会迁移旧库，升级后的数据可能不能被旧版本读取，数据回滚依赖升级首次打开前的备份。只读冷开修复本身不写原库。

## 验收结果

以下为实现者本机自检陈述（除独立审查明确复验项外，均标未复验，不冒充可点击机器锚点）：类型检查、补丁校验、构建、21 个文件接口定向测试、13 个旧库/房间测试与模型注册断言通过；首轮全量 7768 个非浏览器用例通过，浏览器环境补齐后的 12 个用例复跑通过，双形态启动冒烟通过。独立对抗审视与最终 CI 结果在 PR 中持续留痕。

## Links

- 前序家族升级与模型目录事故：F20261202pbump
- 家族整族同步口径：F20261202dpbch
- 叠放基线与 Windows 探针修正：PR #2166
- 搭档指令：2026-12-15「那你提个Pr升级sdk」
