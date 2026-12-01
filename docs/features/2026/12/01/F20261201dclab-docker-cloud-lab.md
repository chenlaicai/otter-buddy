---
id: F20261201dclab
title: "本机 Docker 模拟云端验证（connector 端云链路演练）"
summary: "Docker 容器（Linux，ECS 同构形态：OTTER_EMBEDDING=off + systemd 同款入口 + init 进程）跑中枢，Mac 作为设备执行机接入，六项验证清单；容器形态五处真实差异被这层验证暴露并环境层修复（PID-1 语义、loopback 绑定、onnxruntime 302、bind mount SQLite 语义损坏、buildx 缺失）。六项清单全部通过（2026-12-01：V1 搭档亲手、V3/V4/V5/V6 agent 代验——搭档授权「你自己去操作」）。"
change_type: feature
capability_test: "n/a: 部署验证基建（Dockerfile/compose/脚本），无生产代码改动；由六项真实链路验证覆盖"
created_in_conversation: 6af46649-f93f-4c5b-a6d2-245a4ed33e9f
created_at: 2026-11-27T09:00:00+08:00
tags: [docker, cloud-simulation, connector, verification]
modules: [deployment, connector, execution]

intent:
  problem: "端云机制在本机 macOS 形态（alpha 实例）已打通，但真实 ECS 是 Linux 形态——切换前缺少一层能暴露 Linux/容器特有问题（原生模块、进程语义、文件系统行为）的模拟环境。"
  expected_effect: "容器中枢（ECS 同构形态）+ Mac connector 完成六项链路验证，容器形态差异被显式发现并修复或记录，为真实 ECS 切换提供同构预演证据。"
  verify_by:
    type: behavior_check
    evidence:
      - "容器 hub /api/ping 探活 + V2 配对上线（devices/online_sessions 落库）"
      - "V6 SIGKILL→亚秒判离线→重启 sweep→重连（同时是 #2015/#2012 修复的真实场景验收）"
      - "容器形态差异五处逐项实录（本档「容器形态差异」节）"
---

# 本机 Docker 模拟云端验证方案与实施

## 背景

搭档原话（意图锚，2026-11-26）：「真实ecs切换留到最后，先把所有的问题、待完善待优化功能全都做好！然后你本地下载docker来模拟云端环境、然后执行机就是当前系统来验证！」

搭档拍板（2026-12-01）：按推荐开工——Docker Desktop + glm-flash + 搭档亲手过 V1/V3。

**为什么 Docker 而不是又一个 alpha 实例**：alpha 是 macOS 原生进程，验证的是中枢逻辑；Docker 容器是 Linux 形态，与将来 ECS 运行形态同构，能在切换前暴露「Linux/容器特有问题」。本档「容器形态差异」节就是这层价值的第一批实证。

## 复用资产

| 资产 | 复用方式 |
|---|---|
| ECS 部署底座（F20261118cldep） | 容器入口命令与 config 结构对齐 systemd 形态；`/api/ping` public 探活 |
| OTTER_EMBEDDING=off 先例 | 容器同款开关（检索降级 FTS-only），onnxruntime 二进制不装 |
| connector 产物 | Mac 侧用 main 已合入 dist（含 #2015/#2012 加固） |
| 单实例锁 | 容器内锁自洽（dbPath 派生回环端口段） |

## 目标与非目标

- T1 容器中枢起服探活 ✅（`{"ok":true,"pid":6,"uptimeSec":11}`）
- T2 Mac connector 接入并在线 ✅（V2）
- T3 六项清单 ✅ 全过（V1 搭档亲手；V2/V3/V4/V5/V6 agent 代验——U3 范围变化：搭档 2026-12-01 授权「你自己去操作」，亲手范围收窄到 V1）
- T4 与生产 hub/alpha 零接触 + 一键清场 ✅（`lab-down.sh`）
- 非目标：数据迁移、TLS/nginx、动真实 ECS、改生产代码、中枢主服务切换。

## 交付物

| 文件 | 说明 |
|---|---|
| `deploy/docker/Dockerfile` | node:24-bookworm-slim + 编译工具链；容器内全量 `npm ci`（postinstall patch-package 自动应用 pi-durable onSpawn 补丁；onnxruntime install script 因 302 坑 --ignore-scripts 跳过，见下）；COPY 本机 build 的 dist/ web/dist/（平台无关 JS） |
| `deploy/docker/compose.yaml` | `127.0.0.1:13200:3000`（宿主侧 loopback 绑定）；`init: true`（PID-1 修复）；数据卷 named volume `dclab-data`；config 只读 bind mount |
| `deploy/docker/lab-up.sh` | 本机 build（tsc+web）→ 生成隔离 config → docker build → compose up → /api/ping 探活轮询 → 打印口令与配对入口；LAB_DIR/DOCKER_BIN 不依赖 $HOME（git 推断主仓根取 /Users/<user>）；口令幂等——既有 config 沿用其口令不轮换（避免二次拉起打印口令与容器生效口令不一致） |
| `deploy/docker/lab-down.sh` | compose down -v（export LAB_DIR/LAB_PORT 注入插值）+ 残容器自检（残留则保留 Lab 目录非零退出）+ rm 防呆（仅默认路径 ~/otter-docker-lab 自动删除），零残留 |
| `deploy/docker/gen-lab-config.mjs` | 主仓 config 结构化改写（host=0.0.0.0/端口 3000/DB=/data/otter-buddy.db/随机口令），llm 段原样保留（key 只落 Lab 目录不进 git） |
| `.dockerignore` | context 瘦身（node_modules/data/models/dist 白名单式反向排除——dist 与 web/dist 明确不排除，它们要进镜像） |

## 设计取舍

| 取舍 | 决策 | 被否替代 | 理由 |
|---|---|---|---|
| 原生依赖 | 容器内 npm ci（全量含 devDeps） | 挂载宿主 node_modules | darwin 二进制在 linux 不可加载；全量因 postinstall patch-package 在 devDeps，--omit=dev 会让 postinstall 失败 |
| onnxruntime | --ignore-scripts 跳过 install script，不装二进制 | 让它下载成功 | HTTP 302（F20261119dploy 同款坑）；EMBEDDING=off 下 hub 不加载它——ECS 线上同款形态；better-sqlite3 与 patch 显式补跑 |
| 数据卷 | named volume | bind mount | **virtiofs 文件锁语义损坏实证**：宿主进程开合 DB 使容器内 hub 持有 deleted inode、写入进幽灵文件（见形态差异④）；named volume 是 VM 内原生文件系统 |
| 容器 PID 1 | `init: true` | 改 connector ppid watch 代码 | 环境层修复不动生产代码（验证边界）；PID-1 语义差异是容器形态固有，ECS systemd 下不存在 |
| compose build | `docker build` 预构建 + compose 只 run | compose build | OrbStack 独立 docker-compose 无 buildx 插件；Docker Desktop cli-plugins 需 sudo |
| 交互输出 | hub 容器日志（JSON）落 `docker logs` | 额外日志卷 | 六项验证证据走 hub DB 与 connector 文件日志，容器日志仅排障 |

### 机制识别检查点

两层如实声明：①生产运行时零改动——无新配置字段/状态生命周期/定时任务/信号/持久化 schema/决策分支/跨模块路径；②deploy 面新增可运行验证基建组件（Dockerfile/compose/脚本五件）——commit 声明取 `mechanism-addition` 覆盖其新增属性。机制预算四问简答：①谁需要它——端云验证的执行獭与拍板切换的搭档；②失败后果——验证结论失真（比真实切换时才发现便宜两个量级）；③后续机制——容器镜像随 main 演进需重 build（lab-up 已内建）；④退役条件——真实 ECS 切换完成后，本 lab 若无二次演练需求即退役（compose down + 删目录）。

## 容器形态差异（本层验证的核心产出）

| # | 差异 | 现象 | 修复 | 层次 |
|---|---|---|---|---|
| ① | 容器 PID 1 语义 | hub 为 PID 1 时，其 spawn 的 connector `--managed` ppid watch 把 ppid===1 误判「父死被收养」→ 500ms 自退循环（machine pool degraded 连续失败） | compose `init: true` | 环境层（生产代码零改动） |
| ② | 容器 loopback 不可达 | hub 绑容器内 127.0.0.1，宿主端口映射 empty reply | config host=0.0.0.0 + 宿主侧 127.0.0.1 绑定兜安全 | 配置层 |
| ③ | onnxruntime 302 | install script 下载 build list 失败（F20261119dploy 同款） | --ignore-scripts + 显式补 better-sqlite3/patch | 构建层 |
| ④ | bind mount SQLite 语义损坏 | 宿主进程开合 DB → 容器内 hub 持有 deleted inode → 写入进幽灵文件（配对写入库但查询不可见，日志与 DB 视图矛盾） | named volume + 对账走 docker exec | 架构约束层——**真实 ECS 切换时的对应风险：ECS 本机磁盘无此问题，但任何 NAS/网络挂载同型** |
| ⑤ | buildx 插件面 | OrbStack 独立 docker-compose 无 buildx；Desktop cli-plugins 需 sudo | docker build 预构建解耦 | 工具层 |
| ⑥ | 镜像缺 prompt 资产 `.pi/SYSTEM.md` | 「内部 invoke 将在 model submit 前失败」（hub 自述）——LLM 调用前静默失败，invoke 全部 failed | `COPY .pi/`（456K） | 镜像资产完整性 |
| ⑦ | 镜像缺 data/durable-sessions 目录 | durable session SQLITE_CANTOPEN（日志「Durable session opened」后即 failed 无栈） | `RUN mkdir -p data/{durable-sessions,hub-connector-home,logs}` | 镜像资产完整性 |
| ⑧ | llm.default 沿用主仓（kimi——配额耗尽史） | invoke 首轮即失败（102ms，tool_call=0） | gen-lab-config `llm.default=LAB_MODEL` 覆写（默认 glm-flash，U2 拍板） | 配置层 |

另：执行机 bash 环境 HOME 为相对路径（`data/hub-connector-home`），脚本默认值改从 git 推断主仓根取 `/Users/<user>`——脚本鲁棒性教训（不依赖 $HOME）。

## 影响范围

- 新增 `deploy/docker/` 五件 + `.dockerignore`；不影响既有 `deploy/ecs/`。
- 运行时零改动；本机资源：容器运行时常驻（验证间隙可退出）。
- 残余风险：容器为「接近 ECS 的模拟」——内存上限、systemd 守护、公网 TLS 面差异仍留到真实切换阶段；已在「容器形态差异」逐项披露。

## 机械验收（六项清单，全部完成 2026-12-01）

| # | 项 | 状态 | 证据 |
|---|---|---|---|
| V1 | Web 登录 | ✅ | 搭档亲手过（11:28「v1搞定了」）；API 层旁证：POST /api/auth/login 200 + session cookie（owner.admin） |
| V2 | 配对 | ✅ | connector-09b2509d/dclab-mac 落库 + online v2；心跳三拍刷新（`dclab-verification-evidence.json`） |
| V3 | 对话选机 | ✅ | /api/execution-machines 池 dclab-mac online=true；对话显式请求 → 容器大獭动作路由到 connector-09b2509d（hub 台账 device 字段实证；agent 代验，搭档授权「你自己去操作」） |
| V4 | 远程动作 | ✅ | 对话驱动（glm-flash 真实 LLM 轮，invoke completed tool_call_count=3）→ shell.exec 在 dclab-mac 执行 → device-workspace/v4.txt=`dclab-v4-ok`；hub 台账 shell.exec succeeded（03:46:05.181） |
| V5 | central 台账对账 | ✅ | hub remote_action_requests（succeeded, 03:46:05.181）↔ connector execution_actions（succeeded, 03:46:05.182）——状态一致、1ms 差、无孤儿无缺行 |
| V6 | 崩溃离线恢复 | ✅ | SIGKILL→亚秒 offline（02:56:50.825Z）→重启 sweep→新会话 v2；**同时是 #2015/#2012 修复真实场景验收** |

**对话链注**：首个成功 invoke 前经历 ⑧→⑥→⑦ 三层镜像资产修复（各自 invoke failed 为证）；成功轮中 dclab-mac 短暂 WS 重连窗口触发一次 fail-closed 拒绝（容器大獭如实报告「离线不换机代跑」）——fail-closed 语义在真实链路中正确工作，恢复后重试成功。

## Rollback

Revert 本提交（新增文件全删除即可）+ `bash deploy/docker/lab-down.sh` 清场 + 删除 OrbStack（可选）。生产 hub/connector/alpha/ECS 均不受影响（全程隔离验证）。

## Verification

- 验证证据：工作区 `dclab-verification-evidence.json`（V2/V6 时间线 + 形态差异五处实录）。
- 本类 PR 非典型 bugfix（部署基建新增）：无「修复前失败」对照——失败形态即「容器形态差异」五处（每处附现象与修复后证据）。
- CI：PR 建立后由 CI 跑（anchor/evidence/tests/claim/closure 闸 + 四项 job），run 编号待补。
