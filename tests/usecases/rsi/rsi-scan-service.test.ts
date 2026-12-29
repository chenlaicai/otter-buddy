import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { RsiScanService } from "../../../src/usecases/rsi/scan-service";
import { COLLECTABLE_IDS, type CollectableMetricId, type CollectorFn } from "../../../src/usecases/rsi/default-collectors";
import type { RsiMetricResult } from "../../../src/usecases/rsi/types";
import type { Logger } from "../../../src/usecases/ports/logger";

const noopLogger: Logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

function okMetric(id: CollectableMetricId, patch: Partial<RsiMetricResult> = {}): RsiMetricResult {
  return {
    id, group: "A", title: `T-${id}`, summary: "ok summary", primaryValue: "7", primaryNumber: 7, trendKind: "line", unit: "",
    level: "green", quality: "ok", denominator: 100, denominatorUnit: "个", denominatorDetail: "detail",
    collectedAt: new Date().toISOString(), dataTimestamp: new Date().toISOString(), codeRef: "111111111", refName: "HEAD", highlights: [], details: { rulesActive: true, ...(id === "Q1" ? {} : {}) },
    ...patch,
  };
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-svc-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello");
  execFileSync("git", ["add", "a.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: dir });
});

afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function buildService(overrides: Partial<Record<CollectableMetricId, CollectorFn>>, nowRef?: { t: number }) {
  const collectors = Object.fromEntries(COLLECTABLE_IDS.map(id => [id, overrides[id] ?? (async (ctx: Parameters<CollectorFn>[0]) => okMetric(id, { collectedAt: ctx.collectedAtIso, codeRef: id === "Q4" || id === "Q5" || id === "Q6" || id === "Q7" ? ctx.originMainSha : ctx.worktreeHead, refName: id === "Q4" || id === "Q5" || id === "Q6" || id === "Q7" ? "origin/main" : "HEAD" }))])) as Record<CollectableMetricId, CollectorFn>;
  return new RsiScanService({
    rootDir: dir, dataDir: path.join(dir, "data"), logger: noopLogger,
    collectors, now: nowRef ? () => nowRef.t : undefined, autoStartOnFirstRead: false,
  });
}

describe("RsiScanService：in-flight 互斥、失败降级与读时 staleness", () => {
  it("并发 scanOnce 共享同一 Promise（采集器只跑一趟），requestManualScan 在扫描中返回 started=false", async () => {
    let q1Calls = 0;
    let release!: () => void;
    const gate = new Promise<void>(res => { release = res; });
    const svc = buildService({
      Q1: async (ctx) => { q1Calls++; await gate; return okMetric("Q1", { collectedAt: ctx.collectedAtIso, codeRef: ctx.worktreeHead }); },
    });

    const p1 = svc.scanOnce();
    const p2 = svc.scanOnce();
    expect(p1).toBe(p2); // 同一 in-flight Promise 引用
    const manual = svc.requestManualScan();
    expect(manual).toEqual({ started: false, scanning: true });
    expect(svc.isScanning).toBe(true);
    release();
    const snap = await p1;
    expect(snap.version).toBe(1);
    expect(q1Calls).toBe(1);
    expect(svc.isScanning).toBe(false);
    // latest.json 与按月 JSONL 均已落盘
    expect(fs.existsSync(path.join(dir, "data/rsi/latest.json"))).toBe(true);
  });

  it("单指标采集器抛错：有上轮成功值则沿用并标 stale（分母不清 0）；首轮无旧值则 unavailable 不画绿", async () => {
    let failQ1 = false;
    const svc = buildService({
      Q1: async (ctx) => {
        if (failQ1) throw new Error("eslint timed out");
        return okMetric("Q1", { primaryNumber: 19, primaryValue: "19 文件", level: "green", denominator: 692, collectedAt: ctx.collectedAtIso, codeRef: ctx.worktreeHead });
      },
      Q2: async () => { throw new Error("AST crash"); }, // 始终失败（首轮无 prev）
    });

    const s1 = await svc.scanOnce();
    expect(s1.metrics.Q1.quality).toBe("ok");
    expect(s1.metrics.Q2.quality).toBe("unavailable");
    expect(s1.metrics.Q2.level).not.toBe("green");

    failQ1 = true;
    const s2 = await svc.scanOnce();
    expect(s2.metrics.Q1.quality).toBe("stale");
    expect(s2.metrics.Q1.primaryNumber).toBe(19);
    expect(s2.metrics.Q1.denominator).toBe(692); // 严禁把失败子项 denominator 写 0 覆盖旧快照
    expect(s2.metrics.Q1.reason).toContain("eslint timed out");
  });

  it("首次 overview 无快照返回 status='collecting' 且 autoStartOnFirstRead=false 时不自动跑扫描", async () => {
    const q1Fn = vi.fn(async (ctx: Parameters<CollectorFn>[0]) => okMetric("Q1", { collectedAt: ctx.collectedAtIso, codeRef: ctx.worktreeHead }));
    const svc = buildService({ Q1: q1Fn });
    const ov = await svc.getOverview();
    expect(ov.status).toBe("collecting");
    expect(ov.snapshot).toBeNull();
    expect(ov.baseline?.worktreeHead).toBeTruthy();
    expect(q1Fn).not.toHaveBeenCalled();
  });

  it("getOverview 读时应用 >2h stale 水印并重建 Q12；getHistory 跳过 unavailable 数值点", async () => {
    const nowRef = { t: Date.now() };
    const svc = buildService({}, nowRef);
    await svc.scanOnce();

    const ov0 = await svc.getOverview();
    expect(ov0.status).toBe("ready");
    expect(ov0.snapshot!.metrics.Q12.primaryValue).toBe("12/12 quality=ok");

    // 推进时钟 3 小时（静态指标 TTL=2h）→ 读时质量标 stale 但业务 level 保留
    nowRef.t += 3 * 3600_000;
    const ov1 = await svc.getOverview();
    expect(ov1.snapshot!.metrics.Q1.quality).toBe("stale");
    expect(ov1.snapshot!.metrics.Q1.level).toBe("green");
    expect(ov1.snapshot!.metrics.Q12.level).not.toBe("green"); // 有过期项时 Q12 自身亮黄提示

    const hi = await svc.getHistory(7);
    expect(hi.days).toBe(7);
    expect(hi.pointCount).toBe(1);
    expect(hi.points[0].values.Q1).toBe(7);
    const d = await svc.getDetail("Q4");
    expect(d.metric?.id).toBe("Q4");
    expect(d.history).toHaveLength(1);
  });
});
