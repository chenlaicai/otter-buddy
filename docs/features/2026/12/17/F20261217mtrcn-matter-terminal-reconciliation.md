---
id: F20261217mtrcn
title: Matter 终态对账：校验会话归属，合入取证与裁决分离
summary: 修复 Matter 状态迁移的会话归属检查；用结构化 PR 关联和既有每日 sweep 查明终态，原对话的 owner 或搭档按既有权限逐件处理。
change_type: bugfix
tags: [matters, reconciliation, authorization]
created_at: 2026-12-17
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
causal_links: [F20261201mtfcd, F20261210mtcar]
modules:
  - src/entities/conversation/html-card-markdown.ts
  - src/usecases/matter/transition-matter.ts
  - src/usecases/matter/register-matter.ts
  - src/usecases/matter/matter-sweep.ts
  - src/usecases/matter/merge-target.ts
  - src/frameworks/db/schema.ts
  - src/frameworks/github/gh-pull-request-evidence.ts
  - src/frameworks/db/matter/sqlite-matter-repository.ts
  - src/interface-adapters/agent-runtime/tools/tool-factory.ts
  - web/src/lib/remark-html-card-index.ts
  - web/src/lib/html-card.ts
  - prompts/scheduled/未闭环扫描.md
  - .pi/skills/post-merge-cleanup/SKILL.md
intent:
  problem: >-
    PR 已 MERGED 的 matter 仍挂 WAITING_PARTNER（#1493×4、#1754、#1930、#529 实锤 9 条，最长 1260h），
    另有等待方错配 4 条与 N/A 混号；存量死账散在多个历史对话，跨对话守卫使工具层无法直接清账；
    每日扫描反复报同一批死账（issue #2128）。
  expected_effect: >-
    成功行为：①所有迁移入口按可信会话上下文校验归属，跨会话写入拒绝；②存量死账逐件回原对话按既有权限
    闭环/迁移/保留，不批量盲关；③终态对账组合闭环——merge_pr 成功即时只读提示 + post-merge-cleanup 增
    Matter 处置步骤 + 每日 sweep 兜底点名，2026-12-20 复扫断言「关联 state=MERGED 且仍 WAITING_PARTNER
    计数 >0（含部署后新增）= 问题还在」，覆盖分母与未知单列；④外仓/混号/无权限/等待方错配走人工核验，
    不伪装已核对。约束：不自动关账、不跨会话代签、裁决权留搭档。非目标：不改产物归档语义、
    不授权本方案直接清账或上线。对话锚：a9260c50-cef6-412e-a0b4-282287a13103。
  verify_by:
    type: behavior_check
---

## 背景

意图锚（大獭，2026-12-16 18:40，当前对话）：「机器只在 matter_sweep（或新的对账入口）装配机器证据点名」；「内容超出 PR 范围的（如 M-8592c8ff 还挂着『或先处理 e2e』）必须逐件人工过目——不批量盲关。裁决权留搭档。」Issue #2128 原文：「存量死账按 fact 口径闭环或迁移；机制上增加终态对账后新增量为 0。搭档拍板。」

案发现场以 `gh issue view 2128` 为准：healing `73ea8828` 记录 9 条历史残留、另有 4 条等待方错配；这不是今日完整清单。本次只读抽查 `matters` 的 `state`/`waiting_for`，确认原对话仍 active 的四条 #1493（M-8592c8ff、M-ebc00ee7、M-006e5c36、M-f705b97c）和一条 #1754（M-986b235f）；`gh pr view --repo chenlaicai/otter-buddy` 复核终态。尤其 M-8592c8ff 有 e2e 选项，关联不等于整个事项已完成。#1930/#529 保留在历史复查清单，不把历史快照当现状。

## 目标

- T1：所有迁移入口在 usecase 用可信会话上下文校验归属，既有 actor 与状态机权限不变。
- T2：一次性逐件清点存量；已合入且仍挂起的合入事项走合法闭环或迁移，真实裁决不丢失。
- T3：同一套确定性对账覆盖新登记、工具合入和 GitHub 直接合入；明确每笔待处置证据、原会话和负责人，验证新死账不沉积。
- T4：外仓、混号、查无权限与等待方错配各走明确的人工核验或纠正路径，不能伪装成已核对。

## 非目标

不自动关账、不默认搭档决策、不跨会话代签、不改通用产物归档语义、不批量扫写、不用 PR 状态当 issue 状态；本文不授权清账、上线或关闭 issue。

## 未决问题

- 全量盘点之后才能确定归档/原 owner 不在场、无可信关联、调查受限各有几笔；本方案不宣称九笔已复核。
- 若原对话确实无法正常进入，或缺少合法签署人，先列为阻塞交大獭核实。恢复会话或追加面向搭档、带本人授权的管理入口均须另案确认；没有合法路线的条目保持可见且不能算清零。
- Issue 的全量判据不等于「已确认无未完成裁决的死账」子集。若有合入后仍真实待裁且原条目必须保留关联，原判据仍 >0，不能自行缩口径；由搭档决定保留未达标，或审批明确的语义迁移/修订验收。
- 并发对账：开放 PR #2225（F20261215ypari，撰写时 OPEN）正改 `tool-factory.ts`、`schema.ts` 与 yield 链，与本方案的登记绑定（`registerMatterOnTaggedYield` 路径）和存储扩展物理重叠；未发现它引用 #2128 或同一死账问题，语义不冲突。实现前必须在其合入后的基线重基，并复核 `registerMatterOnTaggedYield` 的绑定时机语义未被并发改动破坏。
- 卡片回执真伪的机械标记是系统级既有缺口：浏览器 `useCardBridge` 构造回执后复用普通消息发送管线，DB 没有「宿主合成/真实点击」标记，影响所有卡片回执消费方，先于本 PR 存在。本 PR 仅允许 owner/搭档人工验真后补绑，系统保证引用一致性。机械标记需要 API+DB+web 三端契约变更，须单独立项，超出本 PR 已批准范围，不写成已托底。

## 方案设计

### A. 先修归属校验，再开放清账

基线 `dd36d47c5`：`src/interface-adapters/agent-runtime/tools/matter-tools.ts:29–51,185–200` 的 ID 解析与适配层并未统一覆盖归属；`src/usecases/matter/transition-matter.ts:247–289` 在迁移时不接收当前会话约束。给 `TransitionMatterInput` 增加必填 `conversationId`；从服务端调用上下文传入，禁止成为工具自由参数，也禁止从目标记录反取会话填入。usecase 读取目标后在暴露详情、生成补丁或写入前断言会话一致；缺失、未知、越界统一不返回目标信息。盘点生产调用点以及独立的 UI 裁决写入口：每个都使用服务端校验的会话和现有真实 actor，不新增豁免。保留短锚同会话唯一解析；保留现有 actor、迁移矩阵、闭环机器证据、载体约束。`on_behalf_of` 不是从对账项生成授权。此闸门单独验过才进入 B/C。

### B. 唯一对账主路径：扩展现有每日 matter_sweep，输出证据，不迁移

- **绑定**：在携 L2 合入授权的登记路径，由服务端消费同消息/卡片中固定 `otterCard.submit` 字面量的合入提示；只有唯一明确目标且用途为合入时自动绑定。词法识别不是结构化证明，识别不到时登记回执必须显式标未绑定并给出回执补绑方法。卡片只交数字且无可信仓库上下文时留空，不能从运行目录补默认。普通 decision、叙述或 issue 载体不推断。混合事项允许保留「确认有关」的关联，但不标为可事实关账。
- **数据与写路径**：Matter 增加可空的结构化 `merge_target`（schema 新增可空 JSON 列，原子存 `{host, repository, number, sourceRef}`，`sourceRef` 是合入卡/原始证据锚、必填；建议同时记录 GitHub canonical repo ID 并与 URL 复核，防重命名或同号混淆）。写入口只有两个，均走既有 usecase 单一写口，不新增裸 repo/SQL 更新：①**登记绑定**——`RegisterMatterInput` 增可选 `mergeTarget` 字段（`register-matter.ts:20-44` DTO + `assertRegisterInput` 校验，`:139-162` 单写 `repo.create`），仅 L2 打标 yield 的服务端登记路径在「合入授权固定字面量提示唯一且可识别」时传入；②**同会话补证**——`TransitionMatterInput` 增 `mergeTarget` patch 字段，沿用同态载体补救的白名单先例（`transition-matter.ts:189-218`：放行列从 carrier 两列扩为 carrier+merge_target，`payload/resolution/closureKind/waitingOn/waitingFor/onBehalfOf` 仍显式拒绝，防「预写字段+真迁移」两步绕过），且必须经 A 的会话归属断言、由有权 actor 携带证据锚。消费侧 `matter_sweep` 与诊断视图只读。不同于 `carrier_kind/ref`（F20261209mtcar / F20261210mtcar）：后者回答事项挂在哪，不回答哪个 PR 履行义务。没有强证据不补标，不因 N/A 把旧关联清空；终态事项禁止同态补证，非终态补证不改原闭环留痕，所有迁移同时校验关联快照以防并发覆写。负向测试：跨会话补证拒绝、缺 `sourceRef` 拒绝、host/repo 形态非法拒绝、patch 夹带禁列拒绝、与 `closureKind` 同写拒绝。
- **识别优先级**：结构化合入目标 > 原对话明确发出的 canonical `/pull/<n>` 且人工复核角色 > 裸 `#n` 仅供人工开查。`/issues/<n>` 是 issue；语义不明、多目标、跨仓不一致一律待核。外仓只有在允许访问的 GitHub 主机/仓库并取得规范 PR 证据后才进入查询；拒绝任意外部 URL/凭据传递。查询用显式仓库和 PR 类型，核对返回身份、`state`、`mergedAt`、`mergeCommit`；404 / 无权限 / 限流 / 超时分别返回未知或待重试，不能当不存在、closed 或 merged。`CLOSED` 未合入只报人工分流，不能算履行。
- **分页读取端口**：对账需完整枚举 `WAITING_PARTNER` 全集，现有 `stalledOpen` 不适用（只查停滞三态、`ORDER BY updated_at ASC LIMIT ?` 无游标，`sqlite-matter-repository.ts:181-206`）。新增只读仓储方法：键集分页 `WHERE state='WAITING_PARTNER' AND (updated_at, id) > (?, ?) ORDER BY updated_at ASC, id ASC`，批大小可配（缺省 100），返回本页行 + 是否还有下一页；sweep 用例按 id 去重累积，统计覆盖分母、已扫页数、断点游标。扫描中发生的修改只使行后移重扫（重复按 id 去重），不漏未改行；翻页中被合法关闭的行自然出集，属正确消失。断点/失败时输出已扫覆盖与续扫游标，人工复跑可全量重扫（幂等只读）；游标不持久化到库。测试：>20 条跨页、同 `updated_at` 并列靠 id 定序、翻页中关闭不重复不遗漏、中途失败按游标续扫与全量重扫结果等价。
- **覆盖与降噪**：每日 7:30 既有 `matter_sweep` 输出中加一段；首次启用/12-20 验收可手动启动同一条只读路径。对全部 `WAITING_PARTNER`（不限超龄、对话活跃度、L2 文案），经上述键集分页完整枚举；按唯一仓库/PR 批内去重取证，一 PR 可列多个独立 Matter。保留 `DONE_PENDING_CONFIRM` 作为诊断旁路，不混入主计数；错配单列。网络超时/配额断点必须显示覆盖分母、已确认、未知和未扫页，不静默跳过。每行含短锚、原对话定位、当前等待动作、核验状态、合入时点/commit/URL、下一步有权者；报告按目标聚合，重复未处置仍保留计数和行级链接。不另存终态副本或“已处理”标记；下次按台账实时状态消失。该逻辑读数据和外部证据，不含状态写接口。
- **闭环路由（「新增量为 0」的机制保证）**：对账引擎只读不变，但证据产生后有三条确定的处置路由，不依赖「操作者记得回原对话」：①**merge_pr 即时提示**——`merge_pr` 合入执行与审计落痕成功之后（`tool-factory.ts` merge_pr execute 段，合入调用 `:1644` 附近），工具返回附「Matter 处置提示」段：复用合入成功后统一取得的一次 `{repo, prNumber, mergedAt, mergeCommit}` 终态证据（`gh pr merge` stdout 不含这些字段，因此新增一次同步 `gh pr view`，不按 Matter 逐条查询），只读查询 `merge_target` 命中该 PR 的 matter——本对话的列出短锚、当前状态、有权处置者；其他对话的仅作证据列出并点名原对话，不代处置。本提示是纯输出，不含状态写、不自动关账。②**post-merge-cleanup 增 Matter 处置步骤**（插在「关闭源头 issue」之后、「更新产物状态」之前，`.pi/skills/post-merge-cleanup/SKILL.md` 步骤 6/7 之间）：对本对话 `merge_target` 命中已合 PR 的每条 matter，owner 核实无残余义务后按 F20261201mtfcd 既有 fact 路径闭环；有残余义务呈搭档；无法合法处置的保留挂账并进入清理报告未决段——不静默跳过。③**每日 sweep 兜底**：覆盖 GitHub 直接合入、漏绑与工具外路径，次日报告点名未处置残留。三条合起来：工具合入当天在收尾流程被点名处置，外部合入最迟次日被 sweep 点名，每条都有明确有权者与原对话定位；闭环覆盖由 12-20 复扫断言检验。
- **时间口径**：工具合入当天经 merge_pr 提示 + post-merge-cleanup 步骤处置；外部合入与漏项最迟次日 sweep 点名；不保证合入与迁移原子。人为处置未完成时仍计残留并明确暴露；当班人工未处理、漏绑或外部 API 不可用时不得声称零复发。不接 webhook；merge_pr 提示新增一次同步终态查询并在返还成功前等待，查询失败不逆转已成功的合入，明确降级给 sweep。

### C. 存量清理与错配：原处执行，一笔一证

1. 先生成 dry-run 清单，保留 9 条/4 条历史事件登记、当前全集和逐件处置结果。选原对话复看绑定、裁决内容、owner 与最新版状态；禁止用脚本直接更新 DB、套用完整 ID 绕过校验、引用外部文本作为授权。若条件改变，重新取证；对账快照不是写入令牌。
2. **纯事实且可合法闭环**：原 owner 在原对话核实没有未完成选项和额外义务，对已明确事实型或已经明确裁决可按事实关的事项使用 F20261201mtfcd 的既有路径。`resolution` 留仓库/PR URL、合入 SHA、证据时间和范围；需要补 fact 标记时只允许明确授权或原事项事实性质得到逐件确认后声明，并留依据，不按标题批量补标。底层文本证据校验不是 GitHub 凭证，事实来源以本轮取证为准。
3. **裁决项/多义务/旧 owner 不可达**：在原对话由搭档按既有裁决入口处理，或保留真实待办。若裁决含后续义务，搭档可批准在原对话先登记接手项、载体和负责人，再依既有迁移矩阵处理原项（按合法 `SUPERSEDED` 出边，若无则走合法的裁决/确认路径）；两条互链、复跑不重复建账。不能伪称原 owner 执行，不能为了指标摘掉关联。
4. **等待方错配两种**：字段值违反状态语义可确定性点名（含 WAITING_PARTNER 却填 `otter:*`）；字段填 partner、正文却疑似等獭，由人核对到底仍缺真实裁决、还是执行已经授权。只改文本/`waiting_on` 会保留错状态，不做。若应由獭执行，在原对话由现有权限主体走状态矩阵允许的迁移（必要时由搭档按第 3 步拆/迁），校验 `WAITING_OTTER` 配具名可达负责人和明确 `waiting_for`，不假设有 WAITING_PARTNER→WAITING_OTTER 直边。已真实等待搭档则保留。

## 影响范围

迁移 usecase 与调用方、L2 合入事项登记与 repo 持久化、`matter_sweep` / 每日扫描输出、merge_pr 成功返回尾部附段、post-merge-cleanup skill 步骤、原对话收尾。现有 L1、一般 L2、merge_pr 授权闸/合入执行/审计语义、`list_matters` 对话隔离不放宽；不改变产物生命周期。

## 风险与约束

最大风险是把「PR 已合入」误当「已作出裁决」，其次是漏绑定/网络故障造成虚假清零。缓解：读写隔离、未知不计通过、逐件授权和证据严核。发布先守卫、后只读运行、最后人工处置；先观察覆盖率再常驻。关闭对账输出即可退回旧日报，保留安全校验和可空关联数据；错误人工处置由原对话按现有获准翻案或纠正路径处理，不倒库。所有真实数据操作留给后续审批和执行。

## 不兼容更新

[Incompatible] 内部 `TransitionMatterInput` 的 `conversationId` 变为必填；漏传或跨会话写入以前可能通过，现在拒绝。对工具用户无新增自由参数。存储为向后兼容的可空扩展；回退应先关闭读取新字段的对账功能，不删记录。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
| --- | --- | --- | --- |
| 对账入口 | 组合闭环：merge_pr 成功即时只读提示 + post-merge-cleanup 处置步骤 + 每日 sweep 兜底，支持同路径手动复证 | 只做每日 sweep（无即时路由）；只做 merge_pr 后置；linked_resource 日巡归档扩展 | 单一日 sweep 无落点保证「新增量为 0」（合入到处置空窗最长一天）；merge 后置只覆盖自家工具，但提供零时延路由；sweep 覆盖外部合入与历史件。三者互补，引擎全程只读。 |
| 存量写权限 | 原对话使用既有 actor 规则 | 跨对话管理工具/迁移 SQL；自动关 | 统一守卫和原始裁决可复查，代价是部分历史件需要人工恢复路线；否决把紧急清账变成永久跨会话写面。 |
| 关联 | 明确仓库/类型/证据，旧数据逐笔复证 | 文本正则抓裸号；借用 issue 载体 | 提高身份确定性并保留未知，代价是补证工作和一次 schema 扩展。 |
| 人工队列 | 显示全部未知及未处置，按 PR 聚合 | 只报新命中，或设“已读就跳过” | 聚合减少重复阅读但不隐藏未解除风险；没有独立确认状态与额外 cron。 |

### 机制预算四问

- ① 谁需要：搭档需要看板只挂真实待裁决；owner 需要可证实的交付终态和原对话入口；值班大獭需要知道哪笔漏绑/未扫。
- ② 失败后果：错误推荐闭环可能丢裁决，漏报让旧账继续打扰；程序失败只可降级为未知，保留台账。
- ③ 后续机制：关联可能绑定错仓、源证据失效、合入后人工仍未处置；用强身份、覆盖计数、逐笔复证纠正；不创造独立的“已处理”状态。
- ④ 退役条件：若统一受信交付源已能覆盖工具内外合入、遗留与未知，并经同一验收证明不再靠每日查询，可停 sweep 的 GitHub 查询；保留归属守卫及必要审计证据。

### 准入三问与负面清单

- ① 决策者变更：无；owner 的现有事实闭环、搭档裁决和风险接受权不动。
- ② 机械/自觉：会话等值、目标身份、分页覆盖与读写隔离机械验证；事项是否只关于该交付、后续动作是否还存在，属半机械+异体审及现场裁决。
- ③ 深潜成本：一行从异常落到原事项、真实 PR/SHA、原证据和下一位有权者，并说明不可判原因。
P0：不以自动巡检替人裁决或盯风险、不做智能预审或跳过同类项。方案初审与 delta 已收敛；搭档于 2026-12-16 21:01 通过决策卡批准进入实现，代码 PR 的异体对抗审视由大獭另行组织。

## 验证

- 守卫：同会话短锚/完整 ID 成功，跨会话短锚/完整 ID、缺少或伪造会话全部无写入；验证正常 owner/fact、搭档决策与 UI 链不退化。
- 证据：同号不同 repo、真实外仓、issue URL、歧义、404/权限/限流、CLOSED 未合入、MERGED 但无完整证据；测试多 Matter 同 PR、外部合入、初次扫漏页重试和失败覆盖统计。`matter_sweep` 运行两次无写入，不重复建项。
- 写路径：`RegisterMatter`/`TransitionMatter` 的 `mergeTarget` 字段正反向用例（脚本接线/双选卡绑定、人工回执定位补绑（buildCardReplyBody+SendEntry 实际管线）、自动登记使用回执拒绝、原卡不可词法识别仍可人工补绑、html-card/play 混合卡序正负、外层源码展示不计、波浪线真卡计入、缺 sourceRef/形态非法/跨会话/普通讨论/展示区脚本文本/非 speak/多目标/提交编号矛盾/夹带禁列/与 closureKind 同写全部拒绝）；终态补证与并发旧快照覆写拒绝，关联补证保留并发载体；键集分页四类场景（跨页、同时间戳、翻页中关闭、失败续扫等价性）。
- 闭环路由：`merge_pr` 成功返回含「Matter 处置提示」段（本对话命中/跨对话仅列证据/无命中三态），失败或拒绝路径不出现该段；提示段本身不产生任何 matter 状态写。post-merge-cleanup 新步骤为行为检查：skill 文本含该步骤，处置不了的事项进清理报告未决段不静默跳过。
- 人工样本：抽查 M-8592c8ff 的 e2e 不被自动结案、真实待搭档未变、字段错配与语义错配分别点名；逐笔核对原事项、授权、接手载体与结果。
- **2026-12-20 前**按 issue 的取反断言完整复扫：`state=WAITING_PARTNER` 且确认为关联 `state=MERGED` 的计数 >0（含部署后新增），仍有问题；分别列历史/新增、已核验真正需要裁决、未解析/未扫覆盖。若未知未消除，结论为证据不足，不报通过；待办仍可见与「死账为零」不等价。部署后首轮及后续至少一次成功日报比对新增积压。人工清账或变更验收口径由搭档决定，证据交 regression-verify 回查。

## 改动范围

| 文件/模块 | 操作 | 说明 |
| --- | --- | --- |
| `src/usecases/matter/transition-matter.ts`、`src/interface-adapters/agent-runtime/tools/matter-tools.ts`、迁移相关 UI 入口与测试 | 修改 | 可信会话上下文与负向回归；`mergeTarget` patch 白名单扩展。 |
| `src/usecases/matter/register-matter.ts`、`src/frameworks/db/schema.ts`、`src/frameworks/db/matter/sqlite-matter-repository.ts` | 修改 | `mergeTarget` 登记 DTO 与校验、可空 JSON 列、键集分页只读端口；既有字段不改义。 |
| `src/interface-adapters/agent-runtime/tools/tool-factory.ts` | 修改 | L2 登记绑定结构化目标；merge_pr 成功返回附 Matter 处置提示段。 |
| `src/usecases/matter/matter-sweep.ts`、`prompts/scheduled/未闭环扫描.md`、GitHub 只读适配器与测试 | 修改 | 证据分流、覆盖统计和输出；不含迁移路径。 |
| `.pi/skills/post-merge-cleanup/SKILL.md` | 修改 | 新增 Matter 处置步骤（关 issue 后、产物状态前）。 |
| 本文 | 新增 | 审定方案 + 实现落点、红绿证据、验收断言与剩余风险；随代码同 PR 提交。 |

## 实现记录（2026-12-16）

### 实际落点

- **A 归属闸**：`TransitionMatterInput.conversationId` 必填；usecase 读取后、幂等/补证/写 patch 前校验目标归属。不存在、缺会话和跨会话统一 `not_found`，不返回目标标题或状态。工具只传服务端 `ctx.conversationId`，没有新增自由会话参数；UI 仍走 `sendMessage` → owner → 同一工具，无第二写口。
- **结构化关联**：`matters.merge_target` 为可空 JSON；实体、DTO、SQLite create/transition 全链贯通。自动绑定的 `sourceRef` 必须指向同会话真实 speak，且正文只有唯一 canonical PR，并含唯一固定 `otterCard.submit` 字面量（契约 script 或 button onclick），summary 与 `data.pr` 同号且允许附加 data 字段；合法双选的非合入选项不干扰，注释、字符串和展示区文本不算提交。事后人工补绑可用同会话 html-card-reply 用户回执定位，按与浏览器共享的 Markdown AST 算法对 html-card/html-card-play 联合编号，回查原 speak、真实 code 节点、canonical PR 与 pr；源码展示不计，波浪线真卡计入，原卡表达式不可词法识别也可补证。回执不能走 RegisterMatter 自动绑定，只能 owner/搭档人工核对点击真伪后显式 transition_matter；系统只校验引用一致性，不声称证明亲手点击。显式清空不是补证。
- **两个写口**：L2 yield 仅在最后一条呈递发言含唯一完整 PR URL、同条卡片含唯一可识别的固定合入字面量且 source entry 可回查时自动绑定；无法识别时仍在原会话登记，但 yield 回执显式标 `merge_target=未绑定`，说明人工核对回执后，用 html-card-reply 条目 ID 走 transition_matter 补证，sweep 继续点名。`TransitionMatter` 只许 owner/搭档对非终态事项同态补证，carrier+merge_target 之外禁列不变，禁与 `closureKind` 同写；SQL 只更新显式提交列，补证不改原 `resolvedBy/closedAt`，所有迁移以状态+关联快照做乐观锁。
- **全集对账**：`waitingPartnerPage` 以 `(updated_at,id)` 键集分页，默认 100、上限 500；sweep 按 id 去重、同 PR 复用取证，输出本次覆盖分母/页数/起始与续扫游标。只有从零游标读到表尾才置 `fullCoverage=true`；续扫尾段即使 complete 也不得清零。失败条目不计入已分流覆盖分母。MERGED 必须有 URL 身份、mergedAt 与 mergeCommit；OPEN、CLOSED 未合入、未知和未绑定分流。传输/限流中断退回当前页首游标，续扫合并与全量重扫等价；对账两次运行零写。
- **三层路由**：`merge_pr` 成功附本对话短锚/有权者与跨对话原会话提示；`post-merge-cleanup` 新步骤 7 位于关 issue 与产物状态之间，复用步骤 2 的 URL/mergedAt/mergeCommit，list_matters 截断必须复扫且未决入报告；每日 prompt 强制消费终态段，未知、未扫页和非全集尾段不得报清零。
- **并发**：开工 fetch 后 main 与分支基线均为 `dd36d47c5`，PR 2225 仍 OPEN，按大獭 21:02 派工预案不重基；PR 描述保留物理重叠与后续重基预案。

### 实现取舍与引入成本

- `sourceRef` 采用 `entries.id`，而不是不可回查的 URL 字符串或裸 PR 号。成本是 MatterRepository 增加一个最小 entry 只读端口；换来伪造、跨会话和错配证据的机械拒绝。
- 合入绑定只消费最后一条 source speak，避免跨多条发言拼出「唯一目标」。成本是分散在多条消息里的合法呈递可能留空，进入人工补证/每日扫描；不以便利换错误关联。
- 当前 `gh pr merge` stdout 不含 mergedAt/mergeCommit。成功路径因此增加**一次统一 `gh pr view`**取得终态，再把同一份证据用于全部 Matter 命中；提示段没有逐条 GitHub 查询。若该查询失败，合入仍算成功并明确交给 sweep，不伪造 SHA 或把工具返回改成合入失败。
- 同态 merge_target 补证要求原 owner 或搭档；carrier-only 既有行为不变。补证不能借 `onBehalfOf` 绕过同态禁列。
- 未另建终态副本、已读标记、自动迁移或 webhook。成本是人工处置仍可能滞留；这是保留裁决权的明确代价，不写成机制收益。

### 代码审视修订（2026-12-16）

首轮代码审视的 S1–S7 均判定「修复让系统更好」，接受并在本 PR 修复；S8 是独立复核回执与 CI 闭环项，不伪造通过：

| 发现 | 处置与回读判据 |
|---|---|
| S1 补证覆写留痕、并发丢关联 | 终态禁止同态写；非终态补证保留 resolvedBy/closedAt；repo 条件更新同时比较 merge_target 快照。并发同态/真迁移回归均须 conflict 且新关联不变。 |
| S2 尾段假清零、分母多计 | 结果增加 fullCoverage/startedAfter；工具明确标「续扫尾段完整（非全集）」，日报清零只认 fullCoverage。失败条目在成功分流后才计入 seen。 |
| S3 证据来源与用途不足 | entryType 必须为 speak；同一正文唯一 canonical PR 与真实 button 的固定合入提交一致，summary 与 data.pr 同号；自动登记与人工补证共用解析器。 |
| S4 清理缺证据、截断假无 | 步骤 2 取 url/mergedAt/mergeCommit/number；list_matters 多取一条探测截断，截断禁止报无关联并须提高 limit 复扫。 |
| S5 网络契约矛盾 | 设计段改为如实声明一次同步 gh pr view，与实现段及 Risks 一致；失败只降级提示，不逆转合入。 |
| S6 prompt 增量未申报 | 压缩重复口径并加入 fullCoverage；相对基线由净增 1745B 变为净减 868B，lint:prompt-size 通过。 |
| S7 本地证据误列机器锚点 | PR 把本地测试/生产副本统一标为实现者陈述、未由检视者独立复跑；本轮红绿原始输出另存日志并在处置评论附摘要，不再冒充机器锚点。 |
| S8 检视闭环未绿 | 本修复推送后交原检视者 delta；通过回执覆盖新 head 后重跑 CI，不在作者侧自审放行。 |

第二轮 delta 的 D1–D4 同样接受并修复；附带建议恢复 headRefName 取证：

| 发现 | 处置与回读判据 |
|---|---|
| D1 关联补证覆写并发载体 | 同态 patch 只含显式提交的 carrier 或 merge_target 列，SQLite 按 patch 动态生成 SET；并发载体先提交后，旧快照补证成功且新载体保持不变。 |
| D2 词法脚本误判与双选漏绑 | 当时先修 button onclick 双选；后续五条裁决发现这与契约 script 口径不一致，已由下节最终方案取代。 |
| D3 证据层标签不命中守卫 | PR 正文使用守卫原词「agent 陈述（未复验）」，实时正文本地运行 check-pr-evidence 通过后再推送。 |
| D4 交付身份分叉 | 中段曾统一回 F20261216mtrcn；最终合入日闸要求顺延 F20261217mtrcn，以本节末尾定稿记录为准。 |
| 建议：清理分支来源 | gh pr view 恢复 headRefName，与终态证据一次取回，供步骤 3–5 确定性定位分支。 |

最终 D2 五条验收口径及实现：

| 口径 | 最终实现 |
|---|---|
| 契约声明形态必须可识别 | 契约 script 内固定 API 字面量与 button onclick 都识别；data.pr 必须是字面量且允许附加字段，不做通用 JS 分析。 |
| 不静默 | 未识别的合入决策卡仍登记，yield 工具回执显式 merge_target=未绑定，并列出人工核真伪→get_message→回执条目 ID→transition_matter 的补绑方法；sweep 未绑定分流不变。 |
| 补绑路径真实存在 | sourceRef 接受 html-card-reply 用户回执作人工定位；校验同会话、回执 pr/合入摘要、card 指向的原 speak 与卡序号、canonical PR 身份。原卡表达式不可词法识别也能补绑；点击真伪由人核验。 |
| 测试 | 脚本接线按钮与 data 附加字段正例、展示区脚本文本反例、未绑定回执提示、自动登记使用回执拒绝、实际消息管线人工补绑正例及编号错配/伪造引用/原卡缺失/跨会话/混合卡序负例。 |
| 文档措辞 | 自动绑定只称固定字面量提示/词法识别，不称结构化证明；回执只作人工补绑定位，不称系统证明真实点击。 |

D2a/D2b 最终处置：

| 发现 | 最终边界 |
|---|---|
| D2a 回执真伪不能机械判定 | RegisterMatter 自动登记使用回执明确拒绝；仅 TransitionMatter 的 owner/搭档人工补绑可用回执定位。正例通过 buildCardReplyBody + SendEntry.sendUserEntry + SqliteEntryRepository 生成实际管线回执，不直接种普通 user 条目；工具指引与未决问题记录系统级既有缺口，机械标记另立项。 |
| D2b 浏览器/服务端卡序不一致 | 新增实体层共享 Markdown AST 模块，浏览器 remarkHtmlCardIndex、web html-card 工具和后端 sourceRef 定位共用同一遍历；只数真实 code 节点，html-card/play 共享文档序号，外层源码展示不计，反引号/波浪线及容器嵌套一致。被引用序号必须落在 html-card；源码展示偏移、混合 play、错号、伪造与跨会话负例拒绝。 |

合入定稿记录：代码 head `87b4bc353` 已通过独立 delta（0 严重/0 建议）且同 head CI 成功。实际合入日被定稿编号日期闸 fail-closed 拦截后，仅将 PR 标题、特性文档路径与 frontmatter 三处顺延为 `F20261217mtrcn`；不改写历史、不改代码，新文档 head 仍须独立 delta 与 CI。

并发重基记录：#2225 合入 main `740020373` 后，本分支九个提交重基到该基线。`publishYieldPresentation` 唯一冲突合并为 `externalRestricted || replyToYield` 时跳过副作用，普通终结交棒仍向 `finalizeYieldSideEffects` 传 `origin.speakEntryId`；因此 replyToYield 回复工作不登记，普通 committed yield 使用 committedCtx 的原会话/invoke 和原 speak 绑定。新增提交后 context 前移回归，matter 仍落原会话且 sourceRef 不变。新旧 yield/双模式/多交棒/committed dispatch 专项 123/123，后端全量 8010 PASS、14 skip，web 894/894；重基后的最终 head 仍需独立 delta 与 CI。

### 受影响特性文档 intent 审计

派工提到六件受影响档案，但审定正文未列 ID；按实际行为面审计以下六件，不扩大回写范围：

| 档案 | 本次职责关联 | 处置 |
|---|---|---|
| F20260922pmgd | merge_pr 授权与成功回执 | frontmatter 原缺 intent，走 `.doc-fix` 补 `behavior_check`；从 intent 豁免清单移除并将 EXEMPT_MAX 256→255；正文快照不改 |
| F20261210ymode | L2 yield 登记链 | 已有 `behavior_check`，语义仍成立，不回写 |
| F20261201mtfcd | fact 闭环与同态补证边界 | `static_only` 与实际运行时验证不符，走 `.doc-fix` 订正为 `behavior_check` |
| F20261210mtcar | carrier 同态窄补丁与每日 sweep | 已有 `behavior_check`，不回写 |
| F20261027hfup | 每日扫描输出消费 | 已有 `behavior_check`，不回写 |
| F20260917cltc | post-merge-cleanup 触发与报告 | 已有 `behavior_check`，不回写 |

## Acceptance Test

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 跨会话完整 UUID | `npx vitest run tests/usecases/matter/conversation-scope.test.ts` | 同会话正常迁移；跨会话/缺会话/同态读取均 not_found，DB 原态不变 |
| merge_target 证据与窄补丁 | `npx vitest run tests/usecases/matter/merge-target.test.ts` | 契约脚本/双选卡绑定；自动登记使用回执拒绝；人工回执定位补绑（含原卡不可词法识别与 html-card/play 混合卡序）；伪造、跨会话、展示区文本、编号矛盾、禁列、清空与终态补证全拒；并发旧快照不覆写新关联、载体或闭环留痕 |
| 键集分页与可空迁移 | `npx vitest run tests/frameworks/db/matter/matter-terminal-repository.test.ts` | 25 条跨 3 页无重复遗漏；同刻按 id 定序；翻页关闭自然出集；幂等 ALTER 保数据/PK/读写 |
| 终态与失败续扫 | `npx vitest run tests/usecases/matter/terminal-sweep.test.ts` | 五态分流；MERGED 缺证据为未知；失败项不多计分母；续扫标非全集，空尾段也不能清零；两次扫描零写 |
| L2 自动绑定 | `npx vitest run tests/interface-adapters/agent-runtime/tools/matter-yield-registration.test.ts` | 唯一 URL+合入卡绑定；多目标/纯数字留空且 Matter 登记不受影响 |
| merge_pr 三态提示 | `npx vitest run tests/interface-adapters/agent-runtime/tools/merge-pr-tool.test.ts` | 本对话/跨对话/无命中按权限展示，拒绝路径无成功提示，提示零迁移 |
| 收尾与日报强制消费 | `npx vitest run tests/lint/matter-terminal-routing.test.ts` | 清理步骤具备完整合入证据和截断复扫要求；prompt 对 MERGED/未知/未扫页/非全集尾段有强制输出条件 |
| 相关回归 | 同一命令组合 matter 域、DB、GitHub adapter、yield、sweep、merge_pr、UI DTO | 17 文件 265/265 PASS；`npm run lint` 与 `npx tsc --noEmit` 均 exit 0 |
| 真启动 | `cd <worktree> && bash scripts/alpha.sh start` | 生产 DB 副本完成 schema/bootstrap，监听成功且无 SqliteError；验证后 `alpha.sh stop` |

## 失败用例证据（bugfix）

### 修复前红灯

`npx vitest run tests/usecases/matter/conversation-scope.test.ts --disable-console-intercept`：5 个用例 4 失败。关键输出：

- 跨会话完整 UUID：`Error: 跨会话迁移意外成功`；目标被迁到 CLOSED。
- 跨会话同态幂等：promise resolved 并返回其他会话 Matter 详情。
- 缺可信会话：成功关闭，返回 `conversationId: conv-owner` 与完整 resolution。
- 工具完整 UUID：`result.isError` 为 undefined，跨会话写入发生。

B 机制测试先行亦红：merge_target 7 个用例全败，终态对账 3 个用例全败，证明不是先实现后补镜像断言。

### 修复后对照（实现者本地记录，未由检视者独立复跑）

- 同一归属套件：5/5 PASS。
- 相关回归：17 文件 265/265 PASS；包括原 fact 闭环 33、状态机 51、merge_pr 63、yield handoff 21，未以修改设计断言掩盖回归。
- `npm run lint`：0 error；`npx tsc --noEmit --pretty false`：exit 0。
- `npm run build`：后端/connector/前端打包通过；worktree 依赖目录链接仅属本地验证环境，不进 git。
- 全量 `npm test`：615 文件 PASS、1 文件 skip；7912 用例 PASS、13 用例 skip。首轮 5 个失败均为 dist 未构建的明确前置错误，build 后原命令全部转绿。
- 生产副本真启动：SQLite 只读事务 + APFS clone 保住主文件/WAL 一致性，副本启动前 `quick_check=ok`、Matter=1302、merge_target 列=0；`cd <worktree> && bash scripts/alpha.sh start --quick` 后 PID 42404 在 3184 健康监听，启动后 merge_target 列=1、idx_matters_terminal_page=1、Matter=1302、quick_check=ok，日志无 SqliteError/fatal。`alpha.sh stop` 后 status=none。
- Golden Gate：仓库策略 disabled，未执行；CI 结果待 PR 创建后回读，不提前写成通过。
- 代码审视修订红绿：修复前新增回归 37 项中 7 项失败（S1 三项、S2 两项、S3/S4 各一项），原始输出存 `2226-review-red.log`；修复后同四套件 37/37，通过扩大到 15 文件 254/254（`2226-review-green.log`）。最终全量 615 文件 PASS、1 skip，7918 用例 PASS、13 skip；build 与 lint 通过（`2226-review-full.log`）。这些是附日志的实现者本地记录，未由检视者独立复跑。
- prompt 增量出清：`prompts/scheduled/未闭环扫描.md` 从基线 5091B 降为 4223B，净减 868B；加入 fullCoverage 语义后 `lint:prompt-size` 仍通过。
- 第二轮 delta 红绿：新增反向用例先得到 5 failed/24 passed（载体覆写、双选登记与 yield、纯 script 误接受、headRefName 漏取，`2226-delta2-red.log`）；修复后同三套件 29/29，相关 16 文件 259/259（`2226-delta2-green.log`）。最终全量 7921 PASS、13 skip，build/lint 通过（`2226-delta2-full.log`）。仍属实现者本地记录，未由检视者独立复跑。
- D2 五条裁决红绿：契约脚本/回执补绑用例先得到 10 failed/21 passed（`2226-delta3-red.log`）；修复后同两套件 32/32，相关 16 文件 264/264（`2226-delta3-green.log`）。标准 `npm test` 在高并发下出现一个既有文档门 5s timeout（该套件单独 58/58）；显式 `--testTimeout=15000` 的全量最终 615 文件 PASS、1 skip，7926 PASS、13 skip（`2226-delta3-full-timeout15.log`）。浏览器缺失补齐后相关 12/12 通过。以上仍为实现者本地记录，未由检视者独立复跑。
- D2a/D2b 最终红绿：自动回执登记、混合卡序和人工责任提示先得到 3 failed/30 passed（`2226-delta4-red.log`）；修复后同两套件 33/33，相关 16 文件 265/265（`2226-delta4-green.log`）。显式 `--testTimeout=15000` 全量 615 文件 PASS、1 skip，7927 PASS、13 skip，build/lint 通过（最终实际管线回执版本见 `2226-delta4-final-full.log`）。仍为实现者本地记录，未由检视者独立复跑。
- D2b AST 末轮：源码展示偏移与波浪线真卡先得到 2 failed/16 passed（`2226-delta5-red.log`）；共享 AST 后 merge-target 18/18，相关后端 16 文件 267/267（`2226-delta5-green.log`）。后端全量 615 文件 PASS、1 skip，7929 PASS、13 skip（`2226-delta5-full.log`）；web 全量 92 文件 894/894（`2226-delta5-web-full.log`），web 卡片 27/27、两端 build/lint/tsc 通过。仍为实现者本地记录，未由检视者独立复跑。
- #2225 重基：绑定时机与新旧 yield 专项 123/123；显式 `--testTimeout=15000` 后端全量 619 文件 PASS、2 skip，8010 PASS、14 skip（`2226-rebase-full.log`），web 全量 894/894（`2226-rebase-web-full.log`），build/lint/tsc 通过。实现者本地记录，未由检视者独立复跑。

## 自检与负向验收

- **破坏的旧契约**：直接构造 `TransitionMatter` 现在必须传可信 `conversationId`；此前完整 UUID 可跨会话写是有意关闭的漏洞，不保留兼容桥。正常工具/UI actor、迁移矩阵、fact 机器证据和 decision 搭档闸均保留。
- **绕过的既有保护**：无。没有裸 SQL 清账、自动关账、跨会话代签、载体语义复用或产物归档变更；C 存量处置未执行。
- **最简实现检查**：已过。分页、GitHub CLI、canonical URL parser、fact/transition 写口和每日 sweep 均复用现有设施；新增代码只覆盖结构化证据校验、只读端口与格式化，没有引入新依赖或并行状态库。
- **文档影响**：当前分支文档已同步；历史文档仅两篇 frontmatter 元数据订正，其他旧正文不回改。
- **视觉检查**：无 UI 布局/样式变化；HTTP DTO 扩字段不需要浏览器视觉验收。

## 剩余风险与回滚

- 未绑定的历史 Matter 仍需人工补证；本 PR 不宣称 12/20 验收已经完成。外部 API 不可用、人工未处置和 PR 2225 后续合入都可能留下待处理项，输出必须继续暴露。
- merge_pr 的统一终态读取增加一次网络依赖，但失败不逆转已成功合入；sweep 是兜底，不把提示失败写成合入失败。
- 回滚代码 PR 即可恢复旧逻辑，但这会重新开放跨会话 UUID 漏洞，不建议单独回退 A。运营回滚可先停用终态段展示/提示并保留可空列与归属闸；不得删除 merge_target 数据来制造清零。
