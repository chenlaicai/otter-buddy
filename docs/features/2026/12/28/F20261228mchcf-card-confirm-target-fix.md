---
id: F20261228mchcf
title: 修复合入确认卡误拒 409 与前端「发送失败」误导覆盖（#2369）
summary: 跨仓合入确认卡内只要出现「#5675 合入后注明关闭」这类 issue 井号引用后紧跟「合入」二字的文字，merge-target.ts 的 LABELED_PR_RE 第二分支 (?<!\d)(\d+)[ \t]?合入 就会把它当成第二个强 PR 号，导致 resolveUniqueNumber 判目标歧义返回 null，确认端点 409 拒绝；前端 handleSend 在 !response.ok 弹一次提示后 throw，又被同函数 catch 用「发送失败」二次弹窗覆盖。本次将 LABELED_PR_RE 裸号分支改为 (?<![#\d])(?<!#[ \t]*) 排除井号（含井号后空格）前缀、BARE_HASH_RE 放宽为 #[ \t]*(\d+) 同步收作弱来源，并让确认失败 toast 只弹一次且透传后端原因。
change_type: bugfix
capability_test: "n/a：解析器正则与前端错误提示分支修复，由 vitest 单测、Hono 集成测试与前端 jsdom 组件测试覆盖（merge-target.test.ts、card-confirmation.test.ts、index.card-confirm-toast.test.tsx）"
modules:
  - src/usecases/matter/merge-target.ts
  - web/src/pages/conversation/index.tsx
  - tests/usecases/matter/merge-target.test.ts
  - tests/bootstrap/card-confirmation.test.ts
  - web/src/pages/conversation/index.card-confirm-toast.test.tsx
created_at: 2026-12-28
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "跨仓 PR #7217 终审卡（唯一按钮 otterCard.submit 7217合入）被搭档点击后报『发送失败』。库内原始 entry 5293ae1c 复现：卡内可见文本含『#5675 合入后注明关闭』，LABELED_PR_RE 第二分支把 5675 计入 strong 集合与 7217 并列，parseMergeConfirmationTarget 返回 null，POST card-confirmations 返回 409；前端先弹『卡片确认未被受理』再被 catch 弹『发送失败』覆盖。"
  expected_effect: "卡内 #N 井号引用后紧跟『合入』字样不再被计为强 PR 号（仅作弱来源裸井号）；#2369 原始卡面 parseMergeConfirmationTarget 返回 { number: 7217, repository: 'colink-group/colink' }，card-confirmations 返回 200 并落 verifiedMergeCard 绑定 colink-group/colink #7217；确认失败时前端只弹一次含状态码与后端 error 的提示，不再被『发送失败』覆盖。"
  verify_by:
    type: behavior_check
---

## 案发现场与取证链

- 事发：2026-12-28 10:13（+08:00），对话 `a049a273`（colink4），CoLink PR #7217 终审卡。搭档点击「授权合入（squash）」报「发送失败」，改打字「7217合入」绕行（entries `c22c28c4` 自述原话）。
- 原始卡片条目：`5293ae1c-2f11-4294-995d-f8614f28f36c`（2026-12-28T02:02:23.705Z，speak，含 1 张 `html-card`）。`fenceIndex=0`，`cardId = 5293ae1c...:0`。
- 在 worktree 用 `npx tsx` 调用 `parseMergeConfirmationTarget(body, 0)` → 返回 **`null`**。
- 根因分解（`src/usecases/matter/merge-target.ts`）：
  1. `resolveNumberEvidence(source, card=true)` 的 `strong` 集合来自四路：`collectTargets`（卡内无 PR URL）、`LABELED_PR_RE`、`DECLARED_PR_RE`（按钮 `onclick` 里 `pr: 7217` → 7217）、`summary:` 正则（→ 7217）。
  2. `visible` 剥 HTML 标签后的文本里有「`#5675 合入后注明关闭`」。`LABELED_PR_RE` 第二分支 `(?<!\d)(\d+)[ \t]?合入` 只排除数字前缀、**没排除 `#`**，把 `5675` 塞进 `strong` → `strong = {7217, 5675}`，`size === 2` → `resolveUniqueNumber` 返回 `null`。
  3. 这违反该文件第 7 行注释自述原则「裸井号形如 issue 引用…只作弱来源，绝不据此拒卡」——既有测试只测了 `关闭 #2306`（后面不跟「合入」二字），漏了 `#N 合入…` 句式。
- 前端叠加：`web/src/pages/conversation/index.tsx` `handleSend` 在 `!response.ok` 先 `showToast('卡片确认未被受理...')` 再 `throw`，外层 `catch` 无条件 `showToast('发送失败')`——一次失败连弹两条提示，第二条泛化「发送失败」盖住真实原因（jsdom 测试实测 `showToast` 被调 2 次）。

## 方案与边界（L0 技术窄修）

- **后端**：`LABELED_PR_RE` 第二分支改为 `(?<![#\d])(?<!#[ \t]*)(\d+)[ \t]?合入`，`BARE_HASH_RE` 改为 `/(?:^|[^\w#])#[ \t]*(\d+)\b/g`（首轮检视建议：井号与数字间带空格如 `# 5675` 同样归弱来源，水平空白限定 `[ \t]` 避免跨行误吃下一行编号）。`#5675` 回归 `bareHash`（弱来源），`strong` 只含 `7217` → `number=7217`；仓库经 `outsideCodeBlocks(body)` 里正文裸链 `https://github.com/colink-group/CoLink/pull/7217` 解析为 `colink-group/colink`（`parseGitHubPrUrl` 规范小写），无需回退执行 `gh pr view` 猜默认仓。与 `merge_pr` 下游衔接已核实：`checkPrMergeable` 对 `target.repo` 同样做 `repo.toLowerCase()`（`tool-factory.ts:1310`），`matchesCardApproval` 比较 `card.repository === target.repo` 两边同为小写规范形，卡片授权链一致。
- **不改范围外的东西**：不动 `MatterMergeTarget` 手动标签逻辑（`normalizeMergeTarget` / `assertMergeTargetEvidence`），不放宽两个真实 PR 号并存时的拒判（`卡内出现两个不同的明确 PR 号仍拒判` 测试原样通过），不触碰他对话认领的议题 `#2331` 多 PR 同 speak/多 submit 语义改造范围，保持既有 L2 待办绑定口径不变。
- **前端**：`handleSend` 闭包内加局部 `failureToastShown` 标志（每次调用独立，无跨调用状态）；`!response.ok` 时尝试 `response.clone().json()` 提取 `error`（截断 160 字符）拼进提示——确认路径为 `卡片确认未受理（<status>）：<detail>`（无 detail 时回退原文案），非确认路径为 `发送失败（<status>）：<detail>`；catch 仅在 `!failureToastShown` 时兜底弹一次（确认路径兜底文案改为「卡片确认结果校验失败，请刷新确认」而非误导性的「发送失败」）。
- **机制判定前置**：本次为收窄误伤面 + 修正前端提示去重（`narrow-fix`），不新增任何硬闸、不放宽 `merge_pr` 授权校验（`merge_pr` 仍须 `verifiedMergeCard` 匹配或搭档文字原话命中），不新增跨调用状态。`Modification-Class: narrow-fix`。
- **最简实现检查**：后端 1 行正则 + 注释；前端 1 个布尔局部量 + 现有 `showToast` 分支内拼装，无新依赖、无新文件运行时抽象（仅新增测试文件）。

## 验收标准（可机械验证）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 原始 #7217 卡面解析 | `npx vitest run tests/usecases/matter/merge-target.test.ts` | PASS：`parseMergeConfirmationTarget` 对原始卡面返回 `{ number: 7217, repository: 'colink-group/colink' }`；无按钮声明的「#2306 合入后关闭」走弱来源返回 `2306` |
| 确认端点端到端 200 且绑定正确跨仓 | `npx vitest run tests/bootstrap/card-confirmation.test.ts` | PASS：POST `/card-confirmations` 返回 200，库内 `verifiedMergeCard` 为 `colink-group/colink` #7217 |
| 前端确认失败不双弹不误导 | `cd web && npx vitest run src/pages/conversation/index.card-confirm-toast.test.tsx` | PASS：`showToast` 仅 1 次，文案含 `卡片确认未受理` 与后端 `error`，无 `发送失败` 单独 toast |
| 负向：两个真实 PR 号仍拒判 / 普通发送错误仍可见 | 同上后端测试 + `useCardBridge.test.tsx` / `index.post-sn-dedupe.test.tsx` | PASS：歧义 PR 卡仍返回 null（不误放）；非确认发送 500 仍提示一次错误、handleSend 仍 rethrow 保留附件 |

## 首轮检视处置

- 建议 1（`# 5675 合入` 带空格变体残留 409）：采纳，`LABELED_PR_RE` 增 `(?<!#[ \t]*)` 水平空白排除、`BARE_HASH_RE` 同步支持井号后水平空白；修复前新增用例实测返回 `null`（1 failed），修复后转绿。

## 已知残留（非阻断）

- 跨仓 `merge_pr` 工具入参 `repo` 仍需模型按既有契约显式传目标仓（工具描述已注明跨仓必带），本 PR 不改 `merge_pr` 入参解析。
- 卡内若真写了两个不同 PR 的明确强来源（如正文 `PR 2128` 加另一 `PR 2352`）仍会返回 null 走「卡片确认未受理（409）」提示（现在搭档能看到明确 409 原因而不是「发送失败」）。
