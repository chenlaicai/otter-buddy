import { describe, expect, it } from "vitest";
import { AgentInvoker } from "@interface-adapters/agent-runtime/agent-invoker";
import type { SdkInvokePort } from "@usecases/ports/sdk-invoke-port";
import type { QueryMessage } from "@usecases/conversation/query-message";
import type { ManageSession } from "@usecases/otter/manage-session";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { InvokeRepository } from "@usecases/conversation/invoke-repository";
import { createTestLogger } from "../helpers/logger";
import { mockSendEntry } from "../helpers/mock-send-entry";

function makeInvoker(sendEntry: ReturnType<typeof mockSendEntry>): AgentInvoker {
  const sdk = {
    invoke: async () => ({ text: "Response text" }),
    abort: () => {},
  } as unknown as SdkInvokePort;
  const queryMessage = { getMessageById: async () => null, getMessages: async () => [] } as unknown as QueryMessage;
  const manageSession = {
    getActiveSession: async () => null,
    createSession: async () => ({ id: "sess-1", otterId: "otter-1", status: "active" }),
  } as unknown as ManageSession;
  const queryOtter = { getById: async () => ({ id: "otter-1", name: "Test", type: "small", status: "active" }) } as unknown as QueryOtter;
  return new AgentInvoker(
    sdk, queryMessage, manageSession, queryOtter, createTestLogger(),
    undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined,
    sendEntry, { getInvokeEvents: async () => [] } as unknown as InvokeRepository,
  );
}

describe("AgentInvoker createInvoke metadata deliveredEntryIds", () => {
  it("携带 deliveredEntryIds 参数时写入 invoke 创建 metadata，未携带时不写空数组", async () => {
    const sendEntry = mockSendEntry();
    const invoker = makeInvoker(sendEntry);
    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "任务一",
      senderId: "user-1", deliveredEntryIds: ["e-1", "e-2"], onSSEEvent: () => {},
    }).catch(() => null);
    await invoker.invokeConversation({
      otterId: "otter-1", conversationId: "conv-1", userMessageContent: "任务二",
      senderId: "user-1", onSSEEvent: () => {},
    }).catch(() => null);
    const invokes = [...sendEntry.store.invokes.values()];
    expect(invokes).toHaveLength(2);
    expect(invokes[0]?.metadata?.deliveredEntryIds).toEqual(["e-1", "e-2"]);
    expect(invokes[1]?.metadata && "deliveredEntryIds" in invokes[1]!.metadata).toBe(false);
  });
});
