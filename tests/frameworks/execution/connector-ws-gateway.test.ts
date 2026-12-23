import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type Database from "better-sqlite3";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";
import type { Duplex } from "node:stream";
import type { IncomingMessage } from "node:http";
import { SqliteConnectorRegistryRepository } from "@frameworks/db/execution/sqlite-connector-registry-repository";
import { ConnectorWsGateway, eventLoopDelaySnapshot, type ConnectorSessionDownReason } from "@frameworks/execution/connector-ws-gateway";
import { ExecutionMachineRegistry } from "@usecases/execution/execution-machine-registry";
import type { ExecutionMachine } from "@usecases/ports/execution-machine";
import { CONNECTOR_HEARTBEAT_TIMEOUT_MS, CONNECTOR_PROTOCOL_VERSION, CONNECTOR_WS_SUBPROTOCOL, type ConnectorFrame } from "@entities/execution/connector-protocol";
import { createTestDb } from "../../helpers/db";
import { createCapturingLogger } from "../../helpers/logger";
import type { Device } from "@entities/execution/device";

/** WSS 网关协议状态机端到端（真 http server + ws 客户端）。
 * 验收路径：upgrade 鉴权（拒/过）→ hello 版本协商 → 上线（库+Registry 投影）→
 *  心跳 → 旧 sid 丢弃 → 主动下线（先库后内存 + 通道关）。 */

const T0 = "2026-11-17T00:00:00Z";

function deviceFixture(overrides: Partial<Device> = {}): Device {
  return { id: "connector-test", name: "测试机", pairToken: "tok-test", createdAt: T0, lastSeenAt: null, ...overrides };
}

/** 投影替身（ConnectorMachineProjection 占位类随 退役——测试改 inline 最小 fake） */
function fakeProjection(id: string, name?: string): ExecutionMachine {
  return {
    id,
    name,
    createExecutionEnvironment: () => { throw new Error(`not implemented (fake projection: ${id})`); },
    run: async () => { throw new Error(`not implemented (fake projection: ${id})`); },
  };
}

/** 测试 harness：真 http server + gateway upgrade 挂载（对齐 main.ts 装配形态）。
 *  allowedOrigins：Origin 白名单注入——不传=空（fail-closed，对齐 app.ts 默认装配）。 */
async function startHub(db: Database.Database, now?: () => number, allowedOrigins?: string[]) {
  const repo = new SqliteConnectorRegistryRepository(db);
  const machines = new ExecutionMachineRegistry();
  const logger = createCapturingLogger();
  const gateway = new ConnectorWsGateway(repo, machines, logger, {
    makeMachineProjection: (id, name) => fakeProjection(id, name),
    ...(now ? { now } : {}),
    ...(allowedOrigins ? { allowedOrigins } : {}),
  });
  const server: Server = createServer();
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    void gateway.handleUpgrade(req, socket, head, (code, reason) => {
      socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    }).catch(() => socket.destroy());
  });
  await new Promise<void>(resolve => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;
  return { repo, machines, gateway, logger, server, url: `ws://localhost:${String(port)}/connector-ws` };
}

/** 连接选项：subprotocol=null 模拟旧版/通用客户端（不声明子协议）；origin 模拟浏览器请求 */
interface ConnectOpts {
  subprotocol?: string[] | null;
  origin?: string;
}

function wsConnect(url: string, token: string | null, opts: ConnectOpts = {}): WebSocket {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.origin) headers.origin = opts.origin;
  const protocols = opts.subprotocol === null ? [] : (opts.subprotocol ?? [CONNECTOR_WS_SUBPROTOCOL]);
  return new WebSocket(url, protocols, { headers });
}

function nextFrame(ws: WebSocket): Promise<ConnectorFrame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("frame timeout")), 4000);
    ws.once("message", raw => {
      clearTimeout(timer);
      resolve(JSON.parse(String(raw)) as ConnectorFrame);
    });
    ws.once("close", () => { clearTimeout(timer); reject(new Error("closed before frame")); });
  });
}

function waitClosed(ws: WebSocket): Promise<void> {
  return new Promise(resolve => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once("close", () => resolve());
  });
}

describe("eventLoopDelaySnapshot", () => {
  it("直方图无样本时平均与最大延迟均为 null（不把零样本输出成零延迟或 NaN）", () => {
    // perf_hooks 空直方图实测：count=0, mean=NaN, max=0
    expect(eventLoopDelaySnapshot({ count: 0, mean: NaN, max: 0 })).toEqual({
      eventLoopDelayMeanMs: null,
      eventLoopDelayMaxMs: null,
    });
  });

  it("有样本时换算为毫秒", () => {
    expect(eventLoopDelaySnapshot({ count: 4, mean: 2_000_000, max: 8_500_000 })).toEqual({
      eventLoopDelayMeanMs: 2,
      eventLoopDelayMaxMs: 8.5,
    });
  });
});

describe("ConnectorWsGateway 协议状态机（C1 端到端）", () => {
  let db: Database.Database;
  let hub: Awaited<ReturnType<typeof startHub>>;

  beforeEach(async () => {
    db = createTestDb();
    await new SqliteConnectorRegistryRepository(db).createDevice(deviceFixture());
    hub = await startHub(db);
  });

  afterEach(async () => {
    hub.gateway.dispose();
    await new Promise<void>(resolve => hub.server.close(() => resolve()));
    db.close();
  });

  it("upgrade 鉴权：无 token 拒升级；错 token 拒；对 token 放行", async () => {
    await expect(new Promise((_, reject) => {
      const ws = wsConnect(hub.url, null);
      ws.on("error", err => { reject(err); ws.terminate(); });
      ws.on("open", () => { reject_open(); ws.terminate(); });
      function reject_open(): void { throw new Error("should not open without token"); }
    })).rejects.toThrow();
    await expect(new Promise((_, reject) => {
      const ws = wsConnect(hub.url, "tok-wrong");
      ws.on("error", err => { reject(err); ws.terminate(); });
    })).rejects.toThrow();
  });

  it("hello → hello.ack（sid 下发）→ 库 online + Registry 投影可见", async () => {
    const onlineNotifications: string[] = [];
    hub.gateway.onDeviceOnline(id => { onlineNotifications.push(id); });
    const ws = wsConnect(hub.url, "tok-test");
    const opened = new Promise<void>(r => ws.on("open", () => r()));
    ws.on("error", () => {}); // 401 场景不会发生；防未处理 error 事件
    await opened;

    ws.send(JSON.stringify({ v: CONNECTOR_PROTOCOL_VERSION, type: "hello", seq: 1, data: { supportedVersions: [CONNECTOR_PROTOCOL_VERSION] } }));
    const ack = await nextFrame(ws);
    expect(ack.type).toBe("hello.ack");
    expect(ack.sid).toBeTruthy();
    expect(ack.data).toMatchObject({ version: CONNECTOR_PROTOCOL_VERSION });

    // 库表 online（唯一事实源）
    const repo = new SqliteConnectorRegistryRepository(db);
    const session = await repo.getOnlineSession(ack.sid!);
    expect(session?.status).toBe("online");
    expect(session?.deviceId).toBe("connector-test");
    // Registry 投影可见（占位投影）；恢复重查通知在 hello 完成后发出。
    expect(hub.machines.list().map(m => m.id)).toContain("connector-test");
    expect(onlineNotifications).toEqual(["connector-test"]);
    ws.close();
    await waitClosed(ws);
  });

  it("版本无交集拒连（error/version 后关通道）", async () => {
    const ws = wsConnect(hub.url, "tok-test");
    await new Promise<void>(r => ws.on("open", () => r()));
    ws.send(JSON.stringify({ v: 99, type: "hello", seq: 1, data: { supportedVersions: [99] } }));
    const errFrame = await nextFrame(ws);
    expect(errFrame.type).toBe("error");
    if (errFrame.type === "error") expect(errFrame.data.code).toBe("version");
    await waitClosed(ws); // 拒连后服务端关闭
  });

  it("心跳：heartbeat → heartbeat.ack + last_seen 前移（v1 协商会话——帧 v 随会话版本）", async () => {
    const ws = wsConnect(hub.url, "tok-test");
    await new Promise<void>(r => ws.on("open", () => r()));
    ws.send(JSON.stringify({ v: 1, type: "hello", seq: 1, data: { supportedVersions: [1] } }));
    const ack = await nextFrame(ws);
    expect(ack.data).toMatchObject({ version: 1 }); // 旧端协商落 v1
    const sid = ack.sid!;
    const debugSpy = vi.spyOn(hub.logger, "debug");

    ws.send(JSON.stringify({ v: 1, type: "heartbeat", seq: 2, sid, data: {} }));
    const hbAck = await nextFrame(ws);
    expect(hbAck.type).toBe("heartbeat.ack");
    expect(hbAck.v).toBe(1); // 回帧 v 按会话协商版本盖章
    const repo = new SqliteConnectorRegistryRepository(db);
    const session = await repo.getOnlineSession(sid);
    expect(typeof session?.lastSeenAt).toBe("string");
    ws.send(JSON.stringify({ v: 1, type: "heartbeat", seq: 3, sid, data: {} }));
    await nextFrame(ws);
    const heartbeatLogs = debugSpy.mock.calls.filter(([message]) => message === "connector heartbeat received");
    expect(heartbeatLogs[0]?.[1]).toMatchObject({ deviceId: "connector-test", sessionId: sid, seq: 2, sincePreviousHeartbeatMs: null });
    expect(heartbeatLogs[1]?.[1]).toMatchObject({ deviceId: "connector-test", sessionId: sid, seq: 3 });
    expect(heartbeatLogs[1]?.[1]?.sincePreviousHeartbeatMs).toEqual(expect.any(Number));
    debugSpy.mockRestore();
    ws.close();
    await waitClosed(ws);
  });

  it("旧 sid 帧静默丢弃 + 计数（模块 C 红线：重连≠恢复）", async () => {
    const ws = wsConnect(hub.url, "tok-test");
    await new Promise<void>(r => ws.on("open", () => r()));
    ws.send(JSON.stringify({ v: 1, type: "hello", seq: 1, data: { supportedVersions: [1] } }));
    const ack = await nextFrame(ws);

    // 伪造旧 sid 心跳——服务端应静默丢弃（不回 ack）
    ws.send(JSON.stringify({ v: 1, type: "heartbeat", seq: 2, sid: "stale-session-id", data: {} }));
    await expect(nextFrame(ws)).rejects.toThrow(/timeout|closed/);
    expect(hub.gateway.staleDropCount).toBeGreaterThanOrEqual(1);

    // 正确 sid 仍工作
    ws.send(JSON.stringify({ v: 1, type: "heartbeat", seq: 3, sid: ack.sid!, data: {} }));
    const hbAck = await nextFrame(ws);
    expect(hbAck.type).toBe("heartbeat.ack");
    ws.close();
    await waitClosed(ws);
  });

  it("帧 v 不等于会话协商版本 → 静默丢弃（v1 会话不收 v2 帧，双栈隔离）", async () => {
    const ws = wsConnect(hub.url, "tok-test");
    await new Promise<void>(r => ws.on("open", () => r()));
    ws.send(JSON.stringify({ v: 1, type: "hello", seq: 1, data: { supportedVersions: [1] } }));
    const ack = await nextFrame(ws);
    expect(ack.data).toMatchObject({ version: 1 });
    const dropsBefore = hub.gateway.staleDropCount;
    // v1 会话上发 v=2 帧 → 丢弃（版本随会话）
    ws.send(JSON.stringify({ v: 2, type: "heartbeat", seq: 2, sid: ack.sid!, data: {} }));
    await expect(nextFrame(ws)).rejects.toThrow(/timeout|closed/);
    expect(hub.gateway.staleDropCount).toBe(dropsBefore + 1);
    ws.close();
    await waitClosed(ws);
  });

  it("主动下线：offline 帧 → 库 offline/device-offline + Registry 注销 + 通道关", async () => {
    const repo = new SqliteConnectorRegistryRepository(db);
    const ws = wsConnect(hub.url, "tok-test");
    await new Promise<void>(r => ws.on("open", () => r()));
    ws.send(JSON.stringify({ v: 1, type: "hello", seq: 1, data: { supportedVersions: [1] } }));
    const ack = await nextFrame(ws);
    const warnSpy = vi.spyOn(hub.logger, "warn");

    ws.send(JSON.stringify({ v: 1, type: "offline", seq: 2, sid: ack.sid!, data: {} }));
    await waitClosed(ws); // 服务端主动关

    const session = await repo.getOnlineSession(ack.sid!);
    expect(session?.status).toBe("offline");
    expect(session?.disconnectReason).toBe("device-offline");
    expect(hub.machines.list().map(m => m.id)).not.toContain("connector-test"); // 投影注销
    await vi.waitFor(() => {
      expect(warnSpy.mock.calls.find(([message]) => message === "connector socket closed")?.[1]).toMatchObject({
        closeCode: 1001,
        closeReason: "device requested offline",
        shutdownReason: "device-offline",
      });
    });
    warnSpy.mockRestore();
  });

  it("断线（未发 offline）：socket 关闭 → heartbeat-timeout 收尾 + 投影注销", async () => {
    const repo = new SqliteConnectorRegistryRepository(db);
    const ws = wsConnect(hub.url, "tok-test");
    await new Promise<void>(r => ws.on("open", () => r()));
    ws.send(JSON.stringify({ v: 1, type: "hello", seq: 1, data: { supportedVersions: [1] } }));
    const ack = await nextFrame(ws);
    const warnSpy = vi.spyOn(hub.logger, "warn");

    ws.terminate(); // 模拟断线（不走优雅关闭）
    await new Promise(r => setTimeout(r, 300)); // 给服务端 close 事件处理窗口

    const session = await repo.getOnlineSession(ack.sid!);
    expect(session?.status).toBe("offline");
    expect(session?.disconnectReason).toBe("heartbeat-timeout");
    expect(hub.machines.list().map(m => m.id)).not.toContain("connector-test");
    expect(warnSpy.mock.calls.find(([message]) => message === "connector socket closed")?.[1]).toMatchObject({
      deviceId: "connector-test",
      sessionId: ack.sid,
      closeCode: 1006,
      closeReason: "",
      shutdownReason: "heartbeat-timeout",
      lastSeenAgoMs: expect.any(Number),
    });
    warnSpy.mockRestore();
  });

  it("重连 = 新会话：二次 hello 拿新 sid，旧 sid 行已 offline", async () => {
    const repo = new SqliteConnectorRegistryRepository(db);
    const ws1 = wsConnect(hub.url, "tok-test");
    await new Promise<void>(r => ws1.on("open", () => r()));
    ws1.send(JSON.stringify({ v: 1, type: "hello", seq: 1, data: { supportedVersions: [1] } }));
    const ack1 = await nextFrame(ws1);
    ws1.close();
    await waitClosed(ws1);
    await new Promise(r => setTimeout(r, 200));

    const ws2 = wsConnect(hub.url, "tok-test");
    await new Promise<void>(r => ws2.on("open", () => r()));
    ws2.send(JSON.stringify({ v: 1, type: "hello", seq: 1, data: { supportedVersions: [1] } }));
    const ack2 = await nextFrame(ws2);
    expect(ack2.sid).not.toBe(ack1.sid); // 新会话代际
    expect((await repo.getOnlineSession(ack1.sid!))?.status).toBe("offline");
    expect((await repo.getOnlineSession(ack2.sid!))?.status).toBe("online");
    ws2.close();
    await waitClosed(ws2);
  });
});

describe("ConnectorWsGateway 会话收尾", () => {
  it("同一会话被心跳判死后，WS error/close 不重复收尾，重连仍在线", async () => {
    vi.useFakeTimers();
    const db = createTestDb();
    const repo = new SqliteConnectorRegistryRepository(db);
    const machines = new ExecutionMachineRegistry();
    const logger = createCapturingLogger();
    const warnSpy = vi.spyOn(logger, "warn");
    const offline: Array<[string, ConnectorSessionDownReason]> = [];
    const down: Array<[string, string, ConnectorSessionDownReason]> = [];
    const device = deviceFixture();
    const gateway = new ConnectorWsGateway(repo, machines, logger, {
      makeMachineProjection: fakeProjection,
      onDeviceOffline: (id, reason) => { offline.push([id, reason]); },
    });
    gateway.onSessionDown((sid, id, reason) => { down.push([sid, id, reason]); });
    const closeOnlineSession = repo.closeOnlineSession.bind(repo);
    let releaseOldClose: () => void = () => {};
    const oldCloseGate = new Promise<void>(resolve => { releaseOldClose = resolve; });
    const persist = vi.spyOn(repo, "closeOnlineSession");

    // 注入传输事件，不调用私有 shutdown；用同步的 error/close 模拟主动关连接后的回调链。
    async function connect() {
      const frames: ConnectorFrame[] = [];
      const socket = Object.assign(new EventEmitter(), {
        OPEN: WebSocket.OPEN,
        readyState: Number(WebSocket.OPEN),
        send: (raw: string) => { frames.push(JSON.parse(raw) as ConnectorFrame); },
        close(this: EventEmitter & { readyState: number }) {
          this.readyState = WebSocket.CLOSED;
          this.emit("error", new Error("synthetic transport error during close"));
          this.emit("close");
        },
      });
      gateway["onConnection"](socket as unknown as WebSocket, { __connectorDevice: device } as unknown as IncomingMessage);
      socket.emit("message", JSON.stringify({ v: 1, type: "hello", seq: 1, data: { supportedVersions: [1] } }));
      await vi.advanceTimersByTimeAsync(0);
      expect(frames[0]?.type).toBe("hello.ack");
      return { socket, frames, sid: frames[0]!.sid! };
    }

    try {
      await repo.createDevice(device);
      const old = await connect();
      persist.mockImplementation(async (sid, reason, at) => {
        await closeOnlineSession(sid, reason, at);
        if (sid === old.sid) await oldCloseGate;
      });
      await vi.advanceTimersByTimeAsync(CONNECTOR_HEARTBEAT_TIMEOUT_MS + CONNECTOR_HEARTBEAT_TIMEOUT_MS / 3);
      expect(logger.captured.warns).toContain("connector heartbeat timeout");
      const timeoutContext = warnSpy.mock.calls.find(([message]) => message === "connector heartbeat timeout")?.[1];
      expect(timeoutContext).toMatchObject({
        deviceId: device.id,
        sessionId: old.sid,
        lastSeenAgoMs: CONNECTOR_HEARTBEAT_TIMEOUT_MS + CONNECTOR_HEARTBEAT_TIMEOUT_MS / 3,
        sweepIntervalMs: CONNECTOR_HEARTBEAT_TIMEOUT_MS / 3,
      });
      // 事件循环延迟：有样本时是有限数值，无样本时是 null（null=无数据，不伪装成零延迟）
      for (const value of [timeoutContext?.eventLoopDelayMeanMs, timeoutContext?.eventLoopDelayMaxMs]) {
        expect(value === null || (typeof value === "number" && Number.isFinite(value))).toBe(true);
      }
      expect((await repo.getOnlineSession(old.sid))?.disconnectReason).toBe("heartbeat-timeout");
      expect(old.socket.readyState).toBe(WebSocket.OPEN); // 收尾仍被持久化返回阻塞

      const fresh = await connect();
      expect(fresh.sid).not.toBe(old.sid);
      const freshProjection = machines.resolve(device.id);
      releaseOldClose();
      await vi.advanceTimersByTimeAsync(0);

      expect.soft(persist.mock.calls.map(([sid, reason]) => [sid, reason])).toEqual([[old.sid, "heartbeat-timeout"]]);
      expect.soft(down).toEqual([[old.sid, device.id, "heartbeat-timeout"]]);
      expect.soft(offline).toEqual([[device.id, "heartbeat-timeout"]]);
      expect.soft(logger.captured.infos.filter(message => message === "connector device offline")).toHaveLength(1);
      expect.soft(old.socket.readyState).toBe(WebSocket.CLOSED);
      expect(warnSpy.mock.calls.find(([message]) => message === "connector socket error")?.[1]).toMatchObject({
        deviceId: device.id,
        sessionId: old.sid,
        error: "synthetic transport error during close",
        shutdownReason: "heartbeat-timeout",
      });
      expect.soft(gateway.listLiveSessions().map(({ sessionId }) => sessionId)).toEqual([fresh.sid]);
      expect.soft((await repo.getOnlineSession(fresh.sid))?.status).toBe("online");
      expect.soft(machines.list().map(machine => machine.id)).toEqual([device.id]);
      if (machines.list().length) expect(machines.resolve(device.id)).toBe(freshProjection);
      fresh.socket.emit("message", JSON.stringify({ v: 1, type: "heartbeat", seq: 2, sid: fresh.sid, data: {} }));
      await vi.advanceTimersByTimeAsync(0);
      expect(fresh.frames.at(-1)).toMatchObject({ type: "heartbeat.ack", sid: fresh.sid });
      expect(gateway.sendToDevice(device.id, { v: 1, type: "error", seq: 3, sid: fresh.sid, data: { code: "protocol", message: "test" } })).toBe(true);
      expect(fresh.frames.at(-1)).toMatchObject({ seq: 3, sid: fresh.sid });
    } finally {
      releaseOldClose();
      gateway.dispose();
      await vi.advanceTimersByTimeAsync(0);
      persist.mockRestore();
      warnSpy.mockRestore();
      vi.useRealTimers();
      db.close();
    }
  });
});

describe("ConnectorWsGateway 升级请求双查（6c：子协议 pin + Origin 白名单）", () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = createTestDb();
    await new SqliteConnectorRegistryRepository(db).createDevice(deviceFixture());
  });

  afterEach(() => {
    db.close();
  });

  /** 拒绝断言：升级被 hub 拒（4xx）→ 客户端 error 事件（钉住具体状态码，不断言笼统 toThrow）
   *  + 连接不开 */
  async function expectRejected(url: string, opts: ConnectOpts, token: string | null, expectedStatus: number): Promise<void> {
    await expect(new Promise((_, reject) => {
      const ws = wsConnect(url, token, opts);
      ws.on("error", err => { reject(err); ws.terminate(); });
      ws.on("open", () => { ws.terminate(); reject(new Error("connection unexpectedly opened")); });
    })).rejects.toThrow(new RegExp(`Unexpected server response: ${String(expectedStatus)}`));
  }

  it("① 子协议 pin：缺声明的升级请求拒（400，扫描器/通用客户端挡在指纹层）", async () => {
    const hub = await startHub(db);
    try {
      await expectRejected(hub.url, { subprotocol: null }, "tok-test", 400);
      // 错误子协议同样拒
      await expectRejected(hub.url, { subprotocol: ["some-other-protocol"] }, "tok-test", 400);
      // 混合列表含 pin 值 → 命中放行（多协议声明是合法形态，hub 取 pin 回显）
      const ws = wsConnect(hub.url, "tok-test", { subprotocol: ["chat-v1", CONNECTOR_WS_SUBPROTOCOL] });
      await new Promise<void>(r => ws.on("open", () => r()));
      expect(ws.protocol).toBe(CONNECTOR_WS_SUBPROTOCOL); // hub 回显 pin 值非首个声明
      ws.close();
      await waitClosed(ws);
    } finally {
      hub.gateway.dispose();
      await new Promise<void>(resolve => hub.server.close(() => resolve()));
    }
  });

  it("② Origin 白名单：白名单未配置（fail-closed）+ 带 Origin 拒；无 Origin 放行", async () => {
    const hub = await startHub(db); // 默认空白名单
    try {
      // 带 Origin 且白名单空 → 403 拒（即使 token 正确）
      await expectRejected(hub.url, { origin: "https://evil.example.com" }, "tok-test", 403);
      // 无 Origin（node 客户端）→ 放行，hello 流程通
      const ws = wsConnect(hub.url, "tok-test");
      await new Promise<void>(r => ws.on("open", () => r()));
      expect(ws.protocol).toBe(CONNECTOR_WS_SUBPROTOCOL); // 单协议声明同样回显 pin
      ws.send(JSON.stringify({ v: CONNECTOR_PROTOCOL_VERSION, type: "hello", seq: 1, data: { supportedVersions: [CONNECTOR_PROTOCOL_VERSION] } }));
      const ack = await nextFrame(ws);
      expect(ack.type).toBe("hello.ack");
      ws.close();
      await waitClosed(ws);
    } finally {
      hub.gateway.dispose();
      await new Promise<void>(resolve => hub.server.close(() => resolve()));
    }
  });

  it("③ Origin 白名单：命中放行；未命中拒；多值逗号分隔配置生效", async () => {
    const hub = await startHub(db, undefined, ["https://otter.example.com", "https://console.example.com"]);
    try {
      // 命中白名单 → 放行（token 正确前提下 hello 通）
      const ws = wsConnect(hub.url, "tok-test", { origin: "https://otter.example.com" });
      await new Promise<void>(r => ws.on("open", () => r()));
      expect(ws.protocol).toBe(CONNECTOR_WS_SUBPROTOCOL); // 白名单命中路径的握手回显
      ws.send(JSON.stringify({ v: CONNECTOR_PROTOCOL_VERSION, type: "hello", seq: 1, data: { supportedVersions: [CONNECTOR_PROTOCOL_VERSION] } }));
      const ack = await nextFrame(ws);
      expect(ack.type).toBe("hello.ack");
      ws.close();
      await waitClosed(ws);
      // 未命中（含子串仿冒——exact match 不吃 https://otter.example.com.evil.com）→ 拒
      await expectRejected(hub.url, { origin: "https://evil.example.com" }, "tok-test", 403);
      await expectRejected(hub.url, { origin: "https://otter.example.com.evil.com" }, "tok-test", 403);
    } finally {
      hub.gateway.dispose();
      await new Promise<void>(resolve => hub.server.close(() => resolve()));
    }
  });

  it("④ 双查顺序：子协议缺失光在指纹层拒（token 无效也不泄漏差异）；子协议对+Origin 坏+token 对→仍拒", async () => {
    const hub = await startHub(db, undefined, ["https://otter.example.com"]);
    try {
      // 子协议缺失 + token 也错 → 同样拒（不因 token 错误回不同信息——统一拒升级）
      await expectRejected(hub.url, { subprotocol: null }, "tok-wrong", 400);
      // 子协议对 + Origin 不在白名单 + token 正确 → 403 拒（Origin 查不因 token 有效而豁免）
      await expectRejected(hub.url, { origin: "https://evil.example.com" }, "tok-test", 403);
    } finally {
      hub.gateway.dispose();
      await new Promise<void>(resolve => hub.server.close(() => resolve()));
    }
  });
});

describe("ConnectorWsGateway 协议 v2 双栈（协商/能力闸/output 分发）", () => {
  let db: Database.Database;
  let hub: Awaited<ReturnType<typeof startHub>>;

  beforeEach(async () => {
    db = createTestDb();
    await new SqliteConnectorRegistryRepository(db).createDevice(deviceFixture());
    hub = await startHub(db);
  });

  afterEach(async () => {
    hub.gateway.dispose();
    await new Promise<void>(resolve => hub.server.close(() => resolve()));
    db.close();
  });

  /** 建联并完成 hello（以客户端 max 版本作 hello 帧 v；返回协商版本与 sid） */
  async function helloSession(versions: number[], opts: ConnectOpts = {}): Promise<{ ws: WebSocket; sid: string; version: number }> {
    const ws = wsConnect(hub.url, "tok-test", opts);
    await new Promise<void>(r => ws.on("open", () => r()));
    ws.send(JSON.stringify({ v: Math.max(...versions), type: "hello", seq: 1, data: { supportedVersions: versions } }));
    const ack = await nextFrame(ws);
    expect(ack.type).toBe("hello.ack");
    return { ws, sid: ack.sid!, version: (ack.data as { version: number }).version };
  }

  it("版本协商取交集最高：[1,2] → 2；[1] → 1；协商版本落 online_sessions.protocolVersion", async () => {
    const repo = new SqliteConnectorRegistryRepository(db);
    const v2 = await helloSession([1, 2]);
    expect(v2.version).toBe(2);
    expect((await repo.getOnlineSession(v2.sid))?.protocolVersion).toBe(2);
    v2.ws.close();
    await waitClosed(v2.ws);

    const v1 = await helloSession([1]);
    expect(v1.version).toBe(1);
    expect((await repo.getOnlineSession(v1.sid))?.protocolVersion).toBe(1);
    v1.ws.close();
    await waitClosed(v1.ws);
  });

  it("子协议双收：仅声明 v1 pin 放行且回显 v1；混合声明 [v1,v2] 优先回显 v2", async () => {
    const wsV1 = wsConnect(hub.url, "tok-test", { subprotocol: ["otter-connector.v1"] });
    await new Promise<void>(r => wsV1.on("open", () => r()));
    expect(wsV1.protocol).toBe("otter-connector.v1");
    wsV1.close();
    await waitClosed(wsV1);

    const wsMixed = wsConnect(hub.url, "tok-test", { subprotocol: ["otter-connector.v1", "otter-connector.v2"] });
    await new Promise<void>(r => wsMixed.on("open", () => r()));
    expect(wsMixed.protocol).toBe("otter-connector.v2"); // 优先 v2
    wsMixed.close();
    await waitClosed(wsMixed);
  });

  it("action.output（v2 会话）→ onActionOutput 分发（text/stream/skipped 透传）", async () => {
    const { ws, sid } = await helloSession([1, 2]);
    const outputs: Array<Extract<ConnectorFrame, { type: "action.output" }>["data"]> = [];
    hub.gateway.onActionOutput(frame => outputs.push(frame.data));

    ws.send(JSON.stringify({
      v: 2, type: "action.output", seq: 2, sid,
      data: { actionId: "a-1", stream: "stdout", text: "hello", skipped: { bytes: 30, newlines: 3, endsWithNewline: true } },
    }));
    await new Promise(r => setTimeout(r, 150));
    expect(outputs).toEqual([{ actionId: "a-1", stream: "stdout", text: "hello", skipped: { bytes: 30, newlines: 3, endsWithNewline: true } }]);
    ws.close();
    await waitClosed(ws);
  });

  it("v1 会话收到 action.output → error/protocol（v2 帧面对 v1 关闭）", async () => {
    const { ws, sid } = await helloSession([1]);
    const outputs: unknown[] = [];
    hub.gateway.onActionOutput(frame => outputs.push(frame.data));

    ws.send(JSON.stringify({ v: 1, type: "action.output", seq: 2, sid, data: { actionId: "a-1", stream: "stdout", text: "x" } }));
    const errFrame = await nextFrame(ws);
    expect(errFrame.type).toBe("error");
    if (errFrame.type === "error") expect(errFrame.data.code).toBe("protocol");
    expect(errFrame.v).toBe(1); // 错误回执同样按会话版本盖章
    expect(outputs).toHaveLength(0); // 未分发
    ws.close();
    await waitClosed(ws);
  });

  it("旧 sid 的 action.output 丢弃 + 计数 + 不分发（晚到输出不复活旧会话）", async () => {
    const { ws } = await helloSession([1, 2]);
    const outputs: unknown[] = [];
    hub.gateway.onActionOutput(frame => outputs.push(frame.data));
    const dropsBefore = hub.gateway.staleDropCount;

    ws.send(JSON.stringify({ v: 2, type: "action.output", seq: 2, sid: "stale-sid", data: { actionId: "a-1", stream: "stdout", text: "late" } }));
    await new Promise(r => setTimeout(r, 150));
    expect(hub.gateway.staleDropCount).toBe(dropsBefore + 1);
    expect(outputs).toHaveLength(0);
    ws.close();
    await waitClosed(ws);
  });

  it("sendToDevice 版本闸：v1 会话拒发 shell.exec 与 action.cancel；六动作放行且 v 盖章为 1", async () => {
    const { ws, sid } = await helloSession([1]);
    // v1 会话下发 shell.exec → 闸拦（返回 false，帧不达端上）
    const shellSent = hub.gateway.sendToDevice("connector-test", {
      v: CONNECTOR_PROTOCOL_VERSION, type: "action.request", seq: 10, sid,
      data: { actionId: "gate-1", action: { type: "shell.exec", input: { conversationId: "c1", command: "echo x" } } },
    });
    expect(shellSent).toBe(false);
    const cancelSent = hub.gateway.sendToDevice("connector-test", {
      v: CONNECTOR_PROTOCOL_VERSION, type: "action.cancel", seq: 11, sid, data: { actionId: "gate-1" },
    });
    expect(cancelSent).toBe(false);
    // v1 会话下发 file.* 族 → 闸拦（协议 v2 面）
    const fileSent = hub.gateway.sendToDevice("connector-test", {
      v: CONNECTOR_PROTOCOL_VERSION, type: "action.request", seq: 11, sid,
      data: { actionId: "gate-1f", action: { type: "file.write", input: { conversationId: "c1", path: "a.txt", content: "x" } } },
    });
    expect(fileSent).toBe(false);
    // 六动作放行；帧 v 按会话版本盖章（机器侧构造 v=2，线上落 v=1）
    const okSent = hub.gateway.sendToDevice("connector-test", {
      v: CONNECTOR_PROTOCOL_VERSION, type: "action.request", seq: 12, sid,
      data: { actionId: "gate-2", action: { type: "workspace.exists", input: { conversationId: "c1" } } },
    });
    expect(okSent).toBe(true);
    const frame = await nextFrame(ws);
    expect(frame.v).toBe(1);
    expect(frame.type).toBe("action.request");
    ws.close();
    await waitClosed(ws);
  });

  it("sendToDevice 版本闸：v2 会话放行 shell.exec/action.cancel，v 盖章为 2", async () => {
    const { ws, sid } = await helloSession([1, 2]);
    const shellSent = hub.gateway.sendToDevice("connector-test", {
      v: CONNECTOR_PROTOCOL_VERSION, type: "action.request", seq: 10, sid,
      data: { actionId: "gate-3", action: { type: "shell.exec", input: { conversationId: "c1", command: "echo x" } } },
    });
    expect(shellSent).toBe(true);
    const reqFrame = await nextFrame(ws);
    expect(reqFrame.v).toBe(2);
    expect(reqFrame.type).toBe("action.request");

    const cancelSent = hub.gateway.sendToDevice("connector-test", {
      v: CONNECTOR_PROTOCOL_VERSION, type: "action.cancel", seq: 11, sid, data: { actionId: "gate-3" },
    });
    expect(cancelSent).toBe(true);
    const cancelFrame = await nextFrame(ws);
    expect(cancelFrame).toMatchObject({ v: 2, type: "action.cancel", data: { actionId: "gate-3" } });
    ws.close();
    await waitClosed(ws);
  });

  it("negotiatedVersion：在线返回会话协商版本，离线/未知设备 undefined", async () => {
    expect(hub.gateway.negotiatedVersion("connector-test")).toBeUndefined();
    const v1 = await helloSession([1]);
    expect(hub.gateway.negotiatedVersion("connector-test")).toBe(1);
    v1.ws.close();
    await waitClosed(v1.ws);
    await new Promise(r => setTimeout(r, 200)); // 等下线收尾
    expect(hub.gateway.negotiatedVersion("connector-test")).toBeUndefined();
  });
});
