---
id: F20261217depup
title: 统一升级依赖版本（2026-12-17 批次）
doc_type: feature
summary: |
  定时任务「依赖升级自动化」于 2026-12-17 触发，Dependabot 当日有 6 个开放信号 PR。
  本批只处理 5 个 minor/patch 包（@types/node / eslint / playwright / typescript-eslint /
  js-yaml），统一升级并验证；hono 5 主版本由独立任务处理。本批不关闭 Dependabot
  原 PR、不删除其分支，关闭与删除需搭档另行批准。
change_type: feature-update
tags: [deps, dependencies, upgrade, dependabot]
modules:
  - package.json
  - package-lock.json
capability_test: "n/a: 纯依赖升级，无 LLM 参与行为"
created_in_conversation: 3241317b-99d6-4d78-9248-ff208a7461bc
created_at: 2026-12-17
intent:
  problem: "Dependabot 为 5 个 minor/patch 依赖分别开了升级 PR，需要统一落到 manifest 与 lockfile 并按研发流程验证，同时保持 hono 主版本升级和 Dependabot 原 PR/分支处置在本批边界之外"
  expected_effect: "5 个包升级到指定版本且 playwright 保持精确 pin，构建、lint、全量测试与文档门通过；#2219–#2223 原 PR 和分支保持不动"
  verify_by:
    type: behavior_check
---

## 背景

- 任务口径沿用 2026-08-25 PR #419：只处理 Dependabot 信号，不主动 `npm update`，不按 `npm outdated` 扩大范围。
- 2026-12-17 现场共有 6 个 Dependabot open PR：#2218–#2223。本批覆盖 #2219–#2223；#2218（hono 4.13.23 → 5.0.2）含主版本破坏性变更，由并行特性单独处理。
- worktree `F20261217depup` 基于 `origin/main` 的 `dd36d47c5f0c65dc822a3f1c888e713cfaf8c9e0`，开工时工作区干净。
- 上一批 F20261210depup 仅作为文档结构和 Playwright 浏览器安装先例；本批验证全部重新实跑。

## 范围

| 包 | from → to | 类型 | Dependabot 信号 |
|---|---|---|---|
| @types/node | ^26.6.11 → ^26.6.12 | patch | #2223 |
| eslint | ^10.16.0 → ^10.17.0 | minor | #2222 |
| playwright | 1.65.2 → 1.66.0 | minor，保持精确 pin | #2221 |
| typescript-eslint | ^8.74.0 → ^8.75.0 | minor | #2220 |
| js-yaml | ^5.5.0 → ^5.6.0 | minor | #2219 |

lockfile 仅包含上述包及必要传递依赖变化：`playwright-core` 同步 1.66.0，typescript-eslint 家族同步 8.75.0，eslint-scope 9.1.2 → 9.1.3，typescript-eslint 内层 ignore 7.0.17 → 7.0.18；eslint 依赖树不再使用的 `esrecurse` 与 `@types/esrecurse` 被移除。没有计划外直接依赖升级。

## 设计取舍

- **机制识别检查点判定**：未命中——纯依赖版本与 lockfile 更新，不新增机制、不改变模块边界、接口或核心数据结构；`Modification-Class: docs-config`。
- **统一批而非逐条合入**：避免 5 个 PR 分别重排同一 lockfile；原 PR 仅作版本与范围写法依据，不在本批关闭或删分支。
- **Playwright 精确 pin**：`npm install playwright@1.66.0` 默认写入 `^1.66.0`，与 #2221 的精确 pin 不一致；已改回 `1.66.0` 并刷新 lockfile 根声明。
- **不夹带 hono 或 audit 修复**：hono 主版本有独立任务；`npm ci` 基线与升级后安装均报告 12 条 audit 漏洞（1 low / 7 moderate / 4 high），本批不执行可能扩大版本的 `npm audit fix`。
- **最简实现检查**：只更新指定 manifest 条目及 npm 生成的必要 lockfile 变化，无新代码、新抽象或新依赖；已过最简检查。

## 验证

- `npm ci`：PASS，560 packages；postinstall 的 pi-durable patch 应用成功。
- 指定 5 包 `npm install`：PASS；直接依赖实测为 @types/node 26.6.12、eslint 10.17.0、playwright 1.66.0、typescript-eslint 8.75.0、js-yaml 5.6.0。
- `git diff --check`：PASS；依赖变更仅 `package.json` / `package-lock.json`。
- `npm run build`：PASS；sdk patch、主 tsc、tsc-alias、connector closure、connector/app 打包全部通过。
- `npm run lint`：PASS。
- Playwright 浏览器处置：首次全量测试因 1.66.0 所需 `chromium_headless_shell-1259` 未安装而在 `tests/game/game-harness-tools.test.ts` 与 `tests/web-mahjong/page-visual.test.ts` 失败；执行 `npx playwright install chromium` 后，两文件定向复跑 **2 files / 12 tests 全通过**。
- 全量测试时序问题：第二次全量出现临时端口 31994 `EADDRINUSE` 和 frontmatter 测试 5 秒超时；端口用例定向复跑通过。frontmatter 用例在升级后曾 5.29 秒超时、随后 4.544 秒通过；`origin/main` 依赖下同一用例 4.077 秒通过，说明其接近默认 5 秒阈值，不能把单次超时直接归因于某一个包。
- 第三次全量 `npm test`：**608 files / 7880 tests 通过，13 skipped；1 条失败**仍为上述 frontmatter 5 秒超时。为排除既有问题，随后在同 worktree 暂存本批 diff、`npm ci` 回基线并全量复跑：基线 **609 files / 7881 tests 通过，13 skipped**。基线通过后已恢复本批 diff 与升级依赖；该时序差异作为残余验证风险保留，不宣称与升级无关。
- PR 创建后的第四次全量 `npm test`：**608 files / 7879 tests 通过，13 skipped；2 条失败**，均为 `tests/scripts/check-doc-frontmatter-keys.test.ts` 内不同 Git 操作用例的 5 秒超时。该结果已同步到 PR Verification，不沿用第三轮数字。
- `npm run lint:docs`：PASS，1229 docs OK；仅存量 change_type / backlink warning，不阻断。
- `npm run lint:intent`：PASS，本期文档 intent 与 verify_by 声明率均 100%；637 条存量 warning 不阻断。
- `npm run check:doc-frontmatter`（commit 后，range `origin/main..HEAD`）：PASS，1 个候选文档全部在允许集内。
- `node scripts/golden-gate-policy.mjs`：`disabled`，未运行 Golden Gate。

## 验收标准

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 直接依赖版本 | 读取 `package.json` 与对应 `node_modules/<pkg>/package.json` | 5 包均为目标版本；playwright manifest 为精确 `1.66.0`，其余保持 `^` |
| 变更边界 | `git diff --name-only origin/main..HEAD` | 仅本批 `package.json`、`package-lock.json` 与本特性文档 |
| 构建与静态检查 | `npm run build && npm run lint` | 两命令 exit 0 |
| 浏览器行为 | `npx playwright install chromium` 后复跑 game-harness 与 page-visual | 2 files / 12 tests 全通过 |
| 全量回归 | `npm test` | 无失败；既有 skipped 保持其语义 |
| 文档门 | `npm run lint:docs && npm run lint:intent && npm run check:doc-frontmatter` | 各命令 exit 0 |

## 风险与回滚

- **minor/patch 上游行为变化**：本批没有源码适配；构建、lint 与测试用于覆盖回归。frontmatter 用例的 5 秒阈值在并行高负载下不稳定，需以最终全量复跑和 CI 结果判定，不能用定向通过替代全量结果。
- **浏览器运行时同步**：Playwright 1.66.0 使用 Chromium 1259；开发机与 CI 需安装对应浏览器。CI 使用既有 Playwright 安装步骤，本机已显式安装并通过相关测试。
- **既有 audit 漏洞**：升级前后安装摘要均为 12 条；本批未扩大范围修复，也不声称漏洞已消除。
- **回滚**：revert 本 PR 合入后的 squash commit，恢复 `package.json` / `package-lock.json` 与本特性文档，再执行 `npm ci`。Playwright 浏览器缓存可按恢复后的版本重新执行 `npx playwright install chromium`。

## Links

- Dependabot 信号：#2219 #2220 #2221 #2222 #2223（原 PR 与分支保持不动，关闭/删除需搭档另行批准）
- 排除项：#2218 hono 主版本，由独立特性处理
- 前序批次：F20261210depup
- 决策依据：2026-08-25 PR #419——只处理 Dependabot 信号，不主动 `npm update`
