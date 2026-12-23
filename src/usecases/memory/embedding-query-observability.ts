/** 文本嵌入降级的结构化原因；调用方不得靠错误文案反推类别。 */
export type EmbeddingQueryFailureReason =
  | "queue_full"
  | "wait_timeout"
  | "send_timeout"
  | "not_ready"
  | "generation_changed"
  | "model_ipc"
  | "unknown_holder"
  | "unknown";

export type EmbeddingQueryTerminal = "ok" | EmbeddingQueryFailureReason;
export type EmbeddingQueryHolderCategory = "query" | "live_single" | "live_batch" | "unknown";
export type EmbeddingQueryAlertGroup = "capacity" | "fault";

export interface EmbeddingQueryObservationStart {
  readonly source: "search_memory";
  readonly lengthBucket: "xs" | "s" | "m" | "l";
  readonly languageBucket: "cjk" | "latin" | "mixed" | "other";
}

export interface EmbeddingQueryHolderObservation {
  readonly key: string;
  readonly category: EmbeddingQueryHolderCategory;
  readonly elapsedMs: number;
  readonly abandoned: boolean;
  readonly writeQueueDepth: number;
  readonly writePriorityBucket: "high" | "normal" | "low" | "none";
}

export interface EmbeddingQueryRecord extends EmbeddingQueryObservationStart {
  readonly queryId: string;
  readonly enteredAt: number;
  readonly sentAt?: number;
  readonly terminalAt?: number;
  readonly terminal?: EmbeddingQueryTerminal;
  readonly holder?: EmbeddingQueryHolderObservation & { readonly remainingMs?: number };
  readonly holderCorrelation: "none" | "pending" | "closed" | "unknown";
}

export interface EmbeddingQueryAlert {
  readonly id: string;
  readonly family: "embedding_query_degraded";
  readonly reasonGroup: EmbeddingQueryAlertGroup;
  readonly lane: "live";
  readonly hour: string;
  readonly count: number;
  readonly observation: string;
}

export type EmbeddingQueryAlertSink = (alert: EmbeddingQueryAlert) => Promise<void>;

export interface EmbeddingQueryObservationSnapshot {
  readonly entered: number;
  readonly completed: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly failedByReason: Readonly<Partial<Record<EmbeddingQueryFailureReason, number>>>;
  readonly correlationClosed: number;
  readonly correlationUnknown: number;
  readonly dropped: number;
  readonly alertDropped: number;
  readonly alertWriteFailures: number;
  readonly alertWriteDurationsMs: readonly number[];
  readonly alertTimerLagMs: readonly number[];
  readonly collectionRetired: boolean;
  readonly records: readonly EmbeddingQueryRecord[];
}

/** 内存观测端口；实现不得持久化文本、向量、内容 hash 或会话标识。 */
export interface EmbeddingQueryObservability {
  beginQuery(start: EmbeddingQueryObservationStart): string;
  recordHolder(queryId: string, holder: EmbeddingQueryHolderObservation): void;
  recordSent(queryId: string, sentAt?: number): void;
  recordHolderSettled(holderKey: string, settledAt?: number): void;
  recordTerminal(queryId: string, terminal: EmbeddingQueryTerminal, terminalAt?: number): void;
  recordEmbedFailed(reason: EmbeddingQueryFailureReason, options?: { circuitOpen?: boolean }): void;
  setAlertSink?(sink: EmbeddingQueryAlertSink): void;
  snapshot?(): EmbeddingQueryObservationSnapshot;
  dispose?(): void;
}
