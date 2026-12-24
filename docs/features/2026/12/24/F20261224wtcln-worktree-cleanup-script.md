---
id: F20261224wtcln
title: worktree 清理机制整改：确定性批量执行器、判脏口径修正、多仓覆盖与待裁决闭环
summary: 针对 CoLink 堆积 447 个 worktree 的根因，把批量清理从「LLM 逐棵手敲 shell + 文字待裁决」收敛为确定性脚本执行器，修掉 --ignored 假脏、unborn HEAD 假脏与 .git 向上穿透三处失真，放开 180s 超时永久停手限制，定时任务显式覆盖主仓与 CoLink，humanReview 落可跟踪 matter。
change_type: fix
created_at: 2026-12-24
created_in_conversation: c52a7e36-4f1a-419d-819f-8084ecd0850f
from: [F20261223swtsk, F20261223dskhg]
tags: [worktree, cleanup, scheduler, prompt]
modules: ["scripts", "prompts/scheduled", ".pi/skills/post-merge-cleanup"]
capability_test: "n/a: 核心行为为确定性 git 清理脚本，由 tests/scripts/worktree-cleanup.test.ts 真 git 仓单测覆盖；prompt 仅改调用编排与报告格式"
intent:
  problem: "CoLink 堆积 447 个 worktree 清不动：①worktree-converge 裸 git 命令只扫主仓；②--ignored 把 node_modules 算 dirty、unborn HEAD 把整仓 index 算新增 A、.git 缺失时向上穿透主仓 index；③dirty 一律转文字待裁决不进待办板；④180s 超时且禁重试禁 prune，单棵含十几万小文件实测删 1.5–4 分钟必超时。"
  expected_effect: "执行 scripts/worktree-cleanup.mjs 的单元测试 9/9 通过；--dry-run 零副作用；ignored 依赖与 unborn 假脏可自动清且 openPr 未知时保守保护分支；定时任务模板按仓清单覆盖主仓与 CoLink，humanReview 落 matter 去重更新；daily-health-check 预算不超 12800B。"
  verify_by:
    type: behavior_check
---

## 现场与根因锚点

2026-12-24 搭档指令排查 `/Users/orca/ai/others/colink/.otter/worktrees`：实测磁盘 447 个顶层目录、`git worktree list` 430 条（428 个在 `.otter/worktrees`），本地分支仅 31 个，OPEN PR 145 个。现场清理（非本 PR 代码，已执行完毕）共删 374 个注册目标 + 30 个孤儿残骸，释放约 102GiB（可用空间 111Gi → 213Gi），其中 42 个有少量改动的目录在删除前完整备份了 patch 与未跟踪文件。

根因五条（本 PR 对应治理关系）：

1. 定时收敛只扫主仓：`worktree-converge` 模板在「三省吾身」对话执行裸 `git worktree list`（无 `-C`、无 `--repo`），从不扫 CoLink；日报收敛段同理（12/24 日报原话「其余 13 个老 worktree + 40 分支积压待专项清整（你说收拾我就走）」）。
2. 三处判脏失真：
   - `worktree-remove.md` 原第 1 步要求 `git status --porcelain ... --ignored`，node_modules（实测单树 12.5 万个 ignored 文件）直接判 dirty；
   - 实测 **255 个 worktree 的分支 ref 已删（unborn HEAD）**，`rev-parse HEAD` 返回字面 `HEAD`，index 里上万文件被 `status` 全报为 `A`；
   - 另有一批目录 `.git` 已缺失或悬空，此时 `git -C <dir>` 向上借用主仓 index/status，把状态算到残留目录头上（实测 303 个 dirty 中大量为此类）。
3. 矩阵死路：原判定矩阵「dirty 一律不自动删→待裁决」「无 PR 两证→待裁决」「detached→待裁决」，三条出路全汇到「待裁决」，而「待裁决」只印在日报/发言文字里，不登记 matter，连续多天日报均为「自动清 0~1，待裁决 27~35」。
4. 删除超时即永弃：`worktree-remove.md` 原规定 `timeout: 180` 且「不重试、不强删、不 prune」；`sample` 实测 `git worktree remove` 卡在 `remove_dir_recurse → unlink` 逐文件删小文件，单棵 150s 以上。历史实证：12/16 有清理者自设 12s 超时留下 258 个半删目录；12/22 有清理者 180s 超时后按规约停工。
5. 生产端高并发批量建临时树：`dm-main-sync-*`、`verify-*`、`cand-*`、`review/cand-*` 等战役一次产出几十棵，且有先删 ref / prune 管理目录导致工作区变半死残骸的路径。

## 设计取舍

### 修法决策树与机制识别检查点（动手前完成）

检查点清单逐项核对：
- 新增配置字段/枚举/开关：CLI 参数（`--repo`、`--min-age-hours` 等）为调用参数非系统配置项，不持久化；**命中边缘**。
- 新增状态生命周期：否（沿用既有 worktree 生命周期，修清理环节）。
- 新增定时任务/后台进程：否（复用既有 `worktree-converge` 定时任务行，cron 不变；脚本为一次性执行退出，非后台常驻）。
- 新增信号/消息格式：否。
- 新增持久化存储（表/字段/状态文件）：否（不新增 DB 表/字段；备份是清理前的临时 tar/patch 文件，不是系统状态存储；待办用既有 matters 表）。
- 新增跨模块调用路径：脚本内 spawn 既有 `git`/`tar`/`rm` CLI 与 prompt 调用既有 `register_matter`/`transition_matter` 工具——属既有工具调用，非新模块耦合。**命中边缘（跨命令编排固化）**。

结论（经首轮对抗审视后修正）：初稿曾声明走修法决策树 **① narrow-fix**；首轮异体对抗审视（检视獭-wtcln）依据机制识别清单第 7 项（`worktree-converge` / `daily-health-check` 两个定时 prompt 新增对 400+ 行执行脚本的新调用路径）指出 `narrow-fix` 定性张力。作者复核接受该意见：本变更新增确定性执行器并调整 4 条保护矩阵、新增 prompt→脚本调用路径，统一改判为 **④ `Modification-Class: mechanism-addition`**（commit message 同步 amend），补齐 R8.5 准入三问与重对抗门证据。

### R8.5 准入三问

1. **决策者变了么**：没有。脚本只把既有授权范围内的「干净、超龄、无占用、无 OPEN PR」清理自动化；凡有真实 tracked/staged 修改、unborn 无基准可比、lsof 探针失效等情况，一律进 `humanReview` 并落 `WAITING_PARTNER` 待办由搭档拍板。「含未保存成果的目录删不删」的决策者仍是搭档。
2. **靠自觉还是靠守卫**：判脏基准、候选路径边界（仅限 `.otter/worktrees`）、lsof 失效 fail-closed、备份成功才删、unborn 无基准 fail-closed 均由代码强制守卫，并由 14 个真 git 仓单测机械托底；prompt 中的 matter 编排属「半机械+异体审」，不假称全自动守卫。
3. **深潜成本降了吗**：降了。脚本输出结构化 JSON（每棵落点路径、`reason`、备份路径、失败 `error`、`deferred` 与 `outOfScope` 清单、磁盘与注册实剩数），搭档与检视者可逐棵下钻核对删/留依据，替代原先只有「待裁决 K」的黑箱数字。

P0 负面清单核对：无巡检替人盯人、无随机抽查、无产出限速、无「同类不用看」自动跳过、无智能预审换皮抽查。准入通过。

### 重对抗门证据

- **challenge_context（演化脉络）**：2026-10 `F20261014wtlc` 建立四层 worktree 生命周期闭环（主战场定位为「收敛清理授权与防僵尸」）；10/23 `F20261023wtcv` 增设独立执行面 `worktree-converge` 解决单点缺勤停摆；但 12/15–12/24 日报连续十天记录「自动清 0～4、待裁决 24～35」，12/22 手动单棵清理 180s 超时被守卫停手，12/23 磁盘专项三件套 M3 仅加日报预演提醒。路线反复收敛到「文字提醒与搭档手工裁决」，执行层假脏与单棵超时从未被工程化解决。
- **主战场检验**：前序方案主战场一直是「谁触发、提醒谁、把哪些报给搭档」；本方案把主战场迁到判定与执行的确定性（假脏判对、超时预算与元数据收尾进代码、多仓共用执行器），只把真实修改留给搭档裁决——处理根因而非只挪末端告警。
- **异模型审视者独立挑战**：首轮异模型（glm-flash）独立挑战并实测抓出初版执行器 3 处严重缺陷（unborn+staged 静默丢数据、候选越界可删域外人工树、prompt 使用非法自环 `OPEN->OPEN`）及 `narrow-fix` 定性张力；作者逐条核实全部属实（`transition-matter.ts` 无条件先查迁移矩阵，`matter-transitions.ts` 无自环），据此改判④并重写上述保护逻辑。重对抗门结论：挑战成立，主战场表述由「既有职责内修」修正为「以确定性执行器替换失效的文字纪律并收窄人工裁决面」，无回避争议项。
- **同类路径补扫**：沿「未合入/超龄 worktree 堆积」线索扫到其他同类路径：①主仓 `.claude/worktrees`（不在默认 `.otter/worktrees` 候选根下，脚本预留 `--worktree-root` 参数供需要时显式指定）；②域外人工注册 worktree（脚本只报告于 `outOfScope` 不隐删）；③本地分支 ref 残留（本次仅回收目录，31 个分支保留另请搭档决定是否清理，不夹带删分支）。

### 最简实现检查

零新 npm 依赖，仅用 node 标准库（`fs`/`os`/`path`/`child_process`/`node:buffer`）与系统既有命令（`git`/`rm`/`tar`/`find`/`lsof`/`ps`）。备选「纯 prompt/skill 文案修改、不加脚本」被否：文案规约已存在且年年写「超时停止」「dirty 不自动删」，LLM 手工执行对 unborn/悬空 `.git` 路径不可见错误、无法稳定给单棵 15 分钟预算并在最后统一 prune——只有确定性代码能把判脏与超时纪律钉死。分支清理刻意不做进脚本（不动本地 commit，防误删未合入成果）。

### 旧保护替换的接管表（负向验收与风险接受）

本次变更废止/收窄了以下旧保护，明确接管路径：

| 被替换的旧保护 | 原保护的不变量（防什么） | 原消费者 | 新机制接管；残余风险 |
|---|---|---|---|
| `--ignored` 判脏（有 node_modules 即拒删） | 防止误删工作区里的有用文件 | `worktree-remove.md`、执行清理的獭 | ignored 文件被 `.gitignore` 定义为可再生构建产物，不构成源码资产；未跟踪源码仍检查（`--exclude-standard`），真实 tracked 修改仍由 `diff-files`/`diff --cached` 拦截。残余风险：有人往 node_modules 里手工存了文件——属异常用法，风险接受 |
| unborn HEAD 用 `status` 判脏（及初稿「跳过 staged」的错误修法） | 防误删未提交成果（含 index 里的 staged 内容） | `worktree-remove.md`、清理獭 | unborn 不跳过 staged、也不拿空树比，改以远端同名 ref 或 `origin/HEAD` 等基准 ref 做 `diff --cached <baseRef>` 比对 index；无基准 ref 或与基准有差异一律进 `humanReview` 保护（有测试实证 unborn+staged 不丢且 `--clean-dirty` 的 patch 含完整 staged 内容）。`diff-files` 经异体实测有 racy-clean 读侧保护（同秒 mtime 回拨+同 size 仍检出）；披露残余窗口：仅剩人为 `touch -t` 精确伪造 ns 级 mtime 与 size 全同的极端篡改，风险接受 |
| 候选全量 `git worktree list`（初稿，可触达任意路径人工树） | 不误删搭档手工建在非 `.otter/worktrees` 路径的实验树 | 人工建树的搭档 | 收紧候选集到 `.otter/worktrees`（或显式 `--worktree-root`），域外注册 worktree 只写入 `outOfScope` 报告绝不删除；lsof 探针失效时正式执行整仓中止（fail-closed） |
| 单次 180s 超时后禁止重试/强删/prune，永久停手 | 防止对「仍在运行的进程/他人正在写入」的目录强杀删除、防止管理目录状态不一致 | 单件清理执行獭 | 保留前置硬闸：进程 cwd 占用检查、48h 活跃文件检查、锁/归属不明仍停；放开的是「已确认可删目标在慢磁盘下的执行预算」（单棵 15 分钟 + 重试 1 次）与「全部处理完后的统一 prune」，并内置 20 分钟全局预算保证在 bash 1800s 超时前自行收尾落报告。残余风险：进程非 cwd 方式打开目标文件（如绝对路径句柄）——用 `lsof -d cwd` 加 `ps` 全串路径匹配双探针缓解，极端非 cwd 句柄属残余风险 |
| `dirty 一律不自动删`、`detached 一律待裁决` | 保护未提交工作与实验现场 | 日报、worktree-converge、单件清理 | tracked/staged 真实修改默认**仍不自动删**（进 `humanReview` 并落 matter，只有显式 `--clean-dirty` 且 patch 备份成功才删）；detached 无 tracked 修改且超龄 48h、无进程占用、非 OPEN 场景才清。保留 open PR 保护，且 gh 查询失败时 fail-closed 保护全部本地分支 |
| 「待裁决只写日报文字、不进待办」及初稿 `OPEN->OPEN` 刷新（初稿无矩阵自环） | 避免待办板噪音；状态机不非法迁移 | 日报读者（搭档）、迁移单入口 | 改为按仓去重的汇总 matter：新件 `register` 后转 `WAITING_PARTNER`（合法迁移）；已有 `OPEN` 迁到 `WAITING_PARTNER` 附最新摘要；已是 `WAITING_PARTNER` 不自环、只在报告正文刷最新数并附短锚；清零时 `WAITING_PARTNER->CLOSED`（`OPEN` 态先转 `WAITING_PARTNER` 再 `CLOSED`）。风险：列表 title 中的初始 N 不随复扫自环改写，最新数以报告和 `waiting_for` 为准，可接受 |

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| ignored 依赖不判脏 | `npx vitest run tests/scripts/worktree-cleanup.test.ts` 用例 1（含 node_modules/dist） | PASS：worktree 被清，目录消失且 `git worktree list` 无残留 |
| unborn HEAD 不假脏 | 同上 用例 2（`git update-ref -d` 删 ref） | PASS：`status` 基线有 `A` 但脚本判干净并清理成功 |
| 真实 tracked 修改保护 | 同上 用例 3 | PASS：默认进 `humanReview` 不删；`--clean-dirty` 生成含修改的 `.patch` 后删 |
| 孤儿不穿透主仓 | 同上 用例 5（无 `.git` 与悬空 `.git` 两类） | PASS：归 `orphansCleaned` 清理，不被主仓 index 算成修改 |
| 保护规则与 fail-closed | 同上 用例 6/7/8（显式 protect、48h 活跃、OPEN PR、禁 gh 时本地分支保守保护、进程 cwd 占用） | PASS：全部保留不误删 |
| dry-run 零副作用 | 同上 `--dry-run` 用例 | PASS：目录、untracked 与 worktree 注册表完全不变 |
| unborn+staged 不丢数据 | 用例 10（unborn+staged 与远端基准差异） | PASS：无基准/有差异均进 humanReview；`--clean-dirty` 的 `.patch` 含完整 staged 内容 |
| 域外 worktree 与探针失效保护 | 用例 11/12/13/14（同名远端基准、域外树 outOfScope、换行文件名 tar、lsof 失败中止） | PASS：域外不删、换行名正常备份、lsof 失败整仓中止零删除 |
| 定时任务多仓与预算 | `node scripts/lint-prompt-size.mjs` + `wc -c prompts/scheduled/daily-health-check.md` | PASS：预算闸 0 超预算，daily-health-check ≤12800B |
| 定时任务模板生效 | 合入后 PromptTemplateReconciler 启动对账（`src/usecases/scheduler/prompt-template-reconciler.ts`）自动按 task_name 同步 DB body；也可 `node scripts/update-scheduled-task-body.mjs --name worktree-converge` 手动触发 | 机器锚点：合入后 DB `scheduled_tasks.body` 与仓库模板一致 |

## 影响范围

- 新增 `scripts/worktree-cleanup.mjs`、`tests/scripts/worktree-cleanup.test.ts`
- 修改 `.pi/skills/post-merge-cleanup/SKILL.md`（批量扫尾、判定矩阵、单件第 3 步停止条件）、`.pi/skills/post-merge-cleanup/references/worktree-remove.md`（判脏、预算与兜底、回查）
- 修改 `prompts/scheduled/worktree-converge.md`（脚本调用 + 多仓清单 + matter 闭环）、`prompts/scheduled/daily-health-check.md`（收敛段改 dry-run 预演 + 既有 matter 提醒，避免与 worktree-converge 双写清理）
