import { describe, expect, it } from "vitest";
import { checkReviewClosure, isDocOnlyPath, isDocOnlyDiff } from "../../scripts/check-pr-review-closure.mjs";

const HEAD = "a".repeat(40);
const pr = { headRefOid: HEAD, author: { login: "author" } };
const review = (state: string, body = "", login = "reviewer", head = HEAD) => ({
  state, body, author: { login }, commit: { oid: head },
});

describe("当前 head 独立检视", () => {
  it("接受其他账号在当前 head 的原生 APPROVED，不要求正文", () => {
    expect(checkReviewClosure({ ...pr, reviews: [review("APPROVED")] })).toMatchObject({ ok: true });
  });

  it("同账号的检视通过回执不依赖固定段名、处置词和签名格式", () => {
    expect(checkReviewClosure({ ...pr, reviews: [review("COMMENTED", "复核人：检视獭甲。当前版本复核通过。", "author")] })).toMatchObject({ ok: true });
  });

  it.each(["检视獭：检视结论：未通过", "审查结论：测试通过，但需要修改\n检视獭", "审查结论：尚不通过\n检视獭"])("不把否定回执当通过：%s", body => {
    expect(checkReviewClosure({ ...pr, reviews: [review("COMMENTED", body, "author")] })).toMatchObject({ ok: false });
  });

  it("当前 head 作者本人的原生 APPROVED 或无检视身份的自评不算通过", () => {
    expect(checkReviewClosure({ ...pr, reviews: [review("APPROVED", "", "AUTHOR"), review("COMMENTED", "自测通过", "author")] })).toMatchObject({ ok: false });
  });

  it("旧 head 的 review 和缺少作者的 review 不通过", () => {
    expect(checkReviewClosure({ ...pr, reviews: [review("APPROVED", "", "reviewer", "old-head"), review("APPROVED", "", "")] })).toMatchObject({ ok: false, status: "no_pass" });
  });

  it("最新独立检视要求修改时拒绝；后续重新通过则放行", () => {
    const reviews = [review("APPROVED"), review("CHANGES_REQUESTED")];
    expect(checkReviewClosure({ ...pr, reviews })).toMatchObject({ ok: false, status: "needs_changes" });
    expect(checkReviewClosure({ ...pr, reviews: [...reviews, review("APPROVED")] })).toMatchObject({ ok: true });
  });

  it("旧通过不覆盖最近的共享账号修改要求，普通自测评论不算检视结论", () => {
    const old = review("COMMENTED", "**审查结论：通过**\n检视獭甲", "author");
    const blocking = review("COMMENTED", "## 审查者\n检视獭甲\n## 审查结论\n\n仍需要修改。", "author");
    const chatter = review("COMMENTED", "Reviewer 讨论：测试通过，等正式复核。", "author");
    expect(checkReviewClosure({ ...pr, reviews: [old, blocking, chatter] })).toMatchObject({ ok: false, status: "needs_changes" });
  });

  it("结论行已明确通过时，不因下一段复述旧问题而误拦", () => {
    const receipt = review("COMMENTED", "**审查结论：通过**\n旧结论为需要修改，现已修复。\n检视獭甲", "author");
    expect(checkReviewClosure({ ...pr, reviews: [receipt] })).toMatchObject({ ok: true });
  });

  it("区分没有当前 head 通过记录和查询数据不完整", () => {
    expect(checkReviewClosure({ ...pr, reviews: [] })).toMatchObject({ ok: false, status: "no_review", reasons: [expect.stringContaining("缺当前 head 的独立通过 review")] });
    expect(checkReviewClosure({ ...pr })).toMatchObject({ ok: false, status: "undeterminable" });
  });
});

describe("docs-only 豁免集合", () => {
  it("docs/ 全树豁免，仓根标准文档豁免", () => {
    expect(isDocOnlyPath("docs/features/x.md")).toBe(true);
    expect(isDocOnlyPath("docs/调研/中文.md")).toBe(true);
    expect(isDocOnlyPath("README.md")).toBe(true);
    expect(isDocOnlyPath("CHANGELOG-2026.md")).toBe(true);
  });

  it("代码/配置/运行时契约不豁免", () => {
    expect(isDocOnlyPath("scripts/check-pr-review-closure.mjs")).toBe(false);
    expect(isDocOnlyPath(".pi/skills/adversarial-review/SKILL.md")).toBe(false);
    expect(isDocOnlyPath(".github/workflows/ci.yml")).toBe(false);
    expect(isDocOnlyPath("src/app.ts")).toBe(false);
    expect(isDocOnlyPath("README.ts")).toBe(false);
  });

  it("isDocOnlyDiff：全 docs → true；混代码 → false；空 → false", () => {
    expect(isDocOnlyDiff(["docs/a.md", "docs/b.md"])).toBe(true);
    expect(isDocOnlyDiff(["docs/a.md", "src/app.ts"])).toBe(false);
    expect(isDocOnlyDiff([])).toBe(false);
  });
});