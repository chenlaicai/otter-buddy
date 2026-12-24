/**
 * D3 回归：正文被卡片投影剥除或不在最终 prompt 中的定向条目不得记入 deliveredEntryIds 交付凭证。
 */
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { DispatchChainEngine, type InvokeFn } from "@usecases/conversation/dispatch-chain-engine";
import { SqliteRoutineRetirement } from "@frameworks/db/otter/sqlite-routine-retirement";
import { committedYieldFixture } from "../../helpers/committed-yield";
import { createTestDb } from "../../helpers/db";
import { createCapturingLogger } from "../../helpers/logger";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { EntryRepository } from "@usecases/conversation/entry-repository";

const cardOnlyBody = "```html-card title=\"任务卡片\"\n<div>ONLY_IN_REMOVED_CARD</div>\n```";

it("正文仅含卡片剥除占位的定向 user 条目不进 deliveredEntryIds，且终态 invoke 不能替它消账", async () => {
  const commits = committedYieldFixture();
  const logger = createCapturingLogger();
  const conversationRepo = {
    getById: async () => ({ id: "conv-1", title: "t" }),
    getActiveParticipants: async () => [{ otterId: "otter-1" }],
  } as unknown as ConversationRepository;
  const queryOtter = { getById: async (id: string) => ({ id, name: id, type: "small", status: "active" }) } as unknown as QueryOtter;

  const mainDb = createTestDb();
  mainDb.prepare("INSERT INTO conversations (id,title,status,created_at,updated_at) VALUES ('conv-1','t','active',?,?)")
    .run("2026-12-24T08:00:00.000Z", "2026-12-24T08:00:00.000Z");
  mainDb.prepare("INSERT INTO otters(id,name,type,parent_otter_id,status,created_at) VALUES ('caller','caller','big',NULL,'active',?)")
    .run("2026-12-24T08:00:00.000Z");
  mainDb.prepare("INSERT INTO otters(id,name,type,parent_otter_id,status,created_at) VALUES ('otter-1','otter-1','small','caller','active',?)")
    .run("2026-12-24T08:00:00.000Z");
  for (const id of ["caller", "otter-1"]) {
    mainDb.prepare("INSERT INTO conversation_participants(id,conversation_id,otter_id,status) VALUES (?,?,?,'active')")
      .run(`p-${id}`, "conv-1", id);
  }
  mainDb.prepare("INSERT INTO otter_sessions(id,otter_id,status,started_at) VALUES ('gen-otter-1','otter-1','active','2026-12-24T08:00:00.000Z')").run();
  const bodyRow = { body: cardOnlyBody };
  mainDb.prepare(`INSERT INTO entries (id, conversation_id, sequence_num, entry_type, yield_targets, status, body, created_at, completed_at)
    VALUES ('directed-user', 'conv-1', 1, 'user', '["otter-1"]', 'completed', ?, '2026-12-24T08:00:05.000Z', '2026-12-24T08:00:05.000Z')`).run(bodyRow.body);
  mainDb.prepare(`INSERT INTO entries (id, conversation_id, sequence_num, entry_type, yield_targets, status, body, created_at, completed_at)
    VALUES ('plain-user', 'conv-1', 2, 'user', '["otter-1"]', 'completed', '请阅读普通文本任务并执行', '2026-12-24T08:00:06.000Z', '2026-12-24T08:00:06.000Z')`).run();

  const entryRepo = {
    getUnreadEntries: async () => [
      { id: "directed-user", entryType: "user", senderType: "user", senderId: "user-1", body: cardOnlyBody, senderName: "发送者", sequenceNum: 1, invokeId: null, yieldTargets: ["otter-1"], createdAt: "2026-12-24T08:00:05.000Z" },
      { id: "plain-user", entryType: "user", senderType: "user", senderId: "user-1", body: "请阅读普通文本任务并执行", senderName: "发送者", sequenceNum: 2, invokeId: null, yieldTargets: ["otter-1"], createdAt: "2026-12-24T08:00:06.000Z" },
    ],
    getEntries: async () => [], getEntryById: commits.entry,
  } as unknown as EntryRepository;
  const engine = new DispatchChainEngine({ conversationRepo, queryOtter, logger, entryRepo });

  const built = await engine.buildMessageWithContext("conv-1", "otter-1", "触发语", "user-1", "");
    expect(built.message).not.toContain("ONLY_IN_REMOVED_CARD");
    expect(built.deliveredEntryIds).not.toContain("directed-user");
    expect(built.deliveredEntryIds).toContain("plain-user");

    // 若只拿 prompt 实际携带的凭证建终态 invoke，卡片被剥除的条目不能被消账
    mainDb.prepare(`INSERT INTO invokes (id, conversation_id, otter_id, status, started_at, ended_at, metadata)
      VALUES ('i-after-prompt', 'conv-1', 'otter-1', 'completed', '2026-12-24T08:00:10.000Z', '2026-12-24T08:00:20.000Z', ?)`)
      .run(JSON.stringify({ deliveredEntryIds: built.deliveredEntryIds }));
    const store = new SqliteRoutineRetirement(mainDb as unknown as Database.Database);
    expect(() => store.inspect({ otterId: "otter-1", callerOtterId: "caller", conversationId: "conv-1" }))
      .toThrow(/directed-user 未见精确终态/);

    // invokeFn 链路透传同样不含被剥除正文条目的 ID
    const seen: string[][] = [];
    const invokeFn: InvokeFn = async params => { seen.push(params.deliveredEntryIds ?? []); return { messageId: "m" }; };
    await engine.executeChain({
      conversationId: "conv-1", userMessageContent: "触发语", senderId: "user-1", initialTargets: ["otter-1"], invokeFn,
    });
  expect(seen[0]).not.toContain("directed-user");
  mainDb.close();
});
