---
id: F20261224crdid
title: web 卡片回执 senderId 对齐 web 恒 'user' 约定——修复访客误标（#2282）
summary: 卡片回执落 entry 的 senderId 从 session 身份（'owner'）改回 web 渠道约定（'user'），审计身份保留在 metadata.verifiedMergeCard.actorId；约定值沉淀为 WEB_USER_SENDER_ID 常量。修复回执被 PartnerResolver 误判访客、名册注入「非我的搭档」、搭档专属判定全链污染。
change_type: bugfix
created_at: 2026-12-24
created_in_conversation: 22384d0b-d5c6-4601-83c8-2531994f022f
intent:
  problem: "web 端卡片回执（决策卡按钮）落 entry 的 senderId 取自 web session 身份 actor.userId（字面量 'owner'，OWNER_SESSION_USER_ID），偏离系统级约定「web 端 senderId 恒为 user（本机即搭档本人）」。'owner' 不在搭档锚集合 → dispatch-chain-engine 名册注入「非我的搭档（访客，飞书 ID: owner）」，merge_pr 授权与搭档专属判定路径被污染。issue #2282。"
  expected_effect: "卡片回执 entry senderId = 'user'，与普通 web 消息一致：名册不再注入访客提示，历史渲染标搭档，搭档身份判定全链一致；审计身份（session userId）仍留在 metadata.verifiedMergeCard.actorId 不丢。"
  verify_by:
    type: behavior_check
---

## 问题与根因

**现象**（issue #2282，2026-12-23 08:47 现场）：搭档在 web 端点决策卡按钮发送「2281合入」回执，注入标注「当前说话者非我的搭档（访客，飞书 ID: owner）」；同一 web 通道的纯文本消息则正确识别为搭档。

**根因链**（每条附锚点）：

1. 系统级约定：web 普通消息 senderId 恒为 `'user'`（`web/src/pages/conversation/index.tsx:998` 前端硬编码）；`PartnerResolver.isPartner('user')` 恒 true（`src/usecases/im/partner-resolver.ts`，注释明写「本机即搭档本人」）。
2. web 登录 session 的身份 userId 是字面量 `'owner'`（`src/interface-adapters/http/controllers/auth-controller.ts:16` `OWNER_SESSION_USER_ID`，登录固定值）。
3. 卡片回执路径 `confirmCard` 用 session 身份 `actor.userId` 作 entry senderId（`src/interface-adapters/http/controllers/message-controller.ts` 原 241 行）——同一台机器同一个人，走了另一条身份约定。
4. `'owner'` 不在搭档锚集合 → `dispatch-chain-engine.ts` 名册注入「非我的搭档（访客，飞书 ID: owner）」，历史渲染标访客。

既有测试 fixture 恰好用 `userId: 'user'` 的 session 身份，与 web senderId 约定同值，永远复现不了该偏离——测试盲区是 bug 存活 5 周（卡片确认 11 月上线至 12-23 首爆）的直接原因。

## 修法（决策树① 既有语义内修，narrow-fix）

把偏离约定的那一处改回约定：

- `message-controller.ts confirmCard`：entry senderId 改为 `WEB_USER_SENDER_ID`（'user'）；审计身份不动——`metadata.verifiedMergeCard.actorId` 仍记录 session userId（'owner'），幂等键 hash 也仍含 actor.userId（不变更既有幂等行为）。
- `partner-resolver.ts`：约定值沉淀为导出常量 `WEB_USER_SENDER_ID` 并附注释（事故锚 + 「审计身份归 metadata」指引），`isPartner` 改用常量——下次再有新路径要写 web senderId，有唯一真相源可引。

**被否方案**：在 `PartnerResolver.isPartner` 里把 `'owner'` 也认作搭档——被否：固化双约定、耦合 usecases 层与 http 层常量、时间线气泡显示仍不一致（'owner' vs 'user'），只治判定不治身份分裂。

**存量数据**：修复前已落的 senderId='owner' 回执 entry 不回刷——它们是历史审计记录，且 merge 闸现行版不按 senderId 过滤（verifiedMergeCard metadata 路径），无实际危害。

## 影响范围

- 变更文件：`message-controller.ts`（一行语义 + 注释）、`partner-resolver.ts`（常量提取，行为等价）、`tests/bootstrap/card-confirmation.test.ts`（fixture 改生产真实登录态 + 两条回归断言）。
- 行为变化面：仅卡片回执 entry 的 senderId（'owner'→'user'）与 agent 侧身份标注（访客→搭档）。entry.user 广播、时间线气泡、授权闸判定随之与普通 web 消息一致。

## Verification

### 失败用例证据（bugfix）

**复现步骤**：`tests/bootstrap/card-confirmation.test.ts` fixture 改为生产真实登录态（session userId = `OWNER_SESSION_USER_ID` = 'owner'，role admin），断言回执 entry senderId 为 web 约定 `'user'`。

**修复前失败输出**（src 改动 stash 后，测试断言改字面量 'user' 排除常量未导出的干扰）：

```
AssertionError: expected 'owner' to be 'user' // Object.is equality
Expected: "user"
Received: "owner"
 ❯ tests/bootstrap/card-confirmation.test.ts:82:72
```

**修复后通过输出**：

```
✓ tests/bootstrap/card-confirmation.test.ts (1 test) 176ms
Test Files  1 passed (1)
```

### 全量验证

- `npx vitest run tests/bootstrap/`（19+1 文件）：119 passed / 9 skipped / 0 failed
- `npx vitest run tests/usecases/im/partner-resolver.test.ts`：随上批全绿
- `npx tsc --noEmit`：rc=0
- `npx eslint <三个变更文件>`：rc=0

### 端到端复验（合入后）

hub 重启跑新代码后，搭档在 web 端点一次决策卡按钮：注入不再出现「非我的搭档（访客）」，名册触发消息标签为搭档。
