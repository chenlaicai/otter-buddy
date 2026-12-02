---
id: F20261202codxs
title: "接入 OpenAI Codex（ChatGPT 订阅 OAuth）到模型池"
summary: "模型池新增 provider 类型 openai-codex：复用 pi-ai SDK 内置的 ChatGPT 订阅 OAuth provider（端点 chatgpt.com/backend-api，目录含 gpt-5.6/6/6.1 系）。配套：文件持久化凭证仓 FileCredentialStore（data/llm-credentials.json，0600，SDK 刷新 token 随 modify 写回）+ 登录引导脚本 scripts/codex-login.mjs（npm run codex:login，设备码/浏览器两种流程，含冒烟请求）。搭档已知情确认订阅 OAuth 第三方接入的账号风险（2026-12-02 对话）。"
change_type: feature
capability_test: "n/a: 纯配置/适配层接线，无 prompt/行为触发语义变更；凭证仓与配置校验由单测承载"
created_in_conversation: 55e5468a-d204-4b80-a253-60c4708def4f
created_at: 2026-12-02
tags: [llm, model-routing, oauth, openai-codex, config]
modules:
  - src/frameworks/llm/file-credential-store.ts
  - src/frameworks/llm/models-factory.ts
  - src/frameworks/config-service.ts
  - src/bootstrap/database.ts
  - scripts/codex-login.mjs
  - config/config.yaml.example
  - .gitignore
  - tests/frameworks/llm/file-credential-store.test.ts
  - tests/frameworks/llm/models-factory.test.ts
  - tests/frameworks/config-service.test.ts
causal_links:
  - "F20260731mmr（多模型路由 ModelPool——本次接入的宿主架构）"
  - "F20260717yngs（LLM API 配置统一——config.yaml models[] 配置模式来源）"
intent:
  problem: "搭档持有 ChatGPT 订阅（Codex 可用）但模型池只支持 apiKey 鉴权 provider，订阅额度无法接入复用"
  expected_effect: "npm run codex:login 完成 OAuth 登录后，config.yaml 配置 provider=openai-codex 条目即可在模型池使用 codex 系模型；token 到期自动刷新且重启不丢登录态"
  verify_by:
    type: behavior_check
---

# 接入 OpenAI Codex（ChatGPT 订阅 OAuth）到模型池（F20261202codxs）

## 背景

搭档 2026-12-02 提出：「现在有个 codex gpt 账号我可以用，你看一下，海獭系统可以咋接入」，澄清确认走 OAuth（ChatGPT 订阅，非 API key）。

调研结论（均有锚点）：

- pi-ai SDK v1.5.0 原生内置 `openai-codex` provider（`node_modules/@earendil-works/pi-ai/dist/providers/openai-codex.js`）：ChatGPT Plus/Pro 订阅 OAuth，baseUrl `https://chatgpt.com/backend-api`，协议 `openai-codex-responses`，模型目录含 gpt-5.6-luna/sol/terra、gpt-6 系、gpt-6.1 系（272K–500K 上下文，全 reasoning，全支持 image）
- SDK OAuth 支持浏览器回调（localhost:1455）与设备码两种登录（`dist/auth/oauth/openai-codex.js`）；token 刷新由 `Models.getAuth()` 在 CredentialStore.modify 内串行完成（防并发双刷）
- 请求路径 `models.stream/complete` 内部自动走 `getAuth(model)` 解析凭证（`dist/models.js:429`）——业务侧零感知
- 缺口：① 配置层 provider 白名单只到 kimi-coding（config-service.ts:417）；② 系统无持久化 CredentialStore（SDK 默认内存态，重启丢 token）；③ 无登录入口（SDK login 需交互）

**风险披露（搭档已知情确认）**：ChatGPT 订阅 OAuth token 按 OpenAI 条款限定官方客户端使用，第三方接入属灰色地带（开源圈普遍做法，SDK 原生支持），理论上有账号被限制的可能。搭档 2026-12-02 回复「走oauth」知情确认。

## 方案设计

全部复用既有管道，三处接线 + 一个脚本：

1. **FileCredentialStore**（`src/frameworks/llm/file-credential-store.ts`，新增）：实现 pi-ai CredentialStore 接口，落盘 `data/llm-credentials.json`（0600，tmp+rename 原子写）。语义对齐 SDK InMemoryCredentialStore：modify 唯一写路径、按 provider 串行化。损坏文件隔离改名（`.corrupt-<ts>`）后空仓启动——凭证缺失在请求时以 auth 错误暴露，不崩启动面连累全部模型。
2. **配置层放行**（config-service.ts）：VALID_PROVIDERS 加 `openai-codex`。codex 条目无需 apiKey/apiBaseUrl（端点与鉴权由 SDK provider 固定），其余校验（alias/model/handoffThresholdTokens 必填）照常。
3. **models-factory 接线**：`loadProvider` 加 case 走 SDK 内置 `openaiCodexProvider()`（不触发自定义 provider 构造）；模型查找键从 `mc.alias` 改为 `providerModule.id`（自定义 provider id=alias 行为不变；内置 provider id 由 SDK 固定为 "openai-codex"，与 alias 解耦）；`initModels` 新增可选参数 `credentialsPath`，注入时 `createModels({ credentials: FileCredentialStore })`，缺省保持 SDK 内存仓（测试路径）。
4. **bootstrap 注入**（database.ts）：credentialsPath = db 同目录 `llm-credentials.json`。
5. **登录脚本**（scripts/codex-login.mjs，`npm run codex:login`）：仿 weixin-login.mjs 模式（build 后跑 mjs，import dist 产物）。走 SDK 公共 API `models.login("openai-codex", "oauth", interaction)`——readline 实现 AuthInteraction（select 选浏览器/设备码、device_code 事件打印链接+码、manual_code 粘贴回调 URL）。登录成功后自动发冒烟请求（gpt-5.6-luna）验证端到端——「登录成功」不等于「订阅可用」。凭证路径经 dist 的 loadConfig 解析 `dirname(db.path)/llm-credentials.json`，与服务端同一口径（检视发现修正：手写死 `./data/` 会与默认部署（db 在仓库根）分歧，登录写 A 服务读 B，auth 永远失败）。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| 接入路径 | SDK 内置 openai-codex provider（OAuth） | 自建 Responses 端点 + 静态 token | SDK 原生处理 refresh/account-id 头/端点协议；静态 token 一小时过期不可用 |
| 凭证持久化 | 文件仓（data/llm-credentials.json，0600） | SQLite 表 / 内存态 | 文件仓与 weixin accounts.json 同构先例；内存态重启丢登录态不可用；DB 表为两个字段建表过度 |
| 登录交互 | 独立 CLI 脚本（npm run codex:login） | Web 设置页内嵌 OAuth | 与 weixin:login 先例一致；一次性动作不值得建 Web 流程 |
| 脚本 OAuth 实现 | SDK 公共 API models.login() | 深 import auth/oauth/openai-codex.js | auth/* 不在 package exports，深 import 脆弱；models.login 是 SDK 设计的登录入口 |
| 冒烟验证 | 登录后自动发最小请求 | 只写凭证不验证 | 登录成功 ≠ 订阅可用（模型权限/网络），当场暴露比运行时炸好 |

### 机制预算四问（检查点命中：新增配置枚举 + 新增持久化存储 + 新增跨模块调用路径）

① **谁需要它**：搭档（owner）——把 ChatGPT 订阅额度接入模型池，大獭创建小獭时可 modelAlias 选 codex 系模型。
② **失败后果**：凭证文件损坏/刷新失败 → codex 模型请求报 auth 错误（用户可感知为「codex 模型不可用」），不影响其他 provider 模型；凭证文件泄露 = refresh token 泄露（已 gitignore + 0600 缓解）。
③ **后续机制**：token 刷新失败需重跑登录脚本（人工动作，脚本已覆盖）；模型目录更新随 pi-ai 升级；凭证轮换 = 删文件重登录。
④ **退役条件**：OpenAI 封锁第三方 OAuth 接入 / 搭档停订 / SDK 移除 openai-codex provider → 删配置条目 + provider case + 登录脚本 + 凭证仓（无其他消费方，删除干净）。

### 机制提案准入三问（SYSTEM.md R8.5）

① **决策者变了么**：没有。模型选型决策仍归大獭（L0/L1）与搭档（L2），本特性只给池子加选项。
② **靠自觉还是靠守卫**：机械侧——config-service 白名单校验（非法 provider 启动即报错）、.gitignore 拦凭证入库、文件 0600 权限；语义侧——「账号风险知情」由本段留痕 + 搭档对话确认（已发生）。
③ **深潜成本降了吗**：中性偏正——配置即文档（config.yaml.example 含完整注释示例），登录态可见（脚本打印 expires），故障面收敛在单 provider 不扩散。

## 影响范围

- 新增：file-credential-store.ts、codex-login.mjs、三个测试文件新用例
- 修改：config-service.ts（白名单 +1）、models-factory.ts（provider case + initModels 可选参数 + getModel 键）、database.ts（注入 credentialsPath）、config.yaml.example（示例）、.gitignore（凭证文件）、package.json（codex:login 脚本）
- 兼容性：无破坏——credentialsPath 可选（测试注入路径不变），provider 白名单只增不减，getModel 键对存量 provider 行为等价（id===alias）
- **负面向验收**：本次变更未绕过/破坏任何既有保护；凭证文件是唯一新增敏感面，gitignore + 0600 双重防护

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 配置放行 | `validate({llm:{models:[{alias:"codex",provider:"openai-codex",model:"gpt-5.6-sol",handoffThresholdTokens:240000}]}})` | 不抛错（无 apiKey 也通过） |
| 非法 provider 仍拦 | validate 传 provider="openai-codexx" | 抛「provider 必须是」错误 |
| 凭证持久化 | modify 写入 → 新实例 read | 读回同一 credential（重启不丢） |
| modify 返回语义 | 有现存凭证时 fn 返回 undefined | modify 返回当前凭证（对齐 SDK InMemory 的 `next ?? current`——SDK 刷新链以 falsy 判登出） |
| 并发刷新串行 | 两个并发 modify | 第二个 fn 看到第一个的结果（防双刷） |
| 凭证权限 | modify 后 stat 文件 | mode 0600 |
| 损坏隔离 | 写入坏 JSON → read | 返回 undefined + 文件改名 .corrupt-* + 不崩 |
| codex 误配拦截 | codex 条目配 apiKey/apiBaseUrl | 启动校验报错（报错位=根因），不走自定义 provider 构造 |
| codex 注册 | initModels 含 codex 条目 | setProvider 收到内置 provider，getModel 键为 "openai-codex"，不走 createProvider |
| 凭证仓注入 | initModels 带 credentialsPath | createModels 收到 credentials 实例 |
| 路径同口径 | 登录脚本写盘路径 vs 服务端读路径 | 同来自 dirname(db.path)/llm-credentials.json（脚本经 dist loadConfig 解析） |
| 端到端（人工） | npm run codex:login | 设备码/浏览器登录成功 + 冒烟请求通 |

## 验证

- `npx tsc --noEmit`：0 error
- `npx eslint <涉及文件>`：0 error
- `npx vitest run tests/frameworks/llm/ tests/frameworks/config-service.test.ts`：4 文件 124 测试全绿
- 最简实现检查：已过——凭证仓复用 SDK CredentialStore 接口语义（对齐 InMemory 实现），登录走 SDK 公共 models.login 零自研 OAuth 代码，配置层只加白名单一词
- Golden Gate：n/a（硬代码适配层，无 prompt/skill/协议语义变更）
- 端到端真机验证（npm run codex:login）依赖搭档账号，合入后由搭档执行

## 审视处置记录（第 1 轮，检视獭-codex / apig-glm-5.3）

重对抗门结论：**确认治本**。3 严重 / 2 建议全部接受并修复（无反驳项）：

1. 🔴 FileCredentialStore.modify 返回值语义偏离 SDK InMemory（fn 返回 undefined 时应回 `next ?? current` 而非 undefined——SDK 刷新链以 falsy 判登出，并发刷新窗口会误抛「Provider is not configured」）→ 已修（file-credential-store.ts + 测试补强）。
2. 🔴 CI check 红：PR body 缺「测试改动声明」段（models-factory.test.ts 有删除行触发闸）→ 已补 PR body（方向：收紧——mock 增强 + 净增断言）。
3. 🔴 凭证路径双源分歧：登录脚本手写 `./data/` vs 服务端 `dirname(db.path)`（默认部署 db 在仓库根 → 两方指向不同文件）→ 已修：脚本改经 dist loadConfig 解析，与服务端同一口径；.gitignore 补仓库根形态。
4. 🟡 codex 条目误配 apiKey/apiBaseUrl 时启动深处报错位与根因不符 → 已修：配置校验直接拦（config-service.ts + 测试）。
5. 🟡 package-lock 混入 npm install 产生的 better-sqlite3 hasInstallScript 抖动 → 已恢复 origin/main 版本。
