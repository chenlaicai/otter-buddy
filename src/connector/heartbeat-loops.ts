/**
 * 心跳双循环接线（发送 + ack 判死）与 ack 落账——从入口 main.ts 抽出以便独立测试：
 * 采样配对、ack 门控、tick 漂移与 ack 超时的末态富上下文是本模块的行为契约
 * （观测口径：失效形态是断线当天才发现日志是错的，必须测试托底）。
 * 发送帧的序列号、协议版本与 socket 生命周期由调用方经 deps 注入——本模块不碰 WebSocket。
 */
import { CONNECTOR_HEARTBEAT_INTERVAL_MS } from "@entities/execution/connector-protocol";
import { detectHeartbeatTickDrift, heartbeatObservation, isHeartbeatLogSample } from "./heartbeat-timing";

/** ack 判死：3 个心跳间隔无 heartbeat.ack 主动断开重连（不等 TCP 超时） */
export const HEARTBEAT_ACK_TIMEOUT_MS = CONNECTOR_HEARTBEAT_INTERVAL_MS * 3;

/** 单次连接的心跳观测状态（连接收尾时由调用方清空 heartbeatSends） */
export interface HeartbeatLoopState {
  sessionId: string | null;
  lastAckAt: number;
  lastHeartbeatTickAt: number | null;
  heartbeatSends: Map<number, { sentAt: number; sample: boolean }>;
  heartbeatCount: number;
  lastHeartbeatSeq: number | null;
  lastHeartbeatSentAt: number | null;
  lastHeartbeatRttMs: number | null;
  lastHeartbeatAckSeq: number | null;
}

export interface HeartbeatLoopDeps {
  log: (message: string, meta?: Record<string, unknown>) => void;
  /** 取下一个 wire 序号（全局序号被 action 等帧共享，故采样按 heartbeatCount 独立计数） */
  nextSeq: () => number;
  /** 发送心跳帧（协议版本由调用方按会话协商结果盖章） */
  send: (seq: number, sessionId: string) => void;
  /** 当前连接是否可发送（ws OPEN） */
  canSend: () => boolean;
  /** ack 判死后断开连接（触发外层重连循环） */
  terminate: () => void;
  /** 时钟注入点（测试用；缺省 Date.now） */
  now?: () => number;
}

export interface HeartbeatLoopHandles {
  heartbeat: NodeJS.Timeout;
  ackWatch: NodeJS.Timeout;
}

export function startHeartbeatLoops(state: HeartbeatLoopState, deps: HeartbeatLoopDeps): HeartbeatLoopHandles {
  const now = deps.now ?? Date.now;
  state.lastHeartbeatTickAt = now();
  const heartbeat = setInterval(() => {
    const tickAt = now();
    const drift = state.lastHeartbeatTickAt === null
      ? null
      : detectHeartbeatTickDrift(CONNECTOR_HEARTBEAT_INTERVAL_MS, state.lastHeartbeatTickAt, tickAt);
    if (drift) {
      deps.log("heartbeat tick drift", { level: "warn", sessionId: state.sessionId, ...drift, ...heartbeatObservation(state) });
    }
    state.lastHeartbeatTickAt = tickAt;
    if (deps.canSend() && state.sessionId) {
      const seq = deps.nextSeq();
      state.heartbeatCount += 1;
      const sample = isHeartbeatLogSample(state.heartbeatCount);
      state.heartbeatSends.set(seq, { sentAt: tickAt, sample });
      state.lastHeartbeatSeq = seq;
      state.lastHeartbeatSentAt = tickAt;
      deps.send(seq, state.sessionId);
      if (sample) {
        deps.log("heartbeat sent", { level: "debug", seq, sid: state.sessionId, sentAt: new Date(tickAt).toISOString() });
      }
    }
  }, CONNECTOR_HEARTBEAT_INTERVAL_MS);
  const ackWatch = setInterval(() => {
    const lastAckAgoMs = now() - state.lastAckAt;
    if (lastAckAgoMs > HEARTBEAT_ACK_TIMEOUT_MS) {
      deps.log("heartbeat ack timeout, reconnecting", {
        level: "warn",
        sessionId: state.sessionId,
        lastAckAgoMs,
        ...heartbeatObservation(state),
      });
      deps.terminate();
    }
  }, CONNECTOR_HEARTBEAT_INTERVAL_MS);
  return { heartbeat, ackWatch };
}

/** heartbeat.ack 落账：每条 ack 都更新末态（采样与否），仅采样跳写 debug 日志 */
export function handleHeartbeatAck(
  state: HeartbeatLoopState,
  ackSeq: number,
  deps: { log: (message: string, meta?: Record<string, unknown>) => void; now?: () => number },
): void {
  const now = deps.now ?? Date.now;
  const ackAt = now();
  const heartbeat = state.heartbeatSends.get(ackSeq);
  state.heartbeatSends.delete(ackSeq);
  state.lastAckAt = ackAt;
  state.lastHeartbeatAckSeq = ackSeq;
  state.lastHeartbeatRttMs = heartbeat === undefined ? null : ackAt - heartbeat.sentAt;
  if (heartbeat?.sample) {
    deps.log("heartbeat ack received", {
      level: "debug",
      seq: ackSeq,
      sid: state.sessionId,
      rttMs: state.lastHeartbeatRttMs,
    });
  }
}
