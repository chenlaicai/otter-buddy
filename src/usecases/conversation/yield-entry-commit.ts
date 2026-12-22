import { DomainError } from "@entities/errors";
import type { Entry } from "@entities/conversation/entry";
import type { Invoke } from "@entities/conversation/invoke";
import { isRoomInvoke, roomYieldKey } from "@entities/conversation/execution-mode";
import type { OtterRepository } from "@usecases/otter/otter-repository";
import { roomUserAttemptContext, roomTeamDispatchContext, teamReplyContext } from "./room-user-attempt-context";
import type { EntryRepository, RoomUserAttempt, RoomYieldFence, RoomYieldReceipt, YieldCommit } from "./entry-repository";
import type { InvokeRepository } from "./invoke-repository";
import { assertExternalYieldAllowed } from "./yield-assignment";
import { makeInvokeEndEntry } from "./invoke-end-entry";
import type { CreateYieldEntryInput, YieldEntryResult } from "./send-entry";

type YieldDeps = {
  entryRepo: EntryRepository;
  invokeRepo: InvokeRepository;
  otterRepo: OtterRepository;
  acceptRoomYield?: (fence: RoomYieldFence) => Promise<RoomYieldReceipt>;
};
type CommitInput = CreateYieldEntryInput & YieldCommit;
type ReplyBinding = ReturnType<typeof teamReplyContext.getStore>;
type DispatchBinding = ReturnType<typeof roomTeamDispatchContext.getStore>;
type UserBinding = ReturnType<typeof roomUserAttemptContext.getStore>;
type YieldRoute = {
  reply: ReplyBinding;
  dispatch: DispatchBinding;
  binding: UserBinding;
  liveDispatch: boolean;
  roomUserAttempt?: RoomUserAttempt;
  previousRoomUserAttempt?: RoomUserAttempt;
  roomHandover: boolean;
};

function buildYieldEntry(input: CreateYieldEntryInput, otterName: string, now: string): Entry {
  return {
    id: crypto.randomUUID(), conversationId: input.conversationId, sequenceNum: 0, entryType: "yield",
    senderType: null, senderId: null, body: `→ 交给 ${input.yieldTargets.join(", ")}`, invokeId: input.invokeId,
    yieldTargets: input.yieldTargets, status: "completed", source: null,
    metadata: input.assignmentRole || input.yieldMode || input.replyToYield || input.terminate ? {
      ...(input.replyToYield && { replyToYield: input.replyToYield }),
      ...(input.terminate && { terminateRequested: true }),
      ...(input.assignmentRole && { assignmentRole: input.assignmentRole }),
      ...(input.yieldMode && { yieldMode: input.yieldMode }),
      ...(input.yieldReason && { yieldReason: input.yieldReason }),
    } : null,
    senderName: otterName, contextTokens: null, contextTokensMax: null, createdAt: now, completedAt: now,
  };
}

function validateReply(input: CreateYieldEntryInput, reply: ReplyBinding): void {
  if (input.replyToYield && (!reply || reply.invokeId !== input.invokeId || reply.yieldId !== input.replyToYield || !reply.isCurrent())) {
    throw new DomainError("当前运行没有这件工作的回执授权。", "validation");
  }
}

function hasRoomUserInvoke(input: CreateYieldEntryInput, invoke: Invoke, binding: UserBinding): boolean {
  return isRoomInvoke(invoke) && binding?.invokeId === input.invokeId && !invoke.metadata?.roomAssignmentKey &&
    !invoke.metadata?.assignmentRole && !invoke.metadata?.externalProfile && !invoke.metadata?.roomYieldFence;
}

function hasSingleUserTarget(input: CreateYieldEntryInput, otterType: string): boolean {
  return !input.assignmentRole && input.yieldTargets.length === 1 && input.yieldTargets[0] === "user" && otterType !== "night-reviewer";
}

function resolveRoomUserAttempt(input: CreateYieldEntryInput, invoke: Invoke, binding: UserBinding, otterType: string): RoomUserAttempt | undefined {
  return hasRoomUserInvoke(input, invoke, binding) && hasSingleUserTarget(input, otterType) ? binding!.attempt : undefined;
}

function validateDispatch(dispatch: DispatchBinding, input: CreateYieldEntryInput): void {
  if (dispatch && (dispatch.invokeId !== input.invokeId || !dispatch.isCurrent())) {
    throw new DomainError("本轮没有这件普通派工的执行授权。", "validation");
  }
}

function validateUserBinding(binding: UserBinding, input: CreateYieldEntryInput): void {
  if (binding && (binding.invokeId !== input.invokeId || !binding.isCurrent())) {
    throw new DomainError("本轮交棒执行归属已失效，未提交。", "validation");
  }
}

function resolveBindings(input: CreateYieldEntryInput, invoke: Invoke): Pick<YieldRoute, "reply" | "dispatch" | "binding" | "liveDispatch"> {
  const reply = input.replyToYield ? teamReplyContext.getStore() : undefined;
  validateReply(input, reply);
  const dispatch = reply ? undefined : roomTeamDispatchContext.getStore();
  validateDispatch(dispatch, input);
  const liveDispatch = isRoomInvoke(invoke) && !!dispatch && !invoke.metadata?.externalProfile;
  const binding = reply || liveDispatch ? undefined : roomUserAttemptContext.getStore();
  validateUserBinding(binding, input);
  return { reply, dispatch, binding, liveDispatch };
}

function resolveYieldRoute(input: CreateYieldEntryInput, invoke: Invoke, otterType: string): YieldRoute {
  const { reply, dispatch, binding, liveDispatch } = resolveBindings(input, invoke);
  const roomUserAttempt = resolveRoomUserAttempt(input, invoke, binding, otterType);
  const previousRoomUserAttempt = invoke.metadata?.roomUserAttempt as RoomUserAttempt | undefined;
  const roomHandover = isRoomInvoke(invoke) && !roomUserAttempt && !input.replyToYield && !liveDispatch;
  if (input.terminate && roomHandover) throw new DomainError("当前受保护交棒不允许请求显式结束。", "validation");
  return { reply, dispatch, binding, liveDispatch, roomUserAttempt, previousRoomUserAttempt, roomHandover };
}

function assertLiveCommit(signal: AbortSignal | undefined, isHostAborted: (() => boolean) | undefined, message: string): void {
  if (signal?.aborted || isHostAborted?.()) throw new DomainError(message, "validation");
}

async function reserveYieldFence(deps: YieldDeps, input: CommitInput & { endEntry: Entry }): Promise<RoomYieldFence> {
  if (!deps.entryRepo.reserveRoomYield) throw new DomainError("房间没有可用的执行所有者；不转回旧派工。", "validation");
  const fence = await deps.entryRepo.reserveRoomYield({
    ...input, key: roomYieldKey(input.endEntry.conversationId, input.endEntry.invokeId!, input.speakEntryId),
  });
  if (!fence) throw new DomainError("本轮不能派工：来源发言已更新/终结，或成员/角色不允许。", "validation");
  return fence;
}

async function commitRoomYield(deps: YieldDeps, input: CommitInput & { endEntry: Entry }, signal?: AbortSignal, isHostAborted?: () => boolean) {
  if (!deps.acceptRoomYield || !deps.entryRepo.projectRoomYield) {
    throw new DomainError("房间没有可用的执行所有者；不转回旧派工。", "validation");
  }
  assertLiveCommit(signal, isHostAborted, "本轮已中断，未授权派工。");
  const fence = await reserveYieldFence(deps, input);
  const receipt = await deps.acceptRoomYield(fence);
  if (fence.roomTeamAttempt) assertLiveCommit(signal, isHostAborted, "派工已登记但执行授权失效，待核投影。");
  return deps.entryRepo.projectRoomYield(fence, receipt);
}

async function commitYield(deps: YieldDeps, input: CommitInput, signal?: AbortSignal, isHostAborted?: () => boolean) {
  // 宿主可先收到取消而 SDK 尚未同步。最后一次查阅已结束；检查后同步进入事务。
  if (signal?.aborted || isHostAborted?.()) throw new DomainError("本轮已中断，未提交本次交棒。", "validation");
  const committed = await deps.entryRepo.commitYieldAtomic(input);
  if (!committed) throw new DomainError("当前回合不能交棒：发言不属于本轮、已更新/结束/中断，或角色不允许。", "validation");
  return committed;
}

function hostAbortGuard(route: YieldRoute, isHostAborted?: () => boolean): (() => boolean) | undefined {
  const ownership = route.reply ?? route.dispatch ?? route.binding;
  return ownership ? () => !ownership.isCurrent() || !!isHostAborted?.() : isHostAborted;
}

async function commitRoute(deps: YieldDeps, context: { input: CreateYieldEntryInput; invoke: Invoke; yieldEntry: Entry; route: YieldRoute; otterName: string; now: string }, signal?: AbortSignal, isHostAborted?: () => boolean) {
  const { input, invoke, yieldEntry, route, otterName, now } = context;
  const endEntry = route.roomHandover ? makeInvokeEndEntry({ ...input, status: "completed" }, otterName, now) : undefined;
  const hostAborted = hostAbortGuard(route, isHostAborted);
  if ((endEntry || route.liveDispatch) && input.yieldTargets.some(target => target !== "user")) {
    return commitRoomYield(deps, { ...input, yieldEntry, endEntry: endEntry ?? makeInvokeEndEntry({ ...input, status: "completed" }, otterName, now),
      ...(route.liveDispatch && route.dispatch && { roomTeamAttempt: route.dispatch.attempt }) }, signal, hostAborted);
  }
  return commitYield(deps, { ...input, endEntry, yieldEntry, roomUserAttempt: route.roomUserAttempt,
    previousRoomUserAttempt: route.previousRoomUserAttempt,
    roomTeamAttempt: isRoomInvoke(invoke) ? (route.reply ?? (route.liveDispatch ? route.dispatch : undefined))?.attempt : undefined }, signal, hostAborted);
}

/** 普通 yield 只交棒；保留受保护房间路径的既有执行权边界。 */
export async function createYieldEntry(deps: YieldDeps, input: CreateYieldEntryInput, signal?: AbortSignal, isHostAborted?: () => boolean): Promise<YieldEntryResult> {
  const otter = await deps.otterRepo.getById(input.otterId);
  if (!otter) throw new DomainError(`createYieldEntry: otterId 不存在: ${input.otterId}`, "not_found");
  const invoke = await deps.invokeRepo.getInvokeById(input.invokeId);
  if (!invoke) throw new DomainError(`createYieldEntry: invoke 不存在: ${input.invokeId}`, "not_found");
  assertExternalYieldAllowed(invoke, input.yieldTargets, input.assignmentRole);
  const now = new Date().toISOString();
  const yieldEntry = buildYieldEntry(input, otter.name, now);
  const route = resolveYieldRoute(input, invoke, otter.type);
  const committed = await commitRoute(deps, { input, invoke, yieldEntry, route, otterName: otter.name, now }, signal, isHostAborted);
  return { ...committed, roomHandover: route.roomHandover };
}
