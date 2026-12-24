---
id: F20261215gctlx
title: Golden Gate 仓库总开关默认关闭
summary: 将模型行为 Golden Gate 由默认常开改为由仓库显式启停；关闭时本地不启动评测、CI 不执行专用 selftest、流程不追讨缺失记录，普通测试与独立审视保持。
doc_type: feature
change_type: feature
created_at: 2026-12-15
created_in_conversation: 6b8384a6-6c88-495f-8edb-7ef2175dcc2e
causal_links:
  from:
    - F20260825evgl
    - F20260828gssf
    - F20260902gact
intent:
  problem: 软代码改动触发的模型行为评测没有总开关；一次实测耗时约 33 分钟仍未完成，当前无法承担此成本。
  expected_effect: 仓库开关为 false 时，Golden 入口不调用引导程序、不请求模型、不写评测结果；CI 普通验证与独立审视照常。
  verify_by:
    type: behavior_check
capability_test: 'n/a: 本次验证启停边界和零模型调用，用离线构造的开关正反例；不以真模型评测来验证真模型评测已关闭。'
tags: [evaluation, golden, ci]
modules: [config/golden-gate.json, scripts/golden-gate-policy.mjs, .github/workflows/ci.yml, .github/pull_request_template.md, .pi/skills/code-implementation/SKILL.md, .pi/skills/adversarial-review/SKILL.md, tests/capability/golden/golden.runner.ts, tests/capability/helpers/skip-reporter.ts, scripts/lint-intent.mjs, scripts/check-pr-evidence.mjs, prompts/scheduled/daily-health-check.md, docs/README.md, scripts/gen-allowed-frontmatter-keys.mjs, scripts/allowed-frontmatter-keys.json]
---

# Golden Gate 总开关（默认关闭）

## 背景与目标

2026-12-15 明确批准为模型行为 Golden 增加开关，并因当前成本选择关闭（决策 `3e41dfea`）。在本会话的 `#2200` 隔离验证里，Golden 从 14:20:24 到 14:53:50 约 33 分钟后取消（`golden-r1.exit=143`），留下五个场景的实跑记录；这个数据描述一次跑到一半的批次，不是整套耗时或质量结论。GitHub `golden-selftest` 虽不调用聊天模型，还会自己装依赖、构建、准备 embedding（`ci.yml:301–357 @ 4ba9652f`）。

- **T1** 仓库中有一个可见、版本化的 Golden Gate 总开关，初始 `false`。关闭结果明确标「已停用，未执行」，不冒称通过；开关缺失或非法不启动且报错。
- **T2** 同一个选择在实际执行口、独立 CI、实现/审视/日报口径一致；不起模型或后台，不继续追讨停用期间缺的结果。原规则强制 5 坏/3 好的**锚点重放**需要再用模型生成、判样本，虽不经过 Golden runner，关闭期也不把它当替代评测继续强制跑。on 恢复原触发、判定和证据要求；语料、既有结果、用个别历史记录解释判断的自由都保留。普通测试、特性验证、CI 其它作业、人工判断、独立 PR 审视及授权闸仍在；独立审视不等于锚点重放。
- **非目标**：不删样本、结果历史、锚点和代码；不处理历史未达标样本、不启动新的抽查或替代门、不改线上配置、不改保护分支设置。仓内同名 `npm run eval:golden` 是确定性的检索排序测试（`tests/usecases/memory/golden-eval.test.ts:1–19`），不是本次停用的模型行为 Golden，也不统一关闭其它 `capability` 或线上模型能力。`#2200` 不并入本分支，不凭本分支配置假装其旧 head 已通过。

## 模块、接口及取舍

**技术确认：大獭；开关关闭的决策：上述决策。** 用一个 git 追踪的轻量文件（首选 `config/golden-gate.json`，契约为 `{"enabled": false}`）和共享 Node 读取/校验入口（拟 `scripts/golden-gate-policy.mjs`；布尔数据对导入者，固定 `enabled|disabled` 到便宜的 CLI；允许测试传入隔离 fixture，不开放生产环境覆盖）。严校布尔型，路径从代码/仓库自身可靠定位而非对话 cwd；文件缺失/格式无效非零，不偷偷走默认开启/关闭。不开服务、无 runtime 读写、无数据库/用户级设置、无密钥。CLI 和 runner 消费单一真相，禁止在各层各加一对独立开关。

| 方案 | 判定 |
|---|---|
| 只把当前测试停掉或只删流程文字 | 不选。当前套件 `golden.capability.test.ts:34` 仍被 capability 自动收录，`golden.runner.ts:249–258` 无条件注册 boot；隔天会以另一入口重跑。 |
| 只在 CI 或环境变量关 | 不选。CI 仅是入口之一，工具、日报与本地模式会漂移；漏设变量、不同 worktree 状态无权复用审批。 |
| 删整个能力 | 不选。关闭并不授权丢题库和证据；恢复必须能清楚走原路径。 |
| 只缩减真实模型采样，或保留 Golden 自检作业的原重步骤 | 不选。仍保留自动启评测的路径，也不符合此次明确的停用决定。停用的质量代价显式披露，不用「少抽几题」掩盖。 |
| 仓库开关同时控制执行、CI 及文字义务 | 选择。先解决关了就不消耗的正确性，再让所有消费者读同一选择；真实风险是停用期间没有这层模型行为采样，由搭档接受且在审视证据上区分。 |

| 被替换的默认/保护 | 原约束完整性与异常 | 原消费者 | 接管，不接管的明示风险 |
|---|---|---|---|
| 本地默认注册 Golden | 先核 selftest，真模型有配置才采样；报实跑、跳过及 fail；启动前/后有初始化、防睡、清理。 | `registerGoldenScenarios` 及能力测试直跑／全集；离线测试所用的纯 helper、结果文件。 | 闸放在注册/boot 之前；off 显式 skipped 而非伪造跑绿，不启动防睡、无模型/结果写入；on 沿用判题、采样、失败和清理行为；已有离线 helper 测试仍照常跑。停用期间不声称有统计回归覆盖。 |
| CI 专用作业总是启动全部步骤 | 原 `golden-selftest` job 稳定标识；on 零聊天模型、判题失败红；普通 check/e2e 不能顺带跳。 | `.github/workflows/ci.yml:301–357`、分支所见状态、PR 验证。 | checkout 后在 npm install／build／缓存或下载模型之前取开关，off 跳过全套，保留 job 名与清楚的「已停用，无用例运行」记录；无效非零；on 保留原步骤与退出码，普通作业不受控。 |
| 软代码 Golden 留证和日报追记录 | 声明仍诚实，记录存在不是自动通过；on 继续查悬置 fail/pending／有效豁免；部署与判分未知不得另作肯定。 | code-implementation、adversarial-review B7、PR 模板、`lint-intent.mjs:376–406`、daily-health-check 的止损与对账、相关文档。 | off 明确列「Golden Gate: disabled by repository policy（未执行）」或历史验证事实；不补跑/补 issue/编造记录。`lint-intent` 只收口 Golden 时效相关规则（不能以未执行冒称新的 `golden_replay`），其他声明合法性、普通 CI 与独立检视不放松；on 保持原义务。历史文档、数据和既有结果保留。日报只停止 Golden 子项，独立 intent 覆盖率指标仍查。正在运行的旧部署不声称已读新模板。 |

### 证据口径的精确条件（R1 后）

**本策略的首个实施 PR**：根据搭档 `3e41dfea` 明确停用，实施这件事本身不运行 Golden 或锚点重放。它改了软代码流程但并非 `static_only`；真实验收为离线路由 on/off/invalid、CI 差异和独立审视。Verification 按提交头报告 `Golden Gate: disabled by repository policy`，并另列旧主干尚未关闭、新提交如何验证以及打开时的行为；不得推广为别的尚未追平分支通行证，不改 #2200 的历史结果。

| `lint-intent` 输入条件 | 判定 |
|---|---|
| 配置有效 `enabled:true`；软代码 F 文档符合现有 `golden_replay` 核对前提 | 保持 `lint-intent.mjs:382–407 @ 4ba9652f` 的当前语义：已有文件但找不到日期后的记录报错；文件未带进干净 CI 发核对警告；无日期/非该类型仍按原规则。判真实或失败丢项仍属检视，不能拿记录存在当通过。 |
| 配置有效 `enabled:false`；新文档设 `golden_replay`，或既有 F 文档把 `intent.verify_by.type` 新改成 `golden_replay` | 报错「已停用、不能用未执行的 Golden 作为当前验证」；改声明为对应实际验证，如 `behavior_check`。从本次与实际 base 的路径/内容对比判断是否新声明（含未跟踪新稿；已存在相同值的文档不是新声明），不从文件时间/模拟结果猜。无法取 base 而需判断新旧时清晰报诊断，不默默放过新声明。 |
| 配置有效 `enabled:false`；既有未改该值的声明，或本次用其他验证类型 | 不读取/追讨旧 Golden 结果或时效，不改写存量 F，不以空结果或关门推断 pass。其它 `verify_by` 合法性、完整性及覆盖率仍按原 lint。`disabled by repository policy` 只存在 PR Verification 状态说明，不作为新的 `verify_by.type`。 |

配置缺失/非法在任何入口都报有效路径与原因、非零，不猜开关，不启动任何模型。为防造成假豁免，沿用现有 `check-pr-evidence`：对 **Verification 中的规范 Golden 状态行**，若当前提交头为 on 而写 `disabled by repository policy` 则报错；对照当前提交不是工作区临时改值，不做关键词全文扫描（背景/历史引用不能误拦）。off 的策略变更 PR 必须有规范关闭说明，且不能将当前批次描述为通过；其它自然措辞和质量真实性仍由异体审视。`check` 的 CI 输出在 `config/golden-gate.json` 有差异时明确显示有效的前后模式（首次加入：旧路径常开→off），`golden-selftest` 也明确输出有效模式。使用既有 git 差异与证据入口，不加新审批系统、不替人判断。无关纯文档原标准不变。

### 机制预算四问

1. **谁需要**：搭档需要可以随成本周期开关模型评测；实现/检视者需要知道何时不该起模型、何时仍要核证据。
2. **失败后果**：off 仍运行使评测无上界占用、影响交付等待；报 off 成 pass 会误导搭档判断，或者继续为正常停用创建误报；on 静默不工作会留下软指令回归盲区。
3. **后续机制**：只维护一个可回滚的版本化布尔值；读取非法先停后报，不加数据库、后台、调度和巡检。代码入口、CI 安装前守卫、结果状态用离线用例复证；文字义务语义由独立检视核对实际模式。
4. **退役条件**：如果正式退役 Golden，从同一提案删开关和两个受控入口并原样留档；如果后续仓库预算恢复，搭档通过正常 PR 显式打开，保留 on 侧失败与覆盖的验收；不引入“过几天自动恢复”状态。

### 机制准入三问

1. **决策者改变**：无。启停是搭档明示策略，开关不判断哪条改动值得审或可合；PR 合入风险仍由搭档、独立审视仍由异体。
2. **守卫**：统一布尔校验绑定出入口，off 与 invalid 用测试锁，不靠知道应跳过；PR 文案与审视含义是否诚实为半机械+异体审。关闭不代替人看任何未审核变更，不命中负面清单。
3. **深潜**：人能查 `git show` 下开关及归档决策，CI 看到 disabled 而不是含糊绿、PR 分离「没跑」与实际功能验证；未来打开的选项与残余风险可定位。

## 验收判据

| 场景 | 手段 | 成功判据 |
|---|---|---|
| 关闭（提交默认） | 直接通过项目的 Golden 专用能力测试文件运行；授入口可控假 boot／记录 sink 的探针 | 报 disabled/skip；明确 `boot=0`、防睡眠=0、真实请求=0、结果写入=0。不能只测 JSON 或空配置下的既有 LLM skip。 |
| 开启（只在隔离 fixture） | 注入 on 读取，同一注册路径用离线假 boot/test double 和好/坏样本 | 原防睡/boot/清理路径可达，selftest 真区分对错，模型请求与结果仅在旧契约允许；invalid/missing 明确失败。不要切实际工作树到 on 发任何真实模型网络请求。 |
| CI 预算与非目标 | 同 GitHub head 检查 step conclusion + 本地可判定工作流守卫测试 | off 在成功读策略后重步骤都 skipped，工作流仍有非空显式原因；普通 check/e2e 不受 flag 控制并按仓规通过。保留相同 job/check 名，不要更改 GitHub 保护。 |
| 意图与记录 | on/off/invalid 离线 fixture：新/改 `golden_replay` 与存量、Verification 规范行、带关闭词的历史背景、开关翻转，审视实现/PR 模板/日报；`lint:prompt-size` 数据 | 命中且仅命中上表；on + 假关闭被拦，前后状态可见。旧历史不追跑/不回血；锚点重放 off 不触发，B7 五处都能区分 disabled/pass，其余门保持。附 scheduled prompt 体积净增/出清及 B8 实测。 |

回滚：经审视的仓库改动把唯一开关置回 `true` 或撤销本 PR，on 恢复原流程；不删历史数据、不需服务重启才能影响下一次任务分支/CI 的读数。仓库已有的部署/模板同步与 GitHub 策略更新时机应在交付说明如实交代。

### 决策史 · R1 处置

R1 报告（`55898838`/交回 `d674f051`）确认治本，0 严重，7 建议。所有项在本次闭环：

1. **接受，§T2**：真正停掉需要重新产生模型样本的强制锚点重放比只关 runner 自洽；不暂停独立代码审视或普通验证。
2. **接受，§验收**：B7 五处统一而不是只改主表；不同位置都不再把停用判缺失。
3. **接受，frontmatter/modules**：登记模板/开关/新增共享入口/证据守卫，实施后据实按文件清单补正。
4. **接受，§证据口径第一段**：不能用本提交关门来伪装成旧流程已跑；用搭档原话记录首个离线启停验收，而不是通用豁免。
5. **接受，§证据口径表**：明确 on、off 新声明、off 存量，不追历史账也不准新立假验证；保持普通 intent 完整性。
6. **接受，§证据口径末段**：复用已有 gate 核 `Verification` 规范行对照提交状态与当前 diff，CI 显示翻转；此选项比另建系统范围小且把误拦边界限定到明确字段。不能从文本替人判所有质量问题。
7. **接受，§取舍/验收及残余风险**：给 B8 机械证据，关闭期不仅真模型样本、自检也停，重新打开须重新验判题；历史债保留，回开时可能还有陈旧证据需要处理。记录为何不选缩减采样。#2132 触及 CI，后合入方重验，不改对方分支。

2026-12-15 R2，七项方案处置独立复核无新阻断（`a9e279d3`／`5fd3dcc3`）；这不是代码审视结论。实现仍只在隔离分支验证，不触已暂停的引用分支、发布、现网和 GitHub 保护设置。

### 实施与证据

- `scripts/golden-gate-policy.mjs` 读取唯一版本化开关。runner 在注册 boot 之前止步，结果路径也不在导入时解析。报告器把策略停用与普通能力测试缺模型分开，不在仅策略跳过时探测测试凭据。
- `lint-intent.mjs` 用真实 merge-base 对照字段，覆盖当前稿和暂存、改值与 Git 识别的改名；基线不可用则拒判。PR 证据闸按 `HEAD` 而非工作区临时文件核 Verification，首次策略从旧常开到关闭。如历史文档没有改成新声明，既有 Golden 时效核对不会因当前停用重启。
- 离线证据在 `tests/scripts/golden-{gate,runner}-policy.test.ts` 与 `tests/skip-reporter-semantics.test.ts`。实际默认专用入口报告 `disabled (not run)`；对照断言 off 不启动 boot/保活、不采样/写账，on 的合成好坏轨迹能区分，过宽判题为红；缺/错/字符串类型拒绝。没有真实模型请求。公共 CI 要查逐步骤结论；本地 YAML 合约测试不替代实际 CI。
- 日报容量守卫：`npm run lint:prompt-size`，0 超限；保持 intent 指标、信号与其他条件，移除重复的 Golden 描述。`#2132` 共用工作流，后合入方复核，不修改对方。

| 触发句／入口 | 退役或保留 | 可复证判据 | 失败处置 |
| --- | --- | --- | --- |
| 仓库关闭模型评测 | 停 boot/保活/账，历史保留 | 专用 suite 跳过 + 假 boot 0 次 | 错误策略非零，不开模型 |
| CI 专用 selftest | 留 job；关时跳过七个重步骤 | step 结论逐项核对 | 不能用 job 绿冒充判题通过 |
| 软代码交付及日报 | 关闭不追结果/锚点；开时恢复 | 意图/PR 夹具和人工复核 | 规范行、提交策略冲突报错 |
| 普通回归与独立审视 | 不变 | 检索排序回归、普通 CI、独立代码审 | 各自按原闸处理，不由开关豁免 |

风险：关闭期不再自动发现模型行为漂移；保留历史结果并不代表继续验证。恢复时以独立审视的 PR 将配置改回 `true` 或撤销本变更，再验原 on 路径；不删除历史记录、不改线上路由。仓库策略在目标版本的测试和流程中生效，不宣称现网角色即时换模板。


文档门随实施修补：两份原有正文 `.github/pull_request_template.md`、`docs/README.md` 在权威生成器中按精确路径登记，均为 `allowed: []`。生成文件随仓库命令更新；不改变逐提交扫描、字段校验或其他作用域。实测旧门拒绝两路径，新门认可正文；两处增加任意键（含值为空对象）或相似未知路径仍被拦。该窄修涉及高杠杆允许集，纳入独立重对抗；撤销整个 PR 可撤销新增登记，不影响历史模型结果。
