# Documentation

项目文档库。`features/` 存特性文档（F），`research/` 存研究文档（R）。

- [等待 PR 检查与一次性查询 workflow 状态](#wait-probes)

<a id="wait-probes"></a>

## 等 PR 检查与查询 workflow 状态

### 等 PR 检查：用 `wait` 的条件探针

`wait` 的 `until` 条件探针仅大獭可用。大獭可传入以下参数。把 `ONLINE_MACHINE_ID` 换成执行机列表中在线的机器 ID，`123` 换成 PR 号，`owner/name` 换成目标仓库。所选机器须有已认证的 `gh`（2.89 或以上），不会继承中枢的目录或认证。

```json
{
  "seconds": 120,
  "reason": "等 PR 检查给出结果",
  "machine": "ONLINE_MACHINE_ID",
  "until": "gh pr checks 123 --repo owner/name"
}
```

用普通检查表格，不加 `--json` 或 `--watch`：`wait` 自己轮询，`until` 只执行一条命令，不支持 shell 管道、引号和变量展开。

- **就绪**：退出码是 0，且完整表格至少有一项 `pass`，其余只能是 `pass` 或 `skipping`。全跳过不算通过。
- **确认未通过**：工具从检查表格确认失败或取消时会提前停止。按返回的检查项和链接确认结果；不能仅凭非零退出码断言 CI 失败。
- **未就绪或未知**：检查尚在排队或运行会在总预算内再探测。若退出码为 0 但表格不足以判定，工具会停止并报告未确认。**单次探测超时或未收到执行回执，不代表 CI 成功或失败**；本次等待结束。总预算耗尽也不等于 CI 失败。确需另查一次时，用下面的一次性查询核对实际状态，不用 Bash 循环或连续重试刷屏。

### 读一次 workflow run：用 `bash` 查询 GitHub

不能使用条件探针的协作者，如果有 `bash` 权限，也可以对同一仓库、同一 PR 做一次查询：用普通 `gh pr checks 123 --repo owner/name` 看 PR 检查，或用下面的命令读一次对应的 workflow run。未就绪则用纯计时 `wait`，不要在 Bash 中轮询。

用 `bash` 明确指定在线且已认证的 `machine`，单次执行以下命令；把 `123456789` 换成 **workflow run ID**（不是 PR 号），并填写实际仓库：

```sh
gh run view 123456789 -R owner/name --json status,conclusion
```

用返回内容判断：`status=completed` 且 `conclusion=success` 才表示该 run 成功；`completed` 配 `failure` 或 `cancelled` 分别表示失败或取消，尚未 `completed` 则未结束。查询出错或没拿到字段时结果未确认。命令退出码 0 只表示这次查询成功，不表示 workflow 或某个 job 已通过。单个 run 成功也不等于 PR 所有检查都已就绪。

不要把这条 JSON 查询放进 `wait until` 等成功：普通命令的 `until` 只认退出码，不会替你比较 JSON 字段。

- [连接器配对后的源码搜索检查](#connector-search-preflight)

<a id="connector-search-preflight"></a>

## 连接器配对后的源码搜索检查

在中枢选中新接入的在线机器，给 `bash` 明确传该机器的 `machine` ID；不要用中枢的本机终端代跑。复制下方整段，**在当次调用取消首行注释，并将示例路径替换为该机器上经批准可读的 otter-buddy 源码仓绝对路径**。每次都重新填写，不依赖前一次调用的变量或目录。

**适用范围：** 下方片段仅适用于采用 POSIX 绝对路径（`/…`）的 Bash，例如 macOS/Linux 上实际兼容的 shell。不要把原生 Windows 盘符路径传给此片段。Windows 本轮未验证；在该机器实际支持的 shell 中，仍应检查 `rg` 路径、版本和目标源码命中，未实测就记为未验证。

```bash
# TARGET_REPO='/absolute/path/to/otter-buddy'
case "${TARGET_REPO:-}" in
  /*) ;;
  *) printf '%s\n' '请把 TARGET_REPO 设为目标源码仓的绝对路径。' >&2; exit 2 ;;
esac
cd -P -- "$TARGET_REPO" || exit 2
actual_root=$(git rev-parse --show-toplevel) || exit 2
if [ "$actual_root" != "$(pwd -P)" ]; then
  printf '%s\n' 'TARGET_REPO 必须指向源码仓根目录，不能是子目录。' >&2
  exit 2
fi
printf '仓根：%s\n' "$actual_root"

if command -v rg; then
  rg --version || exit 1
  rg -n -F -e 'export class ConnectorActionDispatcher' -- src/connector/action-dispatcher.ts
else
  printf '%s\n' '未找到 rg；以下仅检查 Git 跟踪内容，不算 rg 验收。' >&2
  git grep -n -F -e 'export class ConnectorActionDispatcher' -- src/connector/action-dispatcher.ts || exit $?
  exit 127
fi
```

脚本只确认传入路径是某个 Git 仓根并打印该路径，不能辨认是不是要验收的那份 checkout。由操作者将打印路径与预期仓根核对；不一致时，即使同一行命中也不能计入验收。确认一致后，再分别记录 `rg` 的可执行路径、版本和定向搜索是否命中（预期为指定文件中的类定义；行号可随版本变化）。路径或版本不能替代实际命中。缺装时 `git grep` 只覆盖 Git 跟踪内容，不能检查未跟踪文件；即使替代查询命中，本段仍退出 127，表示 `rg` 未验收。`rg` 不是连接器依赖：缺装不阻止配对，也不自动安装。若需要补装，由有权限的人员另行从该设备批准的包源处理。

## 硬规则（启动时校验器强制，违反不入库）

这些规则在 `src/entities/document/frontmatter-validator.ts` 编码，启动 sync 时强制校验。**文档创建时就要看到它们**——否则写完跑 sync 才知道违规，反馈延迟到运行时。

### 必填 frontmatter 字段

| 字段 | 约束 |
|------|------|
| `id` | 格式 `F\d{8}[a-z0-9]{4}`（feature）/ `R\d{8}[a-z0-9]{4}`（research）。8 位日期 = 创建日期（YYYYMMDD）。后缀 4-10 位小写字母数字（4 位推荐，放宽兼容历史）。 |
| `title` | 非空、非纯空格。人类可读描述（中英文皆可）——slug 形态（连字符连接、无空格、无 CJK）报 warning（ratchet 只减不增）；文件名后半段才是 slug 的家（下文「文件名 slug」节） |
| `summary` | **1-500 字符**。投影用途：卡片渲染、检索摘要、token 效率。详细内容写进 body，不要塞 summary |

### 路径格式（ID 中的日期与目录必须对应）

> **定稿改名（F20260914prdb 定稿模型）**：创建 PR 用创建日 ID；审视闭环后定稿，统一改名（PR 标题 + 文档路径 + frontmatter id/created_at）为**合入当天日期**，文档随新 ID 迁至合入日目录（如 `docs/features/2026/11/03/F20261103xxxxx-*.md`），再 squash 合入。当日开当日合无需改名。CI edited 触发自动重验新标题（双基准：创建日/当前日任一在窗口内即过）。（规则定型于 F20260914prdb，#789 首个实践，#1660 曾漏检被搭档抓出后补入本节）
> **审视报告不进仓（F20261201rvclr，2026-12-01 搭档拍板）**：完整对抗审视报告不 commit——留对话（可检索）或 worktree 本地 untracked；逐轮处置留 PR review comment，PR 最终只留简短结构化回执。`.review/` 已 gitignore。

```
docs/features/YYYY/MM/DD/F<date><suffix>-<slug>.md
docs/research/YYYY/MM/DD/R<date><suffix>-<slug>.md
```

ID `F20260803emlo` → 必须 `docs/features/2026/08/03/F20260803emlo-*.md`。
ID `R20260716x2k9` → 必须 `docs/research/2026/07/16/R20260716x2k9-*.md`。

### 软警告（不阻断入库，进 health 端点 warnings）

`exploration_type` 的未知值不阻断，但会被校验器记入 warnings。已知值见 `src/entities/document/known-values.ts`。`status` 字段已退役（#2050）：文档合入即不可变，生命周期状态无法演进，归档（archived）由 sync 自动标记——frontmatter 出现 status 会被 error 阻断，新文档不写。

`title` 与文件名 slug（F20260827spcs，#470）：

- `title` 应为人类可读描述（中英文皆可，含空格分隔多词），不应是英文 slug 形态（连字符连接、无空格、无 CJK）——slug 放文件名；纯 slug 形态报 warning
- 文件名建议 `F<date><id>-<slug>.md`（主流 271/292）；裸 ID 无 slug 后缀报 warning
- 存量告警由 lint:docs ratchet 约束只减不增，逐步治理

### 能力测试约定（F20260806tstr Part 5，lint-capability-docs.mjs 校验）

`change_type` 为 `feature` 或 `prompt` 的 F 文档，frontmatter 应声明 `capability_test`：

```yaml
change_type: feature
capability_test: tests/capability/xxx.capability.test.ts   # 指向能力测试用例
# 或
capability_test: "n/a: 纯代码逻辑改动（A 类），无 LLM 参与行为"
```

判别标准：**改动是否涉及 LLM 参与的行为**（prompt/skill/工具选择/协议遵从等 B 类行为）。
涉及就必须有能力测试（真系统 + 真 LLM 验证）；纯软件边界内的代码逻辑（A 类）声明 n/a 即可。
缺字段警告（过渡期）、路径不存在报错。

**与 Acceptance Test 的关系**：`capability_test` frontmatter 指向能力测试文件，`## Acceptance Test` 章节定义验收场景和证据判定。两者配合使用：
- `## Acceptance Test` 定义"什么算解决了"（需求推导 + 权威证据 + 验收场景）
- `capability_test` 指向"怎么验证"（能力测试用例）
- 验收执行后，`## Acceptance Test` 的证据判定表格记录结果

### intent 块约定（F20261005imfg，#839，lint-intent.mjs 校验）

`feature` / `prompt` 文档必须声明 `intent`；自 2026-11-03 起，新文档不论 `change_type` 都必须声明（`fix` / `refactor` 等也包含）。`change_type` 缺失、空值或非字符串按 `feature` 判定。每块都要有 `problem`、`expected_effect` 和对象形式的 `verify_by`：

```yaml
change_type: feature
intent:
  problem: "一句话：要解决什么问题"
  expected_effect: "可判定的预期效果（避免「提升/优化/改善」等模糊词）"
  verify_by:
    type: behavior_check   # metric_probe | behavior_check | human_judge | capability_test | golden_replay | static_only
```

- 缺 `intent` 块 → **error（阻断 commit）**；2026-10-05 前的存量文档在豁免清单 `scripts/intent-exempt-list.txt` 内降为 warning（ratchet 地板，只减不增——补齐 intent 后从清单移除，新增路径不进清单；清单键 = 仓库根相对路径）
- `intent.problem` / `expected_effect` 缺失或空 → error（上述全部适用文档）
- 仓库模型行为 Golden Gate 用 `node scripts/golden-gate-policy.mjs` 查策略。关闭时不新增 `golden_replay` 声明，不追同值旧声明的结果，不停普通测试或独立审视；Verification 的关闭状态不是通过。 关闭时 `lint-intent`（含提交钩子）需用 `origin/main` 和当前提交找共同基线；普通 worktree 要有该远程引用，浅克隆要补足历史（例如 `git fetch --unshallow origin`，必要时再获取 `origin/main`）。找不到可信基线会非零退出并提示获取历史，不用 `HEAD` 代替。
- `verify_by` 必须是对象且 type 在合法枚举内；`capability_test`/`golden_replay` 要求 expected_effect 可判定（含模糊词 → error）
- 顶层 `verify_by` 是非法位置（schema 已统一为 intent 块内嵌套式，#1158）

### supersedes 前缀

`supersedes` 数组里每个 ID 前缀必须与本文档类型一致（F 文档只能 supersede F，R 文档只能 supersede R）。

## 反例（这些会进 reconcileGaps）

```yaml
# ❌ summary 太长
summary: |
  修复 bge-m3 embedding 模型加载失败导致 memory_vec 表永远 0 行的缺陷。
  根因是双层 bug 叠加：embedding-service.ts 把传入的 embedConfig 参数命名为 _embedConfig
  直接丢弃...（1200 字）             # 全部塞进 summary，应该挪到 body
```

```yaml
# ❌ 路径与 ID 日期不匹配
# 文件在 docs/research/R20260716x2k9-*.md（扁平）
# 但 ID 是 R20260716x2k9，期望 docs/research/2026/07/16/R20260716x2k9-*.md
```

```yaml
# ❌ 完全没写 frontmatter（只有 # Title）
# parseFrontmatterFromContent 抛 "Missing frontmatter"，sync errors
```

## summary 怎么写（蒸馏模板）

500 字以内，回答三问，**剩下挪 body**：

1. **是什么**：一句话说改动是什么（"重建 X"、"修复 Y"）
2. **为什么**：核心动机 / 根因（一个最关键的，不要列全）
3. **怎么做**：主机制（一句话），不要展开验证细节

详细根因、修复方案和验证命令写进 body。对抗审视只在 body 留最终结论与 PR 链接；完整报告留对话，逐轮处置留 PR review comment，均不进仓。

## Acceptance Test 怎么写

**核心问题**：本特性合入后，如何证明问题真正被解决了？

### 需求推导
从问题描述推导出具体可验证的需求。不要写"代码能跑"，要写"问题不再发生"。

示例（退化输出问题）：
- 需求1：退化发生时 guard 能检测并 abort
- 需求2：session 清洗后可正常加载
- 需求3：>120s 静默触发超时

### 权威证据
为每个需求定义"什么能证明它被满足了"。证据类型：
- **文件内容**：日志、session 文件、配置文件
- **命令输出**：CLI 命令返回、API 响应
- **运行时状态**：服务状态、内存状态、DB 记录
- **测试结果**：单元测试、能力测试、集成测试

### 验收场景
把需求转化为可执行的复现步骤。每一步都要具体到可自动化执行。

### 能力测试映射
每个验收场景对应一个能力测试用例文件。能力测试使用真系统 + 真 LLM，不是 mock。

### 证据判定（Codex Completion Audit 风格）
验收执行后，按以下标准判定证据质量：

| 证据状态 | 含义 | 判定 |
|---------|------|------|
| 证明完成 | 测试通过 + 行为符合预期 | ✅ |
| 矛盾 | 测试通过但行为不符合预期 | ❌ |
| 未完成 | 测试失败 | ❌ |
| 证据不足 | 测试存在但覆盖不全 | ❓ |
| 缺失 | 测试不存在 | ❌ |

**原则**：不确定的证据 = 未达成。

## 交付双数字（汇报强制）

交付/验收汇报必须给双数字：「已产出 X / 其中已验证 Y」——只报产出不报验证的汇报视为未完成。

- **已产出**：PR / 文档 / issue 等交付物件数
- **其中已验证**：有机器验证证据的件数（测试通过输出 / 判据 PASS / CI 绿——「验证过」的判据是证据锚点，不是自述）
- 档 3 产出（战略判断 / 产品方向）无「已验证」定义域，用「已过审视 / 已拍板」文字口径，不进数字

示例：「已产出 3 / 其中已验证 2（PR #x CI 绿、criteria fixture 红→绿；PR #y 待检视）」。

> 本段受验收判据闸保护（criteria/invariants.json `docs-delivery-dual-number`）——
> 删改本段会被 check-criteria 当场拦截，放宽需走 criteria/waivers.json 评审。

## 模板

```markdown
---
id: F20260804xxxx
title: 用人类可读的中文说明这项改动
doc_type: feature          # 信息性字段，validator 不校验；用于区分 feature/research

summary: |
  一句话说改动是什么。
  核心动机 / 根因（最关键的一条）。
  主机制（一句话）。

causal_links:
  from:
    - F20260803m9q2   # 因果上游（sync 读取，存入 DB metadata）

change_type: feature     # feature / refactor / fix / prompt / feature-update（真相源 src/entities/document/known-values.ts）
intent:
  problem: "要解决的具体问题"
  expected_effect: "可判定的预期效果"
  verify_by:
    type: behavior_check   # metric_probe | behavior_check | human_judge | capability_test | golden_replay | static_only
# status 已退役（#2050）：不要写 status 字段（文档状态由系统管理，归档由 sync 自动标记）
tags: [area, concept]
modules:
  - src/path/to/file.ts
capability_test: tests/capability/xxx.capability.test.ts   # 指向能力测试用例（见下方验收标准章节）
created_in_conversation: <conversation-id>   # 可选：本文档产出自哪段对话（海獭从身份注入的「当前对话 ID」获知）。sync 写入 features/research.created_in_conversation_id，get_related 可返回催生对话的消息（F20260813mren）
---

# F20260804x7k3: 标题

## 背景与需求

### 问题描述
[需求分析阶段填写]

### 根因分析
[需求分析阶段填写]

### 数据实锤
[需求分析阶段填写]

## 方案设计

### 技术方案
[方案设计阶段填写]

### 目标
- T1: ...
- T2: ...

### 成功标准
[方案设计阶段填写]

## 验收标准

### 验收场景
| 编号 | 需求 | 复现步骤 | 预期结果 |
|------|------|---------|----------|
| AT-1 | [需求1] | [具体步骤] | [可验证的结果] |
| AT-2 | [需求2] | [具体步骤] | [可验证的结果] |

### 能力测试映射
| 验收场景 | 能力测试文件 |
|---------|-------------|
| AT-1 | tests/capability/xxx.capability.test.ts |

## 实现细节

### 代码修改
[实现阶段填写]

### 逻辑变更
[实现阶段填写]

### 改动范围
| 文件 | 操作 | 说明 |
|------|------|------|
| src/xxx.ts | 修改 | xxx |

## 验收结果

### 测试结果
[验收阶段填写]

### 证据判定
| 需求 | 证据状态 | 判定 |
|------|---------|------|
| [需求1] | 证明完成 / 矛盾 / 未完成 / 证据不足 / 缺失 | ✅ / ❓ / ❌ |

## 对抗审视结论与证据入口
[填最终结论与 PR review 链接；完整报告留对话，逐轮处置留 PR review comment，均不进仓]

## 设计决策
[可选，记录关键选择的 rationale]

