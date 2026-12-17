---
id: F20261217grmrg
title: 恢复 bash 守卫的 PR 合入授权拦截
summary: guard-v4 重建遗漏了既有 pr_merge 规则，bash 可绕过 merge_pr 内的授权与审视闭环闸。恢复 gh pr merge 及两条 gh api REST 合入路径的拦截，保留只读命令与 merge_pr 正道，并同步稳定归因和活跃规则清单。
doc_type: feature
change_type: fix
created_at: 2026-12-17
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
tags: [guard, bash-guard, pr-merge, authorization, regression]
modules: [src/frameworks/agent/bash-safety-guard.ts, src/frameworks/agent/guard-intercept-classify.ts, tests/frameworks/agent/pr-merge-guard.test.ts, tests/frameworks/agent/guard-intercept-classify.test.ts, prompts/scheduled/monthly-prune-review.md, scripts/gen-allowed-frontmatter-keys.mjs, scripts/allowed-frontmatter-keys.json, tests/scripts/check-doc-frontmatter-keys.test.ts, docs/designs/bash-guard-constitution.md]
from: [F20260922pmgd, F20261029gbrmv, F20261030gcfbx]
capability_test: "n/a: 纯 A 类确定性命令判定，无 LLM 行为变化"
intent:
  problem: guard-v4 缺少 bash 合入拦截，獭可用 gh pr merge 或 gh api REST 路径绕过 merge_pr 工具内的搭档授权和审视闭环机械闸。
  expected_effect: bash 工具门在命令执行前拒绝全部既有合入变体并引导 merge_pr；gh pr view/checks/list 等只读命令和 merge_pr 工具路径保持可用，拦截稳定归因 pr_merge。
  verify_by:
    type: behavior_check
---

## 预注册

- 预期根因：guard-v4 重建时遗漏了 F20260922pmgd 的 pr_merge 文本规则，而非有意放开。
- 验证标准：基线源码无等价拦截，新增行为用例在基线因返回 allow 或 unknown 失败；恢复原规则后同一批用例转绿，完整守卫回放不回归。
- 放弃条件：若发现当前已有等价拦截，或历史记录证明该通道经搭档拍板有意放开，则停止按遗漏修复，转为核对或补记设计。

实际结果：预期命中。基线 `d9082426fef2c6962617b71efaa58ec1233d4464` 的 `checkBashCommandSafety` 只有杀进程、凭证路径和下载执行判定；#2165 与旧提交 `8d5ae55f2` 证明原规则同时覆盖 `gh pr merge` 和两类 REST 合入路径。10-29 清场与 v4 规则表均未发现针对 pr_merge 的有意放开记录。

## 问题与影响

`merge_pr` 工具通过 `execFileAsync("gh", ["pr", "merge", ...])` 执行合入，不经过 bash 守卫；工具内承担搭档授权原话、审视闭环等检查。直接经 bash 调用同一 GitHub 命令会绕过这些检查。该缺口尚未对应已发生的越权合入事件，但削弱了 R8 审批门的机械托底。

## 设计取舍

采用修法决策树①：在既有 pr_merge 机制语义内恢复遗漏规则，`Modification-Class: narrow-fix`。只恢复 `gh pr merge` 会留下旧实现已覆盖的 REST 合入旁路，因此一并恢复 `pulls/<N>/merge` 和 `repos/<owner>/<repo>/merges` 两种形态，不扩展到新的 GitHub 操作族。

机制识别检查点逐项判定：无新增配置字段、状态生命周期、后台任务、信号或消息格式、持久化存储、会被记住并影响后续行为的决策分支、跨模块调用路径。`pr_merge` 复用历史稳定 ruleId 和 `permission` 层；分类器只补回既有文案归因，月度清单只同步当前事实，均不涉净新增机制。本文的守卫宪法三问记录当前 L3 归属。

候选路径：①只拦 `gh pr merge`，实现面最窄但 REST 旁路仍绕过同一授权闸，否决；②恢复原三种合入形态并复用命令模型、归一化、工具门和分类器，根因覆盖完整，采用；③改由 GitHub 仓库权限禁止 token 合入，会改变搭档人工合入和现有部署权限，超出本 issue 且影响不可逆操作面，否决。

代价与边界：恢复一条高杠杆黑名单规则后，需要持续同步守卫文案、指纹、月度活跃清单和宪法分层表。独立审视发现全文正则会把只读检索中的 REST 文本误判为合入，且未完整恢复旧静态归一化复检；修订后复用 `parseOnce` / `resolveExecHead`，只在真实 gh 命令段及递归执行载荷中判定，REST 只认 endpoint 参数与有效 HTTP 写方法的组合，并对 `normalizeForDetection` 结果再跑一次同一结构判定。默认或显式 GET 是查询；显式写方法、字段触发自动 POST 以及已知合入 endpoint 的方法不可知情形拦截。其他动态求值词仍按「看不懂放行」处理，不声称覆盖运行时构造或别名。

守卫宪法三问：

1. **挂哪层**：L3 `permission`，PR 合入是制度不可逆动作，ruleId 沿用 `pr_merge`。
2. **carve-out**：`gh pr view/checks/list` 等只读命令、其他非 merge PR 子命令和引号内说明文本放行；合入正道为 `merge_pr`，由工具内既有授权与闭环闸接管。
3. **退役条件**：仅当平台或仓库机制使 bash/API 合入通道不可用、合入只能经等价授权工具发生，且连续 4 周 `pr_merge` 拦截为 0 时，才可呈搭档评估退役；若 4 周内出现 ≥3 次确认误报且真报为 0，优先精化匹配或词法解析，不直接删除授权闸。

最简实现检查：复用现有 `GuardBlock`、命令模型、执行头解析、工具门和分类器，不新增依赖、抽象层或第二合入执行路径。合入识别集中在一个判定函数，原文与归一化结果共用；允许集仅新增一个精确路径登记。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 修复前失败证据 | 在基线运行 `npx vitest run tests/frameworks/agent/pr-merge-guard.test.ts tests/frameworks/agent/guard-intercept-classify.test.ts` | 新增合入用例因 allow 或 unknown 失败，只读命令保持通过 |
| CLI 全变体 | 对 squash/auto/merge/URL 形态调用真实 `checkBashCommandSafety` | 全部返回 `ruleId=pr_merge`、`layer=permission`，文案含「合入请走 merge_pr 工具」 |
| REST 旁路 | 调用 pulls merge PUT 与 repos merges POST 探针 | 同样被 pr_merge 拦截 |
| 只读与文本边界 | 调用 view/checks/list、git log 检索、gh issue/comment body 中提及 REST 合入路径 | 非合入数据语境全部放行，不落 pr_merge 违规统计 |
| 静态词法复检 | 全词引号、空引号拼接、字母反斜杠、wrapper、命令分隔与执行嵌套 | 原文与 normalizeForDetection 归一化结果共用结构判定，真实合入均拦截 |
| REST 读写方法分治 | 同一 pulls/N/merge 与 repos/merges endpoint 分别使用默认/显式 GET、PUT/POST/PATCH/DELETE、字段自动 POST | GET 放行且零落账；写入与方法不可知继续 pr_merge；显式 GET 携带字段时尊重方法覆盖 |
| 守卫宪法维护入口 | 精确登记 constitution 为既有纯文本产物并订正 L3 行 | 正文可改；新增 frontmatter 和相似未登记路径仍拒绝 |
| bash 工具门 | 以 bash 输入调用 `bashGuardGate` | 返回 block，明确「命令未执行」和 merge_pr 可执行路径，落账归因 pr_merge |
| merge_pr 正道 | 运行既有 `merge-pr-tool.test.ts`，并检查非 bash 工具不被该门接管 | 工具测试全绿；merge_pr 不被 bashGuardGate 误拦 |
| 守卫全量回归 | 运行完整 guard replay、分类器与合入工具测试 | 全绿，无旧用例预期冲突 |

## 验证

- **修复前失败证据**：基线未改实现时运行 `npx vitest run tests/frameworks/agent/pr-merge-guard.test.ts tests/frameworks/agent/guard-intercept-classify.test.ts`，结果为 2 文件失败、9 用例失败 / 33 通过。4 种 CLI 变体、2 种 REST 旁路、PID 缺失和 bash 工具门均因未拦截失败；分类器探针同样因未拦截失败。只读 view/checks/list、引号文本和 merge_pr 门隔离在基线即通过。
- **修复后对照**：同一测试断言未改，加入实现与归因同步后运行 `npx vitest run tests/frameworks/agent/pr-merge-guard.test.ts tests/frameworks/agent/guard-intercept-classify.test.ts tests/interface-adapters/agent-runtime/tools/merge-pr-tool.test.ts`，3 文件 105 用例全绿，其中 merge_pr 既有 63 用例全绿。
- **首轮审视红绿证据**：加入 S1/S2/A1 回归后、未改实现时运行 pr-merge-guard 与 check-doc-frontmatter-keys，8 失败 / 75 通过；S1 三个非合入数据样本误报 pr_merge，S2 四个静态词法变体漏报，A1 精确文档路径被 path-no-match 拒绝。结构化判定、归一化复检和精确路径登记后，同一批 83/83 通过。
- **D1 读写方法红绿证据**：在 `793b6f4ad` 未改实现时加入同 endpoint 方法回归，6 失败 / 28 通过；默认 GET、显式 GET、带字段显式 GET 与 GET 零落账均误报，写方法和自动 POST 未回归。按有效方法修订后 35/35 通过，动态 method 样本也保持拦截。
- **修订周边回归**：guard-intercept-classify、merge-pr-tool、guard replay、command-model、quoted-text-sanitizer 共 413/413 通过。
- **守卫全量回放**：`npx vitest run tests/guard/replay/replay.test.ts` → 288/288 通过；既有回放无需改判。
- **生产工具门行为探针**：`npm run build` 后用 Node 导入 `dist/src/frameworks/agent/model-runtime-registry.js`，向真实 `bashGuardGate` 输入 `gh pr merge 2165 --squash`，返回 `decision=block`，理由含「命令未执行」「合入请走 merge_pr 工具」，事件为 `ruleId=pr_merge / ruleLayer=permission`；同次探针 view/checks/list 均为 allow，`merge_pr` 的 `interceptedByBashGate=false`。首轮修订后再次直调：S1 三个非合入数据样本均 allow，四个静态词法变体和标准合入均 block，且只给真实合入落 pr_merge。D1 修订后直调同 endpoint：默认 GET 与带字段显式 GET 均 allow、新增事件 0；PUT、字段自动 POST、--input、DELETE 和动态 method 均 block，事件均为 pr_merge/permission。探针只调用守卫门，不执行真实合入或 API 请求。
- **完整检查**：`npm run check` 通过，含 TypeScript 构建、全仓 ESLint、schema lint、全新/存量库装配冒烟、脚本参数/端口身份/OtterBar 探针。
- **全量测试**：首轮 `npm test` → 620 文件通过、2 跳过，8024 用例通过、14 跳过；首轮修订后同命令 → 620 文件通过、2 跳过，8036 用例通过、14 跳过；D1 修订后 → 620 文件通过、2 跳过，8047 用例通过、14 跳过，无失败。
- **文档与测试 lint**：`npm run lint:intent`、`npm run lint:docs`、`npm run lint:capability`、`npm run lint:tests` 均退出 0；新文档本期 intent/verify_by 为 1/1，输出中的既有存量警告未扩大。
- **静态检查**：`git diff --check` 与四个改动 TypeScript 文件的定向 ESLint 均通过。
- **负面向验收**：本次有意破坏的旧行为只有「未经 merge_pr 的 bash/API 合入可执行」；只读 PR 命令、引号说明文本、merge_pr 工具与其他守卫规则均有正向通过证据，未以删除或放宽既有保护换取通过。
- **Golden Gate**：`node scripts/golden-gate-policy.mjs` 返回 `disabled`，按仓库策略不运行 capability/golden replay；这不是 Golden Gate 通过。
- **测试削弱声明闸**：PR body 登记「## 测试改动声明 / 方向：收紧」后，`npm run lint:pr-tests -- --base origin/main` 本地通过；测试改动只新增或收紧样本，未删除或放宽既有断言行；分类器失效注释同步订正。CI 结果以 PR 当前 head 的 GitHub run 为准，不在文档中预写通过。

## 审视处置

| 发现 | 更好/更差判断与处置 | 证据 |
|---|---|---|
| S1 非合入数据语境误报 | 接受；修复让系统更好。改为解析真实 gh 执行段，REST 仅检查 endpoint，不再对整段文本或 body 正则命中。 | 三个样本先误报，修订后均 allow；生产工具门仍对真实合入 block。 |
| S2 静态归一化复检缺失 | 接受；恢复旧覆盖让系统更好。接回 normalizeForDetection，并与原文共用 parseOnce / resolveExecHead / 递归 payload 判定。 | 四个静态变体先 allow，修订后均 pr_merge；wrapper、分隔、cmdsub、bash -c 同时保持拦截。 |
| A1 宪法 L3 表过期 | 接受；维护入口指向真实现状更好。按既有生成器精确登记该文件为 `allowed: []`，运行生成器派生产物并订正 L3，不通配扩容。 | 修订前 path-no-match；修订后 59 项文档闸测试通过，新增 frontmatter 与相似路径仍拒绝。 |
| D1 共享 endpoint 的 GET 误报 | 接受；按实际操作而非路径归类更好。解析显式 method、参数自动 POST 和方法覆盖，GET 不落账；已知合入 endpoint 的方法不可知仍保守拦截。 | 修复前五种 GET 及 GET 零落账共 6 项失败；修复后 35/35，PUT/POST/PATCH/DELETE、字段自动 POST 与动态 method 均拦截。 |

## 未决问题 / 衍生发现

对照旧守卫和 v4 书面决策，除本 PR 恢复的 pr_merge 外，没有发现可仅凭「v4 遗漏」直接恢复的高价值规则。以下只盘点，不在本 PR 实现，也不新增重复 issue：

| 历史机械闸 | 当前状态与证据 | 处置建议 |
|---|---|---|
| 受保护分支 push、动态/批量 refspec、其他 git 写族（含 delete/force-push 所在写面） | v4 明确「git 全家不进站」，并删除 git 动态授权和 git 窄门；不是无记录遗漏。R1 流程约束仍在，但 bash 机械拦截不在。 | **无需在本单处理**。若新事故要求恢复，须作为 v4 边界变更另立方案并呈搭档 L2，不以本修复夹带。 |
| 主仓写入、主仓 data/ 删除或移动、文件工具写区 | v4 明确接受主仓可裸写、由 git 可回滚与流程纪律兜底，并删除 data 破坏判定和写区闸。 | **无需在本单处理**。属于已知情接受的残余风险，不伪报为新发现。 |
| sleep 裸命令 | v4 明确退役 habit 层硬拦，wait 工具与软约束保留。 | **无需处理**。 |
| 非协作域名外发 | 后续明确退役 B 类外发判定，指纹仅作历史归因。 | **无需处理**。 |
| 主进程 kill、otter-buddy.sh stop/restart、凭证目录、下载即执行 | 当前仍有活跃 bash 守卫和回放负门；本次 288 项回放通过。 | **无需处理**。 |
| gh pr merge 与两类 gh api REST 合入 | 旧规则存在而 v4 无对应放开记录，属于遗漏；本 PR 已恢复并引导 merge_pr。 | **本单实现**，不另立衍生 issue。 |
