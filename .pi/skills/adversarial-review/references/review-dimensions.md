# Review Dimensions

Baseline dimensions are checked for every PR — they are the floor, not the ceiling. Focus dimensions are chosen based on the PR's risk profile and get deeper scrutiny.

## Baseline Dimensions (Always Checked)

These dimensions are checked for every PR, regardless of size or complexity. They do not count toward the 1-3 focus dimensions.

### B1. CI Status

Is the PR's CI passing?

- 按当前 head 核对：`gh run list --commit <head-sha>` 并对照 PR 必需检查。未登记、排队或运行中记「待验证」，不妨碍继续代码检视、反馈发现或按现有状态表留 PR 回执。代码检视结论不替代 CI 结果。
- 必需检查实际失败：定位失败的 job／步骤，按严重发现反馈作者处置，不阻塞反馈其他代码发现。留痕闸只因正式回执尚缺而未通过时，先按协议留痕再复验，不误报为其他检查失败。
- 同一 head 的必需 CI 未通过不得呈合入；换 head 后重新取证。

### B2. Documentation Completeness

Does relevant feature documentation exist and match the implementation?

- Check if feature documentation exists for the changes
- Verify documentation matches actual implementation
- Missing or inconsistent documentation must be reported as a 严重发现 in the review report
- **历史文档不可变核查**：PR 中对 `docs/features/`、`docs/research/` 已在 main 出现过的文档的 M/D 修改，直接标严重发现（结构性迁移除外：PR 描述或特性文档中记录了 BYPASS 理由）——正确姿势是新建文档记录变更，frontmatter from/supersedes 关联前文

**判断标准（硬规则，不可降级）**：
- **按目标仓书面规则判文档完整性（前置）**：先核对目标仓规则要求什么文档——产物清单与字段面逐条由目标仓书面规则决定。目标仓无文档规则时，「缺特性文档」不是发现（此时新增文档反而是越界产物）；文档内出现目标仓规则未要求的字段（如 `id: F*`/`doc_type`/`capability_test`/`created_in_conversation`/`intent`）= 发现。目标仓规则要求文档时（如 otter-buddy 仓规要求 F 文档与 frontmatter 字段）按下述标准判
- 特性文档存在 → read 文档，检查与实现一致性
- 特性文档缺失（且目标仓规则要求文档） → **严重发现（B2）**，无论变更类型（代码/prompt/skill/doc），不可降级为「可接受」或「完整」
- **历史文档被修改 → 严重发现（B2）**：`cd <主仓> && git diff origin/main...HEAD --name-status -- docs/features/ docs/research/`（cd 前缀必带——獭 bash cwd=对话工作区，在工作区跑此命令路径限定静默失效恒过）出现非 A 状态的历史文件（已在 main 出现过），除非 PR 明确声明结构性迁移（BYPASS 留痕）——正确姿势是新文档记录变更
- 检查步骤（目标仓规则要求文档时）：`list_artifacts` 查找特性文档 → 不存在则直接标记严重发现 → 存在则 read 核对一致性。目标仓无文档规则时跳过本步骤（不因缺文档判缺失；若交付物里反而出现了文档，改核其字段是否越界）
- **设计面确认窄口径核对（2026-11-03 观察期调整）**：仅方案未覆盖、或实现中改变模块边界 / 关键接口 / 核心数据结构的复杂改动，核特性文档是否留「三样 + 被否替代及理由 + 谁确认」记录；缺失 = 严重发现。方案已覆盖的小修复一句复述即可，不要求三行八股；删除/替换旧机制另按正确性捷径审查核对四栏接管表，不以设计确认替代不变量枚举。

### B2.5 Plan Premise（方案前提）

Not "is it built right" but "should it be built this way at all" — the dimension added after the retrospective that a directional error passed two rounds of adversarial review untouched.

- **方向匹配度**：方案的解决路径与问题本质匹配吗？（解决的不是表面症状而是真问题）
- **失效层定位三问（软代码/规则类改动的硬前置）**：prompt/skill/规则类修复必须先回答——①回退/事故发生时相关规则是否已在场？②若在场，失效在哪层（执行层缺结构化耦合/反馈层缺机械检测/规则层真缺失）？③方案作用于哪层、与失效层一致吗？**未做失效层定位就改规则层 = 打补丁默认质疑（阻塞级）**
- **症状层形态识别清单（命中任一即打偏补丁信号）**：往规则/提示词层追加一次性事实（具体日期/事故原话/个案回放）；失效期间规则在场却继续住规则层加码；用「负向案例锚定更稳」替代结构化耦合论证；「下次再回退就升级」的无限延期条款而无当下触发条件
- **取舍记录存在性**：多可行方向时，特性文档/PR 是否留取舍记录（约束证据/候选/淘汰理由/量化代价）？缺失 = 严重发现
- **代价披露如实性**：方案自身引入的债（补登/维护/写放大）是否如实披露？**债写成收获 = 严重发现**（事故实证：617 处补登债被包装成「意外收获」呈报）
- **验证副本遗留核对（交付卫生，条件触发）**：实现/排查类交付时核对作者对话工作区无遗留验证副本（`*-proof`/`scratch/` 整仓拷贝含 node_modules，单副本可达数 GiB）——「完成」的定义包含清理（规矩见 troubleshooting skill「验证副本生命周期」节）。存在遗留 = 建议发现；同一作者反复出现 = 严重发现。
- **建议不是决策**：issue/方案里的建议方向（无论作者是否搭档本人）只是输入——核对实现者是否独立思考过方向，而非盲从
- **行为边界（硬规则）**：方向存疑（方案与已知约束/事实矛盾）→ **阻塞呈报**，交大獭/搭档裁决；偏好不同（方向可行但你更倾向另一路）→ 列建议发现，不阻塞。质疑权 ≠ 裁决权——方向决策仍归搭档/流程，检视獭是第二双眼睛不是第三决策者

### B3. End-to-End Verification

Is the feature functional end-to-end, not just unit tests passing?

Verification depends on PR type:
- **Prompt changes**: Run the workflow with the new prompt to verify it works
- **Code changes**: Execute key paths in the actual environment
- **DB migration changes**（migration.ts 新增/修改迁移函数、或 schema.ts 表结构变更）: **真启动验证**——在生产 DB 副本上执行完整启动路径（迁移 → bootstrap → 服务监听成功、日志无 SqliteError），仅跑迁移函数 + SQL 行数校验不算 B3 通过（事故教训：崩溃点在启动链路 enqueueRetry 的 ON CONFLICT，SQL 校验触达不到；同类事故已踩两次（出处见 git 历史））
- **Config changes**: Verify the config takes effect
- **Documentation changes**: Verify docs match implementation

End-to-end verification failure must be reported as a 严重发现 in the review report.

**pre-existing 声明核验**：按 review-protocol 核实作者的失败归因；无同等条件下的基线对照输出就记未核，不把失败当作无关（历史现场：5 个自引入失败被误报为与己无关）。要抽查可读既有 CI 基线证据，或在独立隔离环境对照，不要求作者开 PR 前有本地报告。

**修复类真跑复现**：修复类 PR 的失败用例证据由 B9 核验真伪与判别力，本维度承接实际环境的端到端复现。按 Verification 子块的最小复现路径执行修复前后对照；需重建重型现场时，降级为「复现步骤与 diff 逻辑一致性核对」，在报告显式记录未真跑与原因，不以 B9 的抽样复跑重复计账。

**处置自述不作证据（反自述核验规程，硬规则）**：核验必须对照 diff / 命令输出 / 文件原文——「我验证了」「已修复」类处置自述本身不构成证据，「我验证了」必须附验证记录锚点（file:line / 命令 + 实际输出 / 文档 ID）；测试改动的声明存在与否以 check-pr-tests 的机器输出为证据（机器只证声明显形，不判语义），测试弱化的语义判定按下方标准由检视出；无锚点的自述核验按「证据不足」处置（与 author-response-protocol 同源：无证据的反驳等同未处置）。

**测试弱化语义判定标准（严重发现级，检视专用）**：测试 diff 出现以下任一形态且无正当理由（覆盖不变的重构/等价改写除外），按严重发现处置——①断言删除（expect/assert 断言行被删且未等价迁移）②断言放宽（严格断言换宽松匹配、精确值换范围/前缀）③测试跳过（skip/only/todo 挂上或断言体置空）④真实调用换 mock（真实路径被 mock 替代导致覆盖缩水）。判定证据 = diff 与文件原文，不采信改动者口头说明。

**教训段三要素核查（含教训段的 PR 必查）**：PR 新增/修订了「#xxx 教训/现场」类段落（skill/prompt/SYSTEM.md/特性文档）时，逐段核对「不这么做的现场」三要素——①当时的错误现象 ②导致的后果 ③定位过程；缺任一要素 = 建议发现打回（半成品教训是 3.8% 形态，EPD 对照）。判定示例与模糊地带（流水账/多行分布）见 writing-skills SKILL.md 5b 节。存量教训段不回改，只管本 PR 新增/修订。

### B4. Change Identity Consistency

特性编号在 commit message、PR title、PR 描述、特性文档间一致？

- 从 commit message 或 PR title 提取特性编号（新 ID 固定 `F<YYYYMMDD><5 位小写字母>`；历史旧形态仅读取兼容）
- 确认同一个编号出现在：特性文档 frontmatter / PR 描述 / `list_artifacts` 的 groupId
- 缺失或不一致必须报为严重发现（标明 B4 来源）
- **定稿日期顺延（定稿改名模型，规则定型见 docs/README.md 路径格式节）**：PR 呈终审/合入在望时，编号日期应为合入当天日期——「三处一致」只证编号锚点齐，「日期=合入日」才是定稿语义；跨日 PR（创建日 ≠ 当前日）未顺延 = 建议发现，打回改名后合入（PR title + 文档路径 + frontmatter 三处同改，文档随 ID 迁至合入日目录）；当日开当日合的 PR 天然满足，无需改名。现场：跨日 PR 编号停在创建日，初轮+两轮 delta 均「三处一致即过」漏检、搭档人眼抓出（若已合入则 squash 标题永久停在创建日，main 时间线乱）

> 特性编号是变更追溯的锚点——编号不一致会导致特性文档无法被 `search_memory` 按 ID 召回，也会让 `get_related` 的关系链断裂。

> **基础维度失败 → 严重发现**：任一基础维度失败（B1 CI 失败 / B2 文档缺失或不一致 / B3 端到端验证失败 / B4 特性编号缺失或不一致 / B10 注释编号禁绝）必须在审视报告的"严重发现"节建立对应条目（标明 B1/B2/B3/B4/B10 来源），不可仅在基础维度检查表中标记"失败"就跳过处置队列。严重发现不可延后——见 `SKILL.md` 严重发现模板和 `author-response-protocol.md` 决策树。

> **基础维度必须附验证证据**：每项基础维度的结论必须附实际验证证据（命令输出 / 工具返回 / 文件路径）。你有 bash、read 等编码工具——必须实际运行检查，不可凭印象填"通过"。
>
> - B1 CI 状态：实际运行 `gh run list --commit <head-sha>`，贴关键输出（通过／失败／待验证及相关 job）
> - B2 文档完整性：实际运行 `list_artifacts` 查找特性文档，贴结果；read 特性文档核对实现一致性
> - B3 全链路验证：实际运行测试或构建命令，贴关键输出
> - B4 变更标识一致性：从 commit/PR 提取编号，与 `list_artifacts` groupId / 特性文档 frontmatter 对照
> - B10 注释编号禁绝：实际运行 `node scripts/check-pr-anchor-discipline.mjs --base origin/main`，贴输出
>
> **无证据填"通过" = 虚假签收，等同漏报。** 报告合规门禁（见 `review-loop.md`）有权打回。

### B10. 注释编号禁绝

代码注释应不靠开发记录就能说明当前行为和为什么这样写。指向本项目开发历史的编号，无论有无标记都禁止。特性编号、检视轮次（round/第 N 轮/中文动作词+序号、孤立单字母序号同样禁止）、PR 和 issue 号是常见例子，不是范围上限。井号加字母数字仍由机械闸按现有规则检查，色值不豁免。

> 技术词豁免：M 芯片代际 / S3 存储 / A 纸张这类高置信技术词不算轮次编号，不误杀；但孤立单字母序号（S1/R10/N2）是检视过程痕迹，仍禁。

- **机械检查**：在本 PR 的工作副本运行 `node scripts/check-pr-anchor-discipline.mjs --base origin/main`，记真实输出（违规则列文件、行号和编号类型）。脚本不会仅因没有标记的数字就判为 PR 或 issue 号；通过只代表未命中脚本覆盖的形态。
- **半机械 + 异体审**：读本 PR 新增或修改的代码注释，判断数字是在陈述程序使用的值，还是在指向开发历史；用相邻代码、单位或改动语境作证据。端口、数量、时长等业务值不按历史编号报错。不凭位数定性；含义不清时请作者说明，未核实不判通过。
- **记录与处置**：脚本输出、语境结论分别记录（可注明无新增或修改注释及 diff 依据）。确认是历史编号就进「严重发现」（B10，文件、行号和语境证据），即使脚本未命中也不得降为建议。作者去掉编号、写清当前约束，经独立复核后再放行；未核须说明原因。
- 判定范畴：特性文档（docs/features/）不受此限（编号是特性文档的家）；生成产物（dist/锁文件）、纯 JSON、markdown 不在闸的判定面内

### B9. Evidence Package & Reproduction Evidence
改系统状态的交付必须有可下钻的证据包；纯 `docs/` 交付豁免。机械闸只查结构，真实性、判别力由本维度核对。

- **通用证据包**：PR body 含 Rollback 段与证据分层声明；机器锚点与标「未复验」的 agent 陈述分开列，不混排冒充已验证。分层缺失或冒充 = 严重发现。抽样点开 1-2 个机器锚点复验，失效/伪造 = 严重发现。
- **修复类失败用例证据**：Verification 节「失败用例证据（bugfix）」子块须有修复前现象（命令 + 输出摘录）、编号最小复现步骤、修复后同命令对照；缺子块且无一句豁免理由 = 严重发现。非修复类应省略该子块。
- **豁免核对**：仅当失败测试与最小复现脚本均不可行时可豁免；豁免只写「环境麻烦」「难复现」等不构成两者均不可行的理由，按证据缺失处置。
- **判别力三查**（证据齐全 ≠ 修复正确）：
  1. 修复前输出确实由本 PR 的目标 bug 触发，不是环境错误、任意异常或无关失败；
  2. 修复过程未改弱原失败用例（删断言、放宽断言、skip、真实调用换 mock 等），也不以换输入规避原失败；
  3. 修复后断言真正判别目标行为，不是永远为真、永不执行或只验证无关副作用的死断言。
  任一查实 = 严重发现；证据不足以判断时标「证据不足」并要求补充，不假称已验证。
- **抽样复跑**：抽 1-2 条复现步骤，环境自包含的优先真跑；需要重建重型现场时，降级为「复现步骤与 diff 逻辑一致性核对」，并在报告记录抽样对象、降级原因与核对结论。本抽样管证据真伪与判别力，实际端到端真跑复现归 B3，不重复计账。

### B11. PR Readability（PR 可读性）

PR 是面向未参与实现和审视的同事的交付物，不是内部工作记录的直接转储。每轮都必须实际阅读当前 PR 标题与正文，不能只核对模板字段存在。

**判读问题**：

1. 只读标题描述，能否知道什么行为发生了什么变化？编号与模块标签不作为理解前提。
2. 只读 Summary 的开头两段（不看 Why 及后文），能否回答「原来什么问题、现在修了什么、影响谁」？
3. 内部简称是否已换成具体行为或解释？正常技术术语不因「同事可能没见过」就被判错，判据是理解是否依赖未提供的项目私有上下文。
4. 正文是否只描述当前状态？审查轮次、旧版本、重基历史与逐条处置应能在 review comment 或链接中下钻，不应淹没当前行为与验证结论。
5. 阅读层与验证/审计层是否分开？证据完整不免除叙事清晰，叙事清晰也不能替代 B9 的证据要求。

**分级与证据**：

- 标题无法说明行为变化，Summary 开头两段无法回答问题/变化/影响，或当前状态被多轮历史淹没，读者必须重建实现/审查过程才能理解 = **严重发现**。
- 主线仍可理解，只有局部简称、重复或措辞增加理解成本 = **建议发现**；不套用「基础维度失败即严重」的升级规则。
- 无 PR 的方案/文档审视填「不适用」；有 PR 但没拿到同一版本的标题和完整正文填「未核」，并注明缺哪项材料，二者不得混写。
- 发现必须引用当前 PR 的标题或具体段落，写明读者缺哪段必要上下文；只写「不够人话」「不够优雅」不算证据。
- 本维度是语义人工判读，不设关键词机械闸。检视者只描述事实、影响与证据，不提供改写稿或预指派作者处置。
- delta 复核除核对上轮发现外，还要重读同一 head 的当前标题、Summary 开头两段和更新后的完整正文；作者宣称「已重写」本身不算证据。

---

## Focus Dimensions (Choose 1-3)

Check every dimension for every PR — but depth follows the declared review focus (see SKILL.md step 2): focus dimensions get the full checklist treatment below, non-focus dimensions get a quick sweep with an explicit "无发现".

## 1. Correctness

Does the implementation match the design intent?

- Read the design document (if available) and compare against the actual code
- Trace the logic flow — are there paths that produce wrong results?
- Check error handling — are failures handled or silently swallowed?
- Verify edge cases in the logic — what happens at boundaries?
- **F-claim audit（承诺对账）**：Cross-check each claim in the feature doc against the code — for every "implemented X" statement in the doc, verify the corresponding symbol/logic exists in code. List claims that run ahead of the code (doc says done, code not wired yet).（F 承诺对账：逐条核对特性文档声称的功能点 vs 代码实现，承诺面跑在代码前面时逐条列出）
- **迁移结构保持核查（事故教训，迁移类 PR 必查）**：变更涉及 DB 表重建/复制时，逐表核对结构保持方式——`CREATE TABLE AS SELECT`（CTAS）只拷数据不拷结构（丢 PK/UNIQUE/FK、FTS5/vec0 虚拟表退化为普通表），**任何 CTAS 用法直接标严重发现**；正确姿势是 sqlite_master 提取 DDL 重建或原地 DELETE+INSERT 换键。同一迁移函数内主表与卫星表使用不同严谨度的重建方式（现场：主表从 sqlite_master 提 DDL 防漂移，四张卫星表 CTAS）是**强信号**——必须逐表核实，不接受「卫星表简单所以 CTAS 够了」的隐含假设。
- **捷径审查（事故教训，刹车三）**：对 PR 中「替代既有路径的新捷径」专门核验两问——原路径存在的原因是什么？新捷径是否满足了同样的约束？（现场：「vec 复制现成数据替代 retry worker」绕过了既有暗化兑底，若检视维度有此条，CTAS 雷大概率在这层被拦）捷径本身不是罪，答不出「原路径的约束是什么」才是严重发现。涉及删除/替换既有机制、保护或默认路径时，对照 `../../code-implementation/references/retirement-handover-checklist.md` 核对四栏接管表：双向状态迁移与异常路径是否枚举，运行时/观测/测试/文档消费者是否接管；缺表或未答出原约束 = 严重发现，填表不等于内容正确。

## 2. Edge Cases

Are boundary scenarios handled?

- Null / undefined / empty string inputs
- Empty collections (arrays, maps)
- Concurrent access (if applicable)
- Large data volumes — will it OOM or timeout?
- Race conditions in async code
- Integer overflow, floating point precision

## 3. Security

Are there security risks?

- SQL injection / command injection / XSS
- Privilege escalation — can a user access what they shouldn't?
- Sensitive data exposure — passwords, tokens, PII in logs or responses
- SSRF — does user input control outbound URLs?
- Path traversal — does user input control file paths?

## 4. Architecture Compliance

Does the code follow project conventions?

- Layer constraints respected (e.g., Clean Architecture)
- Dependency direction correct (outer → inner, not reverse)
- No circular dependencies introduced
- Naming matches project terminology
- File organization follows project structure

## 5. Test Coverage

Are core behaviors tested?

- Tests exist for new/modified functionality
- Tests verify external behavior, not internal implementation
- Edge cases from dimension 2 are covered
- Tests are deterministic (no flaky tests from timing or order dependencies)
- Test names describe the behavior being verified

## 6. Maintainability

Can the next developer understand this?

- Naming is clear and consistent
- Complex logic has comments explaining WHY, not WHAT
- No unnecessary duplication
- No dead code left behind
- Error messages are actionable

## 7. Mechanism Budget

> 范围（软维度，非必查）：变更净新增机制（新机制/子机制/对外承诺）时可选用此维度作焦点。纯修 bug、纯删除、纯重构豁免。复盘记录破例（搭档裁决豁免 + 特性文档引用裁决）亦豁免。

Does the addition carry its full future cost explicitly? (加法自带全部未来：加 M 意味着同时接受它将要生成的问题类)

- Check the feature doc's「设计取舍」section for the four answers:
  ① 谁需要它（具体角色，不是「应该有」）② 失败后果（用户可感知，还是仅内部指标异常）③ 后续机制（它创造的新状态里哪些可能出错、会被怎么修）④ 退役条件（什么信号出现时该删它）
- **Net-new mechanism with no four answers → 严重发现（B4 变更标识一致性管辖，口径收口见 git 历史）**；本维度对四问答案质量独立评级：①② 答非所问（如「应该有」「提升健壮性」这类无角色无后果的答案）→ 建议发现
- Context: 病根五条（生成回路/局部有效/前提不死/路径不对称/度是全局属性）见特性文档 mechanism-budget（按标题 grep <主仓>/docs/features/ 定位——绝对路径，獭 bash cwd=对话工作区）

## 8. Prompt Size Budget (B8, 2026-09-17)

> 基础维度（diff 触及 prompts/scheduled/*.md 时必查，不占焦点名额）。防线前移：PR 合入前拦截，取代「DB 写入时静默降级」的末端哑防线。

Does the diff grow scheduled-task prompt templates unchecked?

- Run `npm run lint:prompt-size` — exit 1 (over budget) = severe finding
- Net growth >500B without PR-description declaration (等量出清 or 净增理由) = severe finding
- Check frontmatter `budget_bytes` overrides are justified in the feature doc
- Context: 体积失控事故（2026-09-17 定性重大事故）——daily-health-check.md 23 天 4.6 倍（18 PR +185/-24 纯加法），超 DB CHECK 后同步失败静默降级，DB 跑三周旧版。根因不是文件大，是系统没有控制自己变大的能力。
