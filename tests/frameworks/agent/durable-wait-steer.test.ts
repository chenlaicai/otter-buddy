import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it, vi } from "vitest";
import { DurableEventStream } from "../../../src/frameworks/agent/durable-event-stream";
import { DurableSession, type DurableSessionOptions } from "../../../src/frameworks/agent/durable-session";
import { createInvokeRegister } from "../../../src/frameworks/agent/tool-builder";
import { createTools } from "../../../src/interface-adapters/agent-runtime/tools/tool-factory";
import type { ToolContext } from "../../../src/usecases/ports/agent-tools";
import type { Logger } from "../../../src/usecases/ports/logger";
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import { waitConnectorFixture, WAIT_FIXTURE_MACHINE } from "../../helpers/wait-connector-fixture";

const ctx = BACKGROUND_CONTEXT;
const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
function waitForRole(otterType: "big" | "small", connector?: ReturnType<typeof waitConnectorFixture>) {
  const tool = createTools({
    client: {} as ToolContext["client"], otterId: "test", otterType, conversationId: "test", currentMessageId: "test",
    listExecutionMachines: connector?.listExecutionMachines, checkWaitProbeCommand: () => undefined,
  }, undefined, undefined, connector?.runner).find(t => t.name === "wait")!;
  return { label: "wait", ...tool };
}
const wait = waitForRole("big");

type Responses = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function open(responses: Responses, customTools: DurableSessionOptions["tools"]["customTools"]) {
  const directory = await mkdtemp(path.join(tmpdir(), "otter-wait-steer-"));
  const faux = fauxProvider({});
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  return DurableSession.open({
    otterId: "test", file: path.join(directory, "session.sqlite"), models, model: faux.getModel(), cwd: directory, logger,
    executionMachines: createTestExecutionMachineRegistry(), register: createInvokeRegister(), invokeId: "wait-test", context: ctx,
    tools: { codingTools: [], customTools },
  });
}

it.each([
  { otterType: "big", until: undefined },
  { otterType: "big", until: "  " },
  { otterType: "small", until: undefined },
] as const)("lets accepted user Steer end a timer wait and reach the original run ($otterType, until=$until)", async ({ otterType, until }) => {
  const roleWait = waitForRole(otterType);
  const started = deferred<void>();
  const reply = deferred<boolean>();
  const session = await open([
    fauxAssistantMessage(fauxToolCall("wait", { seconds: 300, ...(until === undefined ? {} : { until }) }, { id: "wait-1" }), { stopReason: "toolUse" }),
    ({ messages }) => {
      const current = JSON.stringify(messages);
      reply.resolve(current.includes("STEER-MARKER") && !current.includes("FOLLOWUP-MARKER"));
      return fauxAssistantMessage("reply to Steer");
    },
    fauxAssistantMessage("reply to FollowUp"),
  ], [{ ...roleWait, execute: (...args) => {
    const running = roleWait.execute(...args);
    started.resolve();
    return running;
  } }]);
  const turn = session.prompt("start", undefined, new DurableEventStream(), ctx);
  void turn.catch(() => {});
  try {
    await started.promise;
    await session.followUp("FOLLOWUP-MARKER", ctx);
    await session.steer("STEER-MARKER", ctx, { wakeWait: true });
    const nextRequest = await Promise.race([reply.promise, new Promise<string>(resolve => {
      AbortSignal.timeout(1000).addEventListener("abort", () => resolve("still blocked in wait"), { once: true });
    })]);
    expect(nextRequest).toBe(true);
    await turn;
    const entries = (await session.rawContext(ctx)).entries;
    const toolResult = entries.flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult");
    expect(toolResult).toMatchObject({ isError: false, content: [{ type: "text", text: "因插话提前结束等待。" }] });
    expect(JSON.stringify(entries)).toContain("reply to FollowUp");
  } finally {
    await session.close(ctx);
    await turn.catch(() => {});
  }
});

const longWait = (id: string, until?: string) => fauxAssistantMessage(
  fauxToolCall("wait", { seconds: 300, ...(until ? { until, machine: WAIT_FIXTURE_MACHINE } : {}) }, { id }), { stopReason: "toolUse" },
);

async function transcript(session: DurableSession) {
  return JSON.stringify((await session.rawContext(ctx)).entries);
}

it("returns timer-only guidance through the SDK if small supplies an unadvertised until", async () => {
  const session = await open([
    fauxAssistantMessage(fauxToolCall("wait", { seconds: 5, until: "" }, { id: "small-until" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("received the tool result"),
  ], [waitForRole("small")]);
  try {
    await session.prompt("start", undefined, new DurableEventStream(), ctx);
    const entries = (await session.rawContext(ctx)).entries;
    const toolResult = entries.flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult");
    expect(toolResult).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("条件探针仅大獭可用") }],
    });
  } finally {
    await session.close(ctx);
  }
});

it("notices Steer queued before wait starts, then does not reuse it for a later wait", async () => {
  const firstGeneration = deferred<void>();
  const allowWait = deferred<void>();
  const secondWait = deferred<void>();
  const signals: Array<AbortSignal | undefined> = [];
  const session = await open([
    async () => {
      firstGeneration.resolve();
      await allowWait.promise;
      return longWait("wait-early");
    },
    ({ messages }) => {
      if (!JSON.stringify(messages).includes("EARLY-MARKER")) return fauxAssistantMessage("missing early Steer");
      return longWait("wait-later");
    },
    fauxAssistantMessage("heard the system Steer"),
    fauxAssistantMessage("replied to second Steer"),
  ], [{ ...wait, execute: (id, args, signal) => {
    signals.push(signal);
    if (id === "wait-later") secondWait.resolve();
    return wait.execute(id, args, signal);
  } }]);
  const turn = session.prompt("start", undefined, new DurableEventStream(), ctx);
  void turn.catch(() => {});
  try {
    await firstGeneration.promise;
    await session.steer("EARLY-MARKER", ctx, { wakeWait: true });
    allowWait.resolve();
    await secondWait.promise;
    // Two untrusted deliveries create downstream SDK progress but must not cancel the second wait.
    await session.steer("SYSTEM-MARKER", ctx);
    await session.followUp("NEXT-MARKER", ctx);
    expect(signals.map(signal => signal?.aborted)).toEqual([true, false]);
    await session.steer("LATER-MARKER", ctx, { wakeWait: true });
    await turn;
    const entries = await transcript(session);
    expect(entries).toContain("replied to second Steer");
    expect(entries).toContain("LATER-MARKER");
    expect(signals.map(signal => signal?.aborted)).toEqual([true, true]);
  } finally {
    allowWait.resolve();
    await session.close(ctx);
    await turn.catch(() => {});
  }
});

it("stops the in-flight wait probe, not a CI job, and reports the condition unconfirmed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "otter-wait-probe-"));
  const script = path.join(dir, "probe.cjs");
  const started = path.join(dir, "started");
  // Wait for actual startup, then assert connector interruption, not just a local rejected promise.
  await writeFile(script, `
    require('node:fs').writeFileSync('started', '');
    setInterval(() => {}, 50);
  `);
  const connector = waitConnectorFixture(dir);
  const session = await open([
    longWait("wait-probe", "node probe.cjs"),
    fauxAssistantMessage("handled the interruption"),
  ], [waitForRole("big", connector)]);
  const turn = session.prompt("start", undefined, new DurableEventStream(), ctx);
  void turn.catch(() => {});
  try {
    await vi.waitFor(() => access(started), { timeout: 2000 });
    await session.steer("PROBE-MARKER", ctx, { wakeWait: true });
    await turn;
    await vi.waitFor(() => expect(connector.outcomes).toMatchObject([{ status: "interrupted", errorCode: "aborted" }]));
    const entries = await transcript(session);
    expect(entries).toContain('"text":"因插话提前结束等待，还没确认检查结果。"');
    expect(entries).not.toContain("until 条件通过");
    expect(entries).toContain("handled the interruption");
  } finally {
    await session.close(ctx);
    await turn.catch(() => {});
    await connector.shutdown();
    await rm(dir, { force: true, recursive: true });
  }
});

it("preserves real Abort even with user Steer admission in flight", async () => {
  const started = deferred<void>();
  let upstream: AbortSignal | undefined;
  const session = await open([longWait("wait-abort")], [{ ...wait, execute: (id, args, signal) => {
    upstream = signal;
    started.resolve();
    return wait.execute(id, args, signal);
  } }]);
  const turn = session.prompt("start", undefined, new DurableEventStream(), ctx);
  const rejected = expect(turn).rejects.toThrow();
  try {
    await started.promise;
    await Promise.all([session.steer("ABORT-RACE", ctx, { wakeWait: true }), session.abort(ctx)]);
    await rejected;
    expect(upstream?.aborted).toBe(true);
    expect(await transcript(session)).not.toContain("因插话提前结束等待");
  } finally {
    await session.close(ctx);
    await turn.catch(() => {});
  }
});

it("does not cancel other tools and rejects wait wake intent if SDK admission rejects", async () => {
  const started = deferred<void>();
  const allowTool = deferred<void>();
  let toolSignal: AbortSignal | undefined;
  const session = await open([
    fauxAssistantMessage(fauxToolCall("other", {}, { id: "other-1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("finished other tool"),
  ], [{ ...wait, name: "other", parameters: { type: "object", properties: {} }, execute: async (_id, _args, signal) => {
    toolSignal = signal;
    started.resolve();
    await allowTool.promise;
    return { content: [{ type: "text", text: "OTHER-OK" }], details: {} };
  } }]);
  const turn = session.prompt("start", undefined, new DurableEventStream(), ctx);
  void turn.catch(() => {});
  try {
    await started.promise;
    await session.steer("OTHER-STEER", ctx, { wakeWait: true });
    expect(toolSignal?.aborted).toBe(false);
    allowTool.resolve();
    await turn;
    await expect(session.steer("IDLE-STEER", ctx, { wakeWait: true })).rejects.toThrow();
    const entries = await transcript(session);
    expect(entries).toContain("OTHER-OK");
    expect(entries).toContain("OTHER-STEER");
    expect(entries).not.toContain("IDLE-STEER");
  } finally {
    allowTool.resolve();
    await session.close(ctx);
    await turn.catch(() => {});
  }
});

it("ends a condition wait when Steer arrives between probes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "otter-wait-gap-"));
  const connector = waitConnectorFixture(dir);
  await writeFile(path.join(dir, "pending.cjs"), "process.exitCode = 1;");
  const schedule = vi.spyOn(globalThis, "setTimeout");
  const session = await open([longWait("poll-gap", "node pending.cjs"), fauxAssistantMessage("polling interrupted")], [waitForRole("big", connector)]);
  const turn = session.prompt("start", undefined, new DurableEventStream(), ctx);
  void turn.catch(() => {});
  try {
    await vi.waitFor(() => {
      const pollingStarted = schedule.mock.calls.some(([, delay]) => delay === 10_000);
      expect(pollingStarted).toBe(true);
    });
    await session.steer("POLL-GAP", ctx, { wakeWait: true });
    await turn;
    expect(await transcript(session)).toContain('"text":"因插话提前结束等待，还没确认检查结果。"');
  } finally {
    schedule.mockRestore();
    await session.close(ctx);
    await turn.catch(() => {});
    await connector.shutdown();
    await rm(dir, { force: true, recursive: true });
  }
});

it("lets the SDK place two queued user Steers once each; a clean next invoke completes a normal wait", async () => {
  const generating = deferred<void>();
  const allowWait = deferred<void>();
  const modelRequests: string[] = [];
  const dir = await mkdtemp(path.join(tmpdir(), "otter-wait-next-"));
  const connector = waitConnectorFixture(dir);
  const session = await open([
    async () => {
      generating.resolve();
      await allowWait.promise;
      return longWait("first-wait");
    },
    ({ messages }) => {
      modelRequests.push(JSON.stringify(messages));
      return longWait("second-wait");
    },
    ({ messages }) => {
      modelRequests.push(JSON.stringify(messages));
      return fauxAssistantMessage("both Steers seen");
    },
    longWait("naturally-ready", "node --version"),
    fauxAssistantMessage("condition ready in next invoke"),
  ], [waitForRole("big", connector)]);
  const turn = session.prompt("start", undefined, new DurableEventStream(), ctx);
  void turn.catch(() => {});
  try {
    await generating.promise;
    await session.steer("WAKE-FIRST", ctx, { wakeWait: true });
    await session.steer("WAKE-SECOND", ctx, { wakeWait: true });
    allowWait.resolve();
    await turn;
    expect(modelRequests[0]).toContain("WAKE-FIRST");
    expect(modelRequests[0]).not.toContain("WAKE-SECOND");
    expect(modelRequests[1]?.match(/WAKE-SECOND/g)).toHaveLength(1);
    await session.prompt("new turn", undefined, new DurableEventStream(), ctx);
    const entries = await transcript(session);
    expect(entries).toContain("until 条件通过");
    expect(entries).toContain("condition ready in next invoke");
  } finally {
    allowWait.resolve();
    await session.close(ctx);
    await turn.catch(() => {});
    await connector.shutdown();
    await rm(dir, { force: true, recursive: true });
  }
});

it("does not turn a wake-only read failure into an admission failure or duplicate delivery", async () => {
  const started = deferred<void>();
  const sawAdmission = deferred<string>();
  const session = await open([
    longWait("failed-inbox-read"),
    ({ messages }) => {
      sawAdmission.resolve(JSON.stringify(messages));
      return fauxAssistantMessage("acknowledged first Steer");
    },
    fauxAssistantMessage("acknowledged second Steer"),
  ], [{ ...wait, execute: (...args) => {
    const running = wait.execute(...args);
    started.resolve();
    return running;
  } }]);
  const turn = session.prompt("start", undefined, new DurableEventStream(), ctx);
  void turn.catch(() => {});
  try {
    await started.promise;
    // Inject failure only in the optional inbox read, not in the real SDK submit.
    const harness = (session as unknown as { harness: Harness }).harness;
    const read = vi.spyOn(harness, "snapshot").mockRejectedValueOnce(new Error("inbox unavailable"));
    try {
      await expect(session.steer("ADMITTED-ONCE", ctx, { wakeWait: true })).resolves.toBeUndefined();
    } finally {
      read.mockRestore();
    }
    await session.steer("RECHECK-INBOX", ctx, { wakeWait: true });
    expect((await sawAdmission.promise).match(/ADMITTED-ONCE/g)).toHaveLength(1);
    await turn;
  } finally {
    await session.close(ctx);
    await turn.catch(() => {});
  }
});
