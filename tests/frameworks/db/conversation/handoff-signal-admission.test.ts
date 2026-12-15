import { expect, it } from "vitest";
import { createTestDb } from "../../../helpers/db";
import { SqliteEntryRepository } from "@frameworks/db/conversation/sqlite-entry-repository";
import { SqliteHandoffSignals } from "@frameworks/db/conversation/sqlite-handoff-signals";
import { HandoffWriteFence } from "@frameworks/agent/handoff-write-fence";
import { KeyedHandoffRegistration } from "@frameworks/agent/keyed-handoff-registration";
import { exactResumeKey } from "@entities/conversation/exact-resume-key";
import type { Entry } from "@entities/conversation/entry";

it("atomically admits only the reserved active target, then catches reservation that arrived before live routing", async () => {
  const db = createTestDb();
  try {
    const entries = new SqliteEntryRepository(db);
    new KeyedHandoffRegistration(db, new HandoffWriteFence(db));
    const signals = new SqliteHandoffSignals(db);
    entries.attachHandoffSignalAdmission(entry => signals.admit(entry));
    db.exec(`INSERT INTO conversations(id,title) VALUES ('conv','fixture');
      INSERT INTO otters(id,name,type) VALUES ('reserved','reserved','big'),('other','other','small');
      INSERT INTO conversation_participants(id,conversation_id,otter_id) VALUES ('p1','conv','reserved'),('p2','conv','other');`);
    const now = new Date().toISOString();
    const entry: Entry = { id: "before", conversationId: "conv", entryType: "user", sequenceNum: 0,
      senderType: "user", senderId: "fixture", senderName: "Fixture", body: "test", invokeId: null,
      yieldTargets: ["reserved", "other"], source: "web", status: "completed", metadata: null,
      contextTokens: null, contextTokensMax: null, createdAt: now, completedAt: now };
    await entries.createEntryAtomic(entry);
    expect(signals.ownOrAdmitAtRoute("conv", "reserved", "before")).toBe(false);
    db.exec(`INSERT INTO prototype_keyed_handoffs(work_key,admission_json) VALUES ('held','{"otterId":"reserved"}');
      INSERT INTO prototype_handoff_reservations VALUES ('fixture.sqlite','held','source','target');`);
    expect(signals.ownOrAdmitAtRoute("conv", "reserved", "before")).toBe(true);
    expect(signals.ownOrAdmitAtRoute("conv", "other", "before")).toBe(false);
    await entries.createEntryAtomic({ ...entry, id: "during" });
    const key = exactResumeKey("conv", "reserved", "during");
    expect(db.prepare("SELECT ready FROM prototype_handoff_signals WHERE work_key=?").get(key)).toEqual({ ready: 0 });
    expect(db.prepare("SELECT otter_id FROM restart_pending_resumes WHERE trigger_entry_id='during'").all()).toEqual([{ otter_id: "reserved" }]);
    expect((await entries.getEntryById("during"))?.yieldTargets).toEqual(["reserved", "other"]);
    db.exec(`CREATE TRIGGER rollback_admission BEFORE INSERT ON prototype_handoff_signals BEGIN SELECT RAISE(ABORT,'fixture rejection'); END;`);
    await expect(entries.createEntryAtomic({ ...entry, id: "rollback" })).rejects.toThrow("fixture rejection");
    expect(await entries.getEntryById("rollback")).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM restart_pending_resumes WHERE trigger_entry_id='rollback'").get()).toEqual({ n: 0 });
  } finally { db.close(); }
});
