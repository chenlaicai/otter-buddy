---
id: F20261209dtign
title: data/ 整目录 gitignore 与跨对话证据落点：终结 ignore 打地鼠与主仓污染
summary: .gitignore 十余条 data/* 逐条规则收敛为 `data/` 一条（git ls-files data/ = 0 实证零追踪文件），终结「新子目录/新扩展名 → 报警 → 补规则」打地鼠；daily-health-check prompt 新增证据落点约定——证据/导出文件一律落 data/evidence/，堵死「证据无处安放 → 落主仓」的污染族。
doc_type: feature
change_type: prompt
tags: [gitignore, data-pollution, evidence-location, daily-health-check]
modules: [.gitignore, prompts/scheduled/daily-health-check.md]
capability_test: "n/a: ignore 规则变更经 git check-ignore 八组路径验证（证据链节）；prompt 为落点约定增订，无触发语义变更"
created_at: 2026-12-09
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
intent:
  problem: "主仓 data/ 反复出现「一大堆 git diff」报警（11-18/11-21/12-02/12-09 四次排查实证）。2026-12-09 深挖（本对话）定三族根因：①sqlite3 无 -readonly 打开即建 0 字节库（守卫规则 10-29 拆除陪葬未收编，含被旧 data/*.db 规则遮蔽的 8 个错名坟场）；②12-05 对账 TSV 有意落 data/reconciliation/——跨对话证据无正规持久落点（工作区归档即毁、/tmp 易失）；③gitignore 逐条补丁模式对零追踪目录打地鼠。"
  expected_effect: "git status 对 data/ 永久免疫（任意新子目录/扩展名不再报警）；健康检查/对账产生的证据文件有制度化落点 data/evidence/，issue 可引用为持久锚点；凭证类（owner-password/llm-credentials）不入库语义不变。"
  verify_by:
    type: behavior_check
---

# data/ 整目录 gitignore 与跨对话证据落点

## 背景与边界

搭档 2026-12-09 再报「主目录 data 下又有一大堆 Git diff」（第四次同类报警）。深挖报告与本文档同对话，三族根因全部带 invoke_events 铁证，不复述。本文档只承载本次改动的取舍。

**边界**：本 PR 只做「报警免疫 + 证据落点」两件事。sqlite3 事故本体（家族 A）的治本是查库工具入口治理（F20261203bizqr / PR #2114 业务查询工具 + F20261203qdbro / PR #2108 只读兜底），不在本 PR——搭档 2026-12-09 09:25 拍板 A 方案确认此分工。ignore 遮蔽不改变「獭裸奔 sqlite3 会建垃圾文件」的事实，只让垃圾不再表现为 git 报警；工具落地前垃圾仍会在磁盘累积，由本 PR 的证据落点约定 + 定期清理兜底。

## 改动内容

### 1. .gitignore：data/* 逐条规则 → `data/` 一条

- 收敛前：15 条 data/* 规则（sessions/durable-sessions/patches/attachments/backgrounds/weixin/metrics/e2e/workspaces/hub-connector-home/owner-password/owner-token/llm-credentials/data/*.db/guard-shadow-report-*/guard-replay-candidates-*），历史 4 次报警各补一条。
- 收敛后：`/data/` 一条（根锚定——delta-1 检视发现无锚定 `data/` 会命中任意深度同名目录如 `src/data/`，虽当前零误伤，采纳改为根锚定防未来正当嵌套 data 目录静默隐形）+ 保留全局 `*.db`/`*.db-shm`/`*.db-wal`（默认部署形态 db 可在仓库根）与根锚定 `/llm-credentials.json*`（仓库根凭证，不在 data/ 下）。
- 安全性论证：`git ls-files data/` = 0（零追踪文件，无历史需要保护）；无 `!` 否定规则受影响；凭证敏感语义不变（规则收敛前后都绝不入库，原注释中的 #1868/F20261202codxs 语义以压缩注释保留）。

### 2. daily-health-check prompt：证据落点约定

新增一行约定：证据/导出文件一律落 `<主仓>/data/evidence/`，禁落 /tmp、对话工作区、主仓他处（锚 12-05 对账 TSV 落 data/reconciliation/ 的实证）。**budget 申报（增量纪律）**：文件 10781B → 10968B，budget_bytes 10750 → 11000。出清：增订行自初稿 330B 压缩至 130B；残余净增 +218B 为新增指令本体，全文操作指令均承载现行检查项，语义手术砍存量条目的风险高于净增，申报净增。

配套存量处置（本对话已执行，不进 git）：8 个错名坟场 0 字节文件 + 2 个 sqlite 垃圾删除（逐个验证 0 字节后删）；data/reconciliation/ 5 个 TSV 挪 data/evidence/，issue #2123 正文锚点已同步更新。

## 证据链（Verification）

机器锚点（本 PR 变更）：
- `git check-ignore -v` 路径验证（worktree 内实测）：`data/otter-buddy.db`、`data/evidence/x.tsv` 等命中 `.gitignore:81:/data/`（根锚定版复验）；`src/data/x` 不受影响（根锚定生效实证）；仓库根 `llm-credentials.json` 命中根锚定规则。
- `npm run lint:prompt-size` 通过（0 超预算；每日-issue-处理.md 警告线为存量与本 PR 无关）。
- `git ls-files data/` = 0（主仓，2026-12-09）。

决策锚点：搭档 2026-12-09 09:25 决策卡回执「A：全做——救活 #2114 合入 + gitignore + #2108 合入兜底 + 证据落点 + 清理」。

## 取舍与残余风险

- **遮蔽 vs 根治**：ignore 一刀切让 data/ 下任何异常都不再 surfaced 到 git status。接受理由：data/ 纯运行时目录，git 报警对该目录的信号价值本来就是「噪音 > 信息」（四次报警全是 untracked 残留）；真正的异常防控在入口治理（查库工具）与守卫，不在版本控制视图。
- **删除规则注释的历史信息**：原逐条规则的 F 文档引用注释被压缩。git 历史保留全文，特性文档（F20260912wdsp 等）本体不受影响。
- **data/evidence/ 无自动清理**：证据文件只增不减，量小（TSV 级），后续按需加轮转，不预设机制。
