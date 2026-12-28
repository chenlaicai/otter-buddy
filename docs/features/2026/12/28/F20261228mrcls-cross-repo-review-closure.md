---
id: F20261228mrcls
title: 跨仓合入检视闸的文档豁免与失败原因回显修复
summary: 显式 --repo 的检视闭环检查按目标仓固定 base/head SHA 走 GitHub compare 判定纯文档豁免；merge_pr 失败摘要同时保留 stdout 结论与 stderr 诊断。
change_type: fix
capability_test: "n/a：纯脚本与子进程输出处理逻辑，无 LLM 参与行为，由 vitest 行为测试覆盖"
created_at: 2026-12-28
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: 跨仓 docs-only PR 在 merge_pr 与 CI 中被本地 git diff 失败跳过豁免，且 stderr 警告遮蔽 stdout 断环结论导致 merge_pr 回执看不到真实原因。
  expected_effect: 显式 --repo 纯文档 PR 无需本地持有目标仓提交即可豁免；失败回执同时包含断环结论、原因列表与 stderr 诊断，且原因列表不被前 6 行截断。
  verify_by:
    type: behavior_check
---

# 跨仓合入检视闸的文档豁免与失败原因回显修复

关联：#2365

## 问题与根因（已核实锚点）

1. **跨仓 docs-only 豁免不可达**（修复前 `scripts/check-pr-review-closure.mjs:205-213`）：仅 `--presentation` 用目标仓比较，merge_pr 与 CI（`.github/workflows/ci.yml:115` 均传 `--repo`）走本地 `git diff origin/main...<head>`。merge_pr 进程 cwd 在中枢仓，跨仓 head 提交不在本地对象库，diff 失败（stderr 打 `Invalid symmetric difference expression`）→ 跳过豁免。
2. **merge_pr 错误摘要丢结论**（修复前 `src/interface-adapters/agent-runtime/tools/tool-factory.ts:1557-1565`）：`String(e.stderr || e.stdout || "")` 二选一——只要 stderr 有一行 diff 警告，stdout 的 `❌ 检视断环（status=...）` 与原因列表整段被吞；再叠加 `slice(0, 6)` 截断，剩余可见文本只有警告和通用引导文案。

## 方案与取舍

- 显式传 `--repo` 且未传 `--base` 时（覆盖 merge_pr 跨仓/显式仓调用与 CI）：用既有 `fetchTargetChangedPaths(actualRepository, pr)` 按 PR 元数据的固定 `baseRefOid...headRefOid` 在 `resolveSnapshotRepository` 核验后的目标仓查询文件清单，校验文件数、`changedFiles` 一致与改名前后路径；不依赖进程 cwd 本地对象库，也避免分支名比较期间的移动竞态。
- 保留边界：显式 `--base` 与不带 `--repo` 的本仓调用维持本地 `git diff` 不变；文件查询失败（含超 300 文件、接口异常）不豁免，继续按检视回执判定（有当前 head 独立通过 review 照样放行，不把豁免失败升级为新的拒绝）。
- 失败输出改为 `formatReviewClosureFailureOutput`：stdout 与 stderr 分段保留（stdout 上限 24 行/2400 字符，stderr 标 `[stderr]` 上限 10 行/1200 字符，超出显式标「输出已截断」），不新增配置项或外部接口。

## 验证

- 修复前：新增断言在原实现上 3 失败（跨仓纯文档 exit 1 未豁免、代码/查询失败断言因误走 mock 本地 diff 退出码不符、stderr 警告吞掉 stdout `❌ 检视断环` 与第 7 行原因）。
- 修复后：闭环与合入相关测试 129 通过；`tsc --noEmit`、改动文件 `eslint` 通过。
- 回滚：revert 本 PR 即恢复原行为，无数据或配置迁移。
