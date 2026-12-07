---
id: F20261205gnatt
title: 网页发言支持通用文件附件
summary: 网页聊天可发送通用文件，刷新后消息仍保留附件，并可按原文件名下载。
doc_type: feature
change_type: feature
capability_test: 'n/a: 使用真实浏览器、HTTP 与 SQLite 的确定性回归；不新增模型或工具行为'
created_at: '2026-12-05'
created_in_conversation: 1bed6225-ca6b-43c0-8504-b2209041b26a
causal_links:
  from:
    - F20260827mmdu
    - F20260828mmwb
    - F20260901awhk
tags: [attachments, conversation, web]
modules: [web/src/pages/conversation, src/usecases/conversation, src/interface-adapters/http, src/frameworks/db]
intent:
  problem: "网页发言把文件格式当成上传门槛，Excel、压缩包等无法随消息发送。"
  expected_effect: "支持选择、拖放和粘贴通用文件并随消息发送；刷新后仍可按原文件名下载原字节。"
  verify_by:
    type: behavior_check
---

## 范围

搭档 2026-12-07 09:30 明确只要「能发言时附带文件」。保留网页发送（包括只发附件）、消息保存引用、刷新后下载；不新增海獭取件工具、执行机复制或租约、模型工具暴露或新模型提示接线。前稿 `e9d80dd2e` 曾包含这些额外功能，现从最终改动移除；前稿的模型采样未运行，不作为本 PR 的验证结论或豁免。微信、飞书与设备上传仍走原有准入，既有身份验证和对话上传入口权限不扩张。

## 实现

- 网页选择、拖放和粘贴共用上传入口，各待上传项独立显示进度与结果；仍按原有预览类型和额度规则处理。Web 通用文件保存原字节并按原名下载；无预览内容以二进制附件处理，不解包、不执行、不自动读给模型。可解码的图片继续走既有图片预览和图片额度；仅有类似图片的头但不能解码的完整文件按通用额度处理。真正的超限、截断或 I/O 错误仍拒绝。
- 在用户条目提交事务中保存附件关联，保序去重；刷新从条目历史取回引用。内容、上传者、原名和 MIME 一起去重，避免同字节不同文件名/类型互相覆盖。
- 下载继续走既有附件路由和权限；通用文件强制 `attachment`、`nosniff` 且不用公共缓存。通用文件物理路径与旧版隔离；旧 hub 不应直接接管此类下载。

## 验证与回滚

- `ATTACHMENT_BROWSER_TEST=1 vitest run` 针对 HTTP、上传管线、迁移等五个测试文件 **43/43**。Chrome 选择样本、发送纯附件、刷新、点击下载，断言文件名和完整字节相同；普通 HTTP 场景也从历史读引用下载并做字节对照。保留真 SQLite 第二绑定失败时不提交条目/绑定/FTS/outbox、不派发的断言。
- 旧范围的 S5 隔离生产库副本启动证据 `6af8c356` 仅是历史证据；本轮没有重跑生产库副本，也没有用任何模型或凭据。新 HEAD 的 CI 和独立审视以 PR 为准。
- 影响限单 feature worktree 的 Web、HTTP 和 SQLite 语义；不动 CI、守卫、工具 manifest 或设备协议。回滚先关闭 Web 通用准入；若已保存通用文件，保留索引、引用、存储解析和下载，避免旧 hub 无法为已有附件提供下载。
