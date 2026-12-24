---
id: F20261225depup
title: 统一升级依赖版本（2026-12-25 增量批次）
doc_type: feature

summary: |
  定时任务「依赖升级自动化」于 2026-12-25 触发。10 个 open Dependabot PR 中，6 个是
  12-17 批次（F20261217depup，PR #2228）之后的新增量：croner 11.1.0 → 11.2.0（#2285）、
  ws 8.23.1 → 8.23.4（#2287）、@hono/node-server 2.1.11 → 2.1.13（#2289）、
  typescript-eslint 8.74.0 → 8.76.0（#2286）、js-yaml 5.5.0 → 5.6.1（#2288）、
  playwright 1.65.2 → 1.66.1（#2292，保持精确 pin）。统一升级并验证。
  typescript 7 主版本（#2290）由独立 PR 单独处理；hono 5.0.4（#2291）与在途
  #2227（hono 5.0.2）同包重叠，本批不碰，待 #2227 合入后由 Dependabot 收口。

change_type: feature-update
tags: [deps, dependencies, upgrade, dependabot]
modules:
  - package.json
  - package-lock.json
capability_test: "n/a: 依赖版本升级，无 LLM 参与行为"
created_in_conversation: 3241317b-99d6-4d78-9248-ff208a7461bc
created_at: 2026-12-25

intent:
  problem: "Dependabot 在 12-17 批次之后又开出 6 个 minor/patch 增量 PR，若逐条合入会反复重排 lockfile；其中三个包（typescript-eslint / js-yaml / playwright）目标版本已越过 #2228 所升版本，需要按最新版本一步到位并整批验证"
  expected_effect: "6 个增量 PR 的版本组合落为一个 PR，用同一组构建、lint、浏览器与全量测试验证；lockfile 只重排一次；hono 与 typescript 不被本批触碰，与在途 #2227（hono 5.0.2）及 typescript 7 独立 PR 的边界在正文写清"
  verify_by:
    type: behavior_check

---

## 范围（What Changed）

| 包 | main 现状 | 本批升至 | 覆盖 Dependabot PR | 段位/前缀 |
|---|---|---|---|---|
| croner | ^11.1.0 | ^11.2.0 | #2285 | dependencies, ^ |
| ws | ^8.23.1 | ^8.23.4 | #2287 | dependencies, ^ |
| @hono/node-server | ^2.1.11 | ^2.1.13 | #2289 | dependencies, ^ |
| typescript-eslint | ^8.74.0 | ^8.76.0 | #2286 | devDependencies, ^ |
| js-yaml | ^5.5.0 | ^5.6.1 | #2288 | dependencies, ^ |
| playwright | 1.65.2 | 1.66.1（精确 pin） | #2292 | devDependencies, 精确 |

- lockfile 仅同步上述 6 包及其必要传递依赖。
- `hono` 保持 ^4.13.23（#2291 的 5.0.4 与在途 #2227 同包，避免双 PR 打架）；`typescript` 保持 ^6.0.3（7.1.2 主版本由独立 PR F20261225tsmaj 处理）。

## 验证（Verification）

- `npm run build` 全绿：tsc + tsc-alias + connector closure check PASS + connector/app 打包完成。
- `npm run lint`：0 errors / 1 warning。该 warning（unused eslint-disable，`src/frameworks/agent/circuit-breaker-helpers.ts:261`）为 main 既有，与本批无关（本批 diff 仅 package.json / package-lock.json）。
- `npx playwright install chromium`：playwright 1.66.1 对应 chromium-headless-shell v1260，本机已装。
- 全量 `npm test`：658 文件 / 8358 测试，8342 通过 / 14 skipped / 2 failed。
  - 失败 2 条均在 `tests/app/hub-connector-external-mode.test.ts` 与 `tests/frameworks/agent/mcp-oauth.test.ts`（Pixso MCP OAuth 部署逻辑）。
  - 双向对照归因（agent 本地执行）：main 基线（origin/main 527609061，干净 npm ci）带本机 shell 环境时同两文件失败（两次运行结果不同：作者首跑报 8 条，检视獭独立复跑为同名 2 条，差异原因未核，仅陈述两次结果、不推断成因）；升级分支 `env -u OTTER_PIXSO_TRUSTED_LOCAL` 后同两文件 33 条全过（作者与检视獭两次独立复跑一致）。结论方向一致：失败由本机环境变量 `OTTER_PIXSO_TRUSTED_LOCAL=1`（12-24 中枢接入 Pixso MCP 后引入）泄入测试进程所致，与本批 6 包无因果。CI 无此变量，不受影响。
- 以上为本地验证；CI 结果以 PR checks 为准（待复验）。

## 风险（Risks）

- playwright 1.66.1 需要 Chromium 1260；其他运行环境需执行 `npx playwright install chromium` 安装匹配版本。
- @hono/node-server 2.1.13 本批与 hono 4.13.23 搭配验证；#2227（hono 5.0.2）合入后组合变为 5.0.2 + 2.1.13，该组合未在本批验证（#2227 验证时用的是 2.1.11），建议 #2227 delta 复核时留意。
- 本批与 #2228 存在三包声明级重叠（同包不同目标版本，gh pr diff 2228 实测）：typescript-eslint（#2228 ^8.75.0 vs 本批 ^8.76.0）、js-yaml（^5.6.0 vs ^5.6.1）、playwright（1.66.0 vs 1.66.1 精确 pin）。合入顺序在后者不只是 lockfile 排版冲突：需按已合入版本核对 package.json 声明差异、以更高目标版本重装并同步 lockfile，然后重跑验证组。
- npm audit 摘要与 main 基线持平（12 条：1 low / 7 moderate / 4 high），本批不扩大范围执行 `npm audit fix`。

## 回滚（Rollback）

Revert 本 PR 合入后的 squash commit，恢复两个依赖文件与特性文档后执行 `npm ci`；按回退后的 playwright 版本重新执行 `npx playwright install chromium`。

## 与在途工作的关系

- 覆盖 Dependabot PR：#2285 #2286 #2287 #2288 #2289 #2292。
- 不动：#2290（typescript 7 主版本，独立 PR）、#2291（hono 5.0.4，#2227 合入后由 Dependabot 收口）。
- 存量在途：#2228（12-17 minor 批）、#2227（hono 5.0.2 主版本）已审视闭环，等搭档拍板合入。
- 原 Dependabot PR 与分支保持不动，关闭与删除需搭档另行批准。
