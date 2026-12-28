import type { ReplyReaderPageDTO, ReplyReaderWindowDTO } from "@contract/api/entry";
import { migrateDatabase } from "@frameworks/db/migration";
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { EntryController } from "@interface-adapters/http/controllers/entry-controller";
import { SqliteEntryRepository } from "@frameworks/db/conversation/sqlite-entry-repository";
import type { Entry } from "@entities/conversation/entry";
import { createTestDb } from "../helpers/db";
import { createTestLogger } from "../helpers/logger";

const now = "2026-12-15T02:00:00Z";

function entry(id: string, conversationId: string, patch?: Partial<Entry>): Entry {
  return {
    id, conversationId, sequenceNum: 0, entryType: "user", senderType: "user", senderId: "same-display-identity",
    body: id, invokeId: null, yieldTargets: null, status: "completed", source: "web", metadata: { authoredByUserId: "owner" },
    senderName: "同名", contextTokens: null, contextTokensMax: null, createdAt: now, completedAt: now, ...patch,
  };
}

describe("reply reader identity, page and bounded anchor", () => {
  it("scopes reads and atomic links; never guesses authors from a display identity", async () => {
    const db = createTestDb();
    try {
      for (const id of ["local", "foreign"]) db.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES (?,?,'active',?,?)").run(id, id, now, now);
      const repo = new SqliteEntryRepository(db);
      const app = new Hono();
      app.use("*", (c, next) => {
        const role = c.req.header("x-fixture-role") === "guest" ? "guest" : "admin";
        c.set("identity" as never, { role, userId: "owner" });
        return next();
      });
      const controller = new EntryController(repo, createTestLogger());
      app.get("/api/conversations/:id/reply-reader", c => controller.replyReader(c));
      const read = (query: string, headers?: Record<string, string>) => app.request(`/api/conversations/local/reply-reader?${query}`, { headers });
      await repo.createEntryAtomic(entry("old-anchor", "local", { body: "原话\n```html-card-play\n<script>alert(1)</script>\n```" }));
      await repo.createEntryAtomic(entry("foreign-anchor", "foreign"));
      await repo.createEntryAtomic(entry("other-human", "local", { metadata: { authoredByUserId: "other" } }));
      await repo.createEntryAtomic(entry("legacy", "local", { metadata: null }));
      for (let i = 0; i < 24; i++) await repo.createEntryAtomic(entry(`mine-${i}`, "local"));
      const speech = { entryType: "speak" as const, senderType: "otter" as const, source: null, metadata: null };
      await repo.createEntryAtomic(entry("response", "local", { ...speech, replyOrigin: { kind: "declared_reply", entryId: "old-anchor" } }));
      const invalid = await repo.createEntryAtomic(entry("not-crossed", "local", { ...speech, replyOrigin: { kind: "declared_reply", entryId: "foreign-anchor" } }));
      expect(invalid.body).toBe("not-crossed");
      expect(invalid.replyOrigin).toBeUndefined();

      const first = await (await read("mode=mine&senderId=other")).json() as ReplyReaderPageDTO;
      expect(first.items).toHaveLength(20);
      const second = await (await read(`mode=mine&cursor=${first.next}`)).json() as ReplyReaderPageDTO;
      expect(second.items.map(row => row.id)).toEqual(["mine-3", "mine-2", "mine-1", "mine-0", "old-anchor"]);
      expect((await read("mode=window&target=foreign-anchor")).status).toBe(404);
      expect((await read("mode=window&target=old-anchor", { "x-fixture-role": "guest" })).status).toBe(403);
      const window = await (await read("mode=window&target=old-anchor")).json() as ReplyReaderWindowDTO;
      expect(window.anchor).toMatchObject({ id: "old-anchor", mine: true, text: "原话\n[卡片]" });
      expect(window.around.length).toBeLessThanOrEqual(9);
      const related = await (await read("mode=related&target=old-anchor")).json() as ReplyReaderPageDTO;
      expect(related.items).toMatchObject([{ id: "response", kind: "declared_reply" }]);
      expect((await (await read("mode=previews&ids=old-anchor,foreign-anchor")).json() as ReplyReaderPageDTO).items).toMatchObject([{ id: "old-anchor" }]);
    } finally { db.close(); }
  });
});

it("migrates a populated pre-origin entries table idempotently and retains unknown rows without labels", async () => {
  const db = createTestDb();
  try {
    db.exec(`DROP INDEX idx_entries_reply_origin;
      ALTER TABLE entries DROP COLUMN reply_origin_kind;
      ALTER TABLE entries DROP COLUMN reply_origin_target_id;
      INSERT INTO conversations(id,title,status) VALUES ('upgrade','upgrade','active');
      INSERT INTO entries(id,conversation_id,sequence_num,entry_type,body) VALUES ('old','upgrade',1,'speak','旧正文');`);
    migrateDatabase(db, createTestLogger());
    migrateDatabase(db, createTestLogger());
    const existing = await new SqliteEntryRepository(db).getEntryById("old");
    expect(existing?.body).toBe("旧正文");
    expect(existing?.replyOrigin).toBeUndefined();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_entries_reply_origin'").get()).toBeTruthy();
  } finally { db.close(); }
});
