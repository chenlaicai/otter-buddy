---
id: F20261228vbpin
title: 校准新消息视觉贴底阈值消除输入框上方遮挡死区
summary: 将 F20261029repin 新消息回锚的「视觉贴底」阈值从距滚动容器最底 8px 校准为 32px，覆盖 16px 气泡底外边距与覆盖层顶部缓冲带；保留 scroll 事件永不置 pin、仅新消息到达触发自动回锚的搭档裁决不变。
doc_type: feature
change_type: bugfix
created_at: 2026-12-28
created_in_conversation: 6b8384a6-6c88-495f-8edb-7ef2175dcc2e
causal_links:
  from:
    - F20261029repin
    - F20261015inpd
    - F20261010vwst
    - F20261226jmlfx
capability_test: "n/a：纯前端滚动状态机阈值校准，由 vitest 红绿锚与真实浏览器探针对照验证"
tags: [conversation, web, scroll-pin, composer]
modules:
  - web/src/pages/conversation/MessageList.tsx
  - web/src/pages/conversation/MessageList.test.tsx
intent:
  problem: "底部输入覆盖层实高由等高衬垫 bottomSpacerPx 预留，且最后气泡带 mb-4（16px）底外边距：距滚动容器最底 0 时气泡底边仍在覆盖层顶边上方 16px。F20261029repin 的回锚阈值 NEWMSG_REPIN_PX=8 量的是距滚动容器最底距离，落在 9～16px 的「气泡仍完全露在输入框上方」视觉贴底区间被误判离底而不回锚；随后新消息 append 直接沉进输入框背后且持续堆积，刷新页面重置 pin 才恢复。"
  expected_effect: "触控板微滚 12px（或滚回距滚动底 ≤32px 的视觉贴底带内）脱锚后，新消息到达时恢复跟随并同步贴底，最后气泡底边回到输入覆盖层顶边上方；距滚动底 33px 及以上的上翻阅读位置保持 floating 零滚动条写入；scroll 事件本身仍永不置 pin。"
  verify_by:
    type: behavior_check
---

## 预注册

- 预期：日常使用中用户并未刻意上翻阅读（或上拉后已滑回「最后气泡基本露在输入框上方」的位置），但轻微 wheel 脱锚后 `distBottom` 落在旧阈值 8px 与气泡可见临界 16px 之间的死区，导致新消息到达不回锚、沉进输入覆盖层背后；刷新页面 `pinRef` 重置并滚到 `scrollHeight` 后恢复。若遮挡时仍 pinned 且 `distToBottom=0`，则转向衬垫/覆盖层高度错位假说。
- 非目标（历史裁决红线，不动）：
  - 不恢复「滚到底即回锚」或任何 `scroll` 事件置 pin（搭档 10/29 msg `0a2eabe7` 原话：「不要有这个机制啊！自动回底只有在新消息出现时才触发呀，你应该把这个设计根源移除掉！」，`F20261029repin`）；
  - 不动 `onWheel` / `touchmove` / 键盘上翻脱锚语义（`F20261029repin` 非目标条款）；
  - 不新增任何观测滚动容器的 ResizeObserver / 视口高度补偿（`F20261010vwst` 搭档拍板与测试锚 `滚动容器不应被任何 observer 观测`）。

## 问题现象与根因

### 现象（chen 2026-12-28 10:25，条目 `42dbcaa3`）

> 但我发现现在消息还是会被输入框挡住啊，然后刷新页面后，消息的底部才会在输入框上方呀

PR #2364（`F20261226jmlfx`）修的是「跳到我最近的发言」按钮的定位与外观；它点按钮时若目标不在屏内会离开底部并置 floating（有「回到刚才」），而日常未点按钮的普通收发也持续出现遮挡并靠刷新恢复，说明主时间线自身存在独立的脱锚后不自愈路径。

### 几何与状态链（真实 Chromium 实测）

- `ChatView.tsx:149-157` 用 ResizeObserver 实测覆盖层高度写 `bottomSpacerPx`（`setBottomSpacerPx` 在 `ChatView.tsx:155`）；`MessageList.tsx:788` 在滚动内容末尾渲染等高衬垫。覆盖层 `absolute bottom-0`（`ChatView.tsx:322`）覆盖滚动视口底部 `bottomSpacerPx` 区域。
- 普通消息气泡根节点带 `mb-4`（16px 底外边距，`MessageList.tsx:1061`）。在 `bottomSpacerPx = overlayH` 成立时，普通气泡满足几何关系 `lastMsgBottom - overlayTop = distToBottom - 16`（即贴到 `scrollHeight` 最底 `distToBottom=0` 时，气泡 DOM 底边在覆盖层顶边上方 16px；`coveredPx = distToBottom - 16`，与覆盖层高度无关）。
  - **按尾条目类型的限定**：该 `-16` 来自尾条目自身的底外边距 `marginBottom`。若最后一条是居中条目（如交棒/invoke 标记，`MessageList.tsx:954` 为 `my-1.5` 即 6px 底外边距）或产物摘要卡（`MessageList.tsx:769` 为 `my-2` 即 8px 外边距），关系变为 `lastBottom - overlayTop = distToBottom - marginBottom`（余量 6px / 8px 而非 16px），全露死区宽度相应收窄为约 2～8px。32px 阈值对这些窄余量尾条目同样覆盖（相对其底边余量略偏宽，最宽处落在覆盖层顶部缓冲带内，不丢消息）。
- `onWheel` 捕获监听 `e.deltaY < 0` 即 `takeUserControl()` 置 `pinRef.current = false`（`MessageList.tsx:653-654` → `takeUserControl` 定义在 `:390`）。触控板两指轻触 12px 就足以脱锚。
- 脱锚后 scroll 事件按设计不改 pin（`MessageList.tsx:570-577`，脱锚写入在 `:576`），唯一自动回锚入口是新尾部 append 时 `distBeforeAppend <= NEWMSG_REPIN_PX`（常量定义 `MessageList.tsx:220`、判定 `:639`）。于是对普通气泡 `distBottom ∈ (8, 16]` 成了死区：**气泡底边仍在输入框顶边上方（`coveredPx ≤ 0`，肉眼完全正常），却被判不贴底**。

真实浏览器（Playwright + Chromium，构建产物真实渲染，拦截 API 并驱动 `/subscribe` SSE 推帧）实测对照：

| 步骤 | `distBottom`（距 `scrollHeight` 最底） | 最后消息底边相对输入覆盖层顶边 | 结果 |
|---|---|---|---|
| A. 初始加载（pinned） | 0 | 上方 16px | 正常跟随 |
| B. 轻微 wheel 上滚 12px | 12 | 上方 4px（仍完全露在输入框上方） | 已脱锚（`pinRef=false`），视觉上无感 |
| C. 第 1 条海獭新发言 append | 144 | 下方 128px（被输入框盖住 128px） | `12 > 8` 未回锚，新消息落入覆盖层背后 |
| D. 第 2 条新发言 append | 277 | 下方 261px | 继续下沉，无自恢复 |
| E. 用户向下滑 120px 试图拉回（未到最底） | 157 | 下方 141px | scroll 不置 pin，仍在遮挡区 |
| F. 刷新页面重载 | 0 | 上方 16px | 恢复贴底，回到输入框上方 |

与用户「平时会被挡住、刷新后才回到输入框上方」的描述逐点吻合。此外实验还确认：鼠标悬在消息内子滚动区上滚轮上滚时 `wheel` 冒泡会让外层脱锚——本修复不改脱锚通道（遵守 `F20261029repin` 非目标），微滚/子滚动区微脱锚若仍处视觉贴底带内（≤32px），会在下一条新消息到达时自然恢复跟随；离底 >32px 的阅读态仍由「新消息 N 条 ↓」浮窗与跳底按钮兜底。

### 顺带验证过但未纳入的候选（取舍）

- **补视口高度收缩的 pinned 贴底**：实测窗口高度 850→700 且无 React commit 时，`pinRef=true` 也会出现 `coveredPx=+131px` 暂态遮挡。但新增观测滚动容器直接违背 `F20261010vwst`（输入换行/视口变化不得程序顶起）及其结构测试锚（`MessageList.test.tsx:142`），且下一次任意 React commit 的 `useLayoutEffect` 本就会贴底——代价与收益不匹配，明确放弃。

## 方案与取舍

- 改动：仅将 `MessageList.tsx` 的 `NEWMSG_REPIN_PX` 从 `8` 校准为 `32`（= `16px` 气泡 `mb-4` 底外边距 + `16px` 覆盖层顶部分割条/呼吸缓冲带，覆盖层分割条 `h-2 -mt-2` 位于顶沿，`ChatView.tsx:327`），并更新常量与 effect 注释说明几何口径。
- 为什么符合 `F20261029repin` 裁决：
  - 触发源不变：仍只在尾部 append 那一刻判定一次，滚动过程中绝不自动跳底；
  - 阈值性质：`F20261029repin` 文档「方案与取舍」明确写明「8px 阈值/采样点属 L0/L1 实现细节（獭定+留痕，搭档可否决）」，L2 裁决锁定的是「自动回底只在新消息出现时才触发」与「移除到底即回锚」；
  - 32px 远小于被废止的 100px 近底宽带，且不含任何 scroll 事件触发面；33px 不抢滚动条有红绿锚锁定。
- 代价与残余风险：用户在距滚动底 9～32px 区间停留（最后气泡底边最多落在覆盖层顶边下方 16px 的顶部呼吸/分割条带内，尚未触达玻璃输入框正文区）时来新消息会被贴底——该区域视觉上本就在底部附近，可接受；若搭档实感认为 32px 偏宽，可调小到 24px（仍完整覆盖 16px 可见死区 + 8px 余量），只改常量与边界测试即可。
- 最简实现检查：仅改 1 个既有常量值与注释 + 测试边界，零新状态、零新监听、零新依赖。

## 机制识别检查点（修法决策树前置）

逐项打勾：
- □ 新增配置字段/枚举/开关 —— 否（组件内常量值调整）
- □ 新增状态生命周期 —— 否（复用既有 `pinRef`）
- □ 新增定时任务/后台进程 —— 否
- □ 新增信号类型/消息格式 —— 否
- □ 新增持久化存储 —— 否
- □ 新增决策分支 —— 否（复用既有 re-pin `if` 分支，仅调整阈值常量，纯运行时判定）
- □ 新增跨模块调用路径 —— 否

全部未命中 → 修法决策树① 既有语义内修，声明 `Modification-Class: narrow-fix`，无需重对抗门。

## Verification

### 失败用例证据（bugfix）

- 复现路径（浏览器）：启动隔离实例，用 Playwright 拦截 `/api/**` 提供 40 条带高度的历史消息，伪造 `XMLHttpRequest` `/subscribe` 流，依次执行：初始贴底 → `mouse.wheel(0, -12)` → 推 2 条 `entry.speak` → 刷新页面；每步读取 `[data-reply-reader-scroll]` 的 `scrollTop/scrollHeight/clientHeight` 与最后 `[data-message-id]` 的 `bottom - overlay.top`。上表 A–F 即未修复构建实测输出。
- 单测红灯（未修复代码 + 新增红锚用例，`npx vitest run src/pages/conversation/MessageList.test.tsx`）：
  - 输出：`Tests 2 failed | 46 passed (48)`
  - 失败 1：`视觉贴底死区回归：bottomSpacerPx=148 时距底 12px...`（Commit 1 时标题带本文档编号前缀，delta 清理中已去除编号） → `AssertionError: 最后气泡仍露在输入框上方（距底12px）→ 新消息到达应恢复跟随: expected false to be true`
  - 失败 2：`视觉贴底 32px/33px 双侧边界...`（同上，标题前缀已在 delta 去除） → `AssertionError: 距底 32px 仍在视觉贴底带内 → 新消息恢复跟随: expected false to be true`
  - 同轮 `scroll 事件永不置 pin`、`33px 保持 floating 零写入` 断言全部通过，证明未改动脱锚与 scroll 契约。

### 存量用例迁移说明（troubleshooting 5a 分 commit 执行）

- Commit 1（`f026970f5`）：仅新增两条红锚测试，旧测试零改动，跑出上述 2 failed 红灯。
- Commit 2：单独把 `F20261029repin` 两个边界用例从 8px/9px 迁移到 32px/33px（阈值数值变更属刻意语义迁移，非为凑绿改断言；迁移后旧代码上 32px 边界仍红），并新建本文档；不触碰 `MessageList.tsx`。
- 修复 commit：`MessageList.tsx` 仅改 `NEWMSG_REPIN_PX` 常量与注释，**零测试文件改动**；后续 delta commit 仅清理注释/测试名中的特性编号并修订本文档锚点与公式限定，不改任何可执行代码与测试断言。

### 修复后对照结果

- 单测：修复后 `MessageList.test.tsx` 48/48 通过；`MessageList.test.tsx` + `index.spa-nav.test.tsx` 合计 60/60 通过；`web/` 全量 `vitest run` 94 文件 945 用例全过；`web` 下 `tsc --noEmit` 零错误、`npm run build` 成功。
- 真实 Chromium 同流程复跑（worktree 构建产物）：微滚 12px 后来第 1 条海獭发言恢复跟随，`distBottom` 回到 `0`、气泡底边回到覆盖层顶边上方 `16px`（修复前同点为下方 `128px`）；主动上滚约 60px 后新发言保持 floating、出现「新消息 1 条 ↓」浮窗（点击后回底贴平）；滚至 `distBottom=33px` 时新发言保持 floating 不抢滚动条。

## 首轮独立审视处置记录（检视獭-2372，review id 6525432400）

- 严重发现 1（B10 注释编号禁绝）：采纳修复——`MessageList.tsx` 3 处与 `MessageList.test.tsx` 4 处新增注释中的 F 编号全部去除（同时清理相关测试标题中的编号后缀；原位替换不改代码行数，行号零漂移），`node scripts/check-pr-anchor-discipline.mjs` 复核退出码 0。
- 建议发现 2（文档/PR 行号漂移）：采纳修复（让文档与 PR 可追溯性更好）——按最终 head 实测重校全部源码行号（普通气泡 `mb-4` 在 `:1061`、常量/判定在 `:220,639`、`onWheel` 在 `:653-654`、`takeUserControl` 在 `:390`、衬垫在 `:788`、分割条在 `ChatView.tsx:327`）。
- 建议发现 3（公式未限定尾条目类型）：采纳修复（让表述更精确）——公式限定为普通气泡 `mb-4`（16px），补充居中条目（`my-1.5`=6px，`:954`）与产物摘要卡（`my-2`=8px，`:769`）的余量公式 `distToBottom - marginBottom` 及 32px 阈值对其覆盖关系说明；行为本身无需改动。
