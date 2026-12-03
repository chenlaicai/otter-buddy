/**
 * GitHub PR 链接身份解析（F20261203bizqr）。
 *
 * 身份定义（方案定稿）：https://github.com/<owner>/<repo>/pull/<正整数>
 * - host/owner/repo 忽略大小写；规范形式 owner/repo 小写
 * - 允许一个尾斜杠、query/fragment（不参与身份）
 * - 拒绝：其余子路径、显式端口、其他 host、用户信息、编码路径歧义、裸号
 */
import { describe, it, expect } from "vitest";
import { parseGitHubPrUrl, canonicalGitHubPrUrl } from "@usecases/conversation/github-pr-identity";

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
  ])("拒绝：%s", (_label, raw) => {
    expect(parseGitHubPrUrl(raw)).toBeNull();
  });
});
