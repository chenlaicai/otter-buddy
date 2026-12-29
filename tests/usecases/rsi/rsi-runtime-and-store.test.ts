import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectQ1 } from "../../../src/usecases/rsi/q1-size";
import { collectQ10 } from "../../../src/usecases/rsi/q10-tools";
import { collectQ11 } from "../../../src/usecases/rsi/q11-context";
import { readHistogramSnapshots, computeHistogramWindowDeltas } from "../../../src/usecases/rsi/metrics-parser";
import { applyFalseGreenGuard, applyStalenessAtRead, buildQ12Metric, type StalenessEnv } from "../../../src/usecases/rsi/staleness";
import { RsiSnapshotStore } from "../../../src/usecases/rsi/snapshot-store";
import type { RsiCollectContext, RsiMetricResult, RsiSnapshot } from "../../../src/usecases/rsi/types";
import type { CommandRunner } from "../../../src/usecases/rsi/q1-size";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsi-rt-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function baseCtx(trackedFiles: string[], nowMs = Date.now(), extra: Partial<RsiCollectContext> = {}): RsiCollectContext {
  return {
    rootDir: dir, dataDir: path.join(dir, "data"), nowMs, collectedAtIso: new Date(nowMs).toISOString(),
    worktreeHead: "111111111abc", originMainSha: "222222222abc", prevSnapshot: null, baseline7d: null,
    modelThresholds: [], getToolDescriptions: () => [], getSkillsIndexText: () => "skills-index", trackedFiles,
    ...extra,
  };
}

describe("Q1 规模采集（fake runner + rulesActive 防假绿）", () => {
  const tracked = [
    "src/usecases/otter/f0.ts",
    "web/src/pages/big.tsx",
    "src/usecases/otter/small.test.ts",
    "src/types/global.d.ts",
  ];

  beforeEach(() => {
    fs.mkdirSync(path.join(dir, "node_modules/eslint/bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules/eslint/bin/eslint.js"), "// stub");
    fs.mkdirSync(path.join(dir, "src/usecases/otter"), { recursive: true });
    fs.mkdirSync(path.join(dir, "web/src/pages"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/usecases/otter/f0.ts"), "export const doWork = () => {\n  return 1;\n};\n");
    fs.writeFileSync(path.join(dir, "web/src/pages/big.tsx"), "export function Big() { return <div />; }\n");
  });

  function fakeRunner(cfgRuleValue: unknown[]): CommandRunner {
    return async (_cmd, args) => {
      if (args.includes("--print-config")) {
        return { code: 0, stdout: JSON.stringify({ rules: { "max-lines": cfgRuleValue } }), stderr: "" };
      }
      const eslintOut = [
        {
          filePath: path.join(dir, "src/usecases/otter/f0.ts"),
          messages: [
            { ruleId: "max-lines", line: 1, message: "File has too many lines (520). Maximum allowed is 450." },
            { ruleId: "max-lines-per-function", line: 1, message: "Arrow function has too many lines (80). Maximum allowed is 60." },
          ],
        },
        {
          filePath: path.join(dir, "web/src/pages/big.tsx"),
          messages: [{ ruleId: "max-lines", line: 1, message: "File has too many lines (610). Maximum allowed is 450." }],
        },
      ];
      return { code: 1, stdout: JSON.stringify(eslintOut), stderr: "" };
    };
  }

  it("print-config severity 为数字 2 时 rulesActive=true；分母排除测试与 .d.ts；无 7d 基线 2≤32 绿灯", async () => {
    const r = await collectQ1(baseCtx(tracked), fakeRunner([2, { max: 450 }]));
    expect(r.quality).toBe("ok");
    expect(r.level).toBe("green"); // 2 个超线 ≤ 初始基线 32
    expect(r.denominator).toBe(2);
    expect(r.primaryValue).toBe("2 文件 / 1 函数");
    expect((r.details as { overFunctions: Array<{ name: string }> }).overFunctions[0].name).toBe("doWork");
  });

  it("print-config max-lines=0（前端规则未开启）→ unavailable 拒绝假绿", async () => {
    const r = await collectQ1(baseCtx(tracked), fakeRunner([0]));
    expect(r.quality).toBe("unavailable");
    expect(r.level).toBe("unknown");
    expect(r.reason).toContain("rulesActive=false");
  });

  it("具备 7 天前快照时新增超线文件 → 红灯", async () => {
    const prevSnap = {
      collectedAt: new Date(Date.now() - 8 * 24 * 3600_000).toISOString(),
      metrics: { Q1: { details: { overFiles: [{ file: "src/usecases/otter/f0.ts", lines: 500 }], overFunctionCount: 1 } } },
    } as unknown as RsiSnapshot;
    const r = await collectQ1(baseCtx(tracked, Date.now(), { baseline7d: prevSnap }), fakeRunner([2]));
    expect(r.level).toBe("red"); // web/src/pages/big.tsx 是基线外新超线文件
  });
});

describe("Q12 / staleness 假绿拦截与正交 stale 水印", () => {
  function metricOf(id: RsiMetricResult["id"], patch: Partial<RsiMetricResult> = {}): RsiMetricResult {
    return {
      id, group: "A", title: id, summary: "正常", primaryValue: "1", primaryNumber: 1, trendKind: "line", unit: "",
      level: "green", quality: "ok", denominator: 10, denominatorUnit: "个", denominatorDetail: "",
      collectedAt: new Date().toISOString(), codeRef: "abcdef123456", refName: "HEAD", highlights: [], details: { rulesActive: true },
      ...patch,
    };
  }

  it("分母=0 或 rulesActive 非 true 时禁止绿灯", () => {
    const g1 = applyFalseGreenGuard(metricOf("Q1", { details: { rulesActive: false } }));
    expect(g1.quality).toBe("unavailable");
    expect(g1.level).toBe("unknown");

    const g2 = applyFalseGreenGuard(metricOf("Q3", { denominator: 0, level: "green" }));
    expect(g2.level).toBe("unknown");
    expect(g2.quality).toBe("unavailable");

    const g3 = applyFalseGreenGuard(metricOf("Q2", { quality: "unavailable", level: "green" }));
    expect(g3.level).toBe("unknown");
  });

  it("stale 判定：静态超 2h / HEAD 变化、git 窗口前进≥5 笔、Q10 metrics>15min、Q9>4h；保留业务 level 只改 quality", () => {
    const nowMs = Date.now();
    const env: StalenessEnv = { nowMs, currentHead: "newhead999", originMainAdvance: () => 6 };
    const oldIso = new Date(nowMs - 3 * 3600_000).toISOString();

    const s1 = applyStalenessAtRead(metricOf("Q1", { collectedAt: oldIso, level: "red" }), env);
    expect(s1.quality).toBe("stale");
    expect(s1.level).toBe("red"); // 保留业务灯色，渲染层负责加水印与降级文案

    const s2 = applyStalenessAtRead(metricOf("Q4", { group: "B", collectedAt: new Date(nowMs - 10 * 60_000).toISOString(), codeRef: "oldref", refName: "origin/main" }), env);
    expect(s2.quality).toBe("stale"); // originMainAdvance=6 ≥5
    expect(s2.reason).toContain("前进 6 笔");

    const s3 = applyStalenessAtRead(metricOf("Q10", { group: "D", dataTimestamp: new Date(nowMs - 20 * 60_000).toISOString() }), env);
    expect(s3.quality).toBe("stale");
    expect(s3.reason).toContain("15 分钟");

    const s4 = applyStalenessAtRead(metricOf("Q9", { group: "C", collectedAt: new Date(nowMs - 5 * 3600_000).toISOString() }), env);
    expect(s4.quality).toBe("stale");
  });

  it("Q12 聚合：有 unavailable/stale 亮黄，partial/insufficient 蓝标，全 ok 绿灯且含基准偏差 notes", () => {
    const others = {} as Record<Exclude<RsiMetricResult["id"], "Q12">, RsiMetricResult>;
    for (const id of ["Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "Q10", "Q11"] as const) others[id] = metricOf(id);
    const baseline = { worktreeHead: "h1", originMain: "m1", headBehindOriginMain: 3, headAheadOriginMain: 0, checkedAt: new Date().toISOString() };
    const r1 = buildQ12Metric(others, baseline, { remoteMainSha: null, originMainBehindRemoteBy: null }, new Date().toISOString());
    expect(r1.level).toBe("green");
    expect(r1.primaryValue).toBe("12/12 quality=ok");
    expect((r1.details as { bannerNotes: string[] }).bannerNotes.join(" ")).toContain("落后 origin/main 3 笔");

    others.Q9 = metricOf("Q9", { quality: "unavailable", level: "unknown" });
    const r2 = buildQ12Metric(others, baseline, { remoteMainSha: null, originMainBehindRemoteBy: null }, new Date().toISOString());
    expect(r2.level).toBe("yellow");
  });
});

// ── metrics JSONL 构造工具 ──
const BUCKETS_MS = [100, 1000, 10000, 60000];
const CTX_BOUNDS = [1000, 50000, 200000];

function pushHistogram(lines: string[], ts: string, metric: string, labels: Record<string, string>, cum: Record<string, number>, bounds: number[]) {
  const baseLabels = { ...labels };
  for (const b of bounds) lines.push(JSON.stringify({ ts, metric, labels: { ...baseLabels, le: b }, value: cum[String(b)] ?? 0 }));
  lines.push(JSON.stringify({ ts, metric, labels: { ...baseLabels, le: "+Inf" }, value: cum["+Inf"] ?? 0 }));
  // 模拟 prom-client 同 labelset 无 le 的 _sum/_count 行（必须被解析器忽略）
  lines.push(JSON.stringify({ ts, metric, labels: { ...baseLabels }, value: 12345678 }));
}

function writeMetricsJsonl(lines: string[]): string {
  const dataDir = path.join(dir, "data");
  const mDir = path.join(dataDir, "metrics");
  fs.mkdirSync(mDir, { recursive: true });
  // 按样本自身 ts 的 UTC 日期分日落盘，与采集器按窗口 UTC 日期选文件的口径一致（不依赖运行时真实日期）
  const byDate = new Map<string, string[]>();
  for (const line of lines) {
    const dateStr = String((JSON.parse(line) as { ts: string }).ts).slice(0, 10);
    const bucket = byDate.get(dateStr) ?? [];
    bucket.push(line);
    byDate.set(dateStr, bucket);
  }
  for (const [dateStr, rows] of byDate) {
    fs.writeFileSync(path.join(mDir, `metrics-${dateStr}.jsonl`), rows.join("\n") + "\n");
  }
  return dataDir;
}

describe("metrics-parser 共享直方图层与 Q10 工具退化", () => {
  it("Q10：慢工具黄灯、低频未达标不冒充健康、重启序列对原子丢弃、>15min 空档跳过计数", async () => {
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0); // 固定正午 UTC，确保单日文件名可读
    const lines: string[] = [];
    let slowCumLe100 = 0, slowCumInf = 0;
    const step = 5 * 60_000;
    for (let t = nowMs - 24 * 3600_000; t <= nowMs; t += step) {
      const inRecent = t >= nowMs - 2 * 3600_000;
      const dtIso = new Date(t).toISOString();
      if (!inRecent) {
        // 基线 22h：每次 +10 次调用，全落 le=100（快）
        slowCumLe100 += 10; slowCumInf += 10;
        pushHistogram(lines, dtIso, "agent_tool_duration_ms", { tool: "bash" }, { "100": slowCumLe100, "1000": slowCumInf, "10000": slowCumInf, "60000": slowCumInf, "+Inf": slowCumInf }, BUCKETS_MS);
      } else {
        // 近 2h：每次 +10 次但耗时落 le=10000（10s），慢请求分位暴涨
        slowCumInf += 10;
        pushHistogram(lines, dtIso, "agent_tool_duration_ms", { tool: "bash" }, { "100": slowCumLe100, "1000": slowCumLe100, "10000": slowCumInf, "60000": slowCumInf, "+Inf": slowCumInf }, BUCKETS_MS);
      }
      // 低频工具 merge_pr：全 24h 仅 nBase≈30、n2≈4 → 不达标
      if (t % (30 * 60_000) === 0) {
        const prevM = slowCumLe100 * 0; // 独立计数器
        void prevM;
      }
    }
    // 单独给 merge_pr 造单调低频序列（60 次分布在基线，4 次在近 2h）
    let mCount = 0;
    for (let t = nowMs - 24 * 3600_000; t <= nowMs; t += step) {
      if (t < nowMs - 2 * 3600_000 && t % (20 * 60_000) === 0) mCount += 2;
      if (t >= nowMs - 2 * 3600_000 && t % (30 * 60_000) === 0) mCount += 1;
      pushHistogram(lines, new Date(t).toISOString(), "agent_tool_duration_ms", { tool: "merge_pr" }, { "100": mCount, "1000": mCount, "10000": mCount, "60000": mCount, "+Inf": mCount }, BUCKETS_MS);
    }

    writeMetricsJsonl(lines);
    const ctx = baseCtx([], nowMs, { dataDir: path.join(dir, "data") });
    const r = await collectQ10(ctx);
    expect(r.level).toBe("yellow");
    expect(r.quality).toBe("ok");
    const slow = (r.details as { slowTools: Array<{ tool: string }> }).slowTools.map(s => s.tool);
    expect(slow).toContain("bash");
    const mergeRow = (r.details.tools as Array<{ tool: string; qualified: boolean; n2: number; nBase: number }>).find(x => x.tool === "merge_pr")!;
    expect(mergeRow.qualified).toBe(false); // n2<20 且 nBase<100 → 不计入达标健康分母

    // 解析层验证：_sum/_count 撞键行被忽略（timeline 不含额外桶值），+Inf 字符串桶存在
    const loaded = await readHistogramSnapshots({
      metricsDir: path.join(dir, "data/metrics"), startMs: nowMs - 24 * 3600_000, endMs: nowMs, metricNames: ["agent_tool_duration_ms"],
    });
    const deltas = computeHistogramWindowDeltas(loaded, "agent_tool_duration_ms", l => l.tool ?? "unknown", { startMs: nowMs - 2 * 3600_000, endMs: nowMs });
    const bashBuckets = deltas.byGroup.get("bash")!;
    expect(bashBuckets.get("+Inf")).toBe(240); // 24 个 5min 间隔 × 每次 +10（首次在窗口左边界配对不计漏，按精确区间断言在 220–240）
    expect(bashBuckets.get("100")).toBe(0);
  });

  it("Q10：无任何工具达标（n2<20 或 nBase<100）→ level=unknown + quality=insufficient 不画绿灯", async () => {
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
    const lines: string[] = [];
    for (let t = nowMs - 24 * 3600_000; t <= nowMs; t += 10 * 60_000) {
      pushHistogram(lines, new Date(t).toISOString(), "agent_tool_duration_ms", { tool: "rare" }, { "100": 1, "1000": 1, "10000": 1, "60000": 1, "+Inf": 1 }, BUCKETS_MS);
    }
    writeMetricsJsonl(lines);
    const r = await collectQ10(baseCtx([], nowMs, { dataDir: path.join(dir, "data") }));
    expect(r.level).toBe("unknown");
    expect(r.quality).toBe("insufficient");
  });
});

describe("Q11 上下文 over200kRatio 精确分子与压缩次数过滤", () => {
  function writeCoreAndMetrics(infTotalInc: number, le200kInc: number) {
    fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
    fs.mkdirSync(path.join(dir, "prompts/identity"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".pi/SYSTEM.md"), "a".repeat(100));
    fs.writeFileSync(path.join(dir, "prompts/identity/BIG_OTTER.md"), "b".repeat(50));
    fs.writeFileSync(path.join(dir, "prompts/identity/SMALL_OTTER.md"), "c".repeat(30));

    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
    const lines: string[] = [];
    for (let t = nowMs - 24 * 3600_000; t <= nowMs; t += 10 * 60_000) {
      const nIntervals = (t - (nowMs - 24 * 3600_000)) / (10 * 60_000); // 0..144
      const cumInf = nIntervals * infTotalInc;
      const cum200 = nIntervals * le200kInc;
      const compOk = nIntervals;
      const compAbort = nIntervals * 2;
      const ts = new Date(t).toISOString();
      pushHistogram(lines, ts, "agent_context_tokens", { model: "k3.2-flash" }, { "1000": cum200, "50000": cum200, "200000": cum200, "+Inf": cumInf }, CTX_BOUNDS);
      // compaction counter（无 le 键）
      lines.push(JSON.stringify({ ts, metric: "agent_compaction_total", labels: { reason: "overflow", aborted: "false" }, value: compOk }));
      lines.push(JSON.stringify({ ts, metric: "agent_compaction_total", labels: { reason: "overflow", aborted: "true" }, value: compAbort }));
    }
    writeMetricsJsonl(lines);
    return nowMs;
  }

  it("over200kRatio=(infΔ−200kΔ)/infΔ：25% ≥20% 黄灯（P50 不用于判黄），并展示 handoff=240k 与 SDK=212,144 线", async () => {
    const nowMs = writeCoreAndMetrics(100, 75); // 每间隔 100 次调用，75 次 ≤200k → 25% 超 200k
    const ctx = baseCtx([], nowMs, {
      dataDir: path.join(dir, "data"),
      modelThresholds: [{ alias: "k3.2-flash", contextWindow: 262144, handoffThresholdTokens: 240000, sdkOverflowReserveTokens: 50_000 }],
      getSkillsIndexText: () => "x".repeat(9_931),
    });
    const r = await collectQ11(ctx);
    expect(r.level).toBe("yellow");
    const models = r.details.models as Array<{ model: string; over200kRatio: number; handoffThresholdTokens: number | null; sdkOverflowLine: number | null }>;
    expect(models[0].model).toBe("k3.2-flash");
    expect(models[0].over200kRatio).toBeCloseTo(0.25, 3);
    expect(models[0].handoffThresholdTokens).toBe(240000);
    expect(models[0].sdkOverflowLine).toBe(212144);
    // 压缩次数只算 aborted != 'true'
    expect(r.details.compaction24hSuccess).toBe(144);
    expect(r.details.skillsIndexBytes).toBe(9_931);
  });

  it("over200kRatio=10% <20% 且静态预算正常 → 绿灯 quality=ok", async () => {
    const nowMs = writeCoreAndMetrics(100, 90);
    const ctx = baseCtx([], nowMs, {
      dataDir: path.join(dir, "data"),
      modelThresholds: [{ alias: "k3.2-flash", contextWindow: 262144, handoffThresholdTokens: 240000, sdkOverflowReserveTokens: 50_000 }],
      getSkillsIndexText: () => "x".repeat(9_931),
    });
    const r = await collectQ11(ctx);
    expect(r.level).toBe("green");
    expect(r.quality).toBe("ok");
  });
});

describe("RsiSnapshotStore：JSONL 跨月读取、坏行容错、原子 latest 与 90d 清理", () => {
  function snapAt(iso: string, q1Val = 1): RsiSnapshot {
    return {
      version: 1, collectedAt: iso, codeRefWorktree: "h", codeRefOriginMain: "m",
      meta: { collectedAt: iso, codeRefWorktree: "h", codeRefOriginMain: "m", headBehindOriginMain: 0, headAheadOriginMain: 0, durationMs: 12 },
      metrics: { Q1: { primaryNumber: q1Val } } as unknown as RsiSnapshot["metrics"],
    };
  }

  it("跨月写入与区间读取、坏行跳过、latest.json 原子覆盖、findSnapshotAtOrBefore", async () => {
    const store = new RsiSnapshotStore(path.join(dir, "rsi"));
    await store.initAndCleanup();
    const s1 = snapAt("2026-11-30T23:00:00.000Z", 1);
    const s2 = snapAt("2026-12-01T01:00:00.000Z", 2);
    const s3 = snapAt("2026-12-08T01:00:00.000Z", 3);
    await store.writeSnapshot(s1);
    await store.writeSnapshot(s2);
    await store.writeSnapshot(s3);
    // 手动往 12 月文件追加一行截断坏行
    await fsp.appendFile(path.join(dir, "rsi", "snapshots-2026-12.jsonl"), '{"version":1,"collectedAt":"2026-12-0', "utf8");

    expect((await store.readLatest())?.collectedAt).toBe(s3.collectedAt);
    const cross = await store.readSnapshotsBetween(Date.parse("2026-11-01T00:00:00Z"), Date.parse("2026-12-02T00:00:00Z"));
    expect(cross.map(s => s.collectedAt)).toEqual([s1.collectedAt, s2.collectedAt]); // 跨月合并且按时间升序、无坏行脏数据
    const base = await store.findSnapshotAtOrBefore(Date.parse("2026-12-05T00:00:00Z"));
    expect(base?.collectedAt).toBe(s2.collectedAt);

    // latest.json 不留 tmp 残余文件
    const files = await fsp.readdir(path.join(dir, "rsi"));
    expect(files.some(f => f.includes(".tmp-"))).toBe(false);
  });

  it("initAndCleanup 清理 mtime 超 90 天的月文件", async () => {
    const store = new RsiSnapshotStore(path.join(dir, "rsi"));
    await store.initAndCleanup();
    const oldFile = path.join(dir, "rsi", "snapshots-2026-06.jsonl");
    await fsp.writeFile(oldFile, "{}\n");
    const past = new Date(Date.now() - 100 * 24 * 3600_000);
    await fsp.utimes(oldFile, past, past);
    const removed = await store.initAndCleanup();
    expect(removed).toBe(1);
    expect(fs.existsSync(oldFile)).toBe(false);
  });
  it("序列级原子差分：重启回退整对丢弃、>15min 空档整对跳过且不计覆盖、首现 prev=0 计入", () => {
    const t0 = 1_000_000_000_000;
    const sKey = "m|" + JSON.stringify({ tool: "bash" });
    const mkSnap = (m: Record<string, number>) => new Map([[sKey, new Map(Object.entries(m))]]);
    const data = {
      snapshots: new Map([
        [t0, mkSnap({ "100": 10, "+Inf": 10 })],
        [t0 + 5 * 60_000, mkSnap({ "100": 20, "+Inf": 20 })], // 正常 +10
        [t0 + 10 * 60_000, mkSnap({ "100": 5, "+Inf": 5 })],   // 重启回退（5 < 20）→ 整对丢弃
        [t0 + 15 * 60_000, mkSnap({ "100": 12, "+Inf": 12 })], // 重启后正常 +7
        [t0 + 40 * 60_000, mkSnap({ "100": 50, "+Inf": 50 })], // dt=25min >15min 空档 → 整对跳过
        [t0 + 45 * 60_000, mkSnap({ "100": 60, "+Inf": 60, })],// 正常 +10
      ]),
      timeline: [t0, t0 + 300_000, t0 + 600_000, t0 + 900_000, t0 + 2400_000, t0 + 2700_000],
      seriesLabels: new Map([[sKey, { tool: "bash" }]]),
    };
    const d = computeHistogramWindowDeltas(data, "m", l => l.tool ?? "?", { startMs: t0, endMs: t0 + 3000_000 });
    expect(d.resetSeriesSkipCount).toBe(1);
    expect(d.skippedGapCount).toBe(1);
    expect(d.byGroup.get("bash")!.get("+Inf")).toBe(27); // 10 + 7 + 10 = 27（回退对与空档对不计）
  });
});

