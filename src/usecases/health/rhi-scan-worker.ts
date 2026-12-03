/**
 * RhiScanWorker: RHI 定时采集 worker
 *
 * 周期执行完整管道：git 采集 → commit 解析 → F 文档采集 → 特性链构建
 *   → 信号检测 → SignalPipeline（落库 + 记忆通道 + critical 唤醒）。
 *
 * 设计参考 EmbeddingRetryWorker：
 * - start()/stop() 生命周期，stop 清 timer + await inflight（防对已关 DB 写入）
 * - inflightTick 防重入（上一轮没跑完不叠加下一轮）
 * - 单轮失败不抛出（记录日志，下一轮重试）——传感器阵列不能因单轮故障停摆
 *
 * 采集频率：默认 1h（特性文档：仓库"心率"没那么快，小时级足够）。
 */

import type { Logger } from "@usecases/ports/logger";
import type Database from "better-sqlite3";
import { collectGitLogWithFiles } from "./git-log-collector";
import { parseCommits } from "./commit-parser";
import { collectFeatureDocs } from "./feature-doc-collector";
import { buildFeatureChains } from "./chain-builder";
import { collectOpenPrsForRepo } from "./pr-collector";
import type { OpenPrInfo } from "./pr-collector";
import { detectSignals } from "./detect-signals";
import type { DetectedSignal } from "./detect-signals";
import type { SignalPipeline, CriticalSignalWakeup } from "./signal-pipeline";
import type { CollectedHealingEvent } from "./healing-collector";
import type { ParsedCommit } from "./commit-parser";
import { calculateMetrics } from "./metrics-calculator";
import { buildOverviewSnapshotRows } from "./snapshot-rows";
import type { CreateSnapshotRow } from "./snapshot-rows";
import { computeHealthScore, buildHealthIndexRows } from "./health-score";
import { SIGNAL_REGISTRY } from "./signal-registry";
import { computeFixInterval, buildFixIntervalRow } from "./bugfix-metrics";
import { diffHealthIndex, buildSnapshotShiftEvidence } from "./snapshot-shift";
import type { HealthIndexSnapshot } from "./snapshot-shift";
import type { SignalRepository } from "./signal-repository";
import { aggregateOpenSignalCounts } from "./signal-counts";
import { collectLegacySessionActivity, collectOtterOutput, collectPrCounts, collectFdocCounts, collectDispatchTaskCounts, mergeDurableUsage } from "./cost-output-collector";
import { collectInvokeStats } from "./invoke-stats-collector";
import { shanghaiDateKey } from "./session-date-provider";
import type { AgentSessionSource, DurableUsageSource } from "./cost-output-collector";
import { buildCostOutputSnapshotRows, buildInvokeStatsRows } from "./cost-output-rows";
import type { CreateCostOutputRow } from "./cost-output-rows";

/** healing 事件数据源端口（由 bootstrap 注入 DB 查询；worker 不直接依赖 healing repository 细节） */
export type HealingEventSource = () => Promise<CollectedHealingEvent[]>;

/** 指标快照落库端口（Fix A）：接收快照日期 + 行集，同日覆盖写入。
 *  由 bootstrap 注入 HealthSnapshotRepository.replaceForDate；测试可注入内存实现。
 * @param metricType 可选，指定后只删除该 metric_type 的行（修复：避免误删其他类型数据）。 */
export type SnapshotSink = (snapshotDate: string, rows: CreateSnapshotRow[], metricType?: string) => void;

export interface RhiScanWorkerOptions {
  /** 扫描间隔（默认 1h） */
  intervalMs?: number;
  /** 统计基准分支（默认 main，透传 collectGitLogWithFiles） */
  ref?: string;
  /** 信号检测窗口天数（默认 30，透传 detectSignals） */
  windowDays?: number;
  /** critical 信号唤醒回调（SignalPipeline 用） */
  wakeup?: CriticalSignalWakeup;
  /** open PR 数据源（pr-stalled 信号；默认 collectOpenPrs 现拉 gh CLI）。
   *  采集失败降级：返回空数组 → pr-stalled 信号缺席，不误报不崩 */
  prSource?: (repoPath: string) => Promise<OpenPrInfo[]>;
  /** pr-stalled 阈值天数（透传 buildFeatureChains，默认 7） */
  stalledPrDays?: number;
  /** 指标快照落库端口（Fix A）：注入后 scanOnce 会计算指标并写入 health_snapshots。
   *  未注入时跳过（向后兼容，旧测试/CLI 直调不受影响）。 */
  snapshotSink?: SnapshotSink;
  /** 复用本轮 RHI 扫描采集 vec 卫生；不在 HTTP 请求路径全扫 vec0。 */
  memoryVecAudit?: () => { total: number; live: number; orphan: number; orphanRatio: number };
  /** 成本/产出快照落库端口：注入后 scanOnce 采集成本/产出数据写入 health_snapshots。
   *  与 overview snapshotSink 分离，避免类型冲突。未注入时跳过。
   * @param metricType 可选，指定后只删除该 metric_type 的行（修复：全局行按历史日期分批写入需类型限定）。 */
  costOutputSink?: (snapshotDate: string, rows: CreateCostOutputRow[], metricType?: string) => void;
  /** cost_output 存量失效钩子——日界换轨（UTC→Asia/Shanghai）与 provider 元数据
   *  入库后，旧口径行必须一次性清除（60 天窗口下轮重扫重建），否则双日界双计。
   *  注入后首次扫描执行 DELETE，幂等（标志位由调用方持久化或自身探测旧行 provider 缺失）。 */
  costOutputInvalidateAll?: () => void;
  /** 指标计算滚动窗口天数（默认 60：趋势图 30 天 + 前后各 15 天缓冲） */
  metricsWindowDays?: number;
  /** 信号仓库（可选，PR1）：注入后健康评分 用真实 open 计数；未注入时降级零值 */
  signalRepo?: SignalRepository;
  /** session JSONL 目录路径（LLM 成本采集数据源）。未注入时跳过成本采集。 */
  sessionsDir?: string;
  durableUsageSource?: DurableUsageSource;
  /** agent_sessions → otter 映射数据源。注入后从 session JSONL 关联到 otterId。 */
  agentSessionSource?: AgentSessionSource;
  /** 成本/产出 DB 句柄（OtterOutputCollector 需要查 messages 表）。 */
  costOutputDb?: Database.Database;
  /** 环比骤变数据源：昨日 health_index 快照行（五维+overall）。
   *  注入后 scanOnce 自动对比昨日/今日评分，|Δ|≥10 产出 snapshot_shift 信号进管道。
   *  未注入时跳过（消费方=每日检查任务可自行调 diffHealthIndex 深挖）。
   *  Why 由调用方注入而非 worker 直查 DB：health_snapshots 的读取端口已由
   *  snapshotSink 的所有者持有，worker 不重复持有 repository 细节（同 healingSource 先例）。 */
  prevDayHealthIndexSource?: () => HealthIndexSnapshot[] | null;
  /** 环比骤变阈值（默认 10；五维与综合分同阈值） */
  snapshotShiftThreshold?: number;
}

export interface RhiScanResult {
  scannedAt: string;
  commitCount: number;
  chainCount: number;
  signalCount: number;
  stored: number;
  memoryIndexed: number;
  wakeupsTriggered: number;
  errors: string[];
  /** 写入 health_snapshots 的指标行数（未注入 sink 时为 0） */
  metricsStored: number;
  /** 写入 health_snapshots 的成本/产出行数（未注入 costOutputSink 时为 0） */
  costOutputStored: number;
  /** snapshot_shift 环比骤变信号数（prevDayHealthIndexSource 未注入时恒为 0） */
  snapshotShiftCount: number;
}

/** Rolling recompute replaces only the cost/output metric, using the source date for backfill. */
function writeCostOutputByDate(sink: SnapshotSink, rows: CreateCostOutputRow[]): void {
  const rowsByDate = new Map<string, CreateCostOutputRow[]>();
  for (const row of rows) {
    const day = rowsByDate.get(row.snapshotDate) ?? [];
    day.push(row);
    rowsByDate.set(row.snapshotDate, day);
  }
  for (const [date, day] of rowsByDate) sink(date, day, "cost_output");
}

export class RhiScanWorker {
  private timer: NodeJS.Timeout | null = null;
  private inflightTick: Promise<void> | null = null;
  private stopped = true;
  /** 最近一轮扫描后的 open 信号计数（health_index 输入；signalRepo 未注入时恒 null） */
  private lastOpenSignalCounts: { critical: number; warning: number } | null = null;

  /** 最近一轮写入的 health_index 快照行（环比骤变的「今日」侧：
   *  persistSnapshot 构建行时缓存，detectSnapshotShift 读取。首扫当日为空 → 跳过检测，
   *  下一轮（≤1h 后）自动生效——环比骤变是日粒度信号，一小时延迟可接受） */
  private lastHealthIndexRows: HealthIndexSnapshot[] | null = null;

  constructor(
    private readonly repoPath: string,
    private readonly pipeline: SignalPipeline,
    private readonly healingSource: HealingEventSource,
    private readonly logger: Logger,
    private readonly options: RhiScanWorkerOptions = {},
  ) {}

  /** open 信号按 severity 计数（输入；repo 未注入返回 null → 评分降级零值）。
   * 方案甲：confidence=low 不进 critical/warning 计数（与 overview 同源
   *  aggregateOpenSignalCounts）——低置信折叠后健康分不再纹丝不动。 */
  private countOpenBySeverity(): { critical: number; warning: number } | null {
    if (!this.options.signalRepo) return null;
    try {
      return aggregateOpenSignalCounts(this.options.signalRepo.findOpen()).bySeverity;
    } catch {
      return null;
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const interval = this.options.intervalMs ?? 60 * 60 * 1000;
    this.timer = setInterval(() => {
      this.inflightTick = this.tickSafely();
    }, interval);
    // 1h 扫描 timer unref，不阻止进程自然退出（僵尸进程根因之二）
    this.timer?.unref?.();
    this.logger.info("RHI scan worker started", { action: "rhi_worker_start", intervalMs: interval });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.inflightTick) await this.inflightTick;
    this.logger.info("RHI scan worker stopped", { action: "rhi_worker_stop" });
  }

  /** 仅构建特性链（不检测信号不落库）——/api/health/chains 端点用。
   *  采集+解析+PR 数据接入与 scanOnce 同逻辑，保证面板看到的链与信号同源。 */
  async buildChainsOnce(): Promise<ReturnType<typeof buildFeatureChains>> {
    const commitsWithFiles = await collectGitLogWithFiles(this.repoPath, {
      ref: this.options.ref,
      since: this.isoDaysAgo((this.options.windowDays ?? 30) + 30),
    });
    const parsed = parseCommits(commitsWithFiles.map(({ sha, message }) => ({ sha, message })));
    const signalInputs = commitsWithFiles.map((c, i) => ({
      sha: c.sha,
      date: c.date,
      message: c.message,
      parsed: parsed[i]!,
      filesChanged: c.filesChanged,
    }));
    const [docs, openPrs] = await Promise.all([
      collectFeatureDocs(this.repoPath),
      this.collectOpenPrsSafe(),
    ]);
    return buildFeatureChains(signalInputs, docs, {
      stalledPrDays: this.options.stalledPrDays,
      openPrs,
    });
  }

  /** 单轮扫描（可独立调用，CLI/测试用） */
  async scanOnce(): Promise<RhiScanResult> {
    const scannedAt = new Date().toISOString();

    // 1. 采集：git log（默认 main 分支）
    const commitsWithFiles = await collectGitLogWithFiles(this.repoPath, {
      ref: this.options.ref,
      since: this.isoDaysAgo((this.options.windowDays ?? 30) + 30), // 窗口 + 链构建余量
    });

    // 2. 解析
    const parsed = parseCommits(commitsWithFiles.map(({ sha, message }) => ({ sha, message })));

    // 3. 合并成信号输入（parsed 与 commitsWithFiles 按序对齐）
    const signalInputs = commitsWithFiles.map((c, i) => ({
      sha: c.sha,
      date: c.date,
      message: c.message,
      parsed: parsed[i]!,
      filesChanged: c.filesChanged,
    }));

    // 4. F 文档 + healing 事件 + open PR（pr-stalled 数据源）
    const [docs, healingEvents, openPrs] = await Promise.all([
      collectFeatureDocs(this.repoPath),
      this.healingSource().catch(err => {
        this.logger.warn("Healing source failed, continuing without it", {
          action: "rhi_worker_healing_source_error",
          error: err instanceof Error ? err.message : String(err),
        });
        return [] as CollectedHealingEvent[];
      }),
      this.collectOpenPrsSafe(),
    ]);

    // 5. 链构建（链路信号模型）+ 信号检测
    const chains = buildFeatureChains(signalInputs, docs, {
      stalledPrDays: this.options.stalledPrDays,
      openPrs,
    });
    const signals: DetectedSignal[] = detectSignals(signalInputs, chains, healingEvents, {
      windowDays: this.options.windowDays,
    });

    // 5.5 环比骤变检测：昨日 health_index 快照 vs 今日（persistSnapshot 会写今日行）。
    //     必须在 persistSnapshot 之前取昨日数据（不依赖今日写入），信号并入主管道统一落库/记忆/唤醒
    const shiftSignals = this.detectSnapshotShift();
    signals.push(...shiftSignals);

    // 6. 管道：落库 + 记忆 + 唤醒
    const pipelineResult = await this.pipeline.process(signals, this.options.wakeup);

    // 记录 open 信号计数（health_index 输入：本次扫描后的真实余压）
    this.lastOpenSignalCounts = this.countOpenBySeverity() ?? { critical: 0, warning: 0 };

    // 7. 指标计算 + 快照落库（Fix A：修「面板扫描不写指标」断链）
    //    独立窗口重采（60 天滚动）而非复用信号窗口——趋势口径要稳定，链构建余量会污染分子分母
    const metricsStored = this.persistSnapshot(signalInputs, chains);

    // 8. 成本/产出快照落库：与 overview 指标同日写入，独立 sink
    const costOutputStored = await this.persistCostOutputSnapshot();

    return {
      scannedAt,
      commitCount: commitsWithFiles.length,
      chainCount: chains.length,
      signalCount: signals.length,
      stored: pipelineResult.stored,
      memoryIndexed: pipelineResult.memoryIndexed,
      wakeupsTriggered: pipelineResult.wakeupsTriggered,
      errors: pipelineResult.errors,
      metricsStored,
      costOutputStored,
      snapshotShiftCount: shiftSignals.length,
    };
  }

  /** 日界换轨失效——旧 UTC 口径行清除后由本轮 60 天重扫全量重建。
   *  失败不阻断重扫（stale rows kept，下轮重试）。 */
  private invalidateStaleCostOutput(): void {
    if (!this.options.costOutputInvalidateAll) return;
    try {
      this.options.costOutputInvalidateAll();
    } catch (err) {
      this.logger.warn("cost_output invalidate failed (stale rows kept, next scan retries)", {
        action: "rhi_worker_cost_output_invalidate_error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async persistCostOutputSnapshot(): Promise<number> {
    const sink = this.options.costOutputSink;
    const sessionsDir = this.options.sessionsDir;
    const agentSource = this.options.agentSessionSource;
    const db = this.options.costOutputDb;
    if (!sink || !sessionsDir || !agentSource || !db) return 0;

    try {
      const now = Date.now();
      const windowStart = now - 60 * 24 * 60 * 60 * 1000;
      const since = shanghaiDateKey(windowStart);

      const [legacy, prRecords, fdocRecords] = await Promise.all([
        collectLegacySessionActivity(sessionsDir, agentSource, { since }),
        collectPrCounts(this.repoPath),
        collectFdocCounts(this.repoPath),
      ]);
      const durable = this.options.durableUsageSource;
      const costRecords = durable
        ? await mergeDurableUsage(db, durable({ since, today: shanghaiDateKey(now) }), legacy)
        : legacy.costs;
      const globalSince = new Date(windowStart).toISOString().slice(0, 10);
      const dispatchRecords = collectDispatchTaskCounts(db, { since: globalSince });
      // 单次问答均值（invokes 表，按模型 + 全模型合计）
      const invokeStatsRecords = collectInvokeStats(db, { since: globalSince });

      const outputRecords = collectOtterOutput(db, legacy.tools, { since });
      const rows = buildCostOutputSnapshotRows(costRecords, outputRecords, { prRecords, fdocRecords, dispatchRecords });
      rows.push(...buildInvokeStatsRows(invokeStatsRecords));
      this.invalidateStaleCostOutput();
      writeCostOutputByDate(sink, rows);
      return rows.length;
    } catch (err) {
      // 成本/产出采集失败不阻断信号管道（与 overview 指标相同的传感器分离策略）
      this.logger.warn("Cost/output snapshot failed, signals already stored", {
        action: "rhi_worker_cost_output_error",
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  /** vec 卫生是独立传感器：审计失败只缺席本项，不丢弃其它快照。 */
  private memoryVecSnapshotRows(snapshotDate: string): CreateSnapshotRow[] {
    if (!this.options.memoryVecAudit) return [];
    try {
      const audit = this.options.memoryVecAudit();
      return [
        { snapshotDate, metricType: "memory_vec", metricKey: "memory_vec_total", metricValue: audit.total },
        { snapshotDate, metricType: "memory_vec", metricKey: "memory_vec_live", metricValue: audit.live },
        { snapshotDate, metricType: "memory_vec", metricKey: "memory_vec_orphan", metricValue: audit.orphan },
        {
          snapshotDate, metricType: "memory_vec", metricKey: "memory_vec_orphan_ratio", metricValue: audit.orphanRatio,
          metadata: JSON.stringify({ warningThreshold: 0.05, alertThreshold: 0.2 }),
        },
      ];
    } catch (err) {
      this.logger.warn("memory_vec audit failed; other snapshots continue", {
        action: "rhi_worker_memory_vec_audit_error",
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  /** 指标快照写入：60 天滚动窗口重算 + 11 标准行 + chain_states 行，同日覆盖。
   *  与链/信号共用 signalInputs 采集结果但窗口独立（metricsWindowDays）。 */
  private persistSnapshot(
    signalInputs: Array<{ sha: string; date: string; message: string; parsed: ParsedCommit; filesChanged: string[] }>,
    chains: ReturnType<typeof buildFeatureChains>,
  ): number {
    const sink = this.options.snapshotSink;
    if (!sink) return 0;
    try {
      const windowDays = this.options.metricsWindowDays ?? 60;
      const windowStart = this.isoDaysAgo(windowDays);
      const windowInputs = signalInputs.filter(c => commitInWindow(c.date, windowStart));
      const metrics = calculateMetrics(
        windowInputs.map(c => c.parsed),
        windowInputs.map(c => ({ sha: c.sha, date: c.date, message: c.message, filesChanged: c.filesChanged })),
      );
      const snapshotDate = new Date().toISOString().slice(0, 10);

      // 特性链五态分布行（链构建的独有产物，CLI 不写这行——它不建链）
      const stateCounts: Record<string, number> = {};
      for (const ch of chains) {
        stateCounts[ch.state] = (stateCounts[ch.state] ?? 0) + 1;
      }
      const chainStatesRow: CreateSnapshotRow = {
        snapshotDate, // 行内日期必须真实填写：replaceForDate 的 INSERT 用行内字段，空串会插出无日期行
        metricType: "distribution",
        metricKey: "chain_states",
        metricValue: chains.length,
        metadata: JSON.stringify(stateCounts),
      };

      const rows = buildOverviewSnapshotRows({
        snapshotDate,
        metrics,
        extraRows: [chainStatesRow],
      });
      rows.push(...this.memoryVecSnapshotRows(snapshotDate));

      this.appendDerivedRows(rows, { snapshotDate, windowDays, windowInputs, metrics, stateCounts });
      sink(snapshotDate, rows);
      return rows.length;
    } catch (err) {
      // 快照失败不阻断信号管道（传感器分离：指标是旁路，不是主路）
      this.logger.warn("RHI metrics snapshot failed, signals already stored", {
        action: "rhi_worker_snapshot_error",
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  /** 派生行追加（persistSnapshot 拆出）：health_index+ fix_interval，
   *  各自独立降级——派生失败与快照失败同策略（传感器分离，不阻断主路） */
  private appendDerivedRows(
    rows: CreateSnapshotRow[],
    ctx: {
      snapshotDate: string;
      windowDays: number;
      windowInputs: Array<{ sha: string; date: string; message: string; parsed: ParsedCommit; filesChanged: string[] }>;
      metrics: ReturnType<typeof calculateMetrics>;
      stateCounts: Record<string, number>;
    },
  ): void {
    try {
      const score = computeHealthScore({
        snapshotDate: ctx.snapshotDate,
        bugfixRatio: ctx.metrics.bugfixRatio,
        totalCommits: ctx.metrics.totalCommits,
        compliantCommits: ctx.metrics.compliantCommits,
        hotspotFiles: ctx.metrics.fileHotspots,
        bugfixReworkRate: ctx.metrics.bugfixReworkRate,
        changeTypes: ctx.metrics.changeTypeDistribution,
        chainStates: ctx.stateCounts,
        openSignals: this.lastOpenSignalCounts ?? { critical: 0, warning: 0 },
      });
      rows.push(...buildHealthIndexRows(score));
      // 缓存今日 health_index 行（环比骤变「今日」侧，与落库行同源同口径）
      this.lastHealthIndexRows = rows
        .filter(r => r.metricType === "health_index")
        .map(r => ({ snapshotDate: r.snapshotDate, metricKey: r.metricKey, metricValue: r.metricValue }));
    } catch (scoreErr) {
      this.logger.warn("RHI health score computation failed, metrics snapshot continues", {
        action: "rhi_worker_health_score_error",
        error: scoreErr instanceof Error ? scoreErr.message : String(scoreErr),
      });
    }

    // 修复半衰期：滚动窗口 bugfix 间隔中位数，落 fix_interval 行
    // （sparkline/热点条消费；窗口随 metricsWindowDays 同口径，趋势可回放）
    try {
      const fixInterval = computeFixInterval(
        ctx.windowInputs.map(c => c.parsed),
        ctx.windowInputs.map(c => c.date),
        new Date(),
        ctx.windowDays,
      );
      rows.push(buildFixIntervalRow(ctx.snapshotDate, fixInterval));
    } catch (intervalErr) {
      this.logger.warn("RHI fix interval computation failed, metrics snapshot continues", {
        action: "rhi_worker_fix_interval_error",
        error: intervalErr instanceof Error ? intervalErr.message : String(intervalErr),
      });
    }
  }

  /** 环比骤变检测：昨日 health_index 快照 vs 今日，任一维度/综合 |Δ|≥阈值
   *  产出 snapshot_shift 信号（evidence 带维度前后值，null 维度跳过并注明）。
   *  数据源未注入 / 异常 → 返回空数组（传感器分离，不阻断主管道）。
   *  信号走主管道：落库 + critical 唤醒；同日重复触发 upsert 累加，次日不再触发时
   *  由 pipeline 的 auto-resolve 自动关闭（骤变是瞬时事件，与「问题消失信号自关」语义一致）。 */
  private detectSnapshotShift(): DetectedSignal[] {
    const source = this.options.prevDayHealthIndexSource;
    if (!source) return [];
    try {
      const prev = source();
      if (!prev || prev.length === 0) return [];
      const threshold = this.options.snapshotShiftThreshold ?? 10;
      // 今日值取 persistSnapshot 缓存的落库行（同源同口径）；当日首扫时缓存还是昨日行，
      // todayHealthIndex 判日期不符返回 null → 本轮跳过，下一轮（≤1h 后）生效
      const current = this.todayHealthIndex();
      if (!current) return [];
      const diff = diffHealthIndex(prev, current, threshold);
      if (!diff.triggered) return [];
      const { evidence, suggestedAction } = buildSnapshotShiftEvidence(diff, {
        previousDate: prev[0]!.snapshotDate,
        currentDate: current[0]!.snapshotDate,
        threshold,
      });
      const reg = SIGNAL_REGISTRY.snapshot_shift;
      return [{
        type: reg.type,
        name: reg.name,
        severity: reg.severity,
        featureId: null,
        filePath: null,
        evidence,
        suggestedAction,
      }];
    } catch (err) {
      this.logger.warn("Snapshot shift detection failed, signals continue", {
        action: "rhi_worker_snapshot_shift_error",
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  /** 今日 health_index 值（与 persistSnapshot 同源同口径：同一 computeHealthScore 输入）。
   *  null=今日尚无可比数据（无 commit 且无链）。 */
  private todayHealthIndex(): HealthIndexSnapshot[] | null {
    const today = new Date().toISOString().slice(0, 10);
    const rows = this.lastHealthIndexRows;
    if (!rows || rows.length === 0 || rows[0]!.snapshotDate !== today) return null;
    return rows;
  }

  /** open PR 采集（传感器分离：失败降级空数组不阻断主管道，pr-stalled 信号缺席） */
  private async collectOpenPrsSafe(): Promise<OpenPrInfo[]> {
    const source = this.options.prSource ?? collectOpenPrsForRepo;
    try {
      const prs = await source(this.repoPath);
      return Array.isArray(prs) ? prs : [];
    } catch (err) {
      this.logger.warn("Open PR collection failed, pr-stalled signal degraded to absent", {
        action: "rhi_worker_pr_source_error",
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  private async tickSafely(): Promise<void> {
    try {
      const result = await this.scanOnce();
      this.logger.info("RHI scan tick completed", {
        action: "rhi_worker_tick",
        commits: result.commitCount,
        chains: result.chainCount,
        signals: result.signalCount,
        stored: result.stored,
        errors: result.errors.length,
      });
    } catch (err) {
      // 单轮失败不抛出：记录后等下一轮（传感器不停摆）
      this.logger.error("RHI scan tick failed", err instanceof Error ? err : undefined, {
        action: "rhi_worker_tick_error",
      });
    }
  }

  private isoDaysAgo(days: number): string {
    return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  }
}

/** commit author date 是否落在统计窗口内。
 *  必须用时间戳比较——author date 是 %aI（带原时区偏移），windowStart 是 UTC 'Z' 全串，
 * 字符串字典序混比两种时区格式会在窗口边界日随当日时刻翻转（2026-10-29 实爆，见 ）。
 *  入参契约：两参数必须是带时区/时刻的 ISO 8601（%aI 带偏移或 toISOString 的 'Z'）。
 *  date-only 字符串会被 Date.parse 按 UTC 解析、无时刻无时区串按本地时区解析——
 *  混用会引入解析歧义（当前调用面恒为带时区格式，不可触发）。 */
export function commitInWindow(date: string, windowStart: string): boolean {
  return Date.parse(date) >= Date.parse(windowStart);
}
