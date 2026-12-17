import type { Entry } from "@entities/conversation/entry";
import type { CreateInvokeEndEntryInput } from "./send-entry";

export function makeInvokeEndEntry(input: CreateInvokeEndEntryInput, otterName: string, now: string): Entry {
  const { conversationId, invokeId, status } = input;
  const verb = status === "failed" ? "行动失败" : status === "aborted" ? "被中断" : "先休息一下～";
  // entries.status 不是 invoke 终态；从 metadata 恢复失败/中断条目的重试按钮。
  const metadata: Record<string, unknown> = {
    ...(status !== "completed" && { invokeStatus: status }),
  };
  return {
    id: crypto.randomUUID(), conversationId, sequenceNum: 0, entryType: "invoke_end",
    senderType: null, senderId: null, body: input.body || `🦦 ${otterName}${verb}`, invokeId,
    yieldTargets: null, status: "completed", source: null,
    metadata: Object.keys(metadata).length ? metadata : null,
    senderName: otterName, contextTokens: null, contextTokensMax: null, createdAt: now, completedAt: now,
  };
}
