---
id: F20261228spkcl
title: speak 卡片围栏未正常闭合回执提醒与三场景回归测试（#2359）
summary: issue #2359 的三类症状中，A（SVG 图卡被拒但报「写在 speak 之外」）与 C（纯文本被同错连续误拒）经库内 invoke_events 取证与代码核对，均由 PR #2327（fe79d0921）移除的 speak/yield 硬拒闸造成，事发会话运行的是 #2327 合入前构建，主仓当前已无该硬拒逻辑；本次为 A、C 补显式回归测试固化。B（围栏误写 [/html-card] 或未闭合导致坏卡静默落库、后续正文与下一张卡被吞进同一 code 节点）在主仓仍存在，本次新增 hasUnclosedCardFence 判定并在 speak 成功回执附加非阻断提示，同时卡片契约补充闭合围栏规范。全程遵循搭档「软引导、不恢复硬拒」裁定。
change_type: bugfix
capability_test: "n/a：speak 成功回执附加文本提示与纯函数判定修复，由 vitest 单测与工具级测试覆盖（tests/interface-adapters/tool-helpers.test.ts、tests/interface-adapters/agent-runtime/tools/speak-card-fence-hint.test.ts）"
modules:
  - src/interface-adapters/agent-runtime/tools/tool-helpers.ts
  - src/interface-adapters/agent-runtime/tools/tool-factory.ts
  - src/interface-adapters/agent-runtime/tools/html-card-contract-tool.ts
  - tests/interface-adapters/tool-helpers.test.ts
  - tests/interface-adapters/agent-runtime/tools/speak-card-fence-hint.test.ts
created_at: 2026-12-28
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
intent:
  problem: "html-card 围栏误写 [/html-card] 或未闭合时，remark 按 CommonMark 把后续正文与其他卡片吞进同一个 code 节点，发言照常落库且回执只显示『已记录发言，继续工作』，模型无从感知卡片未正常渲染。另 #2359 报告的 A（SVG 卡）与 C（纯文本误拒）实为旧构建硬拒闸残留。"
  expected_effect: "含未正常闭合 html-card 围栏的 speak 照常落库成功（不硬拒），回执中明确附加含『未闭合』字样的非阻断提示；正常闭合卡片与纯文本发言回执不含该提示；A（含 SVG 卡）与 C（含卡 speak 后连发纯文本）场景回归测试常驻。"
  verify_by:
    type: behavior_check
---

## 三场景事实核查（DB `invoke_events` + git 历史取证）

| 场景 | 事发时间（UTC） | 库内实录与代码证据 | 当前主仓状态 |
|---|---|---|---|
| A：含 `<svg>` 图卡被拒、报「写在 speak 之外」 | 2026-12-24 03:24 | `tool_result` 报错为「检测到你把 ```html-card 卡片写在了 speak 之外的文本里」。报错源是 `validateSpeakBody` 旧硬拒分支（PR #2327 移除）；事发时间早于 #2327 合入（`fe79d0921`，`2026-12-24T18:42:17+08:00` = 10:42:17 UTC） | 已由 #2327 修复。本 PR 补 SVG 卡 + 同轮草稿含围栏的回归测试 |
| B：`[/html-card]` 闭合，坏卡静默落库 | 2026-12-24 13:45 | `speak` 落库后回执仅 `[系统控制信号] 已记录发言，继续工作。`；remark 解析确认 `[/html-card]` 不是闭合围栏，后续散文与下一张 ```` ```html-card ```` 开围栏行被吞进第一个 `code` 节点 `value` | 主仓仍存在 → 本 PR 新增非阻断回执提醒修复 |
| C：纯文本连续报「卡片写在了 speak 之外」 | 2026-12-24 15:12–15:13 | `b7279172` invoke 内 15:12:49 / 15:12:54 / 15:13:10 三次纯文本 `speak` 均收到旧硬拒报错；当时运行服务为 10:58（+08:00）重启的旧进程（早于 18:42 +08:00 的 #2327 合入），非「检测器状态残留」。旧 `validateSpeakBody` 只要助手消息缓冲 `turnText` 含 `html-card` 围栏且本次 body 无卡就硬拒 | 已由 #2327 修复（`validateSpeakBody` 对 `turnAssistantText` 不再拒收）。本 PR 补连续纯文本不硬拒的回归测试 |

## 方案与取舍

- **B 修法**：`tool-helpers.ts` 新增 `hasUnclosedCardFence(body)`，复用 `collectCardFenceNodes`（remark + remarkGfm 同一 parser，与投影/体积校验同源）取卡片 `code` 节点原文切片。两类判定命中其一即认为未正常闭合：
  1. 末个非空行（剥离块引用 `> ` 前缀后）不是与开围栏同字符、长度 ≥ 开围栏的纯围栏行 → 围栏延伸到 EOF 未闭合。
  2. 末行虽被后续裸围栏兜底闭合（CommonMark 规则下该裸围栏会闭合第一张卡），但 `node.value` 内已吞入另一张卡的开围栏行（`^\s*(`{3,}|~{3,})html-card(?:-play)?(?:\s|$)`）→ 说明中间漏了闭合，后续卡片被吞。
- **不选正则全文扫 ```html-card 配对**：无法处理四反引号内嵌三反引号、块引用/缩进容器与波浪线围栏，且会与 remark 口径分裂。
- **最简实现检查**：已复用既有 `collectCardFenceNodes` 与 `buildSpeakSuccessResponse` 的 `cardOutsideHint` 提示拼接位，无新增依赖、无新增状态、无新增文件抽象。
- **机制判定前置**：本改动新增的是纯函数布尔判据与成功回执中的一段提示文本，不新增任何拦截/阻断闸、不读写跨调用状态，不改变「发言必定落库」的既有语义；全部机制识别检查点（硬门/阻断/状态机/预算）均未命中，按既有提示机制内窄修处理。`Modification-Class: narrow-fix`。
- **负向边界**：已正确闭合的卡内即便出现 `[/html-card]` 字样，只要闭合围栏本身有效且未吞入其他卡开围栏行，不误报；`html-card-reply` 围栏不在检测范围；无 `position` 偏移时 fail-open 不误报。
- **旧契约影响**：不破坏「空 body / 超 4 卡 / 超体积 / base64 仍硬拒」的既有规则；卡片契约文档同步补一行闭合围栏写法与未闭合回执提醒说明。

## 验收标准（可机械验证）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| B：未闭合/`[/html-card]` 围栏软提醒 | `npx vitest run tests/interface-adapters/agent-runtime/tools/speak-card-fence-hint.test.ts` | PASS：speak 落库成功（落库条目数 `createdEntries` 为 1、`isError` falsy），回执含「未闭合」与「html-card」 |
| 正常卡/块引用/嵌套不误报 | `npx vitest run tests/interface-adapters/tool-helpers.test.ts` | PASS：`hasUnclosedCardFence` 对正常闭合、四反引号正确闭合、块引用/缩进闭合均返回 false |
| A/C：SVG 卡与连续纯文本放行 | 同上两测试文件 | PASS：SVG 卡与 turnText 含残留围栏时的两次纯文本 speak 均 `validateSpeakBody === null` 且工具执行成功 |
| 负向：不恢复任何卡片外写/未闭合硬拒 | 同上 | PASS：所有软提醒用例 落库条目均被实际写入，正文原样落库 |

## 已知残留（非阻断）

- 提醒只在 speak 回执里给模型看，不主动改写已落库的坏围栏消息；模型若忽略提醒，搭档端该条仍按 CommonMark 原样渲染代码块（软引导裁定下的预期取舍）。
- A/C 根因修复 #2327 已合入，但运行旧构建的常驻会话需进程重启后才加载新工具代码；属部署生效范畴，非代码缺陷。

## 首轮对抗审视处置记录（review 6525462405，检视獭-2373）

- **建议 1（四反引号教学卡内嵌三反引号示例行误报）——采纳并修复**：原判定 2 对任意长度嵌套卡开围栏行都报警。改为吞卡开围栏行的围栏长度须 **≥ 外层开围栏长度**（`cardFenceLineRe` 复用构造），三反引号内嵌在四反引号教学卡里属 CommonMark 合法嵌套不再误报；同时先将 `<pre>...</pre>` 与 `<code>...</code>` 块整块剥离（`stripCardExampleBlocks`），块内演示代码不触发检查。补测试：`教学卡四反引号内嵌三反引号示例行不误报`（修复前红，修复后绿）。
- **建议 2（误闭合吞散文后被后续裸围栏兜底闭合漏报）——采纳并修复**：补第二判据——剥离 `<pre>/<code>` 后 `value` 内出现独立成行的 `[/html-card]` / `[/html-card-play]` 闭合标签即判未正常闭合（吞散文或仅含误闭合标签均被捕获；HTML 内联提及或 `<pre>` 内示例不触发）。补测试：`误闭合吞散文后被后续裸反引号围栏兜底闭合仍判未正常闭合`（修复前红，修复后绿）。同步补「正常卡后续跟普通代码块不误报」负向测试，三例 70/70 通过。
- 回读锚点：见本分支处置 commit（`tool-helpers.ts` `cardFenceLineRe` / `stripCardExampleBlocks` 与 `tool-helpers.test.ts` 新增 3 个 `it`）。

## 第二轮对抗审视处置记录（delta review 6525516330，检视獭-2373）

- **严重 1（上轮重构丢失 `m` 标志致经典吞卡漏报）——采纳并修复**：`cardFenceLineRe` 增加 `flags` 参数，多行 `node.value` 吞卡扫描显式传 `"m"`，单行闭合行检查保持默认无标志。新增「卡 A 有 body 后直接跟卡 B 开围栏（无 `[/html-card]`）」专项回归用例——在 `fece8a12` 上实测红（`false`），修复后绿（`true`），直接锁死判定 1 不再被判定 2 掩盖。
- **建议 1（四反引号教学卡内嵌完整演示块含独立行 `[/html-card]` 误报）——采纳并一并修复**：新增 `stripInnerMarkdownFences`，剥离 `value` 中不会闭合外层节点的内嵌 markdown 围栏块（内嵌块字符不同或长度小于外层开围栏），再跑 `[/html-card]` 判据。新增对应测试在 `fece8a12` 上实测红，修复后绿。
- 验证：`tool-helpers.test.ts` + `speak-card-fence-hint.test.ts` 共 75/75 通过；eslint `tool-helpers.ts` 0 问题；检视探针原样输入复放返回 `true`。
