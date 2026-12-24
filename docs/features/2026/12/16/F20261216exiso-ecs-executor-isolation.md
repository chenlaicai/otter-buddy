---
id: F20261216exiso
title: 云端中枢与同机执行任务分离资源组
summary: ECS 可将同机 connector 交给服务管理器单独托管，避免后台计算的内存和 CPU 争用拖住网页服务。
change_type: fix
capability_test: 'n/a: 启动装配、身份预检和 systemd/cgroup 均为确定性 A 类行为，不涉及 LLM 选择或提示词。'
created_in_conversation: 6af46649-f93f-4c5b-a6d2-245a4ed33e9f
created_at: '2026-12-16'
intent:
  problem: ECS 的云端中枢直接启动同机 connector，执行任务及其后台后代与网页共享服务资源限额，图片放大后网页探活超时。
  expected_effect: 在 ECS 隔离部署中，同机 connector 与其后代属于独立、有上限的资源组，执行组达到自己的限额时网页仍能响应；保持原有远程注册与工具协议、设备身份和工作区落点；外部托管的配对和凭据恢复由运维显式执行。
  verify_by:
    type: behavior_check
---

## 背景与目标（方案已复核通过）

搭档：「ok你快点止血、然后排查分析清楚根因后修复好」。ECS 灰度 12 月 15 日 20:11 已止血，不等于长期修复上线。现场结论：19:50 的 Hub 主线程停在内核 `mem_cgroup_handle_over_high`；同组 `upscale.py` 是该服务自动拉起的同机 connector 执行的后台任务，09:58 工具已成功返回该进程的 PID。原软限 440 MiB，提高到 600 MiB 只短时恢复；只停止目标任务后，原 Hub 进程在原限额下重新响应。事故报告见本对话产物。

- T1：云端中枢和同机执行环境不再共享一个限额，内存争用由 OS 资源组限制，不依赖海獭显式避开某条命令。
- T2：保留统一注册、鉴权、机器池及远程工具协议，既有受管默认行为不变。外部托管**不承诺自动配对或撤销后自动换身份**，改由部署方显式操作，失败必须可见。
- T3：存量切换要求设备 ID、工作区物理目录和动作台账不变；身份缺失、撤销或出现不同 ID 时停止切换，不静默换身份。
- 非目标：不改聊天图片处理，不新增任务调度器／命令守卫，不以 SIGTERM 替代资源隔离，不将资源限制承诺为恶意代码权限隔离。不在本次流转中默认批准生产变更。

## 设计

`src/app.ts` 的连接网关和本机 connector supervisor 是不同职责：现在网关登记所有执行机，同时在 `postListenInit` 直接启动本机 supervisor（本轮基线 `d78786fc3`，`src/app.ts:844–949,1098–1106`）；`src/frameworks/execution/hub-connector-supervisor.ts:208–229` 则直接 spawn，systemd 自然把后代记在 Hub cgroup。改为在 ECS 显式选择外部托管，仅跳过本机 spawn 和 stop，保留网关、远程鉴权、恢复监听和原有 Hub 功能。默认仍为现有内置托管，未知配置值不得静默回退到内置；生产部署不应在缺少执行服务配置时宣告隔离成功。

### 灰度宿主预算（明确范围，不改套其他部署）

2026-12-15 20:23 ECS 只读核实：2 vCPU、`/proc/meminfo` 的 `MemTotal=1907940 kB`（约 1863 MiB）；在线 `otter-buddy-gray.service` 的持久 unit `/etc/systemd/system/otter-buddy-gray.service:24–28` 定义 440/650/320 MiB（软/硬/swap）和一核、128 tasks，`systemctl show` 与 cgroup 有效值一致。600 MiB 是事故中的短时 `/run` 覆盖，当前已回到 440，不是部署输入。CoLink 在线，硬限 256 MiB。仓内 `deploy/ecs/otter-buddy.service:34` 的 **1280 MiB 是另一个当前 inactive 的正式单元**，`deploy.sh:144–149` 安装的是它，不能当灰度参数，也不能在该 1280 MiB 配置上额外启动同机执行组。

灰度候选驻留预算（MiB，不把 swap 当容量）：`650 Hub + 384 executor + 256 CoLink + 445 其他系统预算 + 128 安全余量 = 1863`。执行组初始候选 `MemoryHigh=320M` / `MemoryMax=384M` / `MemorySwapMax=0` / `CPUQuota=50%` / `TasksMax=128`；tasks 保持受管时代既有上限，隔离只改变资源组归属，不顺带削减多进程任务能力。内存与 CPU 仍是待验的产品可用性边界，不承诺同机跑得动本次峰值约 491 MiB 的图片任务。Hub 的既有 swap 上限与 CPU 配额不动。发布门校验实时生效配置、主机总量及同机其他服务的预算；验收须同时观察 `MemAvailable`（≥128 MiB）、`vmstat` 的 `si/so`（无持续换入换出）、内核全局 OOM（无）、CoLink 探活及 HTTP 时延。系统和其他服务的代表性负载若超出 445 MiB 或联合负载不达标，不启用同机隔离配置，不以提高换页或偷减 Hub/CoLink 预算交差；改用既有独立设备方案另决。该方案隔离服务 CPU/内存/PID 预算，不承诺无共享磁盘争用或对恶意代码提供沙箱。

### 生命周期、身份和发布门

- 独立 systemd unit 与 Hub 同级，使用 standalone connector（**不传 `--managed`**）、同一批次代码根的二进制、回环网关；不继承 Hub 的环境文件或模型凭据。执行用户保持原 `ottergray`，同一 Unix 用户的文件权限不扩展、不把本方案写成权限隔离。systemd 负责 unit 进程树，stop/restart 使用整组停止；正常工具调用返回后允许原有后台任务继续，**不跨执行 unit 重启或部署保活**。组内 OOM 可能终止 connector 或任务，网页须保持可用，执行故障必须有明确提示。不能根据这次事故推断应在每条命令成功后杀掉后台，SDK 后代收尾另案。
- 存量必做 preflight：由部署/运维入口从既有受管进程规范内取期望的 connector HOME（当前受管进程可能使用 `<release>/data/hub-connector-home` 的词法路径；外置 unit 使用物理绝对路径 `/var/lib/otter-buddy-gray/data/hub-connector-home`，入口必须以 `realpath` 核对两者指向同一物理身份目录）、`--workspace-root`（传 **`dataDir`**，灰度 `/var/lib/otter-buddy-gray/data`；物理落点才是 `dataDir/workspaces/<conversationId>`，见 `src/app.ts:953` 和 `src/frameworks/file-system/node-workspace-gateway.ts:35`）、设备名和 release，然后检查 **实际将启用的独立 unit** 用的是这组值。规范路径、当前设备 ID、身份文件／台账及缺省路径不符即退出；仅比较 ID/所有权，不输出凭据。切换时先关闭内置模式并确认旧进程退出与同一 HOME 的锁释放，再启动外置 unit；核实旧 connector 已退出，`<HOME>/.otter/connector/instance.lock` 不存在或其记录的 PID 已不存在；若锁记录指向仍存活或无法核实的进程，停止切换，不手动删锁。同一 HOME 的排它锁是最后一道防线，不用它替代发布校验。切换后必须确认**同一 ID 在线**，用既有工作区的无敏感标记复核物理落点，并核对同一台账可读；同时读取新 Hub 的实际进程环境、argv 与直接子进程，要求模式确为 external 且 Hub 下没有 connector，再要求外部 unit 稳定在 active/running、实际 connector argv/HOME/release 与目标一致。配置、设备在线和 MainPID 分开存在都不能替代这组运行时证据。设备名用来预期显示，不替代 ID 校验。
- 新建或撤销的身份不走存量切换：运维用现有「设置 → 执行机」签发一次性码做有意识的首次配对；撤销后不自动删除设备文件或新建 ID，替换须按显式恢复流程决定如何处理旧 ID 的在途动作。无可用身份、启动失败、协议不匹配、启动超出有限重试或试运行超时都由部署入口报明确失败（分开说明缺身份、离线、版本不符），systemd 限频，靠 unit 状态和 journal 诊断，不声称保留内置 supervisor 的 healing high。运行期掉线保留 Hub 正常掉线提示，已知同机 ID 指向外部 unit 的排障方法；外部模式不显示 supervisor 会自动重启的提示，不得回退到 Hub 本地执行。
- 现有 `deploy/ecs/deploy.sh:144–152` 仅覆盖标准单元+HTTP 探活，不能用于隔离灰度或把 `/api/ping` 视为部署成功。此次将**两份灰度 unit 入库**（`deploy/ecs/gray/otter-buddy-gray.service`、`deploy/ecs/gray/otter-buddy-gray-connector.service`），作为隔离灰度部署唯一的持久 unit 真相源，机上安装副本不手改。不读取并复制机上 unit 作为发布资产；首次迁移由部署操作者只读核对有效 unit/drop-in 与入库版本，把差异、解释和去向（仓内 unit 或批准保留的环境文件）记在切换记录里，未解释的差异中止。凭据和主机专属环境文件留在机上。灰度切换入口只接收**同一部署批次的已构建产物**，核对产物摘要和两个 `ExecStart`（含实际 Hub/connector 脚本路径）解析到同一代码根，安装两份入库 unit 并按顺序切换。灰度现网已有版本化代码目录，标准 `deploy.sh` 是原地替换（`:94–108`）；本修复不新增构建/传输管线、版本目录管理或 symlink 发布机制；运维操作者在 Hub 可用、期望 ID 在线、两 PID 属于不同资源组、预算与普通工作区动作都通过后才宣布成功。任何一步偏差停止切换，由审批过的回滚恢复旧模式，不让半部署被当成全就绪。标准 1280 MiB 路径继续受管、不自动启用外部模式。

实现入口为 `deploy/ecs/gray/switch-executor-isolation.sh`：未带 `--apply` 时只读检查并渲染核对；`--apply` 另行显式传入。入口要求非空迁移记录，并拒绝任何仍生效的持久或 `/run` drop-in（含符号链接），防止旧 release、模式或限额覆盖新模板；脚本不擅自删除这些覆盖。迁移记录由操作者写明差异解释、处理去向和回滚，仓内 unit 安装后不再手改。`release-preflight.mjs` 绑定完整 `dist` 代码树及 `package.json`、`package-lock.json` 的相对路径与内容摘要，并以只读方式核对设备 ID/名称、凭据归属、属主、HOME、`dataDir`、Hub 数据库和 connector 台账；秘密只比较不输出。覆盖 unit 前把机内原文件与 SHA-256 清单保存到 root-only 备份目录，成功输出给出回滚取证路径。操作与回滚见本文「灰度 Hub / 同机执行器资源隔离」节。

## 取舍

- 保留原进程组只加内存：现场短暂通过后复发，不能覆盖反复的内存峰值；也不改变 Hub 与任务共享硬限的结构。
- 全禁后台／按脚本名拦截：会改变合法任务语义，重前台任务仍可争用，不覆盖根因。
- 每个任务新增动态 scope 及特权授权：可增加单任务限额，但要引入生命周期与特权面；本事故的目标是 Hub 不跟整个执行面共用预算，现有 standalone connector + OS 资源隔离即可覆盖。单任务公平性不是这次承诺。
- 迁到别的机器：物理隔离更强，但会改变云端工作区与设备安排。确有 OOM、CPU 或磁盘影响超出同机预算才评估外迁，不在本方案暗自增加设备或费用。

### 机制预算与准入

实现 commit 声明 `mechanism-addition`（特性 frontmatter 的 `fix` 仍表示交付意图）。只加既有 standalone 的托管选择，不自建调度：在应用启动层严格解析唯一部署枚举 `OTTER_HUB_CONNECTOR_MODE=managed|external`，仅未设等价于 `managed`；坏值和显式空值在监听前拒绝。部署入口除核对加载后的 unit 外，还读取重启后 Hub 的 `/proc/<pid>/environ` 确认实际值为 `external`；即使 `EnvironmentFile` 覆盖模板或变量键写错，也过不了发布门。

①受益者是同时用云端网页和计算任务的搭档。②缺少独立限额可拖住网页；误切只会导致同机执行离线，不应影响网页与远端已注册设备。③systemd 管进程树；操作者只在发布门的 HTTP、设备 ID、资源组与有效预算证据齐备后确认成功，失败则停在可诊断、可回滚的步骤。④当执行全部迁出 Hub 主机时可退役同机 unit。准入三问：产品与任务落点决策者不变；组边界、身份/路径和显式模式可机械校验，容量与窗口仍由人看；可从 PID、cgroup 和时延直接下钻，不需猜测内存去了哪里。

## 实现落点与当前证据

- `src/frameworks/execution/hub-connector-mode.ts` 在装配副作用前严格解析唯一部署枚举；`src/app.ts` 仅在外部模式跳过本机 supervisor start/stop，WSS 网关、机器池、恢复监听与默认受管路径保留。外部掉线提示改指外部 unit，不再承诺 supervisor 自动重启。
- 两份灰度 unit 模板与 `release-preflight.mjs`、`switch-executor-isolation.sh` 落在 `deploy/ecs/gray/`。入口不构建、不传输、不装依赖，不引入第二套发布系统。首次 managed→external 与后续 external→external 同批升级共用同一入口；后者允许当前进程仍在旧 release，但目标产物和两份新 unit 必须同批。
- 自动回归覆盖未设/显式模式、空值与未知值启动前拒绝、外部模式网页和注册网关可用但不创建受管 HOME、release 摘要/身份/属主/台账/在线预检，以及 unit 资源预算和脚本静态契约。完整 `npm test`：606 个文件通过、1 个跳过，7835 条通过、13 条跳过；`npm run build`、全量 `npm run lint`、`npx tsc --noEmit`、`lint:intent`、`lint:capability`、`lint:docs` 通过（存量警告保持上限内）。
- Linux 常规集成（Ubuntu 24.04、systemd 255.4、cgroup v2，**非独立 VM**）已真实完成 managed 首启、`CHECK_OK`、`SWITCH_OK`、执行组 high/OOM 时 Hub 连续探活、执行 unit 停止/恢复、Hub 重启独立性、受管回滚，以及 external→external 不同摘要 release 的同批双 unit 升级。代码审视 r1 修复后又完成运行时身份正反向复验；关键原始输出与 OOM 内核摘录已收入下文「版本化集成回执」，不再只依赖对话工作区。完整过程记录仍在 `data/workspaces/6af46649-f93f-4c5b-a6d2-245a4ed33e9f/`（辅助材料，不作为唯一证据载体）。集成容器与临时镜像已清理。
- 独立 OrbStack VM 创建超时且 CLI 后续无响应；未为排障重启带其他活跃任务的 OrbStack。**独立 VM、1.8 GiB 联合预算、CoLink 与公网验收仍未完成，不能呈线上切换。**

### 版本化集成回执

以下摘录随本特性文档进入 PR 与 git 历史，工作区归档后仍可复验。常规 high/OOM 回执来自初次集成；运行时身份、备份与完整 `dist` 摘要回执来自 2026-12-15 23:08–23:29 的 r1 修复容器（Ubuntu 24.04、systemd 255.4、bash 5.2.21、Node 24.14.1）。两者均为**非 VM**。

正常 managed→external、备份回滚后再次切换及 external→external 均成功。首次输出：

```text
UNIT_BACKUP_DIR=/var/lib/otter-buddy-gray/executor-isolation-backup.afUqen
SWITCH_OK: 运行中 Hub 确为 external 且无 connector 子进程；外部 unit active/running，目标 release 的 connector 进程与同一设备在线；独立 cgroup 和有效限额已核对。旧 unit 备份：/var/lib/otter-buddy-gray/executor-isolation-backup.afUqen
```

备份与原 managed unit 经 `cmp` 完全相同，`sha256sum -c SHA256SUMS` 为 `OK`；最终 `HUB_CONNECTOR_CHILD_COUNT=0`、`ACTUAL_HUB_MODE=external`、`CONNECTOR_STATE=active/running`、`CONNECTOR_TASKS=128`。完整 `dist` 与 package 清单的集成摘要为 `f3fd363e156ce38a9b9545ec3003566153d5a6a47f7db226118e3f2c8afa8aac`。

故意让 `/etc/otter-buddy-gray.env` 写入 `OTTER_HUB_CONNECTOR_MODE=managed`、与模板 external 冲突后，运行中进程实测确为 managed，脚本退出 1，原文为：

```text
PREFLIGHT_FAILED: 运行中 Hub 实际模式不是 external；EnvironmentFile 可能覆盖了模板
SWITCH_INCOMPLETE: 已进入安装/重启阶段但未满足全部就绪判据；不要把它当作切换成功。按迁移记录执行批准的回滚。
```

该负向日志的 `^SWITCH_OK:` 计数为 0，且没有旧 EXIT trap 的 `return` stderr 噪声。随后按备份恢复 managed 并重新完成切换，未把半部署当成功。

既有执行组硬限 OOM 原始 journal 的关键行（容器 ID 与 PID 仅为一次性 fixture）：

```text
memory: usage 393216kB, limit 393216kB, failcnt 25
oom-kill:constraint=CONSTRAINT_MEMCG,...,oom_memcg=.../system.slice/otter-buddy-gray-connector.service,task_memcg=.../system.slice/otter-buddy-gray-connector.service,task=python3,...
Memory cgroup out of memory: Killed process 1593734 (python3) ...
```

同期 Hub `memory.events.high=0`、`oom=0`；执行组 high 时 60/60 次探活全为 HTTP 200 且 <1 秒，memcg OOM 后 45/45 次探活仍全为 HTTP 200 且 <1 秒，Hub PID 不变。完整 journal 与过程记录为对话辅助材料；以上关键证据不依赖该目录存续。

最简检查：复用既有 standalone connector、统一注册协议与 systemd，没有新增任务调度、动态 scope、发布管线或依赖。严格枚举和预检是保持既有身份/工作区及防静默回退所需的最小新增面；后台后代收尾不在本特性内。负面向：外部模式明确放弃自动配对、撤销自愈和 supervisor 自动重启提示，由显式运维与 systemd 接管；没有绕过实例锁、身份检查或台账检查，既有 managed 默认不变。旧 drop-in 必须经迁移记录处理，不提供静默兼容桥。

## 验收、上线与回滚

| 场景 | 操作 | 预期结果 |
| --- | --- | --- |
| 既有安装 | 默认部署启动、执行一次普通工作区读写 | 现有受管 connector 仍注册，工作区落点相同 |
| 外部模式与故障 | 在隔离 Linux 外部模式启动，分别验证缺身份、撤销、错误配置、两个 unit 版本不一致 | 网页先可用；无内置 connector；发布门报具体失败，不创建陌生 ID，不把 200 当全就绪 |
| 资源组隔离 | 使用有 systemd 和 cgroup v2 的隔离 Linux；`systemctl show` 核对有效限额，`/proc/<pid>/cgroup` 核对边界；用良性、独立的任务夹具验证执行 quota | 执行组 `memory.events` 命中 soft/hard 边界，Hub high/oom 不增；公网等效入口 60 秒每秒 `/api/ping` 均 200且 <1 秒；同时记录宿主 128 MiB 留量、换入换出、宿主 OOM 和 CoLink 探活 |
| 生命周期 | 启停执行 unit、在执行组本地触发 OOM 的隔离场景；再验证恢复上线 | Hub PID 不变、200 不断；执行组 stop 无残留，OOM/离线时不错误宣告执行就绪，恢复后期望 ID 上线 |
| 存量兼容 | 同一 deployment 的切换与回滚分别比对设备 ID、工作区标记和动作台账；用一个独立远程设备完成普通动作 | 同一身份、同一物理工作区、同一台账，Hub 默认用法和远端设备不回归；删改任一预检输入必须中止 |

验收环境先选隔离的 Linux VM（有真实 systemd 255 或兼容版本、cgroup v2，给 VM 约 2 核/1.8 GiB 测灰度预算）；普通 OrbStack Docker 只能跑常规集成测试，不能代签 systemd 实机验收。目前 VM/压力验收**未执行**，后续没有回执则不得呈线上切换。线上变更需另行批准，先核实无关键在途任务，再协调重启一次 Hub 并切换执行服务。回滚先停新执行 unit，再恢复旧 release 与旧受管模式，验证旧 ID 在线与网页 200；不删除身份、工作区或数据库。

---

# 灰度 Hub / 同机执行器资源隔离

本目录是灰度两份持久 systemd unit 的唯一仓内真相源。它只处理**同一批已构建、已部署 release** 的预检与托管方式切换，不替代 `deploy/ecs/deploy.sh` 的构建、传输或依赖安装，也不适用于标准 `otter-buddy.service` 的 1280 MiB 受管部署。

## 固定拓扑

- Hub：`otter-buddy-gray.service`，`127.0.0.1:13100`，440/650/320 MiB（MemoryHigh/MemoryMax/MemorySwapMax）、一核、128 tasks。
- 执行器：`otter-buddy-gray-connector.service`，320/384/0 MiB、50% 一核、128 tasks（与受管旧值相同）。
- 两者使用同一 Unix 用户 `ottergray`、同一 release 代码根；执行器不读取 Hub 的 `EnvironmentFile`，不启用 `--managed`。
- 执行器 HOME 使用物理绝对路径 `/var/lib/otter-buddy-gray/data/hub-connector-home`；当前受管进程若使用 `<release>/data/hub-connector-home`，入口用 `realpath` 强制核对两者是同一物理身份目录；`--workspace-root` 传 `/var/lib/otter-buddy-gray/data`，实际工作区仍是其下 `workspaces/<conversationId>`，不是多套一层 `workspaces`。
- 执行器与 Hub 的 stop/restart 不互相级联。正常工具命令返回后，既有后台作业语义不变；执行 unit 停止或部署重启时不承诺保活。

## 切换前

1. 线上变更必须另行批准，并先取得独立 Linux VM 的 systemd/cgroup 验收回执。不要把 `/api/ping` 200 当成执行身份或资源隔离已就绪。
2. 操作者只读核对当前有效 unit 与所有 drop-in。把差异、每项解释、处理去向和回滚写入迁移记录；仓内 unit 成为唯一持久真相源，机上副本不再手改。入口会拒绝仍生效的持久或 `/run` drop-in，不擅自删除。
3. 确认同一批 release 的摘要。摘要递归绑定完整 `dist` 树及 `package.json`、`package-lock.json` 的相对路径与内容，入口薄壳相同而被导入模块不同也会得到不同摘要。应在受信构建批次上计算并记录：

   ```bash
   /opt/node24/bin/node deploy/ecs/gray/release-preflight.mjs \
     --release-root /opt/otter-buddy-gray/releases/<40位commit> --print-digest
   ```

   `--expected-digest` 必须来自这条受信记录。只在未核对的切换目标上重算并同时作为“期望值”，不能证明它属于预期构建批次。
4. 预检会直接读取既有 `device.json`、Hub 设备表和 connector 动作台账，核对设备 ID、设备名、凭据归属、文件属主、HOME、`dataDir` 与 release。不会输出 pairToken，不会自动配对、撤销或更换身份。

## 只读检查

从待切换 release 根执行，参数仅为示例占位：

```bash
sudo bash deploy/ecs/gray/switch-executor-isolation.sh \
  --release-root /opt/otter-buddy-gray/releases/<40位commit> \
  --expected-digest <受信构建批次sha256> \
  --expected-device-id <既有设备ID> \
  --expected-device-name hub-<hostname> \
  --migration-record <已填写的迁移记录>
```

未带 `--apply` 时不安装 unit、不重启服务。入口仍要求 root，因为它要读取现有 Hub/connector 进程环境、argv 和真实身份文件。成功输出是 `CHECK_OK`，同时给出非敏感 JSON（release、摘要、设备 ID、HOME、工作区、数据库和台账路径）。

## 显式切换

复核只读输出后，在同一命令末尾加 `--apply`：

- 首次 managed→external 迁移要求当前 Hub/connector 与目标 release 同批；已经是 external 的日常升级允许当前进程仍在旧 release，但目标产物、身份与两份新 unit 必须同批。两种路径都先把机内原 unit 和 SHA-256 清单保存到 `/var/lib/otter-buddy-gray/executor-isolation-backup.XXXXXX`（0700，root-only），再安装渲染后的两份 unit，`daemon-reload`，核对 Hub 的有效 `ExecStart` 和 `OTTER_HUB_CONNECTOR_MODE=external`。成功输出给出实际备份目录；回滚按该目录原文恢复并核对摘要，不靠手抄重建。
- 先重启 Hub 并验证 `/api/ping`，随后读取新 Hub 的实际环境、argv、cwd 和直接子进程：实际模式必须是 external，目标 release/配置必须一致，Hub 下不得再有 connector。`EnvironmentFile` 把模式覆盖回 managed 时明确失败，不允许在线设备掩盖零隔离。首次迁移再确认旧受管 connector 已退出、实例锁不存在或锁 PID 已死；锁指向存活/不可核实 PID 时停止，不手动删锁。外部日常升级的旧 connector 由后续 `systemctl restart` 整组替换，不经过 managed 锁等待。
- 启动执行器，等待 external unit 稳定在 active/running 且 MainPID 有效，再核对同一设备 ID 在线、台账可读、实际 connector argv/HOME/cwd/release、两个 PID 的 cgroup 和有效资源限额。等待中和最终输出前都检查 unit 状态，重启循环不能只靠采样到一次在线通过。
- 最终 `SWITCH_OK` 才表示上述运行时身份、独立 cgroup 和资源限额判据全部满足，并给出旧 unit 备份目录。进入安装/重启后任何失败都会输出 `SWITCH_INCOMPLETE`；这不是成功，也不声称已自动回滚。

新建或撤销身份不走过存量切换。首次配对由运维在「设置 → 执行机」显式签发一次性码；外部模式不会自动签发或替换身份。

### 切换后的计划内事件与启动限频恢复

- Hub 重启会主动关闭既有 connector WebSocket，因此切换和回滚各可能留下一条 high 级「本机 connector 会话下线」事件。先按事件时间、切换记录与 unit journal 核对它确属本次计划内重启；同一 ID 已恢复在线且探活正常后，在 healing 台账以 `config_changed` 收尾并注明「计划内 external 切换/回滚」，不要把它留作未处置故障。若同一事件反复出现、设备仍离线或探活异常，则按真实故障处理，不能借计划内名义静默。
- connector 在 60 秒内连续启动失败 5 次会进入 failed，systemd 不再自动重启。先修复 journal 指示的身份、凭据、端口或 release 根因，再由已授权操作者执行 `systemctl reset-failed otter-buddy-gray-connector.service && systemctl restart otter-buddy-gray-connector.service`。恢复判据不是命令返回 0，而是 unit 为 active/running、`release-preflight.mjs --require-online` 核对同一 ID 在线且台账可读、Hub `/api/ping` 为 200；不得用删除身份或实例锁代替恢复。

## 独立 Linux VM 验收门

必须使用真实 systemd 与 cgroup v2 的隔离 Linux VM（建议约 2 核/1.8 GiB），不能用普通 Docker 进程代签。至少留回执：

1. `systemctl show` 的两组有效限额、`/proc/<pid>/cgroup` 的 Hub/connector 边界，以及同一设备 ID/工作区/台账。
2. 良性、有硬顶和最长时间的任务夹具让执行组触及 `memory.high`/`memory.max`；连续 60 秒每秒请求公网等效 `/api/ping`，全部 200 且小于 1 秒。Hub 的 high/oom 不增长，执行组的计数允许增长。
3. 同时记录宿主 `MemAvailable ≥128 MiB`、`vmstat` 无持续 si/so、无全局 OOM，CoLink 探活正常。若联合预算不成立，不启用同机配置。
4. 停止执行 unit 后组内无残留；组内 OOM/离线时 Hub PID 与探活不变，执行故障不被宣告为就绪；恢复后同一 ID 上线。
5. 另用一个独立远程设备做普通动作，证明外部模式没有破坏其他注册设备。

## 回滚

按迁移记录中预先批准的旧 drop-in、release 与本次成功输出给出的 `UNIT_BACKUP_DIR` 回滚：先停并禁用新执行 unit，用备份目录中的旧 Hub unit 原文恢复并按 `SHA256SUMS` 核对，恢复经批准的旧 drop-in（不含 `OTTER_HUB_CONNECTOR_MODE=external`），`daemon-reload` 后重启 Hub，让受管 supervisor 重新拉起同一 HOME 的 connector。核对同一设备 ID、工作区无敏感标记、动作台账与网页 200。不要删除身份、工作区或数据库，也不要把 `systemctl restart` 单独当作完整回滚。
