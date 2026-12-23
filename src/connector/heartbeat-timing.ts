/** 15 秒一跳时，每 20 跳输出一对 send/ack：正常期约 576 行/天。 */
export const HEARTBEAT_LOG_SAMPLE_EVERY = 20;

export function isHeartbeatLogSample(heartbeatCount: number): boolean {
  return heartbeatCount > 0 && heartbeatCount % HEARTBEAT_LOG_SAMPLE_EVERY === 0;
}

export interface HeartbeatObservationState {
  lastHeartbeatSeq: number | null;
  lastHeartbeatSentAt: number | null;
  lastHeartbeatAckSeq: number | null;
  lastAckAt: number;
  lastHeartbeatRttMs: number | null;
}

export function heartbeatObservation(state: HeartbeatObservationState) {
  return {
    lastHeartbeatSeq: state.lastHeartbeatSeq,
    lastHeartbeatSentAt: state.lastHeartbeatSentAt === null ? null : new Date(state.lastHeartbeatSentAt).toISOString(),
    lastHeartbeatAckSeq: state.lastHeartbeatAckSeq,
    lastAckAt: new Date(state.lastAckAt).toISOString(),
    lastHeartbeatRttMs: state.lastHeartbeatRttMs,
  };
}

export interface HeartbeatTickDrift {
  expectedIntervalMs: number;
  actualIntervalMs: number;
}

/** 超过两个心跳周期才记漂移：正常调度抖动不该淹没真正的睡眠/冻结信号。 */
export function detectHeartbeatTickDrift(
  expectedIntervalMs: number,
  previousTickAt: number,
  now: number,
): HeartbeatTickDrift | null {
  const actualIntervalMs = now - previousTickAt;
  if (actualIntervalMs <= expectedIntervalMs * 2) return null;
  return { expectedIntervalMs, actualIntervalMs };
}
