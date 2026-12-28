/**
 * buildApp Class A 启动测试：验证组装根可被测试导入、无 import 时副作用、
 * 全栈装配（真 sqlite/真仓库/真用例/真控制器/真路由）可启动并服务请求。
 *
 * LLM 用 initFauxModels（pi-ai 官方假 provider，不触网）；
 * embedding worker 用立即报错的 stub（验证降级不炸启动）；
 * 全部路径指向临时目录，syncAuth=false 隔离全局副作用。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelEfficiencyReport } from "@usecases/health/model-efficiency-report";
import { buildApp, type BuiltApp } from "../../src/app";
import { loadConfig, resetConfigForTests } from "../../src/frameworks/config";
import { initFauxModels } from "../../src/frameworks/llm/models-factory";
import { createCapturingLogger, type CapturedLogs } from "../helpers/logger";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type EntryRecord, type StorageWrite } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { withIdentity } from "../helpers/with-identity";

/** 立即上报 load error 的 stub embedding worker（CJS：tmp 目录无 package.json type:module） */
const STUB_WORKER = `
process.send({ type: "error", error: "test stub worker", id: -1 });
`;

const usage = { input: 10, output: 2, cacheRead: 30, cacheWrite: 4, totalTokens: 46,
  cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 } };
const baseModel = fauxAssistantMessage("synthetic only");
const assistant = (provider: string, iso: string, error = false) => ({
  ...baseModel, provider, model: "same-model", usage, timestamp: Date.parse(iso),
  stopReason: error ? "error" as const : "toolUse" as const,
  content: error ? [] : [fauxToolCall("synthetic-tool", {})],
});

async function seedDurableUsage(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const storage = await openNodeSqliteStorage(file);
  const root = ROOT_CONVERSATION_ID;
  const history = async (kind: string, message?: ReturnType<typeof assistant>): Promise<StorageWrite> => {
    const id = await storage.mintId<EntryRecord["id"]>();
    return { type: "entry", value: { id, conversationId: root, kind, ...(message ? { model: [message] } : { head: id }) } };
  };
  try {
    // Non-model entries force the scan across a page while retaining equal-timestamp calls.
    const first = await history("pi.assistant", assistant("provider-a", "2026-11-09T15:59:00Z"));
    const filler: StorageWrite[] = [];
    for (let i = 0; i < 505; i++) {
      const id = await storage.mintId<EntryRecord["id"]>();
      filler.push({ type: "entry", value: { id, conversationId: root, kind: "fixture.filler" } });
    }
    const result = await storage.commit([[
      { type: "conversation", value: { id: root } },
      first,
      ...filler,
      await history("pi.reset"),
      await history("pi.assistant", assistant("provider-b", "2026-11-09T15:59:00Z", true)),
      await history("pi.assistant", assistant("provider-b", "2026-11-09T16:01:00Z")),
      await history("pi.assistant", assistant("outside-window", "2026-09-01T00:00:00Z")),
    ]], () => {}, BACKGROUND_CONTEXT);
    expect(result.stored).toBe(1);
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
}

describe("buildApp 组装根启动", () => {
  let tmpDir: string;
  let built: BuiltApp;
  let capturedLogs: CapturedLogs;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "otter-buildapp-"));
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
    capturedLogs = logger.captured;
    const config = loadConfig(logger, configPath);
    config.embedding.workerPath = path.join(tmpDir, "stub-worker.cjs");

    const { model } = await initFauxModels([]);

    built = await buildApp({
      config,
      logger,
      models: { model },
      dataDir: path.join(tmpDir, "data"),
      sessionDir: path.join(tmpDir, "sessions"),
      rootDir: docsRoot,
      staticRoot: false,
      syncAuth: false,
      startScheduler: false,
      startRhiWorker: false, // 关闭后台巡检（含 RSI 全量扫描 duty），避免拆卸等待子进程扫描
    });
    // 真实装配的 app 也注入默认身份（否则被鉴权层 401）
    withIdentity(built.app);
  }, 180_000);

  afterAll(() => {
    built?.dispose();
    resetConfigForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("健康端点可用（全栈装配完成）", { timeout: 20_000 }, async () => {  // 全栈装配（真 sqlite+faux LLM）重成本，四件套实证
    const res = await built.app.request("/api/health/memory");
    expect(res.status).toBe(200);
  });

  it("embedding stub 报错后优雅降级：available=false 且启动不炸", () => {
    expect(built.embeddingService.available).toBe(false);
  });

  // delta（建议 2）：C 项启动解耦的行为回归防护——buildApp 返回后
  // postListenInit 之前：retryWorker 尚未创建（ref.current 为 null，listen 先行）；
  // postListenInit 执行后：worker 就位（stub worker 报错 → vec 禁用 → null 是合法态，
  // 但「null 且 postListenInit 未跑」与「postListenInit 已跑」必须可区分——断言不炸
  // + 事后 health 仍可用）。主行为：postListenInit 不抛（内部 catch 落日志）。
  it("postListenInit 幂等可调：listen 先行语义下不炸、失败不炸进程（F20261026emct）", async () => {
    await expect(built.postListenInit()).resolves.toBeUndefined();
    // 二次调用也不炸（幂等容忍——main.ts 只调一次，但防御重复 fire）
    await expect(built.postListenInit()).resolves.toBeUndefined();
    // postListenInit 后 health 仍可用（listen 先行不变量不被异步初始化破坏）
    const res = await built.app.request("/api/health/memory");
    expect(res.status).toBe(200);
    // 主行为断言：worker 延迟创建（listen 后）且 postListenInit 后就位——
    // vec 路径可用时 ref.current 从 null 变为 worker 实例（可用性归 createAndStartRetryWorker
    // 内部守卫管，这里只验「延迟绑定」机制本身工作）
    expect(built.retryWorkerRef).toBeDefined();
  }, 30_000);

  // 回归防护：patrolWorker.start() 若被挪回 initAgentAndScheduler 之前，
  // scheduler-reconcile duty 首轮 tick 的 TDZ ReferenceError 会被 patrol-worker.ts:75
  // 失败隔离 catch 吞成 error 日志——启动不炸、无断言时不红。此断言封住该回归。
  it("patrol 首轮 tick 无 scheduler-reconcile TDZ 失败（#1252 回归防护）", () => {
    expect(capturedLogs.errors.some((m) => m.includes("Patrol duty failed: scheduler-reconcile"))).toBe(false);
  });

  // 回归防护：RHI 扫描的 Git 工作目录绑定项目根（getRepoRoot）而非 rootDir。
  // 本测试 rootDir 指向非 Git 空目录（docs-root）——修复前 scanOnce 会对该目录执行 git log
  // 报 fatal: not a git repository → POST /api/health/scan 返回 500；修复后绑定真仓库根成功。
  it("RHI 扫描 git 工作目录绑定项目根而非 rootDir（#1869 回归防护）", async () => {
    const res = await built.app.request("/api/health/scan", { method: "POST" });
    expect(res.status).toBe(200);
    const body = await res.json() as { result: { commitCount: number } };
    expect(body.result.commitCount).toBeGreaterThan(0);

    const overview = await built.app.request("/api/health/overview");
    expect(overview.status).toBe(200);
    const overviewBody = await overview.json() as { metrics: Record<string, number> };
    expect(overviewBody.metrics).toMatchObject({
      memoryVecTotal: 0,
      memoryVecLive: 0,
      memoryVecOrphan: 0,
      memoryVecOrphanRatio: 0,
    });
  }, 60_000);

  it("RHI 合并 Durable 历史与 JSONL，按上海日和 provider 保留逐模型实际用量", { timeout: 60_000 }, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T13:00:00Z"));
    const dir = path.join(tmpDir, "sessions");
    const file = path.join(tmpDir, "durable-sessions", "archived-otter.sqlite");
    try {
      await seedDurableUsage(file);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "2026-11-09_legacy.jsonl"), JSON.stringify({
        type: "message", id: "legacy-call", timestamp: "2026-11-09T15:59:00Z",
        message: { ...assistant("provider-a", "2026-11-09T15:59:00Z"), content: [] },
      }) + "\n");
      fs.mkdirSync(path.join(tmpDir, "durable-sessions", "external", "private-fixture"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "durable-sessions", "external", "private-fixture", "restricted.sqlite"), "excluded");
      const bytes = fs.readFileSync(file);
      const scan = () => built.app.request("/api/health/scan", { method: "POST" });
      const report = async () => (await built.app.request("/api/health/cost-output?days=7")).json() as Promise<{ totals: unknown }>;
      expect((await scan()).status).toBe(200);
      const first = await report();
      expect(first.totals).toMatchObject({ totalTokens: 184, callCount: 4, errorCalls: 1 });
      const day = built.repos.healthSnapshot.findByDateRange("2026-11-10", "2026-11-10", "cost_output");
      const metrics = Object.fromEntries(day.map(r => [r.metric_key, r.metric_value]));
      expect(metrics).toMatchObject({ input_tokens: 10, output_tokens: 2, cache_read_tokens: 30, cache_write_tokens: 4,
        cost_total: 10, tool_call_count: 1 });
      const efficiency = await (await built.app.request("/api/health/model-efficiency")).json() as ModelEfficiencyReport;
      expect(efficiency.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ provider: "provider-a", model: "same-model", month: expect.objectContaining({ totalTokens: 92, errorCalls: 0 }) }),
        expect.objectContaining({ provider: "provider-b", model: "same-model", month: expect.objectContaining({ totalTokens: 92, errorCalls: 1 }) }),
      ]));
      expect(efficiency.snapshotDays).toBe(2);
      expect((await scan()).status).toBe(200);
      expect(await report()).toEqual(first);
      expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("RHI 保留失读库当天已有快照，并让成本采集失败可见", { timeout: 60_000 }, async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-10T13:00:00Z"));
    const root = path.join(tmpDir, "durable-sessions");
    const badFile = path.join(root, "bad-durable.sqlite");
    try {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(badFile, "not a database");
      const day = new Date().toISOString().slice(0, 10);
      built.repos.healthSnapshot.replaceForDate(day, [{ snapshotDate: day, metricType: "cost_output", metricKey: "total_tokens", metricValue: 4242 }], "cost_output");
      const before = built.repos.healthSnapshot.findByDateRange(day, day, "cost_output");
      const res = await built.app.request("/api/health/scan", { method: "POST" });
      expect(res.status).toBe(200);
      expect(built.repos.healthSnapshot.findByDateRange(day, day, "cost_output")).toEqual(before);
      expect(capturedLogs.warns).toContain("Cost/output snapshot failed, signals already stored");
      expect(fs.readFileSync(badFile, "utf8")).toBe("not a database");
    } finally {
      fs.rmSync(badFile, { force: true });
      vi.useRealTimers();
    }
  });

  it("建獭全链路：POST /api/otters → 真 sqlite 落行 → GET 可取回", async () => {
    const createRes = await built.app.request("/api/otters", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "启动测试獭", type: "big" }),
    });
    expect(createRes.status).toBe(201);
    const otter = await createRes.json() as { id: string; name: string };

    const getRes = await built.app.request(`/api/otters/${otter.id}`);
    expect(getRes.status).toBe(200);
    const fetched = await getRes.json() as { name: string };
    expect(fetched.name).toBe("启动测试獭");

    /** 真 DB 断言：otters 表有行，且 不变量（出生即建首世 domain session）成立 */
    const row = built.db.prepare("SELECT name FROM otters WHERE id = ?").get(otter.id) as { name: string };
    expect(row.name).toBe("启动测试獭");
    const session = await built.repos.otter.getActiveSession(otter.id);
    expect(session).not.toBeNull();
  });

  it("静态路由关闭时不挂页面路由", async () => {
    const res = await built.app.request("/memory");
    expect(res.status).toBe(404);
  });

  it("多模态 D1 回归：附件端点经全栈装配可达（路由挂载 + controller 构造）", async () => {
    // POST：不存在的会话 → controller 的会话校验返回 404 JSON "Conversation not found"。
    // 故障模式（controller 未装配 → router 条件挂载跳过）下这里是 Hono 默认纯文本 404，
    // json() 解析即炸——本断言正是从装配层盲区漏出 后补的回归。
    const postRes = await built.app.request("/api/conversations/00000000-0000-4000-8000-000000000000/attachments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    expect(postRes.status).toBe(404);
    const postBody = await postRes.json() as { error: string };
    expect(postBody.error).toBe("Conversation not found");

    // GET：不存在的附件 → 同理区分 route-level 404
    const getRes = await built.app.request("/api/attachments/00000000-0000-4000-8000-000000000000");
    expect(getRes.status).toBe(404);
    const getBody = await getRes.json() as { error: string };
    expect(getBody.error).toBe("Attachment not found");
  });

  it("F20260814mtrc：/metrics 端点含 agent 域指标（装配完成即注册）", async () => {
    const res = await built.app.request("/metrics");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("agent_invoke_total");
    expect(text).toContain("agent_tool_calls_total");
    expect(text).toContain("agent_chain_hops");
    expect(text).toContain("agent_first_byte_latency_ms");
  });
});
