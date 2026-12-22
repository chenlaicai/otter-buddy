---
id: F20261222mtred
title: 待办功能重新设计——人界面转对话区，面板降级只读透明窗口，登记幂等闸止废件
summary: 按搭档真实使用反馈重排待办系统定位：面板=獭工作台账的透明窗口（只读），搭档主界面=对话区（决策卡+日报段+超期重推）；L2 yield 重复登记加幂等闸。
doc_type: feature
change_type: feature
capability_test: "tests/usecases/scheduler/daily-health-check-prompt-discipline.test.ts"
created_at: '2026-12-22'
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
intent:
  problem: 面板作为搭档操作界面事实上失效（实证零按钮使用，20 件待办全部经对话区闭环），交互投入方向错误；L2 yield 重复登记无查重（tool-factory.ts registerMatterOnTaggedYield 每轮新 entry id 必新登记），产生 7 件废件污染台账。
  expected_effect: 同一事项重复 L2 yield 仅产生 1 条 matter（幂等提示返回）；搭档每日读日报即见全部 WAITING_PARTNER 事项与等待天数；等待超 3 天事项随日报自动重发决策卡；面板无任何交互按钮（批准/打回/否决/登记表单全部移除）且等待时长随独立时钟顺延。
  verify_by:
    type: behavior_check
  solution: 定位重排（面板降级只读透明窗口）+ 到达机制转对话区（日报段+超期重推）+ 登记幂等闸（mergeTarget 强键 + title 归一化弱键 + 人工出口）。
tags: [matter-loop, conversation-layout, ux, decision, idempotency]
modules:
  - web/src/pages/conversation/MattersPanel.tsx
  - src/usecases/matter/register-matter.ts
  - src/interface-adapters/agent-runtime/tools/tool-factory.ts
  - src/interface-adapters/agent-runtime/tools/matter-tools.ts
  - prompts/scheduled/daily-health-check.md
from: [F20261006mtlp, F20261006mlp2, F20261215yhint]
supersedes: []
---

# 待办功能重新设计：人界面转对话区，面板降级只读透明窗口

## 背景（意图锚，搭档原话）

> 「其实说实话，我基本都没点开代办过，我都是让你在对话区说给我听，所以从实践来看，我觉得这个代办更像是给你主用的，然后我是次用。所以从这个真实实践效果出发，你觉得要如何优化」（chen，2026-12-22 16:55）

> 「ok所以我觉得你可以重新思考设计下这个功能，当前pr可以关闭。然后你重新设计实现优化一下」（chen，2026-12-22 16:57）

**实证数据**（本对话 a23f0f4a，2026-12-22 扫描）：

- 全部 20 件历史待办中，已闭环事项 100% 经对话区闭环（搭档在对话/飞书回话 → 獭代执行关账），**面板按钮零使用**。
- **7 件重复登记废件**：同一等待事项被反复登记（「等待终审选择」类登记了 4 次），全部由獭事后手工标 SUPERSEDED 清理。
- 废件根因（file:line）：`registerMatterOnTaggedYield`（`src/interface-adapters/agent-runtime/tools/tool-factory.ts:406-445`）对每次 L2 yield 无条件 `RegisterMatter.execute`，`originMessageId` 取当轮 yield entry id——多轮对话对同一事项反复 yield（重新呈报/通报/追问后再次交棒）时 entry id 必不同，无任何查重；`src/usecases/matter/register-matter.ts:150-168` 直接新建记录，亦无查重。既有 `matter-sweep` 的漏登记兜底只做 anti-join（防漏），不防重。

**前置事件**：#2212（面板三态区分 + 独立时钟）已按搭档指令关闭（定位重排，commit ca1a5e08→cdcdb48cd 的修复不合入）；其「等待时长独立时钟」修复与「确认回执只关本件」语义在本方案 M4/M2 中重新落地。

## 需求结晶门（五问，C1–C3 经 16:55–16:57 对话确认，C4–C5 为方案者初稿呈搭档定稿时复核）

- **C1 这为谁解决什么问题**：搭档（獭的协作对象）——不打开面板也能及时知道「有什么事等我决定」；獭——工作台账不被废件污染、优先级判断不失真。
- **C2 现状怎么应付、代价是什么**：搭档靠獭临时想起来说——#2212 挂置 7 天才发现；面板按钮零使用；7 件废件靠獭事后手工去重。
- **C3 成功长什么样（可观察）**：搭档每天读一次日报即知全部欠账（事项 × 等几天 × 需要说什么）；超期决策卡自动浮出对话区；台账无重复件；面板打开能看懂獭在等什么。
- **C4 明确不做什么**：不动 matter 数据层/状态机/载体闸/迁移矩阵；不做面板交互增强；不做任何「替搭档决定」的机制（P0 负面清单零命中，见机制准入段）。
- **C5 最小可交付（第一刀）**：幂等闸（止废件）+ 日报「等你拍板」段（零操作到达）。超期重推、面板只读化为第二、三刀。

## 目标

- T1: 同一决策事项重复 L2 yield 不再产生重复 matter（幂等闸，机械校验）。
- T2: 搭档零操作在对话区（含飞书桥接）获得全部待决定清单（日报「等你拍板」段）。
- T3: 等待超 3 天的 WAITING_PARTNER L2 事项，其决策卡随日报自动重浮对话区。
- T4: 面板降级为只读透明窗口（移除全部交互按钮），獭侧工具链（list/transition/register/sweep）行为不变。
- T5: 被关闭的 #2212 中两个实质修复在新形态下重新落地：等待时长独立时钟、确认收尾「只关本件」语义（后者随面板按钮移除自然消失，由对话区代执行纪律承载）。

## 非目标

- 不重写 matter 状态机、载体闸（三选一）、迁移矩阵、闭环口径——运转良好（20 件台账全部正确闭环/关账）。
- 不改决策卡机制本身（speak 呈递 + otterCard.submit 授权 + merge_pr 机械校验链）。
- 不做飞书原生主动推送（桥接能力未查，留槽——见未决问题）。
- 不做「超期自动关闭/自动降级」等替搭档决定的机制。
- 不改 matter-sweep 的停滞扫描与漏登记兜底（保持原职责）。

## 未决问题

- 飞书桥接是否支持服务端主动推送卡片——未查证，本期不做；若后续确认支持，日报/超期重推可加飞书通道（新特性另行立项）。
- 面板移除「+」登记入口后，`register_matter` 工具的路径 2（partner_board 手动登记）无 UI 入口——本方案决策为「工具参数保留、标注 deprecated」；若审视认定保留造成混乱，备选是彻底移除该分支（呈审视检验）。

## 方案设计

### M1 登记幂等闸（核心，止废件）

**位置**：`src/usecases/matter/register-matter.ts`（usecase 层统一，所有准入路径受益）+ `src/interface-adapters/agent-runtime/tools/tool-factory.ts`（路径 1 调用点）。

**幂等键判定**（登记前查同对话非终态 matters，即 state ∈ OPEN / WAITING_OTTER / WAITING_PARTNER / DONE_PENDING_CONFIRM）：

1. **强键**：`mergeTarget` 均存在且 `number` 相同 → 同一 PR 终审事项，幂等跳过。
2. **弱键（无 mergeTarget 时）**：`title` 归一化（trim + 去内部连续空白 + 去标点）后精确相等 → 视为同一事项，幂等跳过。
3. 命中幂等时：**不新建**，返回既有 matter（短锚 + 提示「幂等跳过：已登记 M-xxx（等待中）；若确为新事项，请用 transition_matter 关闭旧件后显式重登」）——留人工出口，防误杀。

**实现要点**：`MatterRepository.findByConversation(conversationId, { openOnly: true })` 已存在（agent-invoker.ts:1876 在用），内存过滤即可，不新增 schema 字段、不加查询接口。

**测试判别力要求**（先红后绿）：重复 L2 yield 场景（同 PR 两次呈报）在旧代码上产出 2 条 matter（红），新代码产出 1 条 + 幂等提示（绿）。

### M2 日报「等你拍板」段（搭档零操作到达）

**位置**：`prompts/scheduled/daily-health-check.md`（现 11,064 B）。

**改动**：日报 prompt 新增固定段指令——日报獭每期必须：

1. 调 `list_matters` 读本对话 open matters（工具面已有）；
2. 渲染「等你拍板」段：每件 WAITING_PARTNER / DONE_PENDING_CONFIRM 事项一行——`<事项短描述> · 已等 N 天 · 需要你：<动作话术（如回复「2277合入」）>`，按等待时长降序；
3. 对等待 > 3 天的 L2 事项，额外重发决策卡（html-card + otterCard.submit，importance="high"）——**这同时就是 T3 超期重推**（不新增 sweep 规则、不加定时机制，日报本身每天到达 = 每天重推，机械化于 prompt 指令而非獭自觉）。

**预算**：日报模板现 11,064 B，新增段指令控制在 ~600 B 内，写后核对总量与既有纪律锁（`tests/capability/daily-health-check-prompt-discipline.test.ts` 同步扩展断言）。

### M3 面板降级只读透明窗口

**位置**：`web/src/pages/conversation/MattersPanel.tsx`（现 336 行，含按钮组/确认流/「+」登记表单）。

**移除**：WAITING_PARTNER 按钮组（批准/打回/否决，:79-88）、DONE_PENDING_CONFIRM 确认按钮组（:95-100）、「+」登记表单（路径 2 UI 入口）、html-matter-action 回执合成（:17 所述 onRouteToOtter 链路）。

**保留（只读）**：

- 状态徽章 / owner / 排序（WAITING_PARTNER 置顶）；
- **等待时长独立时钟**（#2212 的 236581f9f 修复重新落地：每分钟 tick + visibilitychange/focus 校正 + 完整清理——测试用例一并迁移：mock hook 零重渲染判别法，见被关闭 PR 的 2cd6f24be）；
- 近期闭环只读列表（可追溯）；
- 30s 轮询数据源（useMatters 不动）。

**新增只读元素**：每条 WAITING_PARTNER 事项附一行「到对话区说一句即可处理」提示（替代原按钮的操作引导，降低「面板能用但没人说」的歧义）。

### M4 工具面同步（matter-tools.ts）

- `register_matter` 描述更新：路径 2 标注「面板入口已移除（2026-12-22 定位重排），搭档登记走对话区让獭代登；partner_board 载体保留兼容既有回执处理，新登记强制 scheduled_task/issue 载体」。
- 其余工具（list/transition/sweep）描述不动。

### M5 确认收尾语义的去面板化承载

原 #2212 的「确认窗口写明只关本件、不授权续做」语义，在新形态下的承载：**SYSTEM.md 待办裁决纪律已有**（「识别不到明确锚点就不强行迁移」「代执行必须附搭档原话」）——本方案在其上补一条日报话术约定：日报「等你拍板」段每行只写本事项的动作话术，不写范围外授权暗示（模板约束进 M2 的 prompt 指令）。

## 影响范围

- **web 面板**：MattersPanel.tsx / MattersPanel.test.tsx 改写（移交互，保留展示+时钟）；RightPanel.tsx 的 tab 装载不变。
- **登记链路**：register-matter.ts（幂等闸）、tool-factory.ts（路径 1 幂等返回文案）、matter-tools.ts（描述更新）。
- **日报**：prompts/scheduled/daily-health-check.md（新增段指令）+ daily-health-check-prompt-discipline.test.ts（断言扩展）。
- **不受影响**：matter 数据层/schema、transition 矩阵、merge_pr 授权链、matter-sweep、signal 协议。

## 风险与约束

- **面板交互移除是破坏性 UI 变更**：html-matter-action 回执通道从 UI 消失。实证风险低（搭档零按钮使用），但 transition_matter 的 partner 专属迁移从此完全依赖对话区代执行（on_behalf_of='partner' + 原话）——该路径已是全部实际闭环的路径，非新增依赖。
- **幂等弱键误杀**：不同事项归一化后同 title（可能：两件同名「等待搭档裁决」泛化登记）——出口已留（幂等提示引导显式重登）；强键（mergeTarget.number）不受此影响。
- **日报变长**：新增段与重推卡增加日报长度——模板预算约束（M2 写后核对）+ 段落折叠呈递纪律（html-card 折叠态摘要行）。
- **prompt 指令遵循度**：日报獭可能漏渲染段——纪律锁测试扩展（断言 prompt 含段指令与话术模板）+ 首期真实日报人工抽验（次日 7:30）。

## 不兼容更新

- [Incompatible] 面板交互按钮与「+」登记入口移除：html-matter-action register/approve/reject/confirm 回执不再能从 UI 产生；对话区代执行路径保留全部迁移能力。
- [Incompatible] `register_matter` 的 partner_board 载体不再有 UI 入口（工具参数 deprecated 保留）。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| 人界面主通道 | 对话区（决策卡 + 日报段 + 超期重推） | 面板交互增强（#2212 路线） | 搭档实证零面板使用、全部闭环经对话区；#2212 已按搭档指令关闭 |
| 面板形态 | 只读透明窗口 | 删除面板 | 透明度价值保留（任何人打开能看懂獭在等什么）；删除损失可见性 |
| 超期重推 | 日报 prompt 指令（每天到达即每天重推 >3 天项） | sweep 新增提醒规则 + 獭按点名执行的纪律 | 更机械：prompt 指令确定性执行；不加新定时机制、不依赖獭自觉 |
| 幂等键 | mergeTarget.number 强键 + title 归一化弱键 + 人工出口 | 仅 originMessageId（现状，防不了重复） | originMessageId 每轮 yield 必不同，结构性防不了；mergeTarget.number 对 PR 终审事项唯一且稳定 |
| 路径 2（面板手动登记） | UI 入口移除、工具参数 deprecated 保留 | 彻底删除工具分支 | 向后兼容（既有回执处理代码不破）；UI 已无入口，实际不再产生新路径 2 登记 |
| 独立时钟 | 随 M3 重新落地（迁移测试） | 丢弃（随 #2212 关闭） | 真实 bug（搭档亲自反馈日期不顺延），修复经两轮检视判别力验证 |

## 机制预算四问（命中：M1 幂等闸=新增决策分支；M2=新增 prompt 指令段）

- **① 谁需要它**：搭档（到达保障——实证挂置 7 天才发现终审请求）；獭（台账判断不被 7 件废件污染）。
- **② 失败后果**：无幂等闸 → 废件持续累积 → 獭重复处理同一裁决、搭档看到混乱清单（可感知损害）；无日报段 → 搭档继续零感知挂置事项（可感知损害，已发生）。
- **③ 后续机制**：幂等键选错会吞掉真正的新事项——缓解：幂等跳过时显式提示 + 人工出口（关旧重登）；日报段让日报变长——缓解：模板预算 + 折叠呈递；重推每天重复——缓解：仅 >3 天事项触发，收敛于「搭档拍板即消失」。
- **④ 退役条件**：幂等闸——若对话区到达机制使单事项多轮 L2 yield 消失（呈递纪律改进后），幂等闸退化为纯防御，保留（防御性无退役信号）；日报段——搭档反馈信息过载时撤段或改折叠；重推——搭档拍板即自然消失，无残留。

## 机制提案准入三问（R8.5）

- **① 决策者变了么**：无。幂等闸只挡重复记录，不改任何决策归属；日报段/重推只改变「信息到达的时机与载体」，搭档的决定权、时机、方式全部不变。
- **② 靠自觉还是靠守卫**：幂等闸=代码级机械校验（usecase 查重，单测锁定）；日报段与重推=prompt 指令（日报獭按模板确定性渲染）+ 纪律锁测试断言扩展——prompt 遵循度为半机械（测试锁文本 + 异体审视抽验首期真实产出），不假称全自动。
- **③ 深潜成本降了吗**：降。搭档从「知道有面板且要记得点开」变为「读每天必到的日报即得全部欠账」，产物（台账）可下钻性不变（短锚/mergeTarget/机器证据链全保留）。

**P0 负面清单核对**：无「自动巡检替人盯」（日报段是搭档已有日报的扩展，非新增盯梢）；无「替人排优先级」（按等待时长排序是事实呈现，拍板权与顺序决定权全在搭档）；无「自动跳过/智能预审」。零命中。

**重对抗材料自检**：四问与三问已答且在本段留痕——可进治本/治标判断。

## 验证

1. **幂等闸先红后绿**：新单测（同 PR 双 yield、无 mergeTarget 同 title、不同 PR 同界面）旧代码红 / 新代码绿；`npm test`（tests 层）全绿。
2. **面板改写**：组件测试——交互按钮断言移除、只读展示断言保留、独立时钟用例迁移（含 mock hook 零重渲染判别用例，实测旧实现红）；web 902+ 全绿；tsc/eslint 干净。
3. **日报段**：prompt 纪律测试扩展绿（断言含「等你拍板」段指令、>3 天重推指令、话术模板约束）；首期真实日报（合入次日 7:30）人工抽验段内容与重推卡正确性。
4. **端到端**：测试对话中同一 PR 连续两轮 L2 yield → 台账仅 1 条 matter + 幂等回执提示。

## 改动范围

| 文件 | 操作 | 说明 |
|---|---|---|
| web/src/pages/conversation/MattersPanel.tsx | 改写 | 移交互按钮/确认流/登记表单；保留只读展示；独立时钟重新落地 |
| web/src/pages/conversation/MattersPanel.test.tsx | 改写 | 移按钮断言；迁移时钟判别用例；新增只读断言 |
| src/usecases/matter/register-matter.ts | 修改 | 幂等闸（查重 + 跳过 + 提示） |
| src/usecases/matter/register-matter.test.ts | 新增/修改 | 幂等闸单测（先红后绿） |
| src/interface-adapters/agent-runtime/tools/tool-factory.ts | 修改 | registerMatterOnTaggedYield 幂等返回文案 |
| src/interface-adapters/agent-runtime/tools/matter-tools.ts | 修改 | register_matter 描述更新（路径 2 deprecated） |
| prompts/scheduled/daily-health-check.md | 修改 | 「等你拍板」段 + >3 天重推指令 + 话术模板 |
| tests/capability/daily-health-check-prompt-discipline.test.ts | 修改 | 断言扩展（段指令存在性） |
