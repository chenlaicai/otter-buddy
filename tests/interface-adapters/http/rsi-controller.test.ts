import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { RsiController } from "../../../src/interface-adapters/http/controllers/rsi-controller";
import { resolvePolicy } from "../../../src/interface-adapters/http/identity-middleware";
import type { RsiScanService } from "../../../src/usecases/rsi/scan-service";
import type { RsiMetricResult, RsiSnapshot } from "../../../src/usecases/rsi/types";
import type { Logger } from "../../../src/usecases/ports/logger";

const logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

function makeApp(serviceStub: Partial<RsiScanService>, syncWaitTimeoutMs?: number) {
  const ctrl = new RsiController(serviceStub as RsiScanService, logger, syncWaitTimeoutMs);
  const app = new Hono();
  app.get("/api/rsi/overview", c => ctrl.overview(c));
  app.get("/api/rsi/history", c => ctrl.history(c));
  app.get("/api/rsi/detail", c => ctrl.detail(c));
  app.post("/api/rsi/scan", c => ctrl.scan(c));
  return app;
}

describe("RsiController HTTP 契约", () => {
  it("GET overview 返回 200 透传快照；service 异常返回 500 结构化错误", async () => {
    const payload = { status: "ready", scanning: false, snapshot: null };
    const app = makeApp({ getOverview: vi.fn(async () => payload) as unknown as RsiScanService["getOverview"] });
    const r = await app.request("/api/rsi/overview");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: "ready" });

    const badApp = makeApp({ getOverview: vi.fn(async () => { throw new Error("disk full"); }) as unknown as RsiScanService["getOverview"] });
    const r2 = await badApp.request("/api/rsi/overview");
    expect(r2.status).toBe(500);
    expect((await r2.json() as { error: string }).error).toContain("RSI overview unavailable");
  });

  it("GET detail 对非法 metric（缺失 / Q13 / q1 小写）返回 400 且不调用 service；合法 Q1–Q12 透传", async () => {
    const getDetail = vi.fn(async (id: string) => ({ metric: { id } as unknown as RsiMetricResult, collectedAt: null, history: [] }));
    const app = makeApp({ getDetail: getDetail as unknown as RsiScanService["getDetail"] });

    expect((await app.request("/api/rsi/detail")).status).toBe(400);
    expect((await app.request("/api/rsi/detail?metric=Q13")).status).toBe(400);
    expect((await app.request("/api/rsi/detail?metric=q1")).status).toBe(400);
    const ok = await app.request("/api/rsi/detail?metric=Q4");
    expect(ok.status).toBe(200);
    expect((await ok.json() as { metric: { id: string } }).metric.id).toBe("Q4");
  });

  it("POST scan 默认异步触发返回 202；?wait=1 同步等待 scanOnce 返回 200 与 collectedAt", async () => {
    const requestManualScan = vi.fn(() => ({ started: true, scanning: true }));
    let scanCalls = 0;
    const scanOnce = vi.fn(async () => { scanCalls++; return { collectedAt: "2026-12-28T12:00:00.000Z" } as unknown as RsiSnapshot; });
    const app = makeApp({ requestManualScan: requestManualScan as unknown as RsiScanService["requestManualScan"], scanOnce: scanOnce as unknown as RsiScanService["scanOnce"] });

    const r1 = await app.request("/api/rsi/scan", { method: "POST" });
    expect(r1.status).toBe(202);
    expect(await r1.json()).toMatchObject({ ok: true, started: true, scanning: true });
    expect(scanCalls).toBe(0);

    const r2 = await app.request("/api/rsi/scan?wait=1", { method: "POST" });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ ok: true, collectedAt: "2026-12-28T12:00:00.000Z" });
    expect(scanCalls).toBe(1);
  });

  it("POST scan ?wait=1 超过请求级等待上限时降级返回 202 且后台扫描继续", async () => {
    let settled = false;
    const scanOnce = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 120));
      settled = true;
      return { collectedAt: "2026-12-29T00:00:00.000Z" } as unknown as RsiSnapshot;
    });
    const app = makeApp(
      { scanOnce: scanOnce as unknown as RsiScanService["scanOnce"] },
      20,
    );
    const r = await app.request("/api/rsi/scan?wait=1", { method: "POST" });
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ ok: true, started: true, scanning: true, timedOut: true });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(settled).toBe(true);
  });

  it("身份策略矩阵：GET/HEAD /api/rsi/* 为 write 档，POST /api/rsi/scan 为 admin 档", () => {
    expect(resolvePolicy("GET", "/api/rsi/overview")).toBe("write");
    expect(resolvePolicy("GET", "/api/rsi/history")).toBe("write");
    expect(resolvePolicy("GET", "/api/rsi/detail")).toBe("write");
    expect(resolvePolicy("HEAD", "/api/rsi/overview")).toBe("write");
    expect(resolvePolicy("POST", "/api/rsi/scan")).toBe("admin");
  });
});
