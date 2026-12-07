import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";
import { SqliteAttachmentRepository } from "@frameworks/db/attachment/sqlite-attachment-repository";
import { SqliteConversationRepository } from "@frameworks/db/conversation/sqlite-conversation-repository";
import { SqliteEntryRepository } from "@frameworks/db/conversation/sqlite-entry-repository";
import { SqliteInvokeRepository } from "@frameworks/db/conversation/sqlite-invoke-repository";
import { SqliteOtterRepository } from "@frameworks/db/otter/sqlite-otter-repository";
import { AttachmentController } from "@interface-adapters/http/controllers/attachment-controller";
import { EntryController } from "@interface-adapters/http/controllers/entry-controller";
import { MessageController } from "@interface-adapters/http/controllers/message-controller";
import { AttachmentUploadService } from "@usecases/conversation/attachment-upload-service";
import { AttachmentInjectionService } from "@usecases/conversation/attachment-injection-service";
import { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import { SendEntry } from "@usecases/conversation/send-entry";
import { SignalRouter } from "@usecases/conversation/signal-router";
import { QueryOtter } from "@usecases/otter/query-otter";
import { MessageBroadcaster } from "@usecases/im/message-broadcaster";
import type { EntriesResponseDTO, UploadAttachmentResponseDTO } from "@contract/api";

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
let broadcasting: string[];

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
  cold = []; broadcasting = [];
  const router = new SignalRouter({ conversationRepo: convRepo, queryOtter, logger, entryRepo: entries, dispatchChainEngine: chain,
    invokeFn: async input => { cold.push(input.userMessageContent); return { messageId: "invoke-stub" }; },
    factory: {
      isRunning: () => false,
      steerSession: async () => true,
      followUp: async () => true,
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

it("普通文件可随纯附件消息发送，从历史查到引用后按原名下载原字节", async () => {
  const id = await upload("每日 统计.xlsx");
  expect((await send([id], "steer", "")).status).toBe(200);
  const timeline = await app.request(`/conversations/${conversationId}/entries`);
  const saved = (await timeline.json() as EntriesResponseDTO).entries[0].attachments![0];
  expect(saved).toMatchObject({ id, originalName: "每日 统计.xlsx", sizeBytes: bytes.length });
  const download = await app.request(`/attachments/${saved.id}`);
  expect(download.status).toBe(200);
  expect(download.headers.get("Content-Disposition")).toContain(encodeURIComponent(saved.originalName));
  expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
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
  expect(db.prepare("SELECT attachment_intent_json FROM memory_projection_outbox").get()).toEqual({ attachment_intent_json: JSON.stringify([b, a]) });
});

it.runIf(Boolean(process.env.ATTACHMENT_BROWSER_TEST))("Chrome 聊天选择同一个文件 → 发言 → 刷新下载", async () => {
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
      const downloadPromise = page.waitForEvent("download", { timeout: 5000 });
      await link.click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(name);
      expect(await readFile(await download.path())).toEqual(bytes);
      const screenshot = process.env.ATTACHMENT_BROWSER_SCREENSHOT;
      if (screenshot) await page.screenshot({ path: screenshot });
    } finally { await browser.close(); }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  }
});
