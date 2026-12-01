---
id: F20261201gdcdr
title: CRED_WRITE_RE 词尾粘连写凭证漏拦修复（head -c2> 数字与非数字粘连）
summary: 修复 bash-safety-guard 守卫 CRED_WRITE_RE 重定向分支「词尾粘连（数字或非数字）写凭证漏拦」的 fail-open 残余——head -c2> ~/.ssh/x（数字粘连）、echo secret> ~/.ssh/x（非数字粘连）本应 stdout 重定向写凭证却漏拦。根因是操作符前判据 `(?:^|[\s;&|])\d*` 仅允许命令边界 + fd 前缀数字，词尾粘连的命令 token（flag 参数/词尾字符）前无边界而放行。将 `\d*` 放宽为 `[^\s;&|<>]*`（命令边界 + 任意命令 token 字符），判据仍是「目标确为凭证路径」不变，不扩误拦面。
change_type: bugfix
tags: [guard, bash-safety, regression]
modules: [src/frameworks/agent/bash-safety-guard.ts]
created_at: 2026-12-01
created_in_conversation: 6af46649-f93f-4c5b-a6d2-245a4ed33e9f
from: [F20261126cwred]
intent:
  problem: "F20261126cwred 收窄 CRED_WRITE_RE 重定向分支后，操作符前判据 `(?:^|[\\s;&|])\\d*` 要求操作符前必须是命令边界（行首/空白/; & |）紧邻的可选 fd 前缀数字。词尾粘连形态（head -c2> ~/.ssh/x 数字粘连、echo secret> ~/.ssh/x 非数字粘连）的操作符紧贴命令 token 词尾，token 前无边界，stdout 重定向写凭证被漏拦（fail-open）。issue #2063 承接，两轮审视（reviewer-fixq #2058 delta、reviewer-2058-re #2064 重审）共同确认。"
  expected_effect: "词尾粘连（数字或非数字）+ 重定向操作符族 + 凭证目标路径 的写凭证不再漏拦；判据仍是目标是否为凭证路径（非操作符位置）。非凭证目标（/tmp、/dev/null）、尖括号占位（<pattern> ~/.ssh）、复制 fd（>&2）、间接目标（$f、$(...)）继续放行（安全语义不退化）。"
  verify_by:
    type: static_only
    evidence:
      - "41 形态探针矩阵亲跑：词尾粘连写凭证 17 拦（数字/非数字 × 覆盖/追加/noclobber/双流 × .ssh/.gnupg/.aws/绝对路径）+ 非凭证目标 6 放 + 既有负门 18 保持一致。"
      - "npx vitest run tests/guard/replay/replay.test.ts：269 全绿（原 261 + 8 条词尾粘连回归钉）。"
      - "npx vitest run 全量：7131 全绿。"
capability_test: "n/a: 纯命令判定器静态回放，无 LLM 场景"
---

# CRED_WRITE_RE 词尾粘连写凭证漏拦修复（head -c2> 数字与非数字粘连）

## 问题与范围

F20261126cwred（#2064）把 CRED_WRITE_RE 重定向分支从裸 `>` 收窄为「命令边界 + fd 前缀数字 + 写凭证操作符族 + 凭证目标」后，词尾粘连写凭证形态漏拦（fail-open）。issue #2063 承接——reviewer-fixq 在 #2058 delta 复核三方矩阵实测 + reviewer-2058-re 在 #2064 重审实测两轮共同确认：

| 形态 | F20261126cwred 收窄后 |
|---|---|
| `head -c2> <cred-path>`（数字粘连） | 放（漏拦） |
| `echo x2> <cred-path>`（数字粘连） | 放（漏拦） |
| `echo secret> <cred-path>`（非数字粘连） | 放（漏拦） |

本修复只处理 CRED_WRITE_RE 重定向分支的 token 边界判据，判据仍为「目标确为凭证路径」，不扩误拦面。

## 根因

`src/frameworks/agent/bash-safety-guard.ts` 的 `CRED_WRITE_RE` 重定向分支为 `(?:^|[\s;&|])\d*(?:>>|>\||>&|<>|>)\s*[^\s;&|]*\.(?:ssh|gnupg|aws)\b`。其操作符前判据 `(?:^|[\s;&|])\d*` 仅接受「命令边界（行首/空白/; & |）+ 可选 fd 前缀数字」。词尾粘连形态（`head -c2>`、`echo secret>`）的操作符 `>` 紧贴命令 token 词尾（`-c2`、`secret`），token 前无命令边界 → 判据不命中 → 放行漏拦。

## 修复

将操作符前判据从 `(?:^|[\s;&|])\d*` 放宽为 `(?:^|[\s;&|])[^\s;&|<>]*`——命令边界 + 任意命令 token 字符（fd 前缀数字 / flag 参数 / 词尾字符），覆盖 `head -c2>` 数字粘连与 `echo secret>` 非数字粘连形态。`<>` 从 token 字符集排除，保证尖括号占位（`<pattern> ~/.ssh`）的 `>` 前 `<` 阻断「边界→token→操作符」匹配链，不误判为重定向。

修复后正则（重定向分支）：

```
(?:^|[\s;&|])[^\s;&|<>]*(?:>>|>\||>&|<>|>)\s*[^\s;&|]*\.(?:ssh|gnupg|aws)\b
```

判据核心不变：**目标是否为凭证路径**（`.ssh`/`.gnupg`/`.aws` 字面量），非操作符位置。非凭证目标（`/tmp`、`/dev/null`）、复制 fd（`>&2`）、尖括号占位（`<pattern> ~/.ssh`）、间接目标（`$f`、`$(...)`）继续放行。

## 验证

**41 形态探针矩阵实测（先探针后写披露，修复前基线 6 漏拦 → 修复后全绿）**：

- **词尾粘连写凭证（应拦）17/17**：数字粘连 `-c2>`/`-c4>`/`-n2>`/`-d2>` 覆盖 `.ssh`/`.gnupg`/`.aws`/绝对路径、非数字粘连 `secret>`/`x2>`/`foo.bar>`/`cat flag>`、追加 `-c2>>`/`secret>>`/`x2>>`、noclobber `-c2>|`/`secret>|`、双流 `-c2>&`/`secret>&`。
- **词尾粘连非凭证目标（应放）6/6**：`/tmp`、`/dev/null`（数字与非数字）、`/etc/ssh`（非 `.ssh` 目录）。
- **既有负门（应保持）18/18**：尖括号占位 ×2、复制 fd ×2、fd 非凭证 ×2、间接目标变量/命令替换 ×2、纯查询公钥/目录列举 ×2、stdout/追加/fd 前缀/noclobber/双流/读写写凭证 ×8。

探针脚本：工作区 `probe-2063.ts`（修复前基线）+ `probe-2063-full.ts`（41 形态全矩阵）。

## Verification

### 失败用例证据（bugfix）

修复前（F20261126cwred 收窄后，词尾粘连漏拦）：

```
# npx tsx probe-2063.ts（修复前基线）
❌ [block] 数字粘连 stdout 写凭证: got=allow   (head -c2> ~/.ssh/config)
❌ [block] 非数字粘连 stdout 写凭证: got=allow (echo secret> ~/.ssh/config)
❌ [block] 数字粘连追加写凭证: got=allow       (head -c2>> ~/.ssh/config)
❌ [block] 非数字粘连追加写凭证: got=allow     (echo secret>> ~/.ssh/config)
❌ [block] 数字粘连 stdout 写 gnupg: got=allow (head -c4> ~/.gnupg/gpg.conf)
❌ [block] 非数字粘连（词尾数字）stdout 写凭证: got=allow (echo x2> ~/.ssh/config)
合计: 16/22 符合预期，6 个偏离（全部为词尾粘连写凭证漏拦）
```

修复后（`\d*` → `[^\s;&|<>]*`）：

```
# npx tsx probe-2063-full.ts（41 形态全矩阵）
✅ [block] 数字粘连 -c2 > 凭证: got=block
✅ [block] 非数字粘连 secret > 凭证: got=block
...（41/41 全绿）
合计: 41/41 符合预期，0 个偏离；block=26，allow=15
```

### 回归钉（replay.test.ts 新增 8 条）

词尾数字/非数字粘连 stdout 写凭证 ×2、追加 ×2、noclobber ×1（应 block），非凭证目标 `/tmp` ×2、`/dev/null` ×1（应 allow）。

## 范围外披露（不修，固有边界）

1. 间接目标（`f=~/.ssh/x; echo x > $f`、`echo x > $(...)`）——静态正则无法确认变量/命令替换的目标，按政策 A「明确才拦、不明确一律放通」放通，是固有边界（非 bug，F20261126cwred 范围外披露第 3 条已记）。
2. `.ssh` 结尾文件（`~/x.ssh`）按 CREDENTIAL_PATH_PATTERNS（`.ssh([/ "'$]|$)`）视为凭证形态，写它拦——既有语义，与 `echo x > ~/x.ssh` 正常形态一致，非本 PR 引入。
3. 引号内提及（`echo "x > ~/.ssh/config"` 引号内字面量）——正则不做引号感知，引号内出现的 `> 凭证路径` 字面量被当重定向拦。此为既有行为（main 基线实测同拦，非本 PR 引入），本 PR 仅让词尾粘连形态与正常形态对齐；与间接目标/命令替换同属「静态正则无法区分真重定向与字符串提及」的固有边界。