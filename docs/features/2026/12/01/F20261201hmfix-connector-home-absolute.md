---
id: F20261201hmfix
title: "hub connector HOME 相对路径漂移修复：supervisor 构造时 normalize 为绝对路径"
summary: "PR #2041 的 connector HOME 隔离设计把 `homeDir: path.join(dataDir, \"hub-connector-home\")` 以相对形态（dataDir 缺省 ./data）传给 supervisor，spawn 时直接作为子进程 HOME（hub-connector-supervisor.ts:191-192）。connector 自身 cwd 在主仓时解析无恙，但它派生的 bash 动作 cwd 在各对话工作区——相对 HOME 随 cwd 漂移到不存在的目录，一切依赖 HOME 的工具（gh/ssh/…）全数失联。2026-12-01 实证：多对话 GitHub 例行任务全瘫（issue 清单/标签/依赖检查），token 本身完好（macOS keyring）。修复：supervisor 构造函数把 homeDir normalize 为绝对路径（path.resolve），一处修复覆盖 spawn env 与身份/锁/台账全部消费点，物理位置不变（同一解析终点），配对不丢；附相对 homeDir → 绝对 HOME 的回归单测。"
change_type: fix
capability_test: "tests/frameworks/execution/hub-connector-supervisor.test.ts 新增回归用例「homeDir 相对路径：normalize 为绝对」；修复前红（env.HOME 非绝对）、修复后绿（9/9）"
intent:
  problem: "supervisor 用相对路径作子进程 HOME。connector 进程自己 cwd 固定在主仓，解析正常——故障被掩盖；但 bash 动作的 cwd 是各对话工作区（data/workspaces/<id>），`~` 展开漂移到对话工作区下不存在的 data/hub-connector-home，gh 找不到凭据配置报「从未登录」。危害三点：①多对话同时报障且各自误诊（建议重新 gh auth login——实际 token 完好，重登毫无必要）；②每条命令的 HOME 解析点都不同，写入 HOME 的东西散落各工作区；③git 不受影响（凭据 helper 在系统级 gitconfig），故障面不均匀，增加误诊概率。"
  solution: "在 HOME 注入源头（supervisor 构造函数）normalize：`this.opts.homeDir = path.resolve(options.homeDir)`。选构造函数而非 spawn 点，是因为 homeDir 有四个消费点（spawn env、mkdir、readFile 身份、rm 撤销），normalize 一处全覆盖；选 supervisor 而非 app.ts 装配点，是因为防御落在「HOME 语义的所有者」处，未来任何调用方传相对路径都安全。身份/锁/台账物理位置不变（supervisor 进程 cwd 固定，相对/绝对解析到同一处），设备配对与存量数据零迁移。"
  expected_effect: "connector 派生的 bash（任意 cwd）中 `~` 恒指向 <主仓>/data/hub-connector-home，gh/ssh 等依赖 HOME 的工具恢复可用；未来 dataDir 以相对形态传入时同类漂移不再可能；现有 supervisor 9 项测试全绿，行为无其他变化。"
  verify_by:
    type: behavior_check
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
tags: [connector, supervisor, home-isolation, bugfix, gh-cli]
modules:
  - execution
causal_links:
  - {type: "fixes", id: "F20261126expot", note: "修复其 PR-3（#2041）引入的 HOME 隔离设计缺陷：隔离目录语义保留，相对路径形态修正为绝对"}
---

# F20261201hmfix：hub connector HOME 相对路径漂移修复

## 背景与现场（2026-12-01 实证）

今晨起多个对话报「gh 账号有问题」。排查链（每步实测）：

1. bash 环境 `HOME=data/hub-connector-home`——**相对路径**，`~` 展开随 cwd 漂移；
2. bash 动作 cwd = 对话工作区（`data/workspaces/<对话ID>`），HOME 解析到对话工作区下不存在的目录 → `gh auth status` 报「not logged into any GitHub hosts」；
3. `HOME=/Users/orca gh auth status` 立即通过（token 在 macOS data protection keychain，keyring 模式完好，scopes 齐全）→ **不是账号问题，无需重新登录**；
4. git 不受影响：凭据 helper 配在系统级 gitconfig（osxkeychain），不依赖 HOME；
5. 根因代码：`src/app.ts:239` `dataDir` 缺省 `"./data"`（相对）→ `src/app.ts:889` `path.join(dataDir, "hub-connector-home")`（join 不 resolve）→ `src/frameworks/execution/hub-connector-supervisor.ts` spawn 时 `HOME: this.opts.homeDir`。

## 修改

单文件一行修复（`src/frameworks/execution/hub-connector-supervisor.ts` 构造函数）：

```ts
this.opts.homeDir = path.resolve(options.homeDir);
```

+ 相对路径 → 绝对 HOME 的回归单测（同文件测试套件）。

## Verification（bugfix 失败证据链）

### 失败用例证据（bugfix）

- 复现步骤：`npx vitest run tests/frameworks/execution/hub-connector-supervisor.test.ts`；构造 `homeDir` 相对路径（`path.relative(process.cwd(), mkdtemp(...))`）→ 断言 spawn env 的 HOME 为绝对。
- 修复前（normalize 行移除）：`× homeDir 相对路径：normalize 为绝对（HOME 不随子进程 cwd 漂移——2026-12-01 gh 失联事故回归）`，断言 `expect(path.isAbsolute(env.HOME!)).toBe(true)` 失败；其余 8 用例不受影响（现有 harness 用绝对 homeDir）。
- 修复后：`Tests 9 passed (9)`。
- 生产现场佐证（修复前实测）：bash 中 `gh auth status` → "You are not logged into any GitHub hosts"；`HOME=/Users/orca gh auth status` → ✓ chenlaicai (keyring)、`gh api user` → chenlaicai、`gh pr list` 正常出数据。

## 影响范围

- 直接：hub-connector-supervisor 的 homeDir 消费点（spawn env HOME/USERPROFILE、mkdir、身份 readFile/rm）——全部变为绝对路径，物理位置不变。
- 不变：connector 自身行为、配对流程、workspace-root（仅 connector 进程内使用，cwd 固定无漂移面，不在本次修改范围）。
- 部署生效条件：中枢主进程重启（supervisor 在中枢进程内）→ 重启后拉起的新 connector 子进程 HOME 为绝对路径。

## 风险

- 低：一行 normalize + 一条回归测试；绝对化后所有消费点解析终点与原相对解析（supervisor cwd 下）完全一致，无数据迁移、无配对影响。
- 已知残余：若未来有人在「非主仓 cwd」下启动中枢（dataDir 相对且 cwd 不同于 supervisor 解析时点）——本修复把 homeDir 锚定到 supervisor 进程的 cwd 语义，仍优于漂移；彻底解法（dataDir 入口统一绝对化）属另一话题，不混入本 PR。
