import { describe, expect, it } from "vitest";
import { detectHeartbeatTickDrift, heartbeatObservation, isHeartbeatLogSample } from "../../src/connector/heartbeat-timing";

describe("connector 心跳观测", () => {
  it("正常期每 20 跳采样一次，零值和非整数倍不落例行情报", () => {
    expect([0, 1, 19, 20, 21, 40].map(isHeartbeatLogSample)).toEqual([false, false, false, true, false, true]);
  });

  it("异常日志携带最后一次 send/ack 与 RTT，且全部时间使用 ISO 格式", () => {
    expect(heartbeatObservation({
      lastHeartbeatSeq: 41,
      lastHeartbeatSentAt: Date.UTC(2026, 11, 23, 2, 0, 15),
      lastHeartbeatAckSeq: 40,
      lastAckAt: Date.UTC(2026, 11, 23, 2, 0, 0, 120),
      lastHeartbeatRttMs: 120,
    })).toEqual({
      lastHeartbeatSeq: 41,
      lastHeartbeatSentAt: "2026-12-23T02:00:15.000Z",
      lastHeartbeatAckSeq: 40,
      lastAckAt: "2026-12-23T02:00:00.120Z",
      lastHeartbeatRttMs: 120,
    });
  });

  it("两个周期内视为正常调度，超过两个周期才报告漂移", () => {
    expect(detectHeartbeatTickDrift(15_000, 10_000, 40_000)).toBeNull();
    expect(detectHeartbeatTickDrift(15_000, 10_000, 40_001)).toEqual({
      expectedIntervalMs: 15_000,
      actualIntervalMs: 30_001,
    });
  });

  it("实际日志上下文保留期望间隔和实测间隔", () => {
    expect(detectHeartbeatTickDrift(15_000, 50_000, 110_000)).toEqual({
      expectedIntervalMs: 15_000,
      actualIntervalMs: 60_000,
    });
  });
});
