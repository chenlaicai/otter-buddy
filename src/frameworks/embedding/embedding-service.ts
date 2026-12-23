/* eslint-disable max-lines -- 闸门接入后 467 行（限 450，skipBlank/Comments 后实际逻辑未超），拆文件另开 PR（已拆过 protocol） */
/**
 * Embedding 服务主线程：通过 child_process.fork 调用 bge-m3 模型子进程。
 * 实现 EmbeddingGateway 接口，dispose() 通过工厂返回值暴露。
 *
 * worker_threads → child_process 进程隔离。
 * 根因（2026-10-15 21:22 进程 abort 实锤）：的
 * oldWorker.terminate() 拆 isolate 时，onnxruntime InferenceSession
 * 方法回调抛 Napi::Error，ThrowAsJavaScriptException 在 teardown 路径
 * 退化成 C++ 异常 → std::terminate → 打死整个主进程。
 * 子进程 SIGKILL 不触发 N-API teardown，原生死只带走自己。
 */

import type { ChildProcess } from "child_process";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";

import type {
  EmbeddingGateway,
  EmbedModelMeta,
  EmbedCallOptions,
  EmbedBatchCallOptions,
  EmbeddingLaneFailure,
  EmbeddingLaneName,
  EmbeddingServiceStats,
} from "@usecases/memory/embedding-gateway";
import { EmbedTimeoutError, EmbedBackpressureError, EmbedTransientError, EmbedSlotTimeoutError, EmbedQueryError } from "@usecases/memory/embedding-gateway";
import type {
  EmbeddingQueryFailureReason,
  EmbeddingQueryHolderObservation,
  EmbeddingQueryObservability,
} from "@usecases/memory/embedding-query-observability";
import type { Logger } from "@usecases/ports/logger";


/** worker 工厂——timeout 自愈重建 worker 时需要重新 spawn，注入以保测试可 mock */
export type WorkerFactory = () => ChildProcess;

// IPC 协议与 pending 簿记类型拆到 embedding-protocol.ts（压文件行数上限）
import type {
  EmbedRequest,
  EmbedBatchRequest,
  EmbedResponse,
  PendingRequest,
  PendingBatchRequest,
  ReadyState,
} from "./embedding-protocol";
import { resolveBatchTokenBudget, splitBatchByTokenBudget, wrapOptsForShard, estimateTokens } from "./embed-batch-sharding";
import { LaneMetrics, laneState } from "./embedding-lane-stats";
import { resolveReadyTimeoutMs } from "./embedding-env-config";

export interface EmbeddingServiceOptions {
  lane?: EmbeddingLaneName;
  queryWaitEnabled?: boolean;
  queryObservability?: EmbeddingQueryObservability;
  now?: () => number;
}

type ScheduledEmbeddingRequest = {
  kind: "query" | "write";
  priority: number;
  state: "queued" | "sent" | "done";
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  deadlineAt?: number;
  queryObservationId?: string;
};

function queryLanguageBucket(text: string): "cjk" | "latin" | "mixed" | "other" {
  const cjk = (text.match(/[\u3400-\u9fff]/gu) ?? []).length;
  const latin = (text.match(/[a-z]/giu) ?? []).length;
  if (cjk > 0 && latin > 0) return "mixed";
  if (cjk > 0) return "cjk";
  if (latin > 0) return "latin";
  return "other";
}

function queryLengthBucket(length: number): "xs" | "s" | "m" | "l" {
  if (length <= 64) return "xs";
  if (length <= 256) return "s";
  if (length <= 1024) return "m";
  return "l";
}

export class EmbeddingServiceImpl implements EmbeddingGateway {
  private disposed = false;
  private readonly pendingRequests = new Map<number, PendingRequest>();
  private readonly pendingBatchRequests = new Map<number, PendingBatchRequest>();
  /**
   * 等待空槽的 waiter 队列（waitSlot 挂起在此，出队释放时
   * 优先级唤醒）。后唯一合法挂入方是实时短通道（live 消息 fireAndForget）
   * 与 retry worker 批次——每次挂入都带超时上界，后台长队已改为 DB 落库（不进 RAM）。
   * waiter 携带优先级——releaseSlot 唤醒最高优先级（数值最小）
   * 而非 FIFO。积压泄洪期间 bulk chunk 批在排队时，live 消息 embed 可插队，
   * 活消息入库延迟从 retry tick 周期（最差 1h）降到单批时长（~14s 量级）。
   */
  private readonly slotWaiters: Array<{ priority: number; resolve: () => void; timer?: ReturnType<typeof setTimeout>; expired?: boolean }> = [];
  private readonly readyState: ReadyState = { ready: false, loadError: null, waiters: [] };
  /** worker ready 时缓存的模型元信息 */
  private cachedMeta: EmbedModelMeta | null = null;
  private requestId = 0;
  /** 单次 embed 请求超时（ms）。超时后触发 FTS5-only 降级 */
  private static readonly EMBED_TIMEOUT_MS = 30_000;
  /**
   * in-flight 上限——pendingRequests 满时新 embed 直接 reject，
   * 不 send 到 worker（防 document sync 等批量场景瞬间打满 worker 消息队列，
   * 后续请求全部排队超时——实证：3269 条 chunk embed 淹没 worker，27min 排不完）。
   * 超出上限的请求由调用方 catch 后入 retry 队列，不丢失。
   *
   * 治本：50 → 1（worker 内严格串行）。
   * 根因实验定论（/tmp/repro-long-text.mjs 对照矩阵）：onnxruntime 1.23.2 ThreadPool
   * 嵌套 parallel section 在长文本（>1500 token）× 并发 >1 时必然 lost-wakeup 死锁——
   * 并发=1 全过（30 次）、并发=2 第 8 条卡死、并发=4 第 6 条、并发=16 第 4 条。
   * 串行化从触发条件上消除并发（治本，非兜底）。吞吐不受损：sync 路径本来就是
   * acquireSlot 挂起等空闲 → embedBatch 一次一批（一批占一槽，串行节奏不变）；
   * 查询路径并发 embed 排队，单次 ~230ms（短文本）可接受。
   */
  private static readonly MAX_IN_FLIGHT = 1;
  /**
   * live batch 超时预算（backfill 不读这些常量）——5s/条，且不低于单条的 30s。
   * 旧预算（texts.length×1s）在长文本（~1000 token/条，实测 1-2s/条）+ 高负载下
   * 必超，把「慢」误判成「死」触发自愈杀 worker（2026-10-15 21:22 事故链）。
   * 上限仍 120s 防真死锁拖太久。
   */
  private static readonly BATCH_TIMEOUT_PER_TEXT_MS = 5_000;
  private static readonly BATCH_TIMEOUT_FLOOR_MS = 30_000;
  /** 测试用覆盖超时（ms） */
  private static testTimeoutOverride: number | null = null;
  /** 测试用覆盖 in-flight 上限 */
  private static testMaxInFlightOverride: number | null = null;
  /** 测试用分片预算覆盖（避免测试依赖环境变量） */
  private static testBatchTokenBudgetOverride: number | null = null;
  /**
   * 无进展看门狗——「死」的定义从「墙钟超预算」（超时自杀，误杀；
   * 慢≠死闭锁，活锁）改为「lane 占用且 worker 无任何响应」。
   * 慢 batch（健康但 100-200s）持续有响应 → 不杀；真死锁（SpinPause 永不返回）→ 无响应 → 必触发。
   *
   * backfill 逐条 progress 刷新活动；live 墙钟死线与看门狗相互独立，不再要求阈值大于批死线。
   */
  private static readonly WATCHDOG_INTERVAL_MS = 1_000;
  private static readonly PROGRESS_STALL_MS = 120_000;
  /** 测试用看门狗阈值覆盖 */
  private static testWatchdogOverride: number | null = null;
  private static testReadyTimeoutOverride: number | null = null;
  /**
   * live waitSlot 默认等待上界（ms）——实时排队必须有界并 fail-fast。
   * 生产实锤（2026-11-09）：doc 洪峰 ~2000 条 bulk waiter 堆进队列后，
   * retry worker 首条 embed 挂在队尾无限等待，tick 永久挂起、旧任务 0 出队。
   * 调用方可通过 waitTimeoutMs 覆盖；不传用此默认。等待超时 reject
   * EmbedSlotTimeoutError（继承 EmbedTransientError，retry 不计 attempts）。
   * 60s 用于限制实时等待，不让挂起积累成不可观测黑洞；backfill 由专属 lane 串行消费。
   */
  private static readonly WAIT_SLOT_DEFAULT_TIMEOUT_MS = 60_000;
  private static readonly QUERY_WAIT_CAPACITY = 4;
  private static readonly QUERY_DEADLINE_MS = 650;
  private static readonly QUERY_SERVICE_ESTIMATE_MS = 100;
  private static readonly QUERY_SCHEDULING_MARGIN_MS = 25;
  private readonly queryWaitEnabled: boolean;
  private readonly now: () => number;
  readonly queryObservability?: EmbeddingQueryObservability;
  private readonly observationInstanceId = randomUUID();
  private readonly dispatchQueue: ScheduledEmbeddingRequest[] = [];
  private readonly queryDeadlines = new Map<string, number>();
  private preferQueryNext = false;
  private dispatching = false;
  private replacementScheduled = false;
  /** 最近一次 worker 活动（send / 任何响应 / ready / 重建）时间戳 */
  private lastWorkerActivityAt = Date.now();
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private readonly lane: EmbeddingLaneName;
  private readonly metrics = new LaneMetrics();
  private lastProgressAt: number | null = null;
  private unreadySince: number | null = Date.now();
  private healingReporter: ((failure: EmbeddingLaneFailure) => void) | null = null;

  /**
   * embed 超时自愈——onnxruntime 1.23.2 在 Intel x86 mac 上存在偶发
   * ThreadPool lost-wakeup 竞态（/实证：worker 推理卡死永不返回，主线程超时后
   * 只清 pending，已 send 的消息堆积在假死 worker 队列造成 ~1GB/h 泄漏）。
   * 应用层无法修复原生竞态，唯一可行的恢复手段是杀掉假死进程销毁其 ThreadPool
   * 上下文后重建。熔断防风暴：窗口内重启次数超限则降级（available=false），避免无限重建。
   *
   * 恢复手段从 worker.terminate() 改为 child.kill('SIGKILL')——
   * terminate 拆 isolate 触发 Napi::Error 未捕获 C++ 异常 abort 主进程。
   */
  private static readonly RESTART_WINDOW_MS = 300_000; // 5min
  private static readonly RESTART_MAX_IN_WINDOW = 3;
  private restartTimestamps: number[] = [];
  /** 熔断状态：true 时 waitForReady 拒绝，embedding 降级 FTS5-only */
  private circuitBroken = false;

  /**
   * worker 代际号——重建时递增，旧 worker 的事件回调因代际不匹配被丢弃，
   * 防止 kill/exit 滞后事件污染新一代 readyState（原 handleWorkerExit 会把
   * ready 打回 false + rejectAllPending，把刚 ready 的新 worker 一并打死）。
   */
  private workerGeneration = 0;

  /**
   * 观测增强（搭档要求：不能把锅推给「生产环境无法复现」，
   * 下次卡死必须拿到真实现场数据作线索）。worker 生命画像：
   * 跟踪本代 worker 的存活期指标，重启时连同宿主环境快照一起落结构化日志。
   */
  private workerBornAt = Date.now();
  private workerEmbedSucceeded = 0; // 本代 worker 成功 embed 次数（单条+batch 按请求计）
  private workerEmbedTimeouts = 0; // 本代 worker embed 超时次数（原名 attempted 只计超时，名实不符）
  /** 本代 worker 晚到结果被 salvage 的次数（原先是静默丢弃，不可观测） */
  private workerSalvagedResults = 0;
  /** 最近一次触发超时的请求画像（定位「是否特定文本模式触发嵌套算子」） */
  private lastTimeoutContext: Record<string, unknown> | null = null;

  /** 设置测试用超时覆盖（仅测试环境） */
  static setTestTimeoutOverride(ms: number | null): void {
    EmbeddingServiceImpl.testTimeoutOverride = ms;
  }

  /** 设置测试用看门狗阈值覆盖（仅测试环境） */
  static setTestWatchdogOverride(ms: number | null): void {
    EmbeddingServiceImpl.testWatchdogOverride = ms;
  }

  /** 设置测试用分片预算覆盖（仅测试环境） */
  static setTestBatchTokenBudgetOverride(n: number | null): void {
    EmbeddingServiceImpl.testBatchTokenBudgetOverride = n;
  }

  static setTestReadyTimeoutOverride(ms: number | null): void {
    EmbeddingServiceImpl.testReadyTimeoutOverride = ms;
  }

  /** 设置测试用 in-flight 上限覆盖（仅测试环境） */
  static setTestMaxInFlightOverride(n: number | null): void {
    EmbeddingServiceImpl.testMaxInFlightOverride = n;
  }

  get available(): boolean {
    return this.readyState.ready;
  }

  /**
   * RAM 侧在飞/等待深度快照（可观测性——验收不变量 ③有界性）。
   * 后台任务统一落库后，这里应只剩实时短通道的有限在飞；
   * 若 pendingWaiters 持续增长即说明有调用方在堆 RAM 长队（回归信号）。
   */
  get stats(): EmbeddingServiceStats {
    const inFlight = this.pendingRequests.size + this.pendingBatchRequests.size;
    return {
      lane: this.lane,
      state: laneState({ ready: this.readyState.ready, circuitBroken: this.circuitBroken, inFlight }),
      inFlight,
      pendingWaiters: this.slotWaiters.length + this.dispatchQueue.filter(entry => entry.state === "queued").length,
      attempts: this.restartTimestamps.length,
      lastProgressAt: this.lastProgressAt,
      unreadySince: this.readyState.ready ? null : this.unreadySince,
      circuitBroken: this.circuitBroken,
      tokensPerSec: this.metrics.tokensPerSec(),
      meanTokensPerText: Math.round(this.metrics.meanTokens() * 100) / 100,
      perTextLatencyMs: this.metrics.latency(),
    };
  }

  constructor(
    private worker: ChildProcess,
    private readonly logger: Logger,
    private readonly workerFactory?: WorkerFactory,
    options: EmbeddingServiceOptions = {},
  ) {
    this.lane = options.lane ?? "live";
    this.queryWaitEnabled = options.queryWaitEnabled === true && this.lane === "live";
    this.now = options.now ?? (() => performance.now());
    this.queryObservability = options.queryObservability;
    this.setupHandlers();
    this.startWatchdog();
  }

  setHealingReporter(reporter: (failure: EmbeddingLaneFailure) => void): void {
    this.healingReporter = reporter;
  }

  private setupHandlers(): void {
    // 捕获当前代际，旧 worker 滞后事件直接丢弃
    const generation = this.workerGeneration;
    this.worker.on("message", (msg: EmbedResponse) => {
      if (generation !== this.workerGeneration) return;
      this.handleWorkerMessage(msg);
    });
    this.worker.on("error", (err: Error) => {
      if (generation !== this.workerGeneration) return;
      this.handleWorkerError(err);
    });
    this.worker.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (generation !== this.workerGeneration) return;
      this.handleWorkerExit(code, signal);
    });
  }

  /**
   * 无进展看门狗——「死」的判定入口，取代两代失败方案
   * （超时自杀误杀慢 worker；慢≠死把活锁逃生通道闭锁）。
   * 判据与墙钟超时解耦：lane 有 outstanding 且 worker 超过阈值无任何响应。
   * 慢而健康（响应持续到达）永不触发；真死锁（SpinPause 永不返回）必触发。
   */
  private startWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(
      () => this.watchdogTick(),
      EmbeddingServiceImpl.WATCHDOG_INTERVAL_MS,
    );
    this.watchdogTimer.unref?.();
  }

  private watchdogTick(): void {
    if (this.disposed || this.circuitBroken || !this.workerFactory) return;
    const now = Date.now();
    if (!this.readyState.ready) {
      this.unreadySince ??= this.workerBornAt;
      const readyTimeout = EmbeddingServiceImpl.testReadyTimeoutOverride
        ?? resolveReadyTimeoutMs(process.env.OTTER_EMBED_READY_TIMEOUT_MS);
      const unreadyMs = now - this.unreadySince;
      if (unreadyMs > readyTimeout) {
        this.restartWorker(`watchdog: worker not ready for ${unreadyMs}ms`);
      }
      return;
    }
    this.unreadySince = null;
    const outstanding = this.pendingRequests.size + this.pendingBatchRequests.size;
    if (outstanding === 0) return;
    const threshold = EmbeddingServiceImpl.testWatchdogOverride
      ?? EmbeddingServiceImpl.PROGRESS_STALL_MS;
    const silentMs = now - this.lastWorkerActivityAt;
    if (silentMs > threshold) {
      this.restartWorker(
        `watchdog: no worker progress for ${silentMs}ms with ${outstanding} outstanding request(s)`,
      );
    }
  }

  /**
   * embed 超时后的自愈入口——SIGKILL 假死 worker 并重建。
   * SIGKILL 会销毁 worker 的整个进程（含 onnxruntime ThreadPool + IPC 队列，
   * 已 send 的滞留消息随之一并清空——这是 泄漏的唯一有效堵漏手段，
   * 假死 worker 收不到任何 flush 指令）。
   * 重建后的 worker 重新加载模型，期间 embed 请求在 waitForReady 挂起至 ready。
   */
  private restartWorker(reason: string): void {
    if (!this.workerFactory) return; // 无工厂（旧构造路径）不自愈，保持现状
    if (this.circuitBroken || this.replacementScheduled) return;

    const restartsInWindow = this.recordRestartAndCheckCircuit(reason);
    if (restartsInWindow === null) return; // 熔断已打开，降级 FTS5-only

    const waitForOldExit = this.killAndResetOldWorker(reason);
    if (!waitForOldExit) this.spawnReplacementWorker();
  }

  /**
   * worker 意外退出后的自愈重建入口（exit 路径专用，无需 kill——
   * 进程已死）。与 restartWorker 共享限流/熔断/快照/spawn 尾部：外部杀与卡死杀
   * 是同一类「消费端死亡事件」，共享 restartTimestamps 防风暴（失控脚本反复杀
   * worker 时 3 次后熔断，不再无限重建）。
   * 当日事故实锤：外部 SIGTERM 后 handleWorkerExit 只拒绝挂起请求不重建，
   * 写 lane 永久瘫痪直到主进程重启（watchdog 因 !ready 守卫永不触发）。
   */
  private attemptRespawn(reason: string): void {
    if (!this.workerFactory) return;
    if (this.circuitBroken || this.replacementScheduled) return;

    const restartsInWindow = this.recordRestartAndCheckCircuit(reason);
    if (restartsInWindow === null) return;

    this.spawnReplacementWorker();
  }

  /**
   * 重启记账 + 熔断检查（从 restartWorker 拆出，watchdog/exit 两路共用）。
   * 返回 null = 熔断已打开；否则返回窗口内重启次数。
   */
  private recordRestartAndCheckCircuit(reason: string): number | null {
    const now = Date.now();
    this.restartTimestamps = this.restartTimestamps.filter(t => now - t < EmbeddingServiceImpl.RESTART_WINDOW_MS);
    this.restartTimestamps.push(now);
    const restartsInWindow = this.restartTimestamps.length;

    // 观测增强：重启前落结构化现场快照（拆出压 max-statements）
    this.logRestartSnapshot(reason, restartsInWindow);

    if (restartsInWindow > EmbeddingServiceImpl.RESTART_MAX_IN_WINDOW) {
      this.openCircuit(restartsInWindow);
      return null;
    }
    return restartsInWindow;
  }

  /**
   * spawn 新代 worker + 画像归零 + readyState 复位（两路共用尾部）。
   * loadError 置 null——重建是恢复动作，waitForReady 重新挂起等新 worker ready。
   */
  private spawnReplacementWorker(): void {
    this.replacementScheduled = false;
    this.workerGeneration++; // 旧 worker 滞后事件（exit/error 晚到）按代际丢弃
    this.worker = this.workerFactory!();
    this.setupHandlers();
    // 观测增强：新代 worker 画像归零
    this.workerBornAt = Date.now();
    this.workerEmbedSucceeded = 0;
    this.workerEmbedTimeouts = 0;
    this.workerSalvagedResults = 0;
    this.lastTimeoutContext = null;
    // 新 worker 加载期锚定活动时间，防止加载 + 首条慢请求叠加误判
    this.lastWorkerActivityAt = Date.now();
    this.readyState.loadError = null;
    this.readyState.ready = false;
    this.unreadySince = this.workerBornAt;
  }

  /**
   * 摘旧 worker 监听器 + SIGKILL + 重置服务态（从 restartWorker 拆出，压 max-statements）。
   * 先摘监听器再 kill——防止 exit/error 滞后回调把新 worker 的 readyState 打回未就绪。
   * SIGKILL 不跑析构/N-API teardown（terminate 在此路径抛 Napi::Error abort 主进程）。
   */
  private killAndResetOldWorker(reason: string): boolean {
    const oldWorker = this.worker;
    this.workerGeneration++;
    oldWorker.removeAllListeners();
    // Why: 查询候位开启时，旧进程确认退出前不创建新代，杜绝旧 IPC 与新代并发持槽。
    const waitForOldExit = this.queryWaitEnabled && oldWorker.exitCode === null && oldWorker.signalCode === null;
    if (waitForOldExit) {
      this.replacementScheduled = true;
      oldWorker.once("exit", () => {
        this.replacementScheduled = false;
        if (!this.disposed && !this.circuitBroken) this.spawnReplacementWorker();
      });
    }
    oldWorker.kill("SIGKILL");

    this.cachedMeta = null;
    this.readyState.ready = false;
    this.readyState.loadError = null; // 重建是恢复动作，清掉旧 loadError 让 waitForReady 重新挂起
    this.unreadySince = Date.now();
    // 瞬态错误专用类型——retry worker 不计 attempts，防成批 dead-letter
    this.rejectAllPending(new EmbedTransientError(`Embedding worker restarting (${reason})`));
    // 放行槽位 waiter——挂起的 sync 循环恢复后由新 worker 的 embed 正常处理
    this.drainSlotWaiters();
    return waitForOldExit;
  }

  /** 熔断打开（从 restartWorker 拆出，压 max-statements） */
  private openCircuit(restartsInWindow: number): void {
    this.circuitBroken = true;
    const err = new EmbedTransientError(`Embedding worker circuit breaker open: ${restartsInWindow} restarts within ${EmbeddingServiceImpl.RESTART_WINDOW_MS / 1000}s, vec disabled`);
    this.readyState.loadError = err;
    this.readyState.ready = false;
    this.logger.error(`Embedding worker circuit breaker open after ${restartsInWindow} restarts, falling back to FTS5-only permanently until process restart`);
    this.healingReporter?.({
      lane: this.lane,
      reason: `${restartsInWindow} restarts within ${EmbeddingServiceImpl.RESTART_WINDOW_MS}ms`,
      attempts: restartsInWindow,
    });
    this.rejectAllPending(err);
    // 熔断后无任何唤醒来源（看门狗被 circuitBroken 守卫挡掉）——
    // 必须在此放行全部 waiter，否则 parked 调用方永久悬挂并沿 tickNow 堵死 PatrolWorker
    this.drainSlotWaiters();
  }

  /**
   * 放行全部槽位 waiter（waiter 醒来后重查条件自行 fail-fast/重排队——
   * worker 死亡路径放行是为了不永久悬挂，非授予槽位）
   */
  private drainSlotWaiters(): void {
    if (this.queryWaitEnabled) {
      this.rejectDispatchQueue(this.readyState.loadError ?? new EmbedTransientError("Embedding worker is unavailable"));
    }
    while (this.slotWaiters.length > 0) {
      const waiter = this.slotWaiters.shift()!;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  /**
   * waitSlot 等待单轮——挂入优先级队列，waitTimeoutMs 内未被唤醒则
   * reject EmbedSlotTimeoutError 并从队列摘除（死 waiter 不占位——不摘除的话
   * releaseSlot 可能把唤醒名额发给已放弃的 waiter，白白丢掉一次槽位流转）。
   */
  private waitForSlotOnce(priority: number, waitTimeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: { priority: number; resolve: () => void; timer?: ReturnType<typeof setTimeout>; expired?: boolean } = {
        priority,
        resolve: () => resolve(),
      };
      waiter.timer = setTimeout(() => {
        const idx = this.slotWaiters.indexOf(waiter);
        if (idx >= 0) this.slotWaiters.splice(idx, 1);
        waiter.expired = true;
        reject(new EmbedSlotTimeoutError(
          `Embedding slot wait timeout after ${waitTimeoutMs}ms (priority=${priority}, waiting=${this.slotWaiters.length}); worker lane saturated`,
        ));
      }, waitTimeoutMs);
      this.slotWaiters.push(waiter);
    });
  }

  /**
   * waitSlot 有界等待循环（embed/embedBatch 共用）。
   * 原循环内联在两入口（复杂度超限）；提取后语义不变：每轮 waitForSlotOnce
   * 带 waitTimeoutMs 上界，超时 reject EmbedSlotTimeoutError；被唤醒后重查条件
   * 与 fail-fast 检查（disposed / loadError）在同一循环体内完成。
   */
  private async waitSlotWithBounds(
    priority: number,
    waitTimeoutMs: number | undefined,
  ): Promise<void> {
    const maxInFlight = EmbeddingServiceImpl.testMaxInFlightOverride ?? EmbeddingServiceImpl.MAX_IN_FLIGHT;
    const waitTimeout = waitTimeoutMs ?? EmbeddingServiceImpl.WAIT_SLOT_DEFAULT_TIMEOUT_MS;
    while (this.pendingRequests.size + this.pendingBatchRequests.size >= maxInFlight) {
      await this.waitForSlotOnce(priority, waitTimeout);
      if (this.disposed) throw new Error("EmbeddingService has been disposed");
      // worker 崩溃/熔断被唤醒后 fail-fast——不把请求 send 给死 worker
      // （重建路径 loadError 为 null，走新 worker）
      if (this.readyState.loadError) throw this.readyState.loadError;
    }
  }

  /** 观测增强：embed 文本画像（摘要级，不进全文——防隐私/体积） */
  private static textProfile(text: string): Record<string, unknown> {
    return {
      chars: text.length,
      // bge-m3 经验估算 ~1.5 char/token（中英混合语料）
      estTokens: Math.round(text.length / 1.5),
      head: text.slice(0, 80),
    };
  }

  /**
   * 观测增强（搭档 10/15 要求）：重启前落结构化现场快照——
   * 下次卡死可 jq 聚合分析（频率/文本模式/宿主压力三个假设一次性可证伪）。
   */
  private logRestartSnapshot(reason: string, restartsInWindow: number): void {
    const now = Date.now();
    const mem = process.memoryUsage();
    const loadavg1m = Math.round(os.loadavg()[0] * 100) / 100;
    this.logger.warn("embedding_worker_restart", {
      action: "embedding_worker_restart",
      reason,
      restartsInWindow,
      restartWindowMs: EmbeddingServiceImpl.RESTART_WINDOW_MS,
      // worker 画像：本代存活期指标
      workerAgeMs: now - this.workerBornAt,
      workerEmbedTimeouts: this.workerEmbedTimeouts,
      workerEmbedSucceeded: this.workerEmbedSucceeded,
      workerSalvagedResults: this.workerSalvagedResults,
      outstandingRequests: this.pendingRequests.size + this.pendingBatchRequests.size,
      // 超时请求画像（若有）：文本长度/token 估算/前缀摘要，定位文本模式假设
      ...(this.lastTimeoutContext ? { timeoutContext: this.lastTimeoutContext } : {}),
      // 宿主环境快照：验证「宿主压力是触发变量」假设
      host: {
        rssMb: Math.round(mem.rss / 1048576),
        heapUsedMb: Math.round(mem.heapUsed / 1048576),
        loadavg1m,
      },
    });
  }

  /** worker message 统一分发（从 setupHandlers 拆出，降函数行数） */
  private handleWorkerMessage(msg: EmbedResponse): void {
    // 只有 ready/结果/progress 是进度证据；load error 不能喂活看门狗。
    if (msg.type !== "error" || msg.id !== -1) this.lastWorkerActivityAt = Date.now();
    if (msg.type === "ready") {
      this.readyState.ready = true;
      this.unreadySince = null;
      this.lastProgressAt = Date.now();
      this.cachedMeta = msg.meta;  // 缓存 meta
      this.readyState.waiters.forEach(w => w.resolve());
      this.readyState.waiters.length = 0;
      this.logger.info(`Embedding model loaded: ${msg.meta.modelId} rev=${msg.meta.modelRev} dim=${msg.meta.dim}`);
      if (this.queryWaitEnabled) this.dispatchNext();
      return;
    }
    if (msg.type === "error" && msg.id === -1) {
      this.readyState.loadError = new Error(msg.error);
      this.readyState.waiters.forEach(w => w.reject(this.readyState.loadError!));
      this.readyState.waiters.length = 0;
      this.logger.warn(`Embedding model unavailable, falling back to FTS5-only: ${msg.error}`);
      return;
    }
    this.handleResponseMessage(msg);
  }

  /**
   * 单条/批量结果分发（从 handleWorkerMessage 拆出，压 max-statements）。
   *
   * abandoned 条目（调用方已超时放弃）的响应不再丢弃——
   * 成功结果交 salvage 持久化（worker 花真 CPU 算出的向量不能白扔），
   * 错误响应对应任务留 pending（retry 队列兜底）。槽位在此处才释放。
   */
  private handleResponseMessage(msg: Exclude<EmbedResponse, { type: "ready" }>): void {
    if (msg.type === "batch-progress") this.handleBatchProgress(msg);
    else if (msg.type === "batch-result") this.handleBatchResult(msg);
    else if (msg.type === "result" || this.pendingRequests.has(msg.id)) this.handleSingleResponse(msg);
    else this.handleBatchError(msg);
  }

  private handleSingleResponse(msg: Extract<EmbedResponse, { type: "result" | "error" }>): void {
    const pending = this.pendingRequests.get(msg.id);
    if (!pending) return;
    this.pendingRequests.delete(msg.id);
    this.queryObservability?.recordHolderSettled(pending.holderKey);
    if (!this.expireSingleResponse(pending)) {
      if (msg.type === "error") this.handleSingleError(pending, msg.error);
      else this.handleSingleSuccess(msg.id, pending, msg.embedding, msg.durationMs);
    }
    if (pending.queryObservationId) this.queryDeadlines.delete(pending.queryObservationId);
    this.releaseSlot();
  }

  private expireSingleResponse(pending: PendingRequest): boolean {
    const queryId = pending.queryObservationId;
    if (!queryId || pending.abandoned || pending.queryDeadlineAt === undefined || this.now() < pending.queryDeadlineAt) {
      return false;
    }
    pending.abandoned = true;
    pending.reject(new EmbedQueryError("send_timeout", "Embedding query response arrived at or after its absolute deadline"));
    this.queryObservability?.recordTerminal(queryId, "send_timeout");
    return true;
  }

  private handleSingleError(pending: PendingRequest, message: string): void {
    if (pending.queryObservationId) this.queryObservability?.recordTerminal(pending.queryObservationId, "model_ipc");
    if (!pending.abandoned) pending.reject(new Error(message));
  }

  private handleSingleSuccess(id: number, pending: PendingRequest, embedding: Float32Array, durationMs?: number): void {
    this.workerEmbedSucceeded++;
    this.recordProgress(pending.startedAt, pending.estimatedTokens, durationMs);
    if (pending.queryObservationId) this.queryObservability?.recordTerminal(pending.queryObservationId, "ok");
    if (pending.abandoned) this.salvageLateResult(id, pending.salvage, embedding);
    else pending.resolve(embedding);
  }

  private handleBatchResult(msg: Extract<EmbedResponse, { type: "batch-result" }>): void {
    const pending = this.pendingBatchRequests.get(msg.id);
    if (!pending) return;
    this.pendingBatchRequests.delete(msg.id);
    this.queryObservability?.recordHolderSettled(pending.holderKey);
    this.workerEmbedSucceeded++;
    this.lastProgressAt = Date.now();
    this.recordLegacyBatchMetrics(msg, pending);
    if (pending.abandoned) this.salvageLateResult(msg.id, pending.salvage, msg.embeddings);
    else pending.resolve(msg.embeddings);
    this.releaseSlot();
  }

  private recordLegacyBatchMetrics(
    msg: Extract<EmbedResponse, { type: "batch-result" }>,
    pending: PendingBatchRequest,
  ): void {
    if (pending.partialEmbeddings.size > 0) return;
    const eachMs = (msg.durationMs ?? Date.now() - pending.startedAt) / Math.max(1, msg.embeddings.length);
    pending.estimatedTokens.forEach(tokens => this.metrics.record(eachMs, tokens));
  }

  private handleBatchError(msg: Extract<EmbedResponse, { type: "error" }>): void {
    const pending = this.pendingBatchRequests.get(msg.id);
    if (!pending) return;
    this.pendingBatchRequests.delete(msg.id);
    this.queryObservability?.recordHolderSettled(pending.holderKey);
    this.salvagePartialBatch(msg.id, pending);
    if (!pending.abandoned) pending.reject(new Error(msg.error));
    this.releaseSlot();
  }

  private handleBatchProgress(msg: Extract<EmbedResponse, { type: "batch-progress" }>): void {
    const pending = this.pendingBatchRequests.get(msg.id);
    if (!pending || pending.partialEmbeddings.has(msg.index)) return;
    pending.partialEmbeddings.set(msg.index, msg.embedding);
    this.lastProgressAt = Date.now();
    this.metrics.record(msg.durationMs, pending.estimatedTokens[msg.index] ?? 0);
  }

  /** Why: 进程死亡只丢弃尚未算出的部分；已 progress 的向量先持久化，重拉后不会重算这些条目。 */
  private salvagePartialBatch(requestId: number, pending: PendingBatchRequest): void {
    for (const [index, embedding] of pending.partialEmbeddings) {
      this.salvageLateResult(requestId, pending.salvage, [embedding], index);
    }
  }

  /**
   * 晚到结果 salvage——包裹成独立 microtask 并吞错，
   * 防 salvage 回调同步 throw 沿 EventEmitter 冒泡成 uncaughtException
   * 打死主进程（本代码库已因原生层异常死过一次，JS 层不能再引入同类）。
   * 可观测性：命中时打点——salvage 此前是不可观测的静默路径，上线验证需要抓手。
   */
  private salvageLateResult<T>(
    requestId: number,
    salvage: ((value: T, startIndex?: number) => void) | undefined,
    value: T,
    startIndex?: number,
  ): void {
    if (!salvage) return;
    this.workerSalvagedResults++;
    this.logger.info(`Embedding salvage landed for request ${requestId} (partial/late result persisted)`);
    Promise.resolve()
      .then(() => salvage(value, startIndex))
      .catch(err => this.logger.warn(`Embedding salvage callback failed: ${err}`));
  }

  private recordProgress(startedAt: number, tokens: number, durationMs?: number): void {
    this.lastProgressAt = Date.now();
    this.metrics.record(durationMs ?? this.lastProgressAt - startedAt, tokens);
  }

  /**
   * in-flight 出队后唤醒一个槽位 waiter（每出队一次只放一个，防惊群）。
   * 唤醒最高优先级（数值最小）的 waiter 而非 FIFO 头——
   * O(n) 扫描在 waiter 数量级（≤ 数十）下代价可忽，不引入堆结构。
   */
  /**
   * in-flight 出队后唤醒最高优先级（数值最小）的 waiter（每出队
   * 一次只放一个，防惊群）。同步清理 waiter 的超时 timer。O(n) 扫描
   * 在 waiter 数量级（实时短通道，有限）下代价可忽，不引入堆结构。
   */
  private releaseSlot(): void {
    if (this.queryWaitEnabled) {
      this.dispatchNext();
      return;
    }
    let best = -1;
    for (let i = 0; i < this.slotWaiters.length; i++) {
      if (best === -1 || this.slotWaiters[i].priority < this.slotWaiters[best].priority) best = i;
    }
    const waiter = best >= 0 ? this.slotWaiters.splice(best, 1)[0] : undefined;
    if (waiter) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  /** worker error 处理（从 setupHandlers 拆出） */
  private handleWorkerError(err: Error): void {
    this.logger.error("Embedding worker process error", err);
    // worker 崩溃后重置 ready + 设 loadError + 拒绝 waiters，
    // 避免 waitForReady 永久挂起导致 waiters 数组无限增长（内存泄漏）
    // 清除 cachedMeta 防止 worker 重启后读到旧 meta
    this.cachedMeta = null;
    this.readyState.ready = false;
    this.unreadySince = Date.now();
    this.readyState.loadError = new EmbedTransientError(`Worker error: ${err.message}`);
    this.readyState.waiters.forEach(w => w.reject(this.readyState.loadError!));
    this.readyState.waiters.length = 0;
    this.rejectAllPending(this.readyState.loadError!);
    // worker 死亡路径必须放行 slot waiter——
    // 否则 parked 的 waitSlot 调用方永久悬挂（且看门狗被 !ready 守卫挡掉，无自愈）
    this.drainSlotWaiters();
  }

  /** worker exit 处理（从 setupHandlers 拆出） */
  private handleWorkerExit(code: number | null, signal: NodeJS.Signals | null): void {
    /** 正常 dispose → kill 也会触发 exit：守卫掉，否则每次正常关停都打一条误导性 ERROR */
    if (this.disposed) return;
    this.logger.error(`Embedding worker process exited unexpectedly, code=${code} signal=${signal}`);
    this.cachedMeta = null;
    this.readyState.ready = false;
    this.unreadySince = Date.now();
    const err = new EmbedTransientError(`Worker exited with code=${code} signal=${signal}`);
    this.readyState.loadError = err;
    this.readyState.waiters.forEach(w => w.reject(err));
    this.readyState.waiters.length = 0;
    this.rejectAllPending(err);
    // 同 handleWorkerError——放行全部 waiter
    this.drainSlotWaiters();
    // 意外退出自动重建（共享熔断防风暴）。
    // 注：restartWorker 路径 kill 前已 removeAllListeners，其 exit 不会进这里，无双重 spawn。
    this.attemptRespawn(`worker exited unexpectedly, code=${code} signal=${signal}`);
  }

  /** 拒绝所有 pending 请求（单条 + 批量） */
  private rejectAllPending(err: Error): void {
    this.pendingRequests.forEach(({ reject, queryObservationId }) => {
      if (queryObservationId) {
        this.queryObservability?.recordTerminal(queryObservationId, "model_ipc");
        this.queryDeadlines.delete(queryObservationId);
      }
      reject(err);
    });
    this.pendingRequests.clear();
    this.pendingBatchRequests.forEach((pending, id) => {
      this.salvagePartialBatch(id, pending);
      pending.reject(err);
    });
    this.pendingBatchRequests.clear();
  }

  private waitForReady(): Promise<void> {
    if (this.readyState.ready) return Promise.resolve();
    if (this.readyState.loadError) return Promise.reject(this.readyState.loadError);
    return new Promise<void>((resolve, reject) => {
      this.readyState.waiters.push({ resolve, reject: (err) => reject(err) });
    });
  }

  async embed(text: string, opts?: EmbedCallOptions): Promise<Float32Array> {
    const effectiveOpts = this.withQueryObservation(text, opts);
    try {
      if (this.queryWaitEnabled) return await this.embedScheduled(text, effectiveOpts);
      return await this.embedBaseline(text, effectiveOpts);
    } catch (error) {
      this.recordQueryFailure(effectiveOpts, error);
      throw error;
    }
  }

  private async embedScheduled(text: string, opts?: EmbedCallOptions): Promise<Float32Array> {
    if (opts?.requestKind === "query") {
      if (!this.readyState.ready || this.readyState.loadError || this.circuitBroken) {
        throw new EmbedQueryError("not_ready", "Embedding query worker is not ready; use FTS without a ready waiter");
      }
    } else if (!this.readyState.ready) {
      await this.waitForReady();
    }
    const runOpts = { ...opts, waitSlot: false, queryWait: false };
    const queryServiceEstimateMs = opts?.requestKind === "query" && queryLengthBucket(text.length) === "xs"
      ? EmbeddingServiceImpl.QUERY_SERVICE_ESTIMATE_MS
      : undefined;
    return this.scheduleEmbedding(
      opts?.requestKind === "query" ? "query" : "write",
      () => this.embedBaseline(text, runOpts, true),
      opts,
      queryServiceEstimateMs,
    );
  }

  private async embedBaseline(text: string, opts?: EmbedCallOptions, readyAtDispatch = false): Promise<Float32Array> {
    if (this.disposed) throw new Error("EmbeddingService has been disposed");
    // 单条入口同受闸门收口——超预算文本直接
    // reject 而非透传（调用方截断链是兜底不是闸门，「靠调用方纪律」正是前 6 轮的失败
    // 模式）。单条不可拆（拆文本破坏语义），无豁免路径——真巨文本应先截断（store-memory
    // EMBED_MAX_CHARS=6000 已做）。主不变量由此完整：embedBatch 入口拆批、embed 入口拒收。
    const budget = this.batchTokenBudget();
    if (estimateTokens(text) > budget) {
      throw new Error(
        `Embedding single text exceeds batch token budget (${estimateTokens(text)} > ${budget} tokens); truncate before embed`,
      );
    }
    if (readyAtDispatch) this.assertEmbeddingReady(false);
    else await this.waitForReady();

    this.observeQueryHolder(opts);

    // waitSlot 有界等待（见 waitSlotWithBounds）
    if (opts?.waitSlot) {
      await this.waitSlotWithBounds(opts.priority ?? 1, opts.waitTimeoutMs);
    }

    // 背压——in-flight 满时直接 reject，不 send 进 worker 队列。
    // 口径统一为两 map 总和（原 embed 只查单条 map，batch 占槽期间
    // 单条可从缝里钻入，破坏 MAX_IN_FLIGHT=1 的串行前提）；reject 用专门错误类型
    // （retry worker 对背压不计 attempts，防 3 次埋掉可恢复任务）
    const maxInFlight = EmbeddingServiceImpl.testMaxInFlightOverride ?? EmbeddingServiceImpl.MAX_IN_FLIGHT;
    if (this.pendingRequests.size + this.pendingBatchRequests.size >= maxInFlight) {
      throw new EmbedBackpressureError(
        `Embedding backpressure: ${this.pendingRequests.size + this.pendingBatchRequests.size} in-flight requests exceed limit ${maxInFlight}, request rejected to prevent worker queue overflow`,
      );
    }

    const id = ++this.requestId;
    const embedPromise = this.createSingleRequest(id, text, opts);

    // Why: 回填只剩一条时也不允许墙钟超时触发重算；活性由 progress/exit 看门狗判定。
    if (this.lane === "backfill") return embedPromise;

    const timeoutMs = EmbeddingServiceImpl.testTimeoutOverride ?? EmbeddingServiceImpl.EMBED_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<Float32Array>((_, reject) => {
      timer = setTimeout(() => {
        // 超时 ≠ 取消——只标记 abandoned + reject 调用方。
        // 条目保留、槽位不释放（消息已 send，worker 会算完；晚到结果走 salvage）。
        // 准入从此量测 worker 真实占用，队列不可能在 worker 侧积压（活锁根因）。
        const pending = this.pendingRequests.get(id);
        if (pending) pending.abandoned = true;
        // 观测：在途请求总数（含自身——abandoned 条目也占 worker 队列）
        const inflight = this.pendingRequests.size + this.pendingBatchRequests.size;
        this.workerEmbedTimeouts++;
        this.lastTimeoutContext = {
          path: "embed",
          timeoutMs,
          inflight,
          text: EmbeddingServiceImpl.textProfile(text),
        };
        reject(new EmbedTimeoutError(`Embed timeout after ${timeoutMs}ms, falling back to FTS5-only`));
      }, timeoutMs);
    });

    return Promise.race([embedPromise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /** 分片子批串行——递归调 embedBatch（子批仍超预算会再拆，单条豁免兕底）。
   *  子批间串行：await 前一子批完成才发下一个，MAX_IN_FLIGHT=1 下天然不堆在飞文本量 */
  private async embedBatchSharded(
    batches: string[][],
    totalTexts: number,
    budget: number,
    opts?: EmbedBatchCallOptions,
  ): Promise<Float32Array[]> {
    this.logger.warn(
      `Embedding batch token gate: split ${totalTexts} texts into ${batches.length} sub-batches (budget ${budget} tokens)`,
      { action: "embed_batch_sharded", texts: totalTexts, batches: batches.length, budget },
    );
    const results: Float32Array[] = [];
    let offset = 0;
    for (const batch of batches) {
      // 子批 opts 按偏移量包装 salvage——
      // 晚到结果携带 (embeddings, startIndex)，调用方按下标写入正确 entry。
      // 首版原样透传 opts，offset>0 的子批晚到时会把别批向量存到 items[0..] 错误
      // entry（静默 vec 污染）。包装器见 embed-batch-sharding.ts。
      const part = await this.embedBatch(batch, wrapOptsForShard(opts, offset));
      results.push(...part);
      offset += batch.length;
    }
    return results;
  }

  /**
   * 批量 embed——一次 send 传多条文本，worker 端 batch 推理。
   * 与 embed() 共享背压上限（batch 算 1 个 in-flight 槽位，但 worker 端处理 N 条文本）。
   * 批量大小建议 ≤50（bge-m3 batch 推理内存随 batch 线性增长，50×1024dim×4B≈200KB 权重激活，可控）。
   *
   * 分片闸门——超预算的巨批在入口拆成多个子批，子批间串行
   * （await 前一个完成后才发下一个，实际受 waitSlot 节流：MAX_IN_FLIGHT=1 下
   * 前一子批未出结果时 acquire 循环自动挂起）。
   * 对外语义不变：调用方拿到的仍是「全部文本的结果（与输入顺序一一对应）」，
   * 超时/错误也以整批为单位 reject——调用方（fireAndForgetEmbedBatch）的
   * fallback 逻辑不需要感知分片存在。
   */
  async embedBatch(texts: string[], opts?: EmbedBatchCallOptions): Promise<Float32Array[]> {
    if (texts.length > 0) {
      const budget = this.batchTokenBudget();
      const batches = splitBatchByTokenBudget(texts, budget);
      if (batches.length > 1) return this.embedBatchSharded(batches, texts.length, budget, opts);
    }
    if (this.queryWaitEnabled) {
      if (!this.readyState.ready) await this.waitForReady();
      const runOpts = { ...opts, waitSlot: false };
      return this.scheduleEmbedding("write", () => this.embedBatchBaseline(texts, runOpts, true), opts);
    }
    return this.embedBatchBaseline(texts, opts);
  }

  private async embedBatchBaseline(texts: string[], opts?: EmbedBatchCallOptions, readyAtDispatch = false): Promise<Float32Array[]> {
    if (this.disposed) throw new Error("EmbeddingService has been disposed");
    if (texts.length === 0) return [];

    // 分片闸门：所有生产者共用的唯一收口点，巨批在这里被拆小
    const budget = this.batchTokenBudget();
    const batches = splitBatchByTokenBudget(texts, budget);
    if (batches.length > 1) return this.embedBatchSharded(batches, texts.length, budget, opts);

    if (readyAtDispatch) this.assertEmbeddingReady(true);
    else await this.waitForReady();

    // waitSlot 有界等待（同 embed()，见 waitSlotWithBounds）
    if (opts?.waitSlot) {
      await this.waitSlotWithBounds(opts.priority ?? 1, opts.waitTimeoutMs);
    }

    // 背压——batch 也占一个 in-flight 槽位
    const maxInFlight = EmbeddingServiceImpl.testMaxInFlightOverride ?? EmbeddingServiceImpl.MAX_IN_FLIGHT;
    if (this.pendingRequests.size + this.pendingBatchRequests.size >= maxInFlight) {
      throw new EmbedBackpressureError(
        `Embedding backpressure: in-flight limit ${maxInFlight} reached, batch request rejected`,
      );
    }

    const id = ++this.requestId;
    const batchPromise = this.createBatchRequest(id, texts, opts);

    // Why: backfill 的完成时限由逐条 progress 看门狗判定；健康慢批没有墙钟死线，
    // 因此结果无论多晚都只计算、采纳一次。live/query 保留 fail-fast 降级路径。
    if (this.lane === "backfill") return batchPromise;

    const timeoutMs = this.batchTimeoutBudgetMs(texts);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<Float32Array[]>((_, reject) => {
      timer = setTimeout(() => {
        // 超时 ≠ 取消——同 embed() 路径，条目保留 + 槽位不释放
        const pending = this.pendingBatchRequests.get(id);
        if (pending) pending.abandoned = true;
        const inflight = this.pendingRequests.size + this.pendingBatchRequests.size;
        this.workerEmbedTimeouts++;
        this.lastTimeoutContext = {
          path: "embedBatch",
          timeoutMs,
          batchSize: texts.length,
          totalChars: texts.reduce((sum, t) => sum + t.length, 0),
          inflight,
          firstText: EmbeddingServiceImpl.textProfile(texts[0] ?? ""),
        };
        reject(new EmbedTimeoutError(`Embed batch timeout after ${timeoutMs}ms (${texts.length} texts)`));
      }, timeoutMs);
    });

    return Promise.race([batchPromise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  private assertEmbeddingReady(batch: boolean): void {
    if (this.readyState.ready && !this.readyState.loadError && !this.disposed) return;
    if (batch) throw new EmbedTransientError("Embedding worker changed state before batch dispatch");
    throw new EmbedQueryError("not_ready", "Embedding worker changed state before dispatch");
  }

  private createSingleRequest(id: number, text: string, opts?: EmbedCallOptions): Promise<Float32Array> {
    return new Promise<Float32Array>((resolve, reject) => {
      this.pendingRequests.set(id, {
        resolve, reject, salvage: opts?.salvage, startedAt: Date.now(), monotonicStartedAt: this.now(),
        holderKey: this.holderKey(id), queryObservationId: opts?.queryObservationId,
        queryDeadlineAt: opts?.queryObservationId ? this.queryDeadlines.get(opts.queryObservationId) : undefined,
        estimatedTokens: estimateTokens(text),
      });
      if (opts?.queryObservationId) this.queryObservability?.recordSent(opts.queryObservationId);
      this.sendRequest({ type: "embed", text, id }, id, false, reject);
    });
  }

  private createBatchRequest(id: number, texts: string[], opts?: EmbedBatchCallOptions): Promise<Float32Array[]> {
    return new Promise<Float32Array[]>((resolve, reject) => {
      this.pendingBatchRequests.set(id, {
        resolve, reject, salvage: opts?.salvage, startedAt: Date.now(), monotonicStartedAt: this.now(),
        holderKey: this.holderKey(id), estimatedTokens: texts.map(estimateTokens), partialEmbeddings: new Map(),
      });
      this.sendRequest({ type: "embed-batch", texts, id }, id, true, reject);
    });
  }

  private sendRequest(
    request: EmbedRequest | EmbedBatchRequest,
    id: number,
    batch: boolean,
    reject: (error: Error) => void,
  ): void {
    try {
      if (this.worker.send(request)) {
        this.lastWorkerActivityAt = Date.now();
        this.lastProgressAt = Date.now();
        return;
      }
      this.settleUncertainSend(id, batch, new EmbedTransientError("Embedding worker IPC channel closed"), reject);
    } catch (sendErr) {
      this.settleUncertainSend(id, batch, new EmbedTransientError(`Embedding worker send failed: ${sendErr}`), reject);
    }
  }

  private settleUncertainSend(id: number, batch: boolean, error: Error, reject: (error: Error) => void): void {
    const pending = batch ? this.pendingBatchRequests.get(id) : this.pendingRequests.get(id);
    // Why: send=false/throw 不能证明未送达；候位开启时保留真槽，等真实终态或看门狗回收。
    if (this.queryWaitEnabled) {
      if (pending) pending.abandoned = true;
    } else if (batch) this.pendingBatchRequests.delete(id);
    else this.pendingRequests.delete(id);
    reject(error);
  }

  private scheduleEmbedding<T>(
    kind: "query" | "write",
    run: () => Promise<T>,
    opts?: EmbedCallOptions | EmbedBatchCallOptions,
    queryServiceEstimateMs?: number,
  ): Promise<T> {
    const queryOpts = kind === "query" ? opts as EmbedCallOptions : undefined;
    const queryId = queryOpts?.queryObservationId;
    this.observeQueryHolder(queryOpts);
    const busy = this.inFlightCount() > 0 || this.dispatchQueue.some(entry => entry.state === "queued");
    this.assertScheduleAdmission(kind, busy, opts, queryServiceEstimateMs);
    return new Promise<T>((resolve, reject) => {
      const entry: ScheduledEmbeddingRequest = {
        kind,
        priority: opts?.priority ?? 1,
        state: "queued",
        run: run as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        queryObservationId: queryId,
      };
      this.armScheduledEntry(entry, busy, opts?.waitTimeoutMs);
      this.dispatchQueue.push(entry);
      this.dispatchNext();
    });
  }

  private assertScheduleAdmission(
    kind: "query" | "write",
    busy: boolean,
    opts: EmbedCallOptions | EmbedBatchCallOptions | undefined,
    queryServiceEstimateMs: number | undefined,
  ): void {
    if (!busy) return;
    if (kind === "write" && !opts?.waitSlot) {
      throw new EmbedBackpressureError("Embedding backpressure: live worker is busy");
    }
    if (kind === "write") return;
    this.assertQueryAdmission(opts as EmbedCallOptions | undefined, queryServiceEstimateMs);
  }

  private assertQueryAdmission(queryOpts: EmbedCallOptions | undefined, queryServiceEstimateMs?: number): void {
    const queryId = queryOpts?.queryObservationId;
    if (!queryOpts?.queryWait) {
      throw new EmbedBackpressureError("Embedding query wait was not requested by the caller");
    }
    // 冻结的 100ms 估算只覆盖 xs 短查询；其余长度在忙槽没有证据，直接 FTS。
    if (queryServiceEstimateMs === undefined) {
      throw new EmbedQueryError("unknown_holder", "Embedding query has no calibrated busy-slot service estimate");
    }
    if (this.queryWaitingCount() >= EmbeddingServiceImpl.QUERY_WAIT_CAPACITY) {
      throw new EmbedQueryError("queue_full", "Embedding query wait capacity is full");
    }
    if (!this.canQueryWait(queryId)) {
      throw new EmbedQueryError("unknown_holder", "Embedding query cannot prove the occupied slot is recoverable within its deadline");
    }
  }

  private armScheduledEntry(entry: ScheduledEmbeddingRequest, busy: boolean, waitTimeoutMs?: number): void {
    if (entry.kind === "query") {
      const queryId = entry.queryObservationId;
      entry.deadlineAt = queryId
        ? this.queryDeadlines.get(queryId) ?? this.now() + EmbeddingServiceImpl.QUERY_DEADLINE_MS
        : this.now() + EmbeddingServiceImpl.QUERY_DEADLINE_MS;
      if (queryId) this.queryDeadlines.set(queryId, entry.deadlineAt);
      entry.timer = setTimeout(
        () => this.expireScheduledQuery(entry),
        Math.max(0, entry.deadlineAt - this.now()),
      );
    } else if (busy) {
      const waitTimeout = waitTimeoutMs ?? EmbeddingServiceImpl.WAIT_SLOT_DEFAULT_TIMEOUT_MS;
      entry.timer = setTimeout(() => {
        if (entry.state !== "queued") return;
        this.removeScheduled(entry);
        this.settleScheduled(entry, new EmbedSlotTimeoutError(`Embedding slot wait timeout after ${waitTimeout}ms`));
      }, waitTimeout);
    }
    entry.timer?.unref?.();
  }

  private dispatchNext(): void {
    // 过期结算会再次调用 dispatchNext；重入会让外层在真槽已授出后再授一次。
    // 内层直接返回，由最外层循环在同一同步栈完成唯一一次选择→登记→send。
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      while (this.canDispatchNow()) {
        const now = this.now();
        this.expireOverdueQueries(now);
        if (!this.canDispatchNow()) return;
        const writes = this.queuedWrites();
        const query = this.dispatchQueue.find(entry => entry.kind === "query" && entry.state === "queued");
        if (!query && writes.length === 0) return;
        if (query && !this.canDispatchQuery(query, now)) {
          this.expireScheduledQuery(query);
          continue;
        }
        const entry = this.selectDispatchEntry(query, writes);
        if (!entry) return;
        this.startScheduled(entry);
        return;
      }
    } finally {
      this.dispatching = false;
    }
  }

  private canDispatchNow(): boolean {
    return !this.disposed && this.readyState.ready && !this.readyState.loadError && this.inFlightCount() === 0;
  }

  private expireOverdueQueries(now: number): void {
    for (const entry of [...this.dispatchQueue]) {
      if (entry.kind === "query" && entry.state === "queued" && now >= (entry.deadlineAt ?? 0)) {
        this.expireScheduledQuery(entry);
      }
    }
  }

  private queuedWrites(): ScheduledEmbeddingRequest[] {
    return this.dispatchQueue
      .filter(entry => entry.kind === "write" && entry.state === "queued")
      .sort((a, b) => a.priority - b.priority);
  }

  private selectDispatchEntry(
    query: ScheduledEmbeddingRequest | undefined,
    writes: ScheduledEmbeddingRequest[],
  ): ScheduledEmbeddingRequest | undefined {
    if (query && (writes.length === 0 || this.preferQueryNext)) return query;
    return writes[0] ?? query;
  }

  private startScheduled(entry: ScheduledEmbeddingRequest): void {
    this.removeScheduled(entry);
    entry.state = "sent";
    if (entry.kind === "write" && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    this.preferQueryNext = entry.kind === "write";
    void entry.run().then(
      value => this.settleScheduled(entry, undefined, value),
      error => this.settleScheduled(entry, error instanceof Error ? error : new Error(String(error))),
    );
  }

  private settleScheduled(entry: ScheduledEmbeddingRequest, error?: Error, value?: unknown): void {
    if (entry.state === "done") return;
    entry.state = "done";
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    if (entry.queryObservationId) this.queryDeadlines.delete(entry.queryObservationId);
    if (error) entry.reject(error);
    else entry.resolve(value);
    this.dispatchNext();
  }

  private expireScheduledQuery(entry: ScheduledEmbeddingRequest): void {
    if (entry.state === "done") return;
    const error = new EmbedQueryError(
      entry.state === "sent" ? "send_timeout" : "wait_timeout",
      "Embedding query exceeded its 650ms absolute deadline",
    );
    if (entry.state === "sent") {
      const pending = this.findPendingQuery(entry.queryObservationId);
      if (pending) {
        pending.abandoned = true;
        pending.reject(error);
      }
    } else {
      this.removeScheduled(entry);
    }
    this.settleScheduled(entry, error);
  }

  private removeScheduled(entry: ScheduledEmbeddingRequest): void {
    const index = this.dispatchQueue.indexOf(entry);
    if (index >= 0) this.dispatchQueue.splice(index, 1);
  }

  private canQueryWait(queryId?: string): boolean {
    if (this.dispatchQueue.some(entry => entry.kind === "write" && entry.state === "queued")) return false;
    const holder = this.currentHolder();
    if (!holder || holder.category !== "query" || holder.abandoned) return false;
    const remaining = Math.max(0, EmbeddingServiceImpl.QUERY_SERVICE_ESTIMATE_MS - holder.elapsedMs);
    const ahead = this.queryWaitingCount() * EmbeddingServiceImpl.QUERY_SERVICE_ESTIMATE_MS;
    const required = remaining + ahead + EmbeddingServiceImpl.QUERY_SERVICE_ESTIMATE_MS
      + EmbeddingServiceImpl.QUERY_SCHEDULING_MARGIN_MS;
    const deadlineRemaining = queryId
      ? (this.queryDeadlines.get(queryId) ?? this.now() + EmbeddingServiceImpl.QUERY_DEADLINE_MS) - this.now()
      : EmbeddingServiceImpl.QUERY_DEADLINE_MS;
    return required <= deadlineRemaining;
  }

  private canDispatchQuery(entry: ScheduledEmbeddingRequest, now: number): boolean {
    return now + EmbeddingServiceImpl.QUERY_SERVICE_ESTIMATE_MS
      + EmbeddingServiceImpl.QUERY_SCHEDULING_MARGIN_MS < (entry.deadlineAt ?? 0);
  }

  private queryWaitingCount(): number {
    return this.dispatchQueue.filter(entry => entry.kind === "query" && entry.state === "queued").length;
  }

  private inFlightCount(): number {
    return this.pendingRequests.size + this.pendingBatchRequests.size;
  }

  private batchTokenBudget(): number {
    return EmbeddingServiceImpl.testBatchTokenBudgetOverride ?? resolveBatchTokenBudget();
  }

  private withQueryObservation(text: string, opts?: EmbedCallOptions): EmbedCallOptions | undefined {
    if (opts?.requestKind !== "query" || opts.queryObservationId) return opts;
    const languageBucket = queryLanguageBucket(text);
    const lengthBucket = queryLengthBucket(text.length);
    const queryObservationId = this.queryObservability?.beginQuery({
      source: "search_memory", lengthBucket, languageBucket,
    }) ?? `${this.observationInstanceId}:query:${randomUUID()}`;
    if (this.queryWaitEnabled) {
      this.queryDeadlines.set(queryObservationId, this.now() + EmbeddingServiceImpl.QUERY_DEADLINE_MS);
    }
    return { ...opts, queryObservationId };
  }

  private observeQueryHolder(opts?: EmbedCallOptions): EmbeddingQueryHolderObservation | null {
    if (opts?.requestKind !== "query") return null;
    const holder = this.currentHolder();
    if (holder && opts.queryObservationId) this.queryObservability?.recordHolder(opts.queryObservationId, holder);
    return holder;
  }

  private currentHolder(): EmbeddingQueryHolderObservation | null {
    const single = this.pendingRequests.values().next().value as PendingRequest | undefined;
    const batch = this.pendingBatchRequests.values().next().value as PendingBatchRequest | undefined;
    const pending = single ?? batch;
    if (!pending) return null;
    const writePriorities = this.dispatchQueue
      .filter(entry => entry.kind === "write" && entry.state === "queued")
      .map(entry => entry.priority)
      .concat(this.slotWaiters.map(waiter => waiter.priority));
    const highestPriority = writePriorities.length > 0 ? Math.min(...writePriorities) : undefined;
    return {
      key: pending.holderKey,
      category: single?.queryObservationId ? "query" : single ? "live_single" : "live_batch",
      elapsedMs: Math.max(0, this.now() - pending.monotonicStartedAt),
      abandoned: pending.abandoned === true,
      writeQueueDepth: writePriorities.length,
      writePriorityBucket: highestPriority === undefined ? "none" : highestPriority === 0 ? "high" : highestPriority === 1 ? "normal" : "low",
    };
  }

  private holderKey(id: number): string {
    return `${this.observationInstanceId}:${this.workerGeneration}:${id}`;
  }

  private findPendingQuery(queryId?: string): PendingRequest | undefined {
    if (!queryId) return undefined;
    return Array.from(this.pendingRequests.values()).find(pending => pending.queryObservationId === queryId);
  }

  private recordQueryFailure(opts: EmbedCallOptions | undefined, error: unknown): void {
    if (!opts?.queryObservationId) return;
    let reason: EmbeddingQueryFailureReason = "unknown";
    if (error instanceof EmbedQueryError) reason = error.reason;
    else if (error instanceof EmbedBackpressureError || error instanceof EmbedSlotTimeoutError) reason = "queue_full";
    else if (error instanceof EmbedTimeoutError) reason = "send_timeout";
    else if (error instanceof EmbedTransientError) reason = "model_ipc";
    this.queryObservability?.recordTerminal(opts.queryObservationId, reason);
    this.queryDeadlines.delete(opts.queryObservationId);
  }

  private rejectDispatchQueue(error: Error): void {
    for (const entry of [...this.dispatchQueue]) {
      this.removeScheduled(entry);
      this.settleScheduled(entry, error);
    }
    this.preferQueryNext = false;
  }

  /** batch 超时预算计算（从 embedBatch 拆出压函数行数） */
  private batchTimeoutBudgetMs(texts: string[]): number {
    return EmbeddingServiceImpl.testTimeoutOverride ?? Math.min(
      Math.max(texts.length * EmbeddingServiceImpl.BATCH_TIMEOUT_PER_TEXT_MS, EmbeddingServiceImpl.BATCH_TIMEOUT_FLOOR_MS),
      120_000,
    );
  }

  /** 返回 worker 加载的模型元信息 */
  async getMeta(): Promise<EmbedModelMeta> {
    if (this.disposed) throw new Error("EmbeddingService has been disposed");
    await this.waitForReady();
    if (!this.cachedMeta) {
      throw new Error("Embedding worker ready but meta missing (worker protocol mismatch)");
    }
    return this.cachedMeta;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.queryDeadlines.clear();
    this.queryObservability?.dispose?.();
    // 停看门狗（unref 已保证不阻退出，显式清更干净）
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.pendingRequests.forEach(({ reject }) =>
      reject(new EmbedTransientError("EmbeddingService disposed")),
    );
    this.pendingRequests.clear();
    this.pendingBatchRequests.forEach(({ reject }) =>
      reject(new EmbedTransientError("EmbeddingService disposed")),
    );
    this.pendingBatchRequests.clear();
    // dispose 放行全部槽位 waiter——挂起的 sync 循环恢复后由 embed 的 disposed 检查拦截
    this.drainSlotWaiters();
    this.workerGeneration++;
    this.worker.removeAllListeners();
    this.worker.kill("SIGKILL");
  }
}
