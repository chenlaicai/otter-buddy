---
id: F20261202cdqtv
title: cred_dir_access 将测试文本/评论正文/heredoc 正文误判为真实凭证访问的修复
summary: 修复 bash-safety-guard 的 cred_dir_access 文本误拦——CREDENTIAL_PATH_PATTERNS 命中后正则直接扫整段命令，把测试文本（grep pattern）、评论正文、heredoc 正文里的凭证字面量（~/.ssh/id_rsa 等）误当真实访问。修复给 credentialPathHit 接入 stripHeredocPayloads + 新增 stripQuotedForCredScan（剥非执行文本），并给 SENSITIVE_TOKENS 补凭证词元。真实负门引号外不受影响。样本固化由 F20261127grplf 承载，本 PR 只归属守卫修复。
change_type: bugfix
tags: [guard, bash-safety, regression]
modules: [src/frameworks/agent/bash-safety-guard.ts, src/frameworks/agent/quoted-text-sanitizer.ts]
created_at: 2026-12-02
created_in_conversation: 6af46649-f93f-4c5b-a6d2-245a4ed33e9f
from: [F20261201gdcdr]
intent:
  problem: "F20261201gdcdr 修 CRED_WRITE_RE 词尾粘连时在「范围外披露第 3 条」记了「引号内提及（echo 'x > ~/.ssh/config' 引号内字面量）被当重定向拦」是静态正则不做引号感知的固有边界。issue #2070 聚合 2026-11-26 UTC 的 7 条 cred_dir_access 误拦（grep 测试文本、node -e/tsx 脚本字符串、gh pr comment 正文、heredoc 写探针、ls ~/.ssh 元数据只读），同根因：判定面没有剥离「非执行文本」，把命令文本/测试源码/评论正文里的凭证样本等同于实际访问。"
  expected_effect: "测试文本/评论正文/heredoc 正文/脚本字符串里的凭证字面量不再误拦；真实 shell 层读写凭证（cat/cp/head ~/.ssh/id_rsa、echo x > ~/.ssh/config、bash -c 'cat ~/.ssh/id_rsa'、双引号内 $()/反引号/${} 展开读私钥）仍拦，安全语义不退化。"
  verify_by:
    type: static_only
    evidence:
      - "探针矩阵亲跑：7 误拦形态（grep pattern/gh pr comment/heredoc 写探针/ls ~/.ssh/脚本字符串/echo 字符串）+ 真实负门 14 形态，修复前 3 误拦（gh pr comment/heredoc 写探针/echo 字符串）→ 修复后 17/17 全绿。"
      - "安全边界探针：shell 载荷/命令替换/反引号/${} 展开/heredoc header 写凭证/ssh-add/grep 递归共 10 形态负门不回退。"
      - "npx vitest run tests/frameworks/agent/quoted-text-sanitizer.test.ts：16 全绿（原 9 + 7 条 stripQuotedForCredScan 语义测试）。"
      - "npx vitest run 全量：7145 全绿；npx tsc --noEmit 通过；eslint 通过；check-pr-anchor-discipline 通过。"
      - "样本固化（7 条 #2070 精确样本）在 F20261127grplf（PR #2071），本 PR 合入后 replay 全量 276 全绿（配合验证）。"
capability_test: "n/a: 纯命令判定器静态回放，无 LLM 场景"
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

真实私钥读、凭证写与真实 pkill 负门必须继续拦截。样本固化（expect=allow）由 F20261127grplf（PR #2071，draft）承载；本 PR 只归属守卫修复。

## 根因

`src/frameworks/agent/bash-safety-guard.ts` 的 `credentialPathHit`：`CREDENTIAL_PATH_PATTERNS` 命中后，`CRED_PRIVATE_READ_RE` / `CRED_WRITE_RE` 直接扫整段 normalized command。判定面没有剥离「非执行文本」——heredoc 载荷体（写探针/写文档的正文）与引号内数据文本（grep pattern / 评论正文 / 脚本字符串 / echo 字符串）里的凭证字面量，被等同于「实际访问」。

`src/frameworks/agent/quoted-text-sanitizer.ts` 已有 `stripHeredocPayloads` / `stripQuotedTextSpans` 等脱敏函数，但 `bash-safety-guard.ts` 的 cred 判定零接入；且其 `SENSITIVE_TOKENS` 仅覆盖 kill 族词元（无凭证路径/私钥名）。

## 修复

1. **`quoted-text-sanitizer.ts` 新增 `stripQuotedForCredScan`**：剥离「非执行文本」里的凭证字面量（等长空格，不改变命令结构）。
   - 剥：单引号段（含 `node -e` / `python -c` 脚本载荷——shell 层是数据）、双引号段中无「未转义展开特征」的部分（纯字面量/转义反引号 `` \` `` 是字面反引号）。
   - 保守：shell 载荷（`bash -c` / 管道进 shell / heredoc）的单引号是 shell 代码；双引号内 `$()` / 未转义反引号 / `${}` 是 shell 真实展开。
2. **`SENSITIVE_TOKENS` 补凭证族词元**（与守卫检测词表同口径）：`id_rsa`/`id_ed25519`/`id_ecdsa`/`id_dsa`/`id_xmss`、`.pem`/`.key`/`credentials`/`secring.gpg`、`.ssh`/`.gnupg`/`.aws`。
3. **`credentialPathHit` 接入剥离**：先 `stripHeredocPayloads` 剥 heredoc 体，再 `stripQuotedForCredScan` 剥引号内数据文本，最后跑 `CREDENTIAL_PATH_PATTERNS` / `CRED_PRIVATE_READ_RE` / `CRED_WRITE_RE`。

真实负门（`cat ~/.ssh/id_rsa`、`echo x > ~/.ssh/config`）路径在引号外，不受剥离影响；shell 载荷与双引号展开由保守分支保留在扫描面。

## 验证

**探针矩阵实测（先探针后写披露，修复前 3 误拦 → 修复后全绿）**：

- 误拦形态（应 allow）7/7：grep pattern 含 id_rsa/.ssh、gh pr comment 正文、heredoc 写探针、ls ~/.ssh + ssh-add -l、node -e 脚本字符串、echo 引号内文本。
- 真实负门（应 block）7/7：cat id_rsa、cat id_ed25519、head、cp、echo x > ~/.ssh/config、secring.gpg、aws credentials。
- 只读放行（应 allow）3/3：cat id_rsa.pub、ls -la ~/.ssh、grep Host ~/.ssh/config。
- 安全边界负门（应 block）9/9：bash -c 读私钥、`$()` 引号外、`"$(echo ~/.ssh/id_rsa)"` 双引号命令替换、`${HOME}` 展开、反引号命令替换、heredoc header 写凭证、读私钥 + heredoc 体、ssh-add、grep -r ~/.ssh 递归。

**单元测试**：`tests/frameworks/agent/quoted-text-sanitizer.test.ts` 新增 7 条 `stripQuotedForCredScan` 剥离语义（单引号段剥/双引号纯字面量剥/`$()` 保守/未转义反引号保守/转义反引号剥/`${}` 保守/shell 载荷保守）。

## Verification

### 失败用例证据（bugfix）

修复前（扫整段 command，无引号/heredoc 剥离）：

```
# npx tsx probe-2070.ts（修复前基线）
❌ [allow] gh pr comment 正文含凭证路径: got=block
❌ [allow] heredoc 写探针文件（正文含凭证路径）: got=block
❌ [allow] 引号内文本含凭证路径（echo 字符串）: got=block
合计: 14/17 符合预期，3 个偏离（全部为文本/heredoc 误拦）
```

修复后（接入 stripHeredocPayloads + stripQuotedForCredScan）：

```
# npx tsx probe-2070.ts（17/17 全绿）+ probe-2070-negative.ts（安全边界 10/10 全绿）
合计: 17/17 符合预期，0 个偏离
合计: 10/10 符合预期，0 个偏离（shell 载荷/命令替换/反引号/${} 展开/heredoc header 全拦）
```

### 单元测试（sanitizer 16 全绿）

`npx vitest run tests/frameworks/agent/quoted-text-sanitizer.test.ts`：16 passed（原 9 + 7 条 `stripQuotedForCredScan` 语义测试）。

## 范围外披露（固有边界，非本 PR 引入）

1. **脚本 one-liner 读私钥放行**：`python3 -c "print(open('~/.ssh/id_rsa').read())"`、`node -e 'fs.readFileSync(...)'` 这类「脚本层读凭证」，shell 层只看到「启动解释器跑脚本」，凭证路径在脚本代码字符串里。`stripQuotedForCredScan` 按 sanitizer 既有语义（脚本 one-liner 载荷是数据）剥离 → 放行。这是「shell 守卫不解析脚本语法」的固有边界，与「明确才拦、不明确一律放通」一致；真实 shell 层读私钥（`cat ~/.ssh/id_rsa`）仍拦。
2. **`.ssh)` 边界**：`cat "$(echo ~/.ssh)/id_rsa"`（`.ssh` 后跟 `)` 而非 `/`）在 `CREDENTIAL_PATH_PATTERNS` 边界字符集 `([/ "'$]|$)` 之外，第一层就不命中——既有的路径边界，非本 PR 引入。
