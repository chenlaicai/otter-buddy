/** Embedding 模型元信息（版本锚用） */
import type { EmbeddingQueryFailureReason, EmbeddingQueryObservability } from "./embedding-query-observability";

export interface EmbedModelMeta {
  /** 模型标识，如 "Xenova/bge-m3" */
  modelId: string;
  /** 模型 revision。当前实现恒为 "unknown"（worker 未上报真实 revision，）。
   *  后果：本地 models/ 目录整目录替换时 modelId/dim 可能都不变，锚检测不到；将来实现真实 rev
   *  （本地 mtime 或 HF revision）时需一次性重写存量基线，否则必然 mismatch。 */
  modelRev: string;
  /** 向量维度（从实际加载的模型输出形状数组最后一维读取，不硬编码） */
  dim: number;
}

/**
 * embed 超时错误（慢 ≠ 死）。
 * retry worker 见此错误不计入 maxAttempts——超时是「这批太慢」，
 * 不是「这条坏了」，不该 3 次就 dead-letter 埋掉。
 */
export class EmbedTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbedTimeoutError";
  }
}

/**
 * 背压错误——lane 占用（in-flight 满且调用方未要求排队）。
 * retry worker 见此错误不计入 maxAttempts：这是「现在忙」，不是「这条坏了」，
 * 任务保持 pending 按退避下次再来。
 */
export class EmbedBackpressureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbedBackpressureError";
  }
}

/**
 * 瞬态错误——worker 重建/崩溃/熔断期间 rejectAllPending 用的类型。
 * 埋单链防护：claim 即 attempts+1，超时循环会把 attempts 撑到 ≥3；
 * 若 worker 重启的 reject 走普通 Error → markTaskAttemptFailed → 成批 dead-letter。
 * 瞬态错误与超时/背压同待遇：不计 attempts，任务保持 pending 重来。
 */
export class EmbedTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbedTransientError";
  }
}

/**
 * 槽位等待超时错误——waitSlot 排队超过 waitTimeoutMs 上界。
 * 继承 EmbedTransientError（retry worker 对其不计 attempts，任务留 pending 重来）——
 * 「前面排满了」是系统忙不是任务坏，与 worker 重建/背压同待遇。
 * 修复背景：2026-11-09 生产实锤——doc 洪峰把 ~2000 条 bulk waiter 堆进
 * slotWaiters，retry worker 首条 embed 挂在队尾无限等待，tick 永久挂起、
 * 旧任务 0 出队。所有后台等待必须有界（根治验收不变量 ①活性）。
 */
export class EmbedSlotTimeoutError extends EmbedTransientError {
  constructor(message: string) {
    super(message);
    this.name = "EmbedSlotTimeoutError";
  }
}

/** 查询候位的机器可读降级原因；文本只用于日志，分类以 reason 为准。 */
export class EmbedQueryError extends Error {
  constructor(
    readonly reason: EmbeddingQueryFailureReason,
    message: string,
  ) {
    super(message);
    this.name = "EmbedQueryError";
  }
}

/**
 * embed 调用选项。
 *
 * 核心不变量（根治 后写 lane 活锁）：**超时 ≠ 取消**。
 * - 超时只是「调用者不再等待」（reject 调用方 promise），请求条目保留到 worker 响应为止，
 *   期间槽位不释放——准入门控量测的是 worker 真实占用，不是调用方耐心。
 * - worker 晚到的结果不丢弃：若提供 salvage 回调则交给调用方持久化（如 storeEmbedding）。
 */
export interface EmbedCallOptions {
  /** 检索文本查询的内部标记；只有它能进入可选短候位。 */
  requestKind?: "query";
  /** 调用方生成的脱敏观测关联 id，不携带查询内容。 */
  queryObservationId?: string;
  /** 查询方声明可短候位；服务仍须由独立启动开关授权。 */
  queryWait?: boolean;
  /**
   * 槽满时挂起排队而非 reject（写路径软限流用）。
   * 默认 false：查询路径必须 fail-fast 走 FTS5 降级，不该排队。
   */
  waitSlot?: boolean;
  /**
   * 槽位排队优先级（0=live 消息 1=默认 2=bulk 重算，数值小先属）。
   * 仅 waitSlot 挂起时生效：积压泄洪期间 live 消息可插队，入库延迟从
   * retry tick 周期降到单批时长。默认 1。
   */
  priority?: number;
  /**
   * waitSlot 排队等待上界（ms）。超时 reject EmbedSlotTimeoutError
   * 并从等待队列摘除。不传则用 service 层默认（60s）——所有等待必须有界，
   * 不允许无限挂起（生产实锤：无限等待的 waiter 把 retry tick 永久挂死）。
   * 仅 waitSlot=true 时生效；不排队（槽空闲直接入）时无作用。
   */
  waitTimeoutMs?: number;
  /** 调用方超时放弃后，worker 晚到结果的持久化回调。service 包裹吞错（异步 fire-and-forget） */
  salvage?: (embedding: Float32Array) => void;
}

/** embedBatch 调用选项（语义同 EmbedCallOptions）。
 * salvage 收「整批对齐」语义修正为携带 startIndex——
 *  分片闸门把巨批拆成子批后，子批晚到结果只携带该子批向量，startIndex 告知
 *  这批向量对应整批的第几条起（非分批路径不传 = 0）。调用方必须按 startIndex
 *  对位写入（见 store-memory fireAndForgetEmbedBatch），否则分片场景错位污染。 */
export interface EmbedBatchCallOptions {
  waitSlot?: boolean;
  /** 同 EmbedCallOptions.priority（槽位排队优先级） */
  priority?: number;
  /** 同 EmbedCallOptions.waitTimeoutMs（waitSlot 等待上界） */
  waitTimeoutMs?: number;
  salvage?: (embeddings: Float32Array[], startIndex?: number) => void;
}

export type EmbeddingLaneName = "query" | "live" | "backfill";
export type EmbeddingLaneState = "spawning" | "ready" | "busy" | "unready" | "dead";

export interface EmbeddingLatencyStats {
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
  readonly samples: number;
}

/** 单 lane 可观测快照；时间戳均为 epoch ms，吞吐为最近样本的 EWMA。 */
export interface EmbeddingServiceStats {
  readonly lane: EmbeddingLaneName;
  readonly state: EmbeddingLaneState;
  readonly inFlight: number;
  readonly pendingWaiters: number;
  readonly attempts: number;
  readonly lastProgressAt: number | null;
  readonly unreadySince: number | null;
  readonly circuitBroken: boolean;
  readonly tokensPerSec: number;
  readonly meanTokensPerText: number;
  readonly perTextLatencyMs: EmbeddingLatencyStats;
}

export interface EmbeddingQueueStats {
  readonly pending: number;
  readonly oldestAgeSeconds: number | null;
  readonly ageP50Seconds: number | null;
  readonly ageP95Seconds: number | null;
  readonly etaSeconds: number | null;
  readonly byPriority: Record<number, number>;
}

export interface EmbeddingHealthSnapshot {
  readonly lanes: Partial<Record<EmbeddingLaneName, EmbeddingServiceStats>>;
  readonly queue: EmbeddingQueueStats | null;
  readonly alerts: string[];
}

export interface EmbeddingLaneFailure {
  readonly lane: EmbeddingLaneName;
  readonly reason: string;
  readonly attempts: number;
}

/** Embedding 网关接口（由 frameworks/embedding/ 实现） */
export interface EmbeddingGateway {
  /** 模型是否已就绪可用来生成 embedding */
  readonly available: boolean;
  /** 可选查询观测端口；mock 与禁用服务可不提供。 */
  readonly queryObservability?: EmbeddingQueryObservability;
  embed(text: string, opts?: EmbedCallOptions): Promise<Float32Array>;
  /**
   * RAM 侧在飞/等待深度快照（可观测性）。
   * 可选——mock 实现可不提供，消费方 typeof 守卫。
   * 同时退役 acquireSlot：waitSlot 已内嵌 embed/embedBatch，
   * 独立槽位获取接口无调用方（遗留死接口，双账本时代的残留）。
   */
  readonly stats?: EmbeddingServiceStats;
  /** 熔断是进程内事件，装配层注入 RHI 仓库后落 severity:high；未注入时 health 仍可见。 */
  setHealingReporter?(reporter: (failure: EmbeddingLaneFailure) => void): void;
  /**
   * 批量 embed——一次调用处理多条文本，
   * 实现方内部走 batch 推理（吞吐远高于逐条 embed）。
   * 可选——mock 实现可不提供，调用方用 typeof === "function" 守卫。
   */
  embedBatch?(texts: string[], opts?: EmbedBatchCallOptions): Promise<Float32Array[]>;
  /**
   * 返回当前 worker 加载的模型元信息。
   * 可选——避免破坏现有 mock 实现。bootstrap 校验时通过 typeof === "function" 守卫。
   * worker ready 后才可用，内部会 waitForReady。
   */
  getMeta?(): Promise<EmbedModelMeta>;
}
