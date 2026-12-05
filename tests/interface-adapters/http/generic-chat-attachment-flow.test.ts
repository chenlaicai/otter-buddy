import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolDiagnostic, ToolExecutionApi } from "@earendil-works/pi-durable";
import { createMachineScopedCodingTools } from "@frameworks/agent/machine-scoped-coding-tools";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";
import { createRemoteLoopback, type RemoteLoopbackStack } from "../../helpers/remote-loopback";
import { SqliteAttachmentRepository } from "@frameworks/db/attachment/sqlite-attachment-repository";
import { SqliteConversationRepository } from "@frameworks/db/conversation/sqlite-conversation-repository";
import { SqliteEntryRepository } from "@frameworks/db/conversation/sqlite-entry-repository";
import { SqliteInvokeRepository } from "@frameworks/db/conversation/sqlite-invoke-repository";
import { SqliteOtterRepository } from "@frameworks/db/otter/sqlite-otter-repository";
import { getOtterToolNamesForType } from "@frameworks/agent/session-helpers";
import { AttachmentController } from "@interface-adapters/http/controllers/attachment-controller";
import { EntryController } from "@interface-adapters/http/controllers/entry-controller";
import { MessageController } from "@interface-adapters/http/controllers/message-controller";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import { AttachmentUploadService } from "@usecases/conversation/attachment-upload-service";
import { AttachmentInjectionService } from "@usecases/conversation/attachment-injection-service";
import { AttachmentFetchService } from "@usecases/conversation/attachment-fetch-service";
import { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import { SendEntry } from "@usecases/conversation/send-entry";
import { SignalRouter } from "@usecases/conversation/signal-router";
import { QueryOtter } from "@usecases/otter/query-otter";
import { MessageBroadcaster } from "@usecases/im/message-broadcaster";
import { ExecutionMachineRegistry } from "@usecases/execution/execution-machine-registry";
import type { EntriesResponseDTO, UploadAttachmentResponseDTO } from "@contract/api";
import type { ToolContext } from "@usecases/ports/agent-tools";

vi.setConfig({ testTimeout: 20_000 });
const bytes = Buffer.from("harmless attachment fixture\n".repeat(6000));
const logger = createTestLogger();
const otterId = "small-attachment-test";
const conversationId = "normal-conversation";
const now = new Date().toISOString();
let db: ReturnType<typeof createTestDb>;
let storageRoot: string;
let app: Hono;
let entries: SqliteEntryRepository;
let attachmentRepo: SqliteAttachmentRepository;
let chain: DispatchChainEngine;
let cold: string[];
let hot: { text: string; scope?: string }[];
let broadcasting: string[];
let running = false;
const devices: RemoteLoopbackStack[] = [];

beforeEach(async () => {
  db = createTestDb();
  storageRoot = await mkdtemp(path.join(tmpdir(), "chat-attachment-flow-"));
  attachmentRepo = new SqliteAttachmentRepository(db);
  entries = new SqliteEntryRepository(db);
  const convRepo = new SqliteConversationRepository(db, logger);
  for (const id of [conversationId, "another-conversation"]) {
    await convRepo.create({ id, title: id, kind: "normal", status: "active", summary: null, pinned: false,
      workspaceDir: null, completedAt: null, archivedAt: null, createdAt: now, updatedAt: now });
  }
  const otters = new SqliteOtterRepository(db);
  await otters.createOtter({ id: otterId, name: "小獭", type: "small", status: "active", role: null, color: null,
    parentOtterId: null, createdAt: now, dissolvedAt: null });
  await convRepo.createParticipant({ id: "member", conversationId, otterId, status: "active", createdAt: now, leftAt: null });
  db.prepare("UPDATE conversation_participants SET last_read_seq = 0 WHERE id = 'member'").run();
  const queryOtter = new QueryOtter(otters);
  const invokes = new SqliteInvokeRepository(db);
  const sendEntry = new SendEntry(entries, invokes, otters, convRepo, { logger });
  chain = new DispatchChainEngine({ conversationRepo: convRepo, queryOtter, logger, entryRepo: entries });
  cold = []; hot = []; broadcasting = []; running = false;
  const router = new SignalRouter({ conversationRepo: convRepo, queryOtter, logger, entryRepo: entries, dispatchChainEngine: chain,
    invokeFn: async input => { cold.push(input.userMessageContent); return { messageId: "invoke-stub" }; },
    factory: {
      isRunning: () => running,
      steerSession: async (_id, text, options) => { hot.push({ text, scope: options?.requiredConversationId }); return true; },
      followUp: async (_id, text, scope) => { hot.push({ text, scope }); return true; },
    },
  });
  const broadcaster = new MessageBroadcaster(logger);
  broadcaster.subscribeEvents(conversationId, event => broadcasting.push(event.event));
  const injection = new AttachmentInjectionService({ attachmentRepo, storageRoot, logger });
  const messages = new MessageController(null as never, null as never, null as never, logger, queryOtter,
    chain, broadcaster, undefined, injection, router, sendEntry, entries, invokes);
  const attachment = new AttachmentController(new AttachmentUploadService(attachmentRepo, {
    storageRoot, maxDocumentBytes: 20 * 1024 * 1024, maxImageBytes: 10 * 1024 * 1024,
  }, logger), attachmentRepo, storageRoot, logger, convRepo);
  const timeline = new EntryController(entries, logger);
  app = new Hono();
  app.post("/conversations/:id/attachments", c => attachment.upload(c));
  app.post("/conversations/:id/messages", c => messages.sendMessage(c));
  app.get("/conversations/:id/entries", c => timeline.list(c));
  app.get("/attachments/:id", c => attachment.getById(c));
});

afterEach(async () => {
  await Promise.all(devices.splice(0).map(device => device.cleanup()));
  db.close();
  await rm(storageRoot, { recursive: true, force: true });
});

async function upload(name: string): Promise<string> {
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array(bytes)], name, { type: "application/octet-stream" }));
  const response = await app.request(`/conversations/${conversationId}/attachments`, { method: "POST", body: fd });
  expect(response.status).toBe(201);
  return (await response.json() as UploadAttachmentResponseDTO).attachments[0].id;
}

async function send(attachmentIds: string[], mode = "steer", body = "请看资料") {
  const response = await app.request(`/conversations/${conversationId}/messages`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ senderId: "user", talkingStonePassedTo: [otterId], body, mode, attachmentIds }),
  });
  await response.text();
  return response;
}

async function deviceTool({ older = false } = {}) {
  const device = await createRemoteLoopback({ stageAttachments: !older });
  devices.push(device);
  const machines = new ExecutionMachineRegistry();
  machines.register(device.machine);
  const ctx: ToolContext = { conversationId, otterId, otterType: "small", client: null as never, currentMessageId: "fixture",
    listExecutionMachines: async () => ({ machines: [
      { id: device.machine.id, name: device.machine.name, online: true, lastSeenAt: null },
      { id: "offline-device", name: "离线机", online: false, lastSeenAt: null },
    ] }),
    attachmentFetch: new AttachmentFetchService(attachmentRepo, storageRoot, machines),
  };
  const registered = createTools(ctx);
  const names = registered.map(tool => tool.name);
  const allowed = getOtterToolNamesForType("small", names, process.cwd());
  expect(allowed).toContain("fetch_attachment");
  expect(getOtterToolNamesForType("big", names, process.cwd())).toContain("fetch_attachment");
  expect(getOtterToolNamesForType("night-reviewer", names, process.cwd())).not.toContain("fetch_attachment");
  expect(getOtterToolNamesForType("small", names, process.cwd(), logger, "restricted")).not.toContain("fetch_attachment");
  expect(createTools({ ...ctx, externalRestricted: true }).some(tool => tool.name === "fetch_attachment")).toBe(false);
  expect(createTools({ ...ctx, attachmentFetch: undefined }).some(tool => tool.name === "fetch_attachment")).toBe(false);
  return { ctx, device, fetch: registered.find(tool => tool.name === "fetch_attachment")! };
}

async function expectMachineRead(ctx: ToolContext, device: RemoteLoopbackStack, result: { machine: string; fileUri: string }) {
  const extension = createMachineScopedCodingTools({ machinePool: ctx.listExecutionMachines,
    resolveMachine: id => {
      expect(id).toBe(device.machine.id);
      return device.machine;
    }, sessionCwd: () => storageRoot, conversationId: () => ctx.conversationId });
  const diagnostics: ToolDiagnostic[] = [];
  // Stub only the SDK bookkeeping; the wrapper replaces env with the real connector-backed env.
  const api = { taskId: "fixture", callId: "read-attachment", conversationId, registry: {}, models: {},
    now: Date.now, output: vi.fn(), outputWindow: undefined, retainedOutput: vi.fn(),
    diagnostic: (d: ToolDiagnostic) => diagnostics.push(d), details: vi.fn(), commit: vi.fn(), memo: vi.fn(),
    agent: vi.fn(), createTask: vi.fn(), getTask: vi.fn(), waitForTask: vi.fn(), conversation: {},
    snapshot: vi.fn(), snapshotAsOf: vi.fn(), watchDoc: vi.fn(), executeTool: vi.fn() } as unknown as ToolExecutionApi<never>;
  const read = extension.tools!.find(tool => tool.name === "read")!;
  const output = await read.execute({ machine: result.machine, path: result.fileUri, limit: 2 } as never, api, BACKGROUND_CONTEXT);
  expect(output.isError).toBeFalsy();
  expect(output.structuredOutput).toBe(bytes.toString().split("\n").slice(0, 2).join("\n"));
  expect(diagnostics).toContainEqual(expect.objectContaining({ code: "execution_machine", message: expect.stringContaining(result.machine) }));
}

it("HTTP 发言并刷新后，用普通小獭的同一 ID 在指定设备取回同样的原件", async () => {
  const id = await upload("每日 统计.xlsx");
  const { ctx, device, fetch } = await deviceTool();
  const request = { attachmentId: id, machine: device.machine.id };
  const stageRoot = path.join(device.deviceDataRoot, "attachment-leases");
  const denied = await fetch.execute("not-sent", request);
  expect(denied.isError).toBe(true);
  expect(await readdir(stageRoot)).toEqual([]);
  const sent = await send([id]);
  expect(sent.status).toBe(200);
  expect(cold[0].split(id)).toHaveLength(2);
  expect(cold[0]).not.toContain("harmless attachment fixture");
  const timeline = await app.request(`/conversations/${conversationId}/entries`);
  const saved = (await timeline.json() as EntriesResponseDTO).entries[0].attachments![0];
  expect(saved).toMatchObject({ id, originalName: "每日 统计.xlsx", sizeBytes: bytes.length });
  expect(Buffer.from(await (await app.request(`/attachments/${saved.id}`)).arrayBuffer())).toEqual(bytes);

  const refused = createTools({ ...ctx, conversationId: "another-conversation" }).find(tool => tool.name === fetch.name)!;
  expect(await refused.execute("cross-conversation", request)).toEqual(denied);
  expect((await fetch.execute("offline", { ...request, machine: "offline-device" })).isError).toBe(true);
  expect(await readdir(stageRoot)).toEqual([]);
  const delivered = await fetch.execute("authorized", request);
  expect(delivered.isError).toBeFalsy();
  const result = JSON.parse(delivered.content[0].text);
  expect(result).toMatchObject({ machine: device.machine.id, originalName: saved.originalName, sizeBytes: bytes.length });
  expect(Object.keys(result).sort()).toEqual(["expiresAt", "fileUri", "machine", "originalName", "path", "sha256", "sizeBytes"]);
  expect(fileURLToPath(result.fileUri)).toBe(result.path);
  expect(await readFile(result.path)).toEqual(bytes);
  await expectMachineRead(ctx, device, result);
  expect(await readdir(stageRoot)).toHaveLength(1);
  const old = await deviceTool({ older: true });
  const unsupported = await old.fetch.execute("old", { attachmentId: id, machine: old.device.machine.id });
  expect(unsupported.isError).toBe(true);
  expect(unsupported.content[0].text).toContain("升级");
  db.prepare("UPDATE conversations SET status='archived' WHERE id = ?").run(conversationId);
  expect(await fetch.execute("archived", request)).toEqual(denied);
  expect(await readdir(stageRoot)).toHaveLength(1);
});

it("真实 SQLite 第二个绑定失败时条目、FTS、outbox 与派发都不提交；重试保序去重", async () => {
  const a = await upload("a.log"); const b = await upload("b.zip");
  expect((await send([], "steer", "")).status).toBe(400);
  db.exec(`CREATE TRIGGER fail_second_binding BEFORE INSERT ON entry_attachments
    WHEN NEW.sequence_num = 1 BEGIN SELECT RAISE(ABORT, 'fixture second binding fails'); END;`);
  expect((await send([a, b])).status).toBe(500);
  for (const table of ["entries", "entry_attachments", "entries_fts", "memory_projection_outbox"]) {
    expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  }
  expect(broadcasting).toEqual([]);
  expect(cold).toEqual([]);
  db.exec("DROP TRIGGER fail_second_binding");
  const response = await send([b, b, a]);
  const persisted = await entries.getEntryById(response.headers.get("x-otter-trigger-entry-id")!);
  expect(persisted?.attachments?.map(att => att.id)).toEqual([b, a]);
  expect(broadcasting).toContain("entry.user");
  expect(cold[0]).toContain(a);
  expect(db.prepare("SELECT attachment_intent_json FROM memory_projection_outbox").get()).toEqual({ attachment_intent_json: JSON.stringify([b, a]) });
});

it("运行中插话、排队、未读历史与已读触发回放含附件 ID，不跨会话回读", async () => {
  const id = await upload("样本.zip");
  running = true;
  const steer = await send([id]); const queue = await send([id], "followUp");
  expect(cold).toEqual([]);
  expect(hot.map(turn => turn.scope)).toEqual([conversationId, conversationId]);
  expect(hot[0].text).toContain("急讯");
  for (const { text } of hot) {
    expect(text.split(id)).toHaveLength(2);
    expect(text).not.toContain("harmless attachment fixture");
  }
  const triggerId = queue.headers.get("x-otter-trigger-entry-id")!;
  const history = await chain.buildMessageWithContext(conversationId, otterId, "next", "user", "", new Set([triggerId]), triggerId);
  expect(history.message.split(id)).toHaveLength(3); // once for each of two different messages
  const previous = steer.headers.get("x-otter-trigger-entry-id")!;
  db.prepare("UPDATE conversation_participants SET last_read_seq=99 WHERE id='member'").run();
  const replay = await chain.buildMessageWithContext(conversationId, otterId, "replay", "user", "", undefined, previous);
  expect(replay.message.split(id)).toHaveLength(2);
  expect(replay.message).toContain("历史 ·");
  const cross = await chain.buildMessageWithContext("another-conversation", otterId, "other", "user", "", undefined, previous);
  expect(cross.message).not.toContain(id);
});

it("取件期间归档或传输失败都不返路径，已写副本释放", async () => {
  const id = await upload("copy-check.log");
  expect((await send([id])).status).toBe(200);
  const { device, ctx } = await deviceTool();
  const stageRoot = path.join(device.deviceDataRoot, "attachment-leases");
  const makeFetch = (intercept: (phase: string) => void) => createTools({ ...ctx,
    attachmentFetch: new AttachmentFetchService(attachmentRepo, storageRoot, {
      run: async (action, machine, options) => {
        if (machine !== device.machine.id) throw new Error("wrong test device");
        if (action.type === "file.stageAttachment" && "phase" in action.input) intercept(action.input.phase as string);
        return device.machine.run(action, machine, options);
      },
    }),
  }).find(tool => tool.name === "fetch_attachment")!;
  const request = { attachmentId: id, machine: device.machine.id };
  const interrupted = makeFetch(phase => { if (phase === "finish") throw new Error("fixture transport interrupted"); });
  const interruptedOutput = await interrupted.execute("transport-abort", request);
  expect(interruptedOutput.isError).toBe(true);
  expect(interruptedOutput.content[0].text).not.toContain(stageRoot);
  expect(await readdir(stageRoot)).toEqual([]);

  const archived = makeFetch(phase => {
    if (phase === "finish") db.prepare("UPDATE conversations SET status='archived' WHERE id = ?").run(conversationId);
  });
  const archiveOutput = await archived.execute("archive-mid-transfer", request);
  expect(archiveOutput.isError).toBe(true);
  expect(archiveOutput.content[0].text).not.toContain(stageRoot);
  expect(await readdir(stageRoot)).toEqual([]);
});

it("非用户条目、未完成条目及非普通会话不能建立读取授权", async () => {
  const source = await upload("spec.log");
  const { device, fetch } = await deviceTool();
  const response = await send([source]);
  const id = response.headers.get("x-otter-trigger-entry-id")!;
  const request = { attachmentId: source, machine: device.machine.id };
  db.prepare("UPDATE entries SET sender_type = 'otter' WHERE id = ?").run(id);
  const denied = await fetch.execute("otter-authored", request);
  expect(denied.isError).toBe(true);
  db.prepare("UPDATE entries SET sender_type = 'user', status = 'streaming' WHERE id = ?").run(id);
  expect(await fetch.execute("streaming", request)).toEqual(denied);
  db.prepare("UPDATE entries SET status = 'completed' WHERE id = ?").run(id);
  db.prepare("UPDATE conversations SET kind='external' WHERE id = ?").run(conversationId);
  expect(await fetch.execute("external", request)).toEqual(denied);
  expect(await readdir(path.join(device.deviceDataRoot, "attachment-leases"))).toEqual([]);
});

it.runIf(Boolean(process.env.ATTACHMENT_BROWSER_TEST))("Chrome 聊天选择同一个文件 → 发言 → 刷新下载 → 小獭取回原件", async () => {
  // This opt-in uses the existing Web dependency and a loopback server scoped to this fixture.
  const loadWeb = createRequire(path.resolve("web/package.json"));
  const { chromium } = loadWeb("@playwright/test");
  const host = new Hono();
  host.route("/api", app);
  const conversation = { id: conversationId, title: "附件浏览器自查", status: "active", kind: "normal", createdAt: now,
    updatedAt: now, completedAt: null, archivedAt: null, otterIds: [], unreadCount: 0, activityStatus: "idle" };
  host.get("/api/auth/session", c => c.json({ ok: true, identity: { userId: "user", role: "owner" } }));
  host.get("/api/conversations", c => c.json({ items: [conversation], total: 1 }));
  host.get("/api/conversations/:id", c => c.json(conversation));
  host.get("/api/conversations/:id/participants", c => c.json([]));
  host.get("/api/conversations/:id/invokes", c => c.json({ invokes: [], hasMore: false }));
  host.get("/api/conversations/:id/unread", c => c.json({ unreadCount: 0, lastReadSeq: 0 }));
  host.get("/api/conversations/:id/key-resources", c => c.json({ resources: [] }));
  host.get("/api/settings", c => c.json({ userName: "测试搭档", models: [], assistantWebEnabled: false }));
  host.all("/api/*", c => c.body(null, 204));
  host.use("*", serveStatic({ root: "./web/dist" }));
  host.get("*", async c => c.html(await readFile("web/dist/index.html", "utf8")));
  const server = serve({ fetch: host.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      server.once("error", reject);
      server.once("listening", () => {
        const address = server.address();
        if (!address || typeof address === "string") { reject(new Error("Browser fixture listener did not bind")); return; }
        resolve(`http://127.0.0.1:${address.port}`);
      });
    });
    const browser = await chromium.launch({ channel: "chrome", args: ["--use-mock-keychain"] });
    try {
      const page = await browser.newPage({ acceptDownloads: true });
      const name = "浏览器样本.xlsx";
      await page.goto(`${origin}/conversation/${conversationId}`);
      await page.locator('input[type=file]').setInputFiles({ name, mimeType: "application/octet-stream", buffer: bytes }, { timeout: 5000 });
      const sentPromise = page.waitForResponse((response: { request(): { method(): string }; url(): string }) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/messages"), { timeout: 5000 });
      await page.locator('button[title^="发送（steer"]').click({ timeout: 5000 });
      const browserSent = await sentPromise;
      expect(browserSent.status(), browserSent.ok() ? undefined : await browserSent.text()).toBe(200);
      await vi.waitFor(async () => expect((await entries.getEntries(conversationId))[0]?.attachments?.[0]?.originalName).toBe(name));
      await page.reload();
      const link = page.getByRole("link", { name: new RegExp(name) });
      await link.waitFor({ state: "visible", timeout: 5000 });
      const id = (await link.getAttribute("href"))!.split("/").pop()!.split("?")[0];
      const downloadPromise = page.waitForEvent("download", { timeout: 5000 });
      await link.click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(name);
      expect(await readFile(await download.path())).toEqual(bytes);
      const { ctx, device, fetch } = await deviceTool();
      const toolResult = await fetch.execute("browser-by-id", { attachmentId: id, machine: device.machine.id });
      expect(toolResult.isError).toBeFalsy();
      const result = JSON.parse(toolResult.content[0].text);
      expect(await readFile(result.path)).toEqual(bytes);
      await expectMachineRead(ctx, device, result);
      const screenshot = process.env.ATTACHMENT_BROWSER_SCREENSHOT;
      if (screenshot) await page.screenshot({ path: screenshot });
    } finally { await browser.close(); }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  }
});
