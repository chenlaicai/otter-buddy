---
id: F20261202qbaln
doc_type: feature
change_type: fix
capability_test: "n/a: 纯代码路径（rate-limit-error 识别正则 + 首哑信号上游判定），非 prompt/skill 软代码，无 LLM 行为 golden 场景可跑；验证载体 = rate-limit-error.test.ts 新增 3 用例（修复前红/修复后绿）+ first-dumb-detection / agent-invoker-first-dumb / context-overflow-error 既有用例零回归 + tsc 0 error + 全量 vitest 对照基线"
title: "智谱 1113「余额不足/无可用资源包」归一为配额耗尽：修复首哑信号被瞬时限流误判短路"
summary: "2026-12-02 GLM 渠道报 429 code 1113「余额不足或无可用资源包,请充值」，matchRateLimitError 只认英文 insufficient balance / 配额耗尽中文字样，判为瞬时限流（exhausted=false）→ orchestrator 首哑判定前提不成立 → 新建小獭首次 invoke 哑火时 _firstDumb 不挂、大獭不被唤醒。修复＝QUOTA_EXHAUSTED_PATTERNS 补中文族（余额不足 / 无可用资源包 / [1113] 前缀 / \"code\":\"1113\" 字段），其余行为零改动；同时让该族回归 11-19 边界（exhausted=true → severity low + born-resolved + 不入 C3）。"
intent:
  problem: "GLM 渠道余额/资源包耗尽时返回 429 code 1113 中文文案，识别表缺中文 pattern，被归为瞬时限流；首哑机制（F20260916fst4）以 exhausted=true 为前提，于是首哑信号不触发、大獭不被唤醒，搭档只能手动重启小獭。今日实测 6 条 1113 错误全部误分类，其中 3 只小獭首哑（隔离獭/检视獭-codex/检视獭-2094）。"
  expected_effect: "同一错误串（含 [1113][余额不足或无可用资源包,请充值。]）matchRateLimitError 返回 exhausted=true；首哑场景（count=1 + small + exhausted）重新触发大獭唤醒；普通 429（含 request_id 含 1113 片段）仍判瞬时限流、不误伤。"
  verify_by:
    type: behavior_check
    assertions:
      - "新增 3 用例修复前红（expected false to be true / 返回 null）/ 修复后绿"
      - "真实错误串实跑：real → {exhausted:true}；fakeTimestamp(request_id 含 1113) → {exhausted:false}；bare [1113] 正文 → {exhausted:true}；normal429 → {exhausted:false}"
      - "首哑链路既有用例零回归（first-dumb-detection 5 + agent-invoker-first-dumb 10 + context-overflow-error 11）"
created_in_conversation: 3e928c99-db1c-4683-94d0-8fe831bf6303
created_at: 2026-12-02
tags: [rate-limit, quota, first-dumb, glm, error-classification]
modules:
  - src/usecases/conversation/agent-turn-orchestrator/rate-limit-error.ts
  - src/usecases/conversation/agent-turn-orchestrator/orchestrator.ts
  - src/interface-adapters/agent-runtime/agent-invoker.ts
---

## 预注册（排查阶段，HARKing 防护；本次如实记录）

- 我预期根因方向是：首哑检测/信号消费链路被改动或 gate 掉（代码里 `_firstDumb` 缺失/永不挂）。
- 验证标准是：types/orchestrator/invoker/bootstrap 中任一环缺失，或消费分支被条件短路。
- 若证据指向错误分类（`matchRateLimitError` 输出）则立即放弃原预期——实测正是此方向反转。

**预期 vs 实际**：偏离。链路代码完好（types.ts:111 / orchestrator.ts:347-362 / agent-invoker.ts:625-631 / platforms.ts:322 全在场，11-26 仍有 `[first-dumb] big otter dispatched` 成功日志），断点在更上游——错误分类把 1113 余额不足判成瞬时限流，首哑判定前提 `match?.exhausted` 不成立。

## 问题现象

搭档体感「首獭哑火重启的机制无了」。实测现场（对话 82f71e1a「linky」，2026-12-02）：

| 时间 | 事件 |
|---|---|
| 04:39:21 | 新建「隔离獭」（small，count=1） |
| 04:39:35 | 首次 invoke |
| 04:39:54 | 失败：`429 {"type":"rate_limit_error","code":"1113","message":"[1113][余额不足或无可用资源包,请充值。]"}` |
| 04:39:54 | 系统条目落「瞬时限流（SDK 重试耗尽）」；无 `[first-dumb]` 日志、大獭无 dispatch |
| 04:40:44 | 搭档手动 restart |

影响面：当日 entries 中 6 条 `[1113]` 错误全部被判瞬时限流；其中小獭首哑 3 例（隔离獭、检视獭-codex 03:34、检视獭-2094 03:41）全部未触发首哑信号。GLM 渠道处于余额/资源包耗尽状态时，所有 glm/glm-flash 新小獭首哑都会静默。

## 根因分析（附 file:line）

1. `src/usecases/conversation/agent-turn-orchestrator/rate-limit-error.ts:31-43` `QUOTA_EXHAUSTED_PATTERNS`：中文只认「配额[耗尽/用尽/超限]」「使用上限」「每周/每月上限」，英文有 `insufficient balance` / `arrearage`——**没有中文「余额不足」「无可用资源包」**。
2. 同文件 `matchRateLimitError`：未命中 exhausted → 靠 `\b429\b` 归为 transient（exhausted=false）。
3. `orchestrator.ts:347-362`：首哑判定包在 `if (match?.exhausted)` 内——前提不成立即短路。
4. `agent-invoker.ts:625-631` → `handleFirstDumbSignal`：消费点完好，但永远收不到信号。

实证（修复前实跑）：

```
$ npx tsx /tmp/check-match.ts
{"exhausted":false} <- Durable turn unanswered: model_error ("429 ... [1113][余额不足或无可用资源包,请充值。] ...")
null                <- [1113][余额不足或无可用资源包,请充值。]
{"exhausted":false} <- 429 余额不足
```

## 修复

`QUOTA_EXHAUSTED_PATTERNS` 增 4 条（`rate-limit-error.ts`）：

```ts
/余额不足/,                       // 智谱 1113 中文文案
/(无可用资源包|可用资源包[^\n]{0,6}(耗尽|用完))/,  // 同族中文变体
/\[1113\]/,                       // 智谱余额包耗尽 code 文案前缀（不裸匹配数字：request_id 可能含 1113 片段）
/"code"\s*:\s*"?1113"?(?![0-9a-zA-Z])/i,  // JSON code 字段形态兜底（右边界：11130 / 1113abc 段位不命中）
```

**为何不裸匹配 `1113`**：request_id / 时间戳（如 `20261113…`）可能含该数字片段，裸匹配会把瞬时限流误判成终态。两条 `1113` pattern 都带边界：`[1113]` 靠方括号，code 字段形态靠 `(?![0-9a-zA-Z])` 负向前瞻；负向性质已由单测锁定（`request_id` 含 1113 / `11130` / `1113abc` 三输入 → exhausted=false）。

## 机制判定（修法决策树）

- 修法路径：**决策树①（既有语义内补漏）**——只扩既有识别表，无新配置/新状态/新定时/新信号/新持久化/新决策分支/新跨模块路径，清单逐项未命中 → `Modification-Class: narrow-fix`。
- 语义一致性：修复后该族落 `exhausted=true` → severity low + born-resolved + 不入 C3（F20261119quota 边界）。修复前它们反而是 medium+open——本次修复顺带把 1113 族拉回 11-19 搭档边界内，不新增报警面。
- 关联路径核对：`scheduler-service.ts:2361` 同样消费 `matchRateLimitError` 且以 `exhausted=true` 判「终态配额耗尽换模型」——修复后余额不足会命中该路径，属期望行为（余额不足不可自愈，换模型正是对的），非破坏。

## 失败用例证据（bugfix）

修复前（新增 3 用例，其余 13 既有用例通过）：

```
FAIL rate-limit-error.test.ts > 智谱 1113 余额不足（余额包耗尽）判配额耗尽 ...
FAIL rate-limit-error.test.ts > 裸 1113 余额不足正文（无 429 前缀）仍判配额耗尽
FAIL rate-limit-error.test.ts > 无可用资源包字样判配额耗尽
AssertionError: expected false to be true   （第 3 例；前两例分别为 exhausted=false / null）
 Tests  3 failed | 13 passed (16)
```

修复后：

```
✓ tests/usecases/conversation/agent-turn-orchestrator/rate-limit-error.test.ts (18 tests)
✓ tests/usecases/conversation/agent-turn-orchestrator/context-overflow-error.test.ts (11 tests)
✓ tests/usecases/conversation/agent-turn-orchestrator/first-dumb-detection.test.ts (5 tests)
✓ tests/interface-adapters/agent-invoker-first-dumb.test.ts (10 tests)
 Test Files  4 passed (4) / Tests  42 passed (42)
```

端到端语义实跑（修复后）：

```
real(1113 余额不足)                     {"exhausted":true}
fakeTimestamp(request_id 含 1113 片段)   {"exhausted":false}
bare([1113] 正文，无 429 前缀)           {"exhausted":true}
normal429                              {"exhausted":false}
```

## 验收标准（可机械验证）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 1113 实测错误串 | `npx vitest run tests/.../rate-limit-error.test.ts` | 3 条新增用例 PASS，exhausted=true |
| 不误伤（request_id 含 1113 / code 段位 11130、1113abc） | `npx vitest run tests/.../rate-limit-error.test.ts` | 新增负向用例 PASS，exhausted=false |
| 首哑链路无回归 | `npx vitest run tests/usecases/conversation/agent-turn-orchestrator tests/interface-adapters/agent-invoker-first-dumb.test.ts` | 全绿 |
| 类型检查 | `npx tsc --noEmit` | 0 error |
| 全量回归 | `npx vitest run` | 无新增失败（2 文件 5 用例 pre-existing，见下） |

## 检视处置（首轮，检视獭-2098 / codex）

| 发现 | 判定 | 处置 |
|---|---|---|
| F1 严重：分支落后 main，CI check 闸失败、其余代码闸全 skipped | 接受 | rebase origin/main（吸收 #2096），CI 重新触发后必须全绿 |
| F2 严重：`npx tsc --noEmit` 0 error 不可复现（worktree node_modules 1.6.1 vs 分支 pin 1.5.0） | 接受（归因同上） | rebase 后分支 pin 与 node_modules 一致，重新实跑 tsc 并更新 PR 证据 |
| F3 建议：「不误伤」无测试锁定，验收表映射不成立 | 接受 | 补 2 条负向用例（request_id 含 1113 / code 段位 11130、1113abc），验收表改为映射新用例 |
| F4 建议：风险段低估调度路径代价（restart 换模型 + 24h 提示） | 接受 | 风险段按 file:line 量化改写（`scheduler-service.ts:2361` / `tool-factory.ts:583`），并写明修复后该路径是期望行为 |
| F5 建议：`"code":"1113"` 无右边界，11130/1113abc 误命中 | 接受 | pattern 加 `(?![0-9a-zA-Z])` 负向前瞻，负向用例锁定 |

## 最简实现检查

已过：只扩既有正则数组 4 条 + 单测 3 条，无新增函数/文件/依赖；未引入配置开关或状态机。已评估「整表重构为 code 映射表」——超出本 bug 修复语义（属于识别层重构），留作后续如需再议。

## pre-existing 失败（证据）

全量 vitest：`3 failed | 556 passed (559)`，`5 failed | 7234 passed`。失败用例全部落在 `tests/scripts/memory-vec-hygiene.test.ts`（4 例：apply 安全护栏/WAL-only 备份）与 `tests/frameworks/agent/durable-runtime.test.ts`（1 例：SIGKILL 重开，需 dist 产物）。

基线对照证据：同 worktree `git stash -u` 后（干净 origin/main）复跑这两文件——

```
Test Files  2 failed (2)
     Tests  5 failed | 22 passed (27)
```

——与改动后完全同型，与本次变更无关。

## 影响面 / 风险 / 回滚

- 影响：仅 1113 余额不足族从「瞬时限流 medium+open」改为「配额耗尽 low+born-resolved」；首哑场景恢复唤醒大獭。
- 风险（误伤代价已按检视意见量化，不是「多一条文本建议」）：
  - ①「余额不足」若出现在非配额语义——三条消费路径的实际代价：orchestrator 首哑判定（新建小獭首哑会误唤醒大獭一次）、`scheduler-service.ts:2361` `tryQuotaExhaustedFallback` 会 `restartSession` 重启执行獭并换 fallback 模型（每任务 1 次预算 `MAX_QUOTA_FALLBACK_RETRIES`，不团灭）、`tool-factory.ts:583` create_otter 前置 24h 改派提示。概率低（限流类错误上下文里该词指向资源耗尽），但代价是会话重启+换模型级别。
  - ②`/\[1113\]/` 与 `"code":"1113"` 对非智谱 provider 巧合命中——需同时出现在错误正文且带数字边界，概率极低。
  - 反向判断：修复后 1113 真实余额不足走上述路径是**期望行为**（余额不足不可自愈，换模型/重启正是对的），风险仅存在于文案被误用时。
- 回滚：revert 本 PR（单文件 pattern + 测试），行为回到修复前。

## 不做

- 不重构识别层为 code 映射表（超出 bug 修复范围）。
- 不改首哑判定口径（count===1 + type==='small'）与决策树（F20260916fst4 边界不变）。
- 不自动重启小獭（F20260916fst4 非目标：复活动作由大獭显式 restart_otter）。
