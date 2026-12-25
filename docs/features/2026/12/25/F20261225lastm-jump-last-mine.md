---
id: F20261225lastm
title: 输入框旁一键跳到最近一次本人发言
summary: 在输入框右上方加一枚轻量按钮，点击后在主时间线直接定位并高亮我最近一次发言，不打开回看弹层，支持回到原位。
doc_type: feature
change_type: feature
created_at: 2026-12-25
created_in_conversation: 6b8384a6-6c88-495f-8edb-7ef2175dcc2e
causal_links:
  from:
    - F20261224speak
intent:
  problem: 想回看自己刚说过的最近一句话时，现有「我的发言」要打开弹层再挑条目，步骤多。
  expected_effect: 输入框上方按钮点击一次即把最近一条本人发言定位并高亮在主时间线上，已加载直接定位，未加载补历史定位，且不打开回看弹层。
  verify_by:
    type: behavior_check
capability_test: tests/api/reply-reader.test.ts
tags: [conversation, web, reply-origin]
modules: [web/src/pages/conversation/ReplyReader.tsx, web/src/pages/conversation/ChatView.tsx]
---

# 输入框旁一键跳到最近一次本人发言

前置特性 `F20261224speak` 提供了「我的发言」回看面板和主时间线补历史定位能力（已合入 PR #2200）。本特性在输入区上方新增直接入口，把「找回我最近一句原话」压缩成一次点击。

## 设计取舍

- **最近一条本人发言的判据**：直接复用 `GET /api/conversations/:id/reply-reader?mode=mine` 第一页第一条（服务端 `entry_type='user' AND sender_type='user' AND source='web' AND authoredByUserId=当前用户`，按 `sequence_num DESC` 排序）。不在前端凭消息列表猜测哪条算用户本人发言，避免把外部来源、工具卡片或未入库乐观消息当成最近发言。与既有「我的发言」面板口径完全一致。
- **定位行为**：拿到条目 ID 后复用 `ReplyReader` 既有 `show(id, button)` 路径——已加载时主时间线滚动到目标并加 `highlight-message` 高亮、显示既有「回到刚才」按钮；未加载时自动补历史（最多 5 批）定位；超出预算才回退原话窗口面板。**不主动打开「我的发言」弹层**。
- **交互细节**：请求期间按钮置为 `定位中…` 并 `disabled` 防连点；切换会话或卸载时 `AbortController` 取消未完成请求并用独立序号丢弃迟到响应；无本人发言或请求失败时在顶部给 3 秒自动消失的轻提示，不弹窗。跳转期间关闭贴底跟随以免新消息拽走视口（沿用既有 `show` 语义）。
- **按钮挂点**：渲染在 `ChatView` 输入覆盖层的分割条节点内，以 `absolute right-3 bottom-full` 悬浮在输入覆盖层右上角上方，不占额外布局高度。因此既不改变覆盖层高度（既有 `ResizeObserver` 同步的列表衬垫保持不变、不挤压最后一条消息），也保持覆盖层直接子节点严格为「分割条 + 输入容器」2 个的既有契约（`card-preview-overlay.test.tsx`）。按钮自身拦截 `onPointerDown` 冒泡，点击定位不会误触分割条拖拽改高。
- **机制判定**：仅新增一个前端按钮与既有读取/定位函数调用，不新增后端接口、存储字段、守卫或后台机制，修法决策树的机制检查点均未命中。
- **最简实现检查**：零后端改动、零新依赖，新增生产代码集中在 `ReplyReader.tsx` 一个上下文方法与一个按钮组件、`ChatView.tsx` 两处挂载行——已过最简检查。
- **负面向核对**：不改写聊天排序、不确认已读、不改变既有「我的发言」按钮与弹层行为；请求失败不静默（有轻提示），不会把用户强拉到底部（定位到最近发言位置而非底部锚点）。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 已加载最近发言一键定位 | 运行 `npx vitest run src/pages/conversation/ReplyReader.last-mine.test.tsx`（web 目录） | PASS：高亮最近一条且不弹 dialog；点「回到刚才」恢复 scrollTop |
| 未加载最近发言补历史定位 | 同上测试第 2 例（Playwright `reply-reader.spec.ts` 新用例同步覆盖） | PASS：调用 `ensureLoaded(id, 5)` 后在主时间线高亮，不弹回看 dialog |
| 无发言与失败边界 | 同上测试第 3、4 例 | PASS：空列表与失败均只出轻提示，失败结束后按钮恢复可点 |
| 真实浏览器几何与视觉 | `bash scripts/e2e-server.sh run reply-reader.spec.ts`（414px / 1190px） | PASS：按钮底边 ≤ 输入框顶边、横向不越出视口；点击后目标进入可视区并高亮、无弹层 |
