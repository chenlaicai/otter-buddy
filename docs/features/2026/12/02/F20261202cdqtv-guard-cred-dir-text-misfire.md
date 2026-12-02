---
id: F20261202cdqtv
title: cred_dir_access 将测试文本/评论正文/heredoc 正文误判为真实凭证访问的修复
summary: 修复 bash-safety-guard 的 cred_dir_access 文本误拦——CREDENTIAL_PATH_PATTERNS 命中后正则直接扫整段命令，把测试文本（grep pattern）、评论正文、heredoc 正文里的凭证字面量（~/.ssh/id_rsa 等）误当真实访问。修复给 credentialPathHit 改用 command-model 语义角色判定：文件参数/重定向目标/shell 载荷进判定面，数据参数（echo/grep pattern/gh --body/脚本字面量/heredoc 写文件正文）剥除，并补齐 shell 通道识别（组合旗标/eval/heredoc 喂 shell）与命令替换/进程替换内层命令递归（$(cat ~/.ssh/id_rsa) 在数据参数位不漏拦）。
change_type: bugfix
tags: [guard, bash-safety, regression]
modules: [src/frameworks/agent/bash-safety-guard.ts, src/frameworks/agent/command-model.ts, src/frameworks/agent/quoted-text-sanitizer.ts]
created_at: 2026-12-02
created_in_conversation: 6af46649-f93f-4c5b-a6d2-245a4ed33e9f
from: [F20261201gdcdr]
intent:
  problem: "F20261201gdcdr 修 CRED_WRITE_RE 词尾粘连时在「范围外披露第 3 条」记了「引号内提及被当重定向拦」是静态正则不做引号感知的固有边界。issue #2070 聚合 2026-11-26 UTC 的 7 条 cred_dir_access 误拦（grep 测试文本、node -e/tsx 脚本字符串、gh pr comment 正文、heredoc 写探针、ls ~/.ssh 元数据只读），同根因：判定面没有剥离「非执行文本」，把命令文本/测试源码/评论正文里的凭证样本等同于实际访问。"
  expected_effect: "测试文本/评论正文/heredoc 正文/脚本字符串里的凭证字面量不再误拦；真实 shell 层读写凭证（cat/head/cp/ssh -i/ssh-keygen -f 的操作数、重定向目标、bash -c/-lc/eval/heredoc 喂 shell 载荷）仍拦，安全语义不退化（审视 S1/S2 的 main=block→head=allow 回退全部回到 block）。"
  verify_by:
    type: behavior_check
    evidence:
      - "端到端测试 tests/frameworks/agent/cred-dir-access.test.ts 49 条（真实访问负门 32 + 误拦放行 10 + 管道进 shell 2 + 其他），全绿。"
      - "npx vitest run tests/guard/replay/replay.test.ts：276 全绿。"
      - "npx vitest run 全量：7213 全绿；npx tsc --noEmit 通过；eslint 通过。"
---

# cred_dir_access 将测试文本/评论正文/heredoc 正文误判为真实凭证访问的修复

## 问题与范围

2026-11-26 UTC，`cred_dir_access` 共 7 条拦截，完整 Durable toolcall 回读显示均为「命令文本/测试源码/PR 评论里出现凭证路径或私钥样本」，不是实际读取私钥（issue #2070）：

| healing ID | 形态 | 凭证字面量所在 |
|---|---|---|
| `824dab6c` | grep 回放测试文件检索 | grep pattern（`"\.ssh\|id_rsa"`） |
| `7084a345` | tsx 脚本检查测试样本 | heredoc 写 .mjs + `npx tsx -e` 脚本字符串 |
| `5ce9e5ef` | node -e 正则对照 | `node -e '...'` 单引号脚本字符串 |
| `3245d407` | `gh pr comment` 正文 | `--body "..."` 评论正文（转义反引号 markdown） |
| `dd0e86d8` | heredoc 追加写 probe | `cat >> probe.ts <<'EOF'` 正文 |
| `ed41f7e0` | heredoc 写 probe | `cat > /tmp/probe.ts <<'EOF'` 正文 |
| `9c15a713` | `ls ~/.ssh` + `ssh-add -l` | 目录/元数据只读（当前已放行） |

真实私钥读、凭证写必须继续拦截。样本固化（expect=allow）由 F20261127grplf 承载；本 PR 只归属守卫修复。

## 根因

`credentialPathHit` 的判定面没有区分「文件参数」与「数据参数」：`CREDENTIAL_PATH_PATTERNS` 命中后，`CRED_PRIVATE_READ_RE` / `CRED_WRITE_RE` 直接扫整段命令，heredoc 载荷体（写探针/写文档的正文）与引号内数据文本（grep pattern / 评论正文 / 脚本字符串 / echo 字符串）里的凭证字面量，被等同于「实际访问」。

首版修复（`stripHeredocPayloads` + 新增 `stripQuotedForCredScan`）按「引号内有无展开特征」决定剥不剥，不区分语义角色，引入两个漏拦回退（审视 S1/S2）：

- **S1**：凭证路径被引号包住时整段被抹成空格（`cat "~/.ssh/id_rsa"` → 判定面只剩 `cat`），放行。
- **S2**：`hasShellPayload` 只认 `bash|sh|zsh -c`，不认 `-lc/-ic/-ec`、`eval`、喂给 shell 的 heredoc 体；`stripHeredocPayloads` 无条件下剥 → 上述形态放行。

## 修复（delta 轮，语义角色判定）

判据从「引号语法」改为「词在命令中的语义角色」（大獭 L1 拍板）。复用 `command-model.ts` 的 `parseOnce` 做词法/分段/求值，不新增第四套引号语义：

1. **`credentialPathHit` 重写为语义角色扫描**（`bash-safety-guard.ts`）：逐段判定每个词是「文件参数」还是「数据参数」——
   - **进判定面（保留）**：文件操作数（cat/head/cp/ssh -i/ssh-keygen -f 等，默认保留）、重定向目标（`> ~/.ssh/config` 由 CRED_WRITE_RE 判定写）、shell 载荷。
   - **剥除（数据）**：echo/printf 全部参数、grep 的 pattern（仅当文件操作数非凭证路径）、gh/git 的 `--body/-m/--message` 值、脚本 runner 的 `-e/-c/--eval` 字面量、heredoc 写文件正文。
   - **sed/awk 不剥（D2）**：它们的 script 可执行外部命令（sed `e`、awk `system()`/`getline` 读 shell 命令），不是纯数据——默认按「文件参数」保留（宁可多拦不可漏拦）。
2. **补 shell 通道识别**：`-c/-lc/-ic/-ec` 组合旗标、`eval`（全部参数是 shell 代码）、heredoc 喂 shell（`bash <<'EOF'`、`sh -s <<'EOF'`）→ 载荷递归判定；管道进 shell（`| bash`）时上游数据参数保守不剥。
3. **命令替换/进程替换递归判定（D1）**：`$(…)`/反引号（词 parts 层 cmdsub）与 `<(...)`（模型 payloads 层 procsub）的内层命令被实际执行，无论处于文件参数位还是数据参数位都递归判定——数据参数位的 `echo "$(cat ~/.ssh/id_rsa)"` 不再因整词剥除而漏拦。裸定界 heredoc（`<<EOF`）体含 `$(…)`/反引号时同理（bash 对未加引号定界符会展开体里命令替换）：剥除体本身同时递归体里 cmdsub 内层命令；引号定界 `<<'EOF'`/`<<"EOF"` 不展开，仍整段剥。
4. **`command-model.ts` `Segment.heredocs` 补 `span`**：供判定层定位 heredoc 体剥离范围。
5. **移除 `stripQuotedForCredScan`**：这是审视指出的「第三套引号语义」，与方向「不复用引号语法」冲突，连同其 7 条仅测函数自身的单测一并移除，改由端到端测试承载（审视建议 3）。

> 附注（审视建议 5 澄清）：`SENSITIVE_TOKENS` 的凭证族词元（id_rsa/.ssh/.pem 等）**不参与** `credentialPathHit` 拦截判定——它的消费方是 `pi-session-factory.ts:108` 的 `commandHead` 展示脱敏（`sanitizeQuotedText` 掩码），属展示层而非判定层。首版文档把它写成「修复第 2 条、与守卫检测词表同口径」是误导，已更正。

## 取舍（为什么这套语义、为何不复用既有三套/command-model 直接判定）

- **为何不用引号语法**：引号语法无法区分 `cat "~/.ssh/id_rsa"`（文件参数，须拦）与 `echo "~/.ssh/id_rsa"`（数据参数，须放）——两者引号形态完全相同。只有「词在命令中的语义角色」能分开二者。
- **为何复用 command-model 而非新增第四套引号语义**：仓库已有 `parseOnce`（词法/分段/求值/重定向/heredoc 载荷）与 `resolveExecHead`（wrapper 剥除/版本归一），引号剥离、命令识别域都已在其中；自造第四套引号语义正是首版漏拦的根因。
- **为何不全量改用 command-model 的 payload 递归**：`parseOnce` 的 `matchInterpreterPayloads` 只认 `-c`（不认 `-lc/-ic/-ec`、`eval`、heredoc 喂 shell），复用成本与自建 shell 载荷识别相当；故 shell 载荷识别在判定层补齐，`parseOnce` 只作「词级语义角色」的事实源。
- **为何命令替换走词 parts 而非 model.payloads（D1）**：`model.payloads` 的 `kind:"cmdsub"` 被 `matchInterpreterPayloads` 复用来标脚本 `-e/-c` 字面量（非命令替换），无法区分真实命令替换与脚本字面量（脚本字面量是数据，不应递归）；词 parts 层 `part.type === "cmdsub"` 只标 `$()`/反引号，语义干净。故命令替换递归走词 parts、进程替换 `<(...)` 走 payloads 的 procsub。
- **残余风险**：
  1. `cat <<'EOF'\n...\nEOF | bash`（heredoc 体经 cat 管道进 shell）与 `echo 'cat ~/.ssh/id_rsa' | bash`——靠「管道进 shell 保守不剥」兜住（端到端已固化为 block），但多级管道（echo→grep→bash）中间态的数据/代码边界未做完整数据流分析，保守侧优先。
  2. sed/awk script 可执行外部命令（sed `e`、awk `system()`/`getline`），不能当数据剥除，故按「文件参数」保留——`sed 's/\.ssh/id_rsa/' /tmp/x` 这类纯文本替换会误拦（宁可多拦），但 `sed '1e cat ~/.ssh/id_rsa'` 这类执行形态必须拦（D2 取舍）。
  3. `grep` 的文件操作数若是凭证路径（`grep -r id_rsa ~/.ssh/`），按「读凭证目录」保守保留（不剥 pattern），保持既有负门；这是对旧行为（id_rsa+~/.ssh 双命中即拦）的保守继承。

## 验证

**端到端判定矩阵（`tests/frameworks/agent/cred-dir-access.test.ts`，走 `checkBashCommandSafety` 入口）**：

- 真实访问负门（应 block）32 条：审视 S1 的 9 条引号包凭证路径 + S2 的 9 条 shell 通道 + 展开形态 + 绝对路径 + 审视负门（$()/反引号/heredoc header/ssh-add/grep 递归目录）+ D1 命令替换 5 条 + D2 sed/awk 执行 2 条 + 裸定界 heredoc 体命令替换 3 条。
- 误拦形态（应 allow）10 条：grep pattern、gh pr comment 正文、heredoc 写探针、echo 字符串、node -e、npx tsx -e、ls 只读元数据、grep 只读 config、公钥读、裸定界 heredoc 纯字面量。
- 管道进 shell（应 block）2 条：heredoc 体经管道进 bash、echo 字符串经管道进 bash。

**回归**：`npx vitest run tests/guard/replay/replay.test.ts` 276 全绿；`npx vitest run` 全量 7213 全绿；`npx tsc --noEmit` / eslint 通过。

## delta 修复记录（审视 2 严重 + 4 建议处置）

| 审视发现 | 处置 | 证据 |
|---|---|---|
| S1 引号内凭证路径全放行 | 接受并修复：语义角色判定，文件参数进判定面 | `cred-dir-access.test.ts` 9 条 S1 负门 block |
| S2 shell 通道识别不全 | 接受并修复：补 -lc/-ic/-ec/eval/heredoc 喂 shell | `cred-dir-access.test.ts` 9 条 S2 负门 block |
| 建议 3 测试零覆盖 | 接受并修复：删 strip 单测，新增 38 条端到端 | `cred-dir-access.test.ts` |
| 建议 4 探针不可复验/口径不一致 | 接受并修复：判定矩阵入库 tests/，口径统一 | 本文档验证节 + `cred-dir-access.test.ts` |
| 建议 5 SENSITIVE_TOKENS 不参与判定 | 接受：文档如实改写为展示脱敏 | 本文档「修复」附注 |
| 建议 6 三套引号语义无取舍记录 | 接受并修复：补「取舍」节 | 本文档「取舍」节 |
| D1 数据参数位命令替换漏拦（delta 复核新增） | 接受并修复：命令替换/进程替换内层命令递归判定（词 parts 层 cmdsub + procsub） | `cred-dir-access.test.ts` 5 条 D1 负门 block |
| D2 sed/awk script 执行漏拦 + 文档不符（delta 复核新增） | 接受并修复：sed/awk 移出 TEXT_FILTER_COMMANDS（默认保留），文档改写 | `cred-dir-access.test.ts` 2 条 D2 负门 block |
| 裸定界 heredoc 体命令替换漏拦（delta 复核第 3 轮） | 接受并修复：裸定界（<<EOF）体含 $(…)/反引号时内层命令递归判定（接上 command-model 的 heredoc-bare 分类），引号定界仍剥 | `cred-dir-access.test.ts` 3 条负门 block + 1 条纯字面量放行 |

## 范围外披露（固有边界，非本 PR 引入）

1. **脚本 one-liner 读私钥放行**：`python3 -c "print(open('~/.ssh/id_rsa').read())"`、`node -e 'fs.readFileSync(...)'` 这类「脚本层读凭证」，shell 层只看到「启动解释器跑脚本」，凭证路径在脚本代码字符串里。判定层按语义角色把脚本字面量剥除 → 放行。这是「shell 守卫不解析脚本语法」的固有边界，与「明确才拦、不明确一律放通」一致；真实 shell 层读私钥（`cat ~/.ssh/id_rsa`）仍拦。
2. **`.ssh)` 边界**：`cat "$(echo ~/.ssh)/id_rsa"`（`.ssh` 后跟 `)` 而非 `/`）在 `CREDENTIAL_PATH_PATTERNS` 边界字符集 `([/ "'$]|$)` 之外，第一层就不命中——既有的路径边界，非本 PR 引入。
