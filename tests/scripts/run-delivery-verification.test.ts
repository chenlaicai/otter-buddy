import { describe, expect, it, vi } from "vitest";
import { runDeliveryVerification, type DeliveryVerificationPlan } from "../../scripts/run-delivery-verification.mjs";

const candidateHead = "c".repeat(40);
const reviewedHead = "a".repeat(40);
const repo = "example/project";
const plan: DeliveryVerificationPlan = {
  work: { repo, number: 100 },
  candidateHead,
  requires: [{ kind: "closed-issue", repo, number: 101 }, { kind: "reviewed-pr", repo, number: 102, head: reviewedHead }],
  command: ["bash", "/private/fixture/one suite.sh", "--run"],
};
const closedIssue = { url: `https://github.com/${repo}/issues/101`, number: 101, state: "CLOSED", stateReason: "COMPLETED" };
const reviewedPr = {
  url: `https://github.com/${repo}/pull/102`, number: 102, state: "OPEN", isDraft: false, headRefOid: reviewedHead,
  reviews: [{ commit: { oid: reviewedHead }, body: "## 审查者\nfixture reviewer\n\n## 审查结论\n通过。\n\n## 上轮处置确认\n处置已核实。" }],
};

function fixture(childStatus = 0) {
  const started: string[][] = [];
  return {
    candidate: vi.fn(() => ({ head: candidateHead, clean: true })),
    receipt: vi.fn((item: DeliveryVerificationPlan["requires"][number]): unknown =>
      item.kind === "closed-issue" ? closedIssue : reviewedPr),
    containsCommit: (change: string, head: string) => change === reviewedHead && head === candidateHead,
    launch: (argv: DeliveryVerificationPlan["command"]) => {
      started.push([...argv]);
      return childStatus;
    },
    started,
  };
}

describe("delivery evidence before the deferred suite is launched", () => {
  it("a clean pinned candidate does not replace a missing delivery or the final review", () => {
    const io = fixture();
    io.receipt.mockImplementation(item => item.kind === "closed-issue" ? { ...closedIssue, state: "OPEN" } : { ...reviewedPr, reviews: [] });
    const result = runDeliveryVerification(plan, "--run", io);
    expect(result).toMatchObject({ exitCode: 75, launched: false });
    expect(result.blocked).toHaveLength(2);
    expect(io.started).toEqual([]);
  });

  it.each([
    ["锚错仓库", { ...closedIssue, url: "https://github.com/other/project/issues/101" }],
    ["取消不是完成", { ...closedIssue, stateReason: "NOT_PLANNED" }],
  ])("拒绝错误的交付回执：%s", (_label, evidence) => {
    const io = fixture();
    io.receipt.mockReturnValueOnce(evidence);
    expect(runDeliveryVerification(plan, "--run", io).exitCode).toBe(75);
    expect(io.started).toEqual([]);
  });

  it("不会借新 head 或查询异常越过暂缓", () => {
    const io = fixture();
    io.receipt.mockImplementation(item => {
      if (item.kind === "closed-issue") throw new Error("unavailable");
      return { ...reviewedPr, headRefOid: "b".repeat(40) };
    });
    expect(runDeliveryVerification(plan, "--run", io).blocked).toHaveLength(2);
    expect(io.started).toEqual([]);
  });

  it("rejects reviewed changes that are not in the candidate and accepts their exact squash result", () => {
    const io = fixture();
    expect(runDeliveryVerification(plan, "--run", { ...io, containsCommit: () => false }).blocked[0]).toContain("候选不包含");
    expect(io.started).toEqual([]);
    const integration = "e".repeat(40);
    io.receipt.mockReturnValueOnce(closedIssue).mockReturnValueOnce({ ...reviewedPr, state: "MERGED", mergeCommit: { oid: integration } });
    expect(runDeliveryVerification(plan, "--run", { ...io, containsCommit: (change, head) => change === integration && head === candidateHead }).exitCode).toBe(0);
    expect(io.started).toEqual([plan.command]);
  });

  it("check never launches; the run uses the original argv and returns the real child exit code", () => {
    const io = fixture(7);
    expect(runDeliveryVerification(plan, "--check", io)).toEqual({ blocked: [], launched: false, exitCode: 0 });
    expect(io.started).toEqual([]);
    expect(runDeliveryVerification(plan, "--run", io)).toEqual({ blocked: [], launched: true, exitCode: 7 });
    expect(io.started).toEqual([plan.command]);
  });

  it("stops if the candidate changes while fetching the receipts", () => {
    const io = fixture();
    io.candidate.mockReturnValueOnce({ head: candidateHead, clean: true }).mockReturnValueOnce({ head: "d".repeat(40), clean: false });
    expect(() => runDeliveryVerification(plan, "--run", io)).toThrow(/候选/);
    expect(io.started).toEqual([]);
  });

  it("rejects an empty plan or a circular wait on the work's own closure before I/O", () => {
    const io = fixture();
    expect(() => runDeliveryVerification({ ...plan, requires: [] }, "--run", io)).toThrow(/非空/);
    expect(() => runDeliveryVerification({ ...plan, requires: [{ kind: "closed-issue", ...plan.work }] }, "--run", io)).toThrow(/总单/);
    expect(io.started).toEqual([]);
  });
});
