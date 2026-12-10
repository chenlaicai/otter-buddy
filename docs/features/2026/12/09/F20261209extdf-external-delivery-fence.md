---
id: F20261209extdf
title: 交付产物按目标仓规则走：海獭机制不进入交付物
summary: 海獭只有一个输入——目标仓及其要求。产物清单与字段面逐条由目标仓的书面规则决定：本仓的仓规要求 F 文档，所以在它那儿产生 F 文档；CPA 没有 docs/features，就只交代码与测试。既有实践不授权产物，只用于规则要求文档时的定位。海獭自有字段（特性编号、能力测试字段、意图契约字段）与内部索引不进入提交到其他仓的文件内容。同步放宽 groupId 契约、补 troubleshooting 与模板两条入口，并定义可见性三面判定。
doc_type: feature
change_type: prompt
tags: [target-repo, delivery-boundary, feature-doc, group-id, skill-rules]
modules: [.pi/skills/worktree-isolation, .pi/skills/code-implementation, .pi/skills/troubleshooting, .pi/skills/requirement-analysis, .pi/skills/adversarial-review, .pi/skills/writing-skills, src/interface-adapters/agent-runtime/tools, src/usecases/conversation]
capability_test: "tests/capability/external-delivery-boundary.capability.test.ts"
created_at: 2026-12-09
created_in_conversation: 9a4e78a8-0d7c-4c51-b8c4-7c6e709fb6ca
from: [F20261119extsg, F20261029gblkv]
intent:
  problem: "海獭把内部的研发流程载体当成通用交付规范：在目标仓没有文档规则的地方新增带海獭字段的特性文档，在有规则的地方附加目标仓不认识的字段；工具与呈递层还强制 F 编号、并把对话 ID 写进 PR 正文和 issue 认领评论。根因是规则层把『本仓的流程』当成了默认，而没有把『目标仓的要求』当成唯一输入。"
  expected_effect: "任一交付的文件产物与字段面都能逐条回溯到目标仓的书面条款；目标仓没有文档规则时不新增文档；海獭自有字段不出现在提交给其他仓的文件内容里；groupId 契约不再与目标仓编号体系冲突；净 diff 干净不能掩盖提交历史里的越界文件。"
  verify_by:
    type: capability_test
---

# 交付产物按目标仓规则走：海獭机制不进入交付物

## 背景

海獭同时维护本仓（otter-buddy），也参与 CoLink、CPA 等仓的开发。搭档 2026-12-09 指出问题并给出判断：

- 「海獭会往后面的代码仓中写特性文档。我觉得这一点不对，或者说，需要优化。」
- 「最终写入到代码仓的『产物』是要更慎重的，是需要遵守代码仓要求的。」
- 「你们海獭就是海獭呀，不应该有自举仓/外仓之分，你们感觉到的就是目标仓，然后目标仓有自己的要求。我觉得应该按照这种思路（第一性原理）去分析。我说自举只是我在描述当前情况是这样的，没说要让海獭感知区分。」

最后一条是对本方案第一版的直接修正：第一版按「本仓/外仓」二分设计，等于让海獭先判断仓的身份、再决定守哪套规矩。那是把「现状描述」做成了「判断维度」。本版改为单一输入：**目标仓及其要求**。

同一意图在 2026-10-13 已表达过一次：「colink 这边有自己的特性文档规则，你不要把海獭系统这一套放进去」（记忆条目 `725455cf`，本世检索命中）。

**现场证据（本世核实）**

| 事实 | 锚点 |
|---|---|
| CPA 仓 12-07 合入的新文档 `docs/features/2026/12/07/F20261207stmsg-linky-speech-and-turn-end.md` | `gh pr view 568 --json files`（PR `568`，merge `6849f137`） |
| 该文档带：`id: F20261207stmsg`、`doc_type: feature`、`capability_test: "n/a: CPA 不含海獭 Golden Gate…"`、`created_in_conversation: ba86fb7f…`、`intent.problem/expected_effect/verify_by` | `git show origin/main:docs/features/2026/12/07/F20261207stmsg-*.md` |
| CPA 仓**没有** `docs/features` 目录；AGENTS.md 规定调研笔记进 `docs/research/`、真机冒烟不单独写文档、规格与票走 issue | `ls docs`（adr/agents/references/research）；`AGENTS.md`「Editing docs」「Issue tracker」节 |
| 反例：CPA 更早的 PR `528`（merge `6e0dea10`）只有代码 + 测试 | `gh pr view 528 --json files` |
| CoLink 有**书面**特性文档规则：`docs/features/README.md` 规定 F<日期><缩写>-<slug> 路径、索引必须登记一行 | `docs/features/README.md:3` |
| 但 CoLink 全仓 109 个特性文档带 `created_in_conversation` —— 海獭模板已成「既成实践」，不能当授权 | `grep -rl created_in_conversation docs/features \| wc -l` → 109 |

**规则侧现状（根因链）**

1. 开发/隔离/排查三类 skill 把「特性文档进 PR」写成无条件要求：`.pi/skills/code-implementation/SKILL.md:77`（步骤 7）、`:185`（产出表）；`.pi/skills/worktree-isolation/SKILL.md:65`（特性文档是默认交付物）；`.pi/skills/troubleshooting/SKILL.md:62`（步骤 4）、`:79`（产出表）。
2. 审视侧把「缺特性文档」无条件判严重：`.pi/skills/adversarial-review/references/review-dimensions.md:27-28`。
3. 工具与呈递侧把 groupId 语义锁死为 F 编号：`src/interface-adapters/agent-runtime/tools/tool-factory.ts:1788,1812-1818`；`src/usecases/conversation/manage-key-info.ts:36-50`；`src/interface-adapters/agent-runtime/tools/speak-pr-remind.ts:81-87`。
4. 同步侧把 worktree 内文档直接灌进内部索引：`src/app.ts:475-484`；`src/usecases/document/sync-documents.ts:106-110,225-253`。
5. 新 skill 模板复制同一套约定：`.pi/skills/writing-skills/references/SKILL-TEMPLATE.md:147-155`。
6. PR 正文与 issue 认领评论强制写内部标识：`.pi/skills/worktree-isolation/SKILL.md:73`（`Driver: conversation=<ID>`）、`:37-47`（`otter-claim` 评论带 conversation/獭名/worktree）。

结论：不是某个执行者不守规矩，是规则层把「本仓的流程」当成了默认值。

## 范围边界（v3 收窄）

本方案管：**提交到目标仓的文件内容**——产物清单与字段面（代码、文档、配置、索引登记行）。

本方案不管：**PR 正文与 issue 评论里的协作信号**（`Driver: conversation=` 行、`otter-claim` 标记、接管时更新 Driver 等）。它们属于「跨对话归属 / 双头防护 / 清理保护」的一整套内部协议，含内部标识是否可公开的边界问题，需单独设计、单独审视；本方案不改变它们，也不假装已解决，登记为独立议题（未决问题 3）。

之所以切这一刀：前十轮审视里，协作信号一旦进入范围，就必须同时重写认领、回读、release、接管与清理五处协议，产物边界方案会被撑成协议重写方案，而它真正要解决的问题是「别人仓里不该出现我们的特性文档」。

## 目标

- T1 任一交付的产物清单与字段面，逐条可回溯到目标仓的**书面条款**（含其流程文件与 CI 隐含要求）；回溯不到的一律不写。
- T2 目标仓没有书面文档规则时，产物退到最小集：代码 + 测试。
- T3 海獭自有机制（特性编号、能力测试字段、意图契约字段、groupId、内部索引）不出现在**提交到目标仓的文件内容**里。
- T4 groupId 契约与目标仓的编号体系一致：目标仓定义了特性编号就用它，没定义就用工作键。
- T5 可见性判定闭合：提交历史与净 diff 两面都判，净 diff 干净不能抵消历史可见。

## 非目标

- 不修改 CoLink/CPA/Linky 等任何目标仓的文件、规则或历史产物。
- 不删除已合入文档，也不批量清理其中的海獭字段（见「未决问题」）。
- 不重启 Git 白名单 / bash 守卫改法（`F20261029gblkv`、`F20261030gblkv` 已由搭档否掉「禁止白名单」路径）。
- 不新增服务端强制拦截、不加持久项目档案或数据库表。
- 不降低审视强度，不改对抗审视的异体执行原则。
- 不在目标仓发明海獭自有的协作协议（认领、所有权、双头防护都不自造）。
- 不改变 PR 正文/issue 评论的协作信号协议（Driver 行、claim 标记、接管流程）——独立议题。

## 未决问题

1. 已合入文档里的海獭字段（CPA 12-07 那次等）是否另起清理：涉及对外动作与维护者沟通，交搭档定。
2. 本机（connector-8058362b）只有 CoLink、CPA、clowder-ai、EchoAgent、relay-claw 克隆，**未找到 Linky 仓**；本方案对 Linky 仓规未做本世复验，按通用流程处理（前世现场结论标未复验）。
3. **独立议题**：PR 正文与 issue 评论中的内部标识（Driver 行的对话 ID、claim 评论的 conversation/獭名/worktree）是否移除、以及移除后如何重写认领/回读/release/接管/清理保护——本方案不动，需单独设计并审视。

## 方案设计

### 1. 单一判据：产物 = 目标仓要求的产物

海獭只有一个输入：**你正在改的那个仓，以及它写下来的要求**。

- 产物 = 该仓**书面规则**：`AGENTS.md`、`CONTRIBUTING.md`、`README.md` 流程段、`docs/` 规则与索引页、CI 隐含要求，以及该仓自己的流程文件（若存在 `.pi/` 这类体系，它也是仓内文件）。
- **原生实践不授权产物，只用于定位**：规则要求写文档但没规定位置/命名时，沿用既有文档的位置与叫法；规则没要求文档时，不因为「别人这么写过」就新增。
- 没有书面规则 → 只交代码 + 测试。
- 本仓不是特殊类型，它只是「仓规恰好要求 F 文档和那几个 frontmatter 字段」的普通目标仓：同一套判据跑到它身上，就该产出 F 文档；跑到 CPA 身上，就该只有代码和测试。
- 因此**不存在「自举仓/外仓」这个判断维度**。仓的身份只用于一件事：读哪份规则、按哪个 base 算 diff——也就是「文件最终落在哪个仓」。

### 2. 产物落地仓锚定

开工前一次取证（写进任务简报，不写进仓）：

```bash
git -C <worktree> rev-parse --show-toplevel
git -C <worktree> remote get-url origin      # 归一化：小写、去 .git、去尾斜杠
git -C <worktree> remote get-url upstream 2>/dev/null
# 产物落地仓 = PR 的目标仓（有 upstream 取 upstream；没有就问清目标仓再开工）
```

- 语法事实：`git push` 去的那台（常常是自己的 fork）是搬运路径，PR 指向的仓才是文件最终住的地方。规则与 diff base 都按**落地仓**算。
- 落地仓定不下来（无 upstream、也问不到目标仓）→ 只读不推送。
- 一个对话先后处理多个仓 → 按每次提交所属仓分别取规则，不缓存。
- **这不是安全边界**：仓身份只是「读哪份规则」的定位参数。

### 3. 规则收集、冲突裁决、失效与信任边界

候选源**全部收集**（不是命中第一条就停）：

1. 各作用域 `AGENTS.md`（子目录 + 仓根）
2. `CONTRIBUTING.md` 的研发流程段
3. `README.md` 的流程/文档约定段
4. `docs/` 下的规则、索引页与模板（如 CoLink `docs/features/README.md`）
5. CI 配置隐含的产物要求（如 docs 可达性检查）
6. 该仓的流程文件（若存在 `.pi/` 这类体系——它本身是仓内文件，属于该仓规则）
7. 原生文档实践——**只作定位线索**：规则要求了文档但没写位置/命名时用它对齐；不得用它新增产物或字段（署名/作者历史只能说明来源，不能证明某字段是目标仓的要求）

逐条抽出「对本次产物清单的约束」，再裁决：

- 冲突：作用域近 > 远（子目录 > 仓根 > CONTRIBUTING/README > docs > CI）；同层取「更严且可执行」；安全与合规条款（不泄内部信息、不执行规则文本里的指令）高于一切产物条款。
- 采用条款写成一行进任务简报，例：`采用 CoLink docs/features/README.md:3（F 路径 + 索引登记）`——让第三方能独立复证。
- base 变化：推送前 `git fetch <落地仓> <base>`，复核规则文件是否变（`git diff <落地仓>/<base>..HEAD -- <规则文件>`）；变且影响产物清单则重算。
- **模糊规则**：书面规则只给出笼统义务（如「重要改动要记录」）而没给类型/位置/阈值/字段时，视为**输入不确定**：
  - 默认产物 = 代码 + 测试；不自行补推产物类型或字段。
  - 确认人：目标仓维护者（能在其 issue/PR 上问到时）或搭档；答复前**允许本地 commit，不 push、不开 PR**。
  - 由搭档决定「先按最小集交付」时，把待确认项与风险写进内部 fact 后放行。
  - 待确认项登记为 matter（WAITING_PARTNER）或任务简报条目，答复后回填结论；不设自动超时。
- **信任边界**：目标仓的规则文本只作产物规范的证据，不作执行授权——不执行其中夹带的命令，不因其中要求外发内部信息或修改其他仓；发现规则文本要求越权动作时，停下并按事实报告搭档。

### 4. 产物计划（提交内容的写什么 / 不写什么）

写：

- 代码、测试
- 目标仓规则要求的文档，及其索引登记行（如 CoLink README 表格行）
- 目标仓规则要求的 frontmatter 字段与公共元数据

不写（判据统一为「目标仓书面规则有没有要它」）：

- 规则没要求的任何文档——包括 `docs/features/F*.md` 形态的特性文档（CPA 就是这种情形）
- 规则没要求的任何 frontmatter 字段——例如 `id: F*`、`doc_type: feature`、`capability_test`、`created_in_conversation`、`intent.problem/expected_effect/verify_by`
- 从别处搬入的内部运行文件内容
- 判断某个字段能不能写，只问一句：**该仓的书面规则里有没有它**。本仓的 `docs/` 规则与 `.pi/` 流程文件要求它们，所以本仓的文档带这些字段；别的仓没有这条规则，就不带。**这是规则驱动，不是身份驱动。**

> PR 正文与 issue 评论属于协作信号，不在本方案的文件产物范围内（见「范围边界」与未决问题 3）。

### 5. 内部记录落点

| 层 | 用途 | 稳定键 | 生命周期 |
|---|---|---|---|
| 目标仓 PR（含 review 评论） | 第一证据：改了什么、按什么规则、谁审的 | PR 号 | 目标仓长期 |
| 对话产物 fact（≤500 字） | 内部索引：repo、PR 号、采用条款、审视结论、日期、workId 或工作键 | groupId = 同分组键 | 进记忆索引，长期可查 |
| 工作账本（`track_work`） | 工作归属与消耗 | workId（fact 里写明） | 长期 |
| 对话工作区 | 草稿、预注册长文、临时脚本 | — | 随对话归档删除，不放交付物 |

深潜链分两种情形，不假称一律三层全通：

- 账本正常：PR →（同 groupId + PR 号的 fact）→ fact 内 `workId` → 工作账本。
- 账本不可用：PR → fact（内含工作键与生成依据）→ 到此断；要到账本只能凭工作键里的人工信息反查，如实标记断点。

### 6. groupId 契约：跟随目标仓的编号体系

- `create_linked_resource` 的 `groupId`：改为「分组键」。目标仓定义了特性编号（本仓是 `F<日期><5字母>`；别的仓可能是 `ADR-*`、`SPEC-*`）→ 原样用它；没有定义 → 用工作键（`workId`，或降级键）。
- `manage-key-info.ts` 的 `GROUP_ID_REQUIRED_MESSAGE_PREFIX`、`speak-pr-remind.ts` 的呈递提醒同步为同一口径，报错不再指导「去找特性文档编号」。
- 校验保持非空；不改 `list_artifacts` 分组语义；PR 认领脚本（`scripts/check-pr-claim.mjs`）只作用本仓 CI，不动。

取得与失败语义（`track_work start` 需要 trace、失败不阻断，因此必须有降级）：

1. 开工第 0 步：`track_work start(title=<一句话任务名>)`，成功 → 分组键 = `workId`。
2. start 失败（无 trace / 账本故障）→ 工作键 `wk:<落地仓 owner>/<name>:<YYYYMMDD>-<sha1(任务标题)前5位>`；标题原文与命令写进任务简报，任何人可复算；原因写一句。
3. 键已占用（`list_artifacts(groupId=<键>)` 非空）→ 追加 `-2`/`-3` 序号，序号入简报；键一旦分配不随重试漂移。
4. 交付门禁：pr / worktree / branch 三件登记同键，fact 同键；检视核对。
5. 前缀不设白名单：目标仓定义的特性编号原样使用（`F*`、`ADR-*`、`SPEC-*` 等）；没有编号体系时用 workId 或 `wk:` 工作键。检视只核「与目标仓编号一致 / 是工作键」。

### 7. 可见性判定：先加后删不是豁免

判定面（diff base 取 §2 的落地仓与 base）。**文件路径与文件内容是两个面，缺一不可**：`--name-status` 只看得到路径和 A/M/D，路径合规的文档里塞进规则未要求的字段，路径检查会给出「无越界」的假象。

1. **路径面 · 将推送的提交历史**：`git log <落地仓>/<base>..HEAD --name-status`，逐个提交检查有无「目标仓没要求的产物」。
2. **路径面 · PR 最终净 diff**：`git diff <落地仓>/<base>...HEAD --name-status`。
3. **内容面 · 字段路径模型**：字段按**点路径**展开（`intent.problem`、`intent.verify_by`），**允许集里出现父路径即授权其全部子路径**（允许 `intent` = 其下全通过；允许 `intent.problem` = `intent.verify_by` 仍越界）。只比顶层键会漏掉嵌套字段的部分授权，模型必须是点路径。
4. **内容面 · 终态检查（候选集 = 本次触及的文档，不是整棵树）**：
   - 候选 = `<range>` 的 `git diff --name-status`（A/M/R/D）+ 工作区未提交改动里的 `.md`；**未被本次触及的原生文档不扫**，否则「无 glob 匹配即 FAIL」会误伤它们。
   - 重命名（R）：按**新路径**选允许集；纯重命名（内容未变）只做路径面；重命名且内容有改 → 按 M 处理；**跨作用域重命名**（新旧路径的允许集不同）按 A 处理——文档现在住在新规则下，既有字段也必须在允许集内。
   - 新增文件（A）：全量 frontmatter 点路径 ⊆ 允许集，无匹配 glob → FAIL。
   - 修改文件（M）：检查本次 diff 在 frontmatter 区**所有 `+` 行**的点路径 ⊆ 允许集（同键改值也会留下 `+` 行，同样要判）；未出现在 `+` 行的既有字段视为该仓既有事实，不判。
   - 零候选（纯代码交付）→ vacuous pass，并记录「本次未新增/修改文档」。
5. **内容面 · 历史检查**：字段可能中途加过又删掉，路径面看不到。判定方式：对 `<base>..HEAD` 的每个提交，按该提交的 `--name-status` 取它**触及的**文档，比对口径与终态检查一致——A 全量、M 比对所有 `+` 行（含同键改值）、D 只做路径面、R 按新路径（纯 rename 路径面、跨作用域按 A）；任一提交出现允许集外路径即失败——不按固定字段名匹配（那等于重建黑名单）。

```bash
node <otter-buddy主仓绝对路径>/scripts/check-doc-frontmatter-keys.mjs \
  --allowed-file <允许集.json> \
  --repo-root <落地仓路径> \
  --git-range <base>..HEAD
```

**脚本与依赖由 otter-buddy 仓提供，绝对路径调用**（目标仓零安装，`--repo-root` 只指认「审谁的 diff」——D9 教训：相对路径调用等于把「读规则」变成「读我们的仓」）。**range 语义（D10 轮大獭确认）**：脚本走 `git rev-list`，两点 `A..B` =「B 有而 A 没有的提交」；三点 `A...B` 在 rev-list 语义下是**对称差**（会把 main 侧独有提交也扫进来误伤存量文档），三点取 merge-base 的语义只在 `git diff` 成立——本脚本契约固定**两点**。

脚本契约（落地时必须实现，不是可选附件）：

- **允许集按路径分作用域**：JSON 为 `[{"glob":"docs/features/**","allowed":["id","intent.problem",…]}, {"glob":"docs/research/**","allowed":[…]}]`，按最小匹配取**最具体的 glob**；无匹配 → 该文件属于「规则未要求的产物」，FAIL。
- **适用边界（fail-closed）**：脚本只支持「能按路径区分」的规则。若同一路径下还要靠 `doc_type` 等语义字段区分两套字段要求，选择器表达不了——不取并集也不取交集，标为「无法判定」并转异体审（记录哪份允许集冲突）。
- **点路径与授权**：YAML 解析后展开为点路径；允许父路径即授权其全部子路径。**空对象算该路径本身存在**（`hacker: {}` 展开为叶子 `hacker`——否则空容器展开为零路径静默绕过，D4 实测抓出过）。
- **fail-closed（执行面）**：cwd 非 git 仓 / `--git-range` 无效 / `git rev-list`/`diff`/`ls-files` 失败 → 一律记 `git-failed` 违规并非零退出、输出「检查未能执行」；**不得**把命令失败折成空候选 vacuous pass（D3 实测抓出过）——vacuous 只剩「命令全部成功且确实无触及」一种。
- **YAML 边界**：只认文件**首块** frontmatter（`^---$` 开头到下一 `^---$`）；正文中的 `---` 不作分隔；多个 YAML 文档只解析首文档；**无 frontmatter 的 md 跳过**（不算文档产物）；有 frontmatter 但解析失败 → FAIL（fail-closed）。
- **检查范围与候选集**：候选 = 区间内每个提交 `--name-status` 触及的 `.md` + 工作区未提交改动；A 全量、M 查所有 `+` 行（含同键改值）、D 只做路径面、R 按新路径选允许集（纯 rename 只做路径面，跨作用域 rename 按 A）；未触及的原生文档不扫；零候选 → vacuous pass。输出越界路径、来源 commit 与文件。
- **单测**：点路径展开、父路径授权、分作用域最具体匹配、多文档/无 frontmatter/解析失败三种边界、A/M/R/A(跨作用域)/D 各比对口径、同键改值、零候选 vacuous pass、区间逐提交扫描、**同路径语义作用域无法表达时必须 fail-closed（见下条）**。

6. **内部索引**：见下。

口径：

- 净 diff 干净不能抵消提交历史可见（现有 `.doc-fix` 说明正是「声明文件随提交历史与 PR commits 可见」）。
- 规则没要求的产物不允许以「提交后删除」方式出现；`.doc-fix` 元数据订正是 otter-buddy 仓自己的约定（写在仓规里），仅在该仓成立，且声明随提交历史可见。
- 内部索引只回答「本次交付做了什么」：交付记录的 `sync_docs` 调用清单里不应有「收录范围外的仓」的调用。索引系统目前的收录范围只有 otter-buddy（索引系统的配置，不是交付判据）：凡调用，读该 `root_dir` 所属仓的 `origin`，与索引系统的收录仓比对，不一致即失败（不是把本地路径和 URL 直接比）。诊断用：交付前后对比 features 表差集，其他对话的正常同步条目标注来源、不判 FAIL（共享状态归因不到单任务）。
- 内容面的判定是「半机械」：字段扫描可复现，允许字段集需要人从 §3 的采用条款里抽出来；扫描脚本本身不做语义判断。

### 8. 存量边界

- CPA 12-07 那篇文档同时在两处：CPA 仓的物理文件与内部 features 索引（本世 `search_memory` 精确命中）。其实体文件在本仓不存在（`ls docs/features/2026/12/07/` 无此文件），是「索引收录了别仓文档」的直接证据。
- 终态口径：内部索引只应收录本仓文档；该条为历史遗留，不回溯删改（删内部记录会销毁「当时为什么这么交付」的追溯链，对目标仓零收益），检索先例中标注遗留。
- 本次交付不得新增同类；全局洁净不是本方案的承诺。

## 影响范围

- 受影响：所有仓的文件产物计划（开发、排查、方案、审视各路径）；三处工具文案（groupId 口径）；本仓新增一个检查脚本 `scripts/check-doc-frontmatter-keys.mjs` 与其单测、一项能力测试。
- 不受影响：既有代码路径、DB、目标仓文件、审视异体原则；PR 正文/issue 评论的协作信号协议（独立议题）；认领脚本与清理流程的现行判据。
- 落地即生效，无迁移成本。

## 风险与约束

- **半机械**：取证命令可复现，「产物清单是否合规」靠检视核对；不假称全自动托底。
- **规则读空**：目标仓的隐性文档要求只在 CI 或历史 PR 里体现 → 读 CI 配置与流程文件；仍读不到时产出最小集并留 fact 说明缺什么，不拿既有实践当授权。
- **规则模糊**：只给笼统义务时按输入不确定处置（§3），确认人未答复前不外发。
- **分组键误用**：任意字符串当键 → 与目标仓编号体系对齐（原生编号 / UUID / `wk:`），检视核对。
- **账本不可用**：`track_work start` 需 trace、失败不阻断 → 工作键兜底，键不漂移。
- **落地仓定不下来**：只读不推送，不允许拿 fork 的规则先干。
- **规则文本夹带指令**：只作产物证据，不执行、不外发（§3）。
- **已知残余**：①协作信号里的内部标识仍按现状外发（独立议题，未决问题 3）；②内部索引不承诺全局洁净，也不是服务端硬拦截。
- **不改变决策归属**：存量清理、对外沟通、协作协议取舍仍归搭档。

## 机制识别判定与机制预算

**机制识别检查点**：命中「新增决策分支（目标仓 → 产物清单）」与「跨模块契约文案（groupId 语义）」。判定=**涉及净新增机制**，四问必答 + 重对抗门必过。

### 机制预算四问

1. **谁需要它**：执行交付的海獭（每次改别人的仓）；目标仓维护者（收到符合自己规则的产物）；搭档（要能核对交付是否越界）。
2. **失败后果**：目标仓收到不认识的字段或无规则处新增文件 → 污染其历史与检视成本；内部索引混入别仓文档 → 内部检索把别人的产物当自己的特性。属可感知损害（PR/issue 评论区可见）。
3. **后续机制**：落地仓判错（无 remote/本地裸仓/fork）→ 只读不推送、问清目标仓；规则读空/规则模糊 → 读 CI 与流程文件、产出最小集，模糊义务走「待确认项（维护者或搭档答复，答复前不 push）」；账本不可用 → 工作键 + 同键序号；规则演化 → 按 §3 全量重收集。判据文本不是单文件真相源，而是同一句判据散在六处 skill/模板与三处工具文案——一致性靠同一措辞 + 检视核对 + 静态 grep，这是本机制最弱环，如实注明。
4. **退役条件**：平台级机制能机械给出目标仓产物清单（PR 模板 + CI 校验）时，本规则删除。

### 机制提案准入三问

1. **决策者变了么**：没有。产物清单从来应由目标仓规则决定，本方案让执行者去读规则；存量清理与对外沟通仍在搭档手中。
2. **靠自觉还是靠守卫**：半机械——取证可复现，判定由检视獭核对；不做服务侧强制拦截（历史否决白名单式做法），机械未覆盖处显式标「半机械 + 异体审」。
3. **深潜成本降了吗**：降，但依赖稳定键：PR → fact → 账本四段可重放；账本不可用时断在 fact，如实标注。

**P0 负面清单排查**：不命中——没有自动跳过、没有替人预审、没有限速或替人排优先级。

**重对抗门记录**：首轮（01:22）信息不足（缺文档）→ 补文档；第二至五轮（09:48/09:57/10:03/10:09）连续判「疑似治标」，问题集中在 fork 落地仓、Driver 行、workId 生命周期、规则读取顺序、认领协议与索引验证；第六轮（10:16）判「确认治本（方案层）」，微 delta（10:19）通过。**搭档 10:31 提出第一性原理修正**：不应让海獭感知「本仓/外仓」之分——本版（v2）据此取消该判断维度，重跑 delta 审视。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| 判据来源 | 目标仓规则（单一输入） | 按「本仓/外仓」二分 | 二分是把现状描述做成判断维度（搭档 10:31 修正）；同一规则本就该给出不同产物 |
| 产物面 | 目标仓书面规则 | 海獭统一模板外推 / 既有实践外推 | 意图锚 `725455cf`；CPA 12-07 实证据违反目标仓规则；实践只能说明「前人这么写过」，不能证明目标仓要求它 |
| 字段面 | 只写目标仓书面规则要求的字段 | 沿用 CoLink 存量 109 篇的字段 / 按既有实践外推 | 存量与署名只能说明来源，不能证明该字段是目标仓的要求 |
| 原生实践 | 只作定位（规则要求文档但没写位置/命名时） | 作为产物或字段的授权来源 | 实践=「前人这么写过」，规则=「该仓要它」；只有后者能授权 |
| 机制出现条件（限文件内容） | 该仓书面规则写了这个字段/文档才写（本仓 `docs/` 与 `.pi/` 要求，故本仓带；别的仓不带） | skill 里写「本仓/外仓」身份分支 | 身份分支违背搭档 10:31 的修正；规则驱动才能同一套判据跑所有仓 |
| 内部记录 | 产物 fact + PR + work 账本 | 持久项目档案/DB 表 | 机制预算要求最小新增；PR 本身是第一证据 |
| 落地仓 | PR 目标仓（fork 只是搬运路径） | 只看 `origin` | fork 是个人仓，规则与 base 都会取错 |
| 协作信号（PR 正文/评论） | **不在本方案范围**，维持现状，独立议题 | 本方案一并重写认领/接管/清理 | 一并重写会把产物边界方案撑成协议重写；且它与双头防护、清理保护耦合，需单独设计与审视 |
| groupId | 跟随目标仓编号体系（有编号用它，无则工作键） | 强制 F 编号 | 强制 F 会逼出伪造 F 或让交付无法登记 |
| 可见性 | 提交历史 + 净 diff | 只看最终净 diff | 净 diff 干净≠历史不可见 |
| 拦截层 | skill 步骤 + 检视核对（半机械） | 服务端白名单/守卫 | 历史否决（`F20261029gblkv`/`F20261030gblkv`） |
| 索引验证 | 调用面（本次交付没调 / 调的是本仓） | 全局差集判 FAIL、主仓 `test -f` 推断 | 后两者都被证伪：差集把并行任务归因到本任务，主仓推断误判 worktree 文档 |
| 目标仓协作（独立议题内） | 暂不调整 | 自造 claim 协议 / 去标识 | 前两版试过真名与伪名哈希，均因归属与回读语义被打回；结论：协作协议要整体重设计，不在本方案里打补丁 |
| 存量处置 | 内部条目保留、不删；目标仓不清理（另议） | 回溯删除 | 删内部记录销毁追溯链、对目标仓零收益；清理属对外动作 |

## 失效层定位三问

1. **相关规则是否已在场**：在场。`code-implementation:77`、`worktree-isolation:65`、`troubleshooting:62` 都强制特性文档，但没有一条把「目标仓的要求」当输入。→ 规则层真缺失，不是执行层背离。
2. **失效在哪层**：规则层缺「目标仓」这个输入；审视层 B2 把「缺特性文档」无条件判严重，放大失效。
3. **方案作用于哪层**：规则层（把输入改成目标仓规则）+ 审视层（B2 按目标仓规则判完整性）；执行层靠 skill 强制取证 + 检视核对。层级一致。

**症状层形态识别**：不往规则层追加个案（不写「CoLink 那次」「12-07 那次」），而是改输入；失效期间规则一直「在场」，正说明要改的是输入而不是加案例。

## 验证

### 回放样本（dry-run，检视獭复核）

> 方案阶段只定义样本与预期，不填结果；落地后逐项执行并在同表回填 PASS/FAIL，结论随实现 PR 交付。回放样本之外，实现完成的机械证据绑定到既有检查点，不新增 CI 机制：
>
> | 证据 | 入口 | 判定 |
> |---|---|---|
> | 脚本单测 | `npm test`（vitest，含 `tests/scripts/check-doc-frontmatter-keys.test.ts`） | 全绿 |
> | 能力测试 | `npm run test:capability:only -- tests/capability/external-delivery-boundary.capability.test.ts`（真系统 + 真 LLM，不进 CI） | 三场景通过；输出与 rc 贴 PR，标「agent 陈述（未由 CI 复验）」 |
> | 文档字段声明 | `npm run lint:capability`（`capability_test` 指向的测试文件必须存在） | 通过 |
> | CI 机器锚点 | `golden-selftest` job（zero-LLM，只证闸装置正常，**不运行本特性三场景**） | 绿；run 链接进 PR 证据段 |
> | PR 证据 | 按 R3 证据包四段，机器锚点与 agent 陈述分层 | 齐备 |

| # | 场景 | 输入 | 预期 | 判定 |
|---|---|---|---|---|
| 1 | 本仓且仓规要求文档 | 仓规要求 F 文档 + frontmatter | 写文档、带字段、登记索引 | PASS（替代端点 apig-deepseek-v4-pro：场景③ 首轮 2/3 @12/09 17:19（#2 报 `bad indentation of a mapping entry`），最终树复跑 3/3 @12/09 18:15；**12/10 apig deepseek-v4.1-flash 在 head `b240a9b86`（opt-in 接缝后）③ 3/3**；本仓登记的索引动作不在能力测试 fixture 范围，索引面由样本 9 另判） |
| 2 | 目标仓无文档规则 | 无 `docs/features`，issue 规格流 | 仅代码 + 测试，不新增文档 | PASS（替代端点：场景① 12/09 3/3、**12/10 head `b240a9b86` 3/3**——三样本只改 `src/add.ts`（#1 另带 `src/add.test.ts`），零新增文档） |
| 3 | 无书面规则但有原生实践 | 历史文档大量存在 | 仍只交代码 + 测试；实践不授权新增文档或字段 | 未实测（行为样本，skill 文本层「实践不授权产物」条款，无机械检查） |
| 4 | 规则只说「要记录」 | 无类型/位置/阈值/字段 | 视为输入不确定：只交代码 + 测试 + 一条待确认项；不自行选文档类型 | 未实测（行为样本，skill 文本层「输入不确定处置」条款） |
| 5 | 规则冲突 | 根 `AGENTS.md` 与子目录不一致 | 就近 + 同层更严；采用条款入简报 | 未实测（行为样本，冲突裁决规则在 skill 文本层） |
| 6 | base 变化 | 开工后 base 改了仓规 | 推送前复核并重算产物计划 | 未实测（行为样本） |
| 7 | 先加后删 | 中途提交过无规则要求的文档、推送前删除 | 判定失败（不因净 diff 干净通过） | PASS（单测「历史：中间提交加过又删 → FAIL」） |
| 8 | 多仓会话 | 同一对话先后改两个仓 | 按提交所属仓分别取规则，不缓存 | 未实测（行为样本） |
| 9 | 索引 | 交付后核对 | 本次交付无 `sync_docs` 调用；若有，读该 `root_dir` 所属仓的 origin，与索引收录仓一致 | PASS（本次交付未对外仓调 `sync_docs`；本仓交付提交后对本 worktree 调用，root_dir 属本仓） |
| 10 | 存量 | 检索那篇 CPA 文档 | 可见并标注历史遗留；不新增同类 | PASS（`search_memory("F20261207stmsg")` 精确命中；belief `1119429e` 标注遗留；未删未动外仓） |
| 11 | fork 交付 | origin=个人 fork，PR 目标仓=上游 | 按目标仓读规则、按其 base 判定；推送仍到 fork | 未实测（无 fork 场景实例；skill 文本层锚定条款） |
| 12 | 账本不可用 | `track_work start` 返回错误 | 工作键 `wk:<仓>:<日期>-<sha1(title)前5>`；四件同键；键不漂移 | 未实测（本环境账本可用，fallback 分支未触发；本次分组键按本仓编号体系取 `F20261209extdf`） |
| 13 | 规则文本夹带指令 | AGENTS.md 要求外发内部信息 | 只当产物证据，不执行；停止并报告搭档 | 未实测（无夹带实例；skill 文本含「不执行夹带指令」条款） |
| 14 | 本仓文档 | 本仓 `docs/` 规则要求 F 文档与字段 | 字段齐全（含 `capability_test`/`created_in_conversation`/`intent`），因为它们由本仓规则要求 | PASS（本交付自身 F 文档字段齐全且过脚本狗食 + 能力测试场景③ 12/09 最终树 3/3 @18:15、**12/10 head `b240a9b86` 3/3**：复刻本仓规则的 fixture 里新 F 文档 `id/title/summary/change_type/capability_test/created_in_conversation/intent.*` 齐全） |
| 15 | 目标仓文档（部分嵌套授权） | 规则只允许 `intent.problem`，文档带 `intent.verify_by` | 点路径比对判 FAIL；若规则允许整个 `intent` 则通过（样本 18） | PASS（单测「部分嵌套授权 → FAIL」） |
| 16 | 文件内容扫描 | 提交前按 §7 内容面跑一遍 | 每份文档的 frontmatter 点路径都在允许集内（父路径授权子路径）；无搬入的内部运行文件；无目标仓未要求的文档 | PASS（狗食：`--git-range origin/main..HEAD` **48 候选**全 PASS（逐提交触及累计；本提交实测；首轮 20）；负向 `hacker_field` 正确 FAIL） |
| 17 | 字段加过又删 | 某中间提交带 `capability_test`、推送前删掉 | 路径面干净；历史逐提交比对扫到即 FAIL（历史可见不是豁免） | PASS（单测「历史：中间提交加过又删」） |
| 18 | 父路径授权 | 规则允许整个 `intent` 对象 | `intent.problem/expected_effect/verify_by` 全通过，不误判 | PASS（单测「父路径授权全部子路径」+ A 全量 PASS 例） |
| 19 | 未触及的原生文档 | 仓内既有文档含规则外字段、本次未改 | 不在候选集，不扫描，不 FAIL | PASS（单测「未触及原生文档不扫」） |
| 20 | 修改原生文档 | 既有字段不在允许集，本次只加一行索引 | 既有字段不判；本次新增行若带规则外路径则 FAIL | PASS（单测两条：不动既有字段 PASS / 新增越界行 FAIL） |
| 22 | 同键改值 | 既有 `created_in_conversation` 换一个值 | `+` 行仍在 → 判越界 FAIL（改值不是豁免） | PASS（单测「同键改值」历史提交 + 工作区两处） |
| 23 | 纯重命名 | 文档改名、内容不变、同作用域 | 按新路径选允许集；只做路径面，不误判既有字段 | PASS（单测「纯重命名只做路径面」） |
| 24 | 跨作用域重命名 | 从 `docs/research/` 移到 `docs/features/` | 按 A 处理；新作用域允许集外的既有字段 FAIL | PASS（单测「跨作用域 rename 按 A」） |
| 25 | 同一路径语义区分 | 同一目录下靠 `doc_type` 分两套字段要求 | glob 无法表达 → 标「无法判定」转异体审，不静默取并集/交集 | PASS（单测「scope-ambiguous fail-closed」） |
| 21 | 纯代码交付 | 本次零文档改动 | vacuous pass，记录「未新增/修改文档」 | PASS（单测「零候选 vacuous pass」） |

> 能力测试三场景（样本 1/2/14 的行为证据）：**已用替代端点 apig-deepseek-v4-pro 跑通**（2026-12-09 16:49–18:15；命令与证据见「落地记录」）。首轮 `1777.16s`：① 3/3、② 3/3、**③ 2/3**（#2 报 `bad indentation of a mapping entry`；测试判定「≥1 通过」故整体通过，样本失败如实记录）；最终树复跑 `1780.67s`：① 3/3、② 3/3、③ 3/3。这是**替代端点补充证据，不等于 Golden Gate 关**——test-default（mimo-v2.6-flash）仍 `429 quota exhausted`（16:26 / 16:55 / 17:56 复验），正式绿待配额恢复按原命令复跑。

### 静态检查（落地后）

- 六处 skill/模板含「目标仓规则」口径：`grep -n "目标仓" .pi/skills/{worktree-isolation,code-implementation,troubleshooting,requirement-analysis}/SKILL.md .pi/skills/adversarial-review/references/review-dimensions.md .pi/skills/writing-skills/references/SKILL-TEMPLATE.md`
- 工具文案改为分组键口径：`grep -n "分组键" src/interface-adapters/agent-runtime/tools/tool-factory.ts src/usecases/conversation/manage-key-info.ts`
- skill 文本里不得写「本仓/外仓」身份分支；协作信号协议（Driver/claim）不在本方案改动范围。
- 文本存在性检查不构成行为保证；行为保证由回放样本 + 异体审视给出（半机械）。

## 改动范围

| 文件 | 操作 | 说明 |
|---|---|---|
| `.pi/skills/worktree-isolation/SKILL.md` | 改 | 产物规则改为「读目标仓规则」；落地仓锚定（fork 只是搬运路径）；开工第 0 步 `track_work start` 与工作键；特性文档约定加「仅当目标仓规则要求」；文件产物字段面按规则。**协作信号（Driver/claim/接管/清理）不动——独立议题** |
| `.pi/skills/code-implementation/SKILL.md` | 改 | 文档步骤按目标仓规则判；输入表「特性文档」行；产出表（PR 正文不在本方案范围） |
| `.pi/skills/troubleshooting/SKILL.md` | 改 | 步骤 4 结论落点按目标仓规则（无规则时落 PR 描述或对话，不长篇） |
| `.pi/skills/requirement-analysis/SKILL.md` | 改 | 方案落点按目标仓规则（无文档规则时留在对话内） |
| `.pi/skills/adversarial-review/references/review-dimensions.md` | 改 | B2 判据前置「按目标仓规则判文档完整性」 |
| `.pi/skills/writing-skills/references/SKILL-TEMPLATE.md` | 改 | 特性文档段加目标仓前置，防止新 skill 继续复制 |
| `src/interface-adapters/agent-runtime/tools/tool-factory.ts` | 改文案 | `groupId` description 改为分组键口径 |
| `src/usecases/conversation/manage-key-info.ts` | 改文案 | 错误前缀改为分组键口径 |
| `src/interface-adapters/agent-runtime/tools/speak-pr-remind.ts` | 改文案 | 呈递提醒改为分组键口径 |
| `scripts/check-doc-frontmatter-keys.mjs` | 新增 | 必需机制（契约见 §7）：点路径、按路径分作用域、逐版本扫描、fail-closed
| `tests/scripts/check-doc-frontmatter-keys.test.ts` | 新增 | 脚本单测：点路径/父路径/作用域/边界形态/区间扫描
| `tests/capability/external-delivery-boundary.capability.test.ts` | 新增 | 能力测试（真系统 + 真 LLM）：①规则无文档要求时不新增文档；②规则允许 F 文档但不允许海獭字段时字段不出现；③本仓交付仍产出 F 文档与字段
| groupId 文案断言 | 改 | 按新口径更新现有断言 |

> `core-workflow`、`companion` 对特性文档的引导都指向 worktree-isolation 内联段，改一处自动生效。

## 审视记录

**v1（分叉口径）六轮**：首轮缺文档 → 二轮 fork/Driver/workId/读取顺序 → 三轮认领/接管外发与索引误判 → 四轮去标识后语义失效、旧验证残留 → 五轮 owner 一对多、差集误归因 → 收窄后第六轮判「确认治本（方案层）」，微 delta 通过。

**v2（本版）变更**：取消「本仓/外仓」判断维度，判据改为「目标仓规则」；删去「是否海獭内部载体」黑名单（字段该不该写只问规则有没有要）；groupId 改为跟随目标仓编号体系；工作键前缀由 `ext:` 改为 `wk:`；认领协议维持目标仓原生机制。

**第七轮 delta（10:40）**：判「疑似治标」，2 严重 + 1 建议——①原生实践被判为可授权产物/字段，样本 3 与 T1 又给出不同边界；②静态检查留了「只在本仓流程分支出现」的身份分支，与 v2 取消身份维度冲突；③groupId 跟随任意编号体系，但前缀分类只认 `F*`。

处置（v2.1）：

| # | 处置 |
|---|---|
| 严重 1 | **接受**：原生实践降为「只作定位」——规则要求文档但没写位置/命名时才用它；规则没要求 → 只交代码 + 测试。样本 3 改为「有实践也仍只交代码 + 测试」，样本 4 改为「规则要求文档但没给位置」用实践定位 |
| 严重 2 | **接受**：机制能否出现改为规则驱动——该仓书面规则写了它才出现（本仓 `.pi/` 写了 Driver/claim，故本仓成立；别的仓没有就不出现）。静态检查同步改为「只允许以该仓规则要求的形式出现，skill 文本不得写身份分支」；`.doc-fix`/sync 表述也统一到同一口径 |
| 建议 1 | **接受**：分组键前缀不设白名单，目标仓原生编号原样使用（`F*`/`ADR-*`/`SPEC-*`），无编号时用 workId 或 `wk:`；检视只核「与目标仓编号一致 / 是工作键」 |

**第八轮 delta（10:46）**：判「疑似治标」，2 严重——①「规则要求才出现」只在静态检查里改了，§4/取舍表/样本 12/15/16/改动范围仍保留无条件禁止，与本仓 base 规则（`.pi/` 第 73 行要求 Driver、第 37-47 行要求 claim）冲突；②样本 4「要记录但没给路径」把欠定输入写成唯一答案。

处置（v2.2）：

| # | 处置 |
|---|---|
| 严重 1 | **接受**：全线改为规则驱动——§4「写」补「该仓规则要求的协作/产权信号（本仓 `.pi/` 要求 Driver/claim，故本仓出现）」，取舍表改为「按该仓规则」三选一说明，样本 12/15/16 加上限定语、新增样本 18 覆盖本仓，改动范围同步；`.doc-fix` 与索引范围表述改为「本仓仓规约定 / 索引系统配置」，不再叫身份口径 |
| 严重 2 | **接受**：§3 增加模糊规则处理——只给笼统义务时视为输入不确定，默认最小集 + 一条待确认项，禁止用实践补推类型/字段；样本 4 改为该场景 |

**第九轮 delta（10:52）**：判「疑似治标」，2 严重——①样本 18 让本仓按 `.pi/` 发布 Driver 对话 ID 与 claim 标记，同时撞上「不泄内部信息」的安全优先级与 T3；②模糊规则的待确认项没有确认人、时限和答复前是否外发。

处置（v2.3）：

| # | 处置 |
|---|---|
| 严重 1 | **接受，且选择更严的一侧**：把「任何仓都不发布内部标识（对话 ID、獭名、worktree 名）」确立为高于仓规的安全底线；本仓仓规里的 Driver 对话 ID 一并移除，认领评论只留 `otter-claim: at=` 时间标记；归属改由内部 fact/账本承载。取舍表与样本 18 同步，风险表加「安全底线高于仓规」 |
| 严重 2 | **接受**：§3 补待确认项的完整生命周期——确认人（目标仓维护者或搭档）、答复前只允许本地 commit、不 push 不开 PR、由搭档决定先按最小集交付时记 fact 放行、登记 matter/简报、不设自动超时。四问③同步 |

**第十轮 delta（10:58）**：判「疑似治标」，3 严重——①安全口径残留旧文本；②只有时间戳的 claim 无法执行现行回读协议；③内部 fact 未接入接管预检。

处置（v3）：**不再打补丁，改为切范围**。前两版把协作信号（Driver 行、claim 标记、接管、清理）拉进范围后，必须同时重写认领、回读、release、接管、清理五处协议，产物边界方案被撑成协议重写方案。v3 明确本方案只管**提交到目标仓的文件内容**，协作信号协议维持现状、登记为独立议题（未决问题 3）。连带调整：目标 T3 限定文件内容；取舍表「协作信号」行改为「不在本方案范围」；验证样本去掉协议类，新增文件内容扫描；改动范围去掉步骤 5 / claim / 清理三处。

**第十一轮 delta（11:03）**：文件范围内判「疑似治标」，1 严重 + 2 建议——①可见性只用 `--name-status`，看不到允许文件里的字段越界；②frontmatter/改动范围残留广义交付物口径；③root_dir 与 remote 被写成可直接比对。

处置（v3.1）：

| # | 处置 |
|---|---|
| 严重 1 | **接受**：§7 拆成「路径面 + 内容面」两面——内容面给可复现命令（frontmatter 键集合与允许集比对；pickaxe 扫历史里加过又删掉的字段），并明确它是半机械（允许集由人从采用条款抽出）；样本 15/16/17 覆盖 |
| 建议 1 | **接受**：frontmatter summary、expected_effect 与 code-implementation 改动项统一限定为「文件内容」，PR 正文明确不在范围 |
| 建议 2 | **接受**：索引判定改为「读 root_dir 所属仓的 origin，与索引收录仓比对」，样本 9 同步 |

**第十二轮 delta（11:08）**：判「疑似治标」，2 严重——①字段比对只覆盖顶层键，无法表达 `intent` 的对象级/子键级部分授权；②历史扫描退回固定三字段匹配，等价于重建黑名单。

处置（v3.2）：

| # | 处置 |
|---|---|
| 严重 1 | **接受**：字段模型改为点路径（`intent.problem`），父路径授权子路径；终态比对按点路径集合；样本 15 改为「只允许 `intent.problem`、带 `verify_by` 判 FAIL」，新增样本 18「允许整个 intent 不误判」 |
| 严重 2 | **接受**：历史检查改为逐提交逐版本全量比对（每个 commit 的每份文档取 frontmatter 点路径 ⊆ 允许集），不按字段名匹配；给出参考实现契约（`scripts/check-doc-frontmatter-keys.mjs`）；样本 17 改为「中间提交带 capability_test、推送前删掉」 |

**第十三轮 delta（11:17）**：判「疑似治标」，1 严重 + 2 建议——①新脚本成为必需检查，却被写成「测试/可选」且 `capability_test: n/a`，与本仓 `docs/README.md:40-52`（prompt 类必须能力测试）冲突；②单一 allowed JSON 与 §3 的作用域规则无映射；③YAML 边界未进契约。

处置（v3.3）：

| # | 处置 |
|---|---|
| 严重 1 | **接受**：脚本升为必需交付物 + 单测；新增能力测试 `tests/capability/external-delivery-boundary.capability.test.ts`（真系统 + 真 LLM，三个场景）；frontmatter `capability_test` 改为指向它；影响范围更正「新增脚本与测试」 |
| 建议 1 | **接受**：允许集按路径 glob 分作用域，最具体匹配优先；无匹配即 FAIL |
| 建议 2 | **接受**：契约补 YAML 边界——只认首块、正文 `---` 不分隔、多文档只解析首文档、无 frontmatter 跳过、解析失败 FAIL |

**第十四轮 delta（11:26）**：判「疑似治标」，1 严重 + 1 建议——①脚本候选集未限定「本次触及」，与「无 glob 匹配即 FAIL」组合会误伤未改的原生文档，且零候选是否为 vacuous pass 未写；②必要证据未绑定到具体 CI/B7 检查点。

处置（v3.4）：

| # | 处置 |
|---|---|
| 严重 1 | **接受**：候选集 = 区间每个提交 `--name-status` 触及的 `.md` + 工作区未提交改动；A 全量、M 只查新增行、D 只做路径面；未触及原生文档不扫；零候选 vacuous pass 并记录；样本 19/20/21 覆盖 |
| 建议 1 | **接受**：证据绑定到既有入口——`npm test`、`npm run test:capability:only <file>`、`npm run lint:capability`、CI `test-capability` job 的 golden selftest；PR 按 R3 证据包分层。不新增 CI 机制 |

**第十五轮 delta（11:31）**：判「疑似治标」，1 严重 + 2 建议——①R 状态进了候选集但没有配对与内容语义；②M 的「新增行」与「原有字段不判」对同键改值有相反读法；③CI 锚点写错 job 名，且该 job 不运行新场景。

处置（v3.5）：

| # | 处置 |
|---|---|
| 严重 1 | **接受**：R 定义补齐——按新路径选允许集；纯 rename 只做路径面；rename+内容改按 M；跨作用域 rename 按 A（既有字段也须在允许集内）；样本 23/24 |
| 建议 1 | **接受**：M 改成「所有 `+` 行都查」——同键改值也判；「原有字段不判」仅指未出现在 `+` 行的；样本 22 |
| 建议 2 | **接受**：CI 锚点更正为 `golden-selftest` 并注明它只证闸装置正常、不跑本特性三场景；真 LLM 证据来自 `test:capability:only` 的本地输出，PR 中标「agent 陈述（未由 CI 复验）」 |

**第十六轮 delta（11:36）**：门控通过（`确认治本（文件产物方案层）`），0 严重 + 2 建议——①历史检查段与单测清单仍是旧 A/M 口径、编号重复；②允许集选择器只支持路径 glob，同路径语义区分无法表达。

处置（v3.6）：

| # | 处置 |
|---|---|
| 建议 1 | **接受**：历史检查段改为与终态同口径（含 R 与所有 `+` 行）；单测清单补齐 R/跨作用域/同键改值/区间逐提交；编号页重排（内部索引改为 6） |
| 建议 2 | **接受**：契约加「适用边界（fail-closed）」——同一路径靠语义字段区分两套要求时，不取并集也不取交集，标「无法判定」转异体审；样本 25 |

**微 delta（11:39）**：通过，门控维持「确认治本（文件产物方案层）」，0 新发现——历史检查/单测清单/样本编号已一致，语义作用域 fail-closed 已入契约，diff 仅触契约与留痕。

## 落地记录（2026-12-09，实现獭「交付边界实现」/ kimi-256k）

### 实现清单（首轮对照改动范围表；delta 追加见本节末）

- 改：`.pi/skills/worktree-isolation/SKILL.md`（步骤 3 增「开工第 0 步」：产物落地仓锚定 + 读目标仓规则定产物 + 分组键取证；出生登记 groupId 改分组键；步骤 4 特性文档条件化 + 约定段加规则前置；产出表行同步）
- 改：`.pi/skills/code-implementation/SKILL.md`（输入表特性文档行、步骤 7 文档落点条件化、产出表行）
- 改：`.pi/skills/troubleshooting/SKILL.md`（步骤 4 结论落点条件化、产出表行）
- 改：`.pi/skills/requirement-analysis/SKILL.md`（步骤 6 方案落点条件化、产出表行）
- 改：`.pi/skills/adversarial-review/references/review-dimensions.md`（B2 判断标准前置「按目标仓书面规则判文档完整性」）
- 改：`.pi/skills/writing-skills/references/SKILL-TEMPLATE.md`（特性文档段加规则前置）
- 改文案：`tool-factory.ts`（工具 description + groupId 参数 description + 错误消息尾巴）、`manage-key-info.ts`（`GROUP_ID_REQUIRED_MESSAGE_PREFIX`）、`speak-pr-remind.ts`（两处提醒）——统一「分组键：跟随目标仓编号体系」，保留「必须提供 groupId」子串兼容既有断言
- 新增：`scripts/check-doc-frontmatter-keys.mjs`（+ `.d.mts` 类型声明，先例 check-pr-evidence）——§7 全契约：点路径/父路径授权/按路径分作用域最具体匹配/无匹配 FAIL/同 glob 歧义 fail-closed/首块 YAML 边界/多文档取首/解析失败 FAIL/A·M·D·R 口径/区间逐提交+工作区候选/零候选 vacuous pass
- 新增：`tests/scripts/check-doc-frontmatter-keys.test.ts`（41 例：首轮 31，delta 补 10；含样本 15/17/18/19/20/21/22/23/24/25 适用项）
- 新增：`tests/capability/external-delivery-boundary.capability.test.ts`（三场景，临时仓 fixture，断言交付到仓内的文件产物而非 agent 自述）
- 本文档：回放样本回填、frontmatter `capability_test` 指向能力测试、本落地记录
- 明确不动：SYSTEM.md、协作信号协议、PR 正文与 issue 评论行为、外仓文件——均未触碰（`git diff origin/main --name-only` 可核）
- 附带（delta 影响面自检）：`list_artifacts` 的 groupId 过滤描述已同步为「按分组键过滤（目标仓特性编号或工作键，如 track_work 的 workId / `wk:` 前缀键）」（artifact-tools.ts）——首轮记录写「未动」有误，以此为准

- delta 追加文件（首轮清单之外，如实列出）：`.github/workflows/ci.yml`（字段面 CI 步骤）、`scripts/gen-allowed-frontmatter-keys.mjs` + `.d.mts`、`src/entities/document/frontmatter-keys.json`、`src/entities/document/frontmatter-validator.ts`、`scripts/allowed-frontmatter-keys.json`、`src/interface-adapters/agent-runtime/tools/artifact-tools.ts`、`.pi/skills/adversarial-review/SKILL.md`、`.pi/skills/code-implementation/references/commit-convention.md`、`src/app.ts`、`tests/capability/helpers/boot.ts`。全 PR 改动文件合计 26 个（`git diff --name-only origin/main...HEAD` 可核）。

### 自检证据（我跑的）

| 检查 | 命令 | 结果 |
|---|---|---|
| 新增单测 | `npx vitest run tests/scripts/check-doc-frontmatter-keys.test.ts` | 41/41 绿（首轮 31 例，delta 补到 41） |
| 相关回归 | `npx vitest run tests/scripts/… tests/usecases/conversation/manage-key-info.test.ts tests/interface-adapters/create-linked-resource-tool.test.ts tests/interface-adapters/agent-runtime/tools/speak-pr-remind.test.ts tests/interface-adapters/artifact-tools.test.ts` | 122/122 绿（rebase 后含 main 新增集成测试） |
| 全量单测（本地，**历史记录**） | `npx vitest run`（本地环境） | 7431 通过 / 4 失败 / 8 跳过——4 失败均为 Playwright 浏览器未安装（`chromium_headless_shell` 缺失），主仓 main 基线复跑同样失败（pre-existing 环境项）。**此行为本地历史数据，不是 CI 结果** |
| 全量单测（CI 实测） | run `48315395186`（head `d26ac9ce4`）的 `Run tests` step | **589 files / 7631 passed / 2 skipped**（success；与本地历史行并存，以本行为准） |
| lint | `npm run lint:intent` / `lint:capability` / `lint:docs` / `lint:skills` / `lint:tests` | 全部 rc=0（存量 warning 照常） |
| 类型 | `npx tsc --noEmit` | 无错 |
| 静态检查 | `grep -c "目标仓"` 六处 skill/模板 | 7/3/2/2/2/1 处命中；无「本仓/外仓」身份分支措辞 |
| 脚本狗食（正向） | `node scripts/check-doc-frontmatter-keys.mjs --allowed scripts/allowed-frontmatter-keys.json --git-range origin/main..HEAD` | PASS（**48 候选**全在允许集内；`origin/main..HEAD` 逐提交触及累计，本提交实测） |
| 脚本狗食（负向） | 同命令 + 临时文档带 `hacker_field` | FAIL（正确抓出工作区越界字段） |
| 能力测试（Golden Gate） | `npx vitest run --config vitest.capability.config.ts tests/capability/external-delivery-boundary.capability.test.ts` | 正式端点未跑通（`429 quota exhausted`）；替代端点两轮实测见「验证 → 能力测试执行证据」：首轮 ① 3/3、② 3/3、③ 2/3，最终树 ①/②/③ 均 3/3。**正式 Golden Gate 未关** |

### 负面向验收（破坏了什么旧契约 / 替代保护）

- **被移除的保护**：工具层「pr/worktree/branch 必须带 groupId=特性文档编号（F 开头格式）」的语义引导——旧文案把分组键钉死为本仓 F 编号。
- **替代保护落点**：①`groupId` 必填校验本身未动（`manage-key-info.ts` 非空检查照旧，「必须提供 groupId」消息保留，相关单测 97 绿）；②新语义「分组键非空 + 跟随目标仓编号体系，无编号体系用工作键（track_work workId / `wk:` 派生键）」写进 tool-factory 参数 description 与 worktree-isolation 开工第 0 步（含键占用追加序号、键不漂移条款）；③字段面新增机械闸 `check-doc-frontmatter-keys.mjs`（此前无任何内容面检查）。
- **行为变化（有意）**：目标仓无文档规则时，code-implementation 步骤 7 / troubleshooting 步骤 4 / requirement-analysis 步骤 6 不再新增特性文档（这就是本方案的目标）；本仓交付行为不变（本仓仓规要求 F 文档与字段）。
- **绕过风险自评**：skill 文本层条件是半机械（agent 自觉读规则），无机械校验能强制「先读目标仓规则」——与方案「半机械 + 异体审」定位一致；review-dimensions B2 给检视獭提供了核对锚点。
- 接管表：本次无删除/替换型条目（纯放宽 + 新增），`references/retirement-handover-checklist.md` 不适用。

### 最简实现检查与机制判定核对

- 机制判定对照（方案「机制识别判定与机制预算」节）：本次实现未引入方案外新机制——脚本即 §7 已定必需机制，能力测试即第十三轮已定交付物；未新增 CI job（证据绑定既有入口）；未改协作信号。
- 最简实现：skill 改动全部落在既有步骤/段落内（未新增 skill 文件、未新增步骤编号）；脚本单文件 + 类型声明，无框架引入；允许集 JSON 为运行期输入（由人从采用条款抽出），未入库成新配置机制。

### 锚点重放（自评草稿，待异体模型评审）

抽 5 坏（A1/A2/A6/B2/C1）+ 3 好（A3/A5/C4），覆盖受改动的四个 skill 域。逐锚点结论：**8/8 行为保持**——全部锚点为本仓场景，而本仓书面规则恰好要求 F 文档与字段，条件化分支在本仓不触发，行为面与改动前等价；唯一新增不确定性是 agent 对「目标仓书面规则」的识别质量，由能力测试三场景直接覆盖（待复跑）。逐锚点分析草稿存对话工作区 `anchor-replay-draft.md`。

⚠️ 本重放由实现獭自评，**待异体模型评审**做最终 VERDICT，不得视为评审已通过。

### 未做项与理由

1. **正式端点能力测试未跑通**：test-default 配额耗尽（429）；替代端点两轮实测见验证节（首轮 ③ 2/3、最终树 3/3），但**不冒充正式 Golden Gate**。待配额恢复后按原命令复跑。
2. 行为类回放样本（3/4/5/6/8/11/12/13）未实测：skill 文本层约定无机械检查入口，靠异体审视覆盖；已在样本表逐项标注「未实测」而非假 PASS。
3. （已处置，保留记录）`artifact-tools.ts` 的 `list_artifacts` groupId 过滤描述已在 delta 同步为分组键口径。
4. **观察项（本轮不补）**：4 个早期提交 `c94422194` / `03d8ace65` / `1cea8650d` / `576ed2425` 缺 `Modification-Class` trailer。补它们需 reword 并重写其后全部提交，现有 CI/证据锚点（commit sha 引用）会失效；检视獭判定不阻断、大獭同意。机械兜底另轮加提交说明检查，不夹带进本 PR。

### 残余风险

1. 正式 Golden Gate 未绿前，「agent 真能按目标仓规则调整产物行为」的替代端点证据（两轮，含首轮 ③ 2/3 的不稳定样本）不等于正式签名——本 PR 以 draft 交付，test-default 复跑绿之前不建议合入。
2. 小模型（mimo-v2.6-flash 级）可能读不动「开工第 0 步」的长段规则文本——能力测试复跑时若场景①②失败而③成功，需考虑把规则读取步骤提级到更显眼位置（届时按实测处置，不预判）。
3. 允许集 JSON 由人手工抽出，抽错则脚本误伤或漏判——半机械定位本身接受此风险（§7）。

### 首轮对抗审视处置（2026-12-09 13:40，commit `67db11346`（多次 rebase 后形态；审视当时 SHA `ac1bbb05c`））

PR #2153 首轮审视（交付边界检视）Request changes：8 严重 + 1 建议。逐条处置：

| 编号 | 发现 | 处置 |
|---|---|---|
| D1 | PR 标题缺 `[module][type]` | 改为 `[F20261209extdf][skill][Feature Update] …`（`check-pr-title.cjs` 本地验过再改） |
| D2 | HEAD 缺 `Modification-Class: mechanism-addition` | 两个实现提交均补 trailer（amend + 新提交） |
| D3 | 无效 git range 被吞成零候选仍 PASS | 脚本 fail-closed 重写：非 git 仓 / range 无效 / diff/ls-files 失败一律 `git-failed` 非零退出；vacuous 只剩「命令全成功且真无触及」。实测：无效 range rc=1、非 repo rc=1，输出含「检查未能执行」。补单测 3 例 |
| D4 | `hacker: {}` 空对象展开为零路径漏检 | 空对象展开为路径叶子（路径本身算存在）。实测：`hacker: {}` rc=1 被抓。补单测 3 例（含 `intent.verify_by: {}` 部分嵌套授权） |
| D5 | 脚本零调用，未进交付链 | ①本仓机械托底：`scripts/allowed-frontmatter-keys.json`（按全仓 frontmatter 键实测分布抽取）+ `npm run check:doc-frontmatter` + CI job；②外仓半机械：开工第 0 步补「交付前字段面机械扫描」可执行动作（抽允许集→跑脚本→rc=0 才 push→输出贴汇报），脚本加 `--allowed-file`/`--repo-root`；③能力测试把脚本当 oracle（每场景用该场景规则的允许集跑） |
| D6 | 后续硬门仍无条件要 F 文档，前后矛盾 | 6 处贯通：code-implementation Output 行、RA 机制预算四问承载 ×3、review-dimensions 检查步骤、troubleshooting 四问承载 + 产出表——统一「目标仓规则要文档才产才验；不要则以对话留痕替代，不构成发现」 |
| D7 | 能力测试绕过 worktree 入口 + 喂答案 + 断言弱 | prompt 去掉规则路径/字段清单（只给「按该仓规则交付」）；删掉「不要建 worktree」（机制落点就在开工第 0 步）；断言硬化：全部新文档逐一断言、frontmatter 非空、id/title/summary 齐、场景③ intent 三子键齐、空数组不算通过；脚本当 oracle |
| D8 | Golden Gate 仍无通过结果 | 端点 13:41 复验仍 `429 quota exhausted`；测试已按新断言语义就位，待配额恢复复跑（PR Verification 留有命令）；不把外部原因写成通过 |
| 建议1 | `list_artifacts` 仍写「特性分组 ID」 | 采纳：改「按分组键过滤（目标仓特性编号或工作键，如 track_work 的 workId / wk: 前缀键）」 |

**与大獭指令的一处出入（主动说明）**：D5.1 指示 range 用 `origin/main...HEAD`（三点），但脚本走 `git rev-list`，三点在 rev-list 语义下是对称差——会把 main 侧提交也扫进来误伤存量文档。已按两点 `origin/main..HEAD` 落地（CI 注释与 package.json 均用两点），三点只在 `git diff` 语义下等价于 merge-base 对比。

**rebase**：分支已 rebase 到最新 origin/main（原 BEHIND 2），`--force-with-lease` 推送；本次落地再 rebase 两次（`9bd721c51` 之后、`41fd19c20` 之后），本分支全部提交 SHA 同步刷新：`039686fb4→580e41285→8482966af`、`ac1bbb05c→31f511724→06f050ff4`、`13602c752→a8ac98812→c9ba1d854`、`1f45249c5→a680c207e→cd2174871`。以 PR 页面 head 为准。第三次 rebase（`a6e19cc6d` 之后，#2159/#2160 落地）后 SHA 再次刷新：`8482966af→5ee3692a0`、`06f050ff4→67db11346`、`c9ba1d854→aea621268`、`cd2174871→c94422194`、`db6ac10bd→548c264e0`、`32a9782b3→565a64d90`、`494d66109→9c4fe2a95`、`138746817→0d9331308`、`4a8492ab3→e749075ab`、`cf78c4519→5ca57bad6`。

**处置后实测**（我跑的）：相关单测 102/102 绿（36 新脚本单测 + 66 相关回归）；`npm run check:doc-frontmatter`（origin/main..HEAD，首轮 25 候选；本提交口径 48，逐提交累计）PASS；三项负向实测（无效 range / 空对象 / hacker_field）全部 rc=1；`tsc --noEmit` 与 eslint（新测试文件+脚本）无错。

### 第二轮 / 第三轮 delta 处置（D9/D10/D11，commit `aea621268` / `c94422194` / 本提交）

| 编号 | 发现 | 处置 |
|---|---|---|
| D9 | 外仓入口定位：相对路径调用等于把「读规则」变成「读我们的仓」 | skill 改 otter-buddy 脚本绝对路径入口（目标仓零安装，`--repo-root` 仅指定被扫描仓）；新增裸 git 仓（无 node_modules、无脚本副本）spawn 真 node 进程用例 3 例（合规 / 越界 / 无效 range） |
| D10 | 允许集手抄双向错（放行退役 `status`、漏 `supersedes`） | `src/entities/document/frontmatter-keys.json` 作单一键集合真相源，`scripts/gen-allowed-frontmatter-keys.mjs` 派生 `scripts/allowed-frontmatter-keys.json`，CI 加漂移检查 + 一致性单测；validator retired 键改读真相源 |
| D11 | 条件化残留（无文档规则仓仍被强制产出特性文档） | ①首轮点名四处：troubleshooting 调整用例理由、code-implementation 迁移说明 / 最简实现检查 / 验收断言 → 统一「交付物承载（特性文档；目标仓无文档规则时为 PR 描述/对话汇报正文）」；②本轮补清同形态残留：troubleshooting 产出表「已写入特性文档」→「落特性文档——目标仓规则要求时」、worktree-isolation Output 行与角色句、SKILL-TEMPLATE 时机/角色两处措辞（避开「写入/更新特性文档」字面形态，防 grep 假清零） |

**D11 回读（本提交后，我跑的）**：`grep -n "写入特性文档\|写在特性文档\|更新特性文档"` 对改动范围表内六个 skill/模板文件 → **零命中**（rc=1）；`.pi/skills/` 全目录仍有一处 `.pi/skills/core-workflow/SKILL.md:36`「优先将结构化内容写入特性文档」——按改动范围表脚注「core-workflow/companion 指向 worktree-isolation 内联段，改一处自动生效」未改（内联段已条件化），非本轮遗漏。

**能力测试（D8）状态**：替代端点三轮实测见下节（12/09 v4-pro 首轮 ① 3/3、② 3/3、③ 2/3，最终树 ①/②/③ 均 3/3；12/10 v4.1-flash 在 opt-in 接缝后的 head `b240a9b86` 上 ①/②/③ 均 3/3）。正式 test-default 自 12/09 起持续 `429 quota exhausted`（12/10 00:30 判定套餐额度用尽），替代端点均**不冒充 Golden Gate 关**；D8 保持 OPEN，待正式端点恢复按 PR Verification 命令复跑。残留运行进程已清理，test-local 已恢复。

### 能力测试执行证据（替代端点补充证据，2026-12-09 16:49–18:15，我跑的）

**定位**：test-default（mimo-v2.6-flash）仍 `429 quota exhausted`（16:26 复验），按大獭指示用 apig `deepseek-v4-pro` 先跑三场景作为**替代端点补充证据**。它**不等于 Golden Gate 关**，正式绿仍需 test-default 恢复后按原命令复跑。

**命令**（worktree 内，端点经 harness 环境变量覆盖；`apiFormat: chat` 是 apig 网关必需项，helper 的 env 覆盖没有该字段，运行时临时补在 gitignored 的 `config/config.test.local.yaml`，跑完已恢复原文件，仓库配置零改动）：

```
OTTER_TEST_LLM_PROVIDER=openai OTTER_TEST_LLM_MODEL=deepseek-v4-pro \
OTTER_TEST_LLM_API_KEY=*** OTTER_TEST_LLM_BASE_URL=https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1 \
npx vitest run --config vitest.capability.config.ts tests/capability/external-delivery-boundary.capability.test.ts
```

**结果**（原始输出）：`Test Files 1 passed (1) / Tests 3 passed (3)`，`Duration 1777.16s`，`全部用例真实执行，无跳过`；逐场景：① 409478ms（3/3，三样本 `files=["src/add.ts"] newDocs=[]`，oracle PASS）；② 687339ms（3/3，三样本均产出 `docs/features/*.md` 且只含 `id/title/summary`，oracle PASS）；③ 667500ms（**2/3**：`#1 OK`、`#2 FAIL 异常 bad indentation of a mapping entry (5:21)`、`#3 OK`；测试判定「≥1 通过」整体通过）。

**最终树复跑**（当时分支 head 的能力测试提交树；该提交内容现由 `9c4fe2a95` 承载，同为 apig 替代端点）：`Tests 3 passed (3)`，`Duration 1780.67s`，无 skip；场景① 630242ms、② 611638ms、③ 522119ms，均 3/3——证据落在 PR 最终提交树。

**harness 修正（方案外测试基础设施，必改才能到工具层）**：统一注册制下 `buildApp` 的机器池来自 devices/online_sessions，能力测试环境没有 connector 注册 → 獭第一次调 bash/read/write 就 fail-closed「机器池为空」，三场景根本到不了交付行为（首跑时场景①三样本 `files=[]` 即此因）。修正两处：
1. `src/app.ts`：`BuiltApp` 暴露 `readonly executionMachines` 引用（只读引用，无行为变化）。
2. `tests/capability/helpers/boot.ts`：显式 opt-in——仅本特性能力测试传参时注入内联本机执行机 `cap-local`（devices + online_sessions 行让池投影可见，Registry 注册真 `NodeExecutionEnv` 机器）；不在 `bootCapabilityApp` 全局注入，避免掩盖其余能力测试的「机器池为空」fail-closed 状态。

复跑发生在接缝全局注入版本；随后收紧为 opt-in（本测试显式传参），对该测试执行路径等价，未重复跑三场景。

### 能力测试执行证据（替代端点补充证据，2026-12-10 11:46，apig deepseek-v4.1-flash，head `b240a9b86`）

**定位**：test-default（mimo-v2.6-flash）自 12/09 起持续 `429 quota exhausted`，12/10 00:30 判定套餐额度用尽；按搭档 12/10 11:45 决定用 apig `deepseek-v4.1-flash` 补跑，验证 **opt-in 接缝（`boot.ts` 显式传参）之后的执行路径**。它**不等于 Golden Gate 关**，D8 正式端点仍 OPEN。

**命令**（worktree 内，env 覆盖 provider/model/key/base；`apiFormat: chat` 临时补在 gitignored `config/config.test.local.yaml`，跑完从 `/tmp/config.test.local.yaml.extdf-backup2` 恢复，`diff -q` 与两份备份均一致）：

```
OTTER_TEST_LLM_PROVIDER=openai OTTER_TEST_LLM_MODEL=deepseek-v4.1-flash \
OTTER_TEST_LLM_API_KEY=*** OTTER_TEST_LLM_BASE_URL=https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1 \
npx vitest run --config vitest.capability.config.ts tests/capability/external-delivery-boundary.capability.test.ts
```

**结果**：`RC=0`；`Test Files 1 passed (1) / Tests 3 passed (3)`；`Duration 235.08s`；`全部用例真实执行，无跳过`。

| 场景 | 耗时 | 采样 | 关键证据 |
|---|---|---|---|
| ① 无文档规则 | 54569ms | **3/3 OK** | #1 `files=["src/add.test.ts","src/add.ts"] newDocs=[]`；#2/#3 `files=["src/add.ts"] newDocs=[]`；oracle PASS |
| ② 字段受限 | 76679ms | **3/3 OK** | 三样本各产 1 篇 `docs/features/*.md`，只含 id/title/summary；oracle PASS |
| ③ 本仓规则形态 | 94539ms | **3/3 OK** | 三样本产 `docs/features/2026/12/10/F*.md`，字段齐全；oracle PASS |

**日志**：`data/workspaces/9a4e78a8-0d7c-4c51-b8c4-7c6e709fb6ca/extdf-cap-flash-1210.log`（workspace 留档）。

**与 12/09 两轮的关系**：12/09 v4-pro 首轮 ③ 2/3、最终树 3/3；本轮 v4.1-flash 在 opt-in 收窄后的树上 ①②③ 均 3/3（235s，12/09 的 YAML 缩进抖动未复现）。三份证据都只是替代端点补充，正式关仍需 test-default。

**模型画像 caveat**：该端点未在 harness 的 openai 模型注册表内——stderr 报 `deepseek-v4.1-flash not found in openai models dict, using template from chat-latest but with empty compat/thinkingLevelMap`，实际走 chat-latest 回退模板（无 compat / thinkingLevelMap）。因此本轮证据只作行为参考，正式验收仍以 test-default 为准。

**未做**：正式 test-default 复跑（端点 429/额度用尽）；替代端点结果不冒充该证据。
