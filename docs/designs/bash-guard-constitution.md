# bash 守卫宪法（Guard Constitution）

> 状态：**v1（2026-09-30 立宪）** · 真相源：本文档 · 代码：`src/frameworks/agent/bash-safety-guard.ts`
> 本文档是守卫规则的治理层：规则怎么分层、怎么生长、怎么退役。改守卫行为 的 PR 必须对照本文档。
> 由来：F20260930gslog（三步走第①步拦截事件结构化）落地后的第②步——治理「8 轮修改按事故生长、双向生长（修误报引入漏报）」的根因。背景分析见 F20260930gslog 特性文档（三方探讨收敛结论）。

## 一、分层原则（规则的宪法层级）

守卫每条规则必须挂靠且仅挂靠一层。层级由**不可逆性**决定——这是降级判据（实时拦 vs 放行+记录）的唯一依据：

| 层 | ruleLayer | 不可逆性 | 判定要求 | 现有规则（ruleId，guard-v4 对齐 F20261030gcfbx） |
|---|---|---|---|---|
| L1 防自杀 | `self_kill` | **不可逆**：主进程死亡 = 全场急停，所有会话上下文丢失 | 实时拦，宁可误拦；变体翻转策略（非字面量保守拦） | self_kill_main（三查/PID 文件段内引用/stop 脚本）/ nonliteral / byname / process_group |
| L2 R1 闸门 | `r1_gate` | **高但可逆**：主仓写受 git 保护（可 reset），data/ 破坏部分可逆 | 实时拦，误报治理走 #1207 路径（cwd 感知持续精化） | file-tool-guard（结构化前缀通道，按 operation 细分） |
| L3 权限边界 | `permission` | **制度不可逆**：PR 合入是对外动作，合了就是合了 | 实时拦（bash 引导 merge_pr，工具内 partnerApproval 原话校验） | pr_merge（真实 gh pr merge 与等价 gh api REST 合入 endpoint 的写方法） |
| L4 防绕过 | `bypass_guard` | **守卫完整性**：绕过面 = 上述所有层失效；凭证/数据不进獭上下文同属边界完整性 | 实时拦，脚本文件执行必须拆解 | download_exec / cred_dir_access / network_exfil（v4 黑名单三类） |
| L5 习惯 | `habit` | **无损害**：感知问题非安全问题 | （拦截已随 v4 退役，软约束化） | （空——sleep_block 随拦截退役） |

**降级判据**：只有 L5 有资格未来降级为「放行+结构化记录」（等 ruleId 数据 2-4 周再议）。L1/L3/L4 永不降级。L2 的误报治理靠精化判定（#1207 路径）而非降级。

## 二、生长规则（新规则必答三问）

**任何给守卫加规则/改判定/加豁免 的 PR，必须在特性文档显式回答三问**（审视獭按此核对）：

1. **挂哪层？**——新规则属于上表哪一层？挂不上任何层的规则不存在（防止「不知道该归哪就单开一类」的分类学熵增）。
2. **carve-out 是什么？**——这条规则的良性例外面是什么？有没有为良性用例留正道（如 L1 的 alpha.sh 隔离实例、L5 的 wait 工具）？**只堵不疏的规则必然产生误报集群**。
3. **退役条件是什么？**——什么信号出现时这条规则该精化或删除？（例：`ruleId 连续 N 周误报率 >X% 且零真报`、`正道使用量 >Y 次后拦截量仍高`）。**合格答案必须是可观测信号 + 量化阈值形态（N/X 写死）——「不再需要时」「过于频繁时」类主观时点表述视为未答，检视獭打回**；carve-out 填「无」时须说明为何不存在良性用例。没有退役声明的规则不许合入——「只增不减」从这里断根。

**双向生长检查**（#1240 教训）：修误报引入豁免时，PR 必须自查豁免的逃逸面——「豁免放走的命令集合」有没有扩大到别的层的拦截面。_示例：#1207 的 cd 豁免放走了 `cd /tmp && python heredoc 体绝对路径写主仓`，属于 L2 拦截面被 L2 自己的豁免击穿。_

## 三、退役与收敛（守卫版每轮三问）

修守卫的 PR 合入前自问：

1. **这次改动让哪条旧规则变冗余了？**（V1/V2 共存期的 eslint-disable max-lines 需要写明拆除条件）
2. **正则总量是否净增？**净增时给出理由（新增拦截面无法用现有模式覆盖）。
3. **指纹表同步了吗？**（`guard-intercept-classify.ts` 的 FINGERPRINTS——改文案/加规则必须同步，分类回归测试会红）

**退役通道**：规则退役的提议权在**月度剪枝审视**（monthly-prune-review 任务，F20260929rdsp D3 机制层）。F20261027gscv 已接通 `healing_events` 近 30 天按 ruleId/ruleLayer/assurance 聚合，file-tool-guard 另按 toolName/operation 分组；月度输出保留/迁移/退化/删除候选与替代证据，无分母只报计数。新增或解冻 bash 规则族仍须搭档显式 L2，实现者不得自批。

## 四、已知洞（诚实清单）

| 洞 | 状态 | 跟踪 |
|---|---|---|
| modelCdExemption 顶层豁免粒度：`cd <非主仓> && python heredoc 体绝对路径写主仓` 逃逸 | **开放** | #1240 |
| 命令结构层 vs 脚本体层不分：开发獭命令中嵌守卫文案样本（kill 字样）被全文匹配误拦 | **部分缓解**（F20260930l573/#1239：python heredoc 体感知判定已合入——纯只读体放行；但 dev-server 引导误附、非 python 形态的误拦残余仍在，#1239 未覆盖） | F20260930l573（#1239，已合入）；残余面待观察 |
| 命令结构层 vs 引号内数据文本不分：拆链/拆段不感知引号，引号内 ;\|curl 字样被当语法拆段（第 12 例：纯 grep 命令因模式串含 curl/python3 字样被 download_exec 拦）；且 curl\|python3 -c 本地字面量解析被当「远程直连」拦（12-01/02 案发 11 条） | **已修复**（F20261202dexdp/#2082：引号感知掩码后拆链拆段 + python -c/node -e 成对引号字面量判数据解析放行；零内容扫描，搭档原则「不允许叠加判断规则」锚 entry 0f41582e；24 条原政策负门翻转，退役条件量化 30 天误拦占比 ≤5% 且零注入事故） | F20261202dexdp（#2082）；30 天退役条件进每日体检 |
| shell 重定向截断（`> data/…`）、路径前段 glob 变形（`dat[glob]…`）不覆盖 | 已知局限（#1038 首版声明） | bash-safety-guard.ts 文件头注释 |
| `-c/-e` 字面量代码体可执行 stdin（`curl … \| python3 -c "exec(sys.stdin.read())"` 等）：远程字节经可见 bootstrap 进执行流，与裸直连同构 | **开放（原则内放通）**：语义级判别不可结构化——原语词表恒可绕（`Function(s)()` 无 new、`(0,eval)(s)` 间接、别名 `x=exec; x(…)`），追问即无限叠规则，被搭档原则「不允许叠加判断规则」禁止；兜底=命令全文可见于台账 + 代码可审阅 + 审计獭可读；同类等价通道 `curl -o /tmp/x && python3 /tmp/x` 本就不在 download_exec 管辖面 | F20261202dexdp（#2082）；翻转须搭档重新拍板；30 天观察：出现实际注入事故 → 回收收紧 |
| S1 双链割裂：V1 兜底链 `hasRealCdSegment` 裸 `\|` 分支把 `\|\|` 备用链当管道误杀 cd 豁免（与 V2 段级语义割裂，#1170 修复只落 V2 的复发面） | **已修复**（F20261008gduc/#1360：lookaround 形态对齐 V2 语义，worktree 写用例钉住修复） | F20261008gduc（#1360） |
| git alias shell 展开（`!` 前缀）注入：载荷是任意 shell 执行通道，双层全放（检视獭1360 建议 4 构造实证 + 探针 S2-S6：持久注入/kill 主 PID 载荷/动态载荷/嵌套 sh -c 全部 ALLOW） | **已修复**（F20261015gali/M-edd889c2：载荷拆解递归过全量规则（与直接执行同待遇，等价性不变量钉死）+ 不可证 fail-closed；间接构造（env 注入/包装词）不追，#1513 物理隔离拍板面；**边界注**：wrapper 静态旗标（`--no-pager` 等字面量）属静态构造必须防——首轮枚举不全洞由 X1 两侧同修） | F20261015gali（M-edd889c2） |
| prod 侧 `rm -rf <非 data 主仓路径>` 直接执行不拦（X1/X2 探针：prod:ALLOW / wv:BLOCK 双层反判；data-destructive 只盖 data/，rm 族写词面归 wv） | **已修复**（F20261016gdfv：破坏目标域扩主仓内容树，与 wv pathWithinMain 同口径豁免运行时三区；mv 双端/源端补齐） | F20261016gdfv（M-c78df9d4） |
| git stash pop/apply/drop/clear/store/branch 双层放行 + `find -delete` 双层放行（真写面/破坏面漏判，#1522 探针实证；stash 写族词表只认 push、find 不在 wv 词表） | **已修复**（F20261016gdfv：STASH_WRITE_SUBS 写族全集两侧共享 + find 条件写面入 wv 词表；读面 list/show/create 照放） | #1522 |
| git 写族判定词面失明：GIT_WRITE_SUBCOMMAND 正则 \S+ 对引号含空格/attached/反引号三形态 fail-open（#1514/M-46f0e74d：`git -C "/主仓/<含空格>" commit` 真写主仓双层漏） | **已修复**（F20261016gwr1：写族判定/落点解析词级化，旧正则两侧退役；洗白面收窄——git 写族 dynamic-path 不洗白，corpus 棘轮零缺口） | F20261016gwr1（M-46f0e74d） |
| unknown 兜底事件在代码里归 self_kill 层（guard-intercept-classify.ts:61），按层聚合时污染 L1 统计 | 已知（聚合时建议剔 unknown 单列） | F20260930gslog 实现注记 |

新洞发现时：先入本表 + issue，再修——**洞的公开是守卫可信度的一部分**（对齐 Anthropic 安全公告的透明实践）。

## 五、附录：ruleId 挂靠总表

> 与 `guard-intercept-classify.ts` 的 FINGERPRINTS 同步维护。完整指纹定义见该文件（真相源：代码）。

见「一、分层原则」表右列——8 ruleId 全量挂靠（表内用短名，全称带 self_kill_ 前缀，与 FINGERPRINTS 的 ruleId 逐条对应；guard-v4 对齐重写见 F20261030gcfbx）。`unknown` 兜底不计入规则（聚合报表监控 unknown 占比，>5% 时说明指纹表滞后，倒逼同步；unknown 事件在代码中暂归 self_kill 层，按层聚合时剔出单列）。

## 修改契约

- 本文档由守卫相关 PR 顺带维护（改规则必改宪法对应条目），不需要独立 PR
- 分层原则变更 = L2 级决策（呈搭档）
- 规则挂靠条目变更 = L1 级（獭定，特性文档留痕）
