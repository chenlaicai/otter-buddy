---
name: review-protocol
description: >-
  Use when: 对抗审视、delta 复核、审视报告留痕场景——PR 创建或方案落盘后组织独立审视时.
  Not for: 审视报告本身的写法与分级标准 → adversarial-review. 獭间意见冲突裁决 → conflict-resolution-protocol.
  Output: 完整审视循环（召唤检视獭 → 合规校验 → 逐条处置 → delta 复审 → 收敛/裁决/终审）.
  能力摘要：代码 PR 审视与方案审视两套协议的编排查表.
co_loads: []
category: reference
---

# 对抗审视协议

PR 创建（或方案落盘）后，交付不算完成——必须经独立审视。本 skill 定义审视循环的编排：召唤、处置、复审、收敛、终审。

## 触发

**触发条件**：PR 创建后或方案落盘后，组织独立对抗审视、组织 delta 复审、审视报告留痕时。

**排除**：审视报告本身的结构与发现分级标准 → `adversarial-review`（本协议要求检视獭先读它）。作者逐条处置的决策树细则 → `../adversarial-review/references/author-response-protocol.md`。

**输入**：
| 输入 | 必选 | 缺失时 |
|------|------|--------|
| 审视对象（PR 号或方案文档） | 是 | 停下来问搭档 |
| worktree 绝对路径（代码 PR） | 否 | 无 worktree 场景跳过 |

## 工作流

### A. 代码 PR 审视协议

适用于 code-implementation 完成后的 PR 审视。

1. **召唤检视獭**：召唤检视獭（见 `otter-summon` skill）。小獭只有 read 权限、且 cwd 是主仓（相对路径会解析到主仓旧代码），systemPrompt 中必须：
   - 要求其先 read `adversarial-review` skill 再动手
   - **worktree 只读纪律（2026-10-09 检视残留双实锤后补）**：检视獭在 worktree 内禁止 checkout/switch（含 detached HEAD）、禁止修改/新建/删除任何文件、禁止跑会留副作用的命令（构建产物/日志落盘）——静态核验只读，需要的临时材料落盘到 /tmp。检视结束前 `git -C <worktree> status --porcelain` 自检必须零输出，非零→当场归位并在报告中声明。实证：检视獭切 detached HEAD + 改语料文件未归位，worktree 成 dirty 状态卡死后续清理，清理端只能降级人工裁决
   - 附上审视对象：`gh pr diff` 全文（大 PR 可落盘成文件后给绝对路径；落盘到仓库外如 /tmp，勿写入 worktree 污染 git status）
   - 附上 worktree 的绝对路径——静态核验（对照测试文件、周边代码）必须以 worktree 内文件为准；主仓是 PR 合入前的旧代码
   - 附上本次测试与构建的运行结果（标注为实现者自报），供其静态核验
   - 附上同一 head 的 PR 标题与完整描述（`gh pr view --json title,body,headRefOid` 输出）——供检视者了解上下文并执行可读性检查；delta 审视时另需更新后的标题与完整描述，核对 Discovered Issues 节 issue 落实。没拿到哪项就标未核，不能用正文代替标题
   - **要求按 review state 决策表留痕**：有严重发现 → `gh pr review --request-changes`；delta 复核通过 → `--approve`；初轮仅建议发现待处置 → `--comment`。**单账号环境（实证）**：approve 与 request-changes 均被 GitHub 平台拒绝，全量降级 `--comment`，严肃结论以正文首行结论词为准，合并拦截靠 CI check + 大獭编排纪律（required reviews 已按搭档终裁回滚）；多账号环境接入后决策表直接生效。
2. **处置审视报告**：收到审视报告后，先校验报告合规性（含"本轮焦点"声明、发现分级、file:line 引用）——不合规直接打回重做，不合规报告不进入处置流程。然后按 `../adversarial-review/references/author-response-protocol.md` 的**作者处置协议**逐条回应（每条发现强制走决策树——回答"改了让系统变好还是变更差"，更好→本 PR 修复/建 issue，更差→带证据反驳；不作为不允许）：
   - 接受并修复
   - 反驳（必须附证据，空驳回等同未处置）
   - 部分接受
   - 呈搭档裁决

   不照单全收，也不空口驳回。反驳在对话内直接发给原检视獭，证据交换不消耗审视轮次。

   **批评→测试用例**：处置中发现行为类问题（可描述为消息轨迹/工具调用序列的期望行为，如「召唤前必须先 search_memory」「speak 后必须 yield」）时，优先将其沉淀为 golden 场景（`tests/capability/golden/`，含 good/bad 参考轨迹）——一次性修复只堵当前漏洞，永久场景防的是未来所有版本复发。非行为类发现（纯代码逻辑）走常规单测，不必强转（思想源 R20260828pntr §2.5：把尖锐批评转化为永久测试场景，比十篇反驳文章有价值）。
3. **复审循环**：修复后更新 PR，重新走审视（systemPrompt 不可更新：在消息中把新 diff 发给检视獭，或 dissolve 后重建）。第 2 轮起是 **delta 审视**——重建材料：上述全部材料 + 上轮发现清单 + 你的逐条处置（含更好/更差判断）+ 修复 diff + **同一 head 的当前标题与完整 PR 描述**（delta 审视需核对 Discovered Issues 节的 issue 落实并重读可读性）（轮次结构与检视者职责定义见 `../adversarial-review/references/review-loop.md`）
4. **收敛与终止**：审视循环按收敛判据运转（`../adversarial-review/references/review-loop.md`）：不设轮数上限，自然终止于"修复验证全部通过 + 无发现未处置（含建议级，发现必处置）+ 无阻断回归"；对立僵局 / 移动靶 / 僵尸循环任一信号 → 停止循环，呈搭档裁决。搭档作为决策者随时可加开检视轮或直接拍板。
5. **终审**：审视通过 → 呈搭档终审，交付才算完成。**呈终审前确认分支 base 未落后**：`git fetch origin <目标分支>` 后比对分支 base 与 `origin/<目标分支>` 的 commit 差——落后则先 rebase（`--force-with-lease` 推，R1 第 4 条放行）并重跑关键验证（CI 关键套件 / tsc / 本变更相关测试）；更新当前验证与追溯链接，把同一 head 的标题、完整正文和结果交检视者复核后再呈终审。Why：审视通过证明的只是「审视那一刻的 base 上没问题」，从审视通过到搭档拍板之间 main 可能又前进——外部项目「会师红」正是死在这个窗口（各自 CI 绿、合入后叠加出红）。平台分支保护（up to date before merging）是合并入口的硬闸，本条是 prompt 层双保险，不替代平台机制。**呈终审前必须核对发现处置表**：本轮审视的每条发现（含建议级）都必须有显式处置终态（修复+delta 确认 / 反驳成立 / 建 issue+登记 / 搭档裁决），终审简报中附「发现处置表」逐条列明发现 + 终态；有未终态发现 = 不得呈终审、不得请求合入。**呈终审前核对定稿编号（定稿改名模型，规则定型见 docs/README.md 路径格式节）**：呈终审时当前日期 ≠ 编号日期时，编号须顺延为当天（PR title + 文档路径 + frontmatter 三处同改，文档随 ID 迁至合入日目录，edited 触发自动重验），再呈终审——否则 squash 合入后 main 历史永久停在创建日。**呈终审后未即时合入时（跨日残余窗口）**：合入按钮在搭档手里，prompt 层能触达的最后一点是终审简报——终审简报「后续事项」段必须显式提示：「若隔日合入，合入前重核编号日期（当天 ≠ 编号日 → 重顺延三处再合入）」；不彻底消除（合入与呈审同刻才零窗口），残余靠简报提示 + 搭档合入动作覆盖。现场：跨日 PR 编号停在创建日被搭档抓出，检视两轮 delta 均「三处一致即过」漏检日期语义。**核对的最低操作定义**：逐条对照本轮审视报告的发现清单，验证每条终态属四类之一且证据链可达——修复有 delta 确认记录、反驳理由在对话留痕、issue 编号真实存在、搭档裁决有原话引用；任一条证据不可达 = 未终态，退回处置。Why：严重度分级是检视者单点判断，评错级别的兜底是处置表摆到搭档眼前（2026-10-14 现场：建议级发现被"可留可弃"措辞悬置后直接合入，搭档合入时不知道有一条发现悬着）。**终审发言必须附决策简报**（模板见 `references/decision-briefing.md`，SYSTEM.md R8）——只抛问题清单不附简报 = 裸奔拍板 = 违规。简报必含**汇报六要素**（这是什么事 / 要你干什么 / 背景 / 方案与关键决策 / 当前情况 / 后续事项）——其中「后续事项」必须显式呈报（残留/排期/衍生逐条列，没有就写「无」）：搭档合入前必须看到尾巴，不许合入后收尾时才说「还有个啥啥后续」（2026-10-16 搭档反馈的实锤痛点）——「没说」与「没有」不可区分就是信息黑洞。**平台限制适配（own PR）**：GitHub 禁止对自己创建的 PR 发 request-changes——本仓库 PR 由机器人账号创建时，检视獭将 state 决策表的 request-changes 降级为 comment + 报告首行标注结论（如「结论：request-changes（平台限制 own PR，comment 等效）」），处置流程照常走，结论效力不打折。

### B. 方案审视协议

适用于 requirement-analysis 完成后的方案审视。

1. **召唤检视獭**：召唤检视獭（见 `otter-summon` skill），其 systemPrompt 中必须：
   - 要求先 read `adversarial-review` skill 再动手
   - **worktree 只读纪律**（同 A 协议第 1 步：禁 checkout/改文件/副作用命令，结束前 status 自检零输出）
   - 附上方案全文，或方案文件在 worktree 内的绝对路径（小獭 cwd 是主仓，相对路径会解析到主仓旧代码）
2. **处置审视报告**：收到审视报告后先校验合规性（含"本轮焦点"声明、发现分级、file:line 引用），不合规直接打回重做——与代码 PR 审视同款门禁。然后按 `../adversarial-review/references/author-response-protocol.md` 的**作者处置协议**逐条处置（每条发现强制走决策树——回答"改了让系统变好还是变更差"，更好→修订/写待办，更差→带证据反驳；不作为不允许）：
   - 接受并修订
   - 反驳（必须附证据，空驳回等同未处置）
   - 部分接受
   - 呈搭档裁决

   不照单全收——检视者 fresh eyes 但上下文浅，误读要靠你的证据驳回；也不空口驳回。纯技术取舍你自行拍板并记录理由；涉及产品方向、资源投入或对外承诺的，呈搭档拍板（修复 / 接受 / 搁置）
3. **复审循环**：按结论修订方案并复审。第 2 轮起是 **delta 审视**：把上轮发现清单 + 你的逐条处置（含更好/更差判断）+ 修订 diff + **更新后的方案文档**（delta 审视需核对建议发现是否写入待办/决策史节，标注段落定位）发给检视獭（轮次结构与检视者职责定义见 `../adversarial-review/references/review-loop.md`）。复审按收敛判据运转：不设轮数上限，自然终止于"修复验证全部通过 + 无发现未处置（含建议级，发现必处置）+ 无阻断回归"；对立僵局 / 移动靶 / 僵尸循环任一信号 → 呈搭档裁决。
4. **决策史回写**：决策史回写文档——每道题的结论和理由留痕。

以上走完，方案才算定稿，才可进入实现阶段。

**通用约束**：审视者必须独立于实现者——自己写自己审等于没审。搭档明确表示"跳过审视/不用审"时，记录该决策后放行。

## 产出

| 产出 | 下一步 | 执行者 |
|------|--------|--------|
| 审视循环闭环（收敛或裁决） | 呈搭档终审（附决策简报，`references/decision-briefing.md`） | 搭档 |
| 裁决记录（僵局场景） | 留痕后执行裁决 | 大獭 |

## 参考

- `../adversarial-review/references/author-response-protocol.md` — 作者处置协议（决策树 + 四分类）细则
- `../adversarial-review/references/review-loop.md` — 审视轮次结构与收敛判据
- `references/decision-briefing.md` — 决策简报模板（呈终审 / 呈裁决 / 一切 yield to user 请求拍板时刻必附，SYSTEM.md R8）
- `references/templates/` — 议题汇报卡模板库：决策通报卡 / 方案对比卡 / 复盘报告卡——L2 决策出 html-card 时套用，写卡前必调 `get_html_card_contract`
