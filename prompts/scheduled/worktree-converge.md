---
task_name: worktree-converge
---

# worktree 收敛（周一/五 14:00 独立执行面，多仓覆盖）

定位：worktree 生命周期闭环的执行面——用确定性脚本 `scripts/worktree-cleanup.mjs` 取代逐棵手工 `git worktree remove` 与只看文字报告的待裁决黑洞。判定口径唯一真相源：post-merge-cleanup skill「判定矩阵」节（本文件只写调用与闭环动作）。

## 目标仓清单（显式按仓扫描，不依赖当前 cwd）

1. 主仓 `/Users/orca/ai/otter-buddy`
2. CoLink `/Users/orca/ai/others/colink`（目录存在才处理；不存在跳过）

## 流程

1. **执行清理**（每仓一次，bash `timeout: 1800`，脚本内置 `--max-runtime-minutes` 默认 20 分钟先到期自行收尾写报告）：
   `node /Users/orca/ai/otter-buddy/scripts/worktree-cleanup.mjs --repo <仓绝对路径> --min-age-hours 48 --json-out /tmp/worktree-converge-<标签>.json`
   - 候选范围：仅限各仓 `.otter/worktrees` 下的目录；域外已注册 worktree 只在 `outOfScope` 里报告，不清理。
   - 脚本内置保护：主 worktree、OPEN PR 分支（gh 不可用时保守保护所有本地分支）、进程 cwd 占用（lsof 失效时正式执行整仓中止 `aborted` 保护）、48h 内有非 node_modules 文件活动。
   - 判脏口径：`node_modules`/`dist` 等 ignored 文件不算 dirty；unborn HEAD（分支 ref 已删）用远端基准 ref 比对 index，无基准或与远端有 staged 差异一律进 `humanReview` 绝不强删；无 `.git` 或管理目录丢失的残骸按孤儿处理。
   - 自动清：无真实 tracked 修改的合格树（少量未跟踪文件先 tar 备份再删）及符合保护规则的孤儿残骸。脚本从不删本地分支（commit 与分支 ref 天然保留）。
   - `humanReview`（不自动删）：有真实 tracked/staged 修改（含 unborn 无法比基准）或未跟踪文件 >100 个的树。
   - `aborted` 非空或脚本报错（exit≠0）→ 如实报告本轮未执行删除，不得写成「已收敛」。
2. **待裁决落待办（P1，严格按合法迁移矩阵，禁自环）**：
   - 先用 `list_matters` 查本对话 open 事项中标题含「worktree 待裁决」的条目，记录其 `matter_id` 与当前状态（`OPEN` / `WAITING_PARTNER` 等）。
   - **有 `humanReview`（两仓合计 >0）时**：
     - 无已有 open 事项 → `register_matter`（`title: "worktree 待裁决：N 棵含真实修改/大量未跟踪"`, `carrier_kind: "scheduled_task"`, `carrier_ref: "d6da12a2-5259-49a6-8a0e-b8c3aa55a63a"`, `closure_kind: "fact"`），随后立即 `transition_matter` 到 `WAITING_PARTNER`（附 `waiting_for` 写明各仓 humanReview 数与 top3 名称、`resolution: "worktree-converge 机器复扫发现未自动清理项，呈搭档裁决"`）。（`carrier_ref` 即本任务在 scheduled_tasks 表的主键 `worktree-converge`）
     - 已有 `OPEN` 状态事项 → `transition_matter` 到 `WAITING_PARTNER`（合法迁移，附最新 `waiting_for` 摘要与 `resolution` 更新摘要，不新建重复件）。
     - 已是 `WAITING_PARTNER` 状态事项 → **不调用 transition_matter（矩阵无自环）**，在下方报告正文中写出最新 humanReview 总数、top5 路径与该既有 matter 短锚，供搭档点击查看。
   - **两仓 `humanReview` 均为 0 且存在该 open 事项时**（复扫清零自动闭环）：
     - 状态为 `WAITING_PARTNER` → `transition_matter` 到 `CLOSED`（`resolution: "本轮脚本复扫 humanReview 已清零（机器证据）"`）；
     - 状态为 `OPEN` → 先 `transition_matter` 到 `WAITING_PARTNER`，再 `to: "CLOSED"`（`OPEN->CLOSED` 不在矩阵，必须两步）。
3. **固定报告行（每仓一行，数字取自脚本 JSON 实字段）**：
   `worktree 收敛: <仓短名> 清 <cleaned.length + dirtyCleaned.length>（孤儿 <orphansCleaned.length>）｜ 保护 <protected.length> ｜ 待裁决 <humanReview.length>（matter <短锚或已有/无>）｜ 失败 <failed.length> ｜ 域外未动 <outOfScope.length> ｜ 磁盘剩 <remainingOnDisk>（注册剩 <remainingRegistered>）`
   `failed.length > 0` 或 `deferred.length > 0` 时附前 5 条明细与原因。
