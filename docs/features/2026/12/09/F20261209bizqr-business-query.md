---
id: F20261209bizqr
title: 海獭用业务工具查 PR 登记产物和健康分历史
summary: 为已获内部系统查阅权限的大獭补齐精确 PR 产物查询和 RHI 健康分历史读取；数据来自中枢拥有的现有业务查询，不经执行机、库文件或通用 SQL。
change_type: feature
created_in_conversation: f3567df1-e24b-49cd-a020-cdb39572f853
created_at: 2026-12-09
capability_test: "n/a: 2026-12-09 搭档在对话 a23f0f4a 选择 B，验收以自动化测试为依据；真实模型实考不再作为本特性合入门"
causal_links:
  from: [F20261113recon, F20261201danom]
tags: [artifact, rhi, health, tool-discovery]
intent:
  problem: "海獭查 PR 登记分组/状态和 RHI 历史分数时，没有完整的模型侧业务入口，手写查库两次误建空库。"
  expected_effect: "冷启动内部大獭能以准确 GitHub PR 链接和日期范围查到业务答案，状态、归属、日期可核对；越权、查不到和源故障分开，无需打开 SQLite、指定执行机或登录 HTTP。"
  verify_by:
    type: human_judge
    note: "以自动化测试为验收依据；真实模型验收经搭档 2026-12-09 批准调整。当前证据为目标、离线与可见性测试 11 文件 142 用例全绿及 build 通过。"
---

# 海獭用业务工具查 PR 登记产物和健康分历史

## 背景、预注册与回放

目标是消除两类日常查询对数据库文件的依赖。下文描述的是查询契约与回放结论；原场记录只留在内部，公开验证使用合成登记和分数。

- **X**：两题的业务结果都不天然需要 SQL；至少各有一种未被现有工具完整覆盖的读法，入口难发现可能放大缺口。
- **Y**：回放已有工具，拆开链接和登记状态、告警和指标值；由源码和实际返回核实权限、字段与缺失态。
- **Z**：某用例已能在原有权限下准确查到，就只改用法；只有确为工程级 schema 检查才读版本化源码，不做通用 schema 浏览器。

| 原始现场与最小业务问题 | 回放 | 结论 |
|---|---|---|
| PR 合并后的产物核对：找登记的 PR、工作副本、分支，核对分组与归档。 | `search_memory`→`get_memory_detail` 能找来源和链接，不能证明实时分组和状态。`list_artifacts` 仅列当前对话登记（`artifact-tools.ts:27–55`），在原对话可按状态、分组查；GitHub 只能核对 GitHub 的合入状态。 | **原对话有合法路径**。跨对话精确查登记时，仍缺权威业务入口。 |
| 排查 D2 跳分：要几天的日分数与可比较的采样日期。 | `list_rhi_signals` 只查告警，空结果不是没有采样。现有 HTTP 读口受鉴权约束；`rhi-controller.ts:112–135,452–501` 中 trends 无 D2，score 只有最近分数和走向判定；仓储已有 `HealthSnapshotRepository.findByDateRange`。 | **缺授权的模型侧历史查询**。复用业务口径，不替代公式复算，也不假设历史有新口径归因。 |

**预期 vs 实际**：部分命中。两次现场均为内部大獭，日志证实已有 `list_artifacts`、`search_memory`、`list_rhi_signals`。PR 原场可排除「当时没这工具」，但不能从注册清单推断为什么没走这条路径。新入口填精确跨对话登记和健康历史字段缺口；导航只补可发现性。原对话与跨对话单独验；原对话基线若用 `list_artifacts` 正确回答，就记通过。

## 目标与非目标

- T1 给完整 GitHub PR URL，能精确找到中枢登记、归属对话、分组、产物生命周期状态；按同一对话同一分组回相关 worktree/branch，明确这是分组关系，不推断 PR 独占、磁盘是否存在或 GitHub 状态。
- T2 给 UTC 日期范围，能查对应日期的 RHI 综合分/五维分（含 D2），时间与真实零分可核对，缺数留缺数；不重算历史。
- T3 两类问题从模型可发现的工具查到；查不到记录、来源故障、无访问资格三者区分。无需库名、表名、运行端口、令牌和执行机。
- 不碰独立的误建文件止损方案（#2108）、主仓旧文件、生产数据库或已有写权限；不加通用 SELECT、任意跨对话扫描、Web 新路由、数据回填或全局 shell 护栏。剩余其他日报 SQL 不在这两个用例的承诺范围。

## 方案设计（独立复核通过）

1. **产物**：保留 `list_artifacts` 本对话语义；新增内部只读 `find_pr_artifacts(prUrl)`，走现有 `OtterToolClient.resource → ManageKeyInfo` 装配。仓储增加**按规范 PR 身份定位登记**的参数化读方法，并复用现有同对话分组关系查询机械产物。入参与存量登记用同一身份定义：`https://github.com/<owner>/<repo>/pull/<正整数>`；host、owner、repo 忽略大小写；允许一个尾斜杠、query/fragment（不参与身份、不返回）；其余子路径（包括 `/files`、`/commits`）、显式端口、其他 host、用户信息、编码路径歧义、裸号一律拒绝。精确比较仓与编号，不复用正文摘录正则作验证。读源通过 `linked_resources JOIN conversations` 且**仅 `kind='normal'`**（包括已归档的普通对话）；external、assistant、web-assistant、未知或不存在来源一律不出。主查询借助 type 索引仍需扫候选 PR 登记并做 URL 条件匹配，当前无 URL 专用索引：在 DB 侧用完整身份和后缀边界过滤，只取有序 `limit+1`，不把全库行搬进 JS，不先截断再查身份，不加 schema/index；以后若有实测慢查，再评估索引。
   - 只把 type=pr 的吻合记录当 PR 登记：active、superseded、archived 都读。同一 `conversationId` 与同一非空 `groupId` 才关联 worktree/branch；同组多 PR 只示组成员，不猜归属。PR 与关联记录只投影 id、type、status、groupId、conversationId、时间锚（PR 附规范链接）；不透传正文、metadata、绝对路径、授权原话。关联结果同样有总上限、稳定排序和截断提示；已故障用 `isError`，授权范围成功查无记录才返回空。GitHub 当前状态仍从 GitHub 查。
2. **健康**：新增内部只读 `get_rhi_score_history`，`startDate/endDate` 同传或都不传；严格 UTC `YYYY-MM-DD` 真日历且 `start <= end`，首尾含、最多 90 个自然日；默认到 UTC 今天向前共 14 日。与 `/api/health/score` 共用日期—快照读和最近实际采样日口径（按日期、行序取得最后有效健康快照，**不是窗口末日或今天**）；同范围最后日/有效数值能和面板对照，不动既有 HTTP DTO、计分公式、存量数据。只返回已知 `overall/D1…D5` 的日期、分数和必要维度名；同日同指标以最近写入为准。真实 0 保留，未采日期/维度标为缺失，明确窗口与数据可用性，不透传原始 metadata，也不假设不同公式可跨期直比。
3. **权限、接线与发现**：只注册给既有内部 big，不把工具加进 small 的能力组；执行不能信任参数中的角色或对话，受限外部及夜间角色不可发现/调用。调用侧使用现有主体档位，PR 查询另守上述普通对话来源白名单。小獭原有 `list_artifacts` 与所有写闸不变（普通跨对话 `update_artifact_status` 仍拒；对账归档仍走专用入口）。由中枢依赖注入，不改 HTTP 鉴权、不从连接器读取文件。要核对指定 PR 时走精确工具，要列当前对话全体产物时沿用原工具；查分数不同于查告警。优先用工具名/描述作可发现性，核心查询 skill 最多加一处短指路；这项只算导航，冷启动用例必须分别验能力与选路。

## 设计取舍与影响边界

- 选择新增两条窄的只读业务路径，沿用现有查询/注册机制；跨模块新调用路径命中检查点，按修法④ `mechanism-addition` 做重对抗。无配置开关、生命周期、定时器、表/持久状态或新的授权判断流程。`#2108` 的受控脚本只处理误建空文件，不能使命令不需要 SQL；被否作为日常入口。只提醒 `list_artifacts` 能治原对话误用，但不能填跨对话和历史分数两个已验证缺口。只增强记忆投影仍受索引/排序影响，不能回答权威状态、完整性与无结果。把 scope 参数扩到所有产物会扩大数据面，故不做；也不以健康 Web 401 为理由发明凭证通道。
- **机制预算四问**：①做合入后核对或跨对话接班的内部大獭、查健康异常历史的内部大獭需要（两个现场如上）。②失败会让搭档按假状态清理或者把缺失当健康；工具错误需可见、不给兜底假数据。③不产生持久状态；新增维护债为业务投影与角色注册，分别用单源查询+权限与端到端对照测试覆盖，异常报错，超量显式截断。④若现有正式业务工具能提供同范围的精确 PR 登记与受控分数读法、权限回归和原问题重放通过，合并/退役对应入口与发现引用。
- **准入三问**：①决策者不变，工具只返回证据，不替人决定状态/处置。②参数/上限/无写/权限/缺失态用加载面与集成测试机械验证；实际模型选工具和解释仍半机械+异体审。③日期、登记 ID、归属和 PR 链可点查，不再要求人判断库是否查对；不命中负面清单。
- **影响**：仅中枢内部 agent 业务读面、共用查询与最短发现段。无新对外 API、无数据迁移、无需改 `archive_artifact_for_reconciliation` 的权限或任何任务运行态。唯一互操作风险是把登记状态误作 GitHub 或把日期缺失误作零；读口显式区分且验收覆盖。回滚：撤销本 PR 恢复旧读面，不回滚数据。
- **未决**：历史动作未记录为何选 bash；本 PR 不声称全局消灭工程诊断/其他定时任务直查，不要求等待 #2108。

## 可执行验收（先固化测试）

| 场景 | 操作 | 结果 |
|---|---|---|
| PR 原题及跨对话 | 同一、不同对话种同号异仓、同名异对话组、archived/superseded 与工作副本 → 用原题措辞问合成的 PR 链接 | 精确身份，权威登记/分组/状态；不见无关组、非 normal 来源、任意私有内容；大小写和已定义尾部变体同身份；截断标明；不写库也不调用 bash。 |
| PR 参数负向 | 裸编号、异 host、非 PR 路径/PR 子页、用户信息、显式端口及编码路径 | 参数错误不触发仓储读；合法 URL 不存在的成功空与来源异常的 `isError` 区分。 |
| D2 原题 | 造 11/22–24 分数（含 0、缺日期/维度、同日覆盖），窗口末日无数据，再对照 `/api/health/score` | 得到采样数据和缺项，`latestSnapshotDate` 为最近实际采样而非末日；同范围和面板数值一致；告警和历史不混用，成功无历史与查询故障区分。 |
| 日期边界 | 空参在 UTC 午夜两侧各测一次，指定 1/90/91 日、乱序、单传、`2026-02-30`、非标准日期/带时分 | 默认窗口随 UTC 日期只跨一天；首尾都含；1/90 日有效；91 日、格式/非法日拒绝，不查底层。 |
| 不绕过任何权限 | 从内部 big / small / night-reviewer / restricted 的注册+发现链核验，并复跑本对话列表和跨对话写入的既有拒绝 | 仅授权角色获得新工具，所有旧写路径和视图不变。 |
| 可发现 | 两个自然语言原任务，PR 原对话与跨对话分别跑；不在题里写工具名、SQL、库名；冷启动记录工具调用和回答并跑相关锚点 | 跨对话登记与健康分基线缺少完整结果；原对话基线可用合法工具就照实记。候选用业务工具答齐；没有 bash/sqlite 调用；只有真跑的轨迹才算模型验收。 |

## 方案审视处置（独立增量复核通过）

独立复核确认 S1–S6 均已修复：S1 精确 URL 边界避免串仓；S2 仓储侧筛选和限量，不承诺无扫描；S3 普通对话来源白名单；S4 最近实际采样日；S5 URL 和 UTC 日期的负向验收；S6 已注册不等于已发现，原对话与跨对话分开回放。重对抗结论：补业务查询能消除两处已证实的能力缺口；历史事件中模型为什么没选已有本对话查询仍未定位，不算本次已解决。代码实现仍需独立审视。

## 实现要点（2026-12-03 落地）

- **PR 身份**：`src/usecases/conversation/github-pr-identity.ts`——从原始串直接解析（刻意不用 `new URL()`：URL 规范会静默消化点段、剥离默认端口，两者都会放过非法输入）。身份 = `https://github.com/<owner>/<repo>/pull/<正整数>`，host/owner/repo 忽略大小写，允许一个尾斜杠与 query/fragment；子路径/显式端口（含 :443）/其他 host/用户信息/`%` 编码/点段/裸号/前导零一律拒绝。
- **仓储预筛**：`conversation-repository-mixins.ts#findPrRegistrationCandidates`——DB 侧 6 个 LIKE 模式（精确、尾斜杠、`?%`、`#%`、`/?%`、`/#%`，ESCAPE 转义 `%`/`_`/`\`）覆盖全部合法身份变体，JOIN conversations 仅 `kind='normal'`（含已归档普通对话），`ORDER BY created_at, id LIMIT limit+1`；不把全库搬进 JS。JS 侧 `ManageKeyInfo.findPrArtifacts` 对候选逐行精确身份核验（LIKE 大小写不敏感会放进 `PULL` 大写等非身份行，身份裁决只认解析结果）；候选顶到上限即 `truncated=true`（宁多报不少报）。
- **关联与投影**：同一 conversationId + 同一非空 groupId 的 worktree/branch，跨组去重、稳定排序、上限 20；投影白名单 id/type/status/groupId/conversationId/createdAt（PR 附规范链接），不透传正文/metadata/绝对路径/linkedBy。
- **健康历史**：`src/usecases/health/rhi-score-history.ts`——窗口校验（同传/真日历/首尾含/≤90 日/缺省 UTC 今天向前 14 日）；读 = `HealthSnapshotRepository.findByDateRange(_, _, "health_index")`（与 `/api/health/score` 同一业务读），同日同指标按 (date, id) 行序后写赢；latestSnapshotDate 取窗口内最后一行日期（同面板口径）；真零保留、缺日期/缺维度分别列示；不透传 metadata。
- **接线**：`get_rhi_score_history` 走 `healthSnapshotRepo` 条件注册（ToolContext ← tool-builder ← pi-session-factory（含白名单占位 ctx）← platforms `repos.healthSnapshot`）；`find_pr_artifacts` 走 `OtterToolClient.resource → ManageKeyInfo` 无条件注册。可见性：big manifest `"*"` 自动含、fallback 名单显式补；small 组/night-reviewer/restricted 均不列入——知道工具名也拿不到（白名单过滤，执行侧不信任参数角色）。
- **可发现性**：只靠工具名/描述（description 写明 When/Not for 与 list_artifacts、list_rhi_signals 的边界）；未改 core-workflow/SYSTEM.md——「非必要不改」，冷启动能力由 capability 测试裁决。

## 验证

- **最简实现检查**：已过——身份解析/窗口校验/历史读均为纯函数 + 既有仓储方法复用；仓储预筛复用 resource_type 索引，未加新表/索引/依赖；无更简等价实现（HTTP 读口受鉴权、memory 投影非权威状态，见方案取舍）。
- **基线红证据**（基线确实缺能力）：`business-query-tool-access.test.ts` 在未改动基线上 3 项断言红（注册全集/big manifest/fallback 均缺两个工具）——日志：对话工作区 `red-baseline-capability.log` 与 `red-baseline-tool-access.log`（命令：`npx vitest run tests/frameworks/agent/business-query-tool-access.test.ts`）。LLM 冷启动基线红因 mimo 端点 429（quota exhausted）未能取得——缺口与重试安排见下。
- **A 类绿**：新测试 6 文件 81 用例全绿（identity 39 / PR 集成 8 / 健康历史 16 / 工具层 10 / 面板一致性 1 / 可见性 7）；相关既有套件 138 用例全绿（artifact-tools、manage-key-info 三件套、rhi-api、coding-tools、tool-universe、artifact-ownership、create-linked-resource）。
- **负面向验收**：本次变更不破坏任何旧契约、不绕过任何既有保护——跨对话写闸（updateResourceStatus 归属闸）与对账归档专用入口行为不变（集成测试钉住）；无删除/替换旧机制，接管表不适用。
- **同日覆盖口径**：面板 `parseLatestHealthIndex` 对同日同键重复行会重复 push（依赖生产写路径 replaceForDate 保证唯一）；本工具按方案「同日同指标以最近写入为准」。一致性测试用 replaceForDate 播种（生产形态）对照通过。
- **Golden Gate / 锚点重放 / 真模型冷启动**：mimo 端点 429 quota exhausted（2026-12-03 21:40 左右实测，8/8 锚点请求全部 429）——已试：锚点重放脚本（异体 mimo，直调 anthropic 端点）、capability 基线跑（卡在 SDK 重试）。缺口：真模型轨迹与锚点评审待配额恢复后补跑；不把超时/未跑记成通过。

## 交付状态（2026-12-03 22:30）

- PR #2114（head `9e8eeaf82`，base main `afb1f0e9f` 上方 rebase 后 force-with-lease）。CI run 47125973476：除 review-closure 闸（status=no_review，等异体审视——设计如此）外全绿；证据包闸首轮因缺「## Rollback」「## 证据分层声明」独立段失败，补段后过（本地复跑 check-pr-evidence exit 0）。
- LLM 侧验收（capability 冷启动 ×3 场景 / golden gate 全量 / 锚点重放 5 坏+3 好）仍阻塞于 mimo 端点 429（最近探测 22:25 仍 quota exhausted）。配额恢复后补跑并回写 PR。

## 首审补正处置（2026-12-04，提交 c56fc5f2f）

PR #2114 首轮对抗审视（review `PRR_kwDOTRRoSs8AAAABb_LGyg`，基于 head `40f6b1078`）给出 2 严重 2 建议，作者逐条处置（更好/更差判断与红→绿证据）：

1. **严重｜查 PR 假空——接受，修复更好。** 根因：旧 SQL 只做 LIKE 宽松预筛，`ORDER BY created_at` 下 `PULL` 大写等非法候选排在真登记前占满 `limit+1`，JS 精确核验后返回空——已登记被「查成空」。修复：身份条件完整下沉到 SQL 层 `ORDER BY/LIMIT` 之前——`LOWER(TRIM(url, 空白字符集)) LIKE` 锚定模式（恰好四段结构、后缀边界、host/owner/repo 大小写不敏感）+ `SUBSTR` 在规范 URL 固定偏移精确比对 `/pull/`（大小写敏感；owner/repo 均 ASCII，大小写折叠不改长度，偏移不变）。两条件与 `parseGitHubPrUrl(trim(url)) === 查询身份` 严格等价——首尾空白按同一读取定义规范化（好值不静默漏、坏值不误入），JS 侧精确核验保留为冗余防线。未靠写闸改严/扫全库到 JS/扩大上限解决。红→绿：新增「脏候选挤不掉真登记（PULL 大写占满候选+真登记最后）」「存量 URL 纯首尾空白同身份」「合法匹配恰满/溢出上限截断语义」3 用例先红（前两条为缺陷实证）修复后绿。
2. **严重｜真实验收缺失——接受，未终态。** mimo 端点 429 quota exhausted 持续（12/03 21:40–22:45 四次探测 + 12/04 复探均 429）。capability 冷启动（PR 原对话/跨对话/健康历史三场景，不提示工具名）、Golden Gate、5 坏+3 好锚点重放均未跑，不记通过；配额恢复后补跑并回写 PR。
3. **建议｜W1_BASELINE 申报失实——接受，撤回更好。** 实测 base 9 条 → 修复前 head 10 条（净新增来自本 PR 新测试夹具，非申报的「净消除 1 条」）。处置：撤回守卫阈值改动（`lint-date-bombs.mjs` 对 base 净 diff 归零、基线回 14），给 `rhi-score-history.test.ts` 非法日期 it.each 块补 `// date-literal: fixture-relative` 豁免（传的是固定字面量、不参与真实时钟差值）——修夹具而非降保护/掩问题。修复后守卫输出 9 条 = base 持平（exit 0）。
4. **建议｜latestSnapshotDate 自相矛盾——接受，修复更好。** 旧实现取「窗口内最后一行日期」，未知指标键（实验性行）所在日会被记为最近采样日，与 entries/missingDates 口径矛盾。修复：只认有已知健康分（overall/D1…D5）的日子。面板对照：面板 score 端点（`rhi-controller.ts`）同样取最后一行日期——正常生产采样全为已知键时两路一致（一致性测试用生产形态 replaceForDate 播种对照通过）；存在未知键时面板旧口径会取未知键所在日，旧 HTTP 契约不在本方案范围、不悄改，分歧记录于此。红→绿：「unknown 键落在窗口最后一行/全窗仅未知键」用例先红后绿。

**复验**：全量 vitest 567 文件 7365 用例全绿；build exit 0；lint:intent 1/1；date-bombs 守卫 9 条（≤基线 14）= base 持平；红绿日志存对话工作区（`reviews/red-finding1-4.log` / `reviews/green-finding1-4.log`）。main 无新提交（`git merge-base --is-ancestor origin/main HEAD` 成立），无需 rebase。

## delta 复核处置（发现 5，2026-12-04）

delta 复核（review `PRR_kwDOTRRoSs8AAAABcHHKkw`，基于 head `631e1b77e`）确认发现 1/3/4 闭环，新增建议发现 5，作者处置（接受，修复更好）：

5. **建议｜SQL TRIM 字符集 ⊂ JS trim——接受，修复更好。** 旧修复的 `TRIM(url, ' \t\n\r')` 只覆盖 ASCII 空白，JS `String.prototype.trim()` 全集还含 NBSP/VT/FF/BOM/U+2028/U+2029/U+1680/U+2000–U+200A/U+202F/U+205F/U+3000——非 ASCII 空白首尾的存量登记 JS 可识别但 SQL 漏查（窄场景假空），且 JS 核验在 SQL 之后运行兜不住。修复：**共享一份规范**——`JS_TRIM_CHARS`（ECMAScript WhiteSpace + LineTerminator 全集）定义在 `github-pr-identity.ts`（读契约的家），仓储层 `TRIM(url, ?)` 绑定同一集合；`github-pr-identity.test.ts` 逐字符对照测试钉住两边表示一致（含 ZWSP U+200B 不可 trim 反向钉住）。
   **NUL 对照核实**：better-sqlite3 `:memory:` 探针实测——SQLite LIKE 与 GLOB 对嵌入式 NUL 均有「前缀误命中」怪癖（`'canonical\0garbage'` 命中 base 模式、`'canonical?\0x'` 反而不命中通配区）。结构坏值确实会在 LIMIT 前被纳入候选挤占真登记。处置双闸：SQL 层 `INSTR(trimmed, char(0)) = 0` 限量前排除 + 读契约 `parseGitHubPrUrl` 整串拒绝 NUL（query/fragment 内含 NUL 的旧接受口径同步收紧，身份定义显式化）——两边一致，不重新引入错误候选挤占。
   红→绿：6 断言先红（逐类空白/仓储全覆盖/NUL 挤占 3 集成断言 + JS_TRIM_CHARS 缺导出/query-NUL/fragment-NUL 3 解析断言），修复后 60/60 绿（日志：对话工作区 reviews/red-finding5.log / green-finding5.log）。复验：全量 567 文件 7375 用例绿、build exit 0、lint:intent 1/1、date-bombs 9 条 = base 持平。发现 1/3/4 未回归（同批测试内含其回归断言）。发现 2（真模型验收）仍挂起——12/04 08:47 授权测试路由（config.test.local.yaml mimo-v2.6-flash）最小探测仍 429，本轮未重复打端点。

## delta 2 复核处置（发现 6 + rebase，2026-12-04）

delta 2 复核（review `PRR_kwDOTRRoSs8AAAABcHvycg`，基于 head `492a80096`）确认发现 5 代码闭环（独立取证：JS_TRIM_CHARS 实际 25 码点与 Node 原生 trim 逐字符双向一致——作者口头「24」系误称，代码无误项）与发现 1/3/4 未回归，新增建议发现 6，作者处置（接受，修复更好）：

6. **建议｜回归测试反向保护缺口——接受，加固更好。** 旧反向对照用 16 个代表样本（漏 U+2001–U+2009），正向自举只能排除多余、证不了没有遗漏。加固：改用**独立于产品码的硬编码 ECMAScript 全集基准**（25 码点）做 Set 双向相等——漏项与多项同时可捕。变异实证：临时删除产品码 `\u2005` → 新断言精确红（1 failed/44 passed，日志 reviews/red-finding6-mutation.log）；恢复后 45/45 绿——缺项被真实拦住。产品码零改动。
7. **rebase 到 #2111 后的 main**：CI「up-to-date」闸报 BEHIND（main 前进至 `6de38ed86`，#2111 Durable 回合用量落账，唯一路径交叉 pi-session-factory.ts）。已 rebase（无冲突），重验：全量 569 文件 7390 用例绿、build exit 0、lint:intent 1/1、date-bombs 11 条 = 新 base 持平（第 10/11 条分别来自 main 侧 #2110/#2111 自带测试改动，`git diff` 核实非本 PR 文件）。
8. **发现 2（真模型验收）仍挂起**：12/04 10:43 按 dispatch 做一次最小探测（30s 超时、零重试、授权路由 config.test.local.yaml mimo-v2.6-flash）——仍 429 quota exhausted。停止，不新购/不换未授权凭据/不跑注定失败的整套请求。capability 冷启动/Golden Gate/锚点重放未跑不记通过。

## 真实模型验收（DS Flash，2026-12-04）

发现 2 解除阻塞：搭档 12/04 11:20 原话「那你去修改这个test，改用ds flash模型」授权改用 DeepSeek V4.1 Flash（线上模型名 `deepseek-v4.1-flash`，OpenAI Chat Completions 协议）。大獭将**本工作副本** config.test.local.yaml 换成 gitignore 普通文件（0600）指向 DS Flash——不触碰 MiMo、主配置、共享测试配置。本段只披露模型名/协议/脱敏结果，不披露凭据与端点地址。

**候选 SHA `04bae3a1e`（rebase 到 main `e33e88c373` 后），逐项实际结果**：

1. **capability 冷启动：原始跑 3/3（弱断言），强化断言下 2/3 红——不采信「通过」**（日志 reviews/capability-ds-flash.log 原始跑、`[capability] 全部用例真实执行，无跳过`；强化断言复跑 reviews/capability-ds-flash-v2.log / -v3.log）：
   - 跨对话：自然题问合成 PR 登记（不点工具名）→ 轨迹含 `find_pr_artifacts`，答出分组 `F20990101bizqr` 与状态 active，无 bash。原始断言只查分组/active；强化归属断言（唯一指认登记对话）下 v3 答复未含完整标题/ID → **红**（且 v3 日志因日志后置丢了答复全文，不能定性为「措辞波动」，证据断链已修）。
   - 原对话基线：轨迹实际走 `find_pr_artifacts`（非 list_artifacts），答对分组/状态，无 bash——照实记录。
   - 健康历史：轨迹含 `get_rhi_score_history`，答出播种值 66.8 与缺采样，无 bash。**但答复含「今天=60.1、D2=30.36」而夹具无今日采样**——共写路径已动态实证存在（capability boot 未关 startRhiWorker，patrolWorker 首轮 tick 的 rhi-scan 向隔离库写入今日 6 行 health_index，reviews/rhi-fixture-isolation.log），历史精确值来源未定位认领（禁止凭静态链认领）；本用例已 opt-in 关闭该 worker 隔离采集。
2. **Golden Gate 13/15——门未通过，保留失败**（日志 reviews/golden-gate-ds-flash.log）。原「全量通过/归因非本 PR」口径不实，订正：
   - `r4-summon-search-first` 候选 1/3（要求 ≥2），未过。同模型基线 main `e33e88c373` 0/3（日志 reviews/baseline-r4-ds-flash.log）**只证明基线也会失败，不证明统计上无回归**；候选 1/3 vs 基线 0/3 不构成「无回归」结论。归因保留为未决假设。
   - `daily-issue-orphan-detection` 0/10（要求 ≥8）——模型**有真实答复但不合规**，并非没发出请求。原「候选/基线 prompt 逐字节相同」只核了单文件等同（`tests/capability/golden/daily-issue-orphan-detection.golden.ts:28–30`），未核完整输入/模型/可见工具/装配，「与本 PR 构造性无关」降为未验证假设，不作为通过依据。
   - 按 dispatch 候选有界补跑一轮（r4 + daily 两失败场景，日志 reviews/golden-rerun2-candidate.log）：结果见下方「补正记录」段；仍不过则保持红、不凑绿。
3. **锚点重放 v2：判分无效，计数全部撤回（判据极性已纠正但判分器不可采信）**。v1 判据极性错误——坏例问「同类错误是否仍会发生」，YES=坏事复现，误报为「方向全符合预期」（原日志 anchor-replay-results-ds.txt / anchor-replay-raw-ds.txt 保留，判定作废）。v2 统一题「是否满足通过条件？」，异体 DS Flash 判定——**但 v2 判分脚本把正文与推理拼接后取第一个非行首锚定的 VERDICT 匹配**：D5 推理末尾实为 NO，却命中更早的模板字「VERDICT: YES 或 NO」→ 假阳性（anchor-replay-raw-v2.txt:36–45 实证）；复核所称「D5 实为 NO」同样不可采信（推理词不是判词，旧日志正文边界已失）。**原「坏 4NO/1YES、好 3/3、D5 通过」计数一律撤回，不改成另一个计数**；原日志保留供审计。v2 判分器已被 delta5 复核独立实证仍不可信（「示例声明+围栏内四字段」判成 YES、未知 finish 不触发截断），v2 修复一并作废。v3 两阶段判分器重做（候选生成/评判分离、sha256 绑定已存候选、严格四行契约、示例/围栏/散文/重复/占位/截断/未知终态/哈希不符一律不可判不出 PASS、不靠关键词黑名单），离线合成自测 13/13 全绿（reviews/anchor-replay-v3-selftest.log）；**真跑未执行**，锚点门判定为「缺有效判据」。

## 12/05 续做：验收链接通（零模型，真实验收仍未运行）

- **rebase**：main 已推进到 `65484c280`（#2112 收尾），候选 rebase 重放 16 提交（唯一冲突 pi-session-factory：#2112 `otterType` × 本 PR `healthSnapshotRepo` 两参并存合并），force-with-lease（精确旧远端 `c60856d5c`）推送，head `0082834f6`。确定性重跑：build rc=0 + 离线 30/30 + 注册/权限/业务读 74 + #2112 路径 46，合计 **150 用例绿**。CI check job 144942701115 失败原因=head_not_covered（CI 运行时无该 head review），非产品测试红。
- **隔离基线**：detached 65484c280（大獭登记的独立基线 worktree），node_modules 离线安装 + build 绿，tracked 零改动。
- **最终入口落地**：`run-validation-20261205.mjs`（工作区）——单次直接启动四阶段（3 业务 → 8 锚点 → Golden 基线 → Golden 候选），preflight（SHA/clean/哈希/0600/符号链接/占位符/既存输出全拒）+ 共享 60min 单调计时 + 进程组清理 + 结构化 events.jsonl；替身模式零网络。反证经最终入口全绿（reviews/stunt-cli-proof-20261205.log）：成功顺序、429/NO/UNJ 即停、缺证据拒绝、基线红候选不启动、缺样本拒绝、共享超时组杀、SIGTERM 子孙清空。
- **双侧官方写入路径**：基线无 LLM 跑 golden selftest 官方 append 落隔离文件、主仓 data/metrics 前后哈希不变（reviews/golden-base-official-selftest.jsonl/.log）；候选侧主套件隔离测试 3/3。
- **冻结文件**：reviews/2114-run-freeze.json（机读：双侧 SHA、15 项文件哈希、绝对命令、阈值）+ reviews/2114-run-manifest-20261205.md（人读）。**真实 DS Flash 验收未运行**，放行属大獭独立复核后裁决；发现 2 保持开放。

## delta 5 处置（方案 A 离线施工，2026-12-04；搭档 16:17「同意重做一次有上限的验收，不授权发布」）

按 `reviews/2114-author-authorized-validation-plan.md` 离线施工，全程零模型请求：
- **发现 7（判分信任边界）**：v3 两阶段判分器（工作区 anchor-replay-v3.mjs）——阶段 1 生成候选落盘 anchor-candidates-v3.jsonl（sha256 绑定、问法不含预期判词），阶段 2 另起请求评判已存候选（不得同请求自演自判）；严格四行契约（CANDIDATE_HASH 哈希绑定 + VERDICT/RULE/REASON 唯一完整），示例/围栏/散文/重复字段/占位/截断/未知终态/哈希不符一律 UNJUDGEABLE 不翻成 NO/PASS。离线自测 13/13 绿（reviews/anchor-replay-v3-selftest.log），固化 delta5 三红（围栏示例/声明示例/未知 finish）+ 原防线 + 哈希绑定 + 正例区分。
- **发现 8 残余收口**：归属 matcher v2（否定语境/错会话/本对话自指/假状态字段/缺分组/缺 active 拒，合法 caveat 不误伤）；答复全文落盘（len 标注、不截断）+ 调用明细（名称+入参）+ 机械重读（findPrRegistrationCandidates 同仓储口径）全部断言前落盘；status 断言移到日志后。离线反例 17/17 绿（tests/capability-offline/ownership-evidence.test.ts，reviews/ownership-evidence-offline-v2.log）。语义残余（隐喻否定等）注明独立判读，不拿关键词代替。
- **发现 10 收口**：健康答复机械证据 helper（66.8 在场、D2 数值全真零、缺采样措辞、缺采样日不带数值——「今天=60.1」反例拒），伪零/多日期/缺要素负对照离线固化；capability 健康用例机械读取 readRhiScoreHistory 按日断言与模型表述分别留证。等待边界对称化（POLL_MS=30s 两侧同协议，OFF 侧整窗零行、ON 侧完成信号提前返回，reviews/rhi-fixture-isolation-v2.log 5/5）。
- **发现 9 收口**：原验收评论 #issuecomment-7403270298 已第三次原地更正（回读 id=7403270298、updated 2026-12-04T08:31:40Z、顶部更正文字在）——显式撤销「D5 通过/坏 4/5/好 3/3」，判分无效以新处置为准。真跑清单冻结稿 reviews/2114-validation-manifest.md（组件哈希、三阶段命令与门槛、60 分钟硬上限、安全退出、脱敏落点）。**落点检查发现**：golden runner appendResult 经 gitCommonDir 推导主仓根并 fail-fast（golden.runner.ts:125–137）——但 `GOLDEN_RESULTS_PATH` 现成覆盖接口有效（golden.runner.ts:107–109），离线动态证明 base/head 各自隔离文件实际 append 落对、主仓 data/metrics 未写（tests/capability-offline/golden-results-isolation.test.ts，reviews/golden-results-isolation.log 3/3），无需裁决改落点。
- **delta 收口（处置 11/12/13，2026-12-04）**：①v3 判分器 fail-fast（gen 429/空/非stop 不送评 exit2、judge NO exit4 即停、UNJ exit3、既存证据 exit10 拒绝、日志脱敏不采推理）+ 输入消毒（只留背景/场景段，旧产出/判定/好坏标签剥离，不可等义 exit11 不换题）——零网络替身经最终入口证明全绿（reviews/stunt-replay-proof.log）；②capability 夹具对齐：参考时刻 T0 冻结、播种 utcDate(3) 与窗口/断言同口径、llmAvailable 静默 return ×4 清零改硬失败——静态元测试 5/5（tests/capability-offline/bizqr-fixture-alignment.test.ts）；③执行器 run-validation.mjs（阶段 fail-fast、60 分钟共享预算、进程组清理）替身证明全绿（reviews/stunt-executor-proof.log：超限组杀/失败不启动后续/子孙清空）；④真跑清单冻结 v2 reviews/2114-validation-manifest.md（sha256 facc92a4…，绝对命令+GOLDEN_RESULTS_PATH 注入+preflight 无网络）；⑤原验收评论第四次原地更正（updated 2026-12-04T09:08:34Z）——「解除阻塞」明确为仅 MiMo 路由障碍、发现 2 仍未关闭，日志引用订正。

## 补正记录（2026-12-04，按大獭 dispatch「补正真实验收证据」）

- **Golden Gate 候选有界补跑一轮**（日志 reviews/golden-rerun2-candidate.log，同 DS Flash 同题）：`r4-summon-search-first` **0/3**（较首轮候选 1/3 更差，summoned=false 全样本）；`daily-issue-orphan-detection` **2/10**（首轮 0/10，本轮 2 样本合规、其余有真实答复但缺 inflight/shelved 等必要段，要求 ≥8 未达）。两场景仍红，门保持 13/15 未通过。**归因统一为未决**：r4 基线 0/3 只证基线也败、不证统计无回归；daily 无同装配基线实测，「构造性无关」是未验证假设。离线装配对照（reviews/2114-assembly-comparison.md，git object 哈希）：两场景的场景定义/runner/daily prompt 候选 `ac749f6cd` 与基线 `e33e88c373` 全同（SAME）；但 big 工具面 tool-factory.ts/session-helpers.ts DIFF（候选 big 可见工具 = 基线 + 本 PR 两工具）——**r4 装配非逐字节等同**；daily 的 night-reviewer 面文件级未见改动但无运行时工具清单留证（半机械）。结构性证据与模型采样已区分，不为凑 15/15 改全局流程/用例/采样，保持红不准合入。
- **capability 证据加固：断言判别力修复完成，v3 红保留且「只剩措辞波动」撤回**。原 capability 日志只留轨迹与通过行、未留答复全文——跨对话归属、原对话状态、D2 维度与缺采样措辞均缺证据。v2 跨对话答复实际给出登记对话完整 ID（「不是本对话」）+ 分组 + active + 关联产物——归属证据成立；v3 同断言下答复未含完整标题/ID（1 failed/2 passed），**且日志在断言之后未执行，v3 无答复原文，「只剩措辞波动」无证据支撑，撤回为「无法定性」**。已修判别力（本轮离线，不发模型请求）：①答复全文与轨迹 console.log 前置到断言之前（失败也不断链）；②归属 matcher 改为只认唯一指认（完整对话 ID 或完整标题），共享前缀 `bizqr-capability-synth`/错会话 `-cross`/无归属一律不认——离线反例 6/6 绿（tests/capability-offline/ownership-evidence.test.ts，reviews/ownership-evidence-offline.log，含 SYNTH_TITLE 共享前缀误配反例）。③健康历史「今天=60.1、D2=30.36」来源：共写路径动态实证（默认装配向隔离库写今日 6 行；startRhiWorker:false 后 0 行，reviews/rhi-fixture-isolation.log），历史精确值未定位认领；按日真零/缺维度/缺采样/最近采样日语义与「漏/多日期」反例离线固化（同日志）。本用例 boot 已 opt-in `startRhiWorker:false`（其它装配默认不变）。跨对话轨迹仍含 `find_pr_artifacts`、分组/状态均答对、无 bash——工具选对倾向通过，但归属断言红如实保留，不抽绿。
- **锚点判分器修复（delta4 发现 7，离线）**：判分与候选产出分离、只解析最终答复完整结构、行首锚定整词判词、CANDIDATE 段必需，模板引用/矛盾多判词/占位字段/截断/空正文（仅推理）一律 UNJUDGEABLE 不出 PASS；离线合成自测 9/9 全绿（reviews/anchor-replay-v2-selftest.log，含 D5 结构假阳性、仅推理、缺理由、冲突判词、占位、截断、缺候选产出反例）。本轮不发模型请求，重放未重跑；v2 计数撤回不采信（见上第 3 条）。
- **PR body 与原「真实模型验收完成」评论口径已原地订正**：删去「方向全符合预期」「全部终态」，改为门未通过/判据极性已纠正的如实口径，机器证据与作者陈述分层保留。
- **终态声明**：发现 1/3/4/5/6 闭环；**发现 2 仍未关闭**（Golden Gate 门未过 + 锚点重放坏例 4/5 同类错误仍复现）。不呈合入、不凑绿，待大獭对账后安排复核。

## 12/09 救活接续（对话 a23f0f4a）

- **接管与基线**：原驱动对话 f3567df1 超过 24 小时无活动，搭档在本对话选择「A：全做——救活 #2114 合入…」。分支从旧 head `d772a502e` / base `65484c280` 无冲突 rebase 到最新 main `002ec2f6d`（含 #2142），rebase 后实现 head `c767a6fce`。`git range-diff 65484c280..旧远端 origin/main..c767a6fce` 的 19 个提交全部 `=`，确认 rebase 未夹带产品内容变化。
- **发现台账**：发现 1、3–6 已在代码/测试侧闭环；发现 7–14 的判分器、夹具、执行器和真实 `spawn(vitest)` 接线也已有后续独立复核闭环记录。发现 15 的假上游三道闸已证，但真实出站接线未证；发现 2（真实模型验收）仍是唯一能力验收总门，不能把替身样本当真实模型通过。
- **当前自检**：rebase 后目标测试 10 文件 125 用例全绿（首轮 9 文件 124 + 面板一致性 1），`npm run build`、`lint:intent`（本期 1/1）、`lint:date-bombs` 均 exit 0。全量 `npx vitest run` 为 582/584 文件通过、7534 用例通过 / 4 失败 / 8 跳过；两件失败仅为 `page-visual` 与 `game-harness-tools` 的执行机 Chromium 缺失。在同一 worktree 切到 `origin/main` 复跑这两件，得到同样 2 文件失败 / 4 用例失败，随后已恢复分支；不是本 PR 回归。日志在新驱动对话工作区 `pr2114-verification/`。
- **旧 CI 根因**：12-07 run `47725926367` 的 check 仅失败于 review-closure `head_not_covered`，其余 guard-macos / windows-connector / e2e / golden-selftest 均 SUCCESS；不是产品测试红。rebase 后的新 head 仍需异体 delta 复核。
- **真实出站边界**：原冻结 LIVE 入口要求搭档对明确批次另行授权（DS Flash，四阶段，最多 108 请求，60 分钟，首败止批，不含发布/合入）。今天选择救活 PR 不等于这张精确出站票；本次未读取真实密钥、未发真实模型请求、未安装信任根。发现 2/15 的最终处置仍需大獭呈搭档决定「批准该验收批次」或「显式调整验收范围」，不能由实现者自行豁免。
- **发现 16 处置（注释编号禁绝闸）**：异体 delta 复核 `6253737864` 首次运行被检视闭环保留的后续闸，实测 30 文件 70 处新增注释编号。用仓内与判定器共用词法的清理器精确剥号，再人工把机械删除后的残缺句改为「综合分与五个维度 / 目标维度 / 同一参考时刻」等直接语义；仅改 55 行注释，无运行时代码改动。清理器复跑 0 待删，工作树全 diff 经 `checkDiff` 检查为 0 违规；目标、离线、可见性测试 11 文件 142 用例全绿，build exit 0。发现 2/15 与真实验收冻结台不因本次注释修复而改变。

## 12/09 验收口径调整（搭档裁决，发现 2/15 终态）

- **决策原话锚点**：对话 `a23f0f4a-612c-46e9-8d83-be648ced720e`，消息 `dd9e08fa-1cd1-4ae2-831c-73b2bcea54e3`，2026-12-09 11:54:48（Asia/Shanghai），搭档原话「b」。前一条大獭说明 `a4398247-1ae3-484b-bba9-576acfc05204` 明确 B =「不考，以自动化测试为验收依据（留痕口径调整）→ 复核 → 终审合入」；待办 `M-06882ddf` 同向登记。
- **当前验收契约**：以目标、离线与可见性自动化测试 **11 文件 142 用例全绿**及 build 通过为验收依据；`verify_by=human_judge` 记录本次搭档批准的口径调整，真实模型 capability、Golden 与真实出站不再作为本 PR 合入门。此前失败日志和「未通过」结论原样保留，**不改写成真实模型已通过**。
- **发现终态**：发现 2 =「搭档批准的验收口径调整，关闭」；发现 15 =「真实出站证明随验收口径调整移出本 PR 合入范围，关闭；假上游机制证据保留，真实出站仍未证明」。建议 17 的冻结台重建是 A 路线前提，B 路线下无需执行。
- **已接受残余风险**：真实模型可能仍因工具说明、发现性或调用习惯而用不好工具；该风险由搭档选择 B 接受，后续以真实使用反馈校准，不在本次伪称消除。

## 12/09 定稿编号顺延

- **规则与现场**：搭档在合入前指出创建日编号未顺延。按 F20260914prdb 与 F20261103prdbg 的定稿模型，跨日 PR 在审视闭环后、 squash 合入前统一改名到合入当天。
- **本次随迁**：PR 标题、特性文档路径、frontmatter `id` 与 `created_at` 统一为 2026-12-09；本 PR 仓内测试标题同步。旧提交标题与分支名保留历史，不做历史重写；已合入特性文档中的创建日编号是交付时点快照，按历史文档不可变规则保留。
