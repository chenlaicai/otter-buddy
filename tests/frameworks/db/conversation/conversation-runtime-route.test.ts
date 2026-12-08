import { expect, it } from "vitest";
import { SqliteConversationRepository } from "../../../../src/frameworks/db/conversation/sqlite-conversation-repository";
import { createTestDb } from "../../../helpers/db";

it("persists room routing for newly created conversations and leaves legacy rows unmarked", async () => {
  const db = createTestDb();
  try {
    const repo = new SqliteConversationRepository(db);
    const now = new Date().toISOString();
    await repo.create({
      id: "new-room", title: "new", status: "active", summary: null, pinned: false,
      kind: "normal", workspaceDir: null, createdAt: now, updatedAt: now, completedAt: null, archivedAt: null,
    });
    db.prepare("INSERT INTO conversations(id,title,status,created_at,updated_at) VALUES ('legacy','legacy','active',?,?)").run(now, now);
    const rows = db.prepare("SELECT conversation_id, mode, epoch FROM conversation_runtime_routes ORDER BY conversation_id").all();
    expect(rows).toEqual([{ conversation_id: "new-room", mode: "room", epoch: 1 }]);
  } finally { db.close(); }
});
