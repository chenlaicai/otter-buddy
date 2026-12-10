---
id: F20261210dlgrj
title: 单委托防丢轮系统通知显示獭名：不再向搭档裸抛 UUID
summary: 链式派工被「单委托防丢轮」拒绝时的系统通知直接拼接原始 otterId（UUID），搭档无法识别目标是谁。改为经 queryOtter 解析獭名展示，解析失败回退短 ID（前 8 位），不再有裸 UUID 出现在对话时间线。
doc_type: feature
change_type: fix
tags: [dispatch-chain, delegation, ux, notification]
modules: [src/usecases/conversation/dispatch-chain-engine.ts]
capability_test: "n/a: 系统通知文案（运行时文本，非 prompt/skill 触发语义）；行为断言见 tests/usecases/conversation/dispatch-chain-delegation.test.ts"
created_at: 2026-12-10
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
from: [F20261027cnsv]
intent:
  problem: "2026-12-10 搭档在对话 a23f0f4a 反馈：系统通知《目标海獭（45511db0-0194-41c7-8566-718fec57ef71）已有排队任务在消化……》——「这个海獭id，我根本看不出来是谁，我能看懂的是海獭名称」。"
  expected_effect: "单飞行拒绝的系统通知展示獭名（如「小獭-otter-1」），獭名解析失败时回退短 ID；搭档扫一眼即知是哪个獭。"
  verify_by:
    type: behavior_check
---

# 单委托防丢轮系统通知显示獭名

## 背景

搭档 2026-12-10 原话（意图锚）：「这个海獭id，我根本看不出来是谁，我能看懂的是海獭名称」「1你直接修」。

`dispatch-chain-engine.ts` 的 `notifyDelegationRejection`（F20261027cnsv D2 引入）直接把 `otterId`（UUID）拼进系统通知正文，落在对话时间线给搭档看——ID 是机器键不是人读标识。

## 方案

`notifyDelegationRejection` 内先经 `this.deps.queryOtter.getById(otterId)` 解析獭名（依赖已存在于引擎 deps，同文件多处使用），通知正文改展示獭名；解析失败/獭不存在回退 `otterId.slice(0, 8)` 短 ID。通知语义、拒绝行为、链收敛逻辑均不变——纯展示层修复。

## 影响范围

仅「单委托防丢轮拒绝」这一条系统通知的展示文本。无路由、无并发语义变更。

## 设计取舍

| 取舍 | 决策 | 替代方案 | 理由 |
|---|---|---|---|
| 解析失败兜底 | 回退短 ID（前 8 位） | 回退完整 UUID / 跳过通知 | 短 ID 可定位且不占行；跳过通知违反「显式拒绝而非静默丢」原则 |
| 獭名来源 | 复用引擎已有 queryOtter 依赖 | 新增参与者查询通道 | 引擎内多处（L400/653/699/721）同路径解析，无新依赖 |

## 验证

- `tests/usecases/conversation/dispatch-chain-delegation.test.ts`：既有断言更新为獭名形态；新增用例「獭名解析失败时通知回退短 ID（不裸抛全 UUID）」——9/9 通过
- `npx tsc --noEmit` 通过

### 失败用例证据（bugfix）

- 修复前：通知正文为 `目标海獭（45511db0-0194-41c7-8566-718fec57ef71）…`（对话 a23f0f4a 2026-12-10 07:07 系统消息，搭档目击现场）
- 修复后：测试断言 `目标海獭「小獭-otter-2」…`（獭名）与 `目标海獭「otter-1」…`（回退短 ID）均通过

## 改动范围

| 文件 | 操作 | 说明 |
|---|---|---|
| src/usecases/conversation/dispatch-chain-engine.ts | M | notifyDelegationRejection 解析獭名 + 回退短 ID |
| tests/usecases/conversation/dispatch-chain-delegation.test.ts | M | 断言更新 + 新增回退用例 |
