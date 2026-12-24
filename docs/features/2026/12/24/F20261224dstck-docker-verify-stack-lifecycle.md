---
id: F20261224dstck
title: 本地验证 Docker 栈生命周期治理：独立归属起栈与事件驱动自动收栈
summary: 从第一性原理治理本地验证栈残留（不依赖新增定时清扫擦屁股）：用 dev-stack 起栈包装器让一 worktree 独立 ds- 项目与专属端口，通过 run 子进程退出 trap 与 worktree-cleanup 收树时完整 down 两个天然生命周期终点自动收掉栈壳、网络与私有卷；已撤销初版的日频清扫加密与孤儿只停机制。
change_type: feature
created_at: 2026-12-24
created_in_conversation: c52a7e36-4f1a-419d-819f-8084ecd0850f
from: [F20261223dskhg, F20261223swtsk, F20261224wtcln]
tags: [docker, lifecycle, local-verify, worktree]
modules: ["scripts"]
capability_test: "tests/scripts/dev-stack.test.ts"
intent:
  problem: "本地验证栈共享固定 project 名 echoagent-local，down 会拉掉别人在用的栈所以无人敢收；验证完成与 worktree 删除两个环节都没有触发 Docker 栈收栈；初版方案的日频孤儿只停只是把 running 残留变成 stopped 残留且壳与卷照堆，属事后擦屁股。"
  expected_effect: "起栈一 worktree 一独立 ds- 托管 project 与空闲端口；dev-stack run 子进程退出（含非零与信号退出、起栈半途失败）自动完整 down 回收容器/网络/私有卷；worktree-cleanup 收树前对归属本树的托管 ds- 栈完整 down 连私有卷清掉，非托管共享栈绝不触碰，失败保树转 humanReview。"
  verify_by:
    type: behavior_check
---

## 一、第一性原理：残留为什么发生，根因不在「清扫不够勤」

本地验证栈生命周期 = 起栈（up）→ 使用 → 收栈（down）。残留的本质是**终结环节没有执行者、归属不清或终结动作触达不到**，具体断在三条因果链：

1. **共享 project 名使「down」变成拉全楼总闸 → 没人敢收**
   - CoLink `deploy/local/compose.local.yaml:1` 写死 `name: echoagent-local`；官方 `README.md` 的 up 与「停止与重置」（205–225 行）均不带 `-p`，全部操作同一个 `echoagent-local`。
   - 容器标签存在 `com.docker.compose.replace` 替换记录。任何 worktree 按手册 `down` 都会把别人正在跑的验证栈一起停掉，所以「用完不收」是共享命名下避免误伤别人的理性结果。
2. **用完与收树两个环节都没有终结触发点**
   - 海獭 skill（`.pi/skills/`）中检索 `docker compose` 零命中，交付/验证完成标准不包含「收掉自己起的验证栈」。
   - 原版 `worktree-cleanup.mjs` 只删目录文件不管 Docker；目录删掉后挂载源断裂，而容器 `restart: unless-stopped` 仍在运行，形成真正的无主活栈。
3. **定时清扫兜底擦不干净且代价错位**
   - 清扫器不是所有者，怕误删数据只敢 `docker stop`：容器壳、网络、命名卷 100% 留在 Docker 里继续堆积，只是把 running 残留变成 stopped 残留。
   - 用 LLM 定时任务去跑确定性清理脚本，每天消耗会话与 token 去读 JSON 汇报，同时 sightings 超龄意味着残留至少白占资源 24h 起步。

## 二、方向重审演化记录（诚实留痕）

- **初版方向（已废弃并撤回合入）**：起栈隔离 + 收树只 stop + `docker-hygiene` 周频改日频 + 孤儿 24h sightings 只停。初版重对抗门曾给「确认治本」（独立核实了 `-p` 覆盖 yaml `name:`、override label 注入与 4 端口变量正则，那些实测技术事实仍然有效），代码 PR #2339 一度 CI 5 项与 closure 闸全绿。
- **搭档方向纠偏（2026-12-24 17:07 原话）**：「我发现你最近加了好几个定时任务来清理这些，但从第一性原理出发分析和设计，你应该去找 为什么 会残留。而不是 放任残留，然后另起一套兜底机制来擦屁股啊。」
- **拍板结论（2026-12-24 17:15 原话）**：「同意选A：按事件驱动终结方案重做2339」——即：退回全部定时清扫改动，保留源头隔离，改为绑定生命周期事件的自动收栈。本设计属于**删除机制/收敛边界**（净减少定时任务频率变更、状态文件 sightings orphans 键与 3 个新 CLI 清扫开关），机制预算与 R8.5 准入仅针对保留的包装器与收树钩子说明如下。

## 三、方案设计（只有两个模块改动 + 一个共享库）

### 1. 源头隔离与事件收栈：`scripts/dev-stack.mjs`（新增）
- **`up`**：按 worktree realpath 哈希生成 `ds-<12hex>` project（`-p` 覆盖 yaml 写死 `name:`），提取 compose 文本中 `${VAR_PORT:-默认}` 端口变量并在 `127.0.0.1` 探测空闲端口写 `ports.env`，override 给全部 service 注入 `otter.devstack.managed="1"`、`otter.devstack.worktree`、`otter.devstack.project` 标签。同 project 重复 `up` 先收旧再 `up -d` 保证幂等。
- **`run -- <cmd> [args...]`（核心事件终结机制）**：先 `up` 起栈，再以 `spawn` 运行验证命令（把分配的端口变量透传进子进程环境，子进程退出码原样作为 `run` 退出码返回）。
  - 子进程 `close`（正常、非零或信号退出）→ 调用 `downManagedGroup(..., { volumes: true })` **完整收掉壳、网络与该 project 标签私有卷**（`cleaned` 标志保证幂等只收一次）。
  - 父进程收到 `SIGINT`/`SIGTERM` → 转发信号给子进程并启 15s 未退出 `SIGKILL` 兜底计时器，最终由 `close` 统一触发收栈。
  - `up` 半途失败抛错前 → 也自动对该 project 执行一次兜底 `down` 收掉半截栈。
  - `--dry-run` 只返回计划 project/ports/command 不执行任何 docker 写调用。
- **`down`**：显式收栈（权限闸：只允许 `ds-` 前缀且带托管标签的 project），默认保留命名卷，`--volumes` 才连私有卷删。
- **`stop` / `list`**：显式暂停运行（保留壳）与只读查看托管栈列表。

### 2. 共享收栈原语与归属库：`scripts/lib/docker-stacks.mjs`（新增）
- `listComposeGroups()` 只拉带 `com.docker.compose.project` label 的容器分组（无 label 散装容器永不进分组）；优先取 `otter.devstack.worktree` 归属标签，组内多个不同归属根标 `ambiguous`。
- `findWorktreeGroups(groups, wtPath)`：找出归属路径或 compose working_dir 落在该 worktree 目录下的组。
- `downManagedGroup(group, { volumes })`：硬权限闸 `project.startsWith('ds-') && group.managed`，不满足拒绝且零 docker 调用。
  - 有现存 compose 文件：执行 `docker compose -p <project> ... down`（`volumes:true` 时加 `-v`）。
  - compose 文件已被删降级路径：仅对组内 `containerIds` 执行 `docker rm`、runningIds `docker stop`；`volumes:true` 时用 `docker volume ls --filter label=com.docker.compose.project=<project>` 精确查该 project 标签的卷再 `docker volume rm`（只动带本 project 标签的卷，绝不按名字猜删外部卷）。
  - 结束后复核：用 `docker ps -q --filter label=com.docker.compose.project=<project>` 查 running 容器（**不用 `docker inspect` 查已删 ID——真 docker 对已删容器 ID 的 inspect 返回 exit 1，会把成功收栈误判为失败**；若 `docker ps` 本身失败则 fail-closed 返回 `ok:false`）；`volumes:true` 时再核无本 project 标签卷残留，全部干净才算 `ok: true`。

### 3. 树亡栈灭：`scripts/worktree-cleanup.mjs`（修改）
- 在已确认可删、备份完成后、`removeDirRobust` 之前执行（孤儿目录分支同样在删除前执行）：
  - 找出归属该树且非 `ambiguous` 的**托管 `ds-` 组**，逐个 `downManagedGroup(g, { volumes: true })`——**树删之前就把该树私有的验证栈完整收走（含私有卷），不留 stopped 壳也不留私有卷**。
  - 任一组收栈失败 → 记入 `humanReview`（`reason: docker_down_failed`，附失败 project 与原因），**不删该树目录**，交既有 `humanReview` 待办呈人处置（绝不升级为强杀或强删外部卷）。
  - **非托管共享栈（如 `echoagent-local`）永不 down 永不触碰**：若树下仍有运行中的非托管组，只记入 `skippedUnmanagedDocker` 字段提示调用方，不阻塞原有目录清理（是否收非托管共享栈由人决定，避免误伤其他 worktree 正在使用的环境）。
  - `--dry-run` 零 docker 写操作，只在 `wouldCleanDocker` 记录计划收的 project；docker daemon 不可达（`dockerProbeOk: false`）不阻塞目录清理；`--no-docker-clean` 可完全关闭 docker 联动。

### 明确退回原样（零 diff）的部分
`scripts/host/docker-hygiene-sweep.mjs`、`tests/capability/docker-hygiene-sweep.capability.test.ts`、`scripts/migrate-docker-hygiene-task.mjs`、`prompts/scheduled/docker-hygiene.md` 全部与 main 完全一致；现有 `docker-hygiene` 定时任务保持原周频 `11 4 * * 0` 不动，DB 不改，不新增任何定时任务。

## 四、机制预算四问与 R8.5 准入三问

### 机制预算四问
1. **为什么需要机制而非一次性清理**：现场已删旧容器与卷，但只要起栈仍共用一个 `echoagent-local` 且没人把收栈绑在结束事件上，下一次本地验证就会重新长出来。
2. **为什么用事件驱动而非定时兜底**：定时器是外部猜测者，只能保守留壳留卷且靠 LLM 巡检；而「验证子进程退出」和「worktree 被删除」是自带归属与因果的天然终结信号，当场完整 down 就不产生堆积。
3. **状态与出错出口**：
   - a) 进程被 `SIGKILL -9` 强杀（OS 直接杀掉父进程，trap 来不及跑）→ 该 worktree 的托管栈带归属标签保留，后续收树时由终点 B（worktree-cleanup）兜底完整收走；
   - b) 收树时托管栈 down 失败 → 保树转 `humanReview` 呈人处理，不自动强杀；
   - c) `run` 被 SIGKILL 后树已删目录的极端情况 → 仅可能留下带 `ds-` 前缀和归属标签的壳（本方案刻意不为此再加日频自动清扫，靠报告或人工 `dev-stack down --volumes` 精确收），这是用「极小残余人工兜底」换取「零后台自动擦屁股」的明确取舍。
4. **删除/退役触发条件**：若 CoLink 官方 compose 改为按 worktree 隔离且测试/开发流程原生自带退出清理，则 `dev-stack` 包装器可整体退役；`worktree-cleanup` 的 docker 联动可用 `--no-docker-clean` 即时停用或整段删除，耦合面仅集中在 `prepareDockerForRemove` 一个函数。

### R8.5 准入三问与 P0 核对
1. **决策者变了么**：没有。`run` 与显式 `down` 的决策者是起栈/执行者本人；收树时收掉本树私有验证栈属于「执行人已决定的树删除动作」的组成部分（搭档已拍板 A 方案授权），非托管共享栈与外部数据仍由人决定。
2. **靠自觉还是靠守卫**：不靠自觉写文档，靠代码原语强制——`downManagedGroup` 硬校验 `ds-` + managed label，测试断言非托管栈零触碰、`--dry-run` 零写调用、权限闸绕过被拒。
3. **深潜成本降了吗**：无需人理解 sightings 状态机或翻日频清扫日志判断谁被停；`worktree-cleanup` 输出 `dockerCleaned` / `wouldCleanDocker` / `skippedUnmanagedDocker` 明确列出收了哪些、跳过了哪些，`run` 自动收失败会打印明确的恢复命令。
- P0 负面清单核对：无替人巡检拍板、无随机审计、无产出限速、无自动跳过决策项；终结动作限定在已拍板授权的边界内。

## 五、验证与验收断言

| 验证项 | 方法 | 通过断言 |
| --- | --- | --- |
| 隔离起栈与幂等 | `tests/scripts/dev-stack.test.ts` up/down 用例 | project 为 `ds-<12hex>` 且重复 up 只有一套容器；非 `ds-` 或无 managed label 的 project `down` 拒绝；默认 `down` 不带 `-v` |
| run 退出终结（正常/非零/信号） | `run` 三组用例 + 起栈半途失败用例 | 正常退出码 0、子进程非零原样透传退出码，均完整清掉容器与私有卷（`down` 带 `-v`）；子进程收到透传的端口 env；SIGTERM 转发不卡死且清栈；起栈失败兜底回收无半截容器残留 |
| 收树完整 down 且保护非托管 | `worktree-cleanup` 四组用例 | 树删前托管 `ds-` 栈容器壳与私有卷清零并记入 `dockerCleaned`；树下非托管 `echoagent-local` 容器保持运行只记入 `skippedUnmanagedDocker`；down 失败保树并进 `humanReview.reason=docker_down_failed`；`--dry-run` 零 docker 写调用只记 `wouldCleanDocker`；`--no-docker-clean` 跳过联动 |
| 退回零残留 | `git diff origin/main -- <四文件>` | 4 个 sweep/定时任务文件相对 main 完全无差异 |

## 六、风险与回滚

- **风险**：`worktree-cleanup` 收树会删本树托管 `ds-` 栈的私有卷（仅 `ds-` project 标签卷），若某人在 `dev-stack` 起的库里存了想长期保留的手工数据，收树后即被清掉。缓解：仅限 `ds-` 托管验证栈（明确用于本地验证而非持久库），且已有 `--no-docker-clean` 开关可临时跳过。
- **私有卷磁盘积累提示**：交互 `up` 后若用默认 `down`（不带 `--volumes`）会保留本 project 命名卷供下次复用，长期反复对不同 worktree 执行 `up` 会在 Docker 内累积 `ds-*_` 卷占用磁盘，确认不用时应执行 `down --volumes` 清理。
- **回滚**：`git revert` 本 PR 即可恢复全部脚本原状；本 PR 不修改任何定时任务 DB 记录或主机配置。
