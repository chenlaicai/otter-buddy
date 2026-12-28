---
id: F20261228archm
title: 对话归档确认弹窗展示残余未闭环 matter 清板提示（软提示不阻断）
summary: 在既有归档确认弹窗 ArchiveModal 打开时调用既有只读接口 listMatters，列出未闭环事项的 M-短锚、标题、状态、无载体标记与在等事项，并把主按钮文案变为「确认归档（留债 N 件）」；加载失败静默降级，归档动作始终可点击，不新增后端接口、不阻断归档。
change_type: feature
created_at: 2026-12-28
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
capability_test: "n/a: 前端确认弹窗纯展示与点击透传，由 jsdom 组件测试直接验证渲染、失败降级、溢出截断与迟到响应隔离"
modules: [web]
tags: [matters, archive, soft-guidance]
intent:
  problem: "#2310（#2300 方向 3）：对话归档时提示可能只说「输入框将被禁用」，归档确认弹窗不展示板上残余未闭环 matter，导致 OPEN / WAITING_PARTNER / WAITING_OTTER 等待办随对话退出活跃面变成无人认领的留债。"
  expected_effect: "手动归档弹窗打开即列出残余未闭环 matter 供当场核对，给三选一处置建议；不阻断归档，无残余或查询失败时保持原交互。"
  verify_by:
    type: behavior_check
---

# 对话归档确认弹窗清板提示（#2310）

## 背景与缺口核实

- #2300 方向 1/2/4 已由 #2308（F20261223mtswp）落地（`matter_sweep` 无载体 OPEN 清单、僵尸件引导等）；方向 3「对话归档时清板提示」独立为 #2310。
- 代码核实：手动归档有两处入口（当前对话菜单、左侧列表右键非当前对话），均汇入 `web/src/pages/conversation/Modals.tsx` 的 `ArchiveModal` 确认弹窗 → `index.tsx` 的 `confirmArchive` → `PATCH /api/conversations/:id/archive`。
- 另有系统自动归档路径（微信/飞书外部应用解绑删号时 `app.ts` / `feishu-scan.ts` 调 `ManageConversation.archive`），不经确认弹窗。若把提示做成后端归档前发 invoke 唤醒 owner 獭，会唤醒已归档对话的执行链并干扰自动解绑清理，故不采用。

## 方案设计（软提示，不阻断归档）

1. `ArchiveModal` 挂载或 `cid` 变化时调用既有 `listMatters(cid)`（底层即右侧栏待办板已在用的 `GET /api/conversations/:id/matters`，服务端 `openOnly: true` 已只查存续态）。
2. 前端再按存续态四值（`OPEN` / `WAITING_OTTER` / `WAITING_PARTNER` / `DONE_PENDING_CONFIRM`）防御性过滤，排除终态（`CLOSED` / `SUPERSEDED` / `ABANDONED`）。
3. 有残余时渲染琥珀色提示块（`data-testid="archive-residual-matters"`）：
   - 汇总残余件数；逐条展示 `M-{id前8位}`（与 `register-matter.ts` 短锚格式一致）、状态中文标签、`无载体` 徽标（`carrierKind === null`）、标题（truncate + title 悬浮全文）、`waitingFor`（如有）。
   - 最多展开 8 条，超出显示「…另有 N 件未在此展开」，防止弹窗被超长待办撑爆（同 modal 既有高度约束纪律）。
   - 三选一处置指引文案：① 补定时任务/issue 载体；② 转为 issue 继续跟进；③ 明确标为不做（ABANDONED）。同时明确「也可以直接归档留债」。
   - 主按钮文案改为「确认归档（留债 N 件）」，点击仍直接调用原 `onConfirmArchive(cid)`。
4. 无残余、查询 reject 或响应未返回时，展示原「确认归档」按钮，交互与 base 完全一致；结果与 `cid` 绑定存储并配 `cancelled` 标志，切归档对象或卸载后迟到的响应不会串数据。

## 修法决策树与机制识别检查点

修法走 **① 在既有机制语义内修**：归档确认弹窗本就承担「归档前告知影响并让人拍板」的职责，只缺「板上残余待办」这一信息，补进既有弹窗即可，不新建清板流程。

机制识别七项检查：
- 新增配置字段/枚举/开关：否
- 新增状态生命周期：否（仅弹窗局部 React state，随弹窗关闭销毁）
- 新增定时任务/后台进程：否
- 新增信号类型/消息格式：否（只读消费既有 HTTP `MatterDTO`）
- 新增持久化存储：否（不写 matters 表、不加归档留债字段）
- 新增决策分支（结果被记住并在后续影响行为）：否（按钮点击决策由人当场作出，提示块存在与否不改变归档权限或后续状态机）
- 新增跨模块调用路径：否（复用已存在的 `GET /api/conversations/:id/matters` 只读端点与前端 `listMatters` 封装，零后端改动）

→ 未命中净新增机制，无需走④机制预算四问。

## R8.5 机制提案准入三问

1. **决策者变了么**：没变。归档是否执行仍 100% 由人点击「确认归档」决定；owner 獭的 matter 处置仍走原迁移单入口。本改动只降低「忘记核对残余待办」的信息成本。
2. **靠自觉还是靠守卫**：这里刻意**不设硬守卫**（搭档方向与 #2310 的 R8.5 讨论均以不阻断归档为前提）；残余枚举的准确性由既有服务端 `openOnly` SQL 机械保证，展示为软提示。
3. **深潜成本降了吗**：降。人在归档决策现场就能看到每件残余事项的短锚、标题、状态、等待内容与载体缺口，不必先去右侧待办 tab 手动盘点。

## 明确非目标

- 不在归档确认弹窗内直接执行 `transition_matter`（写路径不经 HTTP，强行加 HTTP 写接口会扩大改动面并绕过既有单入口语义）。
- 不在后端 `ManageConversation.archive` 内注入自动消息或唤醒 owner 獭（自动解绑归档与已归档会话静默语义不应被打破）。
- 不做硬闸拦截「有残余 matter 禁止归档」。

## 验证

- `web/src/pages/conversation/ArchiveModal.test.tsx`（5 用例）：
  - 有 2 件未闭环（含 1 件无载体、1 件有载体）：短锚/标题/状态/在等/无载体徽标数量断言；点「确认归档（留债 2 件）」仍触发 `onConfirmArchive`。
  - 10 件残余：只渲染 8 个 `<li>`，提示「另有 2 件未在此展开」。
  - 混入 `CLOSED` / `ABANDONED` 终态：不渲染留债块，按钮为「确认归档」且可点击。
  - `listMatters` reject：静默降级，「确认归档」仍可点击。
  - 切换 `cid` 后旧 `cid` 响应迟到：不串到新弹窗。
- 既有 `Modals.test.tsx` 18 用例无回归。
