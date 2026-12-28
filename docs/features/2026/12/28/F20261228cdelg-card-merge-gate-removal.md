---
id: F20261228cdelg
title: 移除卡片合入确认接口，合入按钮改走普通文字消息
summary: 拆除 /card-confirmations 写入闸与 parseMergeConfirmationTarget 卡面编号解析，合入卡按钮确认后直接发普通文字「N合入」走 /messages；保留真人预览弹窗与 merge_pr 搭档原话核验；发送失败统一单条带详情 toast。
change_type: refactor
tags: [web, conversation, merge-gate, deletion]
modules: [conversation, web]
created_at: 2026-12-28
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "/card-confirmations 依赖 parseMergeConfirmationTarget 从整卡文本猜唯一 PR 编号，卡面提到其他 PR（依赖、前置、序号引用）或一卡多按钮时反复 409 误拦搭档合入；连续多轮修补正则仍未根治（#2374 仍未挡住卡面提及前置 PR 的场景），搭档拍板关闭该闸。"
  expected_effect: "合入按钮预览确认后直接通过普通 /messages 通道发送纯文字「N合入」，不再请求 /card-confirmations（该端点下线返回 404），不再因卡面其他编号误报 409；merge_pr 对搭档普通文字原话的核验保持有效；发送失败只弹一条含后端原因和状态码的提示。"
  verify_by:
    type: behavior_check
---

# 移除卡片合入确认接口，合入按钮改走普通文字消息

关联：Closes #2369；关联 #2331（多 PR / 多按钮卡面边界随写入闸删除而消解，是否关 issue 合入后核对）。

## 搭档决策

2026-12-28 搭档原话：「我理解你现在的情况是 这个闸误拦了，并且多次没修复好。那我认为，按照咱们的原则，必须关闭了，说明这个闸没有正确解决方案（至少你们做不出来」。

同日 #2374（继续给 `parseMergeConfirmationTarget` 补正则/优先级）已关闭不合入，本 PR 改走「删除写入闸」路线。

## 机制识别与修法分类

- **机制识别清单**：新增配置 ✗；新增状态生命周期 ✗（反而删除 confirmed 盖章生命周期）；新增定时任务 ✗；新增信号类型 ✗；新增持久化存储 ✗；新增决策分支 ✗（删除确认写入分支）；新增跨模块调用 ✗（删除前端→`/card-confirmations` 跨模块调用）。全部未命中。
- **修法决策树**：③ 删除机制。`Modification-Class: deletion`。
- **当初要解决的问题与本次取舍**：该闸当初为防止模型在正文或工具结果里自写「N合入」冒充搭档授权而设，通过服务端给按钮确认消息盖 `verifiedMergeCard` 章来区分「按钮点击」与「普通消息」。但 `merge_pr` 的文本授权路径只认**搭档原话消息正文**（`entryType='user'` 文本包含 needle，排除回执围栏与否定语境）；对存量历史消息上的 `verifiedMergeCard` 保留只读兼容分支（本 PR 后不再产生新盖章，仅历史条目可能命中）；而「按钮点击证明真人」在浏览器侧本来就无法绝对区分脚本调用与真人点击。因此该盖章链路既没有增强 `merge_pr` 授权证明力，又额外制造了卡面文本猜编号误拦（409）。

## 方案设计

1. **后端删除写入闸**：
   - 移除路由 `POST /api/conversations/:id/card-confirmations`、`MessageController.confirmCard` 与 `confirmationReadback`。
   - `sendMessage` 收敛回单一普通消息入口，删除 `confirmedBody`/`confirmed`/`sendUserMessage` 分支与广播 `verifiedCardId` 写入（历史消息上的 `verifiedCardId` 前端读取兼容保留，不再产生新盖章）。
   - 删除 `merge-target.ts` 的 `parseMergeConfirmationTarget`、`parseCardLocation`、`outsideCodeBlocks` 及 `resolveNumberEvidence` 的卡面分支；保留只读自动标签 `parseMergePresentationTarget`（无授权副作用）。
2. **前端改走普通消息**：
   - 删除 `api.confirmMergeCard`。`useCardBridge` 中合入按钮（`summary` 匹配 `<编号>合入` 且 `data.pr` 为一致正整数）预览确认后直接调用 `onSendReply(`${pr}合入`, authorId)` 发送**纯文字**（不带 `html-card-reply` 围栏——`merge_pr` 明确拒绝带围栏回执作为文字授权）；非合入按钮仍发 `buildCardReplyBody` 回执不变。
   - 合入卡不再因「服务器盖章回执」把按钮永久标为已回复关闭（避免软件状态冒充授权闸）；真人确认弹窗（`cardPreview`）保留不变。
   - `index.tsx` 的 `handleSend` 统一只调 `api.sendMessage`，删除 `confirmation` 参数及 JSON 回读分支。
3. **错误提示单条化并带原因**：`handleSend` 对非 2xx 响应解析 JSON `error`（trim 后截断 160 字符），弹 `发送失败（status）：detail`（无 detail 则 `发送失败（status）`），置 `failureToastShown = true` 防止外层 catch 再补一条通用「发送失败」覆盖/双弹；同时保留 rethrow 让 ChatView 不清空输入和附件。
4. **保留的既有防线**：预览弹窗（防脚本直接触发发送）、`merge_pr` 工具对 `partnerApproval` 原话逐字包含且晚于 PR 创建时间的机械核验、普通 `/messages` 发送链既有校验。

## 验证

- `npx tsc --noEmit`（根与 web 双过）、改动文件 eslint 零告警。
- 新增/更新测试：
  - `tests/bootstrap/card-confirmation-removed.test.ts`：验证 `MessageController` 无 `confirmCard`、`/card-confirmations` 404，而普通 `N合入` 走 `/messages` 正常受理。
  - `tests/usecases/matter/merge-target.test.ts`、`yield-agenda.test.ts`：移除已删函数断言，保留 `parseMergePresentationTarget` 覆盖。
  - `useCardBridge.test.tsx`：合入按钮确认发送纯 `'2371合入'`/`'12合入'`（无围栏、无第三参），带 `PR #N` 前缀规范化。
  - `index.send-error-toast.test.tsx`：验证普通 `N合入` 只打 `/messages`；409 带后端 `error` 只弹一次含详情 toast，非 JSON 502 只弹一次状态码提示。
- 相关回归：7 个 MessageController / 消息 HTTP 测试文件 43 passed（1 skipped）。

## 回滚

git revert 本 PR 即可恢复 `/card-confirmations` 端点与前端分支，无数据库迁移、无配置或持久化结构变更。
