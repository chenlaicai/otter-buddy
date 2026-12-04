/**
 * #2114 delta4 发现 10：RHI 夹具隐藏写入路径——离线实证与隔离验证（无模型请求）。
 *
 * 已证代码链（静态）：tests/capability/helpers/boot.ts 只传 startScheduler:false，
 * 未传 startRhiWorker；src/app.ts:514 `options.startRhiWorker ?? true` 默认起巡检；
 * patrolWorker 首轮 tick 含 rhi-scan（src/app.ts:385-388），scanOnce 立即算分并
 * 以「今天」为 snapshotDate 写 health_index 行（src/usecases/health/rhi-scan-worker.ts
 * persistSnapshot）→ 同一个隔离库被写入当日行。本文件做动态对照实证：
 * 默认装配（开）应写出今日行；startRhiWorker:false（关）应无今日行。
 * 注：这证明共写路径存在并可隔离，不证明历史日志里的 60.1/30.36 精确来自它。
 */
import { describe, it, expect, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildApp, type BuiltApp } from "../../src/app";
import { loadConfig, resetConfigForTests } from "../../src/frameworks/config";
import { initFauxModels } from "../../src/frameworks/llm/models-factory";
import { createCapturingLogger } from "../helpers/logger";
import { withIdentity } from "../helpers/with-identity";
import { readRhiScoreHistory } from "@usecases/health/rhi-score-history";

const STUB_WORKER = `
process.send({ type: "error", error: "test stub worker", id: -1 });
`;

const todayUtc = () => new Date().toISOString().slice(0, 10);
const utcDate = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

async function buildIsolated(startRhiWorker: boolean): Promise<{ built: BuiltApp; tmpDir: string }> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "otter-rhi-iso-"));
  const docsRoot = path.join(tmpDir, "docs-root");
  fs.mkdirSync(docsRoot, { recursive: true });
  fs.writeFileSync(path.join(tmpDir, "stub-worker.cjs"), STUB_WORKER);
  const configPath = path.join(tmpDir, "config.yaml");
  fs.writeFileSync(configPath, [
    "llm:",
    "  models:",
    "    - alias: faux",
    "      provider: openai",
    "      model: faux-model",
    "      handoffThresholdTokens: 40000",
    `database:`,
    `  path: ${path.join(tmpDir, "test.db")}`,
    "server:",
    "  port: 0",
  ].join("\n"));
  const logger = createCapturingLogger();
  const config = loadConfig(logger, configPath);
  config.embedding.workerPath = path.join(tmpDir, "stub-worker.cjs");
  const { model } = await initFauxModels([]);
  const built = await buildApp({
    config,
    logger,
    models: { model },
    dataDir: path.join(tmpDir, "data"),
    sessionDir: path.join(tmpDir, "sessions"),
    rootDir: docsRoot,
    staticRoot: false,
    syncAuth: false,
    startScheduler: false,
    startRhiWorker,
  });
  withIdentity(built.app);
  await built.postListenInit();
  return { built, tmpDir };
}

/**
 * 等待边界对称（delta5 残余④）：两侧同一上限 POLL_MS、同一轮询协议。
 * ON 侧的完成信号=「今日行出现」提前返回；OFF 侧用同一窗口证实「整窗零行」——
 * 同一触发源（postListenInit 返回即首轮 tick 已触发）+ 同一时钟，不用猜测睡时。
 */
const POLL_MS = 30_000;
async function pollTodayRows(built: BuiltApp) {
  const deadline = Date.now() + POLL_MS;
  let rows = built.repos.healthSnapshot.findByDateRange(todayUtc(), todayUtc(), "health_index");
  while (rows.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    rows = built.repos.healthSnapshot.findByDateRange(todayUtc(), todayUtc(), "health_index");
  }
  return rows;
}

describe("rhi 夹具污染路径动态对照（离线）", () => {
  let a: { built: BuiltApp; tmpDir: string };
  let b: { built: BuiltApp; tmpDir: string };

  afterAll(() => {
    a?.built.dispose();
    b?.built.dispose();
    resetConfigForTests();
    if (a) fs.rmSync(a.tmpDir, { recursive: true, force: true });
    if (b) fs.rmSync(b.tmpDir, { recursive: true, force: true });
  });

  it("默认装配（startRhiWorker 开）：postListenInit 后隔离库被写入今日 health_index 行", { timeout: 240_000 }, async () => {
    a = await buildIsolated(true);
    const rows = await pollTodayRows(a.built);
    console.log(`[rhi-iso] 默认装配今日行数=${rows.length} keys=${JSON.stringify(rows.map((r) => r.metric_key))}`);
    expect(rows.length).toBeGreaterThan(0);
  });

  it("startRhiWorker:false：同等等待窗口内无今日行（隔离生效）", { timeout: 240_000 }, async () => {
    b = await buildIsolated(false);
    const rows = await pollTodayRows(b.built);
    expect(rows.length).toBe(0);
  });
});

/** 内存假 repo：按 (snapshot_date, id) 升序返回，对齐生产 findByDateRange 契约 */
function fakeRepo(rows: Array<{ snapshot_date: string; metric_key: string; metric_value: number }>) {
  let seq = 0;
  const stored = rows.map((r) => ({ id: ++seq, ...r }));
  return {
    findByDateRange(start: string, end: string, metricType: string) {
      return stored
        .filter((r) => r.snapshot_date >= start && r.snapshot_date <= end)
        .map((r) => ({
          id: r.id, snapshot_date: r.snapshot_date, metric_type: metricType,
          metric_key: r.metric_key, metric_value: r.metric_value, metadata: null, created_at: "",
        }));
    },
  };
}

const hi = (date: string, key: string, value: number) => ({ snapshot_date: date, metric_key: key, metric_value: value });

describe("readRhiScoreHistory 按日语义与反例（离线）", () => {
  // 与 capability 夹具同构：前天全维（D2 真零 0、overall 66.8），大前天只有 overall 55.5，
  // 昨天/今天无采样
  const baseRows = [
    hi(utcDate(2), "D1", 76.1), hi(utcDate(2), "D2", 0), hi(utcDate(2), "D3", 83.9),
    hi(utcDate(2), "D4", 74.4), hi(utcDate(2), "D5", 97), hi(utcDate(2), "overall", 66.8),
    hi(utcDate(3), "overall", 55.5),
  ];
  const window = { startDate: utcDate(3), endDate: utcDate(0) };

  it("按日语义：D2 真 0 保留、缺维度分列、缺采样日列 missingDates、最近采样日=前天", () => {
    const r = readRhiScoreHistory(fakeRepo(baseRows), window);
    const d2 = r.entries.find((e) => e.date === utcDate(2))!;
    expect(d2.dimensions.find((d) => d.dimension === "D2")?.score).toBe(0); // 真零不被丢
    const d3 = r.entries.find((e) => e.date === utcDate(3))!;
    expect(d3.missingDimensions).toEqual(["D1", "D2", "D3", "D4", "D5"]);
    expect(r.missingDates).toContain(utcDate(1));
    expect(r.missingDates).toContain(utcDate(0));
    expect(r.latestSnapshotDate).toBe(utcDate(2)); // ≠ 窗口末日
  });

  it("反例对红·多日期：注入今日污染行（60.1）→ 今天从缺采样清单消失，断言会被翻转", () => {
    const polluted = [...baseRows, hi(utcDate(0), "overall", 60.1)];
    const r = readRhiScoreHistory(fakeRepo(polluted), window);
    expect(r.missingDates).not.toContain(utcDate(0)); // 「今天缺采样」不再成立 → 捕获污染
    expect(r.latestSnapshotDate).toBe(utcDate(0));
  });

  it("反例对红·漏日期：真零行被删 → D2 进 missingDimensions，真零断言捕获", () => {
    const leaked = baseRows.filter((r) => r.metric_key !== "D2" || r.snapshot_date !== utcDate(2));
    const r = readRhiScoreHistory(fakeRepo(leaked), window);
    const d2 = r.entries.find((e) => e.date === utcDate(2))!;
    expect(d2.missingDimensions).toContain("D2"); // 真零丢失可见，不会被误认为 0
  });
});
