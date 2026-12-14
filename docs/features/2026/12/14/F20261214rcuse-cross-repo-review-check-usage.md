---
id: F20261214rcuse
title: 写清跨仓 PR 的只读检查命令
doc_type: feature
summary: 手动检查另一仓的 PR 时，使用既有的只读呈递模式按目标仓核对文件与检视回执；默认合入和 CI 的取证方式不变。
change_type: fix
created_at: 2026-12-14
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
modules:
  - scripts/check-pr-review-closure.mjs
causal_links:
  from:
    - F20261211prctx
intent:
  problem: 手动检查跨仓 PR 时易把默认模式的 --repo 误当成文件比对的仓库开关，纯文档 PR 因本地对象缺失而跳过文件判定。
  expected_effect: 维护者用脚本参数说明中的只读模式从本仓核对另一仓 PR；完整纯文档清单可豁免，含代码不能豁免，合入和 CI 的原行为保持不变。
  verify_by:
    type: behavior_check
---

# 写清跨仓 PR 的只读检查命令

## 从本仓手动核对另一仓的 PR

```bash
node scripts/check-pr-review-closure.mjs --presentation --pr-number 123 --repo owner/repo
```

把 `123` 和 `owner/repo` 换成实际的 PR 号和目标仓库。不用把目标仓拉到本地，也不要传 `--base`。这是只读核对，不会呈递或合入 PR。只传 `--repo` 时，默认模式仍使用当前本地仓库的 Git 对象进行文件比对。

## 排查（#2191）

- 预期：默认入口的 `--repo` 只影响 PR 查询，须配合只读模式才按目标仓的固定提交查文件。
- 成立标准：在同一个工作目录、同一个跨仓纯文档 PR 上，默认入口跳过文件判定，而只读入口直接给出纯文档结果。
- 反证：只读入口也无法取得完整清单，或默认入口已按目标仓查文件。此时只补说明不能解决问题。

实际命中预期：主线 `2eb8c5b0` 的 `scripts/check-pr-review-closure.mjs:164–193,215–255` 分开取 PR 数据和文件。对同一个真实纯文档 PR，默认入口报 `Invalid symmetric difference` 后走检视回执，这个样例有有效回执所以退出码仍为 0；只读入口从目标仓取到完整文件清单并输出 `docs-only 豁免`。另一个包含代码的跨仓 PR 不豁免，同样凭其实际回执通过。判断是否豁免要看输出，不能只看退出码。以上检查都没有呈递、修改或合入目标 PR。

## 选择与边界

在最容易撞到误用的地方——脚本参数说明——写清两种取证方式，本文保留可复制命令和验收。没有增加参数、配置、状态、调用或豁免规则。直接把默认入口改成目标仓比较，会改变实际合入与 CI 的取证约定；这次不做，不替代 #2173 的剩余验收。

## 验收

| 场景 | 操作 | 预期 |
| --- | --- | --- |
| 从本仓只读核对另一仓纯文档 PR | `node scripts/check-pr-review-closure.mjs --presentation --pr-number 123 --repo owner/repo`；代入能访问的真实文档 PR | 无本地 `git diff` 对象错误，出现 `docs-only 豁免` |
| 同一命令输入含代码的跨仓 PR | 换成已知含代码的真实 PR | 不出现 `docs-only 豁免`；回执检查按原规则给结果 |
| 默认入口不变 | 比较基线与修改版从首条 import 起的脚本文本；运行原有回归 | 脚本执行体逐字一致；数据不足和默认本地比对的已有断言通过 |

回退：撤销本次说明修订即可，不涉及 GitHub 状态、配置、数据库或部署。
