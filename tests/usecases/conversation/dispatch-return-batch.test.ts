import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";
import { DispatchChainEngine, type InvokeFnParams } from "@usecases/conversation/dispatch-chain-engine";
import { SendEntry, type CreateYieldEntryInput } from "@usecases/conversation/send-entry";
import { QueryOtter } from "@usecases/otter/query-otter";

vi.setConfig({ testTimeout: 20_000 });

const CONVERSATION = "return-batch";
const OWNER = "owner";
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type Routing = Pick<CreateYieldEntryInput, "assignmentRole" | "yieldMode" | "yieldReason">;
type Script = (turn: InvokeFnParams, handOff: (text: string, targets: string[], routing?: Routing) => Promise<string>) => Promise<void>;

// Real speak/yield commits, read cursor and chain context construction. Only the
// model is replaced: its starts and the actual text at each start are the oracle.
function fixture(db: ReturnType<typeof createTestDb>, workers: string[]) {
  const now = new Date().toISOString();
  const logger = createTestLogger();
  const repos = initRepositories(db, logger);
  const updateReadCursor = repos.conversation.updateLastReadSeq?.bind(repos.conversation);
  if (!updateReadCursor) throw new Error("Expected the production read-cursor adapter");
  const sendEntry = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
  const engine = new DispatchChainEngine({
    conversationRepo: repos.conversation, entryRepo: repos.entry, invokeRepo: repos.invoke,
    queryOtter: new QueryOtter(repos.otter), logger,
  });
  db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)")
    .run(CONVERSATION, "错峰回执回归", now, now);
  for (const id of [OWNER, ...workers]) {
    db.prepare("INSERT INTO otters (id, name, type, status, created_at) VALUES (?, ?, ?, 'active', ?)")
      .run(id, id.toUpperCase(), id === OWNER ? "big" : "small", now);
    db.prepare("INSERT INTO conversation_participants (id, conversation_id, otter_id, status, last_read_seq, created_at) VALUES (?, ?, ?, 'active', 0, ?)")
      .run(`p-${id}`, CONVERSATION, id, now);
  }

  const starts: Array<{ otterId: string; at: number; yieldEntryId?: string; assignmentRole?: "reviewer"; text: string }> = [];
  const ownerReturns = () => starts.filter(start => start.otterId === OWNER && start.yieldEntryId);
  const run = (script: Script, initialTargets = [OWNER]) => engine.executeChain({
    conversationId: CONVERSATION, initialTargets, senderId: "user", triggerSenderType: "user", userMessageContent: "开始",
    invokeFn: async turn => {
      const { otterId, yieldEntryId, assignmentRole, userMessageContent, batchMaxSeq } = turn;
      starts.push({ otterId, at: performance.now(), yieldEntryId, assignmentRole, text: userMessageContent });
      const invokeId = `invoke-${starts.length}`;
      await repos.invoke.createInvoke({
        id: invokeId, conversationId: CONVERSATION, otterId, status: "running", triggerEntryId: null,
        talkingStonePassedTo: null, startedAt: new Date().toISOString(), endedAt: null, pid: null, metadata: null,
        toolCallCount: 0, ctxWindowUsed: null, tokenUsageInput: null, tokenUsageOutput: null,
        tokenUsageCacheRead: null, tokenUsageCacheWrite: null,
      });
      if (batchMaxSeq) await updateReadCursor(CONVERSATION, otterId, batchMaxSeq);
      await script(turn, async (body, yieldTargets, routing) => {
        const source = { conversationId: CONVERSATION, otterId, invokeId };
        const { entry } = await sendEntry.createSpeakEntry({ ...source, body });
        const { yieldEntry } = await sendEntry.createYieldEntry({ ...source, yieldTargets, speakEntryId: entry.id, ...routing });
        turn.onYieldCommitted(yieldEntry.id, invokeId);
        return yieldEntry.id;
      });
      return { messageId: invokeId };
    },
  });
  return { run, starts, ownerReturns };
}

let db: ReturnType<typeof createTestDb>;
beforeEach(() => {
  db = createTestDb();
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
});

describe("发言链普通回执合批", () => {
  it("现场时序：旧回合停手 5 秒后另一条回执到达，三条结果只唤醒一次", async () => {
    const workers = ["early", "middle", "late"];
    const { run, ownerReturns } = fixture(db, workers);
    const reports = new Map<string, string>();
    const chain = run(async ({ otterId, yieldEntryId }, handOff) => {
      if (otterId === OWNER) {
        if (!yieldEntryId) {
          await handOff("分派三个任务", workers);
          await delay(145_000);
        } else {
          await delay(21_000);
        }
        return;
      }
      // First two reports precede the owner's settlement; the third comes after
      // the baseline has started the second owner run but before it settles.
      await delay({ early: 0, middle: 110_000, late: 150_000 }[otterId]!);
      reports.set(otterId, await handOff(`结果「${otterId}」`, [OWNER]));
    });
    await vi.runAllTimersAsync();
    await chain;

    expect(ownerReturns().map(start => start.at), "收到三条回执后实际追加启动的大獭回合").toEqual([150_000]);
    expect(ownerReturns()[0]?.yieldEntryId).toBe(reports.get("late"));
    for (const worker of workers) expect(ownerReturns()[0]?.text).toContain(`结果「${worker}」`);
  });

  it("一对多压测：15 条错峰回执分三批，三次启动读取全部结果", async () => {
    const workers = Array.from({ length: 15 }, (_, i) => `worker-${i}`);
    const { run, ownerReturns } = fixture(db, workers);
    const chain = run(async ({ otterId, yieldEntryId }, handOff) => {
      if (otterId === OWNER) {
        if (!yieldEntryId) await handOff("分派十五个任务", workers);
        return;
      }
      const index = workers.indexOf(otterId);
      await delay(1_000 + Math.floor(index / 5) * 60_000 + (index % 5) * 5_000);
      await handOff(`结果「${otterId}」`, [OWNER]);
    });
    await vi.runAllTimersAsync();
    await chain;

    expect(ownerReturns().map(start => start.at), "回执触发的实际启动时刻，不含初始派工回合").toEqual([31_000, 91_000, 141_000]);
    expect(ownerReturns().map(start => Array.from(start.text.matchAll(/结果「([^」]+)」/g), match => match[1]))).toEqual([
      workers.slice(0, 5), workers.slice(5, 10), workers.slice(10),
    ]);
  });

  it.each([
    { title: "不相关的新派工", routing: {} },
    { title: "独立审视派工", routing: { assignmentRole: "reviewer" } as const },
    { title: "标急交棒", routing: { yieldMode: "interrupt", yieldReason: "需要立即接手" } as const },
  ])("$title 不进回执批；首批有上限，慢回执也不丢", async ({ routing }) => {
    const { run, ownerReturns } = fixture(db, ["fast", "slow", "independent"]);
    const reports = new Map<string, string>();
    const chain = run(async ({ otterId, yieldEntryId }, handOff) => {
      if (otterId === OWNER) {
        if (!yieldEntryId) await handOff("分派快慢两个任务", ["fast", "slow"]);
        return;
      }
      await delay({ fast: 1_000, slow: 60_000, independent: 3_000 }[otterId]!);
      reports.set(otterId, await handOff(`结果「${otterId}」`, [OWNER], otterId === "independent" ? routing : {}));
    }, [OWNER, "independent"]);
    await vi.runAllTimersAsync();
    await chain;

    expect(ownerReturns().map(start => ({ at: start.at, id: start.yieldEntryId, role: start.assignmentRole }))).toEqual([
      { at: 3_000, id: reports.get("independent"), role: "assignmentRole" in routing ? routing.assignmentRole : undefined },
      { at: 31_000, id: reports.get("fast"), role: undefined },
      { at: 60_000, id: reports.get("slow"), role: undefined },
    ]);
  });

  it("最后一只在途小獭标急交棒时，正在收集的普通回执不能抢先启动", async () => {
    const { run, ownerReturns } = fixture(db, ["fast", "urgent"]);
    const reports = new Map<string, string>();
    const chain = run(async ({ otterId, yieldEntryId }, handOff) => {
      if (otterId === OWNER) {
        if (!yieldEntryId) await handOff("分派两项", ["fast", "urgent"]);
        else await delay(500);
        return;
      }
      await delay(otterId === "fast" ? 1_000 : 3_000);
      reports.set(otterId, await handOff(`结果「${otterId}」`, [OWNER],
        otterId === "urgent" ? { yieldMode: "interrupt", yieldReason: "需要立即接手" } : {}));
    });
    await vi.runAllTimersAsync();
    await chain;

    expect(ownerReturns().map(start => [start.at, start.yieldEntryId])).toEqual([
      [3_000, reports.get("urgent")], [3_500, reports.get("fast")],
    ]);
  });

  it("单独回执不等待；无回执的同批任务结算会提前放行", async () => {
    const { run, starts } = fixture(db, ["fast", "quiet", "single"]);
    let firstBatch: string;
    const chain = run(async ({ otterId, yieldEntryId }, handOff) => {
      if (otterId === OWNER) {
        if (!yieldEntryId) await handOff("分派两项", ["fast", "quiet"]);
        else if (firstBatch === yieldEntryId) await handOff("分派一项", ["single"]);
        return;
      }
      if (otterId === "quiet") return delay(10_000);
      await delay(otterId === "fast" ? 1_000 : 2_000);
      const id = await handOff(`结果「${otterId}」`, [OWNER]);
      if (otterId === "fast") firstBatch = id;
    });
    await vi.runAllTimersAsync();
    await chain;

    expect(starts.map(start => [start.otterId, start.at])).toEqual([
      [OWNER, 0], ["fast", 0], ["quiet", 0], [OWNER, 10_000], ["single", 10_000], [OWNER, 12_000],
    ]);
  });
});
