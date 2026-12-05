import { describe, expect, it, vi, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";

/**
 * #2114 方案 A 处置 12：GOLDEN_RESULTS_PATH 隔离落点动态证明（无模型）。
 * 用现成环境变量注入到 runner 导入前，实际调用 runner 的 appendResult——
 * 证明记录落在两个隔离绝对路径（模拟 base/head 各自结果文件），且主仓
 * data/metrics/golden-results.jsonl 未被写入。不只 mock resolveResultsPath。
 */
const MAIN_METRICS = "/Users/orca/ai/otter-buddy/data/metrics/golden-results.jsonl";
const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "golden-iso-base-"));
const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "golden-iso-head-"));
const fileA = path.join(tmpA, "golden-results.jsonl");
const fileB = path.join(tmpB, "golden-results.jsonl");

const hashFile = (f: string) =>
  fs.existsSync(f) ? createHash("sha256").update(fs.readFileSync(f)).digest("hex") : "ABSENT";

describe("golden-results 隔离落点（动态 append 证明）", () => {
  const mainBefore = hashFile(MAIN_METRICS);

  afterAll(() => {
    fs.rmSync(tmpA, { recursive: true, force: true });
    fs.rmSync(tmpB, { recursive: true, force: true });
  });

  it("注入隔离路径 A：实际 append 落在 A", async () => {
    process.env.GOLDEN_RESULTS_PATH = fileA;
    vi.resetModules();
    const runner = await import("../capability/golden/golden.runner");
    runner.appendResult({ stage: "stunt", side: "base", ts: "iso" });
    expect(fs.existsSync(fileA)).toBe(true);
    const lines = fs.readFileSync(fileA, "utf8").trim().split("\n");
    expect(JSON.parse(lines[lines.length - 1]!).side).toBe("base");
  });

  it("注入隔离路径 B：实际 append 落在 B（互不影响）", async () => {
    process.env.GOLDEN_RESULTS_PATH = fileB;
    vi.resetModules();
    const runner = await import("../capability/golden/golden.runner");
    runner.appendResult({ stage: "stunt", side: "head", ts: "iso" });
    expect(fs.existsSync(fileB)).toBe(true);
    const lines = fs.readFileSync(fileB, "utf8").trim().split("\n");
    expect(JSON.parse(lines[lines.length - 1]!).side).toBe("head");
  });

  it("主仓 data/metrics 未被写入（前后哈希一致）", () => {
    expect(hashFile(MAIN_METRICS)).toBe(mainBefore);
  });
});
