---
id: F20261224wsnmq
title: web POST 发送流 realMsg 映射 sn 对齐常驻 SSE handler，并补 POST/SSE 双通道去重接线组件级测试
summary: "修复 web POST 发送流 entry.user 构造 realMsg 时漏映射 senderName（sn）导致 IM 用户气泡回退全局名的一处不一致，并补齐 POST 流与常驻 SSE 两条通道到 upsertUserEntryMessage 的接线组件级测试（时序 A：tmp→SSE→POST；时序 B：SSE→POST），锁定用户气泡不重复残留。"
change_type: fix
created_at: 2026-12-24
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: PR #2328（修 #2323 重复 user 消息）审视留下的两条跟进：①POST 发送流 entry.user handler 构造 realMsg 未映射 sn（senderName），与常驻 SSE handler 映射不一致——realMsg 直接替换 tmp 乐观气泡时 sn 缺失，IM 用户气泡回退全局名（访客被显示成「我」）；②upsertUserEntryMessage/mergeMessages 纯函数有单测，但 POST/常驻 SSE 两个 handler 到去重纯函数的接线层无组件级测试
  expected_effect: POST 侧 realMsg 快照 d.senderName 进 sn（与常驻 handler 同构）；新增组件级测试覆盖 sn 映射断言（修复前红）与两条到达时序下用户气泡恰好一条（不重复不残留）
  verify_by:
    type: behavior_check
---

# POST 发送流 realMsg 映射 sn 并补消息去重组件级测试

## 背景

来源：issue #2332，PR #2328 审视建议 3/4。

## 后端 DTO 证据（先核实再改）

- POST 发送后后端广播的 `entry.user` 事件载荷条件展开 `senderName`：`src/interface-adapters/http/controllers/message-controller.ts`（broadcastEvent data 内 `...(userEntry.senderName ? { senderName: userEntry.senderName } : {})`）。
- POST SSE 流通过 `subscribeBroadcasterForPostStream` 原样转发同一 broadcaster 事件（同文件），故前端 POST handler 收到的 `entry.user` data 与常驻通道同构、含 `senderName`。
- `userEntry.senderName` 来源：`src/usecases/conversation/send-entry.ts`（user entry 落库时 `senderName: input.senderDisplayName?.trim() ?? ""`；为空字符串时条件展开不带字段）。
- 前端消费：`MessageList.tsx` user 气泡 `snapshotName = (m.sn || '').trim()`，快照名优先于全局名——sn 缺失即回退「我」。

结论：DTO 已有 `senderName` 字段，无需后端改动，前端对齐映射即可。

## 方案设计

- `web/src/pages/conversation/index.tsx` POST 流 `entry.user` handler：realMsg 增加 `sn: d.senderName || undefined`（与常驻 handler 第 572 行同款）。
- 新增 `web/src/pages/conversation/index.post-sn-dedupe.test.tsx`（仿 `index.sysmsg-fold-sse.test.tsx` 挂载/mocking 惯例：XHR stub 常驻通道 + fetch ReadableStream 受控 POST 流）：
  1. sn 映射：POST realMsg 直接替换 tmp → 气泡显示快照名（修复前红：显示「测试用户」）；
  2. 时序 A（POST 先到）：tmp → POST 流 entry.user 替换 tmp（消费 POST `sn`）→ 常驻 SSE 同 entryId 随后到 → 幂等保持恰好一条气泡且仍为快照名；
  3. 时序 B（SSE 先到）：常驻 SSE 已替换 tmp → POST 流同 entryId 才到 → 不残留重复气泡。

## 影响范围

仅 `web/src/pages/conversation/index.tsx`（+3 行）与新增测试文件；无后端改动。

## 验证

- 红证据（仅删 POST realMsg 的 `sn: d.senderName || undefined` 单行变异）：新测试 **2 failed | 1 passed**（失败用例为「sn 映射」与时序 A「POST 先到」，均为 `expected '测试用户' to be 'joy'`；时序 B 的 `sn` 来自常驻 SSE 通道，不受该单行删除影响，如预期通过）。删除该单行的变异由第二轮独立检视在 head `a4bba21fe` 亲跑复现确认。
- 绿证据：`npx vitest run src/pages/conversation/index.post-sn-dedupe.test.tsx` 3/3、`src/lib/message-stream.test.ts` 41/41、`src/pages/conversation/index.sysmsg-fold-sse.test.tsx` 3/3。

## 取舍

- 不扩大后端改动面（DTO 已带 senderName，广播条件展开语义保留：web 场景 senderName 为空不带字段，前端 `|| undefined` 对齐）。
- 测试不动 mergeMessages 纯函数层（已有 41 条单测），只补 handler 接线层。
