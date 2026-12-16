---
id: F20261216wccix
title: 等待 CI 时不把已取消的检查误报为就绪
summary: wait 结合 gh pr checks 的退出码与普通 TAB 表格判就绪；取消项被 gh 打印成 fail 即使退出码是 0，也不会报就绪。保留待定轮询、传输错误重试与原探测边界。
doc_type: feature
change_type: fix
created_at: 2026-12-16
created_in_conversation: a9260c50-cef6-412e-a0b4-282287a13103
from: [F20261026wfpb, F20261211wtres]
intent:
  problem: gh pr checks 可能以 0 退出并把取消项列作 fail；wait 把退出码 0 当作 CI 通过。
  expected_effect: 有未通过检查的普通表格即使 gh 退出 0 也不会返回就绪；回执包含相关检查与链接。
  verify_by:
    type: behavior_check
capability_test: "n/a: 修复由确定性的回执分类测试验证；工具适用场景、调用方式及角色权限未变。"
---

## 根因与边界

#2211 的 [guard-macos](https://github.com/chenlaicai/otter-buddy/actions/runs/49538729932/job/152521897281) 在 GitHub 返回 `completed/cancelled`；同命令 `gh pr checks 2211 --repo chenlaicai/otter-buddy` 实测打印四行 `pass`、一行 `guard-macos<TAB>fail`，进程退出码为 0。与本次脱机回归取样一致。上游 v2.89.0 的 [`aggregate.go:72–88`](https://github.com/cli/cli/blob/v2.89.0/pkg/cmd/pr/checks/aggregate.go#L72-L88) 将取消单计，非 TTY [`output.go:50–63`](https://github.com/cli/cli/blob/v2.89.0/pkg/cmd/pr/checks/output.go#L50-L63) 把取消显示成 `fail`，而 [`checks.go:248–254`](https://github.com/cli/cli/blob/v2.89.0/pkg/cmd/pr/checks/checks.go#L248-L254) 只根据失败、待定计数返回不同退出码。基线 `d78786fc3b467c629d9439a9331da1229bb670e0` 的 `wait-probe.ts:94–109` 与 `tool-factory.ts:1025–1039` 将合法的进程退出 0 直接解释成条件已满足。预检关于「真实 exit 0 + 本方漏判」的预期命中，不需要假定传输层改写了退出码。

本改动只属于 #2176 的取消误报子项。`F20261211wtres` 修的是超时回执，仍保留；原四类问题与回查不在此 PR 内。就绪只涵盖本次返回的检查项，并不证实所有所需检查都已注册、运行或可合入。

## 设计取舍

在 `F20261026wfpb` 的已有 CI 判定点补语义（`narrow-fix`）：处理同一条命令的可识别非 TTY 表格，不换 argv、不加 JSON/REST 二次查询、不重释其他命令的退出码。仅把旧的 exit 1 分支前移也不能捕获 exit 0，单搜 `cancel` 会漏掉实际的 `fail` 表示，而 JSON 导出成功的退出码不能证明 CI 通过。七项开工检查均未命中：不新增配置字段/枚举/开关、不新增状态生命周期、不新增调度/后台进程、不新增信号/消息格式、不新增持久化、不新增被持久记住的决策分支、不新增跨模块调用路径。

- `exit 0` 有可信 `fail/cancel` 立即报未通过，回显相关检查和值得追查的链接，不猜测这次是失败还是取消。只有至少一项 `pass` 且其余均为 `pass/skipping` 才报就绪；全跳过、空、未知、矛盾、格式不符或已知缺失的输出立即报未确认。
- `exit 1` 仍需可信业务表格与空 stderr 才确认 CI 失败；网络、GraphQL、无检查等继续在原预算内重试。`exit 8` 即使同时见取消仍按待定重试；没有执行回执仍停止，不盲目重试。
- 用收到的原表格分类，保留第二 TAB 列、行结束与空可选尾列；链接之后的描述是可选文本，[上游非 TTY 输出不转义描述中的 TAB](https://github.com/cli/go-gh/blob/v2.13.0/pkg/tableprinter/table.go#L244-L254)，不能把多出的 TAB 当成新状态列；人类摘要仍限 2048 字符，失败时优先回显相关行，而非表格开头。已有输出省略计数意味着不完整；本调用不设置 `window`，SDK `spill` 另存副本且不裁剪回调数据，本调用也没设置 `spill`。不启用这两条路径，不改变协议或每流 1 MiB 上限。
- 兼容代价：非普通非 TTY 格式、结构异常与全跳过宁可未确认，不能当绿灯。只消费接收端已有的省略提示，不能证明没有发生未标注的整行丢失，或某个 GitHub 必需检查根本未注册。

## 验收与回滚

| 场景 | 操作 | 预期结果 |
|---|---|---|
| 四个 pass 与一个 guard-macos fail、退出 0 | `npx vitest run tests/interface-adapters/agent-runtime/tools/wait-tool.test.ts -t '四个 pass'` | 基线红于 `not.toContain("until 条件通过")`；修复后同断言绿，原 argv 单次探测，回执未通过且有检查名/链接 |
| 正常、异常与边界 | `npx vitest run tests/interface-adapters/agent-runtime/tools/wait-tool.test.ts` | CRLF 与空尾列可读；未知、全跳、已知截断不报绿；超过 2 KiB 的失败行仍回显；合法长 CI 表仍就绪且成功正文仅回显前 2048 字符；描述含 TAB 时一次返回明确失败或可能取消；明确失败、待定、非 CI、超时和无回执各保留原对照 |
| 普通命令实际流式输出 | `npx vitest run tests/interface-adapters/agent-runtime/tools/wait-tool-real-probe.test.ts` | 普通命令仍按 exit 0 就绪，使用真实连接端执行测试探针，回显保持 2048 字符 |

已过最简检查：复用现有的探针回执、原 argv 和省略计数，标准库字符串解析，不新增依赖或执行路径。仓库关闭模型 Golden Gate；未执行模型 gate 或锚点重放，并非通过。若需回滚，revert 对应修复提交即可，无配置或数据需迁回；回滚会恢复取消项可能误报就绪的行为，改以实际检查状态核对。
