import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOtterToolClient } from "../../../../src/bootstrap/clients";
import { SqliteConversationRepository } from "@frameworks/db/conversation/sqlite-conversation-repository";
import { SqliteEntryRepository } from "@frameworks/db/conversation/sqlite-entry-repository";
import { SqliteInvokeRepository } from "@frameworks/db/conversation/sqlite-invoke-repository";
import { SqliteOtterRepository } from "@frameworks/db/otter/sqlite-otter-repository";
import { createGetMessageTool, createListMessagesTool } from "@interface-adapters/agent-runtime/tools/message-tools";
import { SendEntry } from "@usecases/conversation/send-entry";
import type { ToolContext } from "@usecases/ports/agent-tools";
import { createTestDb } from "../../../helpers/db";
import { createTestLogger } from "../../../helpers/logger";

vi.setConfig({ testTimeout: 20_000 });

const current = "synthetic-current";
const other = "synthetic-other";
const entryId = "a1b2c3d4-0000-4000-8000-000000000001";
const samePrefixId = "a1b2c3d4-0000-4000-8000-000000000002";
const foreignOnlyId = "f1e2d3c4-0000-4000-8000-000000000003";
const time = "2026-12-11T00:00:00.000Z";
const syntheticBody = "synthetic card\n```html-card\n<p>fixture</p>\n```";

describe("get_message with a conversation-scoped short anchor", () => {
  let db: ReturnType<typeof createTestDb>;
  let ctx: ToolContext;

  function seed(id: string, conversationId: string, sequenceNum: number, body: string) {
    db.prepare(`INSERT INTO entries (id, conversation_id, sequence_num, entry_type, sender_type, sender_id, body, status, created_at, completed_at)
      VALUES (?, ?, ?, 'speak', 'otter', 'synthetic-sender', ?, 'completed', ?, ?)`)
      .run(id, conversationId, sequenceNum, body, time, time);
  }

  function getMessage(messageId: unknown, extra: Record<string, unknown> = {}) {
    return createGetMessageTool(ctx).execute("synthetic-call", { messageId, ...extra });
  }

  beforeEach(() => {
    db = createTestDb();
    const conversation = db.prepare("INSERT INTO conversations (id, title) VALUES (?, ?)");
    conversation.run(current, current);
    conversation.run(other, other);
    const sendEntry = new SendEntry(new SqliteEntryRepository(db), new SqliteInvokeRepository(db),
      new SqliteOtterRepository(db), new SqliteConversationRepository(db), { logger: createTestLogger() });
    const client = buildOtterToolClient({ sendEntry } as Parameters<typeof buildOtterToolClient>[0]);
    ctx = { client, conversationId: current } as ToolContext;
    seed(entryId, current, 1, syntheticBody);
  });

  afterEach(() => db.close());

  it("returns the original fields and full card body on a unique short anchor", async () => {
    const result = await getMessage("A1B2C3D4");
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({
      id: entryId, senderType: "otter", senderId: "synthetic-sender", entryType: "speak",
      body: syntheticBody, status: "completed", sequenceNum: 1, createdAt: time, completedAt: time,
    });
  });

  it("refuses an ambiguous short anchor without exposing candidates", async () => {
    const otherBody = "synthetic ambiguous candidate";
    seed(samePrefixId, current, 2, otherBody);
    const result = await getMessage("a1b2c3d4");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("多个");
    expect(result.content[0].text).toContain("完整");
    for (const candidate of [entryId, samePrefixId, syntheticBody, otherBody]) {
      expect(JSON.stringify(result)).not.toContain(candidate);
    }
  });

  it("returns a clear not-found error for a valid prefix with no matches", async () => {
    const result = await getMessage("00000000");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("当前对话");
    expect(result.content[0].text).toContain("不存在");
  });

  it("ignores candidates and spoofed conversationId outside the tool context", async () => {
    seed(samePrefixId, other, 1, "synthetic foreign collision");
    seed(foreignOnlyId, other, 2, "synthetic foreign only");
    const result = await getMessage("a1b2c3d4", { conversationId: other });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text).id).toBe(entryId);
    const foreign = await getMessage("f1e2d3c4", { conversationId: other });
    expect(foreign).toEqual(await getMessage("f1e2d3c4"));
    expect(foreign.isError).toBe(true);
    for (const value of [foreignOnlyId, other, "synthetic foreign only", "synthetic-sender"]) {
      expect(JSON.stringify(foreign)).not.toContain(value);
    }
  });

  it("can read a short anchor older than the default timeline page", async () => {
    for (let i = 2; i <= 52; i++) {
      seed(`12345678-0000-4000-8000-${String(i).padStart(12, "0")}`, current, i, "synthetic newer entry");
    }
    const page = await createListMessagesTool(ctx).execute("synthetic-page", {});
    expect(page.content[0].text).not.toContain(entryId);
    const result = await getMessage("a1b2c3d4");
    expect(result).toEqual(await getMessage(entryId));
  });

  it("keeps exact IDs readable even with a colliding migrated yield ID", async () => {
    const legacyId = `${entryId}-yield`;
    seed(legacyId, current, 2, "synthetic migrated yield");
    const short = await getMessage("a1b2c3d4");
    expect(short.isError).toBe(true);
    expect(short.content[0].text).toContain("多个");
    for (const exact of [entryId, legacyId]) {
      const result = await getMessage(exact);
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.content[0].text).id).toBe(exact);
    }
  });

  it("keeps the existing exact lookup behavior for full IDs in another conversation", async () => {
    seed(foreignOnlyId, other, 1, "synthetic exact lookup control");
    const result = await getMessage(foreignOnlyId);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text).id).toBe(foreignOnlyId);
  });

  it.each(["", " \t", undefined])("rejects a short anchor without a current conversation (%j) before either repository lookup", async (conversationId) => {
    // SQLite permits an empty conversation key; denial must not depend on database contents.
    db.prepare("INSERT INTO conversations (id, title) VALUES ('', 'synthetic empty conversation')").run();
    const orphanId = "a1b2c3d4-0000-4000-8000-000000000004";
    seed(orphanId, "", 1, "synthetic empty context candidate");
    Object.assign(ctx, { conversationId });
    const shortLookup = vi.spyOn(SqliteEntryRepository.prototype, "getEntryByShortAnchor");
    const exactLookup = vi.spyOn(SqliteEntryRepository.prototype, "getEntryById");
    try {
      const denied = await getMessage("a1b2c3d4", { conversationId: current });
      expect(shortLookup).not.toHaveBeenCalled();
      expect(exactLookup).not.toHaveBeenCalled();
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toContain("缺少当前对话");
      const exact = await getMessage(entryId);
      expect(exactLookup).toHaveBeenCalledExactlyOnceWith(entryId);
      expect(exact.isError).toBeUndefined();
      expect(JSON.parse(exact.content[0].text).id).toBe(entryId);
    } finally {
      shortLookup.mockRestore();
      exactLookup.mockRestore();
    }
  });

  it.each([undefined, null, 12345678, [], "", "a1b2c3d", "a1b2c3d40", "a1b2c3d4\n", " a1b2c3d4", "a1b2c3d%", "a1b2c3d_", "a1b2c3d*", "a1b2c3d?", "[a1b2c3]"].map(input => [input]))(
    "does not resolve malformed or wildcard input %j as a short anchor", async (input) => {
      const result = await getMessage(input);
      expect(result.isError).toBe(true);
    },
  );
});
