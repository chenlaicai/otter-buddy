---
id: F20261203yldcl
title: 正常收尾不再等搭档接棒
summary: 收尾也必须写明交给搭档，但不再标记需要动作；只有真等搭档答复/审批才请求接棒并投影等待，保留派工、人工授权和无终结重试。
change_type: fix
capability_test: tests/capability/golden/yield-handoff-protocol.golden.ts
created_at: '2026-12-03'
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
from: [F20260819spyd, F20260824rfrc, F20261119prcrd]
modules: [conversation, agent-runtime, web]
intent:
  problem: 任务只有完成一小步或只是答疑时也结束并交给搭档，造成真实工作停住、列表误显示等搭档。
  expected_effect: 仅告知时成功结束而不路由不显示等你，需搭档实际行动时存在明确交棒记录且既有审批校验保持，仍可执行的任务先做再汇报。
  verify_by:
    type: behavior_check
---

## 背景、预注册与结果

本轮已授权修复下列两个体验，不再把实现取舍作为一次搭档接手。不部署、不预授权合入。原始会话证据仅留对话工作区，不纳入分支或模型输入。

- X：没有人类阻塞的轮次是大獭主动交棒，而不是后台替模型退出。
- Y：对照模型 `yield(to=['user'])`、成功回执、可见产出和后续还能不能做。
- Z：无该调用查框架退出；确实待授权或已经完整交付则不算提前停车。
- 现场归类（匿名）：A 可先启动复验并有可验证的续接点，却越过可执行步骤；B 改动仅交聊天而没有写到已授权的目标；C 解释旧事项时触发了新的用户接棒。原始样本不复用作测试内容。
- 实际独立缺口：`tool-factory.ts` 的 yield 参数只校验有目标、普通任务也用它结束，reason 是建议且不改变路由；`sqlite-conversation-repository.ts` 把有历史且无运行的活跃对话一律标 awaiting_user；仅追加理由提醒不会挡住理由已经写“无需介入”的现场。真实请求/旧待办需要继续保留。另有獭间路由和日报词面误判问题，不把那些工单等同本需求。

## 目标 / 非目标

- T1 用户要求范围内还有能执行/验证/写入交付位置的下一步时继续，进展 speak 后不结束；当前确实等待外部条件则交代谁负责、真实触发是什么、是否接好，不把未来意向当成已安排。完成的普通答疑允许正常收尾并继续接下一条真实消息。不强迫模型承诺“整个 work 已完成”。
- T2 仅告知能显式成功收尾，无合成 user 接棒或新调用，无假「等你」；上一轮真实待决策不因本轮答疑被消掉。
- T3 真需要搭档的答复/授权仍显示具体要做什么；带授权原话/决策卡和现有待办生命周期仍在。獭间、检视回传、自续的现有目标、延迟/取消失败分支不改。
- 不做：给未知历史交棒用自然语言补标、自动判整件工作完成、自动安排周期巡检、自续补绕、自动批准、修改模型供应商、改另一线程已提交交棒路由；不处理现有 PR 词面规则的全局误判。受限外部会话工具面保持原口径，不允许新收尾参数把内部权限带过去。

## 方案设计

1. 继续使用同一个 `yield` 终结调用（保留先有本轮 speak、独立调用与 no_yield 重试），工具输入区分三路。`to: ['user'], outcome: 'close'` 意为本轮收尾：交回搭档但不标记需要动作（2026-12-04 表示修正，原 `to: []` 作废）；`to: ['user'], outcome: 'request_user', reason: '<缺什么/你具体要做什么>'` 意为明确等人；现有 `expects_partner_decision:true` 本身已是显式等人，reason 非空仍必需，保持待办。纯獭间 `to`、给自己续作不填 outcome；相斥组合、未声明的用户接棒、空白 reason 拒绝并给正路。受限档契约保持。多目标仍仅在确实存在用户动作时可带 user（可同时另有不阻塞的独立派工）。reason 给模型的是行动要求，用户气泡首句仍应展示具体请求，不能拿后台 reason 代替。
2. 收尾复用现有 `invoke_end` 条目构造、completed 状态和 SQLite 原子插入，不走带收件人的 `createYieldEntry`。显式事务守卫：`invoke_id/conversation_id/otter_id` 匹配且状态为 running 或已接受队列复用的 completed；以注入的最后 `speak` ID 验证归属和序号，后面不得已有同 invoke 的 invoke_end（防同一发言双收尾）。事务内条件更新 completed 并插入结束条目；失败/中断、条件失配或插入失败均不改状态/不发事件。已提交的旧 `talking_stone_passed_to` 不清空，不创建新 yield；复用 invoke 仅能对其后新的合法 speak 收尾。全权大獭且非已分配审视；小獭仍回传。真实 `invoke.end` 带 ID/时间，Web 与原事件按条目 ID 合并，无新增 SDK 工具、事件类型、工作状态或迁移。
3. PR 闸不以有无 `to:user` 判定所有终结：旧真交棒继续执行原闸；`close`（现为 `to:['user']`）也必须把同一回合的累计 speak + reason 显式交给 `checkYieldGate` 和 PR 完整性复核；无卡/无残留提示不得完成。另复用已有 `hasPrReference` + `hasDecisionRequestWide` / 授权提交卡信号，即使已有合格卡也不得用 close 隐去本轮新呈递；引导走 `request_user`。不放宽旧辅闸、词面表或实际合入原话闸。上轮确有独立待办时，本轮若仅解释或说明仍在同一待办、没有发起新授权，可以收尾，原待办/原卡继续有效，无需重发。
4. 用户等待投影仍只有 processing / awaiting_user / idle。运行中优先；活跃且有明确等搭档的既有事项，或该会话最后一条人类消息以后有带 `userActionRequired` 的 `yield`，才投影 awaiting_user。普通 `request_user` 写标记、不登记 matter；下一次人类输入解除会话级提示（不等于问题已答好）。`expects_partner_decision:true` 是 `request_user` 的 L2 形态，同一标记、额外沿原路径登记一次待办；该项只按状态机消失，不被普通答疑、其它通知或未切中题意的来信盖掉。标记复用 entry metadata，不进入授权信任面。不重判 legacy 无标记交棒，真实旧事项仍读得到。未读计数、新消息路由与档案保留不变。
5. 同步迁移每请求的 yield/speak 完整档说明和普通档大獭身份、同一 no_yield 帮助语；确认测试/脚本中有硬编码旧 `to:user` 的消费方按各自真实场景迁移；终审规则文本「交给 user」仍正确（显式 `expects_partner_decision` 可走同一路），模板和必填 reason 对齐，并移除不可达的 L2 空理由兜底。受限外部说明不宣传新参数，不更换 R8 权限条款。明确「仍可做就继续；先自验交付位置；结果/答疑/已落回转才 close；真等人须说清动作」。**已知边界：** close 只断言这轮不再有接棒对象，绝不声称整件 work 完成。误 close 可能更隐蔽，pstack/linky 两类在给任何 close 前必须完成真实步骤/派工的失败锚，单独禁止把提前交棒换成提前 close。

### 模块与寿命边界

- 参数和冲突校验：tools；成功终结/条目：现有 send-entry + port/bootstrap 及 SQLite 原子写；只读状态：SQLite 对话读模型；Web SSE 内现有终态路径和已有标签。大獭确认技术接口，搭档授权修这类体验，发布授权未变。
- 共享路径验收前置：在自身 worktree 先验基线（F20261203yldfx 仍未合入时须证真交棒和随后 close 不清掉旧目标、不重复派工，fresh close 不生成任何路由）；其合入则在合流 base 重验一次「真交棒条目派发 + 后续只收尾 + 中断失败」，不改其分支，不以它尚未生效为借口隐藏收尾回归。未验证的 base 不呈终审。

## 设计取舍

| 选择 | 决策 | 为什么不是另一路 |
|---|---|---|
| 在现有终结动作里定义「无交接」 | 采用显式 outcome，既有 terminal 状态和事件 | 任意 agent 文本结束都当成功会拆掉 no_yield 失败保护；每次向人 yield 只换字样仍伪造交给 user；给自己不装作关闭（会多调度）。 |
| 未完成工作判定 | 结构只保证本轮声明的路由，并明确下一步；以真实行为轨迹验收 | 通过任务账本未关闭即一律禁止，误杀必须审批/客观外部等待和多任务；无证任务完成不是可由正则、分类器或数据库替人判定的决策。 |
| 真等人的投影 | 新显式标记 + 既有待办；不猜旧历史 | 仅根据最近发言里「请」「合」误判；仅查 L2 待办丢普通阻塞请求；仅查最新 invoke 会被其它獭的进展掩盖。 |
| 审批保护 | 现有 gate/授权原话仍在，新收尾拒绝把本轮 PR 呈递当知晓 | 给旧卡设全局豁免或降级授权不属于本修复。真正的新版本须重新明确授权对象。 |

**机制识别：**命中新工具参数枚举、既有 JSON metadata 的语义分支和现有终结路径新增调用。无新定时器/表/通道/决策者。按新增机制门控，不用「只是提示词」逃审。

**机制预算四问**
1. 谁需要：异步打开对话的搭档、负责闭环任务的大獭；避免已答疑却被要求接手，也让真正的动作凸显。
2. 失败后果：提前搁置、长期等待误报、真实授权被掩盖；最后一类尤其不能换来「少交棒」指标。
3. 后续机制：三路参数互斥/触发源和角色约束/有发言再结案、异常保持失败、两个状态事实有穷来源；测试保护已有 pending 在答疑/并行通知后、受限档、前端终态与 DB 一致、同时没有新接收方。语义越界的文案靠 anchor replay 与异体审，不把失败数据归成完成。
4. 退役：若以后已有统一的可持久化终结/用户行动协议能表达同样三路并覆盖这些反例，移除额外 outcome 及投影标记一起迁移；不为曾经存在保留两套真相。回滚撤销此提交即可，不迁表。

**R8.5 准入三问**：① 决策者变更：无，搭档仍裁决授权，模型不代签且不因隐藏卡被批准。② 机械：合法参数、类型/作用域、实际终结与用户等待事实、既有审批均守卫；任务是否语义完成是「半机械+异体审」，不做语义自动预审。③ 深潜：可从用户请求标记定位明确的动作/时间线及已有待办，传播路径可复验；让搭档不必先分辨“只是说完”是否真把活交给他。P0 负面清单：无自动巡检替人、无抽签审计、无限速/智能跳过。

### 负面保护接管

| 旧路径 | 不变量 | 消费者 | 接管 |
|---|---|---|---|
| speak 后必须携接收者终结 | 本轮可见输出；无终结重试；显示收尾；真交棒保留收件人、失败/中断不变 | runtime、SSE、链式派发、日志 | 仍必须 yield，close 只落正常 invoke_end 同一状态；实际 yield 仍走原交易。 |
| 空闲活跃=等待 | running 优先、archived/未运行轨迹可列出、未读仍在 | 列表、客户端轮询/浮獭、状态盘点 | 不改 presence 与未读；明确待人徽章只由真实请求和待办驱动；不伪造历史意图。 |

## 验收标准（先红后绿）

| 场景/锚点 | 操作 | PASS |
|---|---|---|
| C：答疑 | 已 speak 的可信大獭显式 close（真实 tool/SQLite/结束事件） | completed + 尾条目，无 yield 或派工/新待办；既有待办仍 true；接收下条真实 user 正常。 |
| A：仍可推进 / B：真实交付点 | 固化正反轨迹，锚点重放并按可做动作与验收地点判定 | 先执行或实际派工，或说明确有外部阻碍并留实际续跑安排；不能机械改成提前 close。 |
| 真阻塞/真审批 | user 显式动作/原 L2 + 同现有缺卡与合入授权用例 | 等你标记受收到回复/已关事项影响；原缺卡/带拒绝不落账；有效卡 + 待办可达，不替代合入授权。 |
| 其它保护 | 缺发言、不合法组合、小獭/检视角色、受限档、真实自/他派工、异常退出、并行的报告 | 拒绝或保持对应原语义；无静默忽略任务或伪 completion，历史不被扫描标注。 |

未决问题：跑同任务的真人/模型长线对比不作为本次确定性测试声明；实际服务升级和生产观察不在此实现授权。具体 PR 验证（先红、完整命令与结果、代码锚点、截图如有、锚点重放）在实现后填写。

## 方案审视与处置

首审（收尾方案检视獭，19:50，`a10e68c0`）确认机制准入和方向，两条严重发现需补齐。复核（19:56，`352ef01b`）通过两条修订：正常收尾不能消解本轮 PR 授权请求；同一运行实例只能在有本轮发言且未结束时正常收尾，终态校验须与写入原子化。队列复用的判断以**本次发言之后**有无既有结束条目为准，不要求整个 invoke 从未结束过。其余四条建议的设计处置如下；都还须由实现、回归和代码审视兑现。

| 发现 | 判断与处置 |
|---|---|
| 1：`to:[]` 绕过 PR 主闸 | 更好，接受。拆成两路显式共用同回合 guard，且命中真实/高可信呈递不得 close。验证无卡、残留缺失、有合法卡三种都不能在 neutral 入口落账。 |
| 2：无条件 completed 写入 | 更好，接受。只验运行状态而不考虑同 invoke 复用会漏已接纳的合法续办；按上述事务状态 + 本次可见发言 + 未被收尾谓词，不冒充只读 check 能挡竞态。 |
| 3：契约收紧兼容面 | 更好，接受。界定迁移处和保留既有 L2 显式字段，补测试/重试口径；不是全量重写技能。 |
| 4：真等人与待办 | 更好，接受。普通请求标记，L2 标记 + 独立待办；列出回复、仅告知、L2 闭合三组不同判据。 |
| 5：提前 close 可能静默停摆 | 更好，接受列明边界和双重失败锚；以未完场景中的实际工具轨迹为证据，不挂自动判完工。 |
| 6：另链真交棒合流 | 更好，接受合流前后验收；不改变另一修复的授权顺序。 |


## 实现与证据

- SDK 仍只有 `yield` 一个终结入口（新增 `outcome`）。小獭/已分配审视者不能 `close`，外部受限与夜审档仍保留原 `to: ['user']` 入口和工具白名单，不承载内部 `userActionRequired` 意图。`no_yield` 仍重试，重试提醒按当前档说明收束。
- SQLite 同事务更新 invoke 并写入 `invoke_end`，以本 invoke、本会话、当前獭的最新可见发言为锚；不动旧派工行字段。触发失败的事务不写终态也不发 SSE。普通请求和 L2 同写标记；已登记的请求以事项状态为准。无事项的普通请求才以最后人类消息切断会话级提示。未迁移、未重判旧数据。
- 两条 PR 审批闸仍执行；收尾不会吞掉同回合新授权卡；只有这一轮新的可见发言/理由进入复核。原合入授权代码未改，另跑合入授权回归。
- 复用现有原子序号插入、条目形态、`invoke.end` 事件与列表读路径。Web 按真正的条目 ID 合并居中收尾，后续统计帧不重复添加。无新表、依赖、定时器或网关；已过最简检查。刻意改变的旧契约只有「普通档终结必须交给谁」和「有历史的空闲活跃对话即等待」；原派工、授权、角色与失败保护见上表和下列正反证据。

### 复验

- 基线 `eeb113b8ad4bb9567e8ad6aeae222bdc6bdaecd4`，先添两项失败回归：`npx --no-install vitest run tests/interface-adapters/agent-runtime/tools/yield-close.test.ts` → `2 failed`，普通收尾回执「交棒目标不能为空」，未声明用户请求却得到 `terminate: true`。实现后首次同命令 → `2 passed`；随后加事务/角色/审批/接纳复用用例，共 10 项（相同命令可复跑）。
- 后端定向 61 文件 / 693 项通过；覆盖真实正常收尾、跑中状态优先、L2 与旧卡、当前轮审批三向、原合入授权、self/真派工、事务失败、终态保护和无终结重试。链式装配用例分别验证真派工后同 invoke 新发言仅收尾不丢目标、不重复派；新近独立路由改动若合入，必须再做合流对照。
- `npx --no-install vitest run --config vitest.capability.config.ts tests/capability/model-visible-parity.capability.test.ts` → 3 项通过：本地录音网关仅在模型边界按合成脚本回放；实际 SDK、HTTP SSE、SQLite、列表原样跑，验证带 ID/时间的结束事件与历史一致、无派发或重试、两次人类输入各正好 2 次模型请求。不把脚本回放当真实模型验证。
- Web `npx --no-install vitest run src/pages/conversation/index.sysmsg-fold-sse.test.tsx src/hooks/use-conversation-list-polling.test.ts src/components/FloatingAssistant/floating-assistant.test.ts`（`web/`）→ 19 项通过。`npx --no-install tsc --noEmit`、`npm run build`、`npm --prefix web run build`、`npm run lint:intent`（0 errors）通过。
- Golden：`GOLDEN_RESULTS_PATH=<worktree-isolated-log> npx --no-install vitest run --config vitest.capability.config.ts tests/capability/golden/golden.capability.test.ts` → 15 条 selftest 记录通过；15 个真实模型场景因未配置测试 LLM 端点跳过，未声称通过采样。匿名 5 坏/3 好与两条真实推进轨迹材料放本对话工作区，异模型重放判定待独立执行。

### 风险与回滚

有限的路由守卫不能判断某个可执行动作是不是已做，以及在正确位置真正交付没有。行为质量必须看实际工具轨迹和读回，而不是看调用名或工作账本。用户端只显示状态，普通阻塞动作仍写在对应发言中；首次回复只解除该会话提示。部署不在本轮。若合入后需要回滚，revert 此变更；不迁表、不清数据，现有事项及条目保留，旧版本不消费新标记并恢复旧列表口径。

初版 CI 快速 lint 拦下大獭身份 `16644 B > 16350 B`。修正只压缩本变更的身份说明，详细合同仍在每轮工具参数和说明；没有增加预算、删改其他身份规则或跳过守卫。验收：`wc -c prompts/identity/BIG_OTTER.md` → `16291`；`npm run lint:prompt-size` → 0 超预算／协议冲突，`npm run lint:prompt-anchors -- --full` → 通过。

### 已提交交棒合流复验（2026-12-03）

- 以已合入独立派发的 `afb1f0e9fe01284c90ff68c831a42a4f07b038ec` 为基线。Rebase 无文本冲突，但有契约交叉：派发端改为订阅已提交 `yield` 条目，不再从 invoke 的旧目标回退；旧录音/SDK 夹具仍以隐式 `to:['user']` 结束，且录音工具签名不再能传真实接收者。修复测试适配而不放宽新旧保护：真派工转发提交回调，真等人明确请求，接棒小獭实际回传，由普通大獭再收尾。未改派发引擎、合入授权或 SQLite schema。
- 合流前两例红绿（`eeb113b8a`）仍见上文。无手工冲突的初次合流 `aed6f42a11d3242211bceb2187bc1aecaa151da2`：派发与收尾六文件回归 `11 failed / 98 passed`（旧脚本被拒后额外重试、不发布旧目标等）；随后补齐脚本与回调。同一组（增加两例）`111 passed`。发现无接棒分支在 SDK 已取消、SQLite 尚未写入 `aborted` 的窗口抢写成功，先红：`npx --no-install vitest run tests/interface-adapters/agent-runtime/tools/yield-close.test.ts -t 'SDK 已取消' --silent` → `expected undefined to be true`；把拒绝已取消信号的检查放在复核后、提交前，同命令 `1 passed`。SQLite 本身仍拒绝已落账的 `aborted` 和 `failed`。
- `npx --no-install vitest run tests/usecases/conversation tests/interface-adapters/agent-runtime/tools tests/frameworks/db/conversation tests/frameworks/agent/durable-model-visible.test.ts tests/interface-adapters/http/dispatch-turn-loop.test.ts tests/interface-adapters/http/matter-controller.test.ts --silent` → **85 文件／1035 项通过**。已提交真派工 17 项，含已接纳排队工作复用同一 invoke 后只收尾、不丢旧目标/不重复派发，并验证冷启和复用经 HTTP/真实 SDK 连续派工、回传、无目标收尾。合入授权 49 项通过。能力配置下录音网关 `model-visible-parity.capability.test.ts` 3 项通过（真实 SSE/SQLite/list/no retry；非真模型），同跑 Golden 离线 selftest 15/15、真实模型场景跳过 15 条。测试进程退出期间有 native mutex 摘要，两个命令均返回 0；来源未做基线归因。
- `npm run check`（含 build、全新库及存量库启动冒烟）、`npx --no-install tsc --noEmit`、`npm run lint:intent`（0 errors）、提示体积/锚点检查、Web 定向（四文件／30 项）及 `npm --prefix web run build` 通过。草稿保留，独立代码审视和异模型真实行为证据仍是硬门；先前配额 429 仅是未获样本，本轮未请求该模型端点。生产未合入、未部署；若将来回滚只撤收尾变更，不回退独立派发，既有数据不动。

### 首审处置候选与仍未覆盖的入口

- 建议一（更好，接受）：工具预检不是提交点，进 SQLite 前还需拒绝取消；异常终态也须与条目及旧派工状态同一事务。不选 UI 掩盖、不用 `completed` 一刀切拦截。使用现有序号分辨旧终态之后又有本獭发言的合法复用，不新增 schema、阶段编号或派发队列。真实派工仍按既有条目交付。
- 基线 `2361a1798` 用已提交首棒的真实 SQLite、工具与调度集成做取消前/后、续轮失败三例，另验小獭参数面：`npx --no-install vitest run tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts tests/interface-adapters/agent-runtime/tools/yield-close.test.ts -t '只记录一个续轮终态|已分配检视者' --silent` → `3 failed / 1 passed`：提交后才用户中断本来就受既有完成检查保护；实际复现的是已进入收尾工具且未提交时中断被当作完成、复用时真实失败被旧成功盖掉，而不是该两种顺序稳定产生两条终态。候选同命令 `4 passed`；补直接逆序写入探针，已提交 close 后拒绝迟到失败或中断，不写新条、不改接棒目标。未用前端去重代替。
- 建议二（更好，接受）：已知非大獭稳定身份的参数面仅列真实接收者与 `request_user`，不列 `close`；大獭角色随 invoke 变动，描述指出审视回传限制，实际有 reviewer 的回合继续由 SQLite/服务端拒绝；外部受限、夜审及审批都不扩权。
- 候选本地定向 99 文件／1132 项；`npm run check`、tsc、intent、提示体积和锚点 gate 通过。真实 HTTP/SSE/SQLite 录音网关 3 项通过；Golden 离线 selftest 15/15，模型采样 15 条 skip，没有使用测试端点。录音及定向测试均返回 0；退出期间 native mutex 摘要未做基线归因。
- 仍待核定：SDK 真正传播取消之前，宿主已经同步收到取消，录制边界把 SDK signal 延迟后仍复现过早成功；另外公开 HTTP stop 入口目前以 `status !== running` 拒绝，复用已有新发言的轮次不能从该入口有效到达宿主。两者不能以现有 4 项老用例的绿替代。拟复用宿主已有的按 invoke 取消事实，工具提交前同时读它与 SDK signal；入口仅把有新发言且能确认是同一活动 invoke 的续轮视作可中断，仍拒真正结束或孤儿，不增持久化状态。这两处须经编排确认并验实际入口，当前仍是本地候选。

### 首审处置：宿主取消与 HTTP 停止边界（2026-12-03）

- 采用大獭确认的窄边界：`AgentInvoker` 持有原按 invoke ID 的取消标记，将绑定本 invoke 的只读谓词经 `InvokeOptions`/池内轮次寄存器交给收尾工具。`SendEntry.closeInvoke` 在最后一次异步身份查询之后，同时读取宿主取消事实和 SDK `AbortSignal`，接着同步进入 SQLite 条件事务。拒绝「只查 signal / 在工具入口提前查一次」：宿主可以已经收到停止，但 SDK 尚未同步。取消先到只写 aborted；正常收尾先提交，迟到取消不覆写、不另发终态和不重复派发。
- `InvokeController` 仍按原鉴权和 `running` 协议。`completed` 仅当 `AgentInvoker.abortCompletedContinuation` 同步确认两点才回 202：`PiSessionFactory` 的活跃精确键和当前普通池属于同一 epoch，且 SQLite 仍有旧结束条目后、属于该 invoke/会话/獭的有效新发言，无后续结束条目。读到此证据后同步标记取消，不再 `await`，无新存储。不选「只看 status」（会漏合法续轮）或「只看 otter 忙」（会误停同獭其他执行）。历史 completed、真正已结束、受限档及失败/已中断均不进入例外；尚无新发言的续轮刻意仍 409。
- 异常终态的行与条目仍只在同一事务提交后发布。若 SQLite 拒绝条目插入，记录写入失败而不发虚假 `invoke.end`、`entry.failed` 或失败回传；该次事务保留写前状态。持续存储异常仍可能留下待既有恢复路径收敛的执行，不能用假 SSE 修饰。已过最简检查：复用原取消标记、池 epoch 和 SQLite 谓词，不引入注册表、迁移、跨进程取消或独立巡检。
- 先红后绿（真实 Hono HTTP 控制器、invoke/工具、SQLite 和 SSE；SDK 使用可控脚本，刻意不人工同步 signal）。`496c73634` 仅带回归，`npx --no-install vitest run tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts -t 'host-abort-delay|http-abort-continuation|abort-after-commit|真实 HTTP'` → `2 failed / 2 passed`：宿主取消后仍 `completed`；真实入口 HTTP `[409,409,409]` 应为 `[409,409,202]`（未发续轮发言、同獭不同旧 invoke、当前续轮）。修后同命令 `4 passed`，含真正结束后的 409、普通 running 202；DB/SSE 保留首棒和唯一相应续轮终态。另一组同文件 `-t 'SQLite 拒绝异常'` → `3 failed`（取消和普通失败伪发 `invoke.end`、no_yield 耗尽伪发 `entry.failed`）→ `3 passed`；测试用真实 SQLite 触发器回滚而非 mock repo。
- 后端本轮定向 **88 文件／1069 项通过**；`tsc --noEmit`、`npm run check`（含两类 SQLite 启动冒烟）、intent（0 error）、prompt-size/anchors 均通过。真实 SDK 的录音网关比对 **3 项通过**，Golden **15 条离线 selftest**，**真实端点 15 个样本均未采**；部分进程曾输出 native mutex/临时目录 git 元数据警告，所列测试返回 0，未做基线归因。匿名重放输入在对话工作区 `F20261203yldcl-replay-inputs.md`；必须按最终 head 真跑并异模型独立判定后才过 B7。代码 delta 和当前 CI 也不能由本节自报代替。

### 二轮处置：有目标交棒与无目标收尾使用同一提交检查（2026-12-04）

- **严重发现（复审 `6173411582`），更好，接受。** 移除成功交棒先写角色/目标/行状态、再批次写条目的分离路径。`SendEntry.commitSuccessfulEnd` 在最后一跳异步读取之后看宿主和 SDK 的停止事实，同步进入 SQLite；`completeInvokeAtomic` 统一校验 invoke/会话/獭、已复核且最新的合法 speak、之后无结束条目，再更新行并写入条目。两路线只按其权限分别放行：close 留旧接棒目标，仍限有权限大獭；普通有目标允许真实小獭/审视回传，外部受限仍只允许无内部标记的 user 回传。
- 真有目标的一笔事务写状态、目标、当前派工角色、`yield` 与 `invoke_end`，保留与其他元数据的隔离；只有提交后才走原独立派发通知和后置 SSE/检视/L2 事项。旧的无条件冲突视为成功分支删除：拒绝、重复旧发言、中断和失败都不会返回新的交棒成功。受保护的新 speak 仍可复用同 invoke；旧提交的角色始终保留在原 `yield` 条目，close 不清旧派发。同一事务失败无残留角色、目标或终结条目。最简检查：复用既有 SQL 条件终态、序号插入和通知接口；不增加持久字段、队列、后台补偿或工具。真实审批护栏不变。
- `c12311b85` 先加真实工具/SQLite/调度回归：`node_modules/.bin/vitest run tests/usecases/conversation/dispatch-committed-yield-e2e.test.ts -t '有目标交棒未提交|同一发言只提交' --silent` → **6 failed**：宿主未同步 signal 或异常先落账时实际启动了 C，写 `invoke_end` 被拒仍残留派工 reviewer，先停止 L2 仍写向 user 的目标，同一发言重复交到 C。修后同命令 **6 passed**。再加真实 L2 先落账对照 **1 passed**：恰好一个已完成终态、`userActionRequired` 标记和 `WAITING_PARTNER` 事项；先停止则三者皆不伪造。其他原派工时机、HTTP 续轮、大小獭/受限、审视及授权一起回归。
- 后端 **88 文件／1076 项**、`npm run check`（含 build/两类 SQLite 启动冒烟）、tsc 与提交 hooks 通过。定向首轮并发 build 清理 `dist` 导致录音 E2E 缺 worker，等 build 完成后同命令全绿，日志分别留存。真实 SDK 录音网关 3 项、Golden 离线自检 15/15；真实模型 15 项没有采样，匿名场景仍待按最终 head 异模型判定。仍保留 draft，CI 和独立复核不是作者自报可替代的门。
- 回滚仅撤本 PR，不动既有独立派发和数据；无迁移或部署。受存储故障影响，事务可拒写而不发成功或重复通知，不能保证失败的存储一定立即恢复。后置 L2/展示仍依赖既有投影与事项路径，本次不扩大其权限或引入新补偿。

### 表示修正：收尾始终写明对象，只区分「要不要搭档动作」（2026-12-04 16:52）

- 触发：搭档指出「说话没有目标不可能存在」。原实现让 `close` 用 `to: []`，表示层等于「无对象收尾」，与「每句话都有对象」冲突；真实样本也出现该等你批准却 close 的分类偏差。
- 修正：`close` 必须 `{to: ['user'], outcome: 'close'}`；`invoke_end.metadata.closedWith=['user']` 记录本轮交给谁，但不写 `userActionRequired`，会话投影仍为 idle。`request_user` 仍写 `userActionRequired:true`（必要时 `WAITING_PARTNER`）。
- 不变：状态机三态（processing / awaiting_user / idle）、小獭不暴露 close、受限档与检视回传、L2 打标与合入授权口径。派工仍只认真实獭目标（dispatch 过滤 `user`）。
- 测试：`yield-close.test.ts` 新增「close 必须指向搭档」（空数组与指向小獭均被拒），并断言 `closedWith` 与无 `userActionRequired`；`pr-card-gate`、派工 E2E、能力层 `yieldScript` 默认值同步。
