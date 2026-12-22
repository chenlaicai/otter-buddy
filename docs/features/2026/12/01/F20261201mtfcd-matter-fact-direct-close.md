---
id: F20261201mtfcd
title: matter fact 型 WAITING_PARTNER 一步闭环，未补标 decision 闸不放宽
summary: transition_matter 迁移矩阵补 WAITING_PARTNER→CLOSED 行，宣告权守卫把 fact 分流（owner 携机器证据直关）从 DONE_PENDING_CONFIRM 对称延伸到 WAITING_PARTNER——搭档已裁决的事实闭环不再被迫两步绕行；未补标口径下 decision 型 owner 直关仍拒，拒绝文案附合法两步路径（补标 fact 视同声明为事实型——既有取舍，审计面 closure_kind 列 + resolvedBy + 翻案 CLOSED→OPEN 兜底）。
change_type: bugfix
tags: [matters, state-machine, fact-closure]
modules: [src/entities/matter/matter-transitions.ts, src/usecases/matter/transition-matter.ts]
created_at: 2026-12-01
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
causal_links: [F20261006mtlp, F20261019fckd]
intent:
  problem: "迁移矩阵无 WAITING_PARTNER→CLOSED 出边，fact 型（含搭档已裁决的存量 L2 件）从 WAITING_PARTNER 闭环被迫走两步：先 on_behalf_of=partner 迁 DONE_PENDING_CONFIRM 再 CLOSED——批量对账调用量翻倍，且第一步被迫声明「代搭档裁决」，与事实闭环语义混淆（#2069：healing 09f143b5/e16676d3/e10b392d 三次复现；现场：gen8 清账时连续两次非法迁移拒绝）。"
  expected_effect: "fact 型 L2 owner 携机器证据（#PR号/commit sha）可从 WAITING_PARTNER 一步直关 CLOSED；partner 裁决直关放行；L1 獭自关不变；未补标 decision/null 型 owner 直关仍拒且文案给出两步路径（裁决→确认）；补标 fact 视同声明为事实型（既有取舍，审计兜底）；非法迁移面不扩大。"
  verify_by:
    type: behavior_check
    evidence:
      - "npx vitest run tests/usecases/matter/ tests/frameworks/db/matter/：102 全绿（新增 WAITING_PARTNER 一步闭环组 12 用例：fact 一步成功×2、缺证据拒、未补标 decision 闸不放宽×2、null 保守、partner 亲裁/代执行、L1 自关、触发者守卫、补标钉边界×2）。"
---

# matter fact 型 WAITING_PARTNER 一步闭环，未补标 decision 闸不放宽

## 问题与范围

2026-11-26 三只不同獭处理 fact 型 matter 时撞上同一迁移摩擦（#2069 案发现场）：`WAITING_PARTNER → CLOSED` 不在合法迁移矩阵内，报错只提示非法、不列合法后继。带机器证据的 fact 闭环必须先 `on_behalf_of=partner` 迁到 `DONE_PENDING_CONFIRM` 再迁 `CLOSED`——SYSTEM.md 口径「机器可验证 → owner 可自行 fact 闭环，不呈搭档」与迁移矩阵实际行为不一致。

2026-12-01 gen8 清账时现场第三次复现：M-af96522e / M-9e2f2738 两件搭档已裁决的事项，WAITING_PARTNER→CLOSED 连续被拒两次，两步绕行后还需 `closure_kind='fact'` 补标才能直关。

修复范围（收窄）：
- `src/entities/matter/matter-transitions.ts`：矩阵补 `WAITING_PARTNER->CLOSED` 行
- `src/usecases/matter/transition-matter.ts`：宣告权守卫 `isDirectClose` 扩展两个起点态；decision 型拒绝文案附两步路径

不修：fact/decision 补标靠调用方声明的既有取舍（F20261019fckd 落地，审计面 closure_kind 列 + resolvedBy 留痕、搭档可翻案兜底）——本次对称延伸不引入新放宽，也不重设计既有信任模型。

## 方案

与 `DONE_PENDING_CONFIRM→CLOSED` 的既有分流（F20261019fckd）完全同构：

1. **矩阵行**：`WAITING_PARTNER->CLOSED`，`allowed: ['owner', 'partner']`——矩阵只声明谁能发起，语义分流在守卫。
2. **宣告权守卫**：`isDirectClose = (state ∈ {DONE_PENDING_CONFIRM, WAITING_PARTNER}) && to === 'CLOSED'`。L2 + 非 partner 时按 effectiveKind（补标优先）分流：fact + 机器证据（#PR号 / 7-40 位 hex sha，`hasMachineEvidence` 复用）→ 放行；decision/null → 拒，WAITING_PARTNER 起点的文案额外给出合法两步路径（partner 裁决 → partner 确认）。L1 与 partner 身份不拦（不变）。
3. **未补标 decision 闸不放宽**（issue 关闭标准硬约束）：owner 从 WAITING_PARTNER 直关未补标 decision/null 型仍被拒——证据不豁免判断型。补标例外（既有取舍，非本 PR 新增）：owner 可对存量件补标 closure_kind='fact' 视同声明为事实型，携机器证据直关——审计面 closure_kind 列 + resolvedBy 留痕 + 搭档翻案（CLOSED→OPEN）兜底；本次延伸补两条测试把该边界行为钉住（补标放行留痕 / 补标缺证据仍拒），并把各处「decision 闸不放宽」措辞收口为「未补标口径」。

## 验证

- 单测：`tests/usecases/matter/fact-closure.test.ts` 新增「WAITING_PARTNER 一步闭环（F20261201mtfcd，#2069）」组 12 用例——fact 一步成功（PR 号/commit sha/补标三形态）、缺证据拒、未补标 decision 型闸不放宽×2、存量 null 保守、partner 亲裁/代执行放行、L1 自关、非 owner 獭触发者守卫拒、补标钉边界×2（decision 存量补标 fact 放行留痕 / 补标缺证据仍拒）。
- 矩阵测试：`matter-state-machine.test.ts` 非法迁移用例表移除 `['WAITING_PARTNER', 'CLOSED']`（现为合法迁移，语义分流由专项组覆盖），其余 10 条非法迁移不变。
- matter 域全量 100/100 绿（2026-12-01 本地 vitest run）。

## 影响范围

`transition_matter` 工具与板上按钮扫描器共用本 usecase 单入口，行为变化即两者变化：
- 新放行面：WAITING_PARTNER→CLOSED（owner+fact+证据 / partner 任意 / L1 owner）
- 其余 16 条矩阵迁移、触发者守卫、幂等/并发语义零变化
- matter_sweep 停滞扫描不依赖本迁移路径，零影响

## 失败用例证据（bugfix）

修复前失败行为（现场复现，2026-12-01T07:34Z gen8 清账）：

```
transition_matter(M-af96522e, to=CLOSED, on_behalf_of='partner')
→ [错误] 非法迁移：WAITING_PARTNER → CLOSED 不在合法迁移矩阵内（F20261006mtlp §2）
transition_matter(M-af96522e, to=CLOSED)  # 两步绕行后
→ [错误] 宣告权拒绝：L2 matter 的闭环必须搭档确认（…本件不是 fact 型或未补标）
```

修复后通过（新增单测断言同路径）：

```
transition.execute({ matterId, to: 'CLOSED', actor: OWNER,
  resolution: '#2068 MERGED 9aefeb1b…' })
→ updated.state === 'CLOSED', resolvedBy === 'otter:<owner>'
```
