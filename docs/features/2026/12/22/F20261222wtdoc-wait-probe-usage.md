---
id: F20261222wtdoc
title: 区分等待 PR 检查与一次性查询 workflow 状态
summary: 新增 wait 条件探针用法，明确等待 PR 检查的普通输出与读取 workflow JSON 是两种场景，不改工具行为。
change_type: fix
created_at: 2026-12-22
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "把查询成功的退出码 0 当成 CI 通过，或给 wait 的 PR 检查探针加 JSON 输出，容易误判。"
  expected_effect: "文档给出带机器和仓库的两种调用示例，并说明如何分别确认成功、未通过和未知。"
  verify_by:
    type: static_only
---

Refs #2176。在现有 [文档首页](../../../../README.md#wait-probes) 增加用法说明和本页入口，不另建用户指南。改动仅两份文档：`docs/README.md` 与本特性。只有大獭能用 `wait until`，其他拥有 `bash` 权限的协作者可做一次只读查询。用普通 `gh pr checks` 等 PR；用一次性 `bash` 查询 workflow run 的 JSON，由读者判读状态与结论。

验收：核对示例选项、`wait` 当前角色与判据、链接和锚点，以及 CI 的文档路径检查；用已存在的公开失败 run 验证查询可退出 0 但返回 `conclusion=failure`。不重跑原长跑样本，不改工具、运行时、提示词、循环守卫或 CI。纯文档，revert 即回滚。
