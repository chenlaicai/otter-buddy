/**
 * GitHub PR 链接身份解析（F20261203bizqr）。
 *
 * 身份定义（方案定稿）：https://github.com/<owner>/<repo>/pull/<正整数>
 * - host/owner/repo 忽略大小写；规范形式 owner/repo 小写
 * - 允许一个尾斜杠、query/fragment（不参与身份）
 * - 拒绝：其余子路径、显式端口、其他 host、用户信息、编码路径歧义、裸号
 */
import { describe, it, expect } from "vitest";
import { parseGitHubPrUrl, canonicalGitHubPrUrl, JS_TRIM_CHARS } from "@usecases/conversation/github-pr-identity";

describe("parseGitHubPrUrl 合法形态", () => {
  it.each([
    ["https://github.com/owner/repo/pull/123", "owner", "repo", 123],
    ["https://github.com/Owner/Repo/pull/123", "owner", "repo", 123],
    ["HTTPS://GITHUB.COM/owner/repo/pull/123", "owner", "repo", 123],
    ["https://github.com/owner/repo/pull/123/", "owner", "repo", 123],
    ["https://github.com/owner/repo/pull/123?tab=files", "owner", "repo", 123],
    ["https://github.com/owner/repo/pull/123#discussion_r1", "owner", "repo", 123],
    ["https://github.com/owner/repo/pull/123/?a=b#c", "owner", "repo", 123],
    ["https://github.com/acme/my_repo.x/pull/1", "acme", "my_repo.x", 1],
  ])("接受 %s", (raw, owner, repo, prNumber) => {
    expect(parseGitHubPrUrl(raw)).toEqual({ owner, repo, prNumber });
  });

  it("规范形式：owner/repo 小写、无尾斜杠/query/fragment", () => {
    expect(canonicalGitHubPrUrl(parseGitHubPrUrl("HTTPS://GITHUB.COM/Owner/Repo/pull/123/?x=1")!))
      .toBe("https://github.com/owner/repo/pull/123");
  });

  it("首尾空白按 String.prototype.trim 语义先剥离（含 NBSP/BOM 等非 ASCII 空白）", () => {
    expect(parseGitHubPrUrl("\u00A0https://github.com/owner/repo/pull/123\uFEFF"))
      .toEqual({ owner: "owner", repo: "repo", prNumber: 123 });
    expect(parseGitHubPrUrl("\u2028 https://github.com/owner/repo/pull/123\u2029"))
      .toEqual({ owner: "owner", repo: "repo", prNumber: 123 });
  });

  // 对照测试（发现 5/发现 6 加固）：共享规范与 ECMAScript String.prototype.trim 逐字符一致——
  // SQL 层 TRIM 与本解析器共用 JS_TRIM_CHARS，两边表示一致由本测试钉住。
  // 发现 6 加固：反向对照不再用代表样本（漏 U+2001–U+2009 的教训），改用独立于产品码的
  // 硬编码 ECMAScript 全集基准做 Set 双向相等——漏项与多项同时可捕。
  it("JS_TRIM_CHARS = ECMAScript trim 全集（独立全集基准双向相等；ZWSP 等不可 trim 字符不在集合内）", () => {
    // 独立基准：ECMAScript WhiteSpace（U+0009/0B/0C/0020/00A0/1680/2000–200A/202F/205F/3000/FEFF）
    // + LineTerminator（U+000A/000D/2028/2029）——共 25 码点，不引用产品码常量
    const EXPECTED = new Set([
      "\t", "\n", "\v", "\f", "\r", " ",
      "\u00A0", "\u1680",
      "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005",
      "\u2006", "\u2007", "\u2008", "\u2009", "\u200A",
      "\u2028", "\u2029", "\u202F", "\u205F", "\u3000", "\uFEFF",
    ]);
    expect(EXPECTED.size).toBe(25);
    // 双向相等：JS_TRIM_CHARS 逐项 ∈ EXPECTED（捕多项）且 EXPECTED 逐项 ∈ JS_TRIM_CHARS（捕漏项）
    const actual = new Set(JS_TRIM_CHARS);
    expect(actual).toEqual(EXPECTED);
    // 正向行为：集合内字符 trim 行为逐一为真
    for (const ch of JS_TRIM_CHARS) {
      expect(`${ch}abc${ch}`.trim()).toBe("abc");
    }
    // ZWSP（U+200B）/ ZWJ（U+200D）等不可 trim 字符不得混入
    expect(JS_TRIM_CHARS.includes("\u200B")).toBe(false);
    expect(JS_TRIM_CHARS.includes("\u200D")).toBe(false);
    expect("\u200Babc".trim()).not.toBe("abc");
  });
});

describe("parseGitHubPrUrl 负向形态（一律拒绝）", () => {
  it.each([
    ["裸编号", "123"],
    ["缺 scheme", "github.com/owner/repo/pull/123"],
    ["协议相对", "//github.com/owner/repo/pull/123"],
    ["http 非 https", "http://github.com/owner/repo/pull/123"],
    ["www 子域", "https://www.github.com/owner/repo/pull/123"],
    ["其他 host", "https://gitlab.com/owner/repo/pull/123"],
    ["后缀伪装 host", "https://github.com.evil.com/owner/repo/pull/123"],
    ["显式端口", "https://github.com:8443/owner/repo/pull/123"],
    ["显式默认端口也拒绝", "https://github.com:443/owner/repo/pull/123"],
    ["用户信息", "https://user@github.com/owner/repo/pull/123"],
    ["用户密码", "https://user:pw@github.com/owner/repo/pull/123"],
    ["PR 子页 files", "https://github.com/owner/repo/pull/123/files"],
    ["PR 子页 commits", "https://github.com/owner/repo/pull/123/commits"],
    ["双尾斜杠", "https://github.com/owner/repo/pull/123//"],
    ["编号 0 非正整数", "https://github.com/owner/repo/pull/0"],
    ["负数编号", "https://github.com/owner/repo/pull/-1"],
    ["前导零编号", "https://github.com/owner/repo/pull/007"],
    ["缺编号", "https://github.com/owner/repo/pull/"],
    ["非数字编号", "https://github.com/owner/repo/pull/abc"],
    ["数字后缀粘连", "https://github.com/owner/repo/pull/123abc"],
    ["issues 非 pull", "https://github.com/owner/repo/issues/123"],
    ["缺 repo 段", "https://github.com/owner/pull/123"],
    ["缺 pull 尾段", "https://github.com/owner/repo/pull"],
    ["PULL 大写非身份定义", "https://github.com/owner/repo/PULL/123"],
    ["编码斜杠歧义", "https://github.com/owner%2frepo/x/pull/123"],
    ["编码数字歧义", "https://github.com/owner/repo/pull/%31%32%33"],
    ["点段注入", "https://github.com/owner/../repo/pull/123"],
    ["空 owner 段", "https://github.com//repo/pull/123"],
    ["空字符串", ""],
    ["非字符串字段", "not a url at all"],
    // NUL（U+0000）整串拒绝——SQLite LIKE/GLOB 对嵌入式 NUL 有前缀误命中怪癖，
    // 读契约明确不收（防结构坏值在 SQL 限量前挤占候选）
    ["query 内 NUL", "https://github.com/owner/repo/pull/123?\0"],
    ["fragment 内 NUL", "https://github.com/owner/repo/pull/123#f\0"],
    ["编号尾 NUL", "https://github.com/owner/repo/pull/123\0garbage"],
    ["owner 内 NUL", "https://github.com/ow\0ner/repo/pull/123"],
  ])("拒绝：%s", (_label, raw) => {
    expect(parseGitHubPrUrl(raw)).toBeNull();
  });
});
