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

3. **清理 worktree**：
   - **先停实例再删目录**（2026-10-05 孤儿实例事故后插入，实证：fix-1252-port-tdz 的 3194 实例在 worktree 删除后空转 5 天 10 小时、单核打满 99.4% CPU）：删目录不终止进程 = 进程成孤儿且失去最后线索（锁文件随目录消失）。顺序不可反——alpha.sh 随 worktree 一并消失，先删目录则设计回收路径（锁文件 + alpha.sh stop）失效，只剩端口监听扫描（lsof -i）等事后补救。
     - 查锁文件：`<worktree>/.otter-alpha.json` 存在 → 读其 PID，`kill -0 <pid>` 确认存活 → 执行 `cd <worktree> && bash scripts/alpha.sh stop`（cwd 前缀必带——獭 bash cwd=对话工作区非 worktree）
     - 无锁文件兜底（手工 `node dist/src/main.js --port` / detached-launch 直拉的实例无登记）：`ps -ax -o pid,command | grep "dist/src/main.js" | grep -v grep` 列出候选（**不要用 `pgrep -f`**——macOS 上 pgrep 对截断 argv 有漏检实证：2026-10-05 实测进程在跑 `node dist/src/main.js` 但 `pgrep -f` 返回 exit 1；模式用 `dist/src/main.js` 不带 node 前缀，顺带覆盖绝对路径启动形态），逐个用 `lsof -a -p <pid> -d cwd -Fn` 取 cwd，cwd 落在该 worktree 路径下 → `kill <pid>`（cwd 精确匹配 worktree 路径，不误伤主服务与其他 worktree 实例；cwd 不在该 worktree 下的实例属于其他验证环境，不在本步骤职责内）
     - 锁文件存在但实例未在跑 → alpha.sh stop 幂等返回（"Alpha was not running"），继续清理
     - 锁文件 PID 与端口监听者不符 → alpha.sh stop **拒绝执行**（scripts/alpha.sh cmd_stop 杀伐校验：宁可让人裁决不错杀），此时按上条无锁文件兜底路径人工核实后终止
     - 杀不掉的实例 → 记入清理报告呈搭档，不阻塞后续步骤
     - 无实例 → 跳过，报告中标注「无运行中实例」
   - 从 `git worktree list` 找与该分支关联的 worktree 路径
   - 检测 lock 文件：`ls .git/worktrees/<name>/locked`，存在则删除
   - 检测 dirty state：`git -C <worktree-path> status --porcelain`
     - 有未提交变更 → **不自动删除**，报告搭档决策
     - 干净 → `git worktree remove <path>`（失败重试一次，仍失败记录跳过）
   - 清理元数据残留：检查 `.git/worktrees/<name>/` 是否还存在，存在则 `git worktree prune` 清理（git 内建等效路径；`rm -rf` 落主仓 git 树会被安全守卫拦，实证 2026-10-23）
   - **硬验证闸（2026-10-09 虚报实证后补）**：每步清理动作后必须回查存在性，退出码 + 磁盘状态双重确认，失败必进报告 ERROR 段——「命令执行了」≠「清理成功」，汇报 ✅ 必须对齐磁盘真实状态（事故实证：dirty worktree 使 remove 默认拒绝，执行者未查退出码照样汇报「已清理」，目录在磁盘又躺了半天）：
     - worktree 删后：`git worktree list | grep <path>` 零命中 + `<path>/.git` 文件不存在 → 才算 ✅；任一仍存在 → ❌ 进报告，禁止打勾
     - 分支删后：`git branch --list <branch>` 零命中才算 ✅
     - 远程分支删后：`git ls-remote --heads origin <branch>` 零命中才算 ✅
     - 零命中检查本身失败（命令报错）→ 同样 ❌，不得当成功

4. **删除本地分支**：
   - **保护分支检查**：若分支名为 `main` / `develop` / `production`（或仓库定义的保护分支），**跳过**，不删除
   - `git branch --list <branch>` 检查存在性
   - 存在 → `git branch -D <branch>`（-D 强制删除，因 PR 已合入）
   - 不存在 → 跳过

5. **删除远程分支**：
   - **删前预检（防 open PR 误伤）**：`gh pr list --head <branch> --state open` 确认无 open PR 以该分支为 head——有 → 停手报告（此时删除会触发 GitHub 自动 close 该 PR，若那不是本流程要清理的合入 PR 而是活跃工作 PR，删除即事故）；无 → 继续。预检命令自身失败（非零退出/报错）→ 同样停手报告，不得把报错当作「无 open PR」继续删（fail-closed——预检的意义就在拦截，命令都没跑成不能默认安全）。本流程清理的合入 PR 自身已 MERGED 不受影响，预检拦的是「顺手删了别人活跃 PR 的 head」。
   - `git ls-remote --heads origin <branch>` 检查远程是否存在
   - 存在 → `git push origin --delete <branch>`（失败记录，不阻塞）
   - 不存在 → 跳过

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

8. **更新产物状态**：
   - `list_artifacts` 按 groupId 过滤相关资源
   - worktree 类型 → archived
   - PR 类型 → archived
   - 已 archived → 跳过

9. **工作区文件清理（时效性判据，自主执行不请示）**：
   - 用 `workspace_list` 列出本对话工作区文件清单（含子目录递归），按文件大小降序排列
   - 按时效性判据分类：
     - **直接删（两类，不请示授权）**：
       - **价值已沉淀**：内容已转移进留痕产物——调研素材（→R 文档/特性文档）、审视草稿（→PR 评论/PR description）、汇报材料（→决策简报/终审汇报）
       - **时效已尽**：随 PR 合入失效的一次性材料——PR 描述草稿（已提交）、验证/复现脚本（验证已完成）、截图与调试输出（证据已附 PR）、中间生成物
     - **删前事实校验**：「已沉淀」须核实是事实不是愿望——草稿对应的 PR 评论可查、素材对应的文档确已落库；校验不过 → 归入疑难文件。删除后回查存在性，对齐「清理状态对账」精神
     - **才呈搭档（仅一种情形）**：删除不可逆**且**价值未沉淀（有内容但没进任何留痕产物）/归属不明（分不清是临时材料还是交付资产）→ 列清单呈搭档决策
   - 有意产出的长期资产（研究报告、方案文档等本该沉淀进 docs/ 或产物登记的）不在清理范围：未沉淀的先补沉淀再删，补不了的归疑难文件
   - 若工作区为空，跳过本步

10. **关键资源状态流转**：
   - `list_artifacts` 按当前对话过滤所有资源
   - PR 已合入且资源类型为 pr/worktree/branch、状态仍 active 的 → `update_artifact_status` 流转至 archived
   - fact/file/url 类型资源默认保留（记录型资源有长期追溯价值）
   - 已 archived/superseded → 跳过
   - 流转结果记入清理报告

11. **解散检视獭**：
   - `get_active_participants` 查在场成员
   - 名字含"检视"/"delta"/"review" 且非当前獭/搭档 → `dissolve_otter`
   - 最后执行，确认清理完成再解散

12. **汇报**：用结构化格式向搭档报告（见产出）。

### 批量扫尾模式

搭档说"清理一下过期分支/堆积"时触发：

1. **扫描**：`git worktree list --porcelain` + `git branch --list 'feature/*' 'fix/*' 'refactor/*' 'chore/*' 'feat/*' 'hotfix/*'`
2. **关联 PR 状态**：对每个本地分支查 `gh pr list --head <branch> --state all --json number,state,mergedAt`
3. **分类**：
   - PR 已合入 → 可清理
   - PR 已关闭（未合入）→ 可清理
   - PR 仍 OPEN → 保留
   - 无关联 PR → **零 commit ≠ 废弃**：空/无 commit 的 worktree 唯一合法结论是「可能正在开工」，禁止直接判残留。删前必核两证：① 目录 mtime >48h 无更新；② 无活跃 otter-claim 认领（在 issue 评论 otter-claim 注释中精确匹配 `worktree=<worktree名>` 字段，禁止模糊搜短名，认领协议见 worktree-isolation 步骤 2）。两证皆成立才列废弃候选；任一不成立 → 保留并在报告中标注「疑似在途」（撞车事故的镜像风险：清理线误删刚开工的现场与撞车同源）
4. **呈现清单**：列出待清理项（worktree 路径 + 分支名 + PR 状态），等搭档确认
5. **执行清理**：确认后逐项执行上述单 PR 清理流程

### 判定矩阵（worktree/分支收敛口径唯一真相源）

daily-health-check 收敛段与 worktree-converge 定时任务均引用本表，不复制细则（防多副本漂移）：

| PR 终态 | worktree/分支状态 | 处置 |
|---|---|---|
| MERGED/CLOSED | 干净 | 自动清理 + 产物 archived（硬验证闸） |
| MERGED/CLOSED | dirty | 待裁决（报告搭档）；搭档裁决清盘时 zero-loss：先 patch 归档 `data/patches/<name>-wip-<date>.patch` + 产物登记，再清盘 |
| OPEN | 任意 | 跳过（活跃工作） |
| 无 PR | 干净 | 两证核验（mtime >48h + issue 评论精确匹配 `worktree=<名>` 无 otter-claim；两证缺一保留标「疑似在途」）→ 废弃候选入待裁决 |
| 无 PR | dirty | WIP 待认领 |
| detached-HEAD 无分支 | — | 待裁决（注 HEAD sha，禁自动删） |

安全边界：dirty 一律不自动删；自动清理仅限「已终结 + 干净」；保护分支（main/develop/production 或仓库定义）一律跳过不删；无 PR 判定沿用「零 commit ≠ 废弃」两证纪律。

## 产出

### 清理状态对账（硬闸：报告必须与磁盘/远程真实状态一致）

清理报告里的每个 ✅ 必须由硬验证闸的回查结果支撑（见工作流第 3 步）。「自以为清了」与「真清了」的差距就是残留的来源（2026-10-09 实证：汇报 ✅ 后目录又在磁盘躺了半天）。对账口径：

| 项 | ✅ 判据（全部满足才打勾） |
|---|---|
| worktree | `git worktree list` 零命中 + `<path>/.git` 不存在 + `.git/worktrees/<name>/` 元数据目录不存在 |
| 本地分支 | `git branch --list <branch>` 零命中 |
| 远程分支 | `git ls-remote --heads origin <branch>` 零命中 |
| 源头 issue | `gh issue view <N> --json state` 为 CLOSED |
| 工作区文件 | 时效性文件删除后回查存在性零命中；疑难文件呈搭档且有清单留痕 |


### 单 PR 清理报告

```
✅ PR #<N> 合入后清理完成
- worktree: <name> ✅
- 本地分支: <branch> ✅
- 远程分支: <branch> ✅
- 源头 issue: #<N>（已关闭）
- 关联 Matter: <N> 件已按既有权限处置 / 无；Matter 未决: <N> 件（逐件短锚、原对话、有权者与原因；无则写 0）
- 产物状态: <N> 个资源 → archived
- 工作区清理: <N> 个时效性文件已自主删除（<大小>）/ 无临时文件，跳过
- 关键资源流转: <N> 个 pr/worktree/branch 资源 → archived
```

部分失败时：

```
⚠️ PR #<N> 合入后清理（部分完成）
- worktree: <name> ✅
- 本地分支: <branch> ✅
- 远程分支: <branch> ❌（权限不足，需手动删除）
- 源头 issue：未找到关联编号，跳过
- 关联 Matter: <N> 件已处置；Matter 未决: <N> 件（不得省略未决原因与有权者）
- 工作区清理: <N> 个时效性文件已删除；<N> 个疑难文件呈搭档（价值未沉淀/归属不明）
- 关键资源流转: <N> 个资源 → archived
```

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
