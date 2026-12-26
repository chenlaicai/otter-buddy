---
id: F20261226jmlfx
title: 修复跳最近发言遮挡最新消息与按钮外观回归
summary: 一键跳到最近本人发言改为本地时间线直查 + 输入框玻璃工具行内纯图标按钮；目标已在安全可视区只高亮不动滚动与底部跟随，被遮挡或不在屏内才滚到输入覆盖层上方安全区，「回到刚才」同时恢复位置与锚点。
doc_type: feature
change_type: bugfix
created_at: 2026-12-26
created_in_conversation: 6b8384a6-6c88-495f-8edb-7ef2175dcc2e
causal_links:
  from:
    - F20261225lastm
capability_test: "n/a：纯前端定位与按钮样式回归修复，由 vitest 单测与 Playwright 双宽度（414/1190px）e2e 覆盖"
tags: [conversation, web, composer, scroll-pin]
modules:
  - web/src/pages/conversation/ReplyReader.tsx
  - web/src/pages/conversation/ChatView.tsx
  - web/src/pages/conversation/MessageInput.tsx
  - web/src/pages/conversation/ReplyReader.last-mine.test.tsx
  - web/e2e/reply-reader.spec.ts
intent:
  problem: "F20261225lastm 的按钮用 absolute bottom-full 在输入框上方挂一条白色长文字胶囊，遮挡消息且视觉生硬；点击后复用 show()→scrollToNode() 把最近发言强行滚到列表顶 1/4 处并无条件 pinRef.current=false，把它下方的最新回复压进输入框背后且不再自动贴底，「回到刚才」也不恢复 pin。此外 mode=mine 只认 #2200 后写入的 metadata.authoredByUserId，历史本人发言大量漏配。"
  expected_effect: "按钮收进输入框玻璃条工具行（图标+悬停提示，零可见长文字、零额外高度、overlay 直接子节点仍为 2）；最近发言已完整可见时点击后 scrollTop 与 pinRef 不变、不出现「回到刚才」；被输入框遮挡或滚出屏幕时定位到 overlay 顶之上的安全可视区，且「回到刚才」恢复 scrollTop 与原 pin 值；本地有本人气泡时零网络请求。"
  verify_by:
    type: behavior_check
---

## 根因与修复取舍

### 遮挡根因（真实代码路径）

1. `JumpToMyLastButton` 原先调 `jumpLatestMine` → 服务端 `mode=mine` 取首条 → `show(id)` → `scrollToNode(id)`（`ReplyReader.tsx`）。
2. `scrollToNode` 固定 `pinRef.current = false`，并执行 `list.scrollTop += node.top - list.top - list.clientHeight / 4`，把目标强行拽到滚动容器顶往下 1/4 处。最近本人发言下方若有海獭的新回复，这些最新内容被推到下方并被 `absolute bottom-0` 的输入覆盖层盖住；同时 `pinRef=false` 使 `MessageList` 的贴底跟随停止，新回复持续在输入框背后堆积。
3. `backToChat()` 原先只恢复 `jump.list.scrollTop` 数值，不恢复 `pinRef`，一次点击永久破坏本会话底部跟随。
4. 按钮查询完全依赖服务端 `mode=mine`，其 SQL 要求 `metadata.authoredByUserId = userId`（#2200 才写入，历史数据未回填）。实测本对话 75 条用户消息仅 1 条带该字段，故经常点了只弹「暂无可定位的我的发言」。

### 修法（既有机制语义内修，Modification-Class: narrow-fix）

- **不放宽后端 `mode=mine` 归属口径**：`tests/api/reply-reader.test.ts` 明确验证 `metadata: null` 历史消息不猜作者（多用户 web 共用场景下不能凭 `sender_type='user'` 归给当前用户），故后端 SQL 保持原样不动。
- **本地优先取最近本人气泡**：`messages` 在 `loadMoreBefore` 中只做前插 prepend，最新尾部始终保留，因此从后往前找 `m.st === 'user'`（即时间线上右侧本人气泡）就是用户视觉上的「最近一次发言」，同步直查零网络往返。仅当本地窗口无任何本人气泡（或气泡 DOM 尚未挂载）时才回退服务端 `mode=mine` 并走 `ensureLoaded(id, 5)` 补历史。
- **安全可视带定位**：新增 `safeBand()`，以 `chatRoot` 内 `[data-chat-input-overlay]` 的真实顶边（`getBoundingClientRect().top`）为安全底界（减 12px 余量）、滚动容器顶 +16px 为安全顶界。目标已完整落在带内则只 `flashHighlight`（2.5s 自动消隐），不改 `scrollTop`/`pinRef`、不出「回到刚才」；不在带内才滚到带中央（若列表顶部 clamp 则贴顶完整可见），并通过 `holdChat` 记录原位置与 `jumpWasPinned` 供「回到刚才」一并恢复。
- **按钮外观与挂点**：`MessageInput` 新增可选 `toolbarExtra?: ReactNode`，渲染在 `<MagicWordHelp />` 左侧；`ChatView` 把 `<JumpToMyLastButton />` 从分割条热区移到 `toolbarExtra`。按钮采用与回形针一致的 `h-8 w-8 rounded-2xl` 图标按钮样式（`MessageSquareReply` 图标，忙碌回退时显示 `LoaderCircle` 旋转图标），`aria-label`/`title` 为「跳到我最近的发言」，无可见文字。覆盖层 `children.length === 2` 契约与高度保持不变（图标高 32px < 发送按钮 36px）。

### 机制识别检查点判定

全部未命中：不新增后端接口、存储字段/迁移、守卫/lint、定时任务、后台轮询或 prompt 规则；仅调整前端按钮渲染位置与点击定位函数行为。无需机制预算四问（非 mechanism-addition）。

### 负面向核对

- 未改变「我的发言」面板（`MyMessagesButton` / `ReaderContent`）与引用原话跳转（`ReplyQuote` → `show`）的既有行为。
- 浏览器 scroll anchoring / 方向不变量未改：非贴底定位前已显式 `pinRef.current = false`，避免 `MessageList` `useLayoutEffect` 在重渲染时贴底拽回。
- 历史 F 文档未修改，本文件为新建增量记录。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 图标按钮外观与契约 | `cd web && npx vitest run src/pages/conversation/ReplyReader.last-mine.test.tsx` 第 1 例 + Playwright 用例 2 | PASS：无可见文字、aria-label/title 正确；位于 `.glass-input` 内；overlay 子节点数=2 且高度增量 ≤1px |
| 已可见不滚动不解锚 | 同上第 2 例 + Playwright 用例 3 | PASS：`scrollTop` 变化 ≤2px、`pinRef` 保持 true、不出现「回到刚才」、高亮自动消隐 |
| 遮挡时滚到输入框上方安全区且可恢复 | 同上第 3 例 + Playwright 用例 2 几何断言 | PASS：点击后目标 `bottom <= overlay.top`；「回到刚才」后 `scrollTop` 与原值差 ≤4px 且 `pinRef` 恢复原值 |
