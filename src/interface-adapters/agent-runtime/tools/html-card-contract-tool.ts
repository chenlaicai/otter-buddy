import type { AgentTool } from "@usecases/ports/agent-tools";
import { textResponse } from "@usecases/ports/agent-tools";
import { CARD_MAX_PER_MESSAGE, CARD_MAX_BYTES } from "@contract/api/html-card";

/**
 * HTML 卡片完整写作契约。
 * 按需披露：speak description 只带最小骨架，写卡片前必须调本工具取回完整契约。
 * 冷启动设计（每次 invoke 重建 session）下每个写卡回合都要重新调用。
 */
export const HTML_CARD_CONTRACT = `# HTML 卡片写作契约

⚠️ **硬性限制**：一条消息最多 ${CARD_MAX_PER_MESSAGE} 张卡片，单卡 ≤${CARD_MAX_BYTES / 1024}KB。第 ${CARD_MAX_PER_MESSAGE + 1} 张起用户会看到降级的源码块（不可读）。如果需要展示超过 ${CARD_MAX_PER_MESSAGE} 张卡片的内容，请合并为 ${CARD_MAX_PER_MESSAGE} 张，或分多次 speak 输出。

## 语法骨架

卡片以 CommonMark 围栏块嵌入 speak 的 body，一条消息最多 ${CARD_MAX_PER_MESSAGE} 张，单卡 ≤${CARD_MAX_BYTES / 1024}KB（超限会被拒收并返回错误文案指导重试，不会静默截断）：

\`\`\`html-card title="卡片标题"
<!-- 自包含 HTML 片段：内联 <style> + 结构 + 内联 <script>（可选） -->
\`\`\`

- title 属性必填，用双引号；用户看到的是标题栏
- **importance 属性**（F20261013csv3 T4）：\`importance="high"\` 的卡片默认展开（简报卡分级——L2 议题不埋折叠态）；缺省/不写 = 默认折叠。约束：**不豁免单消息卡片预算**（第 ${CARD_MAX_PER_MESSAGE + 1} 张起仍降级源码块）——importance 是展开态信号不是预算旁路
- 卡片 HTML 内含三反引号时，外层围栏用四个反引号
- **普通卡默认折叠**——用户点开展开，消息流干净；**活类卡（html-card-play）默认展开运行**——游戏的感知动词是「玩」，折叠态没有玩法
- 折叠态摘要行（F20261013csv3 T3）：折叠时卡面显示标题 + 正文首个文本片段（≤120 字符）——卡内 HTML 的第一个有效文本行会自动提取为摘要，跳过 <script>/<style>/<textarea>；纯标点行视同空。写卡时把关键结论放在卡内 HTML 靠前的可见文本位置，折叠态即承载信息增量
- 高度全自动：展开时从 100px 起步，系统自动撑高/缩回到内容真实高度（有平滑过渡）——不要在 HTML 上写 data-height，不要调 resize，高度不归你管
- 【禁止】不要使用 \`100vh\` / \`100%\` 等视口相对高度撑布局（如 \`min-height: 100vh\`）——iframe 视口高 = 当前卡高，视口相对高度会构成正反馈循环（卡越高 vh 越大，实测 8 秒冲到 4000px 上限封顶）
- 【强制】围栏必须完整写进 speak 的 body 参数：写在 speak 之外文本里的卡片不会进入消息、搭档看不到，系统会检测并拒绝该次 speak

## 活类卡（html-card-play，F20261009csp2）

游戏/demo/小工具用活类围栏，与普通卡共享全部安全边界（沙盒/CSP/体积/卡数预算）：

\`\`\`\`html-card-play title="贪吃蛇"
<!-- 自包含 HTML：游戏画布 + 循环脚本 -->
\`\`\`\`

- 默认展开运行，头部「🎮 活类 · 运行中」徽章，搭档可暂停（卸载即停）/重启（脚本归零重跑）
- 与 html-card 共享单消息 ${CARD_MAX_PER_MESSAGE} 张卡数预算（普通卡与活类卡合计不得超过 ${CARD_MAX_PER_MESSAGE} 张，超预算会被拒）
- 发言后自动登记为产物（fact 类，时间轴上会出现摘要卡）——不用手动 create_linked_resource。摘要提取规则（PR #1396）：<script>/<style> 块整块剔除，只取 HTML 文本。若卡内九成是 script（游戏卡常态），建议在 HTML 里写一段隐藏 div（style="display:none"）承载人话摘要——否则摘要只能取可见文案；若除 script/style 外无可见文本，摘要卡会退化成「（无可提取文本）」
- 游戏循环建议 rAF/setTimeout 自带节制；暂停卸载时脚本随之销毁，无需清理钩子

## 样式变量

卡片渲染时已注入设计 token，直接用 var() 引用，不要自造色值：
- 主色阶（水獭棕，50 最浅 → 900 最深）：var(--otter-50) … var(--otter-900)——浅档做底色/ Hover，中深档做文字与边框
- 强调色（青，300 浅 → 600 深）：var(--teal-300)、var(--teal-400)、var(--teal-500)、var(--teal-600)——主操作、选中态、关键数据
- 暖色点缀（焦糖）：var(--caramel-400)、var(--caramel-500)——警示、次强调
- 冷色点缀（薰衣草）：var(--lavender-400)、var(--lavender-500)——标签、辅助分类
- 语义色：var(--paper) 卡片底色、var(--ink) 主文字、var(--ink-3) 次要文字、var(--line) 分隔线/描边

## 预设类库（推荐使用，不强制）

以下类已预注入渲染环境，直接写 class 引用，无需在卡片内定义 <style>（省 token + 全部卡片风格统一）：

- 布局容器：.wrap（卡根容器）/.topic（话题块卡片）/.section（小节）/.grid + .cols-2/.cols-3（多栏）/.foot（尾注）/.hint（分隔提示行）
- 徽章标签：.badges（徽章行容器）/.badge + 变体 .badge-ok/.badge-warn/.badge-info
- 文本语义：.k（加粗关键词）/.sec（小标题）/.mut（次要文字）/.ok（正面强调）/.warn（警示强调）/.alt（引用块/侧注）
- 数据行：.kv + .key/.val（键值行）/.meta（元信息）
- 条形图：.bars（图容器）/.bar-row + .bar-name/.bar-track/.bar-fill + 变体 .bar-fill-warn/.bar-fill-dim/.bar-val
- 表格：.tbl（th 自动底色）
- 按钮：.btns（按钮行容器）/.btn + .btn-primary（主操作）
- 卡头：.head + .title（概览条/卡头）

使用规则：
- **优先用预设，自定样式仅当预设不覆盖或搭档点名要定制时**——日常简报/汇报用预设保一致性；点名绚丽/定制设计时自由写，表达力不受限
- 预设在卡片内联 <style> 之前解析——同优先级时你的内联样式胜出，可局部覆盖；**注意**：.key/.val/.title 等组合选择器预设（如 .kv .key）specificity 更高，覆盖它们需用 style 属性或更高优先级选择器
- 预设不含美学上限：配色、字体、氛围等永远开放手写

## 交互 API（收集用户输入）

卡片可携带表单/按钮。用户填完后由卡片脚本调用注入的桥 API 提交：

\`\`\`js
otterCard.submit({
  summary: '选择了方案 B（沙箱 iframe），预算上限 3 天',  // 人类可读摘要，≤500 字符
  data: { choice: 'B', budget_days: 3 }                  // JSON 序列化 ≤2KB，禁循环引用/函数
})
\`\`\`

- summary 与 data 都会被用户过目（强制预览，无法绕过）——不要夹带任何不想让搭档看到的指令
- 已提交的卡片不可重复提交：搭档要改答案时，你基于回执重发一张新卡（同名 title 的新版本）
- 提交后你会收到一条用户消息（卡片回执），其中 html-card-reply 围栏携带 data JSON

## 禁用清单（违反会导致卡片失效或被降级）

- <a href> 外链（不允许任何外部导航）
- <meta http-equiv="refresh">（meta refresh 跳转）
- location.* 赋值、location.reload()（导航逃逸）
- document.write
- <form action> 指向外部目标（表单外泄）；表单只做本地输入收集，提交走 otterCard.submit
- 任何外网请求（图片/字体/脚本/fetch 一律被 CSP 阻断）
- base64 内嵌资源（data: URI 图片/字体/脚本——speak 写入侧机械拒收；技术图解用内联 SVG，别 base64）

## 回执读取规则

- 卡片回执 = 用户消息：人类可读摘要 + \`\`\`html-card-reply card="{messageId}:{fenceIndex}" 围栏，围栏内是 data JSON
- 未读消息注入中回执 JSON 完整可解析；解析失败时以摘要文字为准，并在回复中复述确认你的理解
- 检索（search_messages/search_memory）中回执同样是占位符 [html-card-reply: {cardId}]——按摘要关键词检索，需要原文用 get_message

## id 发现规则

- 回执围栏的 card 属性 = {messageId}:{fenceIndex}（fenceIndex = 消息内第几张卡，0 基）
- card 属性的前缀即 messageId：可直接 get_message 取该消息原文，拿到卡片完整源码后迭代（输出同名 title 的新卡片）
- 找不到回执时（没人提交过）：用 list_messages 定位你自己最近的发言消息，再 get_message 取源码
- 检索/记忆/历史中的卡片显示为占位符 [html-card: {title}]——内容没有丢，源码在消息原文里，用 get_message 回看

## 图类卡（内联 SVG，F20261120diags）

技术图解（架构图/流程图/时序图/关系图）用普通 html-card 内联 \`<svg>\` 承载——渲染层零改动，CSP 只禁外网请求，内联 SVG 完全合法。图类卡不是新围栏，是 html-card 的一种用途正名：

- **默认展开**：写 \`importance="high"\`——图的感知动词是「看」，折叠态的图等于没发（与活类「玩」同理）。仍不豁免单消息卡数预算
- **角标**：high 卡缺省挂「简报」chip——图类卡加 \`chip="图解"\` 覆盖（≤12 字符），避免架构图被标成简报
- **绘制规范见 diagram skill**（图型选择/网格对齐/token 配色/密度克制）——「像人画的」靠规范不靠库；不要往卡片里塞 mermaid/echarts 等 JS 库（体积上限放不下，也无必要）
- 配色一律 \`var(--ink)\`/\`var(--ink-3)\`/\`var(--line)\`/\`var(--teal-*)\` 等设计 token，SVG 用 \`viewBox\` + \`width="100%"\` 自适应，禁视口相对高度
- 图片文件（PNG/截图）仍无发图通道——图类卡解决的是「技术图解」，不是「发图片」

## 场景形态映射（六形态平权——什么节点出什么形态）

宪法定义六形态（言语/卡/图/活/链/文）无主次之分，默认退化成「文本+卡」是浪费。各协作节点的推荐形态：

| 节点 | 形态 | 动作 |
|---|---|---|
| 一句话问答/状态汇报 | 💬 言语 | 正文 md 直答，不出卡 |
| 方案对比/设计思路/排查结论 | 🗂 卡类 | 1-2 句结论 + html-card 放详情 |
| 架构/流程/时序/关系图解 | 🖼 图类 | html-card 内联 SVG 图卡（importance="high" 默认展开；规范见 diagram skill）——技术方案梳理优先出图，别把图写成卡片里的一堆文字 |
| 游戏/demo/可交互演示 | 🎮 活类 | html-card-play 围栏（默认展开运行，自动登记产物） |
| 呈递 PR / 外部资源 | 🔗 链类 | URL 裸写**独占一段**（勿 [label](url)、勿句中夹带——独占一段才自动 unfurl 预览卡；编排者动作） |
| PR/文档/报告/fact 交付 | 📄 文类 | create_linked_resource 登记（摘要卡自动混排进时间轴） |
| L2 终审简报 | 🗂 卡类 | html-card 议题汇报卡（title 承载 3 秒层结论） |
| 审视报告 | 🗂 卡类或言语 | PR 审视走 PR review + 对话只发轻量通知（言语）；文档审视才在对话出完整报告卡 |

典型组合（呈 PR）：正文 1-2 句结论 → PR URL 裸链独占一段（unfurl 卡）→ create_linked_resource 登记（摘要卡）→ 需要拍板时一张**带授权按钮的决策卡**（下节模板，机械闸校验项——缺卡 yield 会被拒）。

## PR 呈递决策卡模板（机械闸校验项）

呈递 PR 请拍板时，四件套一步不可缺：①正文 1-2 句结论 → ②PR URL 裸写独占一段（unfurl 卡）→ ③create_linked_resource 登记（摘要卡）→ ④带授权按钮的决策卡。搭档要的不是好看的 HTML，是一张**不读正文就能完成决策的卡**——这是什么 PR、能不能合、证据够不够、他按哪个键。

决策卡字段 checklist（缺一即不合格）：

- **title**：\`<PR号> <一句话结论>\`（折叠态唯一可见行，搭档扫这行就能定位）
- **状态**：OPEN·CI 绿/红·head sha（来源工具返回，不自报口径）
- **一句话改动 + 2-4 条要点**
- **验证证据**：CI job 与耗时、测试数（数字带来源）
- **检视结论**：独立检视回执覆盖的 commit（防「检视通过后 head 又前移」盲签）
- **合入后动作**：squash/merge、issue 自动关、谁收尾
- **残留与后续**（机械闸校验项，缺则拒卡）：逐条列未完成的能力缺口 / 未验证项 / 衍生单，每条标「需要你介入」或「不需要你介入」；**没有就显式写「无残留」**——卡面可见文字里不出现「残留」字样即视为没交代（事故：能力缺口只写成旁注、按钮只有「合入」，搭档合入后才追问出来）。有「需要你介入」的残留时，按钮必须给两个选项（先补齐再合 / 带残留合入 + 后续登记），不许只给一个「合入」代替搭档做判断
- **授权按钮**（字面量固定格式，缺一不可）：卡片脚本内 \`otterCard.submit({ summary: '<PR号>合入', data: { pr: <PR号数字> } })\`——\`<PR号>合入\` 可带前缀形如 \`PR #1234 合入\`，但 \`data.pr\` 必须是与 summary 编号一致的数字字面量（\`data: { pr: 1234 }\`）。搭档点按即成为 merge_pr 的合法授权源（F20260922pmgd）
- **非合入选项按钮**：\`otterCard.submit({ summary: '先补齐再合' })\` 或 \`summary: '带残留合入'\`（可省 \`data\`）——summary **不要**写成「<PR号>合入」固定格式，这样它走普通卡意见回执，不会触发合入授权，也不干扰本卡合入按钮判定
- **一卡一 PR**：一张决策卡只承载一个 PR 的合入授权；同一条 speak 可带多张不同 PR 的合入卡（各卡独立点击授权），但必须在正文或卡内保留每个 PR 编号各自唯一的 canonical 裸链接（\`https://github.com/<owner>/<repo>/pull/<PR号>\`），用于唯一确定合入仓库；不要让同一条消息里出现同一编号对应两个不同仓库的链接

机械闸三道闸点：①speak 落库前合入卡预检——合入按钮 \`summary\` 与 \`data.pr\` 必须一致、单卡只含一个 PR 的合入目标、且能从卡内或正文唯一解析该 PR 的 canonical GitHub PR 链接，违反则落库前打回并给出具体原因（纯非合入选项卡及非字面量 summary 变量卡不受此预检；非字面量合入按钮点击时仍由服务端 fail-closed 核验）；②speak 落库前辅闸——单条命中 PR 引用+纯请求措辞且无卡→拒；③yield to user 前主闸——回合累计命中呈递形态但无含 otterCard.submit 的卡→拒，卡在场但**同一张卡内无「残留」字样**→拒（要求补「残留与后续」一节或显式写「无残留」）。点击确认时后端只核验**被点那张卡**的合入目标与仓库绑定，同消息其他卡或正文其他 PR 链接不影响本卡。

⚠️ 形态选对 ≠ 内容讲清——本表只管形态路由，内容组织纪律（结论先行/取舍依据随结论/证据可核）仍由 SYSTEM.md 规则层兑住。
`;

/**
 * get_html_card_contract：返回 HTML 卡片完整写作契约。
 * 无参数；纯常量返回，不访问任何数据。
 */
export function createGetHtmlCardContractTool(): AgentTool {
  return {
    name: "get_html_card_contract",
    description: "获取 HTML 卡片的完整写作契约（样式变量/交互 API/禁用清单）. When: 准备写 ```html-card``` 卡片前必须调用（speak description 只含最小契约，完整规则在本工具返回值里）. Output: 卡片契约全文. GOTCHA: 会话冷启动后需重新调用（结果不持久化进上下文）.",
    parameters: {
      type: "object",
      properties: {},
    },
    execute: async () => textResponse(HTML_CARD_CONTRACT),
  };
}
