---
id: F20261230cflow
title: 输入区改为中栏文档流底部固定分区并锚定待办悬浮按钮
summary: 取消输入框 absolute 悬浮覆盖与 bottomSpacerPx 等高衬垫补偿链，把分割条、卡片预览与 MessageInput 收进中栏 flex 列底部 shrink-0 固定分区，上方消息区 flex-1 min-h-0 独立滚动；悬浮待办台 FAB/面板/toast 改为 CSS 相对底部分区顶沿锚定，删除 JS 测高定位。
doc_type: feature
change_type: bugfix
created_at: 2026-12-30
created_in_conversation: 3995c48d-499a-4c2d-b04f-e3581a3d3e28
causal_links:
  from:
    - F20261010vwst
    - F20261015inpd
    - F20261016inbs
    - F20261019ovmh
    - F20261228vbpin
    - F20261228mtdck
capability_test: "n/a：纯前端布局与 CSS 定位改造，由 vitest 结构红绿锚与真实 Chromium Playwright 几何/命中断言验证"
tags: [conversation, web, composer, layout]
modules:
  - web/src/pages/conversation/ChatView.tsx
  - web/src/pages/conversation/MessageList.tsx
  - web/src/pages/conversation/FloatingMattersDock.tsx
  - web/src/pages/conversation/ReplyReader.tsx
intent:
  problem: "输入框自 F20261015inpd 起以 absolute bottom-0 覆盖在消息滚动视口之上，靠 ResizeObserver 实测高度写 bottomSpacerPx 在滚动内容末尾补衬垫，悬浮待办台 FAB 又靠 JS 测覆盖层高度算 bottom 像素值吸附。真实 Chromium 探针实测：默认状态下消息滚动视口底边（831px）深入输入覆盖层顶边（683px）之下 148px，消息能否露出完全依赖衬垫高度与贴底阈值时时对账；任何脱锚、测高时序或高度变化错位都会让文字滑进输入框底下（搭档 12/28 已反馈刷新才恢复，F20261228vbpin 只收窄了阈值死区未改结构，12/30 再次复发），且悬浮按钮在高度错位时落到输入框下方。"
  expected_effect: "输入区（分割条+卡片预览+输入框）作为中栏 <main> flex 列最后一个 shrink-0 流内子元素固定在底部，消息滚动容器底边恒等于输入分区顶边（几何无交集）；用户贴底时输入区变高由 MessageList 既有 commit useLayoutEffect 同步回底，floating 时视口从底部收缩不动顶部阅读位置；FAB/面板/toast 以 bottom: calc(100% + Npx) 相对输入分区盒定位，恒在输入区上方，不再依赖 JS 测高或 ResizeObserver 时序。"
  verify_by:
    type: behavior_check
---

## 预注册

- 预期：中栏改为「顶栏 shrink-0 + 消息区 flex-1 min-h-0 独立滚动 + 底部输入分区 shrink-0」三段文档流后，滚动视口矩形底边与输入分区顶边重合（误差 ≤1px），最后一条消息底边在滚到底时位于输入分区顶边上方；分割条拖动、附件行出现、卡片预览展开、窄屏换行等所有状态下滚动视口都不与输入区相交，且 FAB 底边恒等于输入分区顶边上方 10px（±1.5px）。
- 搭档显式裁决（2026-12-30，本会话 chen 原话）：
  > 输入框再次遮住了文字内容，待办悬浮按钮位置错误，咋跑到输入框下方去了。 你要是修不好，你就这样子改，将中间拦底部固定为输入框，然后上方则是消息区，不要再让输入框悬浮着了
- 被本次显式推翻的历史拍板（仅推翻布局形态，其余语义保留）：
  - `F20261015inpd` / `F20261016inbs` / `F20261019ovmh` 的「输入框 absolute 悬浮覆盖消息列表 + bottomSpacerPx 动态衬垫」——由搭档本次指令明确改为不悬浮、底部固定分区。
  - `F20261010vwst` 的「消息滚动视口 clientHeight 恒定不可回退」——该结论的前提是悬浮输入区增高时改由衬垫吸收；改为流内底部固定分区后，输入区变高必然使上方消息视口 clientHeight 从底部收缩（底部内容上移顶边不动）。floating 态阅读位置由浏览器 scrollTop 保持；pinned 态由 MessageList 既有 commit useLayoutEffect（`pinRef.current` 时 `programScroll(el, el.scrollHeight)`）在绘制前同步回底，**不新增任何观测滚动容器的 ResizeObserver，也不在任何 scroll 事件中置 pin**。
- 非目标（继续保留的历史裁决红线）：
  - 不恢复「滚到底即回锚」或任何 `scroll` 事件置 pin（`F20261029repin`）；保留 `onWheel`/`touchmove`/键盘上翻脱锚语义。
  - 保留输入框固定高度边界 `inputHeight`、拖动分割条调高度与 localStorage 持久化、输入多行只在 textarea 内滚动的行为（`F20261016inbs` 固定边界部分继续有效）。
  - 保留卡片预览总高 `max-h-[60%]` 封顶与 `cardAwareInputLimit` 输入让步/卡片地板，保证消息区至少留出约 40% 高度、卡片发送/拒绝按钮恒可见可点。
  - 保留 `NEWMSG_REPIN_PX = 32`（`F20261228vbpin`）与 MessageList 单 contentObserver / programScroll / data-message-id 包裹结构。
  - 不改全局 `.glass-overlay` 模糊 token，保留原生玻璃视觉。

## 根因分析

### 1. 输入遮挡：结构性重叠 + 异步补偿链

- `ChatView.tsx` 把输入容器设为 `absolute bottom-0 left-0 right-0 z-10 max-h-[60%]`，直接压在 `<main>` 底部；`MessageList` 的滚动容器是 `flex-1 overflow-y-auto`，视口底边一直延伸到 `<main>` 内盒底（与覆盖层底边重合）。
- 为了让文字不被盖住，系统再引入第二条链：`ChatView` 用 ResizeObserver 观测覆盖层实高 → `setBottomSpacerPx` → 透传给 `MessageList` → 在 `contentRef` 末尾渲染等高 `<div data-testid="bottom-spacer">`。
- 文字是否露出取决于两条独立几何能否在每一帧都对齐：滚动位置（`pinRef` / `distToBottomRef` / 阈值 32px / rAF）× 衬垫高度（RO 异步回调 → React setState → 渲染 spacer DOM）。只要链路中间有一帧落后或脱锚后未达回锚条件，最后几条消息就已经位于覆盖层顶边之下。12/28 的阈值校准只缩小了死区宽度，没有消除「滚动视口伸进输入框底下」这个结构本身。

### 2. 待办悬浮按钮位置错误：像素 bottom 对测高值的间接依赖

- `FloatingMattersDock` 的 FAB/panel/toast 都是 `position: absolute`（offsetParent 为 `<main>`），`bottom` 由内联像素值 `overlayHeight + 10` 计算；`overlayHeight` 来自另一个 `ResizeObserver` 对 `overlay.getBoundingClientRect().height` 的测量与取整 state。
- FAB 的真实位置 = `<main>` 底边 − 实测 overlayHeight − 10，而不是直接绑定输入分区的顶边。一旦 overlayHeight 与可视玻璃框实际占位不一致（首帧测量、flex 收缩/封顶 clamp、子元素溢出或 RO 帧间延迟），FAB 就会偏离输入框顶沿，落到输入框区域下方或压在输入框上。
- 修复后不测高度：把悬浮台挂在流内底部输入分区（`position: relative`）内（根节点仍为 `display: contents` 不产生额外形盒），FAB `bottom: calc(100% + 10px)`、面板 `bottom: calc(100% + 54px)`、toast `bottom: calc(100% + 52px)` 由 CSS 百分比直接相对包含块高度求值——FAB 底边恒在输入分区顶边上方 10px，零 JS 测量、零异步同步窗口。

## 方案设计

### ChatView（三段流内 flex 列）

`<main class="relative min-w-0 flex-1 glass rounded-3xl flex flex-col overflow-hidden">` 的直接 DOM 子节点顺序：

1. 顶栏（既有 `flex-shrink-0`）
2. `<MessageList>`（根节点既有 `flex-1 min-h-0 flex flex-col overflow-hidden relative`，内层滚动容器 `flex-1 overflow-y-auto`）
3. 底部输入分区 `<div ref={composerRef} data-chat-composer className="relative z-10 shrink-0 max-h-[60%] flex flex-col">`：
   - 去掉 `absolute bottom-0 left-0 right-0`，加 `relative shrink-0`（保持 `max-h-[60%]` 防止大卡片+高输入吃掉消息区）。
   - 分割条热区去掉负 margin `-mt-2` 改为纯流内 `h-2 shrink-0`（不再向上压住消息区 8px，也不再让覆盖层高度比分隔条占位少算 8px，`cardAwareInputLimit` 中 `SPLITTER_H=8` 与真实外高严格一致）。
   - 卡片预览与 `MessageInput` 原样保留在分区内（子顺序：分割条 → 卡片预览（如有） → MessageInput）。
   - 悬浮待办台 `<FloatingMattersDock>` 作为该分区的最后一个子节点渲染（`display: contents`），FAB/panel/toast 以其为包含块绝对定位。
4. 删除 `bottomSpacerPx` state、overlay ResizeObserver effect 与 `<MessageList bottomSpacerPx>` 传递；`composerRef`（原 `overlayRef`）继续供 `cardAwareInputLimit` / `loadInputHeight` 读取父级 `<main>` clientHeight。

### MessageList

- 删除 `bottomSpacerPx` prop 与 `data-testid="bottom-spacer"` 衬垫节点；保留根容器 `relative` 与内层 `data-reply-reader-scroll`。
- 「新消息 N 条 ↓」浮钮因消息区本身已位于输入分区上方，`bottom` 回归常量 `16px`（移除 `--badge-bottom` 与衬垫联动）。
- `NEWMSG_REPIN_PX = 32`、commit `useLayoutEffect` 贴底、`contentObserver` 仅观测 `contentRef`、wheel/touch/keyDown 脱锚全部不动。分割条拖动等 React commit 引起的输入分区变高会自动触发 commit `useLayoutEffect` 在绘制前回底（pinned 态）。

### ReplyReader

- `safeBand` 不再查询输入覆盖层：`{ top: listRect.top + 16, bottom: Math.max(top + 1, listRect.bottom - 12) }`（消息列表底边天然在输入区上方）。

### FloatingMattersDock

- props 移除 `inputOverlayRef`；`getMainEl` 直接用 `rootRef.current?.closest('main')`。
- 删除 `overlayHeight` state 与覆盖层 ResizeObserver；保留 `mainHeight` 与对 composer 高度的顺带读取仅用于面板 `maxHeight`（定位本身纯 CSS 零测量）。
- FAB / panel / toast `bottom` 分别固定为 `'calc(100% + 10px)'` / `'calc(100% + 54px)'` / `'calc(100% + 52px)'`（FAB 底在输入分区顶上方 10px，FAB 高 34px，面板底在 FAB 上方再隔 10px 即 54px；toast 原位置在 FAB 上方 8px，换算即 10+34+8=52px）。其余 openSignal、外部点击关闭、「定位」闪烁、testid 全部不变。

## 机制清单核对（修法决策树）

- 本修复为**净删除**悬浮/衬垫补偿机制，并以内联布局盒父子包含关系替代 JS 测高：
  - 净删状态：`ChatView.bottomSpacerPx`、`FloatingMattersDock.overlayHeight`。
  - 净删 ResizeObserver：`ChatView` 观测 overlay 的 RO 删除；`FloatingMattersDock` 不再观测 overlay。
  - 净删 DOM：`data-testid="bottom-spacer"` 衬垫节点。
  - 新增配置项 / 定时器 / 全局事件监听 / 持久化键 / 跨模块调用：0。
- `Modification-Class: deletion`。不触发重型新机制闸（无新增状态生命周期、信号、存储或跨模块链路）。

## 验证计划

1. 新增结构单测（先红后绿）：输入分区非 absolute、含 `shrink-0` 且位于 MessageList 之后、不再向 MessageList 传 `bottomSpacerPx`；FAB/panel/toast `bottom` 为 `calc(100% + …)` 相对值且不依赖 `inputOverlayRef`。
2. 更新原锁定覆盖层契约的测试（保留分割条 clamp/持久化、固定 inputHeight 多行内滚、卡片封顶 60% 与按钮 hit-test、MessageList 滚动意图状态机等有效覆盖，只去掉衬垫与 absolute 定位断言）。
3. 真实 Chromium（隔离端口 vite + Playwright）几何验证：
   - 默认、拖分割条拉高/拉矮、卡片预览展开、390px 窄屏各状态下：`scrollerRect.bottom ≈ composerRect.top`（容差 ≤1px）且最后一条消息 `bottom <= composer.top`（滚到底时）；
   - FAB 底边 == 输入分区顶边 − 10px（容差 ±1.5px）且 FAB 不与 `.glass-input` 相交；展开面板位于输入区上方；
   - 轻微 wheel 上滚脱锚 + 新消息到达在视觉贴底带内回锚与上方保持 floating 行为不回退。
4. 隔离环境跑相关 Playwright e2e（不碰 3000 生产端口，不在 worktree 跑 `npm ci` / 根 `npm run build`），完成后清理测试进程与临时数据。

## 实测验证记录（提交前）

- **先红后绿（固化失败）**：
  - 新增单测 `composer-flow-layout.test.tsx`（5 例）在生产代码未改时 5/5 失败（缺 `[data-chat-composer]`、仍传 `bottomSpacerPx`、`FloatingMattersDock` 仍强制要求 `inputOverlayRef`、FAB `bottom` 为像素值）；实现后 5/5 通过。
  - 真实 Chromium（Playwright 驱动构建前/后页面）同套几何断言在未改代码时 9 条失败：消息滚动容器底边恒在 831（窄屏 835），深入输入覆盖层顶边（683/539/543）之下 148～292px，且存在 `bottom-spacer` 节点；改造后全部通过。
- **真实 Chromium 几何结果（改造后）**：
  - 默认滚到底：`scroller.bottom = 675.00 = composer.top = 675.00`，`distBottom = 0`，最后气泡底边 `654.56` 位于输入区上方；FAB 底边距输入分区顶边差精确 `10.00px`、在玻璃框上方且 `elementFromPoint` 命中自身。
  - 分割条拉高 140px：消息视口从 `551px` 收缩到 `407px`，`scroller.bottom = composer.top = 531.00`，最后气泡底边 `510.56` 仍在输入区上方；FAB 差值仍 `10.00px`。
  - 12 行多行输入、wheel 上滚 100px 脱锚保持 floating（`distBottom=100`）、手工置 `distBottom=12` 触发 scroll 不回锚、390px 窄屏滚到底，全部断言通过。
- **vitest / 类型检查**：`cd web && npx vitest run` 全量 **97 个测试文件、967 个测试全部通过**；`cd web && npx tsc --noEmit` 通过。
- **隔离后端 Playwright e2e（端口 3199，独立 `data/e2e`，未触碰 3000）**：
  - `input-fixed-split-visual.spec.ts`（含新增 `1b` FAB 吸附与拉高输入框回归用例、`11a/11b` 浮窗用例、`10a/10b/9` 卡片封顶用例）全绿；
  - `reply-reader.spec.ts`（4 例）全绿；`chat-running-status.spec.ts`、`spa-verification.spec.ts`、`spa-screenshot-verification.spec.ts` 全绿；
  - `scroll-pin-frame-guard` / `scroll-restore-guard` / `s2-paging-verify` 共 7 例依赖 `E2E_REPLICA_DATA` 环境门控（与 CI 空库一致 skip）。
  - e2e 后端及其派生的 connector / bge-m3 worker 进程与 vite 3219 均已按 PID 停止，`data/e2e` 临时目录已清理。
