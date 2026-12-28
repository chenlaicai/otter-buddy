---
id: F20261228mtdck
title: 对话内悬浮待办台与产物索引（v6 定稿落地）
summary: 将右栏只读待办平移为对话区右下角悬浮待办台（原生 .glass-overlay 材质 + lucide 细线图标），FAB 动态吸附输入覆盖层上方 10px，聚合等你拍板卡、跟进/收尾列表、近期闭环与产物索引；拍板仍回对话区真实裁决，不做本地假闭环。
doc_type: feature
change_type: feature
created_at: 2026-12-28
created_in_conversation: 3995c48d-499a-4c2d-b04f-e3581a3d3e28
capability_test: "n/a：纯前端 A 类 UI 逻辑与既有数据重排，零 LLM 行为改动，由 vitest 组件行为测试与真实 Chrome 隔离浏览器验证覆盖"
tags: [conversation, web, matters, linked-resources, glass-overlay]
modules:
  - web/src/pages/conversation/FloatingMattersDock.tsx
  - web/src/pages/conversation/FloatingMattersDock.test.tsx
  - web/src/pages/conversation/ChatView.tsx
  - web/src/pages/conversation/RightPanel.tsx
  - web/src/pages/conversation/RightPanel.test.tsx
  - web/src/styles/globals.css
intent:
  problem: "待办只在右侧栏第四 tab（MattersPanel）展示，用户留在对话区拍板时看不见还有哪些事项等自己决定，也缺少一个聚合原对话产物与待办的轻量入口。"
  expected_effect: "对话区右下角出现 v6 定稿悬浮待办台：FAB 34px 胶囊动态吸附输入覆盖层上方 10px，琥珀计数只算 WAITING_PARTNER；浮层 376px 原生 .glass-overlay，含「待办 / 产物索引」双页签；拍板卡主按钮定位真实简报卡并收起浮层浮出 5s「回来继续拍」胶囊，全程零写接口、零假闭环；右栏待办 tab 平移退役为参与者/定时任务/工作区三 tab。"
  verify_by:
    type: behavior_check
---

# F20261228mtdck 悬浮待办台（v6 定稿落地）

## 背景与定稿依据

搭档 chen 在原型评审对话中拍板 v6 悬浮待办栏定稿，原话：「悬浮待办栏 v6 定稿，按此进入实现」（卡片 `choice: "approve_v6_dock"`，对应产物 `32e092a1-7938-4860-9e66-5b7456b17cb7`，板上拍板待办 M-64651b02 已凭该原话代执行闭环）。

原型中「授权合入 → 本地标记已拍板 / 已合并」与「#2061 / #2068」是演示 mock：真实代码里 PR #2061 早已合入，前端直接改状态会制造「假闭环」。本实现保留 v6 的布局、材质、图标与交互骨架，动作语义严格对齐仓内真实契约（详见下文取舍）。

## 设计面确认（模块切分 / 关键接口 / 核心数据结构）

- **模块切分**：新建 `web/src/pages/conversation/FloatingMattersDock.tsx`（单组件自持 FAB、浮层、回来胶囊与本地 UI 状态），在 `ChatView.tsx` 的 `<main className="relative ...">` 直接子级挂载（`props.conversation` 非空时）；`RightPanel.tsx` 移除 `matters` tab 并退役删除 `MattersPanel.tsx` / `MattersPanel.test.tsx`；样式集中追加在 `globals.css` 的 `.ux-dock-*` 作用域块；不改 `index.tsx`、不改后端接口与数据库。
- **关键接口**：`FloatingMattersDockProps` = `{ conversationId, messages, otters, linkedResources?, onEnsureLoaded?, inputOverlayRef }`。数据 hook 复用既有 `useMatters(conversationId)`（open 30s 轮询 + `recentClosed`）与 `ChatView` 已持有的 `linkedResources` / `messages` / `otters` / `onEnsureLoaded`；消息 DOM 锚点复用既有 `[data-message-id]` 与 `ArtifactCard` 自带的 `[data-artifact-id]`（`ArtifactCard.tsx:103`，因此 `MessageList.tsx` 零改动）。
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

已过最简检查：复用既有 `useMatters`、`effectiveWaitingSince`、`LocalLinkedResource.unfurl`、`.glass-overlay`、`lucide-react`（仓内既有依赖）、`ArtifactCard` 自带的 `data-artifact-id` 与 `<main>` 的 `data-message-id` / `onEnsureLoaded`——因此 `MessageList.tsx`、`index.tsx`、后端与 `package.json` 依赖清单全部零改动，也没有引入新状态库或图标库。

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
| web 全量回归与类型 | `cd web && npx vitest run` 与 `npx tsc --noEmit` | 全部测试 PASS，`tsc` 退出码 0 |
