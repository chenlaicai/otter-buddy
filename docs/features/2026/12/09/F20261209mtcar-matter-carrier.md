---
id: F20261209mtcar
title: matter 登记载体闸：三选一声明 + sweep 无载体点名——终结「无承载待办永久挂板」
summary: register_matter 登记新增载体声明（carrier_kind/carrier_ref）：OPEN 初始态强制三选一（定时任务/issue/搭档看板），WAITING_PARTNER 自动 stamp partner_board；transition_matter 加可选 carrier patch 作为祖父无载体件唯一补救通道；matter_sweep 对 carrierless OPEN >24h 从「提醒」升级为「点名要求当场三选一处置」；板上「+」登记回执自带 partner_board 载体（搭档注意力承载，体验不降级）。
doc_type: feature
change_type: feature
tags: [matter-loop, carrier, sweep, guard, board]
modules: [src/entities/matter/, src/usecases/matter/, src/frameworks/db/matter/, src/frameworks/db/schema.ts, src/interface-adapters/agent-runtime/tools/matter-tools.ts, src/interface-adapters/http/dto/matter-dto.ts, web/src/pages/conversation/MattersPanel.tsx, web/src/pages/conversation/hooks/useMatters.ts, web/src/api/client.ts, prompts/scheduled/未闭环扫描.md]
capability_test: "n/a: 行为断言由 vitest 用例承载（验收断言节逐条对应 tests/usecases/matter/register-carrier.test.ts、carrier-patch.test.ts、matter-sweep.test.ts 与工具层测试），证据链节列可复验命令"
created_at: 2026-12-09
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
intent:
  problem: "两件 OPEN matter（M-90f68314「观察一周 Steer 是否还被 sleep 卡」无定时任务承载、M-34111794「后续项包」五连后续无人无机制承载）被搭档当场点破「永久挂板残留污点」。根因：登记只记「有事」不记「靠什么触发」，matter_sweep 只提醒停滞不识别「登记时就无载体」。生产库核实（2026-12-09）：10 件 OPEN 全部 waiting_on=NULL（最老 2026-10-10 两件、2026-11-03 观察窗类一件），病灶只在 OPEN 态；WAITING_PARTNER 44 / WAITING_OTTER 5 均有固有载体不受影响。现场两例已由立案方当日处置完毕（SUPERSEDED by 定时任务 a15eb464 / ABANDONED 含显式理由），issue 完成条件②已达成。"
  expected_effect: "登记即声明载体（入口闸，机械拒绝无载体 OPEN 登记）；无载体存量债被 sweep 每日点名直至当场三选一处置（补载体/转 issue/放弃）；搭档从板上/list_matters 一眼看出「这件事靠谁/什么在何时触发」。决策者不变（闸只强制写明载体，取舍仍在人）。"
  verify_by:
    type: behavior_check
---

# matter 登记载体闸：三选一声明 + sweep 无载体点名

## 背景与边界

issue #2157：两件 OPEN matter 被搭档当场点破无承载（2026-12-09 15:41 判词「又沒定时任务承载，那这个待办就是永久挂在这」「根本就不知道是残留了什么问题，只变成待办板上永久的残留污点」）。根因：登记只记「有事」不记「靠什么触发」。

**边界**：只做「登记载体声明 + sweep 点名升级」；不动 matters 表大重构、不动 transition_matter 状态机语义（矩阵/守卫/宣告权不变，只加载体维度字段）、不动 yield/附件等无关代码。10 件祖父无载体 OPEN 不在本 PR 处置（跨对话隔离物理不可达），由 sweep 每日点名直至 owner/搭档三选一处置，清单列于 PR Notes。

## 改动内容

### 1. 载体模型（两列 TEXT，不落松散 JSON）

`matters` 表加 `carrier_kind` / `carrier_ref`（schema.ts 幂等 ALTER，同 closure_kind 先例模式；存量 NULL=无载体祖父债）。枚举 `MatterCarrierKind = 'scheduled_task' | 'issue' | 'partner_board'`：

- `scheduled_task`：定时任务承载（ref=任务 UUID 或 8 位短锚）——观察窗/到日回看类
- `issue`：正式 issue 承载（ref=#号）——有后续工作类，闭环由 issue 生命周期承载
- `partner_board`：搭档看板承载（ref=null）——WAITING_PARTNER 初始登记自动 stamp（搭档看板+sweep WP 24h 口径承载）；搭档手动登记（板上「+」）也落此载体（搭档注意力承载，stalled 口径仍盯）
- **「放弃」不是载体值**——是终态（ABANDONED）；第三选=不登记/当场放弃

写入规则：**只在两处写**——①登记时；②transition 可选 patch 显式补救。**所有状态迁移不自动改写**——carrier 语义=「登记来源/触发机制」，waiting_on 语义=「当前等谁」，两字段正交（重复表达必失同步）。

### 2. 登记闸（usecase 校验，机械）

`assertCarrier`（register-matter.ts，transition-matter.ts 复用同一函数）：OPEN 初始态 carrier_kind 必填，拒绝文案列三选一；scheduled_task/issue 必须携形态合法 ref（机械正则：UUID/短锚、#N）；partner_board 必须无 ref。WAITING_PARTNER 未传自动 stamp partner_board——**4 个既有调用点（yield 打标/夜审/工具/装配）零破坏**。

### 3. 补救通道（transition_matter 可选 patch）

祖父无载体件的唯一写通道。同态调用（to=当前态）携 carrier patch 跳过幂等短路直接走写路径——矩阵无自迁移条目，本分支跳过矩阵/触发者守卫（补救写非状态迁移，宣告权守卫不涉）；waitingOn 兜底存量（不触发认领/打回默认逻辑改写等待方）。partner_board patch 联动清空 ref。真迁移（OPEN→WAITING_OTTER 等）携 patch 走正常路径同样生效。

### 4. sweep 升级（carrierlessOpen 点名）

`carrierlessOpen` 确定性查询（state=OPEN AND carrier_kind IS NULL AND updated_at<=24h 阈）单列「无载体 OPEN 待处置」节，语义强于停滞「提醒」：措辞要求当场三选一处置（补载体/转 issue/放弃）。**保留「只提醒不处置」边界**——跨对话 transition 物理不可达，实际处置在人/owner（半机械+异体审，不假称托底）。扫描 prompt（prompts/scheduled/未闭环扫描.md）新增处置规范节 + 「连续 N 天无处置升级措辞呈搭档」防噪音条款。

### 5. 前端闭环（板上「+」不降级）

板上「+」链路核实：RegisterForm → `buildMatterRegisterBody` 合成 html-matter-action 回执 → 在场獭调 register_matter 工具落账（无 HTTP 写端点）。**选型：不加载体选择器，回执自带 `carrier_kind:"partner_board"`**——搭档点 + 场景手头不会有 taskId/issue 号（选择器是假选择）；搭档手动登记的事天然由搭档注意力承载（搭档看板=载体，stalled 口径仍盯）；不会出现「搭档点 + 报错让他去敲 CLI」。MattersPanel 加载体行显示（WAITING_PARTNER 态 badge 主显示「等搭档裁决」，carrier 作来源小字——不产生「旧载体误导」）。

## 机制判定（步骤 3 前置）：命中净新增机制

命中机制识别检查点：新增数据列（carrier_kind/carrier_ref）+ 新增拒绝守卫（登记闸）+ 新增扫描口径（carrierlessOpen）。**机制预算四问答案**：

1. **新数据流**：carrier 两列从登记写入到板上/工具/sweep 透出——价值=让「靠什么触发」从隐形变显性，深潜成本降（三问③）
2. **新守卫**：登记闸（OPEN 无载体拒）——预算成立：病灶在入口，sweep 提醒挡不住「登记时就无载体」（issue 根因节同判）；拒绝文案教三选一，不是裸拒
3. **新降级路径**：无（存量 NULL 语义明确=祖父债，sweep 点名兜底）
4. **必要性**：候选「仅 sweep 提醒升级不加登记闸」治标（新无载体件持续产生）；「自由文本 carrier」机器不可校验——均已在取舍段否决

## 机制准入三问（R8.5）

1. **决策者变了么：空（不变）**。登记闸只强制「写明载体」，三选一取舍仍由登记獭/owner/搭档决定；sweep 升级只把「无载体」显性化单列呈三省吾身，不自动迁移任何状态（「只提醒不处置」边界保留）
2. **靠自觉还是靠守卫**：机械——①OPEN 无载体登记拒绝（usecase 校验）；②ref 形态正则；③carrierlessOpen 确定性 SQL。半机械+异体审（如实标注）：①ref 真实性（任务/issue 真实存在）不可库内校验（issue 在 GitHub 侧；scheduled task 跨 repo 依赖过重）——板上 DTO 透出靠搭档戳破；②sweep「当场处置」是措辞+prompt 纪律，实际处置动作在人/owner；③origin 标记可伪造——OPEN+partner_board 无 origin 机械拒绝（收窄至「有意识伪造才可达」），板上透出可戳破
3. **深潜成本降了吗：降**。list_matters 输出 + 右栏 DTO/载体行直接显示「载体: scheduled_task:a15eb464…」；sweep 新节把无载体债单列点名

## 载体派生规则表

| 场景 | carrier 取值 | 理由 |
|---|---|---|
| 登记 OPEN（獭手动，路径 2） | scheduled_task/issue + 合法 ref（必填） | 入口闸 |
| 登记 OPEN（搭档板+ origin=partner-manual） | partner_board, ref=null | 搭档注意力承载；stalled 口径仍盯 |
| 登记 WAITING_PARTNER（路径 1/3） | 自动 stamp partner_board | 搭档看板+sweep WP 24h 口径承载 |
| OPEN→WAITING_PARTNER（呈搭档裁决） | 不改写（保留登记来源） | 「等搭档」由 waiting_on 呈现；WP 态主显示「等你裁决」+来源小字不误导；搭档裁决时可见「原本挂 issue#2157」 |
| OPEN→WAITING_OTTER（认领） | 不改写；不加 'otter' 枚举 | 认领獭是执行者不是触发载体；「谁在干」已由 owner_otter_id+waiting_on 表达 |
| WAITING_OTTER→OPEN（放弃认领） | 不改写 | 载体不因执行者变化消失；原载体失效走补救 patch |
| 任意态→终态（CLOSED/ABANDONED/SUPERSEDED） | 不改写 | 终态行保留登记载体作审计 |
| 补救 patch（transition 可选） | 显式改写 | 祖父件唯一写通道 |

## 设计取舍（被否替代）

1. **自由文本 carrier（「谁何时触发」散文）**——机器不可校验，「稍后」类假值无法拦截，违机械优先
2. **仅 sweep 升级不加登记闸**——挡不住入口，病灶在「登记时就无载体」
3. **transition 强制补 carrier**——过重，把补救通道堵死（补救应是可选项不是新闸）
4. **carrierRef 存在性校验**——issue 在 GitHub 侧无从库内校验；scheduled task 跨 repo 依赖过重。只做非空+形态，真实性列债①
5. **'放弃' 作为 carrier 枚举值**——放弃是终态不是载体
6. **「登记后 24h 内补上」宽限期备选（issue 原文附带）**——宽限期把病灶合法化 24h：「先登记后忘补」板上又出现无载体件，sweep 点名要等 24h 才触发，等于给永久挂板开了定时窗口；「先拒后补」把摩擦集中在登记当场，思想成本最低——且补救通道（transition patch）本就不限时，宽限期是重复机制

## 债（选定方向引入，如实写不写成收获）

1. **carrierRef 真实性不校验**：只机械校验非空+形态，不校验任务/issue 真实存在——假值可被填。兜底=板上 DTO/载体行透出+搭档戳破（半机械+异体审）
2. **登记摩擦增加**：路径 2 从 1 必填参数变 2 必填（title+carrier_kind，ref 随 kind 联动必填）——机制意图本身（提高无承载登记成本到必须想清楚谁触发）
3. **补救通道依赖 owner 活着**：祖父件补救要求 owner 獭回到对应对话执行；owner 死对话的只能靠搭档在 sweep 点名后板上处置
4. **origin 标记可被獭伪造**：回执 JSON 的 origin=partner-manual 标记存在且本 PR 启用（OPEN+partner_board 无 origin 机械拒绝——獭主动登记强制真载体），但标记本身可被獭显式伪造——收窄至「有意识伪造才可达」，板上载体行透出搭档可戳破（半机械+异体审）

## 验收断言（机械断言）

| 场景 | 操作 | 预期 |
|---|---|---|
| 无载体 OPEN 登记被拒 | register_matter(title, 无 carrier) | DomainError 文案含三选一（定时任务/issue/ABANDONED），无行落库 |
| 定时任务载体登记 | register_matter(carrier_kind=scheduled_task, carrier_ref=<UUID 或 8 位短锚>) | 登记成功，载体落库 |
| issue 载体登记 | register_matter(carrier_kind=issue, carrier_ref=#2157 或 2157) | 同上 |
| 形态非法被拒 | carrier_kind=scheduled_task + ref=not-a-task | DomainError「形态非法」 |
| partner_board 带 ref 被拒 | carrier_kind=partner_board + carrier_ref=#1 | DomainError「无引用对象」 |
| yield 打标路径零破坏 | yield(expects_partner_decision=true) | 自动登记 WAITING_PARTNER + carrier=partner_board（register-carrier.test.ts 锁定） |
| sweep 点名无载体 | matter_sweep(now=+25h) | carrierlessOpen 节命中 OPEN+NULL carrier+>24h 件；有载体件不出现；<24h 不出现；WAITING_PARTNER+NULL（老数据）不出现 |
| 存量补救 | transition_matter(to=OPEN 同态, carrier patch) | carrier 落库，sweep 不再点名；partner_board patch 联动清空 ref |
| ref 单传报错 | transition_matter(carrier_ref 无 carrier_kind) | DomainError「必须搭配 carrier_kind」 |
| 真迁移不破坏载体 | OPEN→WAITING_OTTER 未传 carrier | carrier 存量保留 |
| 同态 patch 写边界收窄 | to=OPEN 携 carrier patch + payload/resolution/closureKind/waitingOn/waitingFor/onBehalfOf 任一 | DomainError「同态补救只接受 carrier 两列」，全部不落库 |
| 两步绕宣告权不可能 | 同态预写 closureKind=fact 被拒后真迁 CLOSED | 预写未落库；decision 型 WAITING_PARTNER 直关仍被宣告权拒绝 |
| 清空载体被拒 | transition 携 carrierKind=null | DomainError「清空载体不是补救」 |
| origin 收窄 | register OPEN + partner_board 无 origin | DomainError「仅限搭档手动登记回执」；携 origin=partner-manual 过 |
| 截断不静默 | 201 件无载体 OPEN | 截到 200 且 truncated 标记真，输出提示「清单截断」 |
| 板上回执自带载体 | 点「+」登记 | 回执 JSON 含 `"carrier_kind":"partner_board"`（MattersPanel.test.tsx 锁定） |
| 载体行显示 | 打开待办板 | 有载体件显示「载体：定时任务 a15eb464 / issue #2157」；无载体件不渲染该行（透出即点名） |

## 证据链（Verification）

机器锚点（本 PR 变更，可点开复验）：
- `npx tsc --noEmit` 0 error（worktree，2026-12-09）
- 后端 matter 相关 151 用例全绿：`npx vitest run tests/usecases/matter tests/frameworks/db/matter tests/interface-adapters/agent-runtime/tools/matter-register-tool.test.ts tests/interface-adapters/agent-runtime/tools/matter-sweep-tool.test.ts tests/interface-adapters/agent-runtime/tools/matter-yield-registration.test.ts tests/interface-adapters/http/matter-controller.test.ts`（10 文件 151 用例）
- 后端全量 7595 绿 / 12 失败：11 项环境类（dist 未 build×5、playwright 浏览器缺失×5、isolation timeout×1——与 diff 无交集，失败文件 mahjong/game/memory-vec/durable 均不在变更清单），1 项 conversation-scope 系本 PR 波及已修复并复跑通过
- 前端 conversation 343 用例全绿（含 MattersPanel 12——回执 carrier_kind=partner_board + 载体行显示锁定）；全量 web 4 项失败系 OtterProfileCard/skills 翻页时序 flaky（单跑 36/36 绿，与 diff 无交集）
- 生产库只读核实（sqlite3 -readonly，2026-12-09）：OPEN 10 件全部 waiting_on=NULL；现场两例 M-90f68314=SUPERSEDED（resolution 锚定时任务 a15eb464，scheduled_tasks 表核实任务真实存在）、M-34111794=ABANDONED（含显式理由）——issue 完成条件②已由立案方达成，本 PR 仅回执确认不重复处置

agent 陈述（未复验标注）：无——全部经本 session 工具返回核实。

## 对抗审视处置

首轮（检视獭，2026-12-09 21:42）：1 严重 + 4 建议，大獭 21:49 五条裁决全采纳处置：

1. **严重·同态 patch 写边界未限定（已实证两步绕 L2 宣告权）**——修：同态补救白名单收窄（payload/resolution/closureKind/waitingOn/waitingFor/onBehalfOf 显式传入一律 DomainError 拒绝；carrierKind=null 显式传入拒「清空载体不是补救」）；patch 构造换 buildCarrierOnlyPatch 专用窄 patch（只写 carrier 两列+resolvedBy 审计+updatedAt，其余兜底存量）。测试锁定：6 个白名单字段逐一举证不落库；两步绕宣告权场景（预写 fact 被拒 → 真迁 CLOSED 仍被宣告权拒）钉死。
2. **origin 可区分未用（采纳更好方向）**——回执 origin=partner-manual 标记接入：OPEN+partner_board 无 origin 机械拒绝（獭主动登记强制 scheduled_task/issue），origin 参数进工具面与 usecase；文档「无法区分」改述为「标记存在、本 PR 启用」（债④收窄至「有意识伪造才可达」）。
3. **prompt 体积申报（采纳）**——PR body 补 B8 申报段（净增 1259B、理由、无等量出清原因）。
4. **24h 宽限未记录（采纳）**——取舍段第 6 条补被否理由（宽限期把病灶合法化 24h，补救通道本就不限时）。
5. **limit 200 静默截断（采纳轻量修）**——repo 两查询 LIMIT 取 limit+1 溢出探测；usecase 截断置 truncated 标记；工具输出「清单截断」提示。测试锁定：201 件截 200 标记真。

delta 复核待检视獭。
