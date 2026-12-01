---
id: F20261201syerr
title: sync_docs 错误明细穿透工具边界，失败直接定位文件与原因
summary: sync_docs 工具返回新增 errorDetails 文件级明细（[{file, error}]）——此前 usecase 层已生成明细但 app.ts 装配折叠成 errors 计数丢弃，海獭只能拿到 errors:1 无从定位，需翻服务日志；修复后失败文件与原因直接在工具返回里，errors 计数字段兼容保留。
change_type: bugfix
tags: [sync_docs, tools, observability]
modules: [src/app.ts, src/usecases/ports/otter-tool-client.ts, src/bootstrap/clients.ts, src/interface-adapters/agent-runtime/tools/tool-factory.ts]
created_at: 2026-12-01
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
causal_links: [F20260813mren]
intent:
  problem: "sync_docs 工具只返回 errors 计数——usecase 层（sync-documents.ts:42 SyncResult.errors）已生成 Array<{file, error}> 明细并打日志，但 app.ts:468 装配处折叠为 errors: r.errors.length，port（otter-tool-client.ts:200）也声明为 number，明细未穿过工具边界（healing 0adb745e：连续两次 errors:1 只能猜 frontmatter；本对话 gen8 亦亲历同款）。远端/检视环境无日志时无法修复文档，诱发盲目改写。"
  expected_effect: "工具返回含 errorDetails: Array<{file, error}>（errors 计数兼容保留）；失败文件与解析原因直接可见，远端/检视环境无需翻日志即可定位；port/装配/工具三层契约同步，类型与运行时一致。"
  verify_by:
    type: static_only
    evidence:
      - "tests/bootstrap/clients.test.ts 新增 errorDetails 透传用例 + 既有 3 用例 mock 对齐；tests/usecases/document/sync-documents.test.ts:228-230/269 既有用例钉住 usecase 层明细生成——全链（usecase 生成 → port/adapter 透传 → 工具 stringify 带出）每层有测试。"
---

# sync_docs 错误明细穿透工具边界，失败直接定位文件与原因

## 问题与范围

healing `0adb745e`（2026-11-24）：执行獭连续两次调用 sync_docs，均只拿到 `synced:0/errors:1`，不知道哪个文件哪条规则失败，只能猜是新建文档的 frontmatter。代码实读（issue #2019 排查）：usecase 已生成并记录明细（`sync-documents.ts` SyncResult.errors + 日志），但 `app.ts` 装配处 `errors: r.errors.length` 折叠丢弃，port 声明 `errors: number`，工具层照实返回——明细没穿过工具边界。

2026-12-01 gen8 清账时现场第三次复现（sync_docs errors:1 详情未回显，healing 台账在案）。

修复范围（收窄）：工具边界三层（app.ts 装配 / port 类型 / clients.ts deps 声明）+ 工具 description。usecase 层明细生成与日志不动（已有）。

## 方案

- `app.ts`：装配返回追加 `errorDetails: r.errors`（`errors` 计数兼容保留）
- `otter-tool-client.ts` port：`sync` 返回类型加 `errorDetails: Array<{ file: string; error: string }>`
- `clients.ts`：deps.syncDocs 类型声明同步
- `tool-factory.ts`：sync_docs description 的 Output 说明补 errorDetails（有失败时直接定位文件与原因，无需翻日志）；工具返回 JSON.stringify 自动带出，无需改 execute

## 验证

- `tests/bootstrap/clients.test.ts`：新增「errorDetails 文件级明细透传到工具面」用例（errors:1 + 明细 → client.docs.sync 原样带出）；既有 3 用例 mock 对齐新形态
- usecase 层明细生成由既有用例钉住（`sync-documents.test.ts:228-230` ID drift 断言 `errors[0].error` 内容、`:269` status 退役拦截）——全链三层每层有测试
- tsc --noEmit / eslint 0 错误；63/63 相关测试全绿（2026-12-01 本地 vitest run）

## 影响范围

sync_docs 工具返回契约扩展（加字段，不破坏既有字段）——调用方（海獭）拿到的 JSON 多一个 errorDetails 键；无其他工具/路径变化。

## 失败用例证据（bugfix）

修复前（healing 0adb745e 现场 + gen8 现场）：sync_docs 返回 `{"synced":0,"updated":0,"skipped":0,"archived":0,"errors":1}`——无文件名无原因。
修复后（新增单测断言同路径）：`errors` 计数保留 1，`errorDetails` = `[{file: "docs/features/...", error: "frontmatter 解析失败：缺 id 字段"}]` 原样透出。
