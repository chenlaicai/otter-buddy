import { FeishuMessageProcessor } from "@interface-adapters/feishu/message-processor";
import { WeixinMessageProcessor } from "@interface-adapters/weixin/message-processor";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import Database from "better-sqlite3";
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
let sendEntry: SendEntry;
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
  sendEntry = new SendEntry(entries, invokes, otters, convRepo, { logger });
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

async function postFile(name: string): Promise<Response> {
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array(bytes)], name, { type: "application/octet-stream" }));
  return app.request(`/conversations/${conversationId}/attachments`, { method: "POST", body: fd });
}

async function upload(name: string): Promise<string> {
  const response = await postFile(name);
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

it("同字节不同原名保留两条引用；关闭通用准入后，已有消息仍能按原名安全下载", async () => {
  const names = ["预算 (终版).xlsx", "预算 终版.xlsx"];
  const ids = [await upload(names[0]), await upload(names[1])];
  expect(ids[0]).not.toBe(ids[1]);
  expect((await send(ids, "steer", "")).status).toBe(200);
  const isolated = await mkdtemp(path.join(tmpdir(), "attachment-rollback-"));
  const copyRoot = path.join(isolated, "files");
  await cp(storageRoot, copyRoot, { recursive: true });
  await db.backup(path.join(isolated, "db.sqlite"));
  const copy = new Database(path.join(isolated, "db.sqlite"));
  const copyRepo = new SqliteAttachmentRepository(copy);
  const copyController = new AttachmentController(new AttachmentUploadService(copyRepo, {
    storageRoot: copyRoot, maxDocumentBytes: 20 * 1024 * 1024, maxImageBytes: 10 * 1024 * 1024,
  }, logger), copyRepo, copyRoot, logger, new SqliteConversationRepository(copy, logger));
  const copyTimeline = new EntryController(new SqliteEntryRepository(copy), logger);
  app = new Hono();
  app.post("/conversations/:id/attachments", c => copyController.upload(c));
  app.get("/conversations/:id/entries", c => copyTimeline.list(c));
  app.get("/attachments/:id", c => copyController.getById(c));
  vi.stubEnv("OTTER_WEB_GENERIC_ATTACHMENTS", "0");
  try {
    expect((await postFile("新附件.xlsx")).status).toBe(400);
    expect((await postFile("旧支持.txt")).status).toBe(201);
    expect(copy.prepare("SELECT COUNT(*) AS n FROM attachments").get()).toEqual({ n: 3 });
    const timeline = await app.request(`/conversations/${conversationId}/entries`);
    const saved = (await timeline.json() as EntriesResponseDTO).entries[0].attachments!;
    expect(saved.map(att => [att.id, att.originalName, att.sizeBytes])).toEqual(ids.map((id, i) => [id, names[i], bytes.length]));
    for (const att of saved) {
      const download = await app.request(`/attachments/${att.id}`);
      expect(download.status).toBe(200);
      expect(download.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(download.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(download.headers.get("Cache-Control")).toBe("private, no-store");
      const header = download.headers.get("Content-Disposition")!;
      expect(header).toMatch(/^attachment; filename\*=UTF-8''/);
      expect(decodeURIComponent(header.split("''")[1])).toBe(att.originalName);
      expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
    }
  } finally {
    vi.unstubAllEnvs();
    copy.close();
    await rm(isolated, { recursive: true, force: true });
  }
});

it("同一 multipart 按文件部件绑定显示名；旧格式不解码字面转义，异常元数据不落库", async () => {
  const fd = new FormData();
  const blob = new Blob([bytes]);
  fd.append("files", blob, "旧 %22报价%22.xlsx");
  const names = ['目录/报价 "初稿".xlsx', "报价 %22初稿%22.xlsx"];
  for (const original of names) fd.append(`files.name.v1.${encodeURIComponent(original)}`, blob, "not-the-original.xlsx");
  fd.append("files.name.v1.%ZZ", blob, "bad.xlsx");
  fd.append(`files.name.v1.${"x".repeat(256)}`, blob, "long.xlsx");
  const response = await app.request(`/conversations/${conversationId}/attachments`, { method: "POST", body: fd });
  expect(response.status).toBe(201);
  const { attachments, errors } = await response.json() as {
    attachments: Array<{ id: string; originalName: string }>; errors: Array<{ error: string }>;
  };
  expect(errors.map(x => x.error)).toEqual(["附件显示名无效", "附件显示名无效"]);
  expect(attachments.map(x => x.originalName).sort()).toEqual(['报价 "初稿".xlsx', "报价 %22初稿%22.xlsx", "旧 %22报价%22.xlsx"].sort());
  expect(new Set(attachments.map(x => x.id)).size).toBe(3);
  expect(db.prepare("SELECT COUNT(*) AS n FROM attachments").get()).toEqual({ n: 3 });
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

it.each(["feishu", "weixin"] as const)("%s：附件按序可见；绑定失败仍送达文字且无部分绑定", async source => {
  const first = await upload("first.txt");
  const second = await upload("second.txt");
  const submit = (body: string, attachmentIds: string[]) => sendEntry.sendUserEntry({
    conversationId, senderId: "im-user", source, body, attachmentIds, talkingStonePassedTo: [otterId],
  });
  const { entry } = await submit("正常附带文件", [second, first, second]);
  expect(entry.attachments?.map(a => a.id)).toEqual([second, first]);
  expect((await entries.getEntryById(entry.id))?.attachments?.map(a => a.id)).toEqual([second, first]);

  // The second bind fails after the first insert on a real database.
  const { entry: text, talkingStonePassedTo } = await submit("附件失败也要送达的文字", [first, "missing-id"]);
  expect(talkingStonePassedTo).toEqual([otterId]);
  expect(await entries.getEntryById(text.id)).toMatchObject({ body: "附件失败也要送达的文字", yieldTargets: [otterId], source });
  expect(text.attachments ?? []).toEqual([]);
  expect(db.prepare("SELECT attachment_id FROM entry_attachments WHERE entry_id = ?").all(text.id)).toEqual([]);
  expect(db.prepare("SELECT body FROM entries_fts WHERE entry_id = ?").get(text.id)).toEqual({ body: text.body });
  expect(db.prepare("SELECT attachment_intent_json FROM memory_projection_outbox WHERE entry_id = ?").get(text.id))
    .toEqual({ attachment_intent_json: "[]" });
});

it.each(["feishu", "weixin"] as const)("%s 处理器：派发和广播只含实际提交的附件", async source => {
  const { default: sharp } = await import("sharp");
  const png = await Promise.all(["#aabbcc", "#223355"].map(background =>
    sharp({ create: { width: 12, height: 12, channels: 3, background } }).png().toBuffer()));
  const attachmentUpload = new AttachmentUploadService(attachmentRepo, {
    storageRoot, maxDocumentBytes: 1024 * 1024, maxImageBytes: 1024 * 1024,
  }, logger);
  const attachmentInjection = new AttachmentInjectionService({ attachmentRepo, storageRoot, logger });
  const dispatch = vi.fn().mockResolvedValue({});
  const broadcaster = new MessageBroadcaster(logger);
  const events = vi.fn();
  broadcaster.subscribeEvents(conversationId, events);
  const common = {
    manageConnection: { ensureConnection: async () => ({ id: "test" }), getCurrentConversation: async () => ({ id: conversationId }), noteChatId: async () => {} },
    sendEntry: { sendUserEntry: (input: Parameters<SendEntry["sendUserEntry"]>[0]) =>
      sendEntry.sendUserEntry({ ...input, talkingStonePassedTo: [otterId] }) },
    attachmentUpload, attachmentInjection, messageBroadcaster: broadcaster,
    agentDispatchService: { dispatch }, logger,
  };
  const text = "请看这两张图";
  const feishu = new FeishuMessageProcessor({ ...common, feishuGateway: {},
    feishuResource: { downloadMessageResource: async (_id: string, key: string) => ({ fileName: `${key}.png`, buffer: png[Number(key)] }) },
  } as unknown as ConstructorParameters<typeof FeishuMessageProcessor>[0]);
  const weixin = new WeixinMessageProcessor({ ...common, botAccountId: "test", partnerResolver: { configured: false },
    mediaGateway: { downloadMediaItem: async (item: { image_item: { media: { encrypt_query_param: string } } }) => {
      const key = item.image_item.media.encrypt_query_param;
      return { fileName: `${key}.png`, mimeType: "image/png", buffer: png[Number(key)] };
    } },
  } as unknown as ConstructorParameters<typeof WeixinMessageProcessor>[0]);
  const submit = () => source === "feishu"
    ? feishu.process({ chatId: "test", senderId: "im-user", messageId: "fixture", text,
        media: { type: "post", postItems: ["1", "0"].map(key => ({ kind: "image", key })) } })
    : weixin.process({ fromUserId: "im-user", body: text, raw: { item_list: ["1", "0"].map(key => ({ type: 2,
        image_item: { aeskey: Buffer.alloc(16).toString("hex"), media: { encrypt_query_param: key } } })) } });

  for (const fail of [true, false]) {
    dispatch.mockClear(); events.mockClear();
    if (fail) db.exec("CREATE TRIGGER fixture_second_attachment_failure BEFORE INSERT ON entry_attachments WHEN NEW.sequence_num = 1 BEGIN SELECT RAISE(IGNORE); END");
    else db.exec("DROP TRIGGER fixture_second_attachment_failure");
    await submit();
    const sent = dispatch.mock.calls[0]?.[0];
    expect(sent).toMatchObject({ userMessageContent: text, resolvedTargets: [otterId] });
    const stored = await entries.getEntryById(sent.messageId);
    expect(stored).toMatchObject({ body: text, yieldTargets: [otterId], source });
    const event = events.mock.calls[0]?.[0];
    expect(event).toMatchObject({ event: "entry.user", data: { entryId: sent.messageId, body: text, yieldTargets: [otterId] } });
    const attachments = stored?.attachments ?? [];
    expect(event.data.attachments ?? []).toEqual(attachments);
    if (fail) {
      expect(attachments).toEqual([]);
      expect(sent.injection).toBeUndefined();
    } else {
      const prefix = source === "feishu" ? "feishu-" : "";
      expect(attachments.map(a => a.originalName)).toEqual([`${prefix}1.png`, `${prefix}0.png`]);
      const blobs = await Promise.all(attachments.map(async a => Buffer.from(await (await app.request(`/attachments/${a.id}`)).arrayBuffer()).toString("base64")));
      expect(sent.injection?.images?.map((im: { data: string }) => im.data)).toEqual(blobs);
    }
  }
});

it.runIf(Boolean(process.env.ATTACHMENT_BROWSER_TEST))("Chrome：误认成音频的普通日志仍可下载，真图片和语音保持预览", async () => {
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
      const name = "浏览器日志（归档）.log";
      const logBytes = Buffer.from("ID3 diagnostic log, not an audio file\n");
      const quoteNames = ['报价 "初稿".xlsx', '报价 %22初稿%22.xlsx'];
      const quoteBytes = Buffer.from("same bytes, different filenames\n");
      await page.goto(`${origin}/conversation/${conversationId}`);
      const { default: sharp } = await import("sharp");
      const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#2266aa" } }).png().toBuffer();
      const wav = Buffer.alloc(44 + 1600);
      wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
      wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(1600, 40);
      await page.locator('input[type=file]').setInputFiles([
        { name, mimeType: "text/plain", buffer: logBytes },
        { name: "真图片.png", mimeType: "application/octet-stream", buffer: png },
        { name: "真语音.wav", mimeType: "application/octet-stream", buffer: wav },
        ...quoteNames.map(name => ({ name, mimeType: "application/octet-stream", buffer: quoteBytes })),
      ], { timeout: 5000 });
      const sentPromise = page.waitForResponse((response: { request(): { method(): string }; url(): string }) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/messages"), { timeout: 5000 });
      await page.locator('button[title^="发送（steer"]').click({ timeout: 5000 });
      const browserSent = await sentPromise;
      expect(browserSent.status(), browserSent.ok() ? undefined : await browserSent.text()).toBe(200);
      await vi.waitFor(async () => expect((await entries.getEntries(conversationId))[0]?.attachments?.map(a => a.originalName)).toEqual([name, "真图片.png", "真语音.wav", ...quoteNames]));
      await page.reload();
      const link = page.getByRole("link", { name: new RegExp(name) });
      await link.waitFor({ state: "visible", timeout: 5000 });
      // Legacy magic-byte classification still exposes the player. Download must not depend on it.
      const saved = (await entries.getEntries(conversationId))[0].attachments!;
      const audio = page.locator(`audio[controls][src*="${saved[2].id}"]`);
      await audio.waitFor({ state: "visible" });
      await audio.evaluate((node: { load(): void }) => node.load());
      await vi.waitFor(async () => {
        const duration = await audio.evaluate((node: { duration: number }) => node.duration);
        expect(Number.isFinite(duration) && duration > 0).toBe(true);
      }, { timeout: 5000 });
      const image = page.getByRole("img", { name: "真图片.png", exact: true });
      await image.waitFor({ state: "visible" });
      await vi.waitFor(async () => {
        expect(await image.evaluate((node: { naturalWidth: number }) => node.naturalWidth)).toBeGreaterThan(0);
      }, { timeout: 5000 });
      expect(await link.getAttribute("download")).toBe(name);
      const downloadPromise = page.waitForEvent("download", { timeout: 5000 });
      await link.click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(name);
      expect(await readFile(await download.path())).toEqual(logBytes);
      const pair = saved.slice(3);
      expect(pair[0].id).not.toBe(pair[1].id);
      for (const [i, originalName] of quoteNames.entries()) {
        const anchor = page.getByRole("link", { name: `下载 ${originalName}`, exact: true });
        expect(await anchor.getAttribute("download")).toBe(originalName);
        const href = await anchor.getAttribute("href");
        expect(href).toContain(pair[i].id);
        const response = await page.request.get(new URL(href!, origin).href);
        expect(response.status()).toBe(200);
        expect(decodeURIComponent(response.headers()["content-disposition"].split("''")[1])).toBe(originalName);
        expect(await response.body()).toEqual(quoteBytes);
      }
      const screenshot = process.env.ATTACHMENT_BROWSER_SCREENSHOT;
      if (screenshot) await page.screenshot({ path: screenshot });
    } finally { await browser.close(); }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  }
}, 40_000);
