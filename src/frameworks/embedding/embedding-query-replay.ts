import type { EmbeddingQueryObservationSnapshot } from "@usecases/memory/embedding-query-observability";

export interface QueryWaitReplayOptions {
  readonly deadlineMs: number;
  readonly serviceMs: number;
  readonly schedulingMarginMs: number;
  /** 独立到达 oracle 给出的队前成本；不按观测输出反推。 */
  readonly queueAheadMs?: (queryId: string) => number;
}

export interface QueryWaitReplayResult {
  readonly entered: number;
  readonly recoverable: number;
  readonly unrecoverable: number;
  readonly unknown: number;
  readonly lowerBound: number;
  readonly upperBound: number;
}

/** 离线反事实：holder 真剩余只用于事后估计，永不反哺在线准入。 */
export function replayEmbeddingQueryWait(
  snapshot: EmbeddingQueryObservationSnapshot,
  options: QueryWaitReplayOptions,
): QueryWaitReplayResult {
  let recoverable = 0;
  let unrecoverable = 0;
  let unknown = snapshot.entered - snapshot.records.length;
  for (const record of snapshot.records) {
    const remainingMs = record.holder?.remainingMs;
    if (remainingMs === undefined) {
      unknown++;
      continue;
    }
    const totalMs = remainingMs + (options.queueAheadMs?.(record.queryId) ?? 0)
      + options.serviceMs + options.schedulingMarginMs;
    if (totalMs <= options.deadlineMs) recoverable++;
    else unrecoverable++;
  }
  return {
    entered: snapshot.entered,
    recoverable,
    unrecoverable,
    unknown,
    lowerBound: snapshot.entered === 0 ? 0 : recoverable / snapshot.entered,
    upperBound: snapshot.entered === 0 ? 0 : (recoverable + unknown) / snapshot.entered,
  };
}
