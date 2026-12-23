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
  - 删除集机械条件（引用计数 + 名字形态 + **真实闲置超龄**）：`--min-age-days`（默认 7 天）作用于全部三类对象，但「超龄」的起点按对象真实语义取——
    - **卷**：Docker 不提供「何时变为 dangling」，创建时间 ≠ 闲置时长（创建 30 天但刚被释放的卷，按创建时间判会被立即误删——delta 轮重开发现）。采用 sightings 状态文件（`docker-hygiene-seen.json`）记录**首次观察到 dangling 的时间**，连续观察超龄才删；重新被挂载/消失的卷从状态剔除，再变 dangling 重新计时。
    - **容器**：`docker inspect` 的 `State.FinishedAt` 是真实退出时间，退出超龄才删（刚退出仍用于事后调试的有窗口）。
    - **构建缓存**：`docker builder prune --filter until=<age*24>h`。
    - 时间不可解析一律保守不删。命名卷（非 64hex 形态）永不触碰。
  - 严格参数白名单解析：未知参数（含 `--dry-rnu` 类拼写错误）直接报错退出 1 且零 docker 调用——防「以为在演练实际真删」。
  - `--dry-run` 零副作用：不删对象、也不写日志；仅真实运行追加 JSON 行日志到 `<真实用户home>/.otter/host-logs/docker-hygiene-<date>.log`——日报「上次清扫时间」探针以此区分真实清扫与演练，不会被 dry-run 刷新。
  - 日志目录按真实用户 home 解析（macOS 优先 `/Users/$USER`）：launchd 以真实用户身份运行与獭 connector 沙箱 HOME（hub-connector-home）不同源，日报探针按同一规则换算。
  - 容错：docker daemon 忙/单对象删除失败 → 记日志跳过继续。
- 新增 `scripts/host/com.otterbuddy.docker-hygiene.plist`（launchd 模板，Weekly，周日凌晨低峰 StartCalendarInterval，标准输出/错误指向上述日志目录）。plist 显式 `EnvironmentVariables.PATH`（含 /usr/local/bin 与 /opt/homebrew/bin）——launchd 默认 PATH 极简，本机 docker 在 /usr/local/bin，缺这条任务必然找不到 docker 静默失败（审视轮独立复现实证）。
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

- launchd 静默失败 → 脚本写「上次运行时间」日志（仅真实运行写，dry-run 不污染），M2b 同段在日报报「上次清扫时间」，失败可见（对应四问③）。
- sightings 语义下首轮全按首次观察不删，首次实际清理最长滞后 minAgeDays + 一个运行周期（周频 + 7 天 = 约 14 天）——可接受：存量已人工清完，机制目标是防再积累而非救急；sightings 文件丢失/损坏 = 全部重置为首次观察（保守不删）。
- launchd 默认 PATH 极简找不到 docker → plist 显式 EnvironmentVariables.PATH（审视轮实证修复）。
- 删除集残余误判面（显式 hex 命名卷、超龄保留数据）→ 超龄窗口 + 不可解析不删 + 首跑 dry-run 过目；日志逐条可审计。
- docker daemon 忙时脚本慢 → 单对象删除设超时、失败跳过继续。
- du 扫描大目录慢 → 日报段限深度限超时，超时记「未扫完」不阻塞日报。
- **prompt 体积预算申报**：daily-health-check.md budget_bytes 由 11000 提至 12500（合并 main #2279 后调整为 11800→12800，净增约 1KB）——理由：新增磁盘卫生观测段与待裁决升提醒两条在役日报义务，原文已压缩至最小可用表述；等量出清未做，因为既有段均为在役义务，删减评估属另一特性范围。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|------|------|----------|------|
| 清扫落点 | launchd | otter 定时任务 | 磁盘满时 otter 可能起不来，主机层独立存活 |
| 删除范围 | 匿名卷+匹配容器+旧缓存 | 全量 prune/含 images | 命名卷有主（docker_dclab-data 等）误删不可逆；images 重拉成本高 |
| 工作区治理 | 规矩+每日提醒 | 配额+自动删 | 「要不要」是语义判断归人（P0 负面清单同族已否） |
| e2e 脚本 | 不改 | 加清理逻辑 | `docker rm -f -v` 11/24 已存在，漏的是强杀中断，清扫才是正解 |
| worktree 单棵成本 | 记方向不实施 | pnpm store 切换 | 影响面大需独立验证，避免方案膨胀 |
| 清扫频率 | 每周 | 每日 | 积累速率周级可覆盖，频率越高误伤窗口越多 |
| 删除集年龄门槛 | 超龄 7 天（--min-age-days） | 无门槛即删 | 无门槛会把刚退出仍在调试的容器/有意保留的卷推入删除集（审视轮严重发现），超龄窗口是误删与积累的最小折中 |
| dry-run 日志 | 不写日志 | 写 dryRun:true 行 | dry-run 写日志会刷新「上次清扫」探针使其失去判别力，且违背零副作用承诺（审视轮严重发现） |

### 机制识别检查点

命中：新增定时任务/后台进程（M1 launchd）、新增检查项写入被记住并影响后续行为（M2b/M3 日报段）→ 判定**涉及净新增机制**，四问+准入三问必答，重对抗门必过。

### 机制预算四问

① **谁需要它**：搭档（机器可用性不被磁盘挤爆）与全体獭（工作不因磁盘写满中断——12/23 实证磁盘 10GiB 时 docker 命令超时、会话重启频发）。
② **失败后果**：任务静默失败 = 回到现状（人工清理），无新增损害。误删面如实收窄：删除集 = 引用计数 + 名字形态 + 真实闲置超龄（卷按 sightings 观察时长、容器按 State.FinishedAt），但「64hex 形态」不证明无主（用户可显式命名 hex 卷）、「dangling」不证明数据价值已尽——残余风险由真实闲置窗口（默认 7 天连续观察）、时间不可解析保守不删、首跑 dry-run 人工过目清单三重缓解；误删代价为超龄测试残留数据，不涉及有主命名卷（形态永不匹配）。「损害为零」的表述在审视轮被证伪后修订为本条。
③ **后续机制**：新状态是「定时任务可能静默失败」→ 脚本落「上次运行时间」日志 + 日报同段汇报上次清扫时间（M2b 承载），失败可见可修；误删申诉路径 = 日志逐条记录删除对象可审计。
④ **退役条件**：OrbStack/Docker 提供可靠内建回收（自动卷 GC / 镜像自动压实）时，删 launchd 任务与脚本。

### 机制提案准入三问

① **决策者变了么**：无（修订后如实表述）。M1 的删除判定是机械条件（引用计数+形态+超龄），不是对「还要不要」的语义判断——但形态条件存在理论误判面（见四问②），故加超龄缓冲与 dry-run 过目；M2b/M3 只报不删，「要不要」永远留给归属会话/搭档。
② **靠自觉还是靠守卫**：M1/M2b/M3 纯机械（docker/git/gh 可判）；M2a 删除时机是纪律，标「半机械+异体审」（PR 审视核对）。
③ **深潜成本降了吗**：降。从「磁盘怎么又满了」到每日汇报直接看见哪个对话的工作区、哪棵 worktree、多少孤儿卷在吃盘；M1 日志可逐条审计删除对象。

**P0 负面清单核对**：不命中——三件套均不含「系统替人做语义判断」的环节（无自动巡检替人盯、无自动跳过、无替人排优先级）。

## 验证

- M1 capability 用例（`tests/capability/docker-hygiene-sweep.capability.test.ts`，PATH-stub docker 跑真实脚本）：命名卷（含 dangling）永不删；卷首轮全部按首次观察不删、sightings 老化后次轮才删、ghost（重新挂载）剪枝；容器按 State.FinishedAt 判定（刚退出的保留）；单卷失败不中断；--dry-run 零副作用（不写日志/不写 sightings）；严格参数白名单（--dry-rnu 退出 1 零调用）；JSON 行日志字段齐全。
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
| .pi/skills/adversarial-review/references/review-dimensions.md | 修改 | M2a 异体审触发链：检视维度增「验证副本遗留核对」（审视轮发现原承诺无执行面） |

## 门控留痕

- 重对抗门结论：**确认治本**（检视獭-dskhg kimi k3 初轮，head d6ef8a2）——M1 作用于 SIGKILL 下 finally 必不执行的中断路径、M2a 把副本回收提前到验证完成时点、M3 复用既有收敛机制无重复造轮子；前置检查通过（四问/三问在场、mechanism-addition 与 diff 一致）。
- 对抗审视决策史：
  - 初轮「需要修改」（7 严重 + 1 建议，head d6ef8a2）→ 全部处置：超龄条件、严格参数白名单、dry-run 不写日志、plist PATH、四问②与三问①诚实化、预算申报、注释剥编号、review-dimensions 补触发链、PR 补证据分层声明。
  - delta 轮（head c4112dd53）：2–8 关闭，🔴1 重开——「超龄」起点用创建时间不等于成为回收候选时长（创建 30 天刚释放的卷会被立即误删）→ 卷改 sightings 连续观察语义、容器改 State.FinishedAt 真实退出时间、capability 改为两轮实跑+ghost 剪枝场景、PR body 同步修正过度承诺表述。
