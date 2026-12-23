---
task_name: 每日对话健康检查
budget_bytes: 12800
---

回顾昨日对话，按情绪/系统/獭行为拆 issue（label: daily-review）；自己干或派小獭。没信号不报；只查本系统，memory 先核实归属。

> `<主仓>`=獭主仓绝对路径（cwd=对话工作区，R4.5）。
> **证据落点**：证据/导出文件一律落 `<主仓>/data/evidence/`（持久、gitignored、issue 可锚）；禁落 /tmp、对话工作区、主仓他处。
## 必须检查的数据源（先跑完再分析）
**直查系统库**：`node scripts/query-system-db.mjs "<SELECT>"`（服务自报路径、只读、不建空文件）；关键数字双源验证，单源标「未交叉验证」。

1. **对话历史**：跨对话 search_memory + get_related（按范围过滤）
2. **GitHub issues / PRs**：`gh issue list` / `gh pr list --state all --limit 50`，筛昨日
3. **self-healing events**：`manage_healing_events(action: query)`。**二维分账**：errorType 分环境/系统 vs 獭能力
4. **memory**：`search_memory`（created_after 昨日）——跨会话/未闭环
5. **RHI 健康信号**：`curl http://localhost:<port>/api/health/overview` 与 `/api/health/signals`——critical 优先
6. **signal_events**：`query_signals(status=pending)` 查悬置信号（跨对话统计同查库入口）
7. **上下文压缩观测**：`grep '"msg":"SDK compaction failed"' <主仓>/data/logs/otter-buddy.log` 按日计数（禁 jq）。≥20 或连续 3 日递增 → bug issue（关联 messageId/otterId）；≥3 记观察行，连续 2 日 ≥3 升 issue；shadow 日配对差 ≥3 计异常；无异常写「failed=N，健康」
8. **pending滞留**：`cd <主仓> && node scripts/query-system-db.mjs "SELECT p.id,t.name,p.role,p.triggered_at FROM scheduled_task_pending_items p LEFT JOIN scheduled_tasks t ON t.id=p.task_id WHERE p.status='pending' AND datetime(p.triggered_at)<datetime('now','-24 hours')"`。逐条提醒；超48h升issue附id；无行写「滞留0」

## 等你决定段（必调 list_partner_pending_matters，逐条给动作话术）
调 `list_partner_pending_matters`（跨对话全量）。有事项时逐行渲染：`<短锚+标题> · 已等 N 天 · 需要你：<waitingFor 动作话术>`，按已等天数降序，同一 PR 多条各自独立成行（待办不做 PR 关联机制，搭档 2026-12-23 裁定）。等待 >3 天的 L2 事项额外重发决策卡（importance="high"）：有 mergeTarget.sourceRef 的经它下钻原 speak 重放按钮与 submit 参数；非 PR 事项据 payload 摘要复述决策内容，不伪造按钮。waitingSinceFallback=true 行同口径计算天数。无事项写「等你决定：无」。

## RHI 信号处置段（必调 triage_signal，禁止只列数字）
1. **critical**：`list_rhi_signals(severity=critical)` 全处置
2. **处置**：`bind_issue`（note=依据）/ `dismiss`（note必填）/ `in_progress`；同类 >10 用 `batch_bind`；同 issue 同忽略用 `batch_dismiss+filterIssueNumber`（note含issue/理由），异质逐条
3. **未接**：`list_rhi_signals(triageStatus=null)` 全归口；同模块同类 warning ≥5 按 critical，零散汇总
4. **自检**：critical N=开M+并入K+dismiss D，不等则补查遗漏
5. **关单遗留**：`list_rhi_signals(triageStatus=triaged, closedIssueOnly=true)`；日报列数量/issue/ID，人工转绑或dismiss，不自动改状态；0写「关单遗留：0」

## 产物清单对账段（类型×终态矩阵的 L2 机械兜底）
**范围**：近 7 天活跃对话逐个 `list_artifacts(status: active)`。
1. **机械可判 → 归档**：
   - **pr 类**：解析 PR 号 → `gh pr view <N> --json state` 为 MERGED/CLOSED → archived；解析不出跳过不判
   - **worktree 类**：url 路径不存在 / PR 已合入 → archived；**branch 类**：PR 已合入 → archived
   - **「合入事实」类 fact**：title 含「合入」且 PR 已合入 → archived
   - **入口**：当前对话走 `update_artifact_status`，其他对话走 `archive_artifact_for_reconciliation`（evidence=机器证据）。
2. **纪律类**：file/fact/url 类单对话 > 10 → 日报清单提醒大獭归档
3. **报告**（产出表固定行）：`产物对账: 归档 N ｜ 存量 active M ｜ 待人工 K`

## worktree/分支收敛段（判定矩阵真相源：post-merge-cleanup）

`git worktree list --porcelain` + `git branch --format='%(refname:short)'` 全量扫（保护分支除外；勿用 glob 漏形态），逐分支 `gh pr list --head <b> --state all --json number,state --limit 1` 关联 PR，按 post-merge-cleanup 矩阵：已终结+干净→自动清理+产物 archived（硬验证）；dirty 一律不自动删→待裁决；OPEN→跳过；无 PR→两证核验；detached→待裁决注 sha。报告：`worktree 收敛: 自动清 N ｜ OPEN M ｜ 待裁决 K ｜ 登记缺失 L`（逐项列 K）。**待裁决老化升提醒**：待裁决项的 worktree mtime 或关联 PR 合入时间距今 >48h → 日报逐项点名（名称/分支/PR/停滞天数），仍只提醒不处置，决策归搭档。对账：active 产物 url 不在盘→archived；登记缺失计 L。

## 磁盘卫生观测段（只提醒不处置）
1. **工作区尺寸**：`du -d1 -g <主仓>/data/workspaces`（限 120s，超时记未扫完不阻塞）；>2GiB 逐条列对话短 ID+总量+大头目录（du -d2 top3），无超标写无。清理归归属会话/搭档。
2. **清扫存活探针**：读 `<真实用户home>/.otter/host-logs/docker-hygiene-*.log` 最新 JSON 行（脚本日志目录规则：macOS 优先 /Users/$USER，獭 connector HOME 指向 hub-connector-home 需换算），报上次清扫时间+删除量+镜像 GiB；无日志或距今 >10 天→标「疑似未运行」，未安装写「未安装」。
3. **报告行**：`磁盘卫生: 工作区 >2GiB N ｜ 上次清扫 <时间> ｜ 镜像 <n>GiB`

## 观测器信噪比自监控
1. **昨日统计**（日报末尾固定段）：healing resolve X / dismiss Y（dismiss 率 = Y/(X+Y)）；RHI 不处置率 L/(M+K+L)（取昨日闭环自检行）；产搭档物件数；人工 dismiss 按时间差 <30 天分离
2. **趋势**：与近 7 日均值比突增 → 标「信号源可能劣化」
3. **降级触发线**：任一信号源/healing 类型连续两周 dismiss/不处置率 >50% → 日报建议降级/关停/调阈值（含数据锚点）；未达线一行数字

## 锚点真实性抽查
1. 抽昨日 `file:line` 断言 5–10 条（大小獭，不足5全取）；跨对话 `search_memory(message, created_after)` 或只读查库。
2. **异体核对**：查 `otter_sessions.model_alias`，必须不同模型；无异体才标「同模型抽查，置信降级」。
3. **判读**：原仓 `git show <提交>:<文件>`；主线须发言明指且能证当时(UTC)快照，提交时间≠合入时间。非Git查原档；无原证未核。
   - 范围/职责不符归错位；内容不成立归失实。失败附断言原文+实际内容+版本，开P1；同獭 7 日 ≥2 次确认失败升 P0。
   - N＝通过 M＋失败 K＋未核 U、模型对照行。未核不计通过、失败或升档。

## 噪声带对照
对照 `/api/health/trends` 近 7 日值 vs min-max：带内写「带内」不报。比率/均值/日增量口径，累积量报日增量，<7 日「基线不足」。反向指标涨超带=改善不立案（跳幅 >10 分核口径，口径缺陷也能涨）；跌超带按异常。
## 产出前检查清单（硬门禁）
产出前列清单逐项自查，漏一项不许产出（每项注来源；无异常写「无异常」）：```
[ ] 1. 对话历史  [ ] 2. GitHub issues/PRs  [ ] 3. self-healing events  [ ] 4. memory
[ ] 5. RHI 健康信号  [ ] 6. signal_events  [ ] 7. RHI 处置：critical N=M+K+D 已处置
[ ] 8. 锚点抽查：N/M/K/U + 模型对照  [ ] 9. 信噪比：dismiss 率/不处置率/物件数  [ ] 10. 压缩观测：failed 计数
[ ] 11. 产物对账：归档 N ｜ 存量 active M ｜ 待人工 K
[ ] 12. worktree 收敛：自动清 N ｜ 跳过 OPEN M ｜ 待裁决 K
[ ] 13. 循环熔断拦截：门拦截 N（误拦 M/真复犯 K/待判 L）｜ terminate J
[ ] 14. 磁盘卫生：工作区 >2GiB N ｜ 上次清扫 <时间> ｜ 镜像 <n>GiB
```

## 循环熔断拦截观测段（昨日=UTC 日界）
loop_tool_block = 门拦截观测源（b2 残余误伤面唯一数据）：
1. **计数分布**：manage_healing_events(query, errorType=loop_tool_block) 昨日全量——总数/工具 TOP3/otter 数；N=去重事件数（每 execute 每签名 1 条）非拦截次数；0 条写「门拦截：0」
2. **误拦/真复犯**（context+同 invoke 转录）：误拦旁证=拉黑后同 invoke 有 speak/yield 求援或换工具推进；真复犯=跨 execute 反复撞同签名无纠正（execute 内撞门被去重吞掉）
3. **告警**：单日 >20 标红「b2 残余面失控早期信号」，提拉黑上限/TTL/签名区分度议题
4. **处置**：误拦 resolve 附依据；同工具误拦 ≥3 天复发开 issue（标 1399）；真复犯 resolve（防线正常）
5. **全景行**：`门拦截 N（误拦 M/真复犯 K/待判 L）｜ terminate J（circuit_break 事件）`
## 守卫误拦样本固化段（昨日=UTC 日界）
guard_intercept 样本 = 修复-回归循环原料：
1. `cd <主仓> && node scripts/generate-guard-replay.mjs --db <dbPath（查库入口输出的 db 字段）>`；无拦截写「固化：0」
2. 逐条 verdict：`ALLOW`（误拦）/ `BLOCK`（负门）/ `SKIP`（一次性/敏感/不可复现）；误拦旁证 = 后续换写法绕过
3. **非 SKIP 追加** `tests/guard/replay/cases-2026-10-29.ts`（expect 同裁决），跑 `npx vitest run tests/guard/replay/replay.test.ts`；按时间读完整 toolcall
4. 日报「拦截 N → 候选 M → 固化 K / SKIP S」；同 ruleId ≥3 条误拦开 issue

## healing events 消费即处置（分析过的必须本次产出内处置完毕）

- **无需修复**（非 high 的自愈/偶发）：立即 `resolve`，notes 写依据；high 不走此捷径
- **需要修复**：证据入 issue 并 bind。high 修复合入后 resolve；其余证据齐全后 resolve（notes 引用 issue）。已记录≠已修复
- **同族批量归口**：同 ruleId 族 >10 条 → `batch_bind`；修复合入后 `batch_resolve`+`filterBoundIssue=<N>`，异质逐条
- **处置权**：首个任务处置，存疑在 issue 评论；high 不得提前关闭
- **覆盖核实**：query 默认 50 条 + 单 status，逐类排查；处置完重跑，产出「昨日 N → resolved M / open K」

## signal 对账段（獭间信号协议消费方闭环）
`query_signals(status=pending)` 逐项：objection/blocked 超 24h 未裁决 → 提 issue；同小獭单日 ≥3 dismissed 列发起者，连续两日提 issue；抽 2-3 条已裁决核 resolution 有理由且锚点成立，不成立提 issue；query_signals(type=halt) 核「谁停了谁」，无理由 halt 提 issue。无异常写「signal 对账：无异常」。

## issue 产出规范
issue 必含案发现场（证据真实、含锚点）与影响。**立案两问（Issue = 承诺不是收纳箱）**：①能写出可验证完成条件？②有人修有排期位？——答不出其一就不立案（P0 现场与搭档亲报除外）。方案须标「已排查结论」（附证据链）或「排查方向（假设）」（标置信度）；写不出标「暂不修复」。**标签/标题/聚合**：type+priority+daily-review 各一；标题 `[模块] 一句话摘要`；同根因合一条。不完整率 >5% 日报标红
**验证断言/关闭标准必填**：每个 issue body 含「验证断言」段（问题还在判据；可证伪含数据源/检查方式/到期+30天，regression-verify 到期回查）；每个 issue body 含「关闭标准」段（可验证，搭档拍板）断言写不出=问题不清重写；关闭标准写不出=不该存在（并入/转文档）；纯决策/容器型断言段首行标 `暂不验证：<原因>` 回查跳过，全路径适用。
**候选池**：观察/评估类发现不立案，进日报末尾「候选池」段（细则见 9:30 任务）。
## 止损线检查（P0-c）
`node scripts/lint-intent.mjs`：新增 intent 率 <80% → 开 issue（owner=大獭）。用 `node scripts/golden-gate-policy.mjs`：disabled 记未执行，非法报错；均不追 Golden。

enabled 才核 Golden 止损（从未执行／≥5 PR 场景 passed 全 true）及近 24h 已合软代码 PR（`gh pr list --state merged` 按 modules 筛 prompts//.pi/）。止损或缺记录、fail 悬置、pending >72h → 开 issue（owner=大獭）。对照 `golden-results.jsonl` 与 `intent.verify_by.type`：static_only/human_judge 标「豁免：#<PR> (<type>)」；capability_test/golden_replay 应落账，无声明算缺记录。
