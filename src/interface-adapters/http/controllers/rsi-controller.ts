import type { Context } from "hono";
import type { Logger } from "@usecases/ports/logger";
import type { RsiScanService } from "@usecases/rsi/scan-service";
import { RSI_METRIC_IDS } from "@usecases/rsi/types";

/**
 * RSI v1 软指标面板接口（独立子系统，不复用也不改动现有 /api/health/* 逻辑）。
 * GET 只读快照缓存；POST /api/rsi/scan 默认后台异步触发共享 in-flight 任务并立即返回 202。
 */
export class RsiController {
  constructor(
    private readonly service: RsiScanService,
    private readonly logger: Logger,
    private readonly syncWaitTimeoutMs: number = 120_000,
  ) {}

  async overview(c: Context): Promise<Response> {
    try {
      return c.json(await this.service.getOverview());
    } catch (err) {
      this.logger.error("RSI overview failed", err instanceof Error ? err : new Error(String(err)));
      return c.json({ error: "RSI overview unavailable", message: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  async history(c: Context): Promise<Response> {
    try {
      const days = Number(c.req.query("days") ?? "7");
      return c.json(await this.service.getHistory(days));
    } catch (err) {
      this.logger.error("RSI history failed", err instanceof Error ? err : new Error(String(err)));
      return c.json({ error: "RSI history unavailable" }, 500);
    }
  }

  async detail(c: Context): Promise<Response> {
    const metric = c.req.query("metric") ?? "";
    if (!(RSI_METRIC_IDS as readonly string[]).includes(metric)) {
      return c.json({ error: `invalid metric '${metric}'，须为 Q1–Q12` }, 400);
    }
    try {
      return c.json(await this.service.getDetail(metric));
    } catch (err) {
      this.logger.error("RSI detail failed", err instanceof Error ? err : new Error(String(err)));
      return c.json({ error: "RSI detail unavailable" }, 500);
    }
  }

  async scan(c: Context): Promise<Response> {
    try {
      if (c.req.query("wait") === "1") {
        // 请求级有界等待：超时后后台扫描仍继续并写缓存，调用方拿到 202 后走轮询，避免请求无限挂起
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), this.syncWaitTimeoutMs);
        });
        try {
          const winner = await Promise.race([this.service.scanOnce(), timeoutPromise]);
          if (winner === "timeout") {
            return c.json({ ok: true, started: true, scanning: true, timedOut: true }, 202);
          }
          return c.json({ ok: true, started: true, scanning: false, collectedAt: winner.collectedAt });
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      const r = this.service.requestManualScan();
      return c.json({ ok: true, ...r }, 202);
    } catch (err) {
      this.logger.error("RSI manual scan failed", err instanceof Error ? err : new Error(String(err)));
      return c.json({ error: "RSI scan failed" }, 500);
    }
  }
}
