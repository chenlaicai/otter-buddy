---
id: F20261222hbzer
title: 回归覆盖无筛选的批量归口真实模式零写入
summary: 用现有 SQLite 测试夹具锁住批量归口未提供筛选或预览标志时的拒绝行为。
change_type: fix
created_at: 2026-12-22
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "现有回归未直接覆盖只提供有效 issueNumber、无筛选且未启用预览的批量归口请求。"
  expected_effect: "直接拒绝无范围请求，且未发起 GitHub 查询、未调用任一批量仓储写入口、自愈表快照不变；不改变生产行为。"
  verify_by:
    type: behavior_check
---

Refs #2234。仅在 `healing-batch-filters.test.ts` 增加一条表驱动用例：合成有效工单号，不传任何筛选，也不传 `dryRun`。复用现有内存 SQLite、假工单查询与断言，不增加测试框架或对外依赖。

验收：返回说明至少一项筛选的错误，两个仓储批量入口和假 GitHub 查询均零调用，自愈表完整行快照前后一致。运行该测试文件及同目录 bind/resolve 相关回归。仅验证隔离夹具，不读取生产数据、不执行生产归口、不是 1/16 线上回查。不改生产、权限、CI 或旧特性。回滚：revert 对应提交即可，无数据迁移。
