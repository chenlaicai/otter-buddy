---
id: F20261210fiddr
title: merge_pr 合入点加定稿编号日期顺延闸：跨日未改名机械拒绝合入
summary: 跨日 PR 特性编号停在创建日、合入后 main 历史永久带错日期（11-03 与 12-09 两次靠搭档人眼兜底）。在 merge_pr 合入执行点新增机械闸：比对 PR 标题首段特性编号日期 vs 合入当日（Asia/Shanghai），跨日未顺延即拒绝并给改名指引；同日/已顺延/无编号放行。不碰 validate-commit-date.mjs 的双基准设计。
doc_type: feature
change_type: fix
tags: [guard, merge-pr, fid-date, finalize-rename, date-gate]
modules: [src/interface-adapters/agent-runtime/tools/tool-factory.ts, tests/interface-adapters/agent-runtime/tools/merge-pr-tool.test.ts]
capability_test: "n/a: 运行时工具闸（merge_pr 执行路径），非 system prompt/skill 触发语义；行为断言见单元测试"
created_at: 2026-12-10
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
from: [F20260914prdb, F20261103prdbg]
intent:
  problem: "跨日 PR 特性编号停在创建日、合入后 main 历史永久带错日期——11-03 与 12-09 两次靠搭档人眼兜底。定稿改名规程只活在检视/终审/文档三处人执行面（F20261103prdbg 堵口），merge_pr 合入执行点无机械闸拦截跨日未顺延。"
  expected_effect: "跨日未顺延的 PR（标题特性编号日期 ≠ 合入当日）在 merge_pr 合入前被机械拒绝并给出三处一致改名指引；同日/已顺延/无 F 编号（chore/dependabot/R）PR 照常放行，合法合入路径零变化。"
  verify_by:
    type: behavior_check
---

# merge_pr 合入点加定稿编号日期顺延闸

## 第一性三关

### ① 这事存在吗

**结论：存在，且已复现两次，当前无任何机械环节在合入点拦截。**

定稿改名规程（搭档 2026-09-14 定）要求：跨日 PR 在审视闭环后、squash 合入前统一改名（PR 标题 + 文档路径 + frontmatter id/created_at）到合入当天。但该规程的机械执行面至今缺合入点这一环：

- `scripts/validate-commit-date.mjs` 的判定是「偏差 > 7 天拒绝」，且 CLI 走**双基准**（PR 创建时间 + 当前时间任一通过）——这是为放行定稿改名的刻意设计（F20260914prdb），**无法拦截「创建日编号、跨日未改名就合入」**：创建日基准永远放行。
- `src/interface-adapters/agent-runtime/tools/tool-factory.ts` 的 `performMerge`（合入执行段）在检视闭环闸之后直接落审计 + `gh pr merge`，**没有任何日期比对**（该函数原实现见 git 历史，本 PR 前无日期闸）。
- 现场两次（11-03、12-09）均靠搭档人眼在合入前抓出，说明检视维度 B4、终审清单、docs 成文三处人执行面（F20261103prdbg 堵口）没有兜住——因为它们是「人执行检查项」，注意力按任务相关性排序，跨日顺延这条最容易在合入当天被漏掉。

### ② 方向对吗

**候选三条路径的比较：**

| 路径 | 覆盖「搭档点按钮/工具调用」 | 覆盖「gh pr merge 手敲」 | 结论 |
|---|---|---|---|
| merge_pr 加校验（本方案） | ✅ | ❌（见下方残余窗口） | 覆盖唯一**受管控**的合入通道 |
| CI 前闸加 | ❌ | ❌ | CI 在 PR 创建/更新时跑，不在合入时跑；跨日 PR 的创建日编号在 CI 双基准下合法，CI 无法在合入点拦截 |
| 改日期闸（validate-commit-date） | ❌ | ❌ | 会破坏双基准设计——那是为放行定稿改名的刻意设计，本 issue 不动它 |

**关于「merge_pr 是否唯一通道」的核实（关键发现）：不是。**

任务简报假设「gh pr merge 已被 bash 守卫拦截，所以 merge_pr 是唯一通道」。核实结果为**该假设已过期**：

- `F20260922pmgd`（git 8d5ae55f2）当初确实「bash 守卫拦截 gh pr merge + merge_pr 授权原话工具」一并落地。
- 但 `F20261029gbrmv`（git b550000f8）「移除 bash 守卫全部机制（守卫重建清场）」把含 `gh pr merge` 拦截的整个 bash-safety-guard 移除；v4 重建后的守卫只剩杀进程 + 凭证目录两站（`src/frameworks/agent/bash-safety-guard.ts` 的 `checkKillStation` / `checkBlacklistStation`），**无 pr_merge 规则**。
- `src/frameworks/agent/guard-intercept-classify.ts:47` 明记：「制度动作 pr_merge，v4 后无守卫拦截规则」。

**残余窗口（如实说明）**：一只獭可以直接经 bash 工具跑 `gh pr merge`，绕过本闸——同时也绕过授权原话闸与检视闭环闸。这是 v4 守卫重建留下的**既存架构缺口**，非本 issue 引入，也非本 issue 的修复范围（本 issue 只补日期顺延这一条闸）。是否要恢复「gh pr merge 守卫拦截」应作为独立议题由大獭/搭档决策——本 PR 在 Discovered Issues 记录，不擅自扩大范围。

### ③ 代价认了吗

- **时区判定**：合入日按 `Asia/Shanghai`（与 validate-commit-date.mjs 同型），跨零点边界（UTC 15:59/16:01 = 上海 23:59/00:01）由单测锁定——`Intl.DateTimeFormat` 的 `formatToParts` 保证本地日期正确，不写死 UTC。
- **正则假阳性**：`^\[F([0-9]{8})` 只认标题**首段**的 F 编号（与 validate-commit-date.mjs 同一正则）。标题含多个编号时只取第一个（即规范位置）；无编号标题（chore/dependabot/R）不匹配 → 跳过。已知边界：若标题首段编号是**非特性**的 F 形态（历史遗留），仍会被比对——但那是违反规范的标题，拒绝是正确的。
- **强制改名打断已授权合入的体验债**：搭档已授权合入、但 PR 跨日未改名时，本闸会拒绝，需要改名 + 重新过检视闭环（改名提交变更 head → 旧检视回执失效）后才能重试。这是「正确但打断」——规则本就要求跨日顺延（搭档 2026-09-14 定），打断是暴露了 PR 并未真正就绪，不是误伤。已顺延的 PR 不受影响。

## 设计取舍

修法决策树①（既有机制语义内修），Modification-Class: `narrow-fix`。merge_pr 的合入门禁链（状态闸 → 授权闸 → 时间闸 → 闭环闸）是既有机制，本次是**缺「日期顺延闸」这块补上**，不改任何既有闸的判定语义。

机制识别检查点（动手前逐项打勾）：新增配置字段/枚举/开关？无。新增状态生命周期？无。新增定时任务/后台进程？无。新增信号类型/消息格式？无。新增持久化存储？无。新增决策分支（结果被记住）？无——纯运行时比对，结果不落任何存储。新增跨模块调用路径？无——只在 merge_pr 工具内部多一次 `gh pr view --json title`。**全部未命中 → 默认走修法决策树①②③，不涉净新增机制（四问不适用）。**

机制准入三问（R8.5，本闸是「把既有规则机械化的守卫」——搭档定稿改名规程的机械化落点）：

1. **决策者变了么**：空。跨日必须顺延是搭档 2026-09-14 就已定的规则（F20260914prdb）；本闸只把这条**既有决策**机械化，不新增任何决策归属——谁授权合入、谁做检视、谁定稿改名，全部不变。
2. **靠自觉还是靠守卫**：守卫。日期比对是纯机械判定（字符串日期相等），无语义判断空间；已落成 `merge_pr` 执行路径的 fail-closed 闸 + 单测锁定。不靠「检视獭自觉核对」这类会随注意力衰减的自觉面。
3. **深潜成本降了吗**：降。拒绝回执点破「编号日期 X vs 合入当日 Y」+ 给三处一致改名指引，搭档/大獭一眼可见「为什么被拒、改哪里」，不必再人眼逐 PR 核对日期。

P0 负面清单（系统替人做人的环节）：未命中——本闸不是自动巡检替人盯、不是随机审计、不是产出限速、不是「同类不用看」跳过、不是智能预审/换皮抽查。它是「在既有的合入动作执行点加一条确定性前置校验」，与已接受的检视闭环闸（#1911/#1929）同型。

## 实现

- 新增纯函数 `checkFeatureIdDateOnMerge(title, now)`（tool-factory.ts，导出供直测，时钟可注入）：`^\[F([0-9]{8})` 提取标题首段编号日期，`Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai' }).formatToParts(now)` 取合入当日，日期相等 → null（放行），不等 → 返回 `{ idDate, todayStr }`（拒绝信息）。无 F 编号 → null（跳过）。
- 新增 `checkPrIdDateGate(prNumber, repo)`：`gh pr view --json title` 拉标题（fail-closed，查询失败即拒），调纯函数判定，拒绝时给三处一致改名指引。
- `performMerge` 在检视闭环闸之后、审计/merge 之前调用该闸——跨日未顺延即返回 terminal，不落授权审计、不执行 merge（与闭环闸同型：这是「PR 未就绪」拒绝，非授权问题）。
- 日期基准与时区与 validate-commit-date.mjs 同型，但不复用其「偏差 > 7 天」判定——本闸要的是**严格等于合入日**，语义不同。

## 影响范围

merge_pr 工具的合入执行路径：跨日未顺延的 PR 被拒并给指引；同日/已顺延/无 F 编号 PR 零变化。合法合入路径零变化（授权、闭环、审计、merge 命令均未动）。无 DB/配置迁移。不碰 validate-commit-date.mjs。

## 验证

最简实现检查：已过——一个纯函数 + 一个闸函数 + 一处调用点，复用既有的 `gh pr view` 与 `Intl.DateTimeFormat`，未新增脚本/依赖/存储；更少代码（如把日期比对塞进 validate-commit-date.mjs）会破坏其双基准设计，不可行。

### 失败用例证据（bugfix）

- 修复前：无日期闸——跨日标题 `[F20000101abcd][ci][BugFix] 跨日未改名` 经 `tool.execute` 会一路走到 `gh pr merge`（授权 + 闭环通过后直接合入），零拦截。
- 修复后：同标题经 `tool.execute` → 返回「定稿编号日期闸拒绝合入」+ 改名指引，`gh pr merge` 调用次数 0。
- 复现步骤：见单测 `merge-pr-tool.test.ts` 的「跨日未顺延 → 拒绝合入」用例（mock gh 全链，注入跨日标题）。

### 回归

- `npx vitest run tests/interface-adapters/agent-runtime/tools/merge-pr-tool.test.ts`：60 passed（49 既有 + 11 新增）。
- `npx tsc --noEmit`：通过。
- `npx eslint`（两改动文件）：零告警。
- `node scripts/lint-date-bombs.mjs`：exit 0。
- `check-pr-anchor-discipline`（CI 注释编号闸）：代码/测试注释零编号（新增行已验证，详见下文证据分层）。

### 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 同日放行 | 单测 `checkFeatureIdDateOnMerge('[F20261209abcd]...', new Date('2026-12-09T12:00:00+08:00'))` | 返回 null → PASS/FAIL |
| 跨日拒绝 | 同函数传 `'[F20261203abcd]...'` | 返回 `{ idDate:'20261203', todayStr:'20261209' }` → PASS/FAIL |
| 跨日已改名放行 | 同函数传 `'[F20261209abcd]...'`（已顺延） | 返回 null → PASS/FAIL |
| 无编号跳过 | 同函数传 `'chore(deps): bump foo'` / `'[R20261203abcd][research] 研究'` | 返回 null → PASS/FAIL |
| 跨零点边界 | `new Date('2026-12-09T15:59:00Z')`（沪 23:59）→ null；`new Date('2026-12-09T16:01:00Z')`（沪 00:01）→ 拒绝 `{ idDate:'20261209', todayStr:'20261210' }` | PASS/FAIL |
| 外部可观察行为 | 跨日未改名 PR 经 merge_pr 合入 | 工具返回「定稿编号日期闸拒绝合入」+ 改名指引，merge 未执行；同日/已顺延 PR 正常合入（集成单测锁定）→ PASS/FAIL |

## 风险与回滚

风险：拒绝回执比原合入路径多一次 `gh pr view --json title` 调用（合入本就是低频动作，可忽略）；强制改名打断已授权合入（见三关③，是正确暴露未就绪，非误伤）。残余窗口：bash 直敲 `gh pr merge` 绕过本闸（见三关②，既存架构缺口，非本 PR 范围）。

回滚：`git revert` 本 PR 即移除日期闸，恢复原合入行为；无状态/无迁移。

## 对抗审视处置

（预留——随 delta 审视循环填写逐条处置 + 更好/更差判断 + 四分类响应，处置完成前不声称审视通过。）
