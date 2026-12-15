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
- 未纳入其他依赖升级，也不修改既有模型 alias、默认模型或 OAuth 凭证。

## 不兼容与适配

1. **durable 本地补丁**：旧 `1.5.0` 补丁在 1.10.0 上冲突。上游仍未提供 `ShellExecOptions.onSpawn`，按 1.10.0 上下文重生成 `1.10.0` 补丁；`check-sdk-patch` 继续机械校验声明与运行调用点。
2. **新增 `FileSystem.flushDir`**：1.8.0 起为必需接口。hub 的 `RemoteExecutionEnv` 新增 `file.flushDir` 远程动作，经 action map、dispatcher 白名单到 connector 的 `NodeExecutionEnv.flushDir`；不在 hub 模拟 fsync，也不静默降级。
3. **上游存储/任务版本前进**：1.8.0 起包含存储迁移，1.10.0 的 `pi.tool` 版本继续前进。升级后的新数据不应直接回滚给 1.7.0；回滚需先停写并使用升级前备份。
4. **Astra thinking 档位**：上游说明其拒绝 `none` / `minimal` reasoning effort，因此 `off` 不可用；本 PR 不伪造该档位。
5. **其他 breaking 面**：`codemode.reachesTools`、Windows shell 配置、SessionManager 新会话目录、Chord 插件/页面构建均有变化。本仓生产代码未引用前两者相关扩展点；`SessionManager.open` 用于打开既有会话，不依赖新会话落目录变化；全量类型检查与测试作为防线。

## 验证

- `npx tsc --noEmit` 与 `npx tsc -p tsconfig.connector.json --noEmit`：通过。
- `node scripts/check-sdk-patch.mjs`：通过，验证 durable 1.10.0 与 onSpawn 补丁面。
- `npm run build`：通过，含主仓编译、connector closure、connector 与 app 打包。
- 定向测试：`remote-execution-env` + `file-action-executor` 21/21 通过，覆盖 flushDir 成功链及文件当目录时的 `not_directory`。
- 模型注册：经 `openaiCodexProvider()` + `createModels().setProvider()` 注册后，`getModel("openai-codex", "gpt-6.3-astra")` 返回 GPT-6.3 Astra，272K context、128K output、text/image。
- 全量测试：首轮 595/597 文件、7768 个测试通过，仅浏览器可执行文件未安装导致 2 文件/4 用例失败；安装 Playwright Chromium 后复跑这 2 文件共 12/12 通过。最终 CI 另行验证。
- `npm run smoke:boot`：通过，全新库与存量库双形态均通过。
- `npm run lint:intent` / `npm run lint:docs`：通过，仅存量警告。

## 风险与回滚

- SDK 跨 3 个 minor，包含存储、codemode、prompt 发布与模型行为变化；不能仅凭类型检查宣称零行为变化。
- 新 `flushDir` 要求 connector 同步升级；旧 connector 不认识该动作，部署时需按既有设备更新流程升级。
- 回滚代码可 revert 本 PR；已写入的新版本 SDK 会话/任务数据可能不能被 1.7.0 读取，数据回滚依赖升级前备份。

## 验收结果

实现者自检已完成上述类型检查、补丁校验、构建、21 个定向测试与模型注册断言；全量测试的 7768 个非浏览器用例通过，浏览器环境补齐后的 12 个用例复跑通过，双形态启动冒烟通过。独立对抗审视与最终 CI 结果在 PR 中持续留痕。

## Links

- 前序家族升级与模型目录事故：F20261202pbump
- 家族整族同步口径：F20261202dpbch
- 搭档指令：2026-12-15「那你提个Pr升级sdk」
