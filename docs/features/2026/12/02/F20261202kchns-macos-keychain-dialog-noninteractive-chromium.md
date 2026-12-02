---
id: F20261202kchns
title: "无头 Chrome/Chromium 截图不再弹「找不到钥匙串」：统一加 --use-mock-keychain"
summary: "2026-12-01/12-02 搭档两次目击 macOS 反复弹「找不到用于储存 Chrome 的钥匙串」。根因不是系统钥匙串故障（12-01 已验证 login 钥匙串完好），而是 agent 从 connector bash 直接 spawn Chrome/Chromium 截图：bash 的 HOME 是沙箱目录 data/hub-connector-home（无 Library/Keychains），浏览器启动存 Safe Storage 时找不到钥匙串，每次启动弹一次。证据：11:11:58 Chrome 调 SecKeychainAddCallback 后 0.2s SecurityAgent 拉起；当日同一时段的 6 条截图命令与 6 次 SecurityAgent 拉起一一对应。修法：仓内所有 Playwright/Chrome 启动点统一加 --use-mock-keychain，并在 UI 真机自查段写入硬提示。验证：加参数后截图正常产出、系统日志零 SecurityAgent。"
change_type: fix
intent:
  problem: "connector 沙箱 HOME 无钥匙串，agent 启动的无头 Chrome/Chromium 每次启动都弹 macOS「找不到用于储存 Chrome 的钥匙串」对话框，打扰搭档；12-01 首次目击时只定位到「某个应用在报」，未归因到自家浏览器自动化。"
  solution: "仓内所有浏览器启动点（game-shot/game-state、web e2e config + global-setup、page-visual 用例）统一传 --use-mock-keychain（内存假钥匙串），并在 code-implementation 的 UI 真机自查段写入临时脚本必须自带的硬提示。"
  expected_effect: "仓内启动的无头浏览器不再触发钥匙串弹窗（系统日志无 SecurityAgent 拉起），截图与 e2e 行为不变；临时手写 Chrome 命令有 skill 提示兜底。"
  verify_by:
    type: static_only
created_in_conversation: a23f0f4a-612c-46e9-8d83-be648ced720e
created_at: 2026-12-02T11:35:00+08:00
tags: [macos, keychain, headless-chrome, playwright, screenshot, ux-noise]
modules:
  - web
  - skill
  - docs
causal_links:
  - {type: "references", id: "F20261201hmfix", note: "同一沙箱 HOME 根因的另一面：HOME 绝对化修好了 gh 凭据，但沙箱 home 没有钥匙串，无头浏览器启动会弹系统钥匙串对话框"}
---

# 无头 Chrome/Chromium 截图不再弹「找不到钥匙串」（F20261202kchns）

## 现象（搭档两次目击）

- 2026-12-01 上午：搭档报「本电脑上老是在弹出什么 找不到钥匙串」，当时排查结论为「login 钥匙串本身正常，是某个应用在报找不到钥匙串」，未锁定具体应用。
- 2026-12-02 上午：搭档再次报同一弹窗并附截图——弹窗标题「找不到钥匙串」，正文「找不到用于储存"Chrome"的钥匙串。」，按钮「取消 / 还原为默认」。

## 根因（证据锚点）

链路：agent 从 connector bash 直接 spawn Chrome/Chromium 截图 → 该进程继承 bash 的 HOME → 浏览器启动初始化 Safe Storage 时访问钥匙串 → 找不到默认钥匙串 → 系统弹窗。

1. **沙箱 HOME 无钥匙串**（本人实测，2026-12-02）：
   - connector bash 的 `HOME=/Users/orca/ai/otter-buddy/data/hub-connector-home`（绝对化见 F20261201hmfix）；
   - 该目录下只有 `.cache/.config/.npm/.pi/Library{Application Support, Caches}`，无 `Library/Keychains`；
   - `HOME=…/data/hub-connector-home security list-keychains` 只列 `"/Library/Keychains/System.keychain"`；`security default-keychain` 报 `A default keychain could not be found.`（退出码 1）。
2. **Chrome 启动确实访问钥匙串并触发弹窗**（统一日志锚点）：
   - `2026-12-02 11:11:58.514  Google Chrome[99920] (Security) SecKeychainAddCallback`；
   - `2026-12-02 11:11:58.727  SecurityAgent[99949] …`（弹窗宿主被拉起，间隔 0.2s）。
3. **弹窗节奏与截图命令一一对应**（当日另一个对话为 cpa #523 画架构图，连续用无头 Chrome 截图验证；命令见 invoke_events）：

   | 截图命令时刻 | Chrome 进程启动 | SecurityAgent 拉起 |
   | --- | --- | --- |
   | 11:05:42 | 11:05:50 Chrome[96977] | 11:05:50 SecurityAgent[97082] |
   | 11:06:58 | 11:07:05 Chrome[97548] | 11:07:05 SecurityAgent[97596] |
   | 11:07:46（改 SVG + 渲染同一条命令） | 11:07:46 Chrome[97821] | 11:07:46 SecurityAgent[97829] |
   | 11:08:43 | 11:08:43 Chrome[98179] | 11:08:43 SecurityAgent[98187] |
   | 11:11:28（生成 card.svg + 渲染同一条命令） | 11:11:35 Chrome[99276] | 11:11:35 SecurityAgent[99443] |
   | 11:11:58 | 11:11:58 Chrome[99920] | 11:11:58 SecurityAgent[99949] |

   6 条命令 → 6 次 Chrome 启动 → 6 个不同 SecurityAgent PID，逐一对应（日志复核命令：`log show --start '2026-12-02 11:04:00' --end '2026-12-02 11:13:30' --predicate 'process == "SecurityAgent"'` 去重 PID 得 6 个）。
4. 结论：不是系统钥匙串损坏，也不是恶意软件；是 agent 启动的无头浏览器在沙箱 HOME 下找不到钥匙串，每次启动弹一次。

## 修法

**修法决策树选择：① 既有机制语义内修（narrow-fix）**——不缺机制，缺的是启动参数。

**机制识别检查点逐项判定**：新增配置字段/枚举？否。新增状态生命周期？否。新增定时任务/后台进程？否。新增信号类型/消息格式？否。新增持久化存储？否。新增决策分支（结果被记住并影响后续行为）？否。新增跨模块调用路径？否。——未命中任何一项，判定为 narrow-fix，不涉净新增机制。

改动清单：

| 文件 | 改动 |
| --- | --- |
| `scripts/game/lib/launch.mjs` | 新增导出 `CHROMIUM_LAUNCH_ARGS = ["--use-mock-keychain"]`，注释写明沙箱 HOME 无钥匙串的根因 |
| `scripts/game/game-shot.mjs` / `game-state.mjs` | `chromium.launch({ args: CHROMIUM_LAUNCH_ARGS })` |
| `web/playwright.config.ts` | `use.launchOptions.args = ['--use-mock-keychain']`（覆盖 e2e 测试运行器启动的浏览器） |
| `web/e2e/global-setup.ts` | 登录预置脚本自建的浏览器同样加参数 |
| `tests/web-mahjong/page-visual.test.ts` | 视觉用例自建浏览器同样加参数 |
| `.pi/skills/code-implementation/SKILL.md` | UI 真机自查段增加「macOS 无头浏览器启动参数」硬提示：临时脚本直调 Chrome/Playwright 必须自带该参数 |
| `.pi/skills/visual-design/references/web/toolchain.md` | 「独立 HTML 交付前浏览器实际打开」约定补同款提示 |

## 验证

### 失败证据（bugfix，修复前）

自然实验（无需额外造弹窗）：同日 6 次未带参数的截图命令 → 6 次 SecurityAgent 拉起（6 个不同 PID），时间对照见上「根因」第 3 条；11:11:58 的日志序列（Chrome SecKeychainAddCallback → 0.2s 后 SecurityAgent）是单次弹窗的直接因果证据。

### 修复后证据

1. 受控对照（同沙箱 HOME、同命令，仅加参数）：
   `HOME=…/data/hub-connector-home "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --use-mock-keychain … --screenshot=/tmp/kc-test/shot.png file:///tmp/kc-test/t.html`
   → `5945 bytes written`，截图产出正常；同期统一日志 `SecurityAgent` 事件数 0（11:26:50–11:28:30 窗口）。
2. 仓内脚本实跑（本 worktree）：
   `node scripts/game/game-shot.mjs game/index.html --out=/tmp/kchns-shot.png`
   → `path=/tmp/kchns-shot.png size=480x270 bytes=40893 tick=4`；同期 `chrome-headless-shell[42137]` 于 11:33:52 启动，统一日志 `SecurityAgent` 事件数 0（11:33:40–11:34:05 窗口）。

### 未覆盖边界

任意 otter 在临时 bash 里手写 Chrome/Chromium 命令时，参数仍可能漏带——已在 code-implementation 的 UI 真机自查段与 visual-design 的 web 工具链约定写入提示；未加机械守卫（bash 守卫的职责边界是破坏性命令，不为 UX 噪音扩权）。

## 影响范围与风险

- 影响：仅浏览器启动参数；页面加载、渲染、截图输出不变（game-shot 实跑截图字节数正常）。
- 假钥匙串语义：`--use-mock-keychain` 让浏览器使用内存假钥匙串，密码/密钥不落系统钥匙串。自动化场景不需要真实钥匙串：e2e 登录态由 Playwright `storageState` 以明文 JSON 持久化，不依赖钥匙串解密。
- Linux CI：该开关由 Chromium 忽略，不影响既有 CI 行为。
- 回滚：revert 本 PR 即可，无数据/配置迁移。
