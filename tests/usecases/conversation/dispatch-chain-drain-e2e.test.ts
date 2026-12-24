import { buildOtterToolClient } from "../../../src/bootstrap/clients";
import type { UseCases } from "../../../src/bootstrap/types";
import { buildCustomTools, createInvokeRegister, resetInvokeRegister } from "@frameworks/agent/tool-builder";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import { ManageParticipant } from "@usecases/conversation/manage-participant";
import { createTestExecutionMachineRegistry } from "../../helpers/execution-machine";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { DispatchChainEngine, type InvokeFn } from "@usecases/conversation/dispatch-chain-engine";
import { AgentInvoker } from "@interface-adapters/agent-runtime/agent-invoker";
import { PiSessionFactory } from "@frameworks/agent/pi-session-factory";
import { invokeEpochStorage } from "@frameworks/agent/invoke-epoch";
import { QueryOtter } from "@usecases/otter/query-otter";
import { QueryMessage } from "@usecases/conversation/query-message";
import { SendEntry } from "@usecases/conversation/send-entry";
import { initRepositories } from "../../../src/bootstrap/repositories";
import { SqliteOtterConfigProvider } from "@frameworks/db/otter/sqlite-otter-config-provider";
import { createTestDb } from "../../helpers/db";
import { createTestLogger } from "../../helpers/logger";
import type { ManageSession } from "@usecases/otter/manage-session";
import type { SdkInvokePort } from "@usecases/ports/sdk-invoke-port";

vi.mock("@frameworks/config", () => ({ getConfig: () => ({ circuitBreaker: {} }) }));

/** 仅 SDK 模型执行替换为可控实现；锁、队列、链路由、AgentInvoker 与 DB 均走生产代码。 */
describe("F20261027cnsv 原案 e2e：委托 drain 借道持有者原链 S", () => {
  let close: (() => void) | undefined;
  afterEach(() => { close?.(); close = undefined; });

  it("A yield 给 drain 中的 B；B 续轮 speak/yield C，S 继续调度 C，不新建 B delegated invoke", async () => {
    const db = createTestDb();
    const logger = createTestLogger();
    const repos = initRepositories(db, logger);
    const now = new Date().toISOString();
    for (const id of ["a", "b", "c"]) {
      db.prepare("INSERT INTO otters (id, name, type, status, created_at) VALUES (?, ?, 'small', 'active', ?)").run(id, id.toUpperCase(), now);
    }
    db.prepare("INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('conv', '并发复现', 'active', ?, ?)").run(now, now);
    for (const id of ["a", "b", "c"]) {
      db.prepare("INSERT INTO conversation_participants (id, conversation_id, otter_id, status, created_at) VALUES (?, 'conv', ?, 'active', ?)").run(`p-${id}`, id, now);
    }
    const sendEntry = new SendEntry(repos.entry, repos.invoke, repos.otter, repos.conversation, { logger });
    const queryOtter = new QueryOtter(repos.otter);
    const client = buildOtterToolClient({
      sendEntry, queryOtter,
      manageParticipant: new ManageParticipant(repos.conversation, repos.otter, { entryRepo: repos.entry, invokeRepo: repos.invoke }),
    } as UseCases);

    const followUpQueue: string[] = [];
    const session = {
      isStreaming: false,
      followUp: async (text: string) => { followUpQueue.push(text); return "queued"; },
      getSessionStats: () => ({ tokens: { input: 0, output: 0 } }),
    } as unknown as AgentSession;
    const factory = new PiSessionFactory({
      executionMachines: createTestExecutionMachineRegistry(),
      db, sessionDir: ":memory:", otterToolClient: client, model: null as never,
      createTools, otterConfigProvider: new SqliteOtterConfigProvider(db), otterRepo: repos.otter,
      healingRepo: repos.healingEvent,
    }, logger);
    const internals = factory as unknown as {
      poolMeta: Map<string, unknown>;
      pool: { adopt: (id: string, session: AgentSession) => void; stop: () => void };
      _invokeInternal: SdkInvokePort["invoke"];
    };
    close = () => { internals.pool.stop(); db.close(); };

    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => { releaseDrain = resolve; });
    let markDrainStarted!: () => void;
    const drainStarted = new Promise<void>((resolve) => { markDrainStarted = resolve; });
    internals._invokeInternal = async (id, _message, options) => {
      if (!options?.currentInvokeId) throw new Error(`${id} invoke id missing`);
      const register = createInvokeRegister();
      const { tools, toolContext } = buildCustomTools({ otterId: id, conversationId: "conv", allowedNames: ["speak", "yield"], register, otterToolClient: client, createTools, logger });
      resetInvokeRegister(register, options.messageId, { ...options, currentConversationId: "conv" });
      async function turn(body: string, to: string) {
        const action = "请确认是否继续。";
        const speech = to === "user" ? `${body}。${action}` : body;
        const route = { to: [to], ...(to === "user" && { expects_partner_decision: true, reason: action }) };
        for (const [name, params] of [["speak", { body: speech }], ["yield", route]] as const) {
          const result = await tools.find(tool => tool.name === name)!.execute(name, { ...params });
          if (result.details?.__isError) throw new Error(JSON.stringify(result.content));
        }
      }
      if (id === "b") {
        Object.defineProperty(session, "isStreaming", { value: true, configurable: true });
        internals.poolMeta.set("b", { session, toolContext, register, otterType: "small", epoch: invokeEpochStorage.getStore() });
        internals.pool.adopt("b", session);
        await turn("B 原任务先交回搭档", "user");
        markDrainStarted();
        await drain;
        const input = followUpQueue.shift();
        if (!input?.startsWith("## 链式派工（followUp 投递）\n")) throw new Error("B 未收到已排队的委托");
        await turn("B 消化委托，交给 C", "C");
        Object.defineProperty(session, "isStreaming", { value: false, configurable: true });
      } else if (id === "a") await turn("A 交给 B", "B");
      else if (id === "c") await turn("C 收到 B 的续轮", "user");
      else throw new Error(`unexpected invoke: ${id}`);
      return { text: "done" };
    };

    const manageSession = {
      getActiveSession: async () => null,
      createSession: async () => { throw new Error("e2e 不应补建 session"); },
    } as unknown as ManageSession;
    const invoker = new AgentInvoker(
      factory, new QueryMessage(repos.conversation, repos.entry), manageSession, queryOtter, logger,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, sendEntry, repos.invoke,
    );
    const engine = new DispatchChainEngine({
      conversationRepo: repos.conversation, queryOtter, logger,
      entryRepo: repos.entry, invokeRepo: repos.invoke,
      isRunning: (id) => factory.isRunning(id),
      followUp: async (id, text, options) => factory.followUp(id, text, {
        delegated: true, reason: "chain", delegatedOptions: { conversationId: options?.conversationId ?? "conv" },
      }),
    });
    const invokeFn: InvokeFn = (params) => invoker.invokeConversation(params);

    const chainS = engine.executeChain({
      conversationId: "conv", userMessageContent: "原案任务", senderId: "user", initialTargets: ["b"], invokeFn,
    });
    try {
      await Promise.race([drainStarted, chainS.then(() => { throw new Error("B 未进入 drain"); })]);
      // Those queued turns would inherit the holder's scope instead of their own.
      expect(await factory.followUp("b", "不同对话", { delegated: true, delegatedOptions: { conversationId: "another" } })).toBe(false);
      expect(await factory.followUp("b", "有恢复机器约束", { delegated: true, delegatedOptions: { conversationId: "conv", requiredExecutionMachineIds: ["original"] } })).toBe(false);
      const chainT = engine.executeChain({
        conversationId: "conv", userMessageContent: "原案任务", senderId: "user", initialTargets: ["a"], invokeFn,
      });
      await chainT;
      expect(followUpQueue).toHaveLength(1);
      expect(followUpQueue[0]).toContain("## 链式派工（followUp 投递）\n");
      // 排队注入文本只做归因：谁派的（什么事由 fullMessage 携带）；不注「交还谁」命令——命令式交还把回传当成新派工，形成自续环
      expect(followUpQueue[0]).toContain("本条由「A」通过 followUp 投递");
      expect(followUpQueue[0]).not.toContain("yield 交还");
      expect(factory.isRunning("b")).toBe(true);
      expect(await repos.invoke.getInvokes("conv", { otterId: "b" })).toHaveLength(1);
    } finally {
      releaseDrain();
      await chainS;
    }

    const speaks = (await repos.entry.getEntries("conv", { entryType: "speak" })).map((entry) => entry.body);
    expect(speaks).toEqual(expect.arrayContaining(["B 原任务先交回搭档。请确认是否继续。", "A 交给 B", "B 消化委托，交给 C", "C 收到 B 的续轮。请确认是否继续。"]));
    const holder = await repos.invoke.getInvokes("conv", { otterId: "b" });
    expect(holder).toHaveLength(1);
    expect(followUpQueue).toHaveLength(0);
    const continuation = (await repos.entry.getEntries("conv", { entryType: "yield" })).find(entry => entry.invokeId === holder[0]!.id && entry.yieldTargets?.includes("c"));
    expect(continuation).toBeDefined();
    const recipients = await repos.invoke.getInvokes("conv", { otterId: "c" });
    expect(recipients.map(row => row.metadata?.yieldEntryId)).toEqual([continuation!.id]);
    const systems = (await repos.entry.getEntries("conv", { entryType: "system" })).map((entry) => entry.body ?? "");
    expect(systems.join("\n")).not.toContain("Lock acquire timeout");
    const delegatedHealing = await repos.healingEvent.findByConversation("conv");
    expect(delegatedHealing.map((event) => ({ messageId: event.messageId, reason: event.context?.["reason"] }))).toEqual([{ messageId: holder[0]!.id, reason: "chain-delegated" }]);
  });
});
