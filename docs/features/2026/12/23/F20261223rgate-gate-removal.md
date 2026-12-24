---
id: F20261223rgate
title: 移除 LLM 过度防御安全闸（10 项机械闸拆除/放宽）
summary: 搭档拍板移除日常协作中摩擦大于收益的 10 项「防 LLM 不靠谱」机械闸：dissolve 空闲证明、pr-card-gate 双闸、dispatch-guard、yield 闭环闸、archive 严格模板、卡片预算放宽、matter 触发者/宣告权守卫、belief 四维校验降级、healing 批量闸、restart 自重启防护；保留事故换来的五道保险丝（杀主进程、merge_pr 授权原话、dissolve 三禁、沙箱/凭证、熔断退化检测）。
causal_links:
  produced_by:
    - "22384d0b-d5c6-4601-83c8-2531994f022f"
  relates:
    - "F20261119prcrd"
    - "F20261008gfrc"
    - "F20261019fckd"
    - "F20261118belif"
    - "F20260824srst"
change_type: governance
capability_test: "n/a：拆除对象是机械校验逻辑，无 LLM 参与；由被改工具/usecase 的行为测试覆盖（拆闸后新行为逐条钉测试）"
tags: [governance, safety-gate, friction-removal]
modules:
  - src/usecases/otter/routine-retirement.ts
  - src/usecases/conversation/pr-card-gate.ts
  - src/usecases/conversation/dispatch-guard.ts
  - src/interface-adapters/agent-runtime/tools/tool-factory.ts
  - src/interface-adapters/agent-runtime/tools/artifact-tools.ts
  - src/interface-adapters/agent-runtime/tools/healing-tools.ts
  - src/interface-adapters/agent-runtime/tools/matter-tools.ts
  - src/usecases/matter/transition-matter.ts
  - src/usecases/memory/belief-guard.ts
  - src/usecases/memory/record-belief.ts
  - src/entities/conversation/conversation.ts
  - api-contract/api/html-card.ts
created_at: 2026-12-23
created_in_conversation: 22384d0b-d5c6-4601-83c8-2531994f022f
intent:
  problem: "小獭生命周期与日常工具面长出多道『防 LLM 不靠谱』的机械闸，摩擦大于收益：做完事的小獭因烂尾派工记录永远无法解散（两个实证：回合修复獭 12/15 派工、拆闸开发獭崩溃派工均锁死退场）；呈 PR、交棒、批量处置等高频动作被格式闸顶住"
  expected_effect: "高频路径无机械拦截：小獭做完即可解散、PR 呈递与交棒不被格式闸拦、matter 闭环矩阵内自由迁移、belief 无源仅警告、healing 批量处置按过滤器直接执行；事故换来的五道保险丝原样保留"
  verify_by:
    type: behavior_check
---

# 预注册

- 预期：dissolve_otter 对「派工记录未交回」的小獭放行——仍拦的面：本进程会话物理执行中（isRunning）、三禁（自己/大獭/跨对话）、唯一临时绑定核实、数据库层 running invoke、未投影房间派工、定向工作无精确终态、换世待恢复/预留、未闭环待办、未结束定时任务；已投影的 room 派工不再核查其耐久 slot/run/inbox（原 room-runtime 检查随拆闸移除，何时仍需人工核实见退役接管表）；两只被锁死的小獭（回合修复獭 3f45962b、拆闸开发獭 f0fbc26b）在合入重启后可正常解散。
- 预期：speak/yield 不再因「缺决策卡/缺残留字样/缺 L2 标/PR 未登记产物」拒绝；卡片预算 2 张→4 张、单卡 256KB→1MB。
- 预期：transition_matter 矩阵内迁移任何执行者放行（触发者/宣告权守卫删除），closure_kind 降级为留痕标注；register_matter 载体闸不动。
- 预期：record_belief 四维出处校验降级为日志警告（长度上限/状态迁移/防环仍拒）；healing 批量不再因未归口 high 拦截、batch_bind 不再校验 issue OPEN；archive 对账 fact 证据放宽为「含本 fact PR 号 + MERGED/CLOSED 关键词」；restart 自重启循环防护删除。
- 非目标：不动 bash 杀主进程判定与黑名单三类、merge_pr partnerApproval 原话闸、dissolve 三禁（自己/大獭/跨对话）、workspace 沙箱与凭证路径、熔断器与退化检测、SYSTEM.md R1/R8 规则文本、迁移矩阵、卡片 base64 拒收、belief ≤500 字上限、healing 批量「至少一个过滤条件」。
- 失败信号：高频路径仍被已删除的闸拦（如 dissolve 报「未向召唤者交回」）；或被保留的保险丝失效（如 gh pr merge 命令被 bash 执行）。

# 背景与拍板原话

2026-12-23 搭档要求梳理全系统安全闸并移除「LLM 导致的过度防御机制」。大獭盘点 30+ 道闸（四类）并给出三层处置建议，搭档拍板：

> 「立马开始，把 你建议的/可讨论的 全都移除」

即 🟢（建议砍/简化）6 项 + 🟡（可讨论）4 项全部移除——其中 record_belief 四维校验与 restart 自重启防护大獭原建议保留，**搭档裁决覆盖大獭保留建议**，按搭档决策执行。

# 拆除清单（10 项）

| # | 闸 | 处置 | 位置 |
|---|----|------|------|
| 1 | dissolve 空闲证明闸 | 删除 confirmIdle 证明块（「未向召唤者交回」「无法确证」两类 preserve）；保留 isRunning 与三禁 | usecases/otter/routine-retirement.ts |
| 2 | pr-card-gate 双闸 | 整文件删除 + tool-factory 全部调用点（含「残留」措辞闸、L2 标强制） | usecases/conversation/pr-card-gate.ts |
| 3 | dispatch-guard 软闸 | 整文件删除 + 调用点；派工台账记账保留 | usecases/conversation/dispatch-guard.ts |
| 4 | yield 闭环闸 | 删除 PR 呈递 fail-closed 检视回执查询与「必须打 L2 标」拒绝；yield 边界 PR 三件套复核降级为提醒（不拒绝，检测保留、缺口随交棒回执留声） | tool-factory.ts、speak-pr-remind.ts |
| 5 | archive 严格模板 | 放宽为「含本 fact PR 号（#N 或 gh pr view N）+ MERGED/CLOSED 关键词」 | entities/conversation/conversation.ts |
| 6 | 卡片预算 | CARD_MAX_PER_MESSAGE 2→4、CARD_MAX_BYTES 256KB→1MB；base64 拒收保留 | api-contract/api/html-card.ts |
| 7 | matter 触发者+宣告权守卫 | 删除；迁移矩阵保留为唯一守卫；onBehalfOf 仅留痕；closure_kind 仅留痕标注 | usecases/matter/transition-matter.ts |
| 8 | belief 四维校验 | 降级为日志警告（不随结果返回——工具仅返回 entryId）；≤500 字/状态迁移/防环仍拒 | usecases/memory/belief-guard.ts、record-belief.ts |
| 9 | healing 批量闸 | 删「未归口 high 禁批量」与 batch_bind「issue 必须 OPEN」校验；保留「至少一个过滤条件」 | healing-tools.ts |
| 10 | restart 自重启防护 | 删除 isSelfRestartLoop 拦截 | tool-factory.ts |

# 退役接管表（删保护类机制四栏）

| 被绕过的保护 | 原本的故障模式 | 早期信号 | 接班人（出事谁兜底） |
|---|---|---|---|
| dissolve 空闲证明 | 解散尚有在途工作的小獭，任务无声悬挂 | matters 板出现 owner 已消亡的 WAITING_OTTER 悬挂件 | 每日 matter_sweep 停滞扫描 + 大獭人工核对 |
| pr-card-gate 双闸 | 呈 PR 无决策卡/无残留交代，搭档裸奔拍板 | 搭档发现 PR 呈递缺信息 | prompt 层纪律（R8 终审简报）+ 搭档终审本身 |
| dispatch-guard | create_otter 后忘派工，小獭沉睡 | 小獭在场但长期无发言 | 系统提示「在场小獭长时间未参与」+ 大獭自查 |
| yield 闭环闸 | 未经独立检视的 PR 直接呈终审 | 审视流程被跳过 | review-protocol skill 纪律 + 搭档终审 |
| archive 严格模板 | 拼凑/错号证据归档假合入事实 | 产物台账出现未真实合入的归档 | evidence 全文落审计三列，事后可查 |
| 卡片预算（2 张/256KB） | 超大/超多卡片撑爆渲染 | UI 降级或卡顿 | 放宽后仍有 4 张/1MB 上限 + base64 拒收 |
| matter 触发者/宣告权守卫 | 非 owner 獭擅自闭环 L2 事项 | matters 板异常闭环 | 矩阵仍在；resolvedBy 留痕可追责可翻案（CLOSED→OPEN） |
| belief 四维校验 | 无源/编造 belief 污染记忆层 | 检索出现 [未核实] 比例升高、phantom belief | 警告落日志可查；beliefStatus 检索降权仍在 |
| healing 批量 high 闸 | 高危升级信号被批量静默 | high 事件被批量 resolve | 批量操作全部落 healing 审计；filterBoundIssue 收尾路径仍在 |
| restart 自重启防护 | 无介入连环自重启烧配额 | 同獭 session 高频更替 | 熔断器/退化检测仍在；成本面板可见 |

# 验证

- `npx tsc --noEmit`：0 错误
- 全量 vitest：与 main 基线对齐（环境敏感用例在主仓与 worktree 表现一致；2 条预存失败与本 PR 无关，见 PR Verification）
- 拆闸后新行为逐条钉测试：matter 闭环（fact-closure/matter-state-machine/carrier-patch）、卡片预算（tool-helpers/html-card-tool）、belief 警告（belief-guard/record-belief）、healing 批量（healing-batch-bind/filters）、restart（pending-restart）、archive（manage-key-info-reconciliation）、yield 行为（yield-handoff）
