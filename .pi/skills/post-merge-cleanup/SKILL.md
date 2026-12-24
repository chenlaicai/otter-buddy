---
name: post-merge-cleanup
description: >-
  Use when: 观察到 PR 已合入（gh 命令返回/git fetch 后远程分支消失/开新 worktree 前发现僵尸分支/搭档提及），或搭档说"已合入"/"合了"/"merged"/"收拾一下"/"善后"等收尾指令，或要求清理堆积的分支/worktree.
  Not for: 功能开发 → code-implementation. PR 审视 → adversarial-review. 闲聊讨论 → companion.
  Output: 结构化清理报告（逐项列出 worktree / 分支 / issue / 产物的清理状态，部分失败标注原因）。
co_loads: []
category: technique
---

# PR 合入后收尾清理

PR 合入后的资源回收：worktree、本地分支、远程分支、源头 issue、产物状态、检视獭。支持单 PR 清理和批量扫尾。

## 触发

**触发条件**：
- **观察到合入即触发**（机会性被动触发，不依赖搭档开口）：执行任何 git/gh 命令时发现以下任一信号 → 当场按本 skill 工作流清理（完整流程，非轻量顺手动作）——
  - `gh pr view/list` 显示自己负责的 PR 已 MERGED → 清理该 PR 的 worktree+分支
  - `git fetch --prune` 后远程分支消失（GitHub 自动删分支）且本地分支残留 → 清理对应本地分支/worktree
  - 开新 worktree 前例行检查时碰到僵尸分支 → 清理后重建

  **机制定性**：本地侧是「机会性被动触发」——依赖獭在常规 git 操作中观察到信号，非真正的系统事件驱动（无 webhook/hook）；远程侧 GitHub `delete_branch_on_merge` 才是真正的事件驱动。本地侧的可靠性来自 git 操作的高频率（每个特性至少一次 worktree add + fetch），而非机制自动性。
- 搭档说"已合入"/"合了"/"merged"/"收拾一下"/"善后"
- 搭档说"清理 XXX 分支"（特定分支清理）
- 搭档说"清理一下过期分支"（批量扫尾模式）

**设计原则**：清理的触发器从搭档口令扩展为「合入信号被观察到」，不依赖搭档开口。搭档在 GitHub 上直接点 merge 不通知时，下一个碰到现场的獭负责收尾——出口焊在入口旁边，不需要定时巡检兜底。

**合入后修复走小 PR（硬规则）**：清理时发现 worktree 存在「合入后顺手修」的未提交改动——禁止悬置或随手丢弃：要么立即开小订正 PR（PR-only 红线，检视后合入——小 PR 自走独立对抗审视：原悬置发现随小 PR 登记处置、delta 复核挂小 PR，检视材料 = 小 PR 自身 diff），要么显式回滚并在产物/issue 留痕「决定不修 + 理由」。「本地先放着」是反模式：未提交改动不可见、不可复核、必然演变成搭档看到的「存在未提交改动」疑云（2026-10-14 现场实证）。

**时效性清理原则（搭档 2026-10-19 拍板）**：工作区临时材料的清理判据是**时效性**——价值已沉淀进留痕产物、或随 PR 合入失效的，直接清理，不请示授权（搭档原话：「（本质就是 时效性，既然都不再需要了，那就直接清理）」）。旧口径「删除不可逆，宁可多确认不激进自动删」的本意是防误删**有价值且未沉淀**的产物，不是「凡删必问」——其适用边界收敛为「删除不可逆且价值未沉淀、归属不明」才呈搭档。域边界：R1「破坏性操作先确认」管 git 追踪资产（仓库历史可追溯、可恢复）；工作区文件非 git 追踪（对话归档时整体删除），不同域，不受 R1 确认义务约束（SYSTEM.md R1「排除」项：非 git 追踪文件不受红线约束）。

**排除**：功能开发 → `code-implementation`。PR 审视 → `adversarial-review`。

**输入**：
| 输入 | 必选 | 缺失时 |
|------|------|--------|
| PR 编号或分支名 | 否 | 从对话上下文推断；推断不出则问搭档 |

## 工作流

### 单 PR 清理

1. **定位 PR**：从对话上下文找 PR 编号。找不到则问搭档。若搭档给了分支名，用 `gh pr list --head <branch>` 找对应 PR。

2. **验证合入状态并取证**：`gh pr view <PR> --json state,mergedAt,mergeCommit,url,number,headRefName`
   - `MERGED` → 继续；同时保留 `url`、`mergedAt`、`mergeCommit.oid`、`number`、`headRefName`，供第 3–7 步复用，不另发逐 Matter 查询
   - `OPEN` → 报告搭档"这个 PR 好像还没合入"，终止
   - `CLOSED`（未合入）→ 报告搭档，终止
   - 证据字段缺失或 URL/编号与目标不一致 → 不处置 Matter，列入「Matter 未决」，不得编造 SHA
   - **独立核对本轮检视獭退场**：合入确认后，按 `otter-summon` 的退场步骤核对本对话由自己召唤、确切对应本 PR 的临时小獭。符合条件就解散并回查；有在途复核或证据没交接就保留。即使工作树保留、未移除或没有清理授权，这项核对仍要做；不得从 PR 合入或名字（如「检视」）推定小獭空闲。

3. **清理 worktree**：按 [单次移除与独立回查](references/worktree-remove.md) 执行。先核实归属、实例、锁、脏状态与授权；以独立回查（目标路径、实际 Git 管理目录均不存在，精确登记查询成功且无该树）确认「已确认移除」。有可靠证据表明一开始就没有需移除的 worktree，则记「无目标」，不冒充移除成功。
   - **目标停止条件**：单次移除失败/超时先按 `references/worktree-remove.md` 第 2–3 节走有界重试与目录兜底；最终回查仍不能确认移除 → 记「未完成」，输出只读现状，停止该工作树的关联资产动作（不删分支、不解锁、不流转 Matter、不归档产物）。此停止只针对该目标的关联资产，不拦第 2 步独立判定的小獭退场，也不阻止其他独立目标与无冲突的目录清理。

4. **删除本地分支**（只对第 3 步「已确认移除」或「无目标」继续；仍需既有授权）：
   - **保护分支检查**：若分支名为 `main` / `develop` / `production`（或仓库定义的保护分支），**跳过**，不删除
   - `git branch --list <branch>` 检查存在性
   - 存在 → `git branch -D <branch>`（-D 强制删除，因 PR 已合入）
   - 不存在 → 跳过；执行删除后回查 `git branch --list <branch>`，查询成功且零命中才确认。

5. **删除远程分支**：
   - **删前预检（防 open PR 误伤）**：`gh pr list --head <branch> --state open` 确认无 open PR 以该分支为 head——有 → 停手报告（此时删除会触发 GitHub 自动 close 该 PR，若那不是本流程要清理的合入 PR 而是活跃工作 PR，删除即事故）；无 → 继续。预检命令自身失败（非零退出/报错）→ 同样停手报告，不得把报错当作「无 open PR」继续删（fail-closed——预检的意义就在拦截，命令都没跑成不能默认安全）。本流程清理的合入 PR 自身已 MERGED 不受影响，预检拦的是「顺手删了别人活跃 PR 的 head」。
   - `git ls-remote --heads origin <branch>` 检查远程是否存在
   - 存在 → `git push origin --delete <branch>`（失败记录，不阻塞）
   - 不存在 → 跳过；执行删除后回查 `git ls-remote --heads origin <branch>`，查询成功且零命中才确认。

6. **关闭源头 issue**：
   - `gh pr view <PR> --json body` 取 PR description
   - 用正则提取 `Fixes #N` / `Closes #N` / `Resolves #N`（含小写变体）模式
     - 匹配到 → `gh issue view <N> --json state` 检查状态
       - OPEN → `gh issue close <N>` + 注释关联 PR
       - CLOSED → 跳过
     - 匹配到 `Related to #N` → 只在 issue 加评论，不关闭
     - 无匹配 → 跳过（不问搭档，不阻塞）

7. **处置关联 Matter（合入取证与裁决分离）**：
   - 用 `list_matters(include_closed=false, limit=500)` 查本对话未闭环事项，筛出 `merge_target` 的 host/repository/number 与本 PR 完全一致的条目。出现「清单截断」就提高 limit 复扫，直到取得完整清单；无法取得时将截断事实列入「Matter 未决」。只有完整清单无命中才能报告「关联 Matter：无」，不根据标题或裸号猜关联。
   - 复用第 2 步已核实的 `url`、`mergedAt`、`mergeCommit.oid`；字段不全或身份不一致的条目列入未决。逐条核对事项是否只关于这次交付、是否还有后续动作。PR 已合入不等于残余义务消失。
   - 本对话且 owner 确认无残余义务：已明确 fact 型按既有 `transition_matter` fact 闭环路径处理，resolution 留 PR URL + mergeCommit + 核验范围；decision/未标注、多义务或效果验收仍呈搭档，不擅自补标或代签。
   - `merge_pr` 提示中出现的跨对话命中只列证据和原对话，不在当前对话代处置；无法合法处置、owner 不可达或仍有真实裁决的条目保留挂账，并列入清理报告「Matter 未决」段，禁止静默跳过。
   - 本步骤不追求指标清零；处置后复扫同一关联，仍挂账的必须可见，次日 `matter_sweep` 继续兜底点名。

8. **建立本轮正向归档名单（只读）**：按 [归档正向名单](references/worktree-remove.md#4-归档正向名单) 逐项核对授权、资源身份、目标归属及本轮移除/不存在证据。只记录明确合格的资源 ID 及证据，不在本步流转。分组与对话只用于发现候选。

9. **工作区文件清理（时效性判据，自主执行不请示）**：
   - 先排除未完成目标及归属未核实的关联材料，保留故障证据。
   - 用 `workspace_list` 列出本对话工作区文件清单（含子目录递归），按文件大小降序排列
   - 按时效性判据分类：
     - **直接删（两类，不请示授权）**：
       - **价值已沉淀**：内容已转移进留痕产物——调研素材（→R 文档/特性文档）、审视草稿（→PR 评论/PR description）、汇报材料（→决策简报/终审汇报）
       - **时效已尽**：随 PR 合入失效的一次性材料——PR 描述草稿（已提交）、验证/复现脚本（验证已完成）、截图与调试输出（证据已附 PR）、中间生成物
     - **删前事实校验**：「已沉淀」须核实是事实不是愿望——草稿对应的 PR 评论可查、素材对应的文档确已落库；校验不过 → 归入疑难文件。删除后回查存在性，对齐「清理状态对账」精神
     - **才呈搭档（仅一种情形）**：删除不可逆**且**价值未沉淀（有内容但没进任何留痕产物）/归属不明（分不清是临时材料还是交付资产）→ 列清单呈搭档决策
   - 有意产出的长期资产（研究报告、方案文档等本该沉淀进 docs/ 或产物登记的）不在清理范围：未沉淀的先补沉淀再删，补不了的归疑难文件
   - 若工作区为空，跳过本步

10. **关键资源状态流转**：只逐 ID 流转第 8 步名单内仍为 active 的资源；动作前复核身份与资格未变化，疑义即跳过。不得遍历对话或分组后补归档，也不得从「不在失败列表」推定合格。记录每项结果；fact/file/url 保留，已 archived/superseded 跳过。

11. **汇报**：用结构化格式向搭档报告（详见 `references/cleanup-report.md`），分开写工作树清理与小獭退场的回查结果。

### 批量扫尾模式

搭档说"清理一下过期分支/堆积"或定时批量收敛时触发。**批量执行统一走 `scripts/worktree-cleanup.mjs`**，不再由执行者逐棵手工拼装 `git worktree remove`（手工逐棵是超时弃疗与假脏停手的主要来源）：

1. **预演扫描（dry-run）**：`node scripts/worktree-cleanup.mjs --repo <仓绝对路径> --min-age-hours 48 --dry-run`（多仓逐仓传 `--repo`，或多次调用分别核对）。候选严格限定在各仓 `.otter/worktrees` 目录下（可用 `--worktree-root` 指定其他专用根），**位于其他路径的人工注册 worktree 只列入 `outOfScope` 报告，一律不自动删**。脚本自动查 OPEN PR、进程占用、近期活动与真实内容差异；`openPrKnown: false`（gh 不可用）时保守保护所有本地分支。
2. **呈现/确认范围**：
   - 定时任务 `worktree-converge` 已获常驻执行授权 → 直接执行第 3 步。
   - 对话内搭档口令触发的批量清理 → 若搭档指令已明确授权清理（如「清理堆积的 worktree」），按授权范围执行，不重复索要确认；未明确授权删除范围时先给清单确认。
3. **正式执行**：去掉 `--dry-run` 运行（可附 `--backup-dir` 指定小文件备份目录，脚本内置默认 `--max-runtime-minutes 20` 全局预算，到期不再启动新目标但保证落报告）。单棵删除预算 15 分钟、超时自动重试 1 次，单棵失败不阻断全局；完成后脚本统一 `git worktree prune` 并清理指向已消失目录的孤儿管理目录。lsof 占用探针失效时正式执行整仓 fail-closed 中止。**脚本从不删除本地或远程分支、从不触碰保护分支**。
4. **待裁决闭环（硬规则）**：JSON 中 `humanReview` 非空时，不得只在回复里列文字——用 `register_matter` 登记（若需置为等搭档状态，用矩阵合法迁移 `OPEN -> WAITING_PARTNER`，**严禁 `OPEN -> OPEN` 等自环迁移，矩阵无自环必报错**）；若已有 `WAITING_PARTNER` 状态的待裁决 matter，不迁移改字段，直接把本轮最新清单写进报告并附该 matter 短锚。真需要连 tracked 修改一起清的，搭档授权后加 `--clean-dirty`（先备份 `.patch` 与未跟踪包再删）。
5. **独立回查与报告**：脚本已重新查询 `git worktree list` 和磁盘剩余数，填入「清理状态对账」格式报告（含实际剩余数与失败清单）。关联产物归档只处理本轮回查确认已移除的正向名单，规则同单件第 8、10 步。

### 判定矩阵（worktree/分支收敛口径唯一真相源）

`scripts/worktree-cleanup.mjs`、daily-health-check 收敛段与 worktree-converge 定时任务共用同一语义：

| PR / 分支状态 | 内容状态（判脏定义见下） | 处置 |
|---|---|---|
| OPEN PR（或 gh 不可用时本地分支仍在） | 任意 | 跳过（保护） |
| 任意 | 进程 cwd 占用、<48h 内源码有变动、显式 `--protect` | 跳过（保护） |
| MERGED/CLOSED 或无 PR 或分支 ref 已删（unborn）/ detached | 无真实 tracked 修改，未跟踪 ≤100（先备份） | 自动清理（含 node_modules 等 ignored 依赖） |
| 同上 | 有真实 tracked 修改，或未跟踪 >100 | `humanReview`（默认不删）→ 登记 matter 待搭档裁决；获授权 `--clean-dirty` 可备份后清 |
| 未在 `git worktree list` 的残骸目录（`.git` 缺失/悬空/指错仓库，位于 `.otter/worktrees` 下） | 通过上述保护规则 | 孤儿清理（`--no-clean-orphans` 可关） |

注：**候选边界**——上述自动处置仅限 `.otter/worktrees` 目录下（或显式 `--worktree-root` 指定的专用根）的目标；位于其他路径的已注册 worktree（如人工实验目录）一律只报告于 `outOfScope`，不自动清理。

**判脏定义（修正旧口径三处失真）**：
- **dirty 仅指真实内容修改**：`git diff-files`（工作区 vs index）非空，或 `git diff --cached <基准 commit>`（index vs 基准）非空。
- **不算 dirty 的两类假脏**：① `node_modules`、`dist` 等被 `.gitignore` 忽略的依赖/构建产物（检查命令禁用 `--ignored`）；② 分支 ref 已删导致 HEAD unborn 时，index 中全量文件相对空 HEAD 显示为 `A`——**unborn 时不拿空树比，而选定远端同名分支 ref 或 `origin/HEAD` 等可信基准 commit 做 `diff --cached <baseRef>` 比对；无可用基准 ref 或比对非空一律进 humanReview（fail-closed）**。
- **严防向上穿透**：目标目录 `.git` 文件缺失或指向不存在的管理目录时，`git -C` 会借用上级主仓的 HEAD/index 算出假状态——必须先核验 `rev-parse --absolute-git-dir` 确为本仓 `.git/worktrees/` 下的独立管理目录，否则按孤儿/残骸处理，禁止把穿透出来的 status 当修改。
- **零 commit ≠ 废弃的适用边界**：该纪律保护的是**分支 ref 与 commit 不被删除**（脚本绝不删本地分支）；worktree 目录在满足上述超龄、无占用、无真实修改或已备份条件下可以回收，防止分支保护异化成目录永不清。

## 产出

### 清理状态对账（报告必须与磁盘/远程真实状态一致）

清理报告里的每个 ✅ 必须由独立回查结果支撑（见工作流第 3 步）。「自以为清了」与「真清了」的差距就是残留的来源（2026-10-09 实证：汇报 ✅ 后目录又在磁盘躺了半天）。对账口径：

| 项 | ✅ 判据（全部满足才打勾） |
|---|---|
| worktree | 明确退出 0 + 目标路径和移除前核实的实际管理目录均不存在 + 精确登记查询成功且无该树 |
| 本地分支 | `git branch --list <branch>` 零命中 |
| 远程分支 | `git ls-remote --heads origin <branch>` 零命中 |
| 源头 issue | `gh issue view <N> --json state` 为 CLOSED |
| 工作区文件 | 时效性文件删除后回查存在性零命中；疑难文件呈搭档且有清单留痕 |


### 单 PR 清理报告

按 [清理报告模板](references/cleanup-report.md) 区分完成与部分完成。

### 批量扫尾报告

呈现待清理清单，等搭档确认后执行。执行后逐项报告结果。

| 产出 | 下一步 | 执行者 |
|------|--------|--------|
| 清理完成 | 无 | 当前獭 |
| worktree 有未提交变更 | 搭档决策 | 搭档 |
| 工作区时效性材料 | 无（已自主清理，报告留痕） | 当前獭 |
| 工作区疑难文件（价值未沉淀/归属不明） | 搭档决策 | 搭档 |
| 关键资源状态流转结果 | 无（已自动执行） | 当前獭 |
| 批量扫尾清单 | 搭档确认后执行 | 搭档 |

## 参考（索引）

- worktree-isolation skill — worktree 创建阶段，本 skill 是其生命周期的收尾（上下文说明，无需读其 SKILL.md）
- code-implementation skill — PR 创建阶段，本 skill 是其产出的后续（上下文说明，无需读其 SKILL.md）
