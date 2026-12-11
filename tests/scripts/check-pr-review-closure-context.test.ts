import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../../scripts/check-pr-review-closure.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const PR = "321";
const REPO = "test-org/target-repo";
const ARGS = ["--presentation", "--pr-number", PR, "--repo", REPO];
const DOC = { filename: "docs/guide.md", status: "modified" };
const SNAPSHOT = { number: Number(PR), url: `https://github.com/${REPO}/pull/${PR}`, baseRefOid: BASE, headRefOid: HEAD, changedFiles: 1, reviews: [] };
const ORIG_EXIT_CODE = process.exitCode;

afterEach(() => {
  process.exitCode = ORIG_EXIT_CODE;
  vi.restoreAllMocks();
  vi.mocked(execFileSync).mockReset();
});

function run(argv: string[], snapshot: object, comparison?: object) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(execFileSync).mockImplementation((cmd, args) => {
    if (cmd === "git" && !argv.includes("--repo")) return "docs/guide.md\n";
    if (cmd === "gh" && args?.[0] === "pr" && args[1] === "view" && args[2] === PR) {
      if (argv.includes("--repo") && args[args.indexOf("--repo") + 1] !== REPO) throw new Error("wrong repository");
      return JSON.stringify(snapshot);
    }
    if (cmd === "gh" && args?.[0] === "api" && args.includes(`repos/${REPO}/compare/${BASE}...${HEAD}`) && comparison) {
      return JSON.stringify(comparison);
    }
    throw new Error("fake command: object unavailable");
  });
  main(argv);
  return { exit: process.exitCode, output: log.mock.calls.flat().join("\n") };
}

describe("闭环闸目标仓与文件来源", () => {
  it("显式仓库的纯文档 PR 无需本地持有 head", () => {
    expect(run(ARGS, SNAPSHOT, { files: [DOC] })).toMatchObject({ exit: 0, output: expect.stringContaining("docs-only 豁免") });
    expect(vi.mocked(execFileSync).mock.calls.some(([cmd]) => cmd === "git")).toBe(false);
  });

  it("合入使用的原参数仍查本地 diff，不从远程比较获得豁免", () => {
    const result = run(["--pr-number", PR, "--repo", REPO], SNAPSHOT, { files: [DOC] });
    expect(result).toMatchObject({ exit: 1, output: expect.stringContaining("no_review") });
    expect(vi.mocked(execFileSync).mock.calls.map(([cmd, args]) => [cmd, args?.[0]])).toEqual([["gh", "pr"], ["git", "diff"]]);
    expect(vi.mocked(execFileSync).mock.calls[0]?.[1]).toContain("headRefOid,baseRefName,author,reviews");
    expect(result.output).not.toContain("## 审查者");
  });

  it("不带 repo 的本仓 docs-only 调用保持原有行为", () => {
    expect(run(["--pr-number", PR], SNAPSHOT)).toMatchObject({ exit: 0, output: expect.stringContaining("docs-only 豁免") });
  });

  it.each([
    ["包含代码", { ...SNAPSHOT, changedFiles: 2 }, { files: [DOC, { filename: "src/app.ts", status: "modified" }] }],
    ["来自代码目录的改名", SNAPSHOT, { files: [{ ...DOC, status: "renamed", previous_filename: "src/app.ts" }] }],
    ["文件数不足", { ...SNAPSHOT, changedFiles: 2 }, { files: [DOC] }],
    ["文件记录不完整", SNAPSHOT, { files: [{ ...DOC, status: "renamed" }] }],
    ["查询失败", SNAPSHOT, undefined],
  ] as const)("%s → 无有效复核仍拒绝", (_label, snapshot, comparison) => {
    expect(run(ARGS, snapshot, comparison)).toMatchObject({ exit: 1, output: expect.stringContaining("no_review") });
  });

  it("目标仓不符的数据拒判", () => {
    expect(run(ARGS, { ...SNAPSHOT, url: `https://github.com/fake/wrong/pull/${PR}` }, { files: [DOC] }).exit).toBe(2);
  });

  it("缺当前 head 复核时拒绝，并展示现有回执的三段标题", () => {
    const result = run(ARGS, { ...SNAPSHOT, reviews: [{ commit: { oid: BASE }, body: "旧版本回执" }] });
    expect(result).toMatchObject({ exit: 1, output: expect.stringContaining("head_not_covered") });
    for (const title of ["## 审查者", "## 审查结论", "## 上轮处置确认"]) {
      expect(result.output).toContain(title);
    }
  });
});
