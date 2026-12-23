---
task_name: docker-hygiene
---

# Docker 卫生清扫（每周日 04:11 独立执行面）

定位：主机 Docker 卫生的周频自动清扫——磁盘治本三件套 M1 的落点纠正版：搭档裁定 launchd 主机常驻注册属污染本机，改由海獭定时任务承载，随系统安装走、任务列表可见可管。删除规则唯一真相源：scripts/host/docker-hygiene-sweep.mjs。与 daily-health-check 磁盘卫生观测段（每日只读探针）互补——观测段看存活，本任务做清扫。

## 流程

1. **执行清扫**：`node <主仓>/scripts/host/docker-hygiene-sweep.mjs --log-dir <主仓>/data/evidence/docker-hygiene`（日志与 sightings 落海獭数据域，不写主机 home）
2. **结果读取**：最新日志 JSON 行（volumes/containers/candidates/img/df/totalImages）
3. **报告行（固定）**：`docker 卫生: 卷 X ｜ 容器 Y ｜ 候选 Z ｜ 镜像 nGiB ｜ df <n>GiB ｜ log <路径>`
4. **失败处置**（脚本失败统一 exit 1，按输出语义区分，勿只看退出码）：stderr 含「docker daemon 不可达」→ 报告「docker 不在线，本轮跳过」，不算任务失败；其余任何非零输出（含参数错误、未捕获异常）→ 原样呈报失败输出，不得归入「跳过」静默吞掉

约束：物理删除仅限脚本白名单语义——匿名 64hex 卷须 sightings 连续观测 ≥7 天、已退出容器以 FinishedAt ≥7 天判定；命名卷、运行中容器、镜像、构建缓存四类永不在本任务处置范围。清扫动作之外零副作用。
