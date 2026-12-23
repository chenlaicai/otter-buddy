import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECTOR_HEARTBEAT_INTERVAL_MS } from "@entities/execution/connector-protocol";
import {
  HEARTBEAT_ACK_TIMEOUT_MS,
  handleHeartbeatAck,
  startHeartbeatLoops,
  type HeartbeatLoopDeps,
  type HeartbeatLoopHandles,
  type HeartbeatLoopState,
} from "../../src/connector/heartbeat-loops";

/** 接线行为测试（#2193 观测口径的兑现处）：采样配对、ack 门控、drift/timeout 富上下文。
 *  时钟走注入的 now（与 fake timers 解耦），以模拟睡眠/冻结造成的 tick 间隔跳变。 */

const INTERVAL = CONNECTOR_HEARTBEAT_INTERVAL_MS;

function makeState(overrides: Partial<HeartbeatLoopState> = {}): HeartbeatLoopState {
  return {
    sessionId: "sid-1",
    // 与 setup 的初始时钟一致（生产语义：hello.ack 落定 lastAckAt 后才启动双循环）
    lastAckAt: 1_000_000,
    lastHeartbeatTickAt: null,
    heartbeatSends: new Map(),
    heartbeatCount: 0,
    lastHeartbeatSeq: null,
    lastHeartbeatSentAt: null,
    lastHeartbeatRttMs: null,
    lastHeartbeatAckSeq: null,
    ...overrides,
  };
}

interface Harness {
  state: HeartbeatLoopState;
  deps: HeartbeatLoopDeps;
  handles: HeartbeatLoopHandles;
  calls: Array<{ message: string; meta?: Record<string, unknown> }>;
  sent: number[];
  /** ack 判死副作用：terminate 被触发后置真（状态断言，不绑定调用次数） */
  isTerminated: () => boolean;
  /** 定时器与时钟同步推进（正常调度） */
  tick: (ms?: number) => void;
  /** 只跳时钟不走定时器（随后 tick 模拟事件循环 stall 后恢复） */
  jumpNow: (ms: number) => void;
  now: () => number;
}

function setup(overrides: Partial<HeartbeatLoopState> = {}, canSend: () => boolean = () => true): Harness {
  let current = 1_000_000;
  const calls: Harness["calls"] = [];
  const sent: number[] = [];
  let terminated = false;
  let wireSeq = 100; // 从非 20 倍数的序号起：验证采样按连接内计数而非 wire 序号
  const state = makeState(overrides);
  const deps: HeartbeatLoopDeps = {
    log: (message, meta) => calls.push({ message, meta }),
    nextSeq: () => {
      wireSeq += 1;
      return wireSeq;
    },
    send: seq => sent.push(seq),
    canSend,
    terminate: () => {
      terminated = true;
    },
    now: () => current,
  };
  const handles = startHeartbeatLoops(state, deps);
  return {
    state,
    deps,
    handles,
    calls,
    sent,
    isTerminated: () => terminated,
    tick: (ms = INTERVAL) => {
      current += ms;
      vi.advanceTimersByTime(ms);
    },
    jumpNow: (ms: number) => {
      current += ms;
    },
    now: () => current,
  };
}

function logsOf(harness: Harness, message: string): Array<Record<string, unknown> | undefined> {
  return harness.calls.filter(call => call.message === message).map(call => call.meta);
}

describe("connector 心跳循环接线", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("正常期仅每 20 跳采样一对 send/ack，按连接内计数而非 wire 序号", () => {
    const harness = setup();
    for (let i = 0; i < 20; i += 1) harness.tick();

    expect(harness.sent).toHaveLength(20);
    expect(harness.state.heartbeatCount).toBe(20);
    // wire 序号从 101 起，采样仍落在第 20 跳（seq 120——非 20 的倍数）
    const sentLogs = logsOf(harness, "heartbeat sent");
    expect(sentLogs).toHaveLength(1);
    expect(sentLogs[0]).toMatchObject({ level: "debug", seq: 120, sid: "sid-1", sentAt: expect.any(String) });

    // 未采样 ack 全部静默；采样跳 ack 才落 debug，且与 send 同 seq 成对
    for (const seq of harness.sent.slice(0, 19)) {
      handleHeartbeatAck(harness.state, seq, { log: harness.deps.log, now: harness.now });
    }
    expect(logsOf(harness, "heartbeat ack received")).toHaveLength(0);
    harness.jumpNow(137);
    handleHeartbeatAck(harness.state, 120, { log: harness.deps.log, now: harness.now });
    const ackLogs = logsOf(harness, "heartbeat ack received");
    expect(ackLogs).toHaveLength(1);
    expect(ackLogs[0]).toMatchObject({ level: "debug", seq: 120, sid: "sid-1", rttMs: 137 });
  });

  it("未采样 ack 静默但更新末态，ack 超时日志携带最后 send/ack/RTT 与 lastAckAgoMs", () => {
    const harness = setup();
    harness.tick(); // 第 1 跳：发送 seq 101，不采样不落盘
    expect(logsOf(harness, "heartbeat sent")).toHaveLength(0);

    harness.jumpNow(50);
    handleHeartbeatAck(harness.state, 101, { log: harness.deps.log, now: harness.now });
    expect(logsOf(harness, "heartbeat ack received")).toHaveLength(0);
    expect(harness.state.lastHeartbeatAckSeq).toBe(101);
    expect(harness.state.lastHeartbeatRttMs).toBe(50);

    // 超过 45s 无 ack：ackWatch 判死，warn 携带末态，terminate 触发重连
    harness.jumpNow(HEARTBEAT_ACK_TIMEOUT_MS + 1);
    harness.tick();
    const timeoutLogs = logsOf(harness, "heartbeat ack timeout, reconnecting");
    expect(timeoutLogs).toHaveLength(1);
    expect(timeoutLogs[0]).toMatchObject({
      level: "warn",
      sessionId: "sid-1",
      // 时钟轨迹：15s 首跳 + 50ms 后 ack + 45,001ms 静默 + 15s 走到本 tick → 60,001ms 无 ack
      lastAckAgoMs: 60_001,
      // 本 tick 发送循环先触发（seq 102 已发出但无 ack），末态反映「仍在发、没人回」
      lastHeartbeatSeq: 102,
      lastHeartbeatAckSeq: 101,
      lastHeartbeatRttMs: 50,
      lastHeartbeatSentAt: expect.any(String),
      lastAckAt: expect.any(String),
    });
    expect(harness.isTerminated()).toBe(true);
  });

  it("tick 间隔超过两倍理论间隔记 drift warn，携带期望/实际间隔与末态", () => {
    const harness = setup();
    harness.tick(); // 正常跳：无 drift
    expect(logsOf(harness, "heartbeat tick drift")).toHaveLength(0);

    // 事件循环 stall（睡眠/冻结）：时钟跳 31s 但定时器只恢复触发一次
    harness.jumpNow(INTERVAL * 2 + 1_000);
    vi.advanceTimersByTime(INTERVAL);
    const driftLogs = logsOf(harness, "heartbeat tick drift");
    expect(driftLogs).toHaveLength(1);
    expect(driftLogs[0]).toMatchObject({
      level: "warn",
      sessionId: "sid-1",
      expectedIntervalMs: INTERVAL,
      actualIntervalMs: INTERVAL * 2 + 1_000,
      lastHeartbeatSeq: expect.any(Number),
      lastHeartbeatSentAt: expect.any(String),
    });
  });

  it("连接不可发送时不发帧、不消耗 wire 序号、不计入采样计数", () => {
    const harness = setup({}, () => false);
    for (let i = 0; i < 20; i += 1) harness.tick();
    expect(harness.sent).toHaveLength(0);
    expect(harness.state.heartbeatCount).toBe(0);
    expect(harness.state.lastHeartbeatSeq).toBeNull();
    expect(logsOf(harness, "heartbeat sent")).toHaveLength(0);
  });

  it("无会话（hello.ack 未回）时同样不发帧", () => {
    const harness = setup({ sessionId: null });
    for (let i = 0; i < 20; i += 1) harness.tick();
    expect(harness.sent).toHaveLength(0);
    expect(harness.state.heartbeatCount).toBe(0);
  });

  it("未知 seq 的 ack 不落日志、RTT 置空但更新最后 ack 序号", () => {
    const harness = setup();
    handleHeartbeatAck(harness.state, 999, { log: harness.deps.log, now: harness.now });
    expect(logsOf(harness, "heartbeat ack received")).toHaveLength(0);
    expect(harness.state.lastHeartbeatAckSeq).toBe(999);
    expect(harness.state.lastHeartbeatRttMs).toBeNull();
  });
});
