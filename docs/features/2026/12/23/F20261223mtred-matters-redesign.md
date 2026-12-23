---
id: F20261223mtred
title: 待办功能重新设计——人界面转对话区，面板降级只读透明窗口，待办不做 PR 关联机制
summary: 按搭档真实使用反馈重排待办系统定位：面板=獭工作台账的透明窗口（只读），搭档主界面=对话区（决策卡+日报段+超期重推）；L2 yield 重复登记加幂等闸。
doc_type: feature
change_type: feature
capability_test: "tests/usecases/scheduler/daily-health-check-prompt-discipline.test.ts"
created_at: '2026-12-23'
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
intent:
  problem: 面板作为搭档操作界面事实上失效（实证零按钮使用，20 件待办全部经对话区闭环），交互投入方向错误；L2 yield 重复登记无查重（tool-factory.ts registerMatterOnTaggedYield 每轮新 entry id 必新登记），产生 7 件废件污染台账。
  expected_effect: 同一事项重复 L2 yield 仅产生 1 条 matter（幂等提示返回）；搭档每日读日报即见全部 WAITING_PARTNER 事项与等待天数；等待超 3 天事项随日报自动重发决策卡；面板无任何交互按钮（批准/打回/否决/登记表单全部移除）且等待时长随独立时钟顺延。
  verify_by:
    type: behavior_check
  solution: 定位重排（面板降级只读透明窗口，搭档主界面=对话区）+ 到达机制转对话区（日报段+超期重推）+ 联合呈递双层（speak 决策卡回执议程 + yield 登记回执议程）+ 待办不做 PR 关联机制（四改：同 PR 等待检测/提醒/去重全拆，mergeTarget 仅登记元数据；历史：硬闸→三修软闸→四改拆除，演进见正文订正段）。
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
- **C4 明确不做什么**：不改 matter 状态机、载体闸、迁移矩阵、闭环口径；schema 仅新增 waiting_since 列（M2a，不动现有列语义）；不做面板交互增强；不做任何「替搭档决定」的机制（P0 负面清单零命中，见机制准入段）。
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

### M1 同 PR 单等待不变量：硬闸 + 獭显式处置（回应四轮发现 1：PR 号不能等同决定身份）

**位置**：`src/usecases/matter/register-matter.ts`（usecase 层，所有登记路径）。

**机械不变量**：同一 mergeTarget（repository+number 复合键）**同时最多一条非终态 matter**——登记时命中即拒绝（fail-closed），不自动取代、不猜语义。

**为什么从「自动取代」改回「拒绝」**（四轮发现 1 实证）：SUPERSEDED 无出边，自动取代一旦误判（同 PR 的两个不同 payload/所需决定）不可恢复；「同一决定 vs 不同决定」是语义判断，机械无法可靠判定（准入纪律：语义项不机械判定）——语义判断归獭：

- **同一决定的更新呈报**：獭先 transition 旧件 → SUPERSEDED（reason 写明「被新呈报取代」），再重新登记；
- **不同决定 / 旧件已有结论**：獭按实际结论显式终态化旧件后登记新件。

拒绝回执返回旧件短锚 + 上述两条路径指引（含 originMessageId 供核对 payload）。**废件结构性根除**：不变量由 usecase 层每次登记强制检查，同 PR 永远最多一条非终态等待，任何路径跳不过；獭跳过指引也登不进（闸每次都查）。

**异常可见兑底**：若同对话獭间并发产生双等待（登记事务互斥外的窗口），日报段按 waitingSince 升序同 PR 双条并列展示，异常对搭档可见（不静默）。

**原子性**：查重与新件 INSERT 包在同一 SQLite 事务（单写者串行；旧件终态化由獭先显式 transition，不属登记事务），专项测试锁定于 tests/usecases/matter/register-matter.test.ts。

**测试判别力要求**（先红后绿）：同 PR 两个不同 payload 的 L2 登记——旧代码第 2 条登入产生双等待（红）；新代码第 2 条被拒 + 回执含旧件锚点与两条路径指引（绿）；同 PR 同一决定先显式 SUPERSEDED 再登记 → 成功（正向路径）。

### M2 日报「等你决定」段：数据面先行（回应门控论点二：不在缺失的数据面上加 prompt 渲染）

**现状缺口（审思獭发现 3/4 实证）**：list_matters 只见本对话且有 50 件截断（matter-tools.ts:55-89）；matters 表无「本轮等待起点」字段——createdAt 是登记年龄、updatedAt 是最近任意更新，都不是等待起点。数据面不补，日报就是假的。

**2a 等待起点字段**：schema 迁移 `ALTER TABLE matters ADD COLUMN waiting_since TEXT`（复用 closure_kind 迁移模式，schema.ts:1045 先例）。**写入点全清单**（三轮发现 4）：① register-matter.ts 建行——initialState=WAITING_PARTNER（路径 1 主路径，register-matter.ts:32,56）时 waiting_since=now，OPEN → NULL（此路径不经 transition，漏写即主路径失效）；② transition-matter.ts——迁入 WAITING_PARTNER 时写入、重开时重置（transition 单一入口）；③ 实体与类型：entities/matter/ 实体字段、sqlite-matter-repository.ts INSERT/UPDATE 写集；④ DTO 链：api-contract、web client 类型、mappers（MattersPanel 时钟基准消费）。存量行 NULL，前端回退 createdAt。

**2b 跨对话全量查询与新工具**：repository 新方法 `findWaitingOnPartner()`（SQL 直查 state ∈ WAITING_PARTNER / DONE_PENDING_CONFIRM，绕开 per-conversation 边界与 50 件截断）+ 薄 usecase + **新只读工具 `list_partner_pending_matters`**（三轮发现 3：日报獭的调用入口）——注册于 tool-factory 工具装配（全部对话可用，只读）；**输出契约（四轮发现 2 补全，重发决策卡所需全字段）**：`[{ shortId, title, state, waitingSince, level, payload（原文，重放三层简报）, originMessageId（关联原 yield/回执）, mergeTarget: { host, repository, number, sourceRef } | null, conversationId, ownerOtterId }]`（按有效等待起点升序——等最久的在前）。**存量回退口径（五轮建议 1）**：waitingSince 为 NULL（M2a 迁移前登记的存量行）时输出回退 createdAt 并附 `waitingSinceFallback: true` 标注；排序与 >3 天超期判定均按 `COALESCE(waiting_since, created_at)` 同一口径，首日旧事项可计算 N 天。验证含「工具输出足以重放原决策卡（submit 参数/按钮/简报三层）」与「存量 NULL 行可计算等待时长且标注回退」断言。

**2c 日报 prompt**：新增「等你决定」段指令——基于 2b 输出渲染：每行 `<事项短描述> · 自 <waiting_since> 已等 N 天 · 需要你：<动作话术>`，按等待时长降序；对等待 > 3 天的 L2 事项额外重发决策卡（html-card + otterCard.submit，importance="high"）——**这同时就是 T3 超期重推**（每天到达即每天重推，机械化于 prompt 指令）。

**2d 预算策略（审思獭发现 5）**：日报模板实测 11,000 B 顶格余量 0。实现顺序：先量测精简置换空间（低价值段压缩/合并）；若精简后仍无法在预算内置入段指令，**不硬塞**——回报并触发方案修订（备选：独立「待办日报」与健康日报拆分，或提预算上限的独立决策）。写后核对总量与纪律锁（`tests/usecases/scheduler/daily-health-check-prompt-discipline.test.ts`）断言扩展。

### M3 面板降级只读透明窗口

**位置**：`web/src/pages/conversation/MattersPanel.tsx`（现 336 行）**与 `web/src/pages/conversation/hooks/useMatters.ts`**（审思獭发现 6：html-matter-action 回执的合成与发送链在该 hook 内，首版改动范围漏列）。

**移除**：WAITING_PARTNER 按钮组（批准/打回/否决，:79-88）、DONE_PENDING_CONFIRM 确认按钮组（:95-100）、「+」登记表单（路径 2 UI 入口）、CLOSED 列表的翻案按钮（写入口完整清单——审思獭发现 6）、useMatters 内上述按钮对应的回执合成与发送函数（死代码随功能删除，非保留路径）。

**测试新增与迁移**：#2212 的 matter-confirm-scope 场景（确认后不续做/不关别件）在 main 无原文件（#2212 已关闭）——按 M5.3 直接新增对话区代执行形态能力测试（行为验证不降级）；transition 链路的对等保障由 tests/usecases/matter/ 既有事务测试承载。

**保留（只读）**：

- 状态徽章 / owner / 排序（WAITING_PARTNER 置顶）；
- **等待时长独立时钟**（#2212 的 236581f9f 修复重新落地；测试用例一并迁移：mock hook 零重渲染判别法，见被关闭 PR 的 2cd6f24be）——时钟基准在 M2a 落地后切换为 waiting_since（无值时回退 createdAt）；
- 近期闭环只读列表（可追溯）；
- 数据轮询（useMatters 拉取部分保留，仅删合成/发送链）。

**新增只读元素**：每条 WAITING_PARTNER 事项附一行「到对话区说一句即可处理」提示。

### M4 工具面同步（matter-tools.ts）

- `register_matter` 描述更新：路径 2 标注「面板入口已移除（2026-12-22 定位重排），搭档登记走对话区让獭代登；partner_board 载体保留兼容既有回执处理，新登记强制 scheduled_task/issue 载体」。
- 其余工具（list/transition/sweep）描述不动。

### M5 确认收尾语义的全通道承载

原 #2212「确认窗口写明只关本件、不授权续做」语义，在新形态下的承载是**两条**：

1. **日报话术约束**（M2c 模板内）：每行只写本事项的动作话术，不写范围外授权暗示。
2. **身份提示文件纪律补一行**：「代执行确认只关被锚定的具体事项，不引申授权范围」（对话区普通确认通道的约束——审思獭发现 7）。**注入面清单（四轮发现 7 修正）**：`prompts/identity/BIG_OTTER.md` 待办裁决纪律段（:67，大獭）与 `prompts/identity/SMALL_OTTER.md`（:41，小獭）——两个身份文件各自补同一行。注意：这是身份 prompt 改动（高杠杆路径）——按爆炸半径调制如实归档：本方案已走 PR + 对抗审视 + 重对抗门，实现 PR 沿用同一审视门槛。
3. **行为验证不降级（四轮修正）**：`matter-confirm-scope.capability.test.ts` 仅存在于已关闭的 #2212（main 无此文件，无「删除」动作）——「确认后不续做/不关别件」场景直接新增为**对话区代执行形态的能力测试**（新文件 `tests/capability/matter-dialog-confirm-scope.capability.test.ts`，同场景断言：代执行确认只关被锚定事项、不关闭同对话其他事项、不产生范围外授权回执）。

## 实现要点（单 PR 全量交付，搭档 2026-12-22 指令「一个PR做完，不要分」）

> **三修：M1 语义再修正——硬闸改软闸（搭档 2026-12-23 设计裁定）**：搭档指出全局唯一硬拦误伤多角色场景（架构/UX/产品獭对同一 PR 各有决策点，合法并存），且「是否同一决定」机械不可判定（同 PR ≠ 同一决定，语义判断归獭的原则应贯彻到拦截层）。修正：①登记不再拒绝——`findSameTargetWaiting` + `sameTargetWaitingNotice` 知情提醒（旧件锚点 + 处置指引，獭自行判断是否重复呈报）；②库级唯一索引 `idx_matters_single_waiting_per_target` 拆除（迁移幂等 DROP 清存量）；③yield 提交前预检拦截删除；④`createWithSingleWaitingGuard` 事务守卫删除（无唯一性需求后事务无意义，回退普通 create）；⑤重复打扰的原始诉求在展示层解决——日报等待清单同 PR 分组标注「N 个决策点」，yield 登记回执自动附聚合议程（`buildPartnerDecisionAgenda`：跨对话全量等待事项，引导獭一并呈上，一次处理完所有决策点）；⑥BIG/SMALL_OTTER 增聚合呈递纪律行（SMALL 等量出清：锚定句精简 + 删导航句）。回归锚：register-single-waiting 7/7（并存合法+提醒完整+无截断遗漏）、register-invariant-regression 4/4（并发双成功+索引拆除+DPC 口径）、yield-agenda 4/4（议程内容/空态/截断/异常安全）、capability 软闸 2/2。**（已被四改取代——软闸链路已拆除，见下）**

> **四改：拆除 PR 关联机制——第一性原理返工（搭档 2026-12-23 10:31 裁定）**：搭档原话「我的意思是不要跟pr关联！不要老想各种闸、这闸那闸的，要从第一性原理出发思考和设计，不要老想着过度防御设计」——「同 PR 等待」整个问题域不成立：几只獭对同一 PR 各提各的待决策点，就是正常的两条独立待办，不需要任何检测/提醒/去重/分组机制；三修的软闸提醒仍是围绕 PR 关联的防御设计，本轮整体拆除：①`findSameTargetWaiting` + `sameTargetWaitingNotice` 删除（登记不检测/不提醒/不去重）；②matter-tools 工具描述 GOTCHA⑥ 改为「待办不做 PR 关联机制」；③`buildRegistrationExtras` 拆除，yield 登记回执只附聚合议程（`buildPartnerDecisionAgenda` 按「等待搭档」状态全量扫，与 mergeTarget 零依赖）；④面板同 PR 分组徽章删，排序回归「状态优先级 → 等待起点 → id」简单全序（比较器必须全序的教训保留）；⑤日报「共 N 个决策点」分组标注删（同一 PR 多条各自独立成行）；⑥mergeTarget 保留为登记元数据字段（证据锚点用途，不承载任何机制）。保留：聚合呈递双层（搭档 08:23 诉求「呈我时把挂在待办上的也一并呈我」）、M1/M2 拆闸、M3 面板只读化。回归锚：register-waiting-since 2/2（等待起点口径）、register-invariant-regression 4/4（并发并存+索引拆除+DPC 起点）、yield-agenda 4/4、capability 2/2（wire 断言）、面板 8/8（无徽章+排序确定性）。

> **首轮审视修复订正（2026-12-22，审思獭 COMMENTED review 6459791974，10 严重全部处置）**：
> 1. **M1 语义升级为全局唯一**：原实现 per-conversation 查重与库级约束不一致——同 PR 两条跨对话等待 = 搭档被重复打扰，统一为全局唯一（与部分唯一索引同口径）。原「查重+INSERT 同事务」的实现改为「查重走 merge_target 精确索引（无截断）+ 库级部分唯一索引兑底并发」——列表查询默认 LIMIT 50 会漏放截断区外的旧冲突（独立复现实证）；并发窗口由 `idx_matters_single_waiting_per_target`（非终态 + merge_target 表达式唯一）拦截，撞索引发同款 DomainError。
> 2. **M1 真实入口拦截**：registerMatterOnTaggedYield 原在 yield 提交后登记、异常吞成回执注记——重复 L2 交棒已发生而台账无新件。新增 `validateSingleWaitingPreflight` 在 yield 参数校验链提交前拦截（解析本轮 speak 的 PR 目标命中非终态旧件即拒），后置登记仅作兑底。
> 3. **M2a 修正**：WP → DONE_PENDING_CONFIRM 保留 waiting_since（等待搭档集合内部迁移；原实现清空导致现行事项被误当存量 fallback）。
> 4. **M2b 权限收窄**：list_partner_pending_matters 从 manifest small tools 与 fallback 名单移除——跨对话 payload/决策证据仅 big 型（与 matter_sweep 同口径）；超期判定改按经过时长直判（>72h 即标，原 floor 天数比较要满 4 天）；重发口径分级（PR 事项经 sourceRef 下钻重放原卡；非 PR 事项 payload 为摘要，据实复述不伪造按钮）。
> 5. **M5 capability 改造**：原用例直接调 usecase（不验行为）——重写为脚本驱动真对话形态（RecordingGateway 回放 + 真 orchestrator/工具执行环境，CI 可跑）：①确认只关锚定事项；②同 PR 等待软闸并存（现行形态，三修后；「重复拍板预检拦截」为二轮时的旧形态，已随软闸化退役）。另保留 LLM 采样用例（llmAvailable 才跑）验 prompt 纪律下模型真实行为。
> 6. 注释编号禁绝 39 处清零；web MatterDTO 补齐 mergeTarget（CI TS2353）；PR 标题改方案+实现。

- **M1 落点（已被三修/四改取代——现行实现见四改段）**：`register-matter.ts` 无任何同 PR 检测逻辑——登记写入普通 `create`，mergeTarget 仅作元数据；建行写 `waitingSince`（initialState=WAITING_PARTNER → now；OPEN → NULL）。
- **M2a 写链**：schema.ts 迁移（closure_kind 幂等模式）；transition-matter.ts `resolveWaitingSincePatch`（进 WAITING_PARTNER 写 now / 离开等待搭档态置 NULL / WP→DONE_PENDING_CONFIRM 保留本轮起点（订正段 3）/ 其他迁移保留）；sqlite 读写集 + 接口 Pick 同步（顺带修正接口缺 ownerOtterId 的既有漂移）。
- **M2b 工具**：`list_partner_pending_matters`（matter-partner-pending-tool.ts 独立文件——matter-tools.ts 行数上限；注册于 tool-factory matterRepo 块 + fallback 名单仅 big 型，订正段 4）；输出 COALESCE(waiting_since, created_at) 排序、NULL 行 `waitingSinceFallback=true` 标注、超期按经过时长直判（>72h 即标）⚠️ 标记、payload/originMessageId/mergeTarget.sourceRef 全字段。
- **M2c/d 日报**：daily-health-check.md 新增「等你决定」段（渲染话术/降序/分级重发口径：PR 事项经 sourceRef 下钻重放原卡、非 PR 事项据实复述不伪造按钮（订正段 4）/fallback 同口径/空态显式）；per-file budget_bytes 11000→11800（正文贴限 0 余量，override 理由即本方案 2d——lint 允许 per-file override；DB 字符口径余量 3233 充足）。
- **M3 面板**：MattersPanel.tsx 重写只读版（交互/表单/回执合成全删；独立时钟迁移；waiting_since 基准 NULL 回退 createdAt；「等你决定」条目附对话区处理引导）；useMatters.ts 删 act/register/回执构造（方案外顺带修正：interface transition Pick 补 ownerOtterId 既有漂移）；RightPanel/index 断开 onRouteToOtter 链；`data-testid="matters-panel"` 保留（既有契约）。
- **M4**：register_matter 描述更新（路径 2 deprecated + 软闸提醒指引⑥）。
- **M5**：BIG_OTTER.md/SMALL_OTTER.md 各补一行「代执行确认只关被锚定事项」——**等量出清**：删除面板按钮退役后的死纪律（html-matter-action 回执段，BIG 408B/SMALL 161B）；新增 `matter-dialog-confirm-scope.capability.test.ts` 脚本驱动真对话形态（真 orchestrator + RecordingGateway，确认只关被锚定事项/聚合呈递 wire 断言两用例 + LLM 采样用例分层；「预检拦截」旧用例已随软闸化退役）。
- **二轮 delta 修复（审思獭 delta 复核 2 严重）**：①预检 fail-closed——证据/冲突查询异常拒绝交棒（原 catch 放行会退回「先交棒、后置未入台账」老路），非 PR 呈递是唯一合法放行路径（yield-single-waiting-preflight.test.ts 5/5）；②`createWithSingleWaitingGuard` 事务化守卫插入——查重与写入同一同步事务，原子性不依赖唯一索引存在，存量重复行致索引创建失败时应用层并发闸仍成立；索引创建失败改显式 console.warn（退化不静默，提示清理重复行）。

### 验证证据

- 单测：register-single-waiting.test.ts 6/6（先红后绿判别：硬闸禁用时恰好 2 个拒绝用例红）；纪律锁 9/9（含等你决定段断言）。
- **审视修复回归（增量）**：register-invariant-regression.test.ts 5/5——LIMIT 50 截断绕闸（先红后绿）、并发双登记恰一成功一拒（先红后绿）、库级索引直插拦截（先红后绿）、WP→DPC 保留等待起点、WT→DPC 写起点；matter-partner-pending-tool.test.ts 6/6——超期 73h 标/71h 不标、fallback 标注、输出契约全字段、非 PR 复述口径、DPC 在清单、排序。
- capability：matter-dialog-confirm-scope 脚本驱动 2/2（真 orchestrator + RecordingGateway，LLM 采样用例无 LLM 配额时按设计 skip）。
- 全量：tsc 0 错；根 tests 8263+ pass（基线失败 hub-connector-external-mode/mcp-oauth 在 origin/main 同样红，与本地 Pixso 部署环境变量相关，本变更不触及）；eslint 0。
- **真启动验证（schema 迁移硬规则）**：`npm run smoke:boot` 通过——buildApp 全栈装配 + 全新库/存量库双形态（waiting_since 迁移幂等）。
- lint 链：prompt size（budget 11800 override 后 0 超预算）/ intent / capability ratchet / anchor 全过。
- db 迁移负向验收：本次变更**新增** schema 列（无既有契约破坏）；面板交互移除为 [Incompatible]（方案已声明，对话区代执行承载全部迁移能力——matter-dialog-confirm-scope 能力测试即其行为证据）。

## 影响范围

- **web 面板**：MattersPanel.tsx / MattersPanel.test.tsx 改写（移交互，保留展示+时钟）；RightPanel.tsx 的 tab 装载不变。
- **登记链路**：register-matter.ts（幂等闸）、tool-factory.ts（路径 1 幂等返回文案）、matter-tools.ts（描述更新）。
- **日报**：prompts/scheduled/daily-health-check.md（新增段指令）+ daily-health-check-prompt-discipline.test.ts（断言扩展）。
- **不受影响**：matter 状态机、transition 矩阵、merge_pr 授权链、matter-sweep、signal 协议。schema 有新增（waiting_since 列，见 M2a/C4 例外声明）。

## 风险与约束

- **面板交互移除是破坏性 UI 变更**：html-matter-action 回执通道从 UI 消失。实证风险低（搭档零按钮使用），但 transition_matter 的 partner 专属迁移从此完全依赖对话区代执行（on_behalf_of='partner' + 原话）——该路径已是全部实际闭环的路径，非新增依赖。
- **拒绝语义对齐搭档意图**：同 PR 双等待被硬闸拒后，若獭误判为不同决定而分别终态化——旧件留痕可追溯（终态 reason 必填），搭档在日报可见两条历史；无静默丢失。
- **title 弱键已删**：不存在弱键误杀面（三轮发现 2 残留清理）。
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
| 幂等键 | 同 PR 单等待不变量：登记拒绝 + 獭显式处置（不猜语义） | 自动取代（三版，SUPERSEDED 无出边不可恢复已删）；title 弱键（首版，已删）；仅 originMessageId（现状） | 同 PR ≠ 同一决定（四轮发现 1）；语义判断归獭，机械闸只保证不变量 |
| 无 mergeTarget 的 L2 | 不做幂等，留观察 | title 弱键兜底 | 误杀面大于收益；低频；獭写 title 纪律已有 |
| 等待起点数据 | waiting_since 字段（迁移）+ 跨对话全量查询 | 复用 createdAt/updatedAt 估算 | 两者都不是本轮等待起点（审思獭发现 4 实证）；估算是猜，不是事实 |
| 确认语义承载 | 日报话术 + 身份文件（BIG/SMALL_OTTER）纪律双通道 | 仅日报话术（首版） | 普通对话区确认无 prompt 载体（审思獭发现 7） |
| 路径 2（面板手动登记） | UI 入口移除、工具参数 deprecated 保留 | 彻底删除工具分支 | 向后兼容（既有回执处理代码不破）；UI 已无入口，实际不再产生新路径 2 登记 |
| 独立时钟 | 随 M3 重新落地（迁移测试） | 丢弃（随 #2212 关闭） | 真实 bug（搭档亲自反馈日期不顺延），修复经两轮检视判别力验证 |

## 机制预算四问（命中：M1 幂等闸=新增决策分支；M2=新增 prompt 指令段）

- **① 谁需要它**：搭档（到达保障——实证挂置 7 天才发现终审请求）；獭（台账判断不被 7 件废件污染）。
- **② 失败后果**：无幂等闸 → 废件持续累积 → 獭重复处理同一裁决、搭档看到混乱清单（可感知损害）；无日报段 → 搭档继续零感知挂置事项（可感知损害，已发生）。
- **③ 后续机制**：拒绝闸误伤（同一决定被迫多走一步 transition）——一次性 transition 成本换不变量确定性，可接受；日报预算硬塞——2d 明确不硬塞、触发方案修订的出口；重发卡字段不全——2b 契约已含 payload/originMessageId/mergeTarget.sourceRef 全字段；对话区确认话术失守——身份文件纪律 + 审视抽验。
- **④ 退役条件**：幂等闸——若对话区到达机制使单事项多轮 L2 yield 消失（呈递纪律改进后），幂等闸退化为纯防御，保留（防御性无退役信号）；日报段——搭档反馈信息过载时撤段或改折叠；重推——搭档拍板即自然消失，无残留。

## 机制提案准入三问（R8.5）

- **① 决策者变了么**：无。幂等闸只挡重复记录，不改任何决策归属；日报段/重推只改变「信息到达的时机与载体」，搭档的决定权、时机、方式全部不变。
- **② 靠自觉还是靠守卫**：幂等闸=代码级机械校验（usecase 查重，单测锁定）；日报段与重推=prompt 指令（日报獭按模板确定性渲染）+ 纪律锁测试断言扩展——prompt 遵循度为半机械（测试锁文本 + 异体审视抽验首期真实产出），不假称全自动。
- **③ 深潜成本降了吗**：降。搭档从「知道有面板且要记得点开」变为「读每天必到的日报即得全部欠账」，产物（台账）可下钻性不变（短锚/mergeTarget/机器证据链全保留）。

**P0 负面清单核对**：无「自动巡检替人盯」（日报段是搭档已有日报的扩展，非新增盯梢）；无「替人排优先级」（按等待时长排序是事实呈现，拍板权与顺序决定权全在搭档）；无「自动跳过/智能预审」。零命中。

**重对抗门回应（对首轮门控「疑似治标」三论点的逐条处置）**：

1. 「决策身份简化为 PR 号/标题」→ M1 三迭代：取代语义（三版）→ **同 PR 单等待不变量硬闸**（四版）：登记拒绝 + 獭显式处置，语义判断不进机械闸；
2. 「数据面不存在时加 prompt 渲染」→ M2 重做为数据面先行（waiting_since 迁移 + 跨对话全量查询），prompt 只渲染既有事实；
3. 「写入口移除不完整」→ M3 补 useMatters 合成链删除、翻案按钮、确认场景能力测试新增安排（行为验证不降级，见 M5.3），改动范围表同步。

门控复判请求：请按修订版重新给出治本/治标结论。

## 验证

1. **单等待不变量先红后绿**：单测——同 PR 两个不同 payload 登记 → 第 2 条被拒 + 回执含旧件锚点与路径指引；同 PR 同一决定先显式 SUPERSEDED 再登记 → 成功；跨仓同号复合键不碰撞；旧代码红 / 新代码绿；事务原子性专项测试（tests/usecases/matter/register-matter.test.ts 内，SQLite 事务）；`npm test` 全绿。
2. **waiting_since 迁移**：进态写入/重开重置单测；存量行 NULL 回退策略（前端回退 createdAt——与 M3 时钟回退一致）。
3. **跨对话查询**：repository 新方法单测（绕开 per-conversation 边界的实证断言）。
4. **面板改写**：组件测试——交互按钮断言移除、翻案按钮断言移除、只读展示断言保留、独立时钟用例迁移（含 mock hook 零重渲染判别用例，实测旧实现红）；web 全量绿；tsc/eslint 干净；matter-confirm-scope 改写记录（新文件 matter-dialog-confirm-scope 同场景绿）。
5. **日报段**：prompt 纪律测试扩展绿（断言含「等你决定」段指令、>3 天重推指令、话术模板约束——路径 tests/usecases/scheduler/daily-health-check-prompt-discipline.test.ts）；预算量测报告（2d 出口未触发时附精简置换说明）；首期真实日报人工抽验。
6. **端到端**：测试对话同一 PR 打回→修订→再呈报 → 旧件 SUPERSEDED、搭档清单仅新请求一条。

## 改动范围

| 文件 | 操作 | 说明 |
|---|---|---|
| web/src/pages/conversation/MattersPanel.tsx | 改写 | 移交互按钮/确认流/登记表单；保留只读展示；独立时钟重新落地 |
| web/src/pages/conversation/MattersPanel.test.tsx | 改写 | 移按钮断言；迁移时钟判别用例；新增只读断言 |
| web/src/pages/conversation/hooks/useMatters.ts | 修改 | 回执合成/发送链删除（审思獭发现 6），拉取保留 |
| src/frameworks/db/schema.ts | 修改 | waiting_since 列迁移（schema.ts:1045 先例模式） |
| src/entities/matter/matter-transitions.ts | 修改 | WAITING_PARTNER 进态写 waiting_since、重开重置 |
| src/usecases/matter/register-matter.ts | 修改 | 同 PR 单等待不变量硬闸（拒绝+指引）+ 建行写 waiting_since + 事务原子化 |
| src/usecases/matter/register-matter.test.ts | 新增/修改 | 不变量单测（先红后绿）+ 原子性测试 |
| src/entities/matter/matter-transitions.ts | 修改 | 迁移矩阵注记（WAITING_PARTNER 进态带 waiting_since） |
| src/usecases/matter/transition-matter.ts | 修改 | 执行层写 waiting_since（进态写入/重开重置） |
| src/frameworks/db/matter/sqlite-matter-repository.ts | 修改 | findWaitingOnPartner 全量查询 + waiting_since 读写集 |
| src/entities/matter/*.ts | 修改 | 实体 waiting_since 字段与类型 |
| src/interface-adapters/agent-runtime/tools/tool-factory.ts | 修改 | registerMatterOnTaggedYield 拒绝回执文案 + 新工具 list_partner_pending_matters 注册 |
| src/interface-adapters/agent-runtime/tools/matter-tools.ts | 修改 | register_matter 描述更新（路径 2 deprecated） |
| prompts/scheduled/daily-health-check.md | 修改 | 「等你决定」段 + >3 天重推指令 + 话术模板（预算策略见 2d） |
| tests/usecases/scheduler/daily-health-check-prompt-discipline.test.ts | 修改 | 断言扩展（段指令存在性） |
| prompts/identity/BIG_OTTER.md + SMALL_OTTER.md | 修改 | 待办裁决纪律各补一行（真实注入面，四轮发现 7 修正） |
| tests/capability/matter-dialog-confirm-scope.capability.test.ts | 新增 | 代执行确认只关被锚定事项、不关别件、无范围外授权回执（场景源自 #2212 matter-confirm-scope，main 无原文件，无删除动作） |
| api-contract / web client 类型 / mappers | 修改 | MatterDTO 增加 waiting_since（面板时钟基准消费） |
