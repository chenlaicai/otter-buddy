---
id: F20261208yldmg
title: 发言链同目标 pending hop 合并：忙碌獭不再被旧回执反复补点
summary: 链引擎对同一目标獭的排队唤醒做合并——目标已有 pending hop 时，新 yield 只刷新归因（yieldEntryId 取最新），不追加冗余 hop。修复「大獭 yield 给搭档后仍被旧回执反复唤醒空转」。
doc_type: feature
change_type: fix
tags: [dispatch-chain, yield, coalesce, wake-storm]
modules: [src/usecases/conversation/dispatch-chain-engine.ts]
capability_test: "n/a: 纯调度层去重，无 prompt/行为触发语义变更；行为断言见单元测试"
created_at: 2026-12-08
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
from: [F20261203yldfx]
intent:
  problem: "回执密集场景（多只小獭多次 yield 回同一獭）下，链引擎按 yield 条目独立排 hop、同目标不合并；目标忙碌时唤醒积压，每次 yield 给搭档后立刻被下一条旧回执补点，醒来读到同一份上下文空转发言（《提示词优化》对话 2026-12-08 实证：5+7 次空唤醒）。"
  expected_effect: "目标忙碌期间到达的多个 yield 回执只保留一次补点，归因刷新为最新已提交 yield 条目；目标空闲时首个 yield 仍立即唤醒（#2109 语义不变）；运行期间到达的新 yield 仍保留补点，不被合并吞掉。"
  verify_by:
    type: behavior_check
---

# 发言链同目标 pending hop 合并

## 背景与边界

2026-12-08，搭档在《提示词优化》对话（0cb63991）目击：大獭每次都 yield 给了搭档，却反复继续发言。排查结论（本对话《严重问题》）：

- 一条发言链（traceId 单一）从用户消息点燃后活了 1h46m；链的寿命不看 yield 给谁，只看排队 hop 是否排空（`dispatch-chain-engine.ts` 主循环 `while (pending.length || running.size)`），yield 给 user 被过滤、不产生新 hop 但也不结束链。
- 检视獭/盲读獭先后 7 次 yield 回大獭，每次提交都按「交棒条目」独立排一个 hop（F20261203yldfx #2109 的按条目独立派发，去重只按 yield 条目 ID，不按目标獭）。
- 同一目标同时只许一个在跑（`takeRunnableHops`），其余排队。大獭持续在忙（含 wait(600) 等人），7 个唤醒全部积压；每次大獭 yield 给搭档，链未死，下一个积压唤醒 ~150ms 内补点。
- 补点醒来的大獭读到的是同一份无新增上下文，只能说「还在等你」再 yield——循环 5 次（下午）+ 7 次（晚间），每次烧一次 invoke 并打扰搭档。

证据锚点：invokes 表同一 pid 51526（排除进程重启重燃）、metadata.yieldEntryId 全部指向 07:30–07:48 的旧 yield 条目（seq 413/425/429/437/446）、该时段无任何小獭新发言。

本次只改链引擎的排队合并，不改 #2109 的空闲立即唤醒语义、不改失败回传（settleHop 的 next hop 不参与合并）、不改 yield 条目本身的落账。

## 设计取舍

- **合并点放在 hop 入队处（`executeChainInner` 的 yield 事件分支）**，不在 `routeCommittedYield` 内部——后者拿不到 pending 队列。同目标已有 pending hop 时整体替换为新 hop（yieldEntryId/深度/链目标取最新），但 `assignmentRole` 与 `steerText` 取「新 ?? 旧」：角色是审视轮次的结构化记账字段，被普通回执冲掉就丢了一轮审视，不能由「醒后重读对话」补回；护栏提示同理不丢。
- **只合并 pending，不动 running。** 目标正在运行时到达的 yield 仍需保留一个补点 hop——运行中的 invoke 上下文快照先于新 yield，补点是新信息被看到的唯一保证（有测试钉住）。
- **失败回传 hop（returningFailure）不参与合并**：它携带防重复回传标记，被普通回执整项覆盖会让失败静默消失且失去防再回传保护；合并匹配时显式跳过，两个 hop 各自存活（有测试钉住）。
- **归因取最新而非最早**：hop 的 yieldEntryId 只作 track_work 记账锚点，被唤醒的 invoke 读的是当前全量条目上下文，取最新已提交条目更贴近「最后一次叫醒它的原因」。
- **机制判定：narrow-fix（修法决策树①，既有机制语义内修）。** 不新增通道/守卫/队列，只在既有 pending 结构上加一条去重不变量：「同一目标獭至多一个排队唤醒」。机制预算四问：①决策者不变（路由归属不变，只去重冗余唤醒）；②机械托底（去重在引擎代码内，不靠獭自觉）；③深潜成本下降（搭档不再被「灵异唤醒」干扰，invokes 表归因仍完整）；④无新机制，无退役条件问题。

## 验收标准

| 场景 | 操作（worktree 根运行） | 预期结果 |
|---|---|---|
| 忙碌目标多次回执合并（事故回归） | `npx vitest run tests/usecases/conversation/dispatch-chain-engine.test.ts -t "目标忙碌期间"` | 3 次回执只补点 1 次；补点 hop 归因 = 最新已提交条目 |
| reviewer 派工不被普通回执吞掉 | 同文件 `-t "reviewer 派工不被后到普通回执吞掉"` | 合并后 hop 保留 assignmentRole=reviewer |
| 失败回传不被覆盖 | 同文件 `-t "失败回传 hop 不被"` | returningFailure hop 与普通 hop 各自存活、各醒一次 |
| 运行期间新 yield 不被吞 | 同文件 `-t "目标运行期间到达"` | owner 共唤醒 2 次，补点归因 = 新 yield |
| 全量回归 | `npx vitest run tests/usecases/conversation/` | 40 文件 604 用例全绿 |

## 验证

- 修复前失败证据：stash 业务代码后单测 `目标忙碌期间` 失败——owner 被唤醒 4 次（initial + 3 次积压），期望 2 次。
- 对抗审视首轮（检视獭-2141，独立红绿对照）确认主事故修复有效，另发现两项合并边界缺陷（reviewer 角色被普通回执吞掉、失败回传 hop 被覆盖）；delta 修复为两者各补回归用例——stash 新业务代码后两例均失败、恢复后通过（红绿对照成立）。
- 全量 conversation 套件（40 文件）与全仓 vitest（567 文件 7392 用例）绿；`npm run build` 通过。
- 已过最简检查：合并逻辑为入队处一次 findIndex + 替换，无新数据结构、无新配置项、无新文件。
- Golden Gate: n/a（硬代码调度逻辑，无 prompt/skill/协议层变更）。
