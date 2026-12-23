---
id: F20261223dskhg
title: 磁盘治本三件套：docker 定时清扫 + 对话工作区治理 + worktree 回收可见
summary: 针对 12/23 实证的磁盘只涨不缩三大来源（OrbStack 镜像中断残骸、对话工作区验证副本沉淀、worktree 日增 6GiB），上线主机层定时清扫脚本、工作区治理规矩与每日汇报可见性三件互补机制。
change_type: feature
created_at: 2026-12-23
created_in_conversation: c52a7e36-4f1a-419d-819f-8084ecd0850f
from: [F20261014cwsp]
capability_test: tests/capability/docker-hygiene-sweep.capability.test.ts
tags: [disk, docker, workspace, worktree, health]
modules: ["scripts/host", "prompts/scheduled/daily-health-check.md", ".pi/skills/troubleshooting"]
intent:
  problem: "12/23 排查实证磁盘 24h 涨约 47GiB 只涨不缩：OrbStack 稀疏镜像 +48GiB（e2e 中断残骸积累 346 个孤儿卷）、otter 对话工作区 +19.8GiB（验证副本不清理）、worktree +5.9GiB（5 棵新树 x 1.4GiB 无硬链共享）。人工清理不可持续。"
  expected_effect: "三件套上线后：孤儿卷/旧缓存每周自动清扫不再积累；>2GiB 对话工作区与已合入未清理 worktree 在每日汇报可见；验证副本完成即清成为写进 skill 的规矩。两周内无磁盘 <20GiB 复发。"
  verify_by:
    type: capability_test
---

## 背景

搭档原话（意图锚）：

- 「现在又只剩10g了。我感觉咱们海獭系统就跟 内存泄漏一样，运行久了就开始爆炸了。你先治标，把当前硬盘/内存/CPU的占用情况排查下、释放一些出来；然后，必须治本了，到底是哪里一直在增长不减的」（2026-12-23 08:57）
- 「那你觉得治本方案要如何设计？咱们海獭的工作习惯必须要优化下」（2026-12-23 09:58）
- 议题卡点选裁决：「治本三件套全做（M1 定时清扫+M2 工作区治理+M3 回收可见）」（2026-12-23 10:10，html-card-reply {scope:all}）

12/23 排查实证（对话 c52a7e36，证据锚：主机 df/ls/docker 命令输出）：磁盘可用 10GiB，24h 增长约 47GiB，三大来源——

1. **OrbStack `data.img.raw` 稀疏镜像只涨不缩**：29.6GiB → 78.3GiB（+48GiB）。镜像内 366 个卷中 338 个为 0 引用匿名卷（19.8GB），系 echoagent/CoLink e2e 测试（`scripts/testing/with-isolated-services.mjs`，容器命名 `echoagent-test-*`）被强杀（exit 137）或 keepContainers 调试开关留下的中断残骸——清理逻辑 `docker rm -f -v` 自 11/24 已存在，漏的是 finally 未执行的中断路径。当场删除 346 个悬空匿名卷后镜像 TRIM 回收至 72.8GiB、主机可用 10→33GiB。
2. **对话工作区验证副本沉淀**：otter data 24h +19.8GiB，其中工作区 `e2819402` 总量 30GiB（incident-6620 的 A/B 对照证明包，单 trigger-6620-proof 10GiB：候选+基线整仓快照含 node_modules）、`a049a273` 12GiB。历史伏笔：F20261014cwsp 非目标早标注「工作区膨胀回收机制：独立特性立项」，一直未立，本特性兑现。
3. **worktree 日增约 6GiB**：5 棵新树 x 约 1.4GiB（node_modules 无硬链共享，抽样 `links: 1` 实证），叠加已合入 PR 的 worktree 赖着不走（12/22 两件 matter 挂起一天无人裁决）。

## 目标

- T1：docker 层孤儿残骸（0 引用匿名卷、exited 的 echoagent-test-* 容器、超 7 天构建缓存）每周自动清扫，不再积累，OrbStack 镜像随 TRIM 回落。
- T2：对话工作区验证副本「完成验证即删」成为写进 skill 的规矩；>2GiB 的工作区在每日汇报可见（只提醒不处置）。
- T3：已合入未清理的 worktree 在每日汇报可见（只提醒不处置），post-merge-cleanup 积压不再隐形。

## 非目标

- 不改 CoLink e2e 脚本（清理逻辑已存在，漏的是中断路径，由 T1 兜底）。
- 不做工作区配额/自动删除（「要不要」是语义判断，决策归属不变，P0 负面清单同族模式已否）。
- 不动命名卷、docker images、运行中容器、非 echoagent-test 前缀容器。
- 不做 worktree 单棵成本优化（pnpm 共享 store 切换），仅记录为后续方向（见未决问题）。
- 不替其他对话清理其工作区（e2819402 / a049a273 的存量副本由归属会话认领）。

## 未决问题

- worktree node_modules 成本优化方向（pnpm 内容寻址 store 硬链共享 / npm cache 方案）：需独立验证对安装流程的影响，另立项。
- launchd 的安装执行：plist 交付后需搭档在主机执行一次 `launchctl bootstrap`（或授权由獭执行），装入前 M1 不生效，脚本本身可手动跑。

## 方案设计

### M1 主机 docker 定时清扫（新增机制：定时任务）

- 新增 `scripts/host/docker-hygiene-sweep.mjs`（node 单文件、零依赖）：
  - 删 0 引用匿名卷：`docker volume ls --filter dangling=true -q` 过滤 `^[0-9a-f]{64}$` 后逐个 `docker volume rm`（命名卷永不在删除集——白名单依据是 docker 引用计数 + 名字形态双条件，非语义猜测）。
  - 删 exited 的 `echoagent-test-*` 容器（名称前缀 + status 双条件）。
  - `docker builder prune --filter until=168h -f`（超 7 天构建缓存）。
  - `--dry-run` 模式只产出将删清单不执行；每次运行写 JSON 行日志到 `~/.otter/host-logs/docker-hygiene-<date>.log`（删除对象、数量、释放量、耗时、上次运行时间）。
  - 容错：docker daemon 忙/单对象删除失败 → 记日志跳过继续，整体退出码非零时日志可见。
- 新增 `scripts/host/com.otterbuddy.docker-hygiene.plist`（launchd 模板，Weekly，周日凌晨低峰 StartCalendarInterval，标准输出/错误指向上述日志目录）。
- 落点选 launchd 而非 otter 定时任务：磁盘写满时 otter 系统可能自身无法存活，主机层任务独立；这也回答「为什么不是每日」——每周足以覆盖积累速率（20GB/周级），频率越高误伤窗口越多。
- OrbStack 镜像回收依赖其 TRIM（12/23 已实证有效），脚本只负责删镜像内对象，日志记录镜像尺寸供趋势对照。

### M2 对话工作区治理（规矩 + 汇报）

- M2a 规矩（写进 skill，半机械+异体审）：`.pi/skills/troubleshooting/SKILL.md` 增「验证副本生命周期」段——proof/scratch 整仓副本放对话工作区（禁放 worktree），目录命名 `*-proof`/`scratch/`，**完成验证即删，「完成」的定义包含清理**；`.pi/skills/code-implementation/SKILL.md` 同步一句。删除时机是纪律，PR 审视时由检视獭核对（半机械+异体审，不假称机械托底）。
- M2b 汇报（新增检查项）：`prompts/scheduled/daily-health-check.md` 增「对话工作区尺寸」段——扫 `data/workspaces/*`，>2GiB 的列归属对话与大头目录（du 限深限时），**只提醒不处置**（与 matter_sweep 同原则），清理动作归归属会话/搭档。

### M3 worktree 回收可见（既有段落老化升提醒，不新增段落）

现状核实（避免重复造机制）：`prompts/scheduled/daily-health-check.md` 已有「worktree/分支收敛段」，已按 post-merge-cleanup 矩阵自动清理已终结+干净的 worktree 并列「待裁决 K」。真实缺口是**待裁决项（dirty/需裁决）随时间静默老化**（12/22 两件 matter 挂起一天无人裁决）。本特性在该段加一行「待裁决老化升提醒」：待裁决项的 worktree mtime 或关联 PR 合入时间距今 >48h → 日报逐项点名（名称/分支/PR/停滞天数），仍只提醒不处置，决策归搭档；回收动作仍走既有 post-merge-cleanup 机制（机制已存在，补的是积压可见性）。

## 影响范围

- 新增：`scripts/host/` 两个文件、`tests/capability/` 一个用例。
- 修改：`prompts/scheduled/daily-health-check.md`（日报模板增「磁盘卫生观测段」+ worktree 收敛段「待裁决老化升提醒」一行 + 检查清单第 14 项，只增不删既有段）、`.pi/skills/troubleshooting/SKILL.md`（增「验证副本生命周期」段）与 `.pi/skills/code-implementation/SKILL.md`（产出节同步一句）。
- 不影响：既有调度任务语义、post-merge-cleanup 流程、任何有主 docker 对象、其他对话的工作区内容。
- launchd 装入是主机手工动作（搭档执行或授权），不随合入自动生效。

## 风险与约束

- launchd 静默失败 → 脚本写「上次运行时间」日志，M2b 同段在日报报「上次清扫时间」，失败可见（对应四问③）。
- docker daemon 忙时脚本慢 → 单对象删除设超时、失败跳过继续；12/23 实证 346 卷删除约 10 分钟，每周量级远小于此。
- du 扫描大目录慢 → 日报段限深度限超时，超时记「未扫完」不阻塞日报。
- 不误伤：删除集双条件机械判定（引用计数 + 名字形态），--dry-run 先出清单供过目。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|------|------|----------|------|
| 清扫落点 | launchd | otter 定时任务 | 磁盘满时 otter 可能起不来，主机层独立存活 |
| 删除范围 | 匿名卷+匹配容器+旧缓存 | 全量 prune/含 images | 命名卷有主（docker_dclab-data 等）误删不可逆；images 重拉成本高 |
| 工作区治理 | 规矩+每日提醒 | 配额+自动删 | 「要不要」是语义判断归人（P0 负面清单同族已否） |
| e2e 脚本 | 不改 | 加清理逻辑 | `docker rm -f -v` 11/24 已存在，漏的是强杀中断，清扫才是正解 |
| worktree 单棵成本 | 记方向不实施 | pnpm store 切换 | 影响面大需独立验证，避免方案膨胀 |
| 清扫频率 | 每周 | 每日 | 积累速率周级可覆盖，频率越高误伤窗口越多 |

### 机制识别检查点

命中：新增定时任务/后台进程（M1 launchd）、新增检查项写入被记住并影响后续行为（M2b/M3 日报段）→ 判定**涉及净新增机制**，四问+准入三问必答，重对抗门必过。

### 机制预算四问

① **谁需要它**：搭档（机器可用性不被磁盘挤爆）与全体獭（工作不因磁盘写满中断——12/23 实证磁盘 10GiB 时 docker 命令超时、会话重启频发）。
② **失败后果**：任务静默失败 = 回到现状（人工清理），无新增损害；误删面 = 仅 docker 引用计数判定无主的卷/容器（机械事实，非语义猜测），用户可感知损害为零。
③ **后续机制**：新状态是「定时任务可能静默失败」→ 脚本落「上次运行时间」日志 + 日报同段汇报上次清扫时间（M2b 承载），失败可见可修；误删申诉路径 = 日志逐条记录删除对象可审计。
④ **退役条件**：OrbStack/Docker 提供可靠内建回收（自动卷 GC / 镜像自动压实）时，删 launchd 任务与脚本。

### 机制提案准入三问

① **决策者变了么**：无。M1 删的是引用计数证明无主的垃圾（等同清 /tmp，不含「还要不要」的语义判断）；M2b/M3 只报不删，「要不要」永远留给归属会话/搭档。
② **靠自觉还是靠守卫**：M1/M2b/M3 纯机械（docker/git/gh 可判）；M2a 删除时机是纪律，标「半机械+异体审」（PR 审视核对）。
③ **深潜成本降了吗**：降。从「磁盘怎么又满了」到每日汇报直接看见哪个对话的工作区、哪棵 worktree、多少孤儿卷在吃盘；M1 日志可逐条审计删除对象。

**P0 负面清单核对**：不命中——三件套均不含「系统替人做语义判断」的环节（无自动巡检替人盯、无自动跳过、无替人排优先级）。

## 验证

- M1 capability 用例（`tests/capability/docker-hygiene-sweep.capability.test.ts`）：mock docker 命令输出，验证过滤逻辑——命名卷/运行中容器/非匹配前缀容器永不在删除集；--dry-run 产出清单且零副作用；单对象失败不中断整体。
- M1 装机验证：plist 装入后手动触发一次 dry-run 出清单搭档过目，一周后对照 df 与镜像尺寸趋势。
- M2b/M3 验证：下一次每日健康检查输出含两段；两周后对照工作区总量与 worktree 增速（对照基线：12/22-12/23 的 19.8GiB/天与 5.9GiB/天）。
- 整体成功标准：两周内无「磁盘可用 <20GiB」复发；孤儿卷数量 ≈ 当周新增量（不积累）。

## 改动范围

| 文件 | 操作 | 说明 |
|------|------|------|
| docs/features/2026/12/23/F20261223dskhg-disk-hygiene-trio.md | 新增 | 本特性文档 |
| scripts/host/docker-hygiene-sweep.mjs | 新增 | M1 清扫脚本（含 --dry-run、JSON 行日志、容错） |
| scripts/host/com.otterbuddy.docker-hygiene.plist | 新增 | launchd 模板（Weekly，低峰） |
| tests/capability/docker-hygiene-sweep.capability.test.ts | 新增 | M1 过滤逻辑用例 |
| prompts/scheduled/daily-health-check.md | 修改 | M2b 磁盘卫生观测段 + M3 收敛段老化升提醒 + 检查清单第 14 项 |
| .pi/skills/troubleshooting/SKILL.md | 修改 | M2a 验证副本生命周期段 |
| .pi/skills/code-implementation/SKILL.md | 修改 | M2a 产出节同步一句（完成定义含验证副本清理） |

## 门控留痕

- 重对抗门结论：（待检视獭审查后填写）
- 对抗审视决策史：（逐轮留痕）
