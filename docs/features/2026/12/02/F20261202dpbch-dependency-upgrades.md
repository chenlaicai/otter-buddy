---
id: F20261202dpbch
title: 统一升级依赖版本（2026-12-02 批次）
doc_type: feature

summary: |
  承接 2026-11-26 批次（#2043）顺延决策，统一处理 2026-12-02 Dependabot 新开的 8 个信号 PR
  （#2085–#2092）中的 5 个，并补齐旧批次顺延清单里 Dependabot 已无信号的三包
  （hono / @hono/node-server / croner，均为 package.json 区间内 lockfile 刷新）。
  @earendil-works 家族 1.6.1 → 1.7.0 的三个信号暂缓，待 pi-* 专项验证。

change_type: feature-update
tags: [deps, dependencies, upgrade, dependabot]
modules:
  - package.json
  - package-lock.json
capability_test: "n/a: 纯依赖版本升级（A 类），无 LLM 参与行为"
created_in_conversation: 3241317b-99d6-4d78-9248-ff208a7461bc
created_at: 2026-12-02

intent:
  problem: "旧批次 #2043 于 2026-12-02 被搭档裁决顺延（原话「依赖升级这个，你顺延到下特性编号的日期」）；同期 Dependabot 新开 8 个信号 PR，旧批次 lockfile 已落后，需按新特性编号日期重建一批"
  expected_effect: "低耦合依赖统一升到 Dependabot 目标版本并通过全量验证；#2043 顺延清单中的三包不因无信号而静默丢失；pi 家族版本锁问题显式留痕待专项"
---

## 背景

- 2026-11-26 批次（F20261126depup / PR #2043）在 2026-12-02 被搭档裁决**顺延**到下一个特性编号日期，未合入。
- 同日 11:25 Dependabot 新开 8 个信号 PR（#2085–#2092）；同日 15:31 PR #2096 已把 @earendil-works 家族从 1.5.0 升到 1.6.1，Dependabot 相应把家族目标版本刷新为 1.7.0。
- 旧批次顺延清单中的 `hono` / `@hono/node-server` / `croner` 在新信号里**没有对应 Dependabot PR**，若只按「Dependabot 覆盖的包」建批会静默丢失，故本批显式纳入。

## 范围

| 包 | from → to | 类型 | 来源 |
|---|---|---|---|
| eslint | ^10.14.0 → ^10.16.0 | minor | Dependabot #2085 |
| vitest | ^5.1.0 → ^5.1.2 | patch | Dependabot #2086 |
| typescript-eslint | ^8.72.1 → ^8.74.0 | minor | Dependabot #2088 |
| sharp | ^0.35.5 → ^0.35.6 | patch | Dependabot #2089 |
| @types/node | ^26.6.6 → ^26.6.11 | patch | Dependabot #2092 |
| hono | ^4.13.18 → ^4.13.23 | patch | #2043 顺延清单（无新信号） |
| @hono/node-server | ^2.1.7 → ^2.1.11 | patch | #2043 顺延清单（无新信号） |
| croner | ^11.0.0 → ^11.0.1 | patch | #2043 顺延清单（无新信号） |

**暂缓**：`@earendil-works/chord` / `@earendil-works/pi-durable` / `@earendil-works/pi-mcp` 1.6.1 → 1.7.0（Dependabot #2087 / #2090 / #2091）。理由：家族锁定值 + overrides 需整族同步，今日刚合入 1.6.1（#2096），同日再跳 1.7.0 缺乏变更面信息与专项验证，不在定时批处理中顺带突破。三个原 PR 保持 open 作为后续专项的信号。

## 实现

- 仅改 `package.json` / `package-lock.json`，无源码、schema、部署配置或 LLM 行为改动。
- 版本范围保持仓库既有 caret 写法；`npm install <pkg>@<target>` 逐包推进，不做全量 `npm update`。
- 工作区注意：fresh worktree 里 `npm install` 不会自动执行 `patch-package`（npm allow-scripts 门拦 postinstall），需手工 `npx patch-package` 应用 `@earendil-works/pi-durable` 补丁，否则 `npm run build` 在 check-sdk-patch 阶段即失败（本次现场实证）。

## 验证

- `npm run build`：PASS（含 check-sdk-patch、tsc、tsc-alias、connector closure、connector/app 打包）。
- `npm run lint`：PASS（eslint 0 error，exit 0）。
- `npm test`：PASS——**559 文件 / 7237 测试全部通过**（146.97s）。退出段有 `libc++abi: mutex lock failed` native crash，属既有环境问题（记忆锚点：F20261125expot 记录「vitest 退出段 native crash，基线复跑同样崩溃：pre-existing」），非本批引入。
- 实装版本核验：eslint 10.16.0、vitest 5.1.2、typescript-eslint 8.74.0、sharp 0.35.6、@types/node 26.6.11、hono 4.13.23、@hono/node-server 2.1.11、croner 11.0.1、chord 保持 1.6.1。
- 证据分层：上述为本机 worktree 实测输出（agent 陈述，检视者未复跑）；CI 以推送后该 head 结果为准。

## 验证断言

- 断言：本批合入后 30 天内，上述 8 个包的实装版本回落到升级前版本、或构建/测试因本次升级失败的样本数 > 0 = 问题仍在（升级未兑现或引入回归）
- 检查方式：`git show <merge commit>:package.json` 核对 8 包版本；`node -p "require('./node_modules/<pkg>/package.json').version"` 核对实装；CI 失败记录按 head 归属筛查
- 到期：2027-01-01

## 风险与回滚

- 风险：eslint / typescript-eslint 次版本带来规则与传递依赖变化（全量 lint + 7237 测试已过）；hono 族补丁属安全维护面。
- 回滚：revert 合入后的 squash commit，恢复旧 `package.json` / `package-lock.json` 并 `npm ci`；无源码、数据或外部状态迁移。

## Links

- 前序批次（未合入）：PR #2043 / F20261126depup
- Dependabot 信号：关闭 #2085 #2086 #2088 #2089 #2092（本批覆盖）；保留 #2087 #2090 #2091（pi 家族待专项）
- 搭档裁决：2026-12-02「依赖升级这个，你顺延到下特性编号的日期」→ 本批为顺延落点
