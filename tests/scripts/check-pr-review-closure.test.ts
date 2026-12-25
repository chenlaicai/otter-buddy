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

  it("无检视身份的自评评论不算通过；作者本人原生 APPROVED 在共享账号下计入通过", () => {
    expect(checkReviewClosure({ ...pr, reviews: [review("COMMENTED", "自测通过", "author")] })).toMatchObject({ ok: false });
    expect(checkReviewClosure({ ...pr, reviews: [review("APPROVED", "", "author")] })).toMatchObject({ ok: true, status: "closed" });
  });

  it("旧 head 的 review 不通过；无检视身份的评论不参与判定（不依赖登录名）", () => {
    expect(checkReviewClosure({ ...pr, reviews: [review("APPROVED", "", "reviewer", "old-head")] })).toMatchObject({ ok: false, status: "head_not_covered" });
    expect(checkReviewClosure({ ...pr, reviews: [review("COMMENTED", "**审查结论：通过**\n检视獭-1", "")] })).toMatchObject({ ok: true, status: "closed" });
  });

  it("最新独立检视要求修改时拒绝；后续重新通过则放行", () => {
    const reviews = [review("APPROVED"), review("CHANGES_REQUESTED")];
    expect(checkReviewClosure({ ...pr, reviews })).toMatchObject({ ok: false, status: "needs_changes" });
    expect(checkReviewClosure({ ...pr, reviews: [...reviews, review("APPROVED")] })).toMatchObject({ ok: true });
  });

  it("旧通过不覆盖最近的共享账号修改要求；带检视身份的无结论回执 fail-closed", () => {
    const old = review("COMMENTED", "**审查结论：通过**\n检视獭甲", "author");
    const blocking = review("COMMENTED", "## 审查者\n检视獭甲\n## 审查结论\n\n仍需要修改。", "author");
    expect(checkReviewClosure({ ...pr, reviews: [old, blocking] })).toMatchObject({ ok: false, status: "needs_changes" });
    // 普通讨论（无检视身份字样）不参与判定，通过回执仍有效
    const chatter = review("COMMENTED", "收到，我看看部署日志再同步。", "author");
    expect(checkReviewClosure({ ...pr, reviews: [old, chatter] })).toMatchObject({ ok: true, status: "closed" });
  });

  it("结论行已明确通过时，不因下一段复述旧问题而误拦", () => {
    const receipt = review("COMMENTED", "**审查结论：通过**\n旧结论为需要修改，现已修复。\n检视獭甲", "author");
    expect(checkReviewClosure({ ...pr, reviews: [receipt] })).toMatchObject({ ok: true });
  });

  it("区分没有当前 head 通过记录和查询数据不完整", () => {
    expect(checkReviewClosure({ ...pr, reviews: [] })).toMatchObject({ ok: false, status: "no_review", reasons: [expect.stringContaining("缺当前 head 的独立通过 review")] });
    expect(checkReviewClosure({ ...pr })).toMatchObject({ ok: false, status: "undeterminable" });
  });

  it("夹字否定结论不判通过：不能/未予/未能/不予通过均 fail-closed", () => {
    for (const word of ["不能通过", "未予通过", "未能通过", "不予通过", "通过不了", "通过条件不满足"]) {
      expect(checkReviewClosure({ ...pr, reviews: [review("COMMENTED", `**审查结论：${word}**\n检视獭-1`)] }))
        .toMatchObject({ ok: false, status: "needs_changes" });
    }
  });

  it("最新回执结论待处置/存在问题时不沿用更早的通过", () => {
    const older = review("COMMENTED", "**审查结论：通过**\n检视獭-1", "x", HEAD);
    const latestPending = review("COMMENTED", "**审查结论：待处置（仅建议发现）**\n检视獭-2");
    const latestIssues = review("COMMENTED", "## 审查者\n检视獭-2\n## 审查结论\n存在以下问题\n");
    expect(checkReviewClosure({ ...pr, reviews: [older, latestPending] })).toMatchObject({ ok: false });
    expect(checkReviewClosure({ ...pr, reviews: [older, latestIssues] })).toMatchObject({ ok: false });
  });

  it("共享账号的原生 CHANGES_REQUESTED 不被跳过，不沿用之前的通过", () => {
    const older = review("COMMENTED", "**审查结论：通过**\n检视獭-1", "x", HEAD);
    const sameLoginCr = review("CHANGES_REQUESTED", "需要修改", "author");
    expect(checkReviewClosure({ ...pr, reviews: [older, sameLoginCr] })).toMatchObject({ ok: false, status: "needs_changes" });
  });

  it("共享账号的原生 APPROVED 同样计入通过", () => {
    expect(checkReviewClosure({ ...pr, reviews: [review("APPROVED", "", "author")] })).toMatchObject({ ok: true, status: "closed" });
  });

  it("带检视身份但无明确结论的回执 fail-closed，不沿用更早的通过", () => {
    const older = review("COMMENTED", "**审查结论：通过**\n检视獭-1", "x", HEAD);
    const unclear = review("COMMENTED", "检视獭-2 收到，正在复核中");
    expect(checkReviewClosure({ ...pr, reviews: [older, unclear] })).toMatchObject({ ok: false, status: "unclear_verdict" });
  });

  it("无检视身份的普通讨论评论不参与判定，不影响更早通过回执", () => {
    const older = review("COMMENTED", "**审查结论：通过**\n检视獭-1", "x", HEAD);
    const chatter = review("COMMENTED", "好的，我看看部署日志");
    expect(checkReviewClosure({ ...pr, reviews: [older, chatter] })).toMatchObject({ ok: true, status: "closed" });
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