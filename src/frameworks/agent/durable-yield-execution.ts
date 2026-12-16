import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { roomUserAttemptContext, roomTeamDispatchContext, teamReplyContext } from "@usecases/conversation/room-user-attempt-context";
import type { RoomUserAttemptObserver } from "./room-user-attempt-observer";
import { captureYieldExit, type YieldExitWitness } from "./yield-exit-evidence";
import type { DurableToolIdentity, LegacyTool } from "./durable-tool-registry";

type TeamInputs = Map<string, { requestId: string; holder: string }>;
type Host = {
  harness: Harness;
  conversation: Conversation;
  invokeId?: string;
  witnessList?: YieldExitWitness[];
  currentTeamInputs?: TeamInputs;
  teamAttempt?: string;
  ordinaryRoomDispatch: boolean;
  roomUserObserver?: RoomUserAttemptObserver;
  isCurrent(invokeId?: string, witnesses?: YieldExitWitness[]): boolean;
  isLiveTool(identity: DurableToolIdentity): Promise<boolean>;
  isLiveTeamTool(identity: DurableToolIdentity, yieldId: string): Promise<boolean>;
};
type Execute = () => ReturnType<LegacyTool["execute"]>;

function toolError(text: string) {
  return { content: [{ type: "text" as const, text }], details: {}, isError: true };
}

async function captureWitness(host: Host, identity: DurableToolIdentity, args: Record<string, unknown>) {
  if (args.terminate !== true) return undefined;
  if (!host.witnessList || !host.invokeId) return undefined;
  return captureYieldExit(host.harness, host.conversation, identity, BACKGROUND_CONTEXT);
}

function shouldRecordWitness(host: Host, result: Awaited<ReturnType<LegacyTool["execute"]>>, signal?: AbortSignal): boolean {
  return !!result.terminate && !result.isError && !signal?.aborted && host.isCurrent(host.invokeId, host.witnessList);
}

function executeWithWitness(host: Host, tool: LegacyTool, identity: DurableToolIdentity, args: Record<string, unknown>, signal?: AbortSignal): Execute {
  return async () => {
    const witness = await captureWitness(host, identity, args);
    if (args.terminate === true && (!witness || !host.isCurrent(host.invokeId, host.witnessList))) {
      return toolError("[错误] 当前调用没有可核的结束归属。");
    }
    const result = await tool.execute(identity.callId, args, signal);
    if (witness && shouldRecordWitness(host, result, signal)) host.witnessList!.push(witness);
    return result;
  };
}

async function executeReply(host: Host, yieldId: string, execute: Execute, identity: DurableToolIdentity) {
  const scope = host.currentTeamInputs;
  const invokeId = host.invokeId;
  const attempt = host.teamAttempt;
  if (!scope || !invokeId || !attempt || !await host.isLiveTeamTool(identity, yieldId)) {
    return toolError("[错误] 无法在当前执行确认这件交棒，未提交。");
  }
  return teamReplyContext.run({ invokeId, yieldId, attempt, isCurrent: () => host.isCurrent(invokeId, host.witnessList) }, execute);
}

async function executeOrdinary(host: Host, execute: Execute, identity: DurableToolIdentity) {
  const scope = host.currentTeamInputs;
  const invokeId = host.invokeId;
  const attempt = host.teamAttempt;
  if (!scope || !invokeId || !attempt || !await host.isLiveTool(identity) || !host.isCurrent(invokeId, host.witnessList)) {
    return toolError("[错误] 当前工具任务不属于发出执行。");
  }
  return roomTeamDispatchContext.run({ invokeId, attempt, isCurrent: () => host.isCurrent(invokeId, host.witnessList) }, execute);
}

function ordinaryDispatch(host: Host, args: Record<string, unknown>): boolean {
  return host.ordinaryRoomDispatch && Array.isArray(args.to) && args.to.length > 0 &&
    (!host.roomUserObserver || args.to.some(id => id !== "user"));
}

async function executeObserved(host: Host, identity: DurableToolIdentity, execute: Execute) {
  const observer = host.roomUserObserver;
  const attempt = await observer?.identify(identity).catch(() => undefined);
  if (!observer) return execute();
  if (!attempt || !host.isCurrent(host.invokeId, host.witnessList)) return toolError("[错误] 当前交棒没有可核的原执行归属，未提交。");
  return roomUserAttemptContext.run({ invokeId: observer.invokeId, attempt, isCurrent: () => host.isCurrent(observer.invokeId, host.witnessList) }, execute);
}

export async function executeDurableYield(host: Host, tool: LegacyTool, identity: DurableToolIdentity, args: Record<string, unknown>, signal?: AbortSignal): ReturnType<LegacyTool["execute"]> {
  const execute = executeWithWitness(host, tool, identity, args, signal);
  if (typeof args.replyToYield === "string") return executeReply(host, args.replyToYield, execute, identity);
  if (ordinaryDispatch(host, args)) return executeOrdinary(host, execute, identity);
  return executeObserved(host, identity, execute);
}
