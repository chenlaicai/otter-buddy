---
id: F20261222rgchk
title: 补连接器配对后的源码搜索检查
summary: 用新接入机器的工具 shell 实查 rg 路径、版本和源码命中，区分 git grep 替代与验收。
change_type: fix
created_at: 2026-12-22
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "配对成功不能证明设备的工具 shell 可以运行 rg 或实际搜索源码。"
  expected_effect: "操作者在同台接入机器记录路径、版本、源码命中；缺装时明确 git grep 的适用范围。"
  verify_by:
    type: static_only
---

Refs #2104。[检查清单](../../../../README.md#connector-search-preflight) 只补文档；连接器包 README 不在逐提交文档门禁允许路径内，因此复用现有文档首页。不安装、不改 PATH、依赖、权限或门禁。现机器只实测缺失回执和 `git grep` 定向命中，未验证 `rg` 通过。#2104 原关闭口径不变：实际安装并成功搜索后，才开始 7 天观测。回滚：revert 文档提交，无设备侧改动。
