import { describe, it, expect } from "vitest";
import { truncateToolResult, textResponse, MAX_TOOL_RESULT_CHARS } from "@usecases/ports/agent-tools";
import { validateSpeakBody, hasCardOutsideSpeak, hasCardFences, hasUnclosedCardFence, extractPlayableCardSummary, stripToolCallSerializationLeak } from "../../src/interface-adapters/agent-runtime/tools/tool-helpers";

/** validateSpeakBody 新校验逻辑测试 */
describe("validateSpeakBody（F20260915hcel 弹性化）", () => {
  it("空 body 被拒绝", () => {
    expect(validateSpeakBody(undefined, "")).toContain("body 不能为空");
    expect(validateSpeakBody(undefined, "  ")).toContain("body 不能为空");
  });

  it("纯文本无卡片通过", () => {
    expect(validateSpeakBody(undefined, "你好世界")).toBeNull();
  });

  it("1 张小卡片通过", () => {
    const body = '前置文本\n```html-card title="测试"\n<div>hello</div>\n```\n后置文本';
    expect(validateSpeakBody(undefined, body)).toBeNull();
  });

  it("2 张卡片通过", () => {
    const body = '```html-card title="A"\n<div>a</div>\n```\n中间\n```html-card title="B"\n<div>b</div>\n```';
    expect(validateSpeakBody(undefined, body)).toBeNull();
  });

  it("3-4 张卡片通过（预算 2→4，2026-12-23 拍板）；5 张被拒绝", () => {
    const card = (t: string) => '```html-card title="' + t + '"\n<div>' + t + '</div>\n```';
    expect(validateSpeakBody(undefined, [card("A"), card("B"), card("C")].join("\n"))).toBeNull();
    expect(validateSpeakBody(undefined, [card("A"), card("B"), card("C"), card("D")].join("\n"))).toBeNull();
    const result = validateSpeakBody(undefined, [card("A"), card("B"), card("C"), card("D"), card("E")].join("\n"));
    expect(result).toContain("5 张");
    expect(result).toContain("最多支持 4 张");
  });

  it("F20261009csp2：活类与普通卡共享卡数预算（2 普通 + 2 活类通过；+1 活类被拒——预算 4）", () => {
    const four = '```html-card title="A"\n<div>a</div>\n```\n```html-card title="B"\n<div>b</div>\n```\n```html-card-play title="游戏"\n<canvas></canvas>\n```\n```html-card-play title="游戏二"\n<canvas></canvas>\n```';
    expect(validateSpeakBody(undefined, four)).toBeNull();
    const five = four + '\n```html-card-play title="又一个"\n<canvas></canvas>\n```';
    const result = validateSpeakBody(undefined, five);
    expect(result).toContain("5 张");
    expect(result).toContain("最多支持 4 张");
  });

  it("F20261009csp2：纯活类卡 1 张通过，体积校验与普通卡同口径", () => {
    const one = '```html-card-play title="贪吃蛇"\n<canvas id="g"></canvas>\n```';
    expect(validateSpeakBody(undefined, one)).toBeNull();
    expect(hasCardFences(one)).toBe(true);
  });

  it("单卡 1MB 边界通过（恰好 1048576 字节——只量围栏内 HTML，围栏语法不计入；预算 256KB→1MB，2026-12-23 拍板）", () => {
    const content = "x".repeat(1048576);
    const body = `\`\`\`html-card title="大卡"\n${content}\n\`\`\``;
    expect(validateSpeakBody(undefined, body)).toBeNull();
  });

  it("单卡超 1MB 被拒绝（只量围栏内 HTML，不量正文散文）", () => {
    const content = "x".repeat(1048577);
    const body = `\`\`\`html-card title="超大卡"\n${content}\n\`\`\``;
    const result = validateSpeakBody(undefined, body);
    expect(result).toContain("超出");
    expect(result).toContain("体积限制");
  });

  it("正文散文不计入体积校验（1048000B 卡 + 10KB 正文通过——若散文计入则超限被拒，1MB 下保持判别力）", () => {
    const cardContent = "x".repeat(1048000); // 逼近 1MB 上限的卡片
    const prose = "y".repeat(10000); // 10KB 正文（计入则 1058000 > 1048576）
    const body = `${prose}\n\`\`\`html-card title="合规卡"\n${cardContent}\n\`\`\`\n${prose}`;
    expect(validateSpeakBody(undefined, body)).toBeNull();
  });

  it("卡片含 base64 内嵌资源被机械拒收（体积放宽后防护不削弱）", () => {
    const body = '```html-card title="图"\n<img src="data:image/png;base64,iVBORw0KGgo="/>\n```';
    const result = validateSpeakBody(undefined, body);
    expect(result).toContain("base64");
  });

  it("正文散文含 base64 字样不误伤（只量围栏内 HTML）", () => {
    const body = '讨论 ;base64, 编码原理\n```html-card title="干净卡"\n<p>ok</p>\n```';
    expect(validateSpeakBody(undefined, body)).toBeNull();
  });

  it("围栏内纯文字提及 base64 不误伤（无 data: URI 形态；<pre> 示例/脚本字符串同理）", () => {
    const body = '```html-card title="科普卡"\n<pre>data URI 形如 data:类型;base64, 后接内容，;base64, 是标记</pre>\n```';
    expect(validateSpeakBody(undefined, body)).toBeNull();
  });

  it("卡片写在 speak 外：#2317 起放行正文并标记提醒（不再硬拒死循环）", () => {
    const turnText = '```html-card title="外"\n<div>outside</div>\n```';
    const body = "正文没有卡片";
    expect(validateSpeakBody(turnText, body)).toBeNull();
    expect(hasCardOutsideSpeak(turnText, body)).toBe(true);
  });

  it("html-card-reply 不算卡片", () => {
    const body = '```html-card-reply card="m:0"\n{}\n```';
    expect(validateSpeakBody(undefined, body)).toBeNull();
  });

  // 嵌套围栏 under-measure 修复回归——改 remark 解析后体积完整测量。
  it("F20261022cfme：嵌套围栏（开4内嵌3）卡片体积完整测量——超上限被拒（修复前正则 under-measure 漏报）", () => {
    const big = "x".repeat(1100000);
    const body = '````html-card title="嵌套大卡"\n<p>head</p>\n```\nembedded\n```\n' + big + '\n````';
    const result = validateSpeakBody(undefined, body);
    expect(result).toContain("超出");
    expect(result).toContain("体积限制");
  });

  it("F20261022cfme：嵌套围栏（开4内嵌3）卡片体积小——通过", () => {
    const body = '````html-card title="嵌套小卡"\n<p>head</p>\n```\nembedded\n```\n<div>tail</div>\n````';
    expect(validateSpeakBody(undefined, body)).toBeNull();
  });

  it("F20261022cfme：反引号开 + ~~~ 嵌套卡片体积完整测量——超上限被拒", () => {
    const big = "x".repeat(1100000);
    const body = '```html-card title="波浪嵌套"\n<p>head</p>\n~~~\nembedded\n~~~\n' + big + '\n```';
    const result = validateSpeakBody(undefined, body);
    expect(result).toContain("超出");
    expect(result).toContain("体积限制");
  });

  it("F20261022cfme：嵌套围栏卡计数为 1 张（内嵌代码块不误计为独立卡，count/measure 同源）", () => {
    const one = '````html-card title="嵌套"\n<p>a</p>\n```\ncode\n```\n<b>b</b>\n````';
    expect(hasCardFences(one)).toBe(true);
    // 2 张嵌套卡同 message：计数应为 2（不超限），且内嵌围栏不额外计卡
    const two = one + '\n' + one;
    expect(validateSpeakBody(undefined, two)).toBeNull();
  });

  it("F20261022cfme（S2）：「卡片写在 speak 外」检测——body 有卡时不误报（presence 复用 count，remark 口径）", () => {
    const card = '```html-card title="a"\n<x/>\n```';
    // assistant 与 body 都有卡：不报「卡片写在 speak 外」（反向补全）
    expect(validateSpeakBody(card, card)).toBeNull();
  });

  // （补牙）：两条行为变化的有牙回归——旧正则下修复前红（case A 丢卡放行、case B 误拦）。
  it("F20261022cfme（S2 行为）：body 假围栏字样 + assistant 真卡——放行并标记提醒（不再硬拒）", () => {
    const turn = '```html-card title="外"\n<div>x</div>\n```';
    const body = '说明：\n\n    ```html-card\n    字样\n';
    expect(validateSpeakBody(turn, body)).toBeNull();
    expect(hasCardOutsideSpeak(turn, body)).toBe(true);
  });

  it("F20261022cfme（S2 行为）：assistant 散文提及围栏字样——不误报 speak 之外（防误拦回退）", () => {
    expect(validateSpeakBody("这里提到 ```html-card 这种写法", "正常正文")).toBeNull();
  });
});

describe("hasCardFences", () => {
  it("有卡片返回 true", () => {
    expect(hasCardFences('```html-card title="a"\n<x/>\n```')).toBe(true);
  });

  it("无卡片返回 false", () => {
    expect(hasCardFences("纯文本")).toBe(false);
  });

  it("html-card-reply 不算", () => {
    expect(hasCardFences('```html-card-reply card="m:0"\n{}\n```')).toBe(false);
  });
});

describe("truncateToolResult", () => {
  it("短结果不被截断", () => {
    const result = textResponse("hello world");
    const truncated = truncateToolResult(result);
    expect(truncated.content[0].text).toBe("hello world");
  });

  it("恰好 MAX_TOOL_RESULT_CHARS 字符的结果不被截断", () => {
    const text = "a".repeat(MAX_TOOL_RESULT_CHARS);
    const result = textResponse(text);
    const truncated = truncateToolResult(result);
    expect(truncated.content[0].text).toBe(text);
  });

  it("超过阈值的 text block 被截断并附加提示", () => {
    const longText = "x".repeat(20_000);
    const result = textResponse(longText);
    const truncated = truncateToolResult(result);
    expect(truncated.content[0].text).toContain("[结果已截断");
    expect(truncated.content[0].text).toContain("请缩小查询范围");
  });

  // 质疑 1 修复：JSON 截断必须走到条目边界分支，不能假通过
  it("JSON 数组在条目边界截断，结果是合法 JSON", () => {
    const entries = Array.from({ length: 20 }, (_, i) => ({
      id: `e${i}`,
      content: "x".repeat(1000),
      score: 0.5,
    }));
    const jsonText = JSON.stringify(entries);
    const result = textResponse(jsonText);
    const truncated = truncateToolResult(result);
    const text = truncated.content[0].text;

    // 截断提示存在（不泄露长度信息）
    expect(text).toContain("[结果已截断");
    expect(text).not.toMatch(/\d+ 字符/);

    // \n] 之前的部分必须是合法 JSON（条目边界截断）
    const bracketIdx = text.indexOf("\n]");
    expect(bracketIdx).toBeGreaterThan(0);
    const jsonPart = text.slice(0, bracketIdx + 2);
    const parsed = JSON.parse(jsonPart);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.length).toBeLessThan(20); // 确实截断了
    // 每个保留的条目结构完整
    expect(parsed[0]).toHaveProperty("id");
    expect(parsed[0]).toHaveProperty("content");
  });

  // 质疑 2 修复：非 JSON 文本截断路径
  it("非 JSON 长文本走纯字符截断，不产生 JSON 闭合", () => {
    const longText = "A".repeat(20_000);
    const result = textResponse(longText);
    const truncated = truncateToolResult(result);
    const text = truncated.content[0].text;

    // 被截断了
    expect(text).toContain("[结果已截断");
    // 不应以 \n] 结尾（不是 JSON 分支）
    expect(text).not.toMatch(/\n\]$/);
    // 截断后的主体部分长度 <= 阈值
    const tipIdx = text.indexOf("\n\n[结果已截断");
    expect(tipIdx).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
  });

  // 质疑 4 修复：多 block 时各 block 独立截断
  it("多 block 时各 block 独立截断，block 数量不变", () => {
    const result = {
      content: [
        { type: "text" as const, text: "x".repeat(20_000) },
        { type: "text" as const, text: "short" },
      ],
      details: {},
    };
    const truncated = truncateToolResult(result);
    expect(truncated.content.length).toBe(2);
    expect(truncated.content[0].text).toContain("[结果已截断");
    expect(truncated.content[1].text).toBe("short");
  });

  // 质疑 9 修复：details/terminate 透传
  it("details 和 terminate 字段透传不丢失", () => {
    const result = {
      content: [{ type: "text" as const, text: "hello" }],
      details: { foo: "bar", nested: { a: 1 } },
      terminate: true,
    };
    const truncated = truncateToolResult(result);
    expect(truncated.details).toEqual({ foo: "bar", nested: { a: 1 } });
    expect(truncated.terminate).toBe(true);
  });

  // 质疑 3 补充：大条目 JSON 退化路径
  it("JSON 数组单条目超阈值时退化到纯截断不崩溃", () => {
    const entries = [{ id: "e1", content: "x".repeat(16_000) }];
    const jsonText = JSON.stringify(entries);
    const result = textResponse(jsonText);
    const truncated = truncateToolResult(result);
    expect(truncated.content[0].text).toContain("[结果已截断");
  });

  // 观察 1 补充：嵌套 JSON 结构支持
  it("嵌套 JSON 结构（wrapper + array）在条目边界截断", () => {
    const entries = Array.from({ length: 20 }, (_, i) => ({
      id: `e${i}`,
      content: "x".repeat(1000),
    }));
    const jsonText = JSON.stringify({ data: entries, total: 20 });
    const result = textResponse(jsonText);
    const truncated = truncateToolResult(result);
    const text = truncated.content[0].text;

    expect(text).toContain("[结果已截断");
    // 应在数组内条目边界截断
    const arrStart = text.indexOf("[");
    expect(arrStart).toBeGreaterThanOrEqual(0);
    const bracketIdx = text.indexOf("\n]");
    expect(bracketIdx).toBeGreaterThan(arrStart);
  });

  // 观察 3 补充：空 JSON 数组
  it("空 JSON 数组不被截断", () => {
    const result = textResponse("[]");
    const truncated = truncateToolResult(result);
    expect(truncated.content[0].text).toBe("[]");
  });
});

/** 补丁：活类卡登记摘要提取——script/style 源码不得漏进摘要（乱码卡实证） */
describe("extractPlayableCardSummary（活类卡登记摘要）", () => {
  const gameHtml = `<div><div style="display:none">终章灰盒试玩：先占卜获取情报，召唤洞察獭补自测盲区，最后念出封印咒语。</div><div id="screen">镜湖。水面没有倒影。</div><div id="hud">幼獭 HP 100</div></div>
<script>
(function(){
  var S = { hp:100, mp:60, divined:false, ally:false };
  var TALKS = ['"力气就是一切。"', '"同伴？我自己就是全部。"'];
})();
</script>`;

  it("script 源码不漏进摘要（修复前此用例失败：摘要以 (function(){ 开头）", () => {
    const summary = extractPlayableCardSummary(gameHtml);
    expect(summary.startsWith("终章灰盒试玩")).toBe(true);
    expect(summary).not.toContain("(function");
    expect(summary).not.toContain("hp:100");
  });

  it("纯 script 卡退化为空摘要（登记侧显示「无可提取文本」）", () => {
    const onlyScript = '<div id="app"></div><script>var x = 1;</script>';
    expect(extractPlayableCardSummary(onlyScript)).toBe("");
  });

  it("style 块同样被剥除", () => {
    const withStyle = "<style>.hp{color:red}</style><div>血条 UI</div>";
    expect(extractPlayableCardSummary(withStyle)).toBe("血条 UI");
  });

  it("maxLen 截断生效", () => {
    const long = "<div>" + "很长".repeat(200) + "</div>";
    expect(extractPlayableCardSummary(long, 50).length).toBe(50);
  });
});

/** 检视处置 /（对抗审视，检视獭1396 报告） */
describe("extractPlayableCardSummary（检视处置补丁）", () => {
  it("A1：未闭合 script（截断卡）不漏源码——剥到结尾", () => {
    const truncated = '<div>镜湖开场文案</div><script>var S = { hp:100, mp:60, divined:false';
    const summary = extractPlayableCardSummary(truncated);
    expect(summary.startsWith("镜湖开场文案")).toBe(true);
    expect(summary).not.toContain("hp:100");
    expect(summary).not.toContain("var S");
  });

  it("A2：截断不产生孤立代理对（emoji 安全）", () => {
    const emoji = "🦦⚔️🐲".repeat(50); // 每字符 ≥1 个多码元 emoji
    const summary = extractPlayableCardSummary("<div>" + emoji + "</div>", 10);
    expect(summary).not.toMatch(/[\uD800-\uDBFF]$/); // 尾部不是高代理
    expect(summary).not.toMatch(/^[\uDC00-\uDFFF]/); // 开头不是低代理
    // 码点数恰为 10
    expect(Array.from(summary).length).toBe(10);
  });
});



/** 工具调用序列化泄漏剥离 */
describe("stripToolCallSerializationLeak", () => {
  // 真实事故字节（durable-sessions/30288072 entry 333 hexdump）：左尖括号 + 全角竖线
  // （U+FF5C）+ 大写 DSML + 全角竖线 + 标签名。用 Unicode 转义拼接，避免源码直写全角。
  const FULLWIDTH_BAR = "\uFF5C"; // 全角竖线
  const DSML_PREFIX = "\u003c" + FULLWIDTH_BAR + "DSML" + FULLWIDTH_BAR;
  const THINK_CLOSE = "\u003c/think\u003e"; // thinking 闭合标签

  it("无泄漏：原样返回且 leaked=false", () => {
    const r = stripToolCallSerializationLeak("正常发言内容");
    expect(r).toEqual({ body: "正常发言内容", leaked: false });
  });

  it("全角变体（真实事故字节）：截断到正文，清掉思维闭合标签残留", () => {
    const body =
      "你定个倾向，我据此把 P2 的触发写死。" + THINK_CLOSE + "\n\n" +
      DSML_PREFIX + "tool_calls>\n" +
      DSML_PREFIX + "invoke name=\"yield\">\n" +
      DSML_PREFIX + "parameter name=\"reason\" string=\"true\">已按搭档两点裁决修正方案";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(true);
    expect(r.body).toBe("你定个倾向，我据此把 P2 的触发写死。");
  });

  it("半角下划线锚点变体（issue 转写的半角分隔 + 思维闭合标签）：也命中", () => {
    const body = "正文。" + THINK_CLOSE + "\n\n<dsml_calls>\n<dsml_invoke name=\"yield\">";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(true);
    expect(r.body).toBe("正文。");
  });

  it("裸 invoke/parameter 标签不带 DSML 前缀：不误剥（检视发现：合法代码示例防截断）", () => {
    const body = "代码示例：\n```xml\n<invoke name=\"yield\">\n<parameter name=\"reason\" string=\"true\">\n```\n后续正文保留。";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(false);
    expect(r.body).toContain("后续正文保留");
  });

    it("围栏内展示全角 DSML 序列化示例（讨论本 bug 的合法场景）：不误剥（检视 delta 发现）", () => {
    const body = "事故字节如下：\n```\n<｜DSML｜tool_calls>\n<｜DSML｜invoke name=\"yield\">\n```\n正文继续。";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(false);
    expect(r.body).toContain("正文继续");
  });

  it("围栏内展示半角 dsml_ 序列化示例：不误剥", () => {
    const body = "转写如下：\n```\n<dsml_calls>\n<dsml_invoke name=\"yield\">\n```\n后续正文。";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(false);
    expect(r.body).toContain("后续正文");
  });

it("剥离后为空串（整段都是泄漏）→ 由 validateSpeakBody 空检兜底拒绝", () => {
    // 思维闭合标签后带空行，与真实事故字节同构（若不带空行会被 remark 视为单个 HTML 块）
    const body = THINK_CLOSE + "\n\n" + DSML_PREFIX + "tool_calls>\n" + DSML_PREFIX + "invoke name=\"yield\">";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(true);
    expect(r.body).toBe("");
  });

  it("句号后接 DSML 示例再续正文：不误剥（检视 delta 发现）", () => {
    const body = "事故语法如下。\n" + DSML_PREFIX + "tool_calls>\n后面是分析正文。";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(false);
    expect(r.body).toContain("分析正文");
  });

  it("正文提及 invoke 一词但无标签语法：不误剥离", () => {
    const r = stripToolCallSerializationLeak("关于 invoke 工具的说明：先 speak 再 yield。");
    expect(r.leaked).toBe(false);
    expect(r.body).toContain("invoke 工具");
  });

  it("围栏内完整事故回放（含思维闭合标签 + DSML）：不误剥（检视 delta3 发现 🔴）", () => {
    const body =
      "事故 body 原文如下：\n```\n写死。 " + THINK_CLOSE + "\n\n" +
      DSML_PREFIX + "tool_calls>\n" + DSML_PREFIX + "invoke name=\"yield\">\n" +
      "```\n后续分析正文保留。";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(false);
    expect(r.body).toContain("后续分析正文保留");
  });

  it("行内代码内的完整事故回放（含思维闭合标签 + DSML）：不误剥（检视 delta4 发现 🔴）", () => {
    const body =
      "行内事故示例：`" + THINK_CLOSE + "\n" +
      DSML_PREFIX + "tool_calls>\n" + DSML_PREFIX + "invoke name=\"yield\">` 后续分析正文保留。";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(false);
    expect(r.body).toContain("后续分析正文保留");
  });

  it("HTML 原始块（pre）内的完整事故回放：不误剥（检视 delta5 发现 🔴）", () => {
    const PRE_OPEN = "\u003cpre\u003e";
    const PRE_CLOSE = "\u003c/pre\u003e";
    const body =
      PRE_OPEN + "写死。 " + THINK_CLOSE + "\n\n" +
      DSML_PREFIX + "tool_calls>\n" + DSML_PREFIX + "invoke name=\"yield\">\n" +
      PRE_CLOSE + "后续分析正文保留。";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(false);
    expect(r.body).toContain("后续分析正文保留");
  });

  it("行内 HTML code 包装内的完整事故回放：不误剥（检视 delta6 发现 🔴）", () => {
    const CODE_OPEN = "\u003ccode\u003e";
    const CODE_CLOSE = "\u003c/code\u003e";
    const body =
      CODE_OPEN + "正文 " + THINK_CLOSE + "\n" +
      DSML_PREFIX + "tool_calls>\n" + DSML_PREFIX + "invoke name=\"yield\">" +
      CODE_CLOSE + "后续分析正文保留。";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(false);
    expect(r.body).toContain("后续分析正文保留");
  });

  it("issue #1916 转写原形态（句号 + 英文 response 单词 + 半角 dsml_）：不剥（fail-open，转写失真非可靠指纹）", () => {
    const body = "…你定个倾向，我据此把 P2 的触发写死。 response\n\n<dsml_calls>\n<dsml_invoke name=\"yield\">";
    const r = stripToolCallSerializationLeak(body);
    expect(r.leaked).toBe(false);
    expect(r.body).toBe(body);
  });
});

describe("hasUnclosedCardFence（#2359 场景 B：未闭合/误闭合围栏检测，只用于非阻断提醒）", () => {
  it("正常三反引号闭合卡片不误报", () => {
    expect(hasUnclosedCardFence('前言\n```html-card title="A"\n<div>a</div>\n```\n后记')).toBe(false);
  });

  it("波浪线闭合正常卡片不误报", () => {
    expect(hasUnclosedCardFence('~~~html-card title="A"\n<div>a</div>\n~~~')).toBe(false);
  });

  it("误写 [/html-card] 闭合——判为未闭合（B 现场形态）", () => {
    const body = '前言\n```html-card title="清单"\n<table><tr><td>1</td></tr></table>\n[/html-card]\n\n板上还有几件等你';
    expect(hasUnclosedCardFence(body)).toBe(true);
  });

  it("完全没写闭合围栏直到 EOF——判为未闭合", () => {
    expect(hasUnclosedCardFence('```html-card title="A"\n<div>a</div>\n后续正文也被吞进来')).toBe(true);
  });

  it("第一张用 [/html-card]、第二张正常开围栏——第一张未闭合把第二张吞进代码块，判为未闭合", () => {
    const body = '```html-card title="A"\n<div>a</div>\n[/html-card]\n\n说明\n\n```html-card title="B"\n<div>b</div>\n```';
    expect(hasUnclosedCardFence(body)).toBe(true);
  });

  it("四反引号开围栏只写三个反引号闭合——按 CommonMark 未闭合处理；四个反引号闭合则不误报", () => {
    const inner = '````html-card title="嵌套"\n<p>a</p>\n```\ncode\n```\n';
    expect(hasUnclosedCardFence(inner)).toBe(true);
    expect(hasUnclosedCardFence(inner + '````')).toBe(false);
  });

  it("波浪线开围栏用反引号闭合不算闭合（CommonMark 围栏字符须一致）", () => {
    expect(hasUnclosedCardFence('~~~html-card title="A"\n<div>a</div>\n```')).toBe(true);
    expect(hasUnclosedCardFence('~~~html-card title="A"\n<div>a</div>\n~~~')).toBe(false);
  });

  it("已正确闭合的卡内包含 [/html-card] 文本或短反引号示例不误报", () => {
    const body = '````html-card title="教程"\n<p>不要用 [/html-card] 闭合，要用 ``` 闭合</p>\n<pre>```</pre>\n````';
    expect(hasUnclosedCardFence(body)).toBe(false);
  });

  it("html-card-play 未闭合判为未闭合；html-card-reply 未闭合不算卡片围栏", () => {
    expect(hasUnclosedCardFence('```html-card-play title="游戏"\n<canvas></canvas>\n[/html-card]')).toBe(true);
    expect(hasUnclosedCardFence('```html-card-reply card="m:0"\n{"a":1}')).toBe(false);
  });

  it("教学卡四反引号内嵌三反引号示例行不误报（首轮检视建议1回归）", () => {
    const t1 = '````html-card title="教程"\n<p>写法示例：</p>\n```html-card title="示例"\n<div>x</div>\n```\n````';
    expect(hasUnclosedCardFence(t1)).toBe(false);
    // 放在 <pre> 里的独立 [/html-card] 示例也不误报
    const preDemo = '````html-card title="教程"\n<pre>```html-card\n[/html-card]</pre>\n````';
    expect(hasUnclosedCardFence(preDemo)).toBe(false);
  });

  it("误闭合吞散文后被后续裸反引号围栏兜底闭合仍判未正常闭合（首轮检视建议2回归）", () => {
    const t2 = '```html-card title="A"\n<div>a</div>\n[/html-card]\n\n这段散文会被吞进代码块\n\n```\n后面是普通代码块';
    expect(hasUnclosedCardFence(t2)).toBe(true);
  });

  it("卡 A 有 body 后直接跟卡 B 开围栏（无 [/html-card]）——吞卡判据独立命中（delta 严重1回归）", () => {
    const body = '```html-card title="A"\n<div>a</div>\n```html-card title="B"\n<div>b</div>\n```';
    expect(hasUnclosedCardFence(body)).toBe(true);
  });

  it("四反引号教学卡内嵌完整三反引号演示块（含独立行 [/html-card]）不误报（delta 建议1回归）", () => {
    const t = '````html-card title="教程"\n```html-card\n<div>x</div>\n[/html-card]\n```\n````';
    expect(hasUnclosedCardFence(t)).toBe(false);
  });

  it("正常闭合卡片后续跟普通代码块不误报", () => {
    const t3 = '```html-card title="A"\n<div>a</div>\n```\n正文\n```\ncode\n```';
    expect(hasUnclosedCardFence(t3)).toBe(false);
  });

  it("块引用与缩进卡片围栏：闭合与未闭合判定一致", () => {
    expect(hasUnclosedCardFence('> ```html-card title="q"\n> <p>a</p>\n> ```')).toBe(false);
    expect(hasUnclosedCardFence('> ```html-card title="q"\n> <p>a</p>\n> [/html-card]')).toBe(true);
    expect(hasUnclosedCardFence('  ```html-card title="i"\n  <p>a</p>\n  ```')).toBe(false);
  });
});

describe("#2359 A/C 场景回归：SVG 卡与连续纯文本不再被「卡片写在 speak 之外」硬拒", () => {
  it("A：含内嵌 <svg> 的 html-card 合法通过校验，不报「写在 speak 之外」", () => {
    const svgCard = '```html-card title="图解" importance="high"\n<svg viewBox="0 0 100 40"><rect width="20" height="20"/></svg>\n```';
    expect(validateSpeakBody(undefined, svgCard)).toBeNull();
    // 即便同条助手消息草稿文本里也有围栏，也不硬拒
    expect(validateSpeakBody(svgCard, svgCard)).toBeNull();
  });

  it("C：前一条含卡 speak 后，助手文本残留 html-card 围栏而本次 body 为纯文本——放行不硬拒", () => {
    const turnText = '我先写个草稿：\n```html-card title="草稿"\n<div>x</div>\n```';
    expect(validateSpeakBody(turnText, "另外报备一件纯文字事项，没有任何围栏。")).toBeNull();
    expect(validateSpeakBody(turnText, "再补充一句纯文字，也不含任何围栏。")).toBeNull();
  });
});
