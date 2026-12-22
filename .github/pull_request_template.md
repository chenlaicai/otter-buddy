> ⚠️ **External PRs are not accepted.** This is a personal research project. Please open an issue instead — bug reports, ideas, and feature suggestions are all welcome.
> 暂不接受外部 PR，这是个人研究项目。请开 issue 描述你的想法。

---

<!--
正文分两层，先写给人读，再提供可下钻证据：
- 阅读层（Summary 至 Rollback）：面向未参与实现和审视的同事，先让他们看懂问题、变化与影响。
- 验证/审计层（Affected Areas 起）：保留测试、证据和追溯信息，不让长日志与审查过程挤占阅读层。
标题描述也必须脱离内部上下文可懂；内部简称第一次出现时换成具体行为或给出解释。
-->

## Summary

Summary 是不看上下文也能懂的短导读，开头两段说清「原来什么问题、现在修了什么、影响谁」。不要以审查轮次、旧版本或实现过程开场。

## Why

只补 Summary 没讲清的根本原因，不复述摘要，不写只有实现者才懂的简称。

## What Changed

- 只补充新的行为变化，不按文件清单或工作时间线组织，不复述 Summary。

## Risks

- 写残余风险与未验证边界，不虚构已复验。

## Rollback

How to roll this back (revert commit / feature flag / manual steps). For changes touching `docs/` only, write "纯文档，revert 即回滚".

---

## Affected Areas

- [ ] `src/*`
- [ ] `tests/*`
- [ ] Configuration or build tooling
- [ ] Documentation

## Verification

清单只记录已执行项，未执行或待 CI 如实说明；开 PR 不要求作者先在本地跑完。命令、日志、CI 与未复验说明归到下方证据区，跨段引用而不重复抄写。长日志和多轮历史放链接、附件或折叠详情，不追加到阅读层。

- [ ] `npm run lint`
- [ ] `npm run build`
- [ ] `npm run test`
- [ ] Manual verification completed
- [ ] **证据分层已标注**（改系统状态的交付必须）：机器锚点与 agent 陈述（标未复验）分开列，无混排冒充已验证
- [ ] **Intent 块存在**（新特性文档必须）：frontmatter 含 problem + expected_effect + verify_by
- [ ] **Golden Gate 状态**：先读取仓库策略；关闭时在本节单独写 `Golden Gate: disabled by repository policy`（未执行，不是通过），不跑锚点重放。开启时遵循软代码规则：非豁免类型给 results.jsonl 记录及 fail 处置；static_only / human_judge 写明豁免类型与理由，不得虚勾已跑

### 失败用例证据（bugfix）

> 仅修复类 PR 填写；非修复类直接省略本子块，不写「不适用」占位。

- **修复前现象**：命令 + 输出摘录（事故/错误形态原样贴）：
- **复现步骤**：编号列出最小复现路径（含所需命令）：
- **修复后对照**：同一命令的修复后输出：
- **豁免出口**：仅当测试与最小复现脚本均不可行时，用一句理由替代上述证据（说明为何两者都不适用）：

## 证据分层声明（改系统状态的交付必须填写，纯 docs/ 交付可写「纯文档豁免」）

验证证据逐项标注分层（机器锚点与 agent 陈述分开列，禁止混排）：

- **机器锚点**（可点开复验）：PR 编号 / commit sha / `file:line` / CI run 链接 / 命令输出
- **agent 陈述**（显式标「未复验」）：无机器锚点支撑的断言，标注 [未复验]

## Discovered Issues

只列本 PR 未修且已立案的问题，并链接到既有 GitHub issue。确需新建时先满足项目的完成条件、负责人/排期与同根因不拆条要求，不因模板提示重复开单。已修问题写 What Changed，不写在这里；口头「已记录」不算链接。
If none, write "无".

## Notes

Anything reviewers should pay special attention to. 逐条处置历史留在 review comment；正文只描述当前状态。

---

<!-- 署名行（创建时必填）：将下方 [海獭名号] 占位符整体替换为实际署名獭的名号（如「大獭」「检视獭-903fin」），禁止保留占位符原样或改写成「[海獭名号: xxx]」字段填空格式。未署名的 PR 不得创建。 -->

🤖 Generated with [Otter Buddy](https://github.com/chenlaicai/otter-buddy) by [海獭名号]
