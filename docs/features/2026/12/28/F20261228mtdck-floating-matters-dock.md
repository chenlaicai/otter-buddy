---
id: F20261228mtdck
title: 对话 UX 整体重构：全局无气泡、信号上下缘注记、内联产物条与悬浮待办台
summary: 一次 PR 交付 v6 对话 UX 重构：全局无气泡时间线（正文/卡片直接落画布、多图不裁方框），invoke/yield 居中胶囊改为发言上下缘轻注记、工具日志折叠为发言底部小字，独立居中产物卡改为挂在相关发言下的轻量内联条，右下悬浮待办台与产物索引联动定位，右栏收束为 3 tab。
doc_type: feature
change_type: feature
created_at: 2026-12-28
created_in_conversation: 3995c48d-499a-4c2d-b04f-e3581a3d3e28
capability_test: "n/a：纯前端 A 类 UI 逻辑与既有数据重排，零 LLM 行为改动，由 vitest 组件行为测试与真实 Chrome 隔离浏览器验证覆盖"
tags: [conversation, web, matters, linked-resources, glass-overlay]
modules:
  - web/src/pages/conversation/FloatingMattersDock.tsx
  - web/src/pages/conversation/FloatingMattersDock.test.tsx
  - web/src/pages/conversation/MessageList.tsx
  - web/src/pages/conversation/timeline-signals.ts
  - web/src/pages/conversation/timeline-ux.test.tsx
  - web/src/pages/conversation/ArtifactCard.tsx
  - web/src/pages/conversation/index.tsx
  - web/src/pages/conversation/ChatView.tsx
  - web/src/pages/conversation/RightPanel.tsx
  - web/src/pages/conversation/RightPanel.test.tsx
  - web/src/styles/globals.css
intent:
  problem: "对话区气泡层层套框（正文气泡包 HTML 卡片/图片方裁）、invoke/yield 居中胶囊打断发言流、独立居中产物卡散落穿插；待办只在右栏第四 tab，用户留在对话区拍板时看不见还有哪些事项等自己决定。"
  expected_effect: "发言与卡片/图片直接落在原生画布上无框中框；信号以发言上下缘小字注记呈现（拍板注记一键打开右下悬浮台），工具日志收在发言底部折叠条，产物以带真实状态的内联轻条挂在相关发言下并支持悬浮台「定位」高亮；右下悬浮台保留零假闭环与原生材质，右栏收束为参与者/定时任务/工作区三 tab。"
  verify_by:
    type: behavior_check
---

# F20261228mtdck 悬浮待办台（v6 定稿落地）

## 背景与定稿依据

搭档 chen 在原型评审对话中拍板 v6 悬浮待办栏定稿，原话：「悬浮待办栏 v6 定稿，按此进入实现」（卡片 `choice: "approve_v6_dock"`，对应产物 `32e092a1-7938-4860-9e66-5b7456b17cb7`，板上拍板待办 M-64651b02 已凭该原话代执行闭环）。

原型中「授权合入 → 本地标记已拍板 / 已合并」与「#2061 / #2068」是演示 mock：真实代码里 PR #2061 早已合入，前端直接改状态会制造「假闭环」。本实现保留 v6 的布局、材质、图标与交互骨架，动作语义严格对齐仓内真实契约（详见下文取舍）。

## 设计面确认（模块切分 / 关键接口 / 核心数据结构）

- **模块切分**：悬浮台新建 `web/src/pages/conversation/FloatingMattersDock.tsx`（单组件自持 FAB、浮层、回来胶囊与本地 UI 状态，另接受可选 `openSignal` 外部唤起计数），在 `ChatView.tsx` 的 `<main className="relative ...">` 直接子级挂载；`RightPanel.tsx` 移除 `matters` tab 并退役删除 `MattersPanel.tsx` / `MattersPanel.test.tsx`；悬浮台样式集中在 `globals.css` 的 `.ux-dock-*` 作用域块。对话时间线侧由纯投影 `timeline-signals.ts` + `MessageList.tsx` 重构 + `ArtifactCard.tsx` 新增 `InlineArtifactBar` 承担，`index.tsx` 仅补 `data-linked-entry-ids` 定位兜底；不改后端接口与数据库。
- **关键接口**：`FloatingMattersDockProps` = `{ conversationId, messages, otters, linkedResources?, onEnsureLoaded?, inputOverlayRef }`。数据 hook 复用既有 `useMatters(conversationId)`（open 30s 轮询 + `recentClosed`）与 `ChatView` 已持有的 `linkedResources` / `messages` / `otters` / `onEnsureLoaded`；消息 DOM 锚点复用既有 `[data-message-id]` 与 `ArtifactCard` 自带的 `[data-artifact-id]`（`ArtifactCard.tsx:103`，悬浮台「定位」经 `[data-artifact-id]` 直接命中发言下方的 `InlineArtifactBar`（MessageList 重构前为居中 `ArtifactCard`））。
- **核心数据结构**：不新增任何持久化结构或后端 DTO。组件内仅新增三个纯运行时内存态：`open: boolean`、`tab: 'todo' | 'artifacts'`、`heldIds: ReadonlySet<string>`（「再看看」单行折叠，刷新即失），以及 5s 胶囊的 `returnCount: number | null`。
- **被否替代**：
  - 方案 B「保留右栏待办 tab + 额外加悬浮 FAB」：被否。同一 `useMatters` 30s 轮询会双份并发，且 v6 拍板原型右栏明确只剩三个 tab；若用户习惯右栏视图，后续恢复成本低（一个 tab 配置项）。
  - 方案 C「拍板卡直接调 matter 迁移接口或前端拼 `N合入` 口令发消息」：被否。违反 `MattersPanel` 既有只读透明窗口定位与 SYSTEM.md 待办裁决纪律（搭档在对话区回话、獭用工具代执行），且自动拼口令会绕过卡片 `useCardBridge` 强制预览核验闸门（`useCardBridge.ts` 注释：预览是唯一闸门，强制且永久）。
  - 方案 D「portal 到 document.body 用 position: fixed」：被否。祖先含 transform/filter 时 fixed containing block 会偏移，且本仓已有右栏 containing block 事故先例；挂在 `<main>` 内 absolute 锚定最稳。
- **确认人**：v6 视觉与交互方向由搭档拍板；模块挂载点、状态分区口径与无假裁决动作语义由大獭按技术架构职责拍板（L1），记录于本文档与 PR。

## 设计取舍

### 1. 真实数据纪律与动作映射

- **计数口径**：FAB 琥珀计数与「待办」页签徽章只统计 `state === 'WAITING_PARTNER'`。`DONE_PENDING_CONFIRM` 是交付收尾知会（见 `matters` 工具描述），归入下方「跟进中 · 处理与收尾」轻列表并显示 `已交付收尾：{resolution 首行 || waitingFor}` + `已交付·待确认`（沿用旧面板 DPC 口径，不以旧方案标题冒充确认对象）。
- **主按钮「去对话拍板」**：
  - `MatterDTO.payload` 在 `yield` 自动登记时仅为 `{"brief": reason}`（`src/interface-adapters/agent-runtime/tools/tool-factory.ts` 约 488 行），没有结构化 `primaryLabel` / `token` 字段；`mergeTarget` 注释亦明确「合入对账只读证据关联；不代表事项已经具备闭环裁决」。因此前端**绝不凭空拼「N合入」**。
  - 点击后：收起浮层 → 定位真实拍板位置（优先本地已存在的 `mergeTarget.sourceRef`；否则在 `originMessageId`（yield 条目）前方最多 8 条消息内找最近的 ` ```html-card ` 简报卡消息；找不到简报卡则落 `originMessageId` 本身；目标不在已加载分页 DOM 时先调既有 `onEnsureLoaded(id, 8)` 补历史再定位）→ 加 `.ux-dock-flash` 高亮 2.4s（`outline` 动画，不触发 reflow）→ 浮出「回来继续拍（N）」轻胶囊（5s 自动消失，点击重开浮层并移除胶囊）。
  - 搭档在原简报卡上点真实按钮，经既有 `useCardBridge` 预览确认后发送带 `cardId` 的回执；或在对话区直接回话由獭代执行迁移。面板本身不发任何写请求。
- **「对照上下文 ↗」**：定位 `matter.originMessageId`（yield 上下文条目，缺失时回退 `mergeTarget.sourceRef` 或最新消息）并收起浮层、浮出同款「回来继续拍」胶囊。
- **「再看看」**：仅把 `matter.id` 加入组件内 `heldIds`，卡片渲染为带 `Pause` 图标、`展开` 与小号主按钮的单行紧凑态；tooltip 明示「仅在本浮层暂时收起为单行（不改待办状态，刷新恢复）」。切会话时 `heldIds` / `open` / `tab` / 胶囊一并重置。
- **分区与近期闭环命名诚实**：`recentClosed` 来自 `useMatters`（含 `CLOSED` / `SUPERSEDED` / `ABANDONED` 各前 10 条），折叠区标题写作「近期闭环（N）· 留痕」而非「本次已拍板」，每行显示真实状态标签（已闭环 / 已被取代 / 不做），默认收起（`<details>` 无 `open`）。
- **产物索引诚实口径**：只列 `status === 'active'` 且类型属于时间轴混排集合（`pr`/`file`/`fact`/`game`）的产物（最新在前，上限 50 条）；PR 状态文字只认 `unfurl.state`（MERGED→已合并 / CLOSED→已关闭 / OPEN+isDraft→草稿 / OPEN→开放中），`unfurl` 未抓取时不显示状态词、不猜状态。外链仅对 `http(s)://` URL 渲染 `<a target="_blank" rel="noreferrer">`。「定位」只在产物 `createdAt >= messages[0].ts`（即落在 `MessageList` 混排窗口内、当前 DOM 真实存在）时渲染；点击收起浮层并滚动高亮对应 `[data-artifact-id]`，不弹回来胶囊（与 v6 原型 `locateInTimeline` 一致）。

### 2. 材质、图标与几何定位

- **浮层材质**：直接挂 `.glass-overlay`（`--overlay-bg` / `--overlay-blur` / `--hairline` / `--overlay-shadow` / `--edge-hi`），不自造玻璃皮肤；图标全部用 `lucide-react` 细线图标（strokeWidth 1.75–1.8），无 emoji。
- **Chrome 生产包 backdrop-filter 兼容**：`vite build` 的 LightningCSS 会把 `globals.css:360` `.glass-overlay` 中排在前面的未加前缀 `backdrop-filter` 去重成仅剩 `-webkit-backdrop-filter`，而本机 Chrome 159 生产包下计算值实测为 `none`（同规则下所有 `.glass-overlay` 都受影响）。本 PR 不改全局 `.glass-overlay`（避免波及其他弹层），只在作用域 `.ux-dock-panel.glass-overlay` 内补一行 `backdrop-filter: var(--overlay-blur)`，编译后前缀与未前缀并存且未前缀在后，实测计算值为 `blur(40px) saturate(1.8)`；引用 token 使 `prefers-reduced-transparency: reduce`（`--overlay-blur: none`）自动降级实色。
- **FAB 常驻零采样**：遵循 `globals.css`「常驻层零 backdrop-filter」性能宪法（与 `.drawer-fab` 同一取舍），FAB 用 `var(--overlay-bg)` 近实渐变 + `--edge-hi` + 轻投影，不叠 blur（与原型 `blur(12px)` 的唯一视觉偏差，有性能宪法依据）。焦点环沿用拍板的暖棕 `rgba(139,111,71,.42)`。
- **动态吸附与边界**：`ResizeObserver` 同时观测输入覆盖层（`inputOverlayRef`）与 `<main>` 实高；FAB `bottom = round(overlayHeight) + 10`，面板 `bottom = fabBottom + 34 + 10`（FAB 34px + 间隙 10px），`maxHeight = mainHeight - panelBottom - 12`（下限 160px 防塌缩）。z-index：FAB/胶囊 20、面板 30，均高于输入覆盖层 `z-10`。窄屏 `@media (max-width: 767px)` 面板改为 `right:10px; width:calc(100% - 20px)`，FAB/胶囊 `right:10px`。

### 3. 机制识别检查点（动手前判定）

逐项核对 `troubleshooting` skill 检查点清单：

- [ ] 新增配置字段/枚举/开关 —— 无（仅前端 UI 局部状态，无配置项）。
- [ ] 新增状态生命周期（业务实体创建→存活→销毁）—— 无（既有 matter 状态机零改动；React 组件开关属纯 UI 挂载）。
- [ ] 新增定时任务/后台进程 —— 无（沿用既有 `useMatters` 30s 轮询；5s 胶囊与 1min 时钟均为组件卸载即清理的前端 UI 定时器）。
- [ ] 新增信号类型/消息格式 —— 无（不发新消息类型、不合成回执）。
- [ ] 新增持久化存储（数据库表/字段/文件/localStorage）—— 无（不写 localStorage、不写 DB）。
- [ ] 新增决策分支（结果被记住并在后续影响行为）—— 未命中（检查点明确排除纯运行时临时分支；「再看看」与页签切换均为易失 UI 分支）。
- [ ] 新增跨模块调用路径 —— 未命中（待办数据获取由右栏原挂载点平移至 `ChatView` 内悬浮台，仍是同一 `api.listMatters` GET；定位复用 `ChatView` 既有 `onEnsureLoaded` 回调）。

**判定结论**：全部未命中，走修法决策树① 既有机制语义内修（缺啥补啥：把既有只读待办平移到对话内悬浮形态）。commit `Modification-Class: narrow-fix`。涉及模块边界内的展示位置平移，无跨层接口变更。

### 4. 最简实现检查

已过最简检查：复用既有 `useMatters`、`effectiveWaitingSince`、`LocalLinkedResource.unfurl`、`.glass-overlay`、`lucide-react`（仓内既有依赖）、`ArtifactCard` 自带的 `data-artifact-id` 与 `<main>` 的 `data-message-id` / `onEnsureLoaded`——悬浮台本体零新依赖；后续同 PR 扩展对话 UX 重构时仅在前端复用既有 `ArtifactCard` 子组件、投影函数与既有 props 回调（未引入新状态库或图标库）。

## 旧组件退役与接管（retirement-handover）

删除文件：`web/src/pages/conversation/MattersPanel.tsx`、`web/src/pages/conversation/MattersPanel.test.tsx`（本体与测试一并删除，不留孤儿引用；`RightPanel.tsx` 与 `RightPanel.test.tsx` 已同步清理，全仓 grep 无残留 import）。

| 不变量 | 原消费者 | 新机制接管方式 | 验证锚点 |
|---|---|---|---|
| open 清单 30s 轮询 + 近期闭环可追溯 | `RightPanel` 第四 tab 挂载的 `MattersPanel`（单一挂载点） | `ChatView` 内唯一挂载 `FloatingMattersDock`，仍调同一 `useMatters`，轮询实例数仍为 1（`RightPanel` 不再挂载第二份） | `useMatters` 未改动；`RightPanel.test.tsx` 断言 `tab-matters` 不存在 |
| 状态徽章与 `waiting_since` 基准 + 独立时钟顺延 | 旧面板 `MatterItem` 内 `fmtWaited` 与 1min/visibilitychange 时钟 | 逻辑平移到 `FloatingMattersDock`（同公式 `fmtWaited`、同 `effectiveWaitingSince`、同每分钟+回前台校正时钟） | 新增测试「等待时钟独立推进：23 小时 → 1 天」与「DPC 交付知会」用例 |
| 不做假裁决、不代替对话区改状态 | 旧面板纯只读无写按钮 | 新面板同样无状态写接口，仅多「跳回原简报卡/上下文」导航动作 | 浏览器实测悬浮台交互全程 `nonGetDuringDockInteractions: []` |
| 拍板/跟进/闭环可扫读 | 旧面板 WP 置顶 + 其他 open + 折叠近期闭环 | WP 卡片置顶（按等待起点最久在前）+ 跟进轻列表 + `<details>` 默认折叠近期闭环 | `FloatingMattersDock.test.tsx` 计数、分区与折叠用例 |

## 负向验收（本次破坏了什么旧契约 / 绕过了什么保护）

- **旧契约变化**：右栏不再有「待办」tab（`RightPanelTab` 联合类型移除 `'matters'`）。若有外部脚本/书签依赖 `data-testid="tab-matters"`，本次变更后该选择器不存在（全仓 grep 确认仅 `RightPanel.test.tsx` 引用过并已更新）。接管入口 = 对话区右下角「待办」悬浮按钮。
- **未绕过的保护**：没有绕过 SYSTEM.md 待办裁决纪律与 `useCardBridge` 强制预览闸门；前端仍未直接改 matter 状态，未添加任何绕过预览的口令直发通道。「再看看」未持久化，刷新后自动恢复完整卡，不会掩盖待拍板事项。

## 文档影响面与残余边界

- **失效描述处置**：仓内代码注释中提到右栏「待办」tab 的位置（`RightPanel.tsx`）已在本次 diff 同步更新；`src/entities/matter/matter.ts` 中「右侧栏只读 tab」字样属注释泛称、功能仍指向本对话待办列表数据源，不改历史文档（历史 F 文档按铁律不回改，本文档即承接说明）。
- **残余边界（如实列出）**：
  - `originMessageId` 为 `null` 且 `mergeTarget` 为 `null` 的极少数手动登记事项，「去对话拍板 / 对照上下文」回退定位到当前最新一条消息并弹回来胶囊（`originMessageId` 由 `yield` 自动登记恒有值）。
  - 「产物索引」上限 50 条 active 混排产物（防超长列表撑满滚动区，与近期闭环上限 10 同理）。
  - 窄屏（<768px）面板宽 `calc(100% - 20px)` 相对 `<main>` 计算，若 `<main>` 自身居中留白 8px，面板左右距视口约 19px（实测不溢出 `<main>`，无页面级横向溢出由本面板引入）。


## 对话 UX 整体重构（同 PR 扩展范围，搭档 10:59「一个pr做好本次ux重构」拍板方案 A）

### 1. 全局无气泡（保留原生材质与配色，不套新皮肤）

- `MessageItem` 的用户/海獭分支移除 `bubble-otter` / `bubble-user` / `bubble-live`、`rounded-3xl px-4 py-2.5` 玻璃盒与左右 3px 身份色竖条，消息宽度上限由 `maxWidth: 72%` 放开为整行自适应（头像 + 内容列 `flex-1 min-w-0`）。
- 用户与海獭统一左侧头像（去掉 `flex-row-reverse` 右侧气泡排布），名字/时间/token 行、`up` 注记置于 `msg-content` 上方，`msg-content` 直接落原生画布——HTML 卡片自带的单层圆角细边框成为唯一外框，不再出现「框中框」。
- `globals.css` 的 `.bubble-otter` / `.bubble-user` CSS 规则保留未删（不波及其他潜在消费方与材质测试），JSX 不再引用；流式进行中靠时间旁「正在回复...」与原有停止按钮表达，不给纯文本套发光气泡。
- 多图附件网格改 `gap-3`，图片类去掉 `aspect-square object-cover`，改为 `w-auto h-auto max-w-full max-h-[320px]` 配合 `grid items-start`，保留原始宽高比不裁方；点击放大 lightbox 不变。
- 消息外层仍保留且每个可见发言行唯一一个 `data-message-id`（供回复跳转、`ReplyReader`、悬浮台定位与 e2e 计数契约复用）。

### 2. invoke / yield 居中胶囊 → 发言上下缘轻注记（`timeline-signals.ts` 纯投影）

`buildTimelineProjection` 为纯函数，不新增 entry 类型、不改 DB、不改 SSE 契约：

- **可见行**：`user` / `speak` 以及 `system`（scheduler 长任务折叠与系统告警保持原展示）保留消息行；`invoke_start` / `invoke_end` / `yield` 不再生成居中玻璃胶囊行。
- **up 注记（发言上方，`data-testid="signal-note-up"`）**：
  - 上一条可见发言之后出现针对本发言獭的 `yield`：「↳ 承接自 X 的交棒信号」（带 `handoffNote` 时附 ≤24 字摘要）。
  - 上一条可见发言是 `user` 消息且本条为海獭 `speak`（无獭间交棒注记优先）：「↳ 承接自 <userName> 的消息信号」（用户正文 ≤24 字时附摘要）。
- **down 注记（发言下方，`data-testid="signal-note-down"`）**：
  - `user` 消息带 `yieldTargets`：「→ 信号发给 <目标名用 / 连接>」（替代原右下小灰行）。
  - 发言后紧随的 `yield`：「→ 交棒给 <獭名>」（可带「说明」）；交给搭档时「→ 交给 <搭档名> · 请你拍板」（L2 琥珀色，普通交棒为「→ 交棒给<搭档名>」），并附「在右下角悬浮台处理 →」按钮（点击经 `ChatView` 递增 `dockOpenSignal` 打开悬浮台待办 tab）。
  - 交给搭档的交棒仍完整渲染 `classifyYieldPartner` 的 `note`（`yield-handoff-note`）与 `hint`（`yield-action-hint`）——保留「系统不替人断言无需你操作」的真实契约，只是去掉玻璃胶囊外壳。
  - `invoke_end` 收尾且未伴随交棒 yield：「○ 转入休息 · 等待下一次信号」（`invokeStatus` 为 failed/aborted 时如实写「行动失败」「被中断」）。
- **不丢条目的兜底**：
  - 若某 `yield` 或 `invoke_end` 在当前已加载窗口内找不到前置可挂靠发言（如窗口顶部孤立交棒、纯失败终态），渲染左对齐轻注记行（`orphan-yield` / `orphan-signal`），仍携带自身 `data-message-id`，绝不静默丢弃拍板/终态信息。
  - 已挂接的 `yield` / `invoke_end` 条目 id 写入宿主消息行的 `data-linked-entry-ids`；悬浮台 `scrollToMessage` 与 `index.tsx` 的 `handleJumpToMessage` 均在 `[data-message-id]` 未命中时回退 `[data-linked-entry-ids~="..."]` 定位，并同样支持高亮。

### 3. 工具日志折叠与内联产物条

- **工具日志**：`includeEvents=true`（过程明细开关）会把同一 `invokeId` 的 `foldedEvents` 同时投到 `invoke_start` / `speak` / `invoke_end` 上。投影按 `invokeId` 归并去重一次，优先挂到该 invoke 最后一句 `speak`（无则最近前置发言）底部，渲染 `▸ 本轮工具调用日志（N 步）` 10–11px 小字按钮（`data-toggle-fold` / `data-testid="speech-tool-fold-toggle"`），默认收起，点击原位展开 `FoldedStepRow` 明细。原居中条目上的过程明细卡随之退役。
- **轻量内联产物条**：`linkedResources` 中 `status === 'active'` 且类型为 `pr`/`file`/`fact`/`game`、且 `createdAt >= messages[0].ts`（沿用窗口下界规则，防分页窗口外产物堆顶）的产物不再作为顶层居中卡片穿插时间轴，而由 `InlineArtifactBar` 挂在相关发言下方：
  - 挂靠优先级：正文提及 `resource.url`（或 ≥6 字标题）的发言中时间最近者 → 无提及时 `createdAt` 之前最近一句非 system 发言 → 首句非 system 发言。
  - 轻条单行含类型徽章、标题、PR 真实状态（复用抽出的 `PrStateBadge`，与 `ArtifactCard` 同一 `unfurl` 真值口径）、diff 统计、`打开 ↗`、钉住按钮；根元素带 `data-artifact-id`（悬浮台产物索引「定位」直接命中并 `.ux-dock-flash`）与 `data-artifact-inline` / `data-artifact-anchor`。`fact` 正文直接显示，`file` 显示首行摘要与展开全文，`game` 可展开内嵌玩/放大 modal。
  - 正文内裸链预览卡 `UnfurlCard` 保留不动（链接预览属正文表达，与内联产物登记条互补）。
- **滚动不变量零改动**：`contentObserver` 单观测内容包裹 div、不观测滚动容器、`programScroll` 单写入入口、wheel/touchmove/键盘/`movedUp && !shrank` 脱锚、`NEWMSG_REPIN_PX` 均未改动；注记展开与工具折叠引起的高度变化由既有 RO 贴底补偿按 pinned/floating 语义自然处理。

## 验收标准（断言化）

| 场景 | 操作 / 命令 | 预期结果（PASS 判据） |
|---|---|---|
| 计数只算待拍板 | `cd web && npx vitest run src/pages/conversation/FloatingMattersDock.test.tsx` | 全 PASS；WP=2 + DPC/OPEN/WAITING_OTTER 混合用例下 `floating-matters-count` 文本为 `2` |
| 零假裁决 / 零写接口 | 同上测试「面板无假裁决按钮…」+ 浏览器脚本对全部悬浮台点击统计非 GET `/api` 请求 | 单测按钮文案严格为 `['去对话拍板','再看看','对照上下文']` 且 fetch 全为 GET；浏览器 `nonGetDuringDockInteractions` 为空数组 |
| 真实定位 + 5s 回来胶囊 | `FloatingMattersDock.test.tsx` 定位与回来胶囊用例（fake timer 推进 5100ms） | 点主按钮定位前序 html-card 消息、点对照上下文定位 `originMessageId`；点胶囊重开浮层；5.1s 后胶囊不存在 |
| 外部/键盘/按钮关闭 | `FloatingMattersDock.test.tsx` 点外部、Esc、× 用例 | 三者各自执行后浮层 `.is-open` 均为 false |
| 动态吸附几何 | Chrome 隔离实例实测 `<main>` 内 FAB/overlay/panel `getBoundingClientRect()` | FAB 底距输入覆盖层顶 = 10px；面板底距 FAB 顶 = 10px；面板宽 376px 且左右边界在 `<main>` 内 |
| 窄屏不溢出 | 390×844 视口打开浮层 | 面板 `left/right` 均在 `<main>` `left/right` 内，面板宽度约 `main 宽 - 20px` |
| 右栏 tab 平移 | `cd web && npx vitest run src/pages/conversation/RightPanel.test.tsx` | 全 PASS；`tab-matters` 与 `matters-panel` 不存在，`tab-participants`/`tab-tasks`/`tab-workspace` 存在 |
| 全局无气泡 / 无居中胶囊 | `timeline-ux.test.tsx` 渲染断言 + Chrome 隔离实例 DOM 检查 | `.bubble-otter`/`.bubble-user` 数为 0；`.ux-signal-note.up`/`.down` 存在；`开始行动` 胶囊不存在 |
| 工具折叠与内联产物定位 | `timeline-ux.test.tsx` + Chrome 实测点击折叠/悬浮台「定位」 | 工具面板默认不挂载，点击后展开；`[data-artifact-id]` 位于消息行内部，悬浮台「定位」命中并加 `.ux-dock-flash` |
| 上下缘拍板注记唤起悬浮台 | `timeline-ux.test.tsx` + `FloatingMattersDock.test.tsx` + Chrome 实测 | 点击 `signal-open-dock` 回调触发且悬浮台 `.is-open` 变 true；已挂接 yield 经 `data-linked-entry-ids` 定位成功 |
| web 全量回归与类型 | `cd web && npx vitest run` 与 `npx tsc --noEmit` | 全部测试 PASS，`tsc` 退出码 0 |
