import type { Logger } from "@usecases/ports/logger";
import * as path from "node:path";
import type {
  RsiSnapshot, RsiMetricResult, RsiMetricId, RsiCollectContext, RsiBaselineInfo,
  RsiOverviewResponse, RsiHistoryResponse, RsiHistoryPoint, ModelThresholdInfo,
} from "./types";
import { RSI_METRIC_IDS } from "./types";
import { RsiSnapshotStore } from "./snapshot-store";
import { getGitRefs, revListCount, listTrackedFiles, type GitRefs } from "./git-replay";
import { createDefaultCollectors, COLLECTABLE_IDS, type CollectableMetricId, type CollectorFn } from "./default-collectors";
import {
  applyFalseGreenGuard, applyStalenessAtRead, makeUnavailableMetric, buildQ12Metric,
  computeLevelCounts, computeOkCount, METRIC_TITLES,
} from "./staleness";

const DAY_MS = 24 * 3600 * 1000;
const REFS_CACHE_MS = 30_000;
const GIT_WINDOW_SET = new Set<RsiMetricId>(["Q4", "Q5", "Q6", "Q7"]);

export interface RsiScanServiceOptions {
  rootDir: string;
  dataDir: string;
  logger: Logger;
  getModelThresholds?: () => ModelThresholdInfo[];
  getSkillsIndexText?: () => string;
  getToolDescriptions?: () => Array<{ name: string; description: string }>;
  collectors?: Partial<Record<CollectableMetricId, CollectorFn>>;
  now?: () => number;
  /** 测试可关：overview 无快照时不自动触发后台首轮采集 */
  autoStartOnFirstRead?: boolean;
}

function toBaseline(refs: GitRefs, nowMs: number): RsiBaselineInfo {
  return {
    worktreeHead: refs.head, originMain: refs.originMain,
    headBehindOriginMain: refs.headBehindOriginMain, headAheadOriginMain: refs.headAheadOriginMain,
    checkedAt: new Date(nowMs).toISOString(),
  };
}

function fallbackOnCollectorError(id: CollectableMetricId, prevMetric: RsiMetricResult | undefined, msg: string, ctx: RsiCollectContext): RsiMetricResult {
  if (prevMetric && prevMetric.denominator > 0 && prevMetric.quality !== "unavailable") {
    return {
      ...prevMetric, quality: "stale",
      reason: `本轮采集失败，沿用上轮成功读数：${msg}`,
      summary: `${prevMetric.summary}（沿用上轮值，待复验）`,
    };
  }
  const isGit = GIT_WINDOW_SET.has(id);
  return makeUnavailableMetric(id, msg, ctx.collectedAtIso, isGit ? (ctx.originMainSha || ctx.worktreeHead) : ctx.worktreeHead, isGit ? "origin/main" : "HEAD");
}

function buildQ12FromOthers(
  metrics: Record<RsiMetricId, RsiMetricResult>, baseline: RsiBaselineInfo, q9Details: Record<string, unknown>, collectedAtIso: string,
): RsiMetricResult {
  return buildQ12Metric(
    Object.fromEntries(COLLECTABLE_IDS.map((id) => [id, metrics[id]])) as Record<CollectableMetricId, RsiMetricResult>,
    baseline,
    {
      remoteMainSha: (q9Details?.remoteMainSha as string | null | undefined) ?? null,
      originMainBehindRemoteBy: (q9Details?.originMainBehindRemoteBy as number | null | undefined) ?? null,
    },
    collectedAtIso,
  );
}

export class RsiScanService {
  private readonly store: RsiSnapshotStore;
  private readonly collectors: Record<CollectableMetricId, CollectorFn>;
  private readonly nowFn: () => number;
  private inflight: Promise<RsiSnapshot> | null = null;
  private refsCache: { atMs: number; refs: GitRefs } | null = null;
  private readonly advanceCache = new Map<string, { atMs: number; count: number | null }>();

  constructor(private readonly opts: RsiScanServiceOptions) {
    this.store = new RsiSnapshotStore(path.join(opts.dataDir, "rsi"));
    this.collectors = { ...createDefaultCollectors(), ...(opts.collectors ?? {}) };
    this.nowFn = opts.now ?? (() => Date.now());
  }

  get isScanning(): boolean { return this.inflight !== null; }
  get snapshotStore(): RsiSnapshotStore { return this.store; }

  scanOnce(): Promise<RsiSnapshot> {
    if (this.inflight) return this.inflight;
    const p = this.doScan().finally(() => {
      if (this.inflight === p) this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  requestManualScan(): { started: boolean; scanning: boolean } {
    if (this.inflight) return { started: false, scanning: true };
    void this.scanOnce().catch((err: unknown) => {
      this.opts.logger.error("RSI manual scan failed", err instanceof Error ? err : new Error(String(err)), { action: "rsi_scan_failed" });
    });
    return { started: true, scanning: true };
  }

  private async getCachedRefs(force = false): Promise<GitRefs> {
    const now = this.nowFn();
    if (!force && this.refsCache && now - this.refsCache.atMs < REFS_CACHE_MS) return this.refsCache.refs;
    const refs = await getGitRefs(this.opts.rootDir);
    this.refsCache = { atMs: now, refs };
    return refs;
  }

  private async getOriginAdvance(codeRef: string, toRef: string): Promise<number | null> {
    const key = `${codeRef}->${toRef}`;
    const now = this.nowFn();
    const hit = this.advanceCache.get(key);
    if (hit && now - hit.atMs < 60_000) return hit.count;
    const count = await revListCount(this.opts.rootDir, codeRef, toRef);
    this.advanceCache.set(key, { atMs: now, count });
    return count;
  }

  private async runOneCollector(id: CollectableMetricId, ctx: RsiCollectContext): Promise<RsiMetricResult> {
    try {
      return applyFalseGreenGuard(await this.collectors[id](ctx));
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 240);
      this.opts.logger.warn(`RSI ${id} collector failed`, { action: "rsi_collector_error", metric: id, error: msg });
      return fallbackOnCollectorError(id, ctx.prevSnapshot?.metrics?.[id], msg, ctx);
    }
  }

  private async applyReadTimeStaleness(metrics: Record<RsiMetricId, RsiMetricResult>, refs: GitRefs): Promise<Record<RsiMetricId, RsiMetricResult>> {
    const advanceMap = new Map<string, number | null>();
    const originRefs = new Set<string>();
    for (const m of Object.values(metrics)) {
      if (m && GIT_WINDOW_SET.has(m.id) && m.codeRef && m.codeRef !== "unknown") originRefs.add(m.codeRef);
    }
    await Promise.all([...originRefs].map(async (codeRef) => {
      advanceMap.set(codeRef, await this.getOriginAdvance(codeRef, "origin/main"));
    }));
    const env = { nowMs: this.nowFn(), currentHead: refs.head, originMainAdvance: (codeRef: string): number | null => advanceMap.get(codeRef) ?? null };
    const out = { ...metrics };
    // doScan 阶段 Q12 尚未合成（只含 Q1–Q11），只处理当前已存在的键，避免对 undefined 读 quality
    for (const id of Object.keys(out) as RsiMetricId[]) {
      if (out[id]) out[id] = applyStalenessAtRead(out[id], env);
    }
    return out;
  }

  private async buildCollectContext(nowMs: number, collectedAtIso: string, refs: GitRefs, prevSnapshot: RsiSnapshot | null): Promise<RsiCollectContext> {
    const baseline7d = await this.store.findSnapshotAtOrBefore(nowMs - 7 * DAY_MS).catch(() => null);
    const trackedFiles = await listTrackedFiles(this.opts.rootDir).catch(() => []);
    return {
      rootDir: this.opts.rootDir, dataDir: this.opts.dataDir, nowMs, collectedAtIso,
      worktreeHead: refs.head, originMainSha: refs.originMain,
      prevSnapshot, baseline7d,
      modelThresholds: this.safeCall(() => this.opts.getModelThresholds?.() ?? [], []),
      getToolDescriptions: () => this.safeCall(() => this.opts.getToolDescriptions?.() ?? [], []),
      getSkillsIndexText: () => this.safeCall(() => this.opts.getSkillsIndexText?.() ?? "", ""),
      trackedFiles,
    };
  }

  private safeCall<T>(fn: () => T, fallback: T): T {
    try { return fn(); } catch { return fallback; }
  }

  private async resolveRefsOrFallback(prevSnapshot: RsiSnapshot | null): Promise<GitRefs> {
    try {
      return await this.getCachedRefs(true);
    } catch (err) {
      this.opts.logger.warn("RSI getGitRefs failed; using fallback refs", { error: String(err) });
      return {
        head: prevSnapshot?.codeRefWorktree ?? "unknown",
        originMain: prevSnapshot?.codeRefOriginMain ?? "unknown",
        headBehindOriginMain: 0, headAheadOriginMain: 0,
      };
    }
  }

  private async doScan(): Promise<RsiSnapshot> {
    const t0 = Date.now();
    const nowMs = this.nowFn();
    const collectedAtIso = new Date(nowMs).toISOString();
    const store = this.store;
    await store.initAndCleanup(nowMs);
    const prevSnapshot = await store.readLatest();
    const refs = await this.resolveRefsOrFallback(prevSnapshot);
    const ctx = await this.buildCollectContext(nowMs, collectedAtIso, refs, prevSnapshot);

    const entries = await Promise.all(COLLECTABLE_IDS.map(async (id) => [id, await this.runOneCollector(id, ctx)] as const));
    const collected = Object.fromEntries(entries) as Record<CollectableMetricId, RsiMetricResult>;
    const staleApplied = await this.applyReadTimeStaleness(collected as Record<RsiMetricId, RsiMetricResult>, refs);
    const baselineInfo = toBaseline(refs, nowMs);
    const q12 = buildQ12FromOthers(staleApplied, baselineInfo, staleApplied.Q9.details, collectedAtIso);
    const metrics = { ...staleApplied, Q12: q12 } as Record<RsiMetricId, RsiMetricResult>;

    const snapshot: RsiSnapshot = {
      version: 1, collectedAt: collectedAtIso, codeRefWorktree: refs.head, codeRefOriginMain: refs.originMain,
      meta: {
        collectedAt: collectedAtIso, codeRefWorktree: refs.head, codeRefOriginMain: refs.originMain,
        headBehindOriginMain: refs.headBehindOriginMain, headAheadOriginMain: refs.headAheadOriginMain, durationMs: Date.now() - t0,
      },
      metrics,
    };
    await store.writeSnapshot(snapshot);
    this.opts.logger.info("RSI scan completed", { action: "rsi_scan_done", durationMs: snapshot.meta.durationMs, okCount: computeOkCount(metrics) });
    return snapshot;
  }

  private async readLatestBaseline(): Promise<{ baseline: RsiBaselineInfo; refs: GitRefs }> {
    let refs: GitRefs;
    try { refs = await this.getCachedRefs(false); } catch { refs = { head: "unknown", originMain: "unknown", headBehindOriginMain: 0, headAheadOriginMain: 0 }; }
    return { refs, baseline: toBaseline(refs, this.nowFn()) };
  }

  async getOverview(): Promise<RsiOverviewResponse> {
    const { refs, baseline } = await this.readLatestBaseline();
    const stored = await this.store.readLatest();
    if (!stored) return this.emptyOverview(baseline);

    const staleMetrics = await this.applyReadTimeStaleness(stored.metrics, refs);
    const q12 = buildQ12FromOthers(staleMetrics, baseline, stored.metrics.Q9.details, stored.collectedAt);
    const metrics = { ...staleMetrics, Q12: q12 };
    const snapshot: RsiSnapshot = { ...stored, metrics };
    return {
      status: "ready", scanning: this.isScanning, baseline, snapshot,
      levelCounts: computeLevelCounts(metrics), okCount: computeOkCount(metrics),
    };
  }

  private emptyOverview(baseline: RsiBaselineInfo): RsiOverviewResponse {
    const autoStart = this.opts.autoStartOnFirstRead ?? true;
    if (autoStart && !this.inflight) {
      void this.scanOnce().catch((err: unknown) => {
        this.opts.logger.error("RSI initial background scan failed", err instanceof Error ? err : new Error(String(err)));
      });
    }
    return {
      status: "collecting", message: "首次采集进行中：全量 ESLint 与 git 重放预计 15–30 秒，完成后自动刷新",
      scanning: this.isScanning, baseline, snapshot: null,
      levelCounts: computeLevelCounts({} as Record<RsiMetricId, RsiMetricResult>), okCount: 0,
    };
  }

  async getHistory(daysRaw: number): Promise<RsiHistoryResponse> {
    const days = Math.min(90, Math.max(1, Math.floor(Number.isFinite(daysRaw) ? daysRaw : 7) || 7));
    const nowMs = this.nowFn();
    const snapshots = await this.store.readSnapshotsBetween(nowMs - days * DAY_MS, nowMs);
    const points: RsiHistoryPoint[] = snapshots.map((s) => {
      const values: Partial<Record<RsiMetricId, number>> = {};
      for (const id of RSI_METRIC_IDS) {
        const m = s.metrics?.[id];
        if (m && m.quality !== "unavailable") values[id] = m.primaryNumber;
      }
      return { collectedAt: s.collectedAt, values };
    });
    return { days, pointCount: points.length, points };
  }

  async getDetail(metricIdRaw: string): Promise<{ metric: RsiMetricResult | null; collectedAt: string | null; history: Array<{ collectedAt: string; value: number }> }> {
    const latest = await this.store.readLatest();
    const valid = (RSI_METRIC_IDS as readonly string[]).includes(metricIdRaw);
    const metric = latest && valid ? latest.metrics[metricIdRaw as RsiMetricId] ?? null : null;
    const history = metric
      ? (await this.getHistory(7)).points.filter((p) => p.values[metric.id] !== undefined).map((p) => ({ collectedAt: p.collectedAt, value: p.values[metric.id]! }))
      : [];
    return { metric, collectedAt: metric?.collectedAt ?? null, history };
  }
}

export { METRIC_TITLES };
