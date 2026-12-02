---
id: F20261202dexdp
title: "download_exec 数据流区分——引号感知掩码 + -c/-e 字面量解析放行（纯结构性分界）"
summary: "守卫拆管道不感知引号，导致 curl|python3 -c \"本地解析字面量\" 被当「远程脚本直接执行」拦（12-01/12-02 案发 11 条）且引号内数据文本误触规则（第 12 例：纯 grep 命令被拦）。修复：拆链前引号感知掩码（成对引号内内容不参与语法拆分）+ python -c/node -e 后紧跟成对引号的段判为数据解析正道放行；无 -c 直连、bash/sh -c、perl/ruby -e、进程替换保持拦截；零内容扫描（搭档原则「不允许叠加判断规则」）。连带政策翻转：原 mustBlock 固化的 24 条「fetcher→解释器字面量」负门按 v2 拍板翻转为放行。"
change_type: bugfix
capability_test: "n/a: 守卫行为回归由 tests/guard/replay/ 全量用例承载（270+ 条），非 capability 目录场景"
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
created_at: 2026-12-02
issue: 2082
tags: [guard, bash-safety-guard, download_exec, data-flow]
modules:
  - src/frameworks/agent/bash-safety-guard.ts
  - tests/guard/replay/cases-2026-12-02.ts
  - tests/guard/replay/cases-2026-10-29.ts
  - tests/frameworks/agent/guard-intercept-classify.test.ts
causal_links:
  - "F20261030gcfbx（guard-v4 黑名单两层架构——本次精化的宿主）"
  - "#1853/#1834（11-10 误拦案——当时定性「政策 BLOCK」固化负门，本次政策变更翻转）"
  - "F20261015gsub（守卫定位收敛——「聚焦常见 bash 拦截」方向锚）"
intent:
  problem: "download_exec 无法区分「管道进本地解析代码」与「下载执行远程脚本」，单日 10+ 条解析型误拦；且守卫拆管道不感知引号，命令内数据文本（引号内 ;|curl 字样）被当语法拆段（纯 grep 命令被拦）"
  expected_effect: "curl|wget → python -c/node -e 本地字面量（成对引号）形态全部放行；无 -c 直连/bash -c/perl -e/进程替换保持拦截；回放库全绿（含 24 条政策翻转用例）"
  verify_by:
    type: behavior_check
---

# download_exec 数据流区分（F20261202dexdp）

## 决策背景

搭档 2026-12-02 提醒核对守卫核心原则（原话：「只拦明确的，放通其余」），原则锚点：

- 11-17 原话（entry 0f41582e）：「bash守卫我的原则就一条，明确的才拦，不明确的一律放通；**不允许叠加判断规则！**如果无法明确，那就必须放开！」
- 11-18 原话（entry 37b6fdca）：「bash守卫是 明确拦，不明确的必须放通」
- 10-15 方向锚（F20261015gsub）：「bash 守卫要聚焦在常见的 bash 拦截，而不是绞尽脑汁去拦截 ai 各种绕来绕去的脚本」

#2082 方案 v1 含「危险原语兜底扫描」（代码体内容扫描），按原则自查判定违背「不允许叠加判断规则」——v2 删除内容扫描，改为纯结构性分界，搭档 2026-12-02 卡片回执拍板 approve_v2。

## 根因（两层，排查实证）

1. **判定层**：`pipeToInterpreterHit` 的 `interpreterRe` 把 `python3 -c "<字面量解析代码>"` 一律当「解释器直连」命中——`curl | python3 -c "json.load..."` 被拦。案发 12-01/12-02 共 11 条（issue #2082 案发现场）全此型。
2. **拆分层（第 12 例现场，排查新发现）**：链/段拆分 `split(/&&|\|\||[;&\n]/)` 与 `split("|")` 不感知引号——引号内 `;` `|` `curl` 字样被当真实语法拆段。实证：纯 grep 命令（模式串含 curl/python3 字样）被拦。

**v1 方案失效点**：issue 原假设「对 -c 代码体做二次扫描」在不感知引号的拆分现实下不成立——代码体在判定前已被 `;` 切碎；且内容扫描本身违背搭档原则（v2 删除）。

## 方案（v2，纯结构性分界）

### 改动 1：引号感知掩码 `maskQuotedLiterals`（bash-safety-guard.ts）

- 成对单/双引号内内容替换为空格（bash 语义：双引号内 `'` 是字面量、`\"` 转义跳 2 字符；单引号内无转义）
- 未闭合引号：只掩配对闭合部分，未闭合段维持原文拆分（保守方向，可被现有规则照旧拦）
- 掩码文本用于链/段拆分与 fetcher/interpreter 判定——引号内字样不再误触

### 改动 2：`-c/-e` 字面量数据解析正道 `isSafeDataParseSegment`

- 结构条件（掩码文本上检查）：`python`/`python3` + `-c` 或 `node` + `-e` 后紧跟**成对引号** → 排除出 interpreter 判定（放行）
- 字面量判定在**原文**上：双引号体内含 `$`/反引号 → 非字面量（shell 仍求值）；引号对之后尾段含 `$`/反引号 → 非字面量；单引号体恒字面量
- 引号不闭合/无引号对/尾段拼接 → 不算安全段 → 维持拦截（保守）
- **代码体内容不扫描**（搭档原则「不允许叠加判断规则」）——见下方「已知洞与取舍」

### 拆链拆段 `collectInterpretationSegments`

- 拆链后拆段：单个 `|` 是管道（跨段配对）；`;` `&` 换行与 OR 运算符 `||` 是链断（已收集段清空，互不配对）
- 掩码等长替换，段记录原文偏移——字面量判定按同偏移回原文切片
- 回归修正：delta 首版把 `||` 误当管道配对（`curl … || python3 /tmp/local.py` 被误拦），现已按旧实现 `/&&|\|\||[;&\n]/` 的链断语义对齐，并加 allow 钉

### 保持拦截（结构性明确面）

无 `-c` 解释器直连、`bash/sh/zsh -c`、`perl -e`/`ruby -e`、进程替换 `bash <(curl)`、`python -m json.tool` 既有排除不变。

## 守卫宪法三问（生长规则答卷）

1. **挂哪层？** L4 防绕过（bypass_guard），download_exec 判定精化——不新增 ruleId、不改文案，`guard-intercept-classify.ts` 指纹表无需同步（已核对）。
2. **carve-out 是什么？** `-c/-e` 本地字面量数据解析 = 良性用例正道（代码体在命令文本内全文可审阅、healing 台账全程可审计）；引号内数据文本（掩码）= 命令内数据文本正道。
3. **退役条件？** 量化：合入后 30 天，`download_exec` 拦截事件中解析型误拦占比 ≤5%（healing_events 按 ruleId 统计）**且**放行面零远程注入事故 → 判定固化；若出现注入事故或误拦占比回升 → 回收收紧（每日体检跟踪，到期 2027-01-01）。

**退役收敛三问**：旧规则冗余——无（纯精化）；正则净增 +1（安全段判定），理由：放行判定无法用现有模式表达；指纹表——ruleId/文案不变，已核对无需同步。

## 政策变更翻转（连带影响，显式记录）

本次判定精化翻转了存量固化口径——**25 条测试调整，全部在 PR diff 内可溯**：

| 类别 | 数量 | 处置 |
|---|---|---|
| mustBlockCases 中「fetcher→python3 -c/node -e 字面量」负门（healing 99f96502/77af0d06/93eb6f5d/733b8843/61ecaeb5/dda4e3ab/9104da8c/3a9e0cec/eec741af/f57c88c1/84b50fe5/8f092697/7f8305e6/79cd0623/2a658702/cebb3764/534610df/22a5164b + 2026-11-11 日报实录 6 条） | 24 | 从 mustBlockCases 移除（cases-2026-10-29.ts），代表样 5 条重建进 cases-2026-12-02.ts allow 组（含 9104da8c node -e 起本地服务形态），完整清单见新文件头注释 |
| guard-intercept-classify.test.ts env 变体探针（VAR=1/-i/--ignore-environment 三条原用 `-c 'x'` 当参数填充） | 3 | 探针改无 -c 直连（测试意图「env 形态识别仍拦」完整保留，仅参数表达随政策调整） |

**取舍呈明**（拍板已确认）：`curl | python3 -c "import os; os.system(写死命令)"` 形态将**放行**——字面量代码可审阅，属行为层越轨非远程注入面；cases-2026-12-02.ts 含取舍钉用例（source 标注「v2 取舍钉」），未来翻转此钉 = 政策再变更须搭档重新拍板。

## 已知洞与取舍（显式披露）

**洞：`-c/-e` 字面量代码体可拿 stdin 当代码执行**

`curl … | python3 -c "exec(sys.stdin.read())"` 这类命令里，本地字面量只是 bootstrap，真正执行的仍是未经审阅的远程 stdin。它与数据解析（`json.load(sys.stdin)`）在**结构上无法区分**——区别仅在代码体的语义。

- 尝试过的收紧（delta 首版：stdin 消费 + 动态执行原语双条件）**不成立**：原语词表恒可绕（`Function(s)()` 无 new、`(0,eval)(s)` 间接、别名 `x=exec; x(…)` 三种形态经真实入口实证全部逃逸），追问即无限叠规则——正是搭档原则「不允许叠加判断规则」所禁止的模式。
- 结论：按「不明确的一律放通」**放通**。这是 v2 纯结构性分界的逻辑必然，不是新裁量。
- 同类等价通道 `curl -o /tmp/x && python3 /tmp/x`（下载落盘再执行）本就不在 download_exec 管辖面——守卫从未声称封堵所有远程执行通道，其收入面是「下载即执行」这一明确形态。
- 兜底：命令全文在 healing 台账可读、代码体可审阅、直观可疑形态需人工/审视獭判断。
- 登记：`docs/designs/bash-guard-constitution.md` 已知洞表；**翻转 (= 收紧) 须搭档重新拍板**。

## 验收标准（断言化）

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 案发形态放行 | `npx vitest run tests/guard/replay/replay.test.ts` | dexdpAllowCases 18 条全绿（GitHub API 解析/网页提取/本机 API/for 循环/node -e/引号盲区钉/已知洞钉/OR fallback 钉） |
| 负门保持 | 同上 | dexdpBlockCases 13 条全绿且 reasonContains「下载即执行」（无-c直连/进shell/bash -c/进程替换/引号未闭合/-c 无参/perl -e/命令替换/变量代码体/空引号拼接/pipe 本地脚本） |
| 存量零回归 | 同上 | falsePositive 26 + mustBlock 113 + daily 19 全绿（replay 276/276） |
| 分类回归 | `npx vitest run tests/frameworks/agent/guard-intercept-classify.test.ts` | 28/28 全绿（含 env 变体探针调整后） |
| 类型检查 | `npx tsc --noEmit` | exit 0 |
| 30 天退役条件 | healing_events 按 ruleId=download_exec 聚合（每日体检） | 解析型误拦日均 ≤1 且零注入事故 |

## Verification（bugfix 失败用例证据）

**修复前**（基线 9a8257cd2 行为）：案发样式 A `curl -s "https://api.github.com/.../pulls/2068/reviews" | python3 -c "import json,sys; d=json.load(sys.stdin); print(len(d))"` → **BLOCK download_exec**（healing 事件 38a553d0 等 11 条实录，data/guard-replay-candidates-2026-12-01.json；第 12 例纯 grep 命令同被拦，gen12 排查实录）。复现：`git stash` 后跑 `npx vitest run tests/guard/replay/replay.test.ts` → dexdpAllowCases 全数红（守卫返回 block）。

**修复后**：同命令 ALLOW；`npx vitest run tests/guard/replay/replay.test.ts tests/frameworks/agent/guard-intercept-classify.test.ts` → **304/304 全绿**（replay 276 + classify 28）。

复现步骤：worktree 内 `npx vitest run tests/guard/replay/replay.test.ts tests/frameworks/agent/guard-intercept-classify.test.ts`。

**环境注记（pre-existing 声明附证据）**：全仓首跑 5 条失败（durable-model-visible / memory-vec-hygiene ×4）根因为 worktree 缺 dist 编译产物（ERR_MODULE_NOT_FOUND dist/src/...，与本次 diff 无关——diff 仅 src/frameworks/agent/bash-safety-guard.ts + tests 三个文件）；`npm run build` 后复跑 6/6 全过。基线对照证据：失败报错均为 dist 路径缺失，非判定行为差异。

## 最简实现检查

已过：拆链前掩码（一个预处理函数）+ 段级结构判定（一个正则）= 两处新增，无新依赖、无新文件（src 侧）；替代方案（解析器级 shell 词法分析/引号感知拆分器）复杂度数量级更高且超出「常见 bash 拦截」定位锚——确认已最简。

## 影响面自检

- 守卫宪法「已知洞」表：新增两条目——「命令结构层 vs 引号内数据文本不分」标注已修复；「`-c/-e` 字面量代码体可执行 stdin」标注开放（原则内放通，翻转须搭档重新拍板）
- #2082 issue 验证断言 2 按拍板修订（原「os.system 注入用例仍拦」→ v2 放行，取舍已呈搭档确认）
- 日报体检的 download_exec 统计口径不变（ruleId 不变），30 天退役条件进每日体检跟踪
- 无旧代码引用残留：maskQuotedLiterals/isSafeDataParseSegment 为新增内部函数，无外部消费者
