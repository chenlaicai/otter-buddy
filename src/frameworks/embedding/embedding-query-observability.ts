import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import type { Logger } from "@usecases/ports/logger";
import type {
  EmbeddingQueryAlert,
  EmbeddingQueryAlertGroup,
  EmbeddingQueryAlertSink,
  EmbeddingQueryFailureReason,
  EmbeddingQueryHolderObservation,
  EmbeddingQueryObservability,
  EmbeddingQueryObservationSnapshot,
  EmbeddingQueryObservationStart,
  EmbeddingQueryRecord,
  EmbeddingQueryTerminal,
} from "@usecases/memory/embedding-query-observability";

const RECORD_CAPACITY = 256;
const FLUSH_DELAY_MS = 250;
const RETRY_DELAY_MS = 1_000;
const CAPACITY_THRESHOLD = 3;
const COLLECTION_WINDOW_MS = 15 * 60 * 1_000;
const TERMINAL_LEDGER_SLACK = 16;

type MutableQueryRecord = {
  -readonly [K in keyof EmbeddingQueryRecord]: EmbeddingQueryRecord[K];
} & {
  holder?: EmbeddingQueryHolderObservation & { remainingMs?: number };
  holderObservedAt?: number;
  sentAt?: number;
  terminalAt?: number;
  terminal?: EmbeddingQueryTerminal;
  holderCorrelation: "none" | "pending" | "closed" | "unknown";
};

type AlertState = {
  key: string;
  group: EmbeddingQueryAlertGroup;
  hour: string;
  count: number;
  alert?: EmbeddingQueryAlert;
  pending: boolean;
  writing: boolean;
  attempts: number;
  persisted: boolean;
};

export interface EmbeddingQueryObservabilityOptions {
  now?: () => number;
  wallNow?: () => Date;
  idFactory?: () => string;
  recordCapacity?: number;
  collectionWindowMs?: number;
}

/** 定容逐次观测与有界提醒；查询调用栈只接触内存，台账由单时器写出。 */
export class EmbeddingQueryObservabilityImpl implements EmbeddingQueryObservability {
  private readonly records = new Map<string, MutableQueryRecord>();
  /** 独立终态账：明细驱逐不能抹掉 caller 已结算的事实。 */
  private readonly terminalLedger = new Map<string, EmbeddingQueryTerminal | undefined>();
  private readonly alerts = new Map<string, AlertState>();
  private readonly now: () => number;
  private readonly wallNow: () => Date;
  private readonly idFactory: () => string;
  private readonly recordCapacity: number;
  private readonly collectionDeadlineAt: number;
  private collectionRetired = false;
  private readonly instanceId = randomUUID();
  private sequence = 0;
  private entered = 0;
  private completed = 0;
  private succeeded = 0;
  private failed = 0;
  private readonly failedByReason: Partial<Record<EmbeddingQueryFailureReason, number>> = {};
  private correlationClosed = 0;
  private correlationUnknown = 0;
  private dropped = 0;
  private alertDropped = 0;
  private alertWriteFailures = 0;
  private readonly alertWriteDurationsMs: number[] = [];
  private readonly alertTimerLagMs: number[] = [];
  private alertSink: EmbeddingQueryAlertSink | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushExpectedAt = 0;
  private disposed = false;

  constructor(
    private readonly logger: Logger,
    options: EmbeddingQueryObservabilityOptions = {},
  ) {
    this.now = options.now ?? (() => performance.now());
    this.wallNow = options.wallNow ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.recordCapacity = options.recordCapacity ?? RECORD_CAPACITY;
    this.collectionDeadlineAt = this.now() + (options.collectionWindowMs ?? COLLECTION_WINDOW_MS);
  }

  beginQuery(start: EmbeddingQueryObservationStart): string {
    const queryId = `${this.instanceId}:${++this.sequence}`;
    this.entered++;
    this.terminalLedger.set(queryId, undefined);
    this.pruneTerminalLedger();
    if (this.retireIfExpired()) return queryId;
    const record: MutableQueryRecord = {
      ...start,
      queryId,
      enteredAt: this.now(),
      holderCorrelation: "none",
    };
    this.records.set(queryId, record);
    while (this.records.size > this.recordCapacity) {
      const oldest = this.records.keys().next().value as string | undefined;
      if (!oldest) break;
      this.records.delete(oldest);
      this.dropped++;
    }
    return queryId;
  }

  recordHolder(queryId: string, holder: EmbeddingQueryHolderObservation): void {
    if (this.retireIfExpired()) return;
    const record = this.records.get(queryId);
    if (!record || record.holder) return;
    record.holder = { ...holder };
    record.holderObservedAt = this.now();
    record.holderCorrelation = "pending";
  }

  recordSent(queryId: string, sentAt = this.now()): void {
    if (this.retireIfExpired()) return;
    const record = this.records.get(queryId);
    if (record && record.sentAt === undefined) record.sentAt = sentAt;
  }

  recordHolderSettled(holderKey: string, settledAt = this.now()): void {
    if (this.retireIfExpired()) return;
    for (const record of this.records.values()) {
      if (record.holder?.key !== holderKey || record.holder.remainingMs !== undefined) continue;
      const wasPending = record.holderCorrelation === "pending";
      record.holder.remainingMs = Math.max(0, settledAt - (record.holderObservedAt ?? record.enteredAt));
      record.holderCorrelation = "closed";
      this.correlationClosed++;
      if (record.terminal && wasPending) {
        // 终态先到时已保守计 unknown，真实 holder 终态补齐后改回已闭合。
        this.correlationUnknown = Math.max(0, this.correlationUnknown - 1);
      }
    }
  }

  recordTerminal(queryId: string, terminal: EmbeddingQueryTerminal, terminalAt = this.now()): void {
    if (!this.terminalLedger.has(queryId) || this.terminalLedger.get(queryId) !== undefined) return;
    this.terminalLedger.set(queryId, terminal);
    const record = this.records.get(queryId);
    this.completed++;
    if (terminal === "ok") this.succeeded++;
    else this.failed++;
    if (record) {
      record.terminal = terminal;
      record.terminalAt = terminalAt;
      if (record.holderCorrelation === "pending") this.correlationUnknown++;
    }
    this.pruneTerminalLedger();
  }

  recordEmbedFailed(reason: EmbeddingQueryFailureReason, options: { circuitOpen?: boolean } = {}): void {
    this.failedByReason[reason] = (this.failedByReason[reason] ?? 0) + 1;
    const group = this.reasonGroup(reason);
    this.logger.warn("embedding_query_degraded", this.withoutTrace({
      action: "embedding_query_degraded",
      family: "embedding_query_degraded",
      vecState: "embed_failed",
      reason,
      reasonGroup: group,
      rawCount: this.failedByReason[reason] ?? 0,
      dropped: this.dropped,
      alertDropped: this.alertDropped,
    }));
    if (options.circuitOpen || this.disposed) return;
    const hour = this.wallNow().toISOString().slice(0, 13);
    const state = this.alertState(group, hour);
    if (!state) return;
    state.count++;
    const threshold = group === "capacity" ? CAPACITY_THRESHOLD : 1;
    if (state.count < threshold || state.alert || state.persisted) return;
    state.alert = {
      id: this.idFactory(),
      family: "embedding_query_degraded",
      reasonGroup: group,
      lane: "live",
      hour,
      count: state.count,
      observation: "query_observability.snapshot + embedding_query_degraded logs",
    };
    state.pending = Boolean(this.alertSink);
    state.persisted = !this.alertSink;
    this.logger.warn("embedding_query_alert", this.withoutTrace({
      action: "embedding_query_alert",
      severity: "medium",
      family: state.alert.family,
      vecState: "embed_failed",
      reasonGroup: state.alert.reasonGroup,
      lane: state.alert.lane,
      hour: state.alert.hour,
      count: state.alert.count,
      observation: state.alert.observation,
    }));
    this.scheduleFlush(FLUSH_DELAY_MS);
  }

  setAlertSink(sink: EmbeddingQueryAlertSink): void {
    this.alertSink = sink;
    if (Array.from(this.alerts.values()).some(state => state.pending && !state.writing)) {
      this.scheduleFlush(FLUSH_DELAY_MS);
    }
  }

  snapshot(): EmbeddingQueryObservationSnapshot {
    this.retireIfExpired();
    return {
      entered: this.entered,
      completed: this.completed,
      succeeded: this.succeeded,
      failed: this.failed,
      failedByReason: { ...this.failedByReason },
      correlationClosed: this.correlationClosed,
      correlationUnknown: this.correlationUnknown,
      dropped: this.dropped,
      alertDropped: this.alertDropped,
      alertWriteFailures: this.alertWriteFailures,
      alertWriteDurationsMs: [...this.alertWriteDurationsMs],
      alertTimerLagMs: [...this.alertTimerLagMs],
      collectionRetired: this.collectionRetired,
      records: Array.from(this.records.values(), record => ({
        ...record,
        holder: record.holder ? { ...record.holder } : undefined,
      })),
    };
  }

  dispose(): void {
    this.disposed = true;
    this.retireCollection();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    // Why: 关停不做同步 flush，避免在关闭栈放大 SQLite 阻塞；告警不是耐久计数。
    for (const state of this.alerts.values()) {
      if (!state.writing) state.pending = false;
    }
  }

  /** PinoLogger 的显式字段优先于 trace 富化；undefined 在 JSON sink 中省略。 */
  private withoutTrace<T extends Record<string, unknown>>(context: T): T {
    return { ...context, traceId: undefined, messageId: undefined };
  }

  private reasonGroup(reason: EmbeddingQueryFailureReason): EmbeddingQueryAlertGroup {
    return reason === "queue_full" || reason === "wait_timeout" || reason === "unknown_holder"
      ? "capacity"
      : "fault";
  }

  private alertState(group: EmbeddingQueryAlertGroup, hour: string): AlertState | null {
    const key = `${group}:${hour}`;
    const existing = this.alerts.get(key);
    if (existing) return existing;
    const previousHour = new Date(this.wallNow().getTime() - 3_600_000).toISOString().slice(0, 13);
    for (const [stateKey, state] of this.alerts) {
      // 槽位预留给当前/前一小时；是否达到阈值或已写 sink 不延长寿命。
      if (!state.writing && state.hour < previousHour) this.alerts.delete(stateKey);
    }
    if (this.alerts.size >= 4) {
      this.alertDropped++;
      return null;
    }
    const state: AlertState = {
      key, group, hour, count: 0, pending: false, writing: false, attempts: 0, persisted: false,
    };
    this.alerts.set(key, state);
    return state;
  }

  private pruneTerminalLedger(): void {
    const capacity = this.recordCapacity + TERMINAL_LEDGER_SLACK;
    if (this.terminalLedger.size <= capacity) return;
    for (const [queryId, terminal] of this.terminalLedger) {
      if (this.terminalLedger.size <= capacity) break;
      if (terminal !== undefined) this.terminalLedger.delete(queryId);
    }
  }

  private retireIfExpired(): boolean {
    if (!this.collectionRetired && this.now() >= this.collectionDeadlineAt) this.retireCollection();
    return this.collectionRetired;
  }

  private retireCollection(): void {
    if (this.collectionRetired) return;
    this.collectionRetired = true;
    for (const record of this.records.values()) {
      if (record.holderCorrelation === "pending") this.correlationUnknown++;
    }
    this.records.clear();
  }

  private scheduleFlush(delayMs: number): void {
    if (this.disposed || !this.alertSink || this.flushTimer) return;
    this.flushExpectedAt = this.now() + delayMs;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.alertTimerLagMs.push(Math.max(0, this.now() - this.flushExpectedAt));
      void this.flushOne();
    }, delayMs);
    this.flushTimer.unref?.();
  }

  private async flushOne(): Promise<void> {
    if (this.disposed || !this.alertSink) return;
    const state = Array.from(this.alerts.values()).find(candidate => candidate.pending && !candidate.writing);
    if (!state?.alert) return;
    state.writing = true;
    state.attempts++;
    const startedAt = this.now();
    try {
      await this.alertSink(state.alert);
      state.pending = false;
      state.persisted = true;
      state.writing = false;
      this.scheduleFlush(FLUSH_DELAY_MS);
    } catch (error) {
      state.writing = false;
      this.alertWriteFailures++;
      this.logger.warn("embedding_query_alert_write_failed", this.withoutTrace({
        action: "embedding_query_alert_write_failed",
        family: state.alert.family,
        reasonGroup: state.group,
        hour: state.hour,
        attempts: state.attempts,
        error: error instanceof Error ? error.message : String(error),
      }));
      if (state.attempts >= 2) {
        state.pending = false;
        this.alertDropped++;
      }
      this.scheduleFlush(state.attempts === 1 ? RETRY_DELAY_MS : FLUSH_DELAY_MS);
    } finally {
      this.alertWriteDurationsMs.push(Math.max(0, this.now() - startedAt));
    }
  }
}
