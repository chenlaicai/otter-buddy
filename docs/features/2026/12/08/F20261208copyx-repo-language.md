---
id: F20261208copyx
title: 全仓中文案优化——修清 13 处冲突、失效示例与难懂输出
doc_type: feature
change_type: prompt
created_at: 2026-12-08
created_in_conversation: 0cb63991-375d-4c5d-89b6-137aa5afd202
modules:
  - prompts
  - docs
  - .pi/skills
  - src/frameworks/agent/synthesis-prompt-builder.ts
  - scripts/shadow-eval-report.mjs
summary: "一个 PR 收口三路 Codex 审查留下的 13 项：执行权限与状态口径、失效用户文档、模板与生成器信息架构；让执行者照文本就能选对动作。"
tags: [文案, 可读性, prompt, 文档, 报告]
causal_links:
  - F20261208prhmn（沿用一种语言两层信息与异体可读性审视）
intent:
  problem: "仓内 13 处文本把删除授权、事件解决、验证路径、用户配置和指标含义写得互相冲突或依赖私有语境，照字面执行会选错动作或无法复核"
  expected_effect: "13 项均有明确行动者、边界和可验证口径；危险动作先授权，状态不提前消失，用户示例指向当前路径，生成结果可由未参与者理解"
  verify_by:
    type: behavior_check
    note: "提示/模板逐项文本核对与异体锚点重放；交接生成器与 shadow 报告运行测试和真实样例；全量 build/test/lint 防回归"
capability_test: "n/a: 无新增运行时能力场景；源码改动由脚本单测与临时数据库样例覆盖"
---

# 全仓中文案优化

## 背景与范围

搭档明确要求将三路 Codex 审查留下的 13 项作为一个「全仓中文案优化」主题，用一个 PR 全部修好，不再拆批。前序 PR 已建立「一种语言，两层信息」共享原则，本 PR 处理原则之外的实际冲突、失效示例和生成输出。

这不是把技术术语全部改成口语，而是让每份文本都回答：谁要做什么、边界在哪里、怎样算完成、证据从哪里来。

## 机制边界

本改动沿用既有定时任务、审视、文档、记忆投影和报告机制，不新增存储或自动审批。危险动作的决策者仍是搭档；机械检查继续负责结构，语义可懂性由异体审视。退役条件：若新增说明与真实工具/状态再次漂移，应以当前契约为准修订，不把旧文案保留成第二套平行规则。

本次「呈递前查复核」只兑现既有 delta 纪律：①决策者不变，仍由搭档终审与授权合入；②不靠自觉，yield 与 merge_pr 共用同一 head 闭环判定器，查询失败 fail-closed；③拒绝原因指出具体 PR 与 head 缺口，搭档可下钻 review，而不是只看到「流程不对」。

## 13 项变更与验收

| # | 当前问题 | 修复与完成判据 |
|---|---|---|
| 1 | Dependabot 任务直接关闭 PR/删分支，stale issue 也因静默被自动关闭 | Dependabot 先创建并验证统一升级 PR，再呈搭档授权；stale 只提醒并转月度候选，不自动关闭 |
| 2 | high healing 事件在证据入 issue 后就可 resolve | 区分已记录与已修复；high 必须保持 open 到修复合入，补处置不得绕过 |
| 3 | 未闭环扫描同时只提醒与补登记/开 issue，OPEN 阈值不一致 | OPEN 无人认领与两类 WAITING 均按 24h；本任务只列提醒建议，不迁移 matter、不直接开 issue |
| 4 | 紧急坏消息可能等待盲读 | 急停/不可逆风险先发即时预警与止损状态，完整报告再补盲读 |
| 5 | 检视者独立构建与 worktree 只读冲突 | 只读核验留 worktree；写产物的构建去隔离位置，不能安全复跑标未核 |
| 6 | 求职日报从首次接触记录推算邀请/未回复 | 首次接触、当日消息、待回复分别取数；不能确认回复状态就标未核实 |
| 7 | 飞书文档仍教已删除的静态凭证与 partnerOpenId 配置 | 只保留扫码接入与当前身份/权限路径，旧配置不再作为操作指引 |
| 8 | 工具描述指南仍教 terminate/talkingStonePassedTo | 正例统一为先 speak 再独立 yield；参与者查询示例不再指向旧字段 |
| 9 | visual-design 支持三媒介却只读 web 参考 | 先按 web/poster/slides 选目录，再读对应结构/风格/工具链/质检；解释反泔水质量门 |
| 10 | 月度巡查当前口径与历史退役史混写 | 当前四类候选和活跃口径在前，历史归因独立置后，不进入活跃候选 |
| 11 | 决策卡示例仍用内部整改话术 | 换成未参与者能懂的等待处理示例；写明实际影响、选项和真实按钮位置 |
| 12 | 交接摘要最多 5 条与只增不删冲突 | 当前有效决策最多 5 条并保留人话理由，历史用锚点替换，不机械追加 |
| 13 | shadow 报告指标黑话与 n/a% | 标题和指标改为行为描述，保留原始字段/分子分母；无数据显示暂无数据 |

## 验证计划

- 文本契约：逐条 read 修改后文件，确认没有保留旧动作、旧字段或相反口径。
- 异体锚点：至少 5 坏 3 好重放，覆盖排查、方案、文档、汇报和审视；任何 NO 先修再交付。
- 生成器：`synthesis-prompt-builder` 相关测试更新并通过。
- shadow 报告：临时数据库跑无数据与有数据样例，验证中文指标、分子分母和「暂无数据」；纳入脚本测试。
- 全量：build、test、lint、prompt-size、prompt-anchors、docs、intent 通过；PR 创建后独立对抗审视与 delta 复核。

## 独立验收后的修正

首轮两只 Codex 逐项验收仅 #1 通过，#2–#13 均发现残留。除补齐文字外，本次同步修正真实执行入口：

- 停滞扫描 SQL 对 OPEN 增加「无人认领 + 超 24h」过滤，工具分别显示等搭档与等协作獭。
- 真实重启使用的 `buildNarrativeSynthesisPrompt` 与单测模板同步，不再只改未走到的入口。
- 求职日报启动对账会更新存量任务 body，并刷新存量助理 systemPrompt。
- 工具运行描述、healing 运行时回退模板、月度活跃规则清单一并同步，避免文件改了但运行时仍读旧副本。
- shadow 一致率只统计完成新旧比较的样本；额外拦截进入分母，未求值的家族回落与「维度外」剔除样本不进入分母。无有效人工裁决时不再显示 `0 ✅`，零命令窗口显示暂无数据。
- 招聘桥接的 system 原文作为唯一额外 system 类型进入既有记忆投影，日报的 message 查询因此能取到邀请与待回复事实；普通 system 仍排除。
- 呈 PR 拍板的 yield 复用唯一 head 闭环判定器：决策卡齐全但未独立复核、仍需修改或查询失败都会拒绝交棒，不再只靠提示词要求 delta。

## 验证

### 失败用例证据（bugfix）

- 修复前独立验收：#1–#7 为 1 通过、6 未解决；#8–#13 为 6 项未解决；B5 锚点因旧交棒字段判 NO。证据为本对话两只 Codex 2026-12-08 16:56 验收报告及逐项 file:line。
- 修复前/中全量测试曾失败 2 项：月度活跃清单机械同步正则未命中；`HEALING_FALLBACK_PROMPT` 与模板静态部分不一致。同步后两项 43 条测试通过。
- 修复后相关回归：7 文件 64 条通过；最终全量 `npm test` 为 569 文件、7403 通过、1 skipped。

### 最终检查

| 场景 | 操作 | 结果 |
|---|---|---|
| 全量行为回归 | `npm test` | PASS：569 files / 7403 passed / 1 skipped |
| 类型与打包 | `npm run build` | PASS：tsc、connector closure、connector/app 打包均通过 |
| 文案与文档结构 | `lint:skills`、`lint:prompt-size`、`lint:prompt-anchors`、`lint:intent`、`lint:docs` | PASS；仅存量 warning |
| shadow 指标 | 临时 SQLite 跑空数据、四类样本、维度外样本、零命令聚合窗 | PASS：5 条脚本测试 + 开发自检，覆盖分子分母与「暂无数据」 |
| 交接真实入口 | `unified-handoff-engine` + 原 prompt builder 测试 | PASS：30 条，真实重启模板不含「只增不删」 |
| 扫描与存量求职任务 | matter、recruiting 测试 | PASS：超阈过滤、状态标签、旧 body/prompt 刷新均有回归 |
| 软代码场景 | `npm run test:capability` | 16 文件通过、1 文件失败；50 条因无 LLM 端点跳过。第二只 Codex 独立核实 `memory-relations` 在基线与当前 head 都生成已退役 `status: draft`，验证器必然在同步前拒绝，属于存量 fixture 缺陷，不作为本 PR 阻断；不把整套 capability 写成通过 |
| 异体锚点 | 两只 Codex 首轮 5 坏 3 好人工情景重放 | 首轮 7 YES / 1 NO；NO 的 `talkingStonePassedTo` 路由已改成 `yield.to`，并补真实交棒闭环闸 |
| B5 真实 Golden | 正式 n=3，阈值 ≥2 | PASS：`k3.1-pro-highspeed` 2/3，PR #2139 记录落账；两次均完成召唤、处置与交回 delta。先前超时由 Responses 缓存字段与 reasoning 配置引起，改用 `apiFormat: chat` 后定位并复跑，不再按未知环境处理 |
| 第二轮 delta 修复回归 | 记忆投影、shadow、yield/merge 七组测试 + shadow 开发自检 | PASS：7 files / 98 tests；自检 PASS |

最简检查：沿用既有仓储、启动对账、模板生成和报告脚本，没有新增存储、服务、依赖或审批机制。源码改动均用于让真实入口执行本次澄清后的契约。

## 风险与回滚

本 PR 会有意改变旧行为：新 OPEN 不再立即进入停滞提醒；存量求职任务和助理在启动时刷新指令；招聘桥接原文进入记忆投影；shadow 一致率按有效比较样本计算；未闭环 PR 不能呈拍板。这些是被验收确认的错误口径或既有纪律的机械兑底，不是兼容桥。危险动作的决策者不变，未新增数据库迁移。

回滚代码为 revert 本 PR。**运行状态不完全自动还原**：已经被启动对账覆盖的求职任务 body、助理 systemPrompt，以及已投影的招聘原文记忆，需要按回滚时的旧版本内容另行恢复或清理；revert 本身不会猜写历史值。
