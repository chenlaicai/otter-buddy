---
id: F20261223nomdl
title: 自定义 provider 字典命中模型的 provider 字段改写为 alias（修 no_model）
summary: loadCustomProvider 复用 SDK 内置模型字典条目时保留其原始 provider 字段（"openai"/"anthropic"），而 provider 以 alias 为 id 注册——durable Harness 按 modelRef(model).provider 重取模型时查无此 provider，小獭首回合即 no_model 首哑。修复：字典命中分支与注入分支一致，provider 一律改写为 alias。
change_type: fix
created_at: 2026-12-23
created_in_conversation: 46b7a6af-b37c-47d7-bbdc-64dae9b6f24a
intent:
  problem: "2026-12-23 搭档为 OpenAI 官方 API key 配置别名 XIAO-GPT（model gpt-6.2-sol，直连接口实测可用），拉起小獭即报「Durable turn unanswered: no_model」（镜澜首哑，从未产出）。根因：loadCustomProvider 中模型不在 SDK 字典时走注入分支（provider: alias，正确）；模型恰在字典时（gpt-6.2-sol、gpt-6.3-astra 均在 SDK 1.10.0 字典）复用字典条目，provider 保持 \"openai\"，而 createProvider 以 alias 为 id 注册——durable Harness（pi-durable generation.js failNoModel）按 getModel(modelRef(model).provider, id) 重取，providers 表无 \"openai\" 键 → undefined → no_model。kimi/apig 等存量别名因模型不在字典走注入分支而从未暴露此坑。"
  expected_effect: "自定义 provider（配置了 apiKey/apiBaseUrl）无论模型是否命中 SDK 内置字典，pool 中 Model.provider 恒等于 alias，durable Harness 重取解析稳定命中，XIAO-GPT 等直连官方 API 的别名可正常拉起小獭。"
  verify_by:
    type: behavior_check
    ref: tests/frameworks/llm/models-factory.test.ts（rewrites dictionary model provider to alias ×2：openai/anthropic）
---

## 问题与边界

**现象**：别名 XIAO-GPT（provider openai + apiKey + model gpt-6.2-sol）拉小獭报 `Durable turn unanswered: no_model`。key 本身直连两个 API 面（chat/completions 与 responses）均实测正常——不是 key 权限问题。

**根因链**（`src/frameworks/llm/models-factory.ts`）：

1. `loadCustomProvider` 把 SDK 字典转数组时，命中字典的模型原样保留 `provider: "openai"`（字典条目自带）；
2. 注入分支（模型不在字典）显式写 `provider: alias`——两个分支行为不一致；
3. `initModelPool` 按 `providerModule.id`（= alias）解析成功，pool 存下的 Model 的 `.provider` 却是 `"openai"`；
4. durable Harness 落 checkpoint 用 `modelRef(model)` = `{provider: "openai", modelId}`，回合执行时 `getModel("openai", id)` 在 providers 表（键 = alias）查无 → `failNoModel`。

**边界**：只影响「自定义 provider（apiKey/apiBaseUrl 触发）且模型命中 SDK 字典」的组合。内置 provider 路径（openai-codex 等，SDK 固定 id）不受影响；模型不在字典的存量别名（kimi/apig/glm 系）走注入分支本就正确，行为不变。

## 修复

modelsArray 映射时无条件 `provider: alias`（responses 与 chat 两个分支同改），与注入分支对齐。一行语义：自定义 provider 下所有模型的归属字段恒等于注册 id。

**Modification-Class: narrow-fix**（修法决策树①，既有语义内修——注入分支的既定行为扩展到字典命中分支）。机制识别检查点：新配置项？无。新持久化状态？无。新信号通道？无。判定：不触发机制预算四问。

## Verification

**失败用例证据（bugfix）**：

- 修复前（stash src 改动后跑新测试）：
  `AssertionError: expected 'openai' to be 'XIAO-GPT'` / `expected 'anthropic' to be 'ant'`（2 failed）
- 修复后：`tests/frameworks/llm/models-factory.test.ts` 30/30 passed
- 生产实证旁证：服务日志 `data/logs/otter-buddy.log` 镜澜（XIAO-GPT）首哑 no_model；key 直连 curl 实测 gpt-6.2-sol/gpt-6.3-astra × chat/responses 四组合均 200

**复现步骤**：config.yaml 配置 `provider: openai` + `apiKey` + `model: gpt-6.2-sol`（任一 SDK 字典内模型）→ 拉起小獭 → 首回合 no_model。

## 残余风险

- 测试 mock 字典条目补了 `provider` 字段以贴近真实 SDK 字典（修复前该字段缺失会让旧代码测试假绿——mock 失真已一并修正）。
- 合入后需重启服务生效；搭档侧的 XIAO-GPT 别名配置无需改动。
