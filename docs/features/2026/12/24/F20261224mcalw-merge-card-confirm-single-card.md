---
id: F20261224mcalw
title: 合入确认卡单卡核验与发卡预检对齐，修复前端错误提示被「发送失败」覆盖
summary: "#2331 合入确认卡点击必报「发送失败」：后端把整条 speak 唯一 PR 和整卡 otterCard.submit 总数当授权条件，导致多 PR 同发或带「先不合入」按钮的卡必 409；前端非 2xx 分支 throw 后被自身 catch 再弹「发送失败」覆盖。改为点击确认只核验被点卡内唯一合入目标与对应 canonical PR 仓库（歧义仍拒），发卡侧用同一函数预检拦截死卡并同步四处契约模板，前端透传后端 error 且只提示一次。"
change_type: fix
created_at: 2026-12-24
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
modules:
  - src/usecases/matter
  - src/interface-adapters
  - web/src/pages/conversation
capability_test: "n/a: 确定性代码逻辑与按钮字面量契约修复，按钮格式由机械预检与点击核验双重兜底，非 LLM 能力评估项"
intent:
  problem: "点击合入确认卡按钮必报 409 且前端只显示「发送失败」；发卡契约本身诱导多卡多按钮和无 data.pr 的死卡写法"
  expected_effect: "同 speak 多张不同 PR 合入卡各自点击 200 受理；带非合入选项按钮的合法合入卡 200 受理；跨仓同号歧义/无对应 canonical 链接/无 data.pr 或 summary 不一致的卡点击返回带 code 与具体原因的 409 且发卡侧当场打回；前端确认失败 toast 恰好一次并包含后端具体原因"
  verify_by:
    type: behavior_check
---

# 合入确认卡单卡核验与发卡预检对齐（#2331）

## 预注册与预期 vs 实际对照

动手前的预注册（固化于开工记录）：预期存在「后端单 speak 唯一 PR / 单卡唯一 submit 限制」与「前端二次 toast 覆盖」双根因；修复前新增多 PR、多按钮用例必红，修复后授权仍严格绑定被点卡的 PR/仓库；若基线新用例在基线代码即返回 200，则放弃原预期改查其他 409 路径。

实际对照（**主方向命中，根因 1 机制比原预期多一条上游诱因**）：
- 基线实测新增后端用例 6 条全红、前端确认 409 toast 用例 1 条全红，无「基线即 200」反转。
- 根因 1 在代码现场拆成三处叠加：
  1. `parseMergeConfirmationTarget` 复用 `parseMergePresentationTarget`，其 `uniqueCanonicalPr(body)` 要求**整条 speak 只有唯一 canonical PR URL**（`src/usecases/matter/merge-target.ts` 原 189-210 行），同 speak 两张不同 PR 卡互相毒化。
  2. `submissionNumber` 正则只认带 `data:{...}` 的固定调用形态，不匹配时回退 `source.includes('合入')`（原 `merge-target.ts` 第 100 行与第 147 行），于是 `otterCard.submit({ summary: '先不合入' })` 被判为 `invalid`，污染整卡计数。
  3. **上游契约诱因（比原预期多出的部分）**：`tool-factory.ts` 的 `speak` description 与 `.pi/skills/worktree-isolation/SKILL.md` 第 79 行给出的授权按钮示例写的是 `otterCard.submit({ summary: '<PR号>合入' })`（漏 `data.pr`）；而前端 `mergeConfirmationNumber`（`web/src/pages/conversation/hooks/useCardBridge.ts:54`）要求 `data.pr` 为正整数且等于 summary 编号才走合入确认通道——按这句提示写出来的卡，前端根本不会走确认通道。同时 `html-card-contract-tool.ts` 强制「有需介入残留时必须给两个按钮」，却没写清非合入选项的 summary 写法。
- 根因 2 与预注册完全一致：`web/src/pages/conversation/index.tsx` 的 `!response.ok` 分支先 `showToast(...)` 再 `throw new Error('sendMessage failed')`，紧接被同函数外层 `catch` 捕获再 `showToast('发送失败', 'error')`，且不读响应体 `error` 字段。

## 根因与现场锚点（对应 issue #2331 生产记录）

- 生产 409 锚点：2026-12-24 14:11:07 / 14:25:37（Asia/Shanghai），对话 `df954d6b-7b49-4465-9ce4-b0ec4fec3f70`，`POST .../card-confirmations` 返回 409（requestId `024ff0e4-abde-4262-82f2-e5a63648388e`、`16e4793f-7e30-4b3d-b1f1-5f850a9c3f23`），entries 无回执落库。触发卡为同 speak 两张合入卡（PR #2327、#2328）+ 两个裸链 URL + 每卡两个 `otterCard.submit` 按钮。
- 根因 A（后端确认目标解析越界耦合整 speak）：点击一张卡等价于替整张卡授权一个 PR，却被「整条 speak 只能有一个 PR 链接」卡死。
- 根因 B（按钮分类口径与前端不一致）：后端按「文本里含『合入』二字」猜合入意图，前端按「`summary` 匹配 `/^(?:PR\s*)?#?(\d+)\s*合入$/i` 且 `data.pr` 等于该数字」判合入确认——两边判据不同源。
- 根因 C（发卡零预检 + 契约示例漏 `data.pr`）：死卡在落库时畅通无阻，直到搭档点击才暴露。
- 根因 D（前端 toast 自我覆盖）：内层非 2xx toast 被外层 `catch` 的通用「发送失败」覆盖，后端英文笼统报错也未展示。

## 方案设计

### 1. 拆开两种「唯一 PR」口径（`src/usecases/matter/merge-target.ts`）

- **L2 自动绑定口径保持不变**：`parseMergePresentationTarget` / `uniqueCanonicalPr(body)` 仍要求整条 speak 唯一 canonical PR，供 `tool-factory.ts` 的 `resolveYieldMergeTarget` 自动给 matter 绑 `merge_target` 使用（避免替海獭猜多 PR 消息里的目标）。非合入选项不再误判为 `invalid` 后，合法卡也更易满足自动绑定。
- **点击确认口径改为只核验被点那张卡**：新增 `verifyMergeConfirmationTarget(body, fenceIndex, expectedPr?)`，返回结构化 `{ ok: true, target }` 或 `{ ok: false, code, error }`；`parseMergeConfirmationTarget` 改为薄封装。核验规则：
  1. `fenceIndex` 处必须是已落库的 `html-card`（否则 `card_merge_fence_invalid`）。
  2. 卡内 `mergeSubmissionNumbers` 不为 `null`（无格式无效/矛盾的合入提交），按编号去重后**恰好 1 个** PR 号（0 个 → `card_merge_submission_invalid`「该卡不含合入确认按钮」；多个不同 PR 号 → `card_merge_submission_invalid`「一卡一 PR」）。同号重复按钮因载荷完全一致不视为多目标。
  3. 若传了 `expectedPr`（来自请求 `pr`），必须等于卡内 PR 号（否则 `card_merge_pr_mismatch`）。
  4. 仓库解析：在 canonical GitHub PR URL 中筛出 `prNumber === 卡内 PR 号` 的链接——卡内（fence 内）若恰有 1 个不同仓库则优先采用；否则用整条 speak 正文里的该编号链接集合；最终不同仓库数**必须恰好为 1**（同号多仓歧义或找不到对应链接 → `card_merge_repo_unresolved`）。

### 2. 合入提交分类与前端 `mergeConfirmationNumber` 同源

`submissionNumber` 拆为 `classifyNonLiteralCall` / `submissionFromObjectBody` 纯函数（同时满足 eslint `complexity ≤ 12`）：
- 提取对象字面量内 `summary` 字符串字面量：若 `summary.trim()` 匹配 `/^(?:PR\s*)?#?(\d+)\s*合入$/i`，则它是合入意图提交，必须带 `data` 且 `data.pr` 恰好一个字面量数字并等于 summary 编号，否则返回 `null`（`invalid`）。
- `summary` 是其他字符串字面量（如 `'先不合入'`、`'先补齐再合'`、`'方案 A'`）→ 一律返回 `undefined`（普通卡回执），**不再因含「合入」子串判 `invalid`**。
- 非字面量参数（如 `otterCard.submit(payload)`）→ 附近片段出现合入 summary 字面量或 `pr: <数字>` 才保守判 `null`。

### 3. 发卡侧同源预检与 409 原因透传

- `validateMergeCardsForSpeak(body)`：遍历 `html-card` 围栏，跳过纯非合入卡（`submissions` 为空数组且非 null），其余卡调用与点击确认**完全同一个** `verifyMergeConfirmationTarget(body, index)` 预检；失败时返回具体中文原因。
- `validateSpeakBody`（`src/interface-adapters/agent-runtime/tools/tool-helpers.ts`）在落库前调用该预检，死卡在 `speak` 工具回执里当场打回，指导海獭修正后重发；把「单卡体积 + base64」抽为 `validateCardPayloads` 保持圈复杂度不超限。
- `message-controller.ts` `confirmCard` 改用 `verifyMergeConfirmationTarget(body, location.fenceIndex, request.pr)`：失败返回 `409` + `{ code: verdict.code, error: verdict.error }`；通过后照旧写入 `metadata.verifiedMergeCard`（含 `...target, cardId, actorId`）与既有确定性幂等 `entryId`、同一 `html-card-reply` 正文格式，后端 `merge_pr` 消费侧零改动。

### 4. 四处契约/模板文案同步

1. `html-card-contract-tool.ts`（`get_html_card_contract` 的 PR 呈递决策卡模板）：明确授权按钮完整字面量格式（`data.pr` 必填数字）、非合入选项按钮写法（普通 summary、可省 `data`）、一卡一 PR、正文或卡内保留该编号唯一 canonical 裸链接，并把「机械闸双闸点」说明更新为含合入卡预检的三道闸点。
2. `tool-factory.ts` `speak` description：把授权按钮示例补全 `data: { pr: <PR号数字> }`，注明 `data.pr` 必填与一卡一 PR。
3. `.pi/skills/worktree-isolation/SKILL.md` 第 79 行呈递四件套：同步补全 `data.pr` 与一卡一 PR 说明。
4. `.pi/skills/review-protocol/references/decision-briefing.md` 卡片化规范：新增「PR 合入授权按钮硬格式」条目（区分 L2 通用多选项卡与 PR 合入授权按钮）。
- 顺带收窄 `hasUnboundMergeCard`：只在卡内确有 `<数字>合入` 形态的 submit summary 时才提示「merge_target 未绑定」，避免纯非合入选项卡触发误导性补证指引。

### 5. 前端单次提示与具体原因展示（`web/src/pages/conversation/index.tsx`）

- 新增模块内错误标记 `class ToastAlreadyShownError extends Error {}`。
- `!response.ok` 时：先 `removeTmpMsg()`，再 `response.clone().json()` 读取后端 `error` 字符串：
  - 确认卡（`confirmation` 存在）→ `卡片确认未被受理：<detail>（也可直接文字回复 <pr>合入）`（无 `detail` 时用原兜底文案附文字回复指引）；
  - 普通消息 → 有后端 `detail` 展示 `detail`，否则 `'发送失败'`；
  - 随后 `throw new ToastAlreadyShownError()`。
- 外层 `catch`：遇到 `err instanceof ToastAlreadyShownError` 直接 `throw err`（不再弹 toast、不再二次 `removeTmpMsg` 之外的提示）；其他异常（如网络层 fetch reject）才弹 `confirmation ? '卡片确认请求失败：网络异常或服务不可达，请稍后重试' : '发送失败'`，最后仍 `throw err` 让 ChatView 跳过 `clearAll`、保留附件供重试。

## 安全边界与负向保护接管表

本次不放宽任何身份、来源与跨 PR 防错绑保护，只把「误判合法单卡的粗条件」替换成「精确到被点卡与目标编号的事实核验」：

| 原有保护不变量 | 本次前状态 | 本次后状态 | 证据 |
|---|---|---|---|
| 调用者必须是签名登录 Web 用户、Origin 同源、目标 entry 在同会话且为 otter 发的 html-card | 保留 | 完全不变 | `message-controller.ts` `confirmCard` 前半段未动；既有 HTTP 测试通过 |
| 授权来源只认 `metadata.verifiedMergeCard`（含 cardId、actorId、repository、number） | 保留 | 完全不变，字段结构未改 | `confirmCard` metadata 构造行未改；`tests/bootstrap/card-confirmation.test.ts` 首用例通过 |
| 跨 PR 错绑防护：卡内提交 PR ≠ 请求 PR → 拒 | 靠全 speak 唯一 URL 间接保证 | 显式校验 `number === expectedPr`，且拒绝 summary/data.pr 不一致的按钮 | `card_merge_pr_mismatch` / `card_merge_submission_invalid` 用例 |
| 跨仓库同 PR 号歧义 → 拒 | `uniqueCanonicalPr` 多 URL 返回 null（连不同编号也拒） | 同编号解析出 ≥2 个不同仓库仍拒（不同编号链接不再误伤） | 单测「跨仓同编号歧义仍拒绝」「无卡内 URL 双仓链接仍拒」 |
| 普通聊天文字 / 无 `verifiedMergeCard` 的 html-card-reply 冒充授权 | 拒 | 不变（非合入选项按钮不写 `verifiedMergeCard`，也不产生合入确认流） | 前端 `mergeConfirmationNumber` 口径未改 |
| L2 待办自动绑定 `merge_target` 的唯一性要求 | 全 speak 唯一 canonical PR + 提交数恰为 1 | 不变（仍走 `parseMergePresentationTarget`） | 单测显式断言同 speak 两卡时 `parseMergePresentationTarget(body)` 为 `null` |

**负向验收（本次主动改变了什么旧行为）**：① 发卡侧新增了对「格式错/仓库歧义/多 PR 混一卡/缺 canonical 链接」合入卡的 speak 拒绝——这会拒绝过去能发出来、但点击必 409 的死卡，并连带修正了 `yield-handoff.test.ts` 中一张既无 `data.pr` 又无 canonical URL 的旧测试夹具（该夹具在真实前端本就无法走确认通道）；② 普通消息非 2xx 时若后端返回 `error` 文案，toast 由固定「发送失败」变为后端 `error` 文案。

## 机制识别检查点判定（修法决策树① narrow-fix）

逐项核对检查点清单：
1. 新增配置字段/枚举/开关 → **未命中**（409 响应体多返回一个运行时 `code` 字符串，非持久化配置/枚举/开关）。
2. 新增状态生命周期（创建→存活→销毁）→ **未命中**（无新状态实体）。
3. 新增定时任务/后台进程 → **未命中**。
4. 新增信号类型/消息格式 → **未命中**（用户消息正文与 `html-card-reply` 格式与原先完全相同）。
5. 新增持久化存储（表/字段/文件）→ **未命中**（`metadata.verifiedMergeCard` 结构未变，只是让更多合法卡能写入它）。
6. 新增「结果被记住并在后续影响行为」的决策分支 → **未命中**（预检与核验只是既有落库/确认闸门的条件修正，不写入任何新的状态或配置字段；通过与否的即时结果即本次请求响应）。
7. 新增跨模块调用路径 → **未命中**（`agent-runtime/tools` 调用 `@usecases/matter/merge-target` 的路径在 `tool-factory.ts` 原有 import `parseMergePresentationTarget` 时已存在，本次只是 `tool-helpers.ts` 复用同模块的纯函数）。

**结论**：全部未命中，走修法决策树① 既有机制语义内修（`Modification-Class: narrow-fix`），不涉净新增机制，无需机制预算四问与重对抗门。R8.5 三问核对：决策者未变（合入与否仍由搭档亲手点确认卡或文字回复决定，预检只把原本必 409 的失败提前到发卡时告知海獭）；格式约束靠机械守卫（`validateSpeakBody` + 服务端 `confirmCard`）而非自觉；深潜成本不升反降（错误原因透传给搭档，失败可定位到具体规则）。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 同 speak 两张不同 PR 合入卡各自点击（外部可观察 HTTP 行为） | 落库含 PR 101、102 两卡与两裸链的 speak，分别 POST `/card-confirmations`（`multi-card:0` pr=101、`multi-card:1` pr=102） | 两次均 200，返回 `verifiedCardId` 分别为被点卡，未请求的另一卡不被顺带授权 |
| 卡内带「先不合入」按钮（普通 onclick 或 script） | 对 `merge-target.test.ts` 运行 vitest | `parseMergeConfirmationTarget` 返回该卡 PR 号，hold 按钮不计入合入提交也不置 invalid |
| 缺 `data.pr`、summary 与 data.pr 不一致、缺对应编号 canonical URL、跨仓同编号歧义 | 运行 `merge-target.test.ts` 负向用例 + HTTP 坏卡请求 | 解析返回 `null`；HTTP 返回 409 且带非空 `code` 与具体中文 `error`；`validateSpeakBody` 返回非 null 错误串当场打回 |
| 跨仓同编号保护未削弱 | 同一正文放 `a/r1/pull/99` 与 `b/r2/pull/99` 及卡 99 合入按钮 | `verifyMergeConfirmationTarget` 返回 `ok:false, code:'card_merge_repo_unresolved'`，不产生 `verifiedMergeCard` |
| 前端 409 只弹一次且透传后端原因（外部可观察 UI 行为） | `cd web && npx vitest run src/pages/conversation/index.card-confirm-error.test.tsx`（mock 409 `{error:'…原因锚点XYZ…'}`） | 捕获到的 error 级 toast **恰好 1 条**，包含「原因锚点XYZ」，不包含「发送失败」，且 Promise reject 给调用方 |
| 纯非合入选项卡不受预检误伤 | `tool-helpers.test.ts` 传只有 `'方案 A'` 与 `'先不合入'` 按钮的卡 | `validateSpeakBody` 返回 `null`（放行） |

## 回滚方式

PR 为标准 squash commit：直接 `git revert` 该合并提交（或回退到合入前 main）即可恢复。回滚影响仅为恢复旧的「多 PR/多按钮卡点击 409 + 前端弹发送失败」行为；数据库 schema、持久化字段、已落库的 `verifiedMergeCard` 元数据与回执 entry 格式均未改变，回滚无需数据迁移或清理。已按旧契约重发的新格式卡（带 `data.pr`）在旧后端上单卡单 URL 时本就兼容（旧 `BUTTON_SUBMIT_RE` 同样接受带 `data` 的字面量写法）。
