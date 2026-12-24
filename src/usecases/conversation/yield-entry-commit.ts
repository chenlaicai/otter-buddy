import { DomainError } from "@entities/errors";
import type { Entry } from "@entities/conversation/entry";
import type { Invoke } from "@entities/conversation/invoke";
import { isRoomInvoke } from "@entities/conversation/execution-mode";
import type { OtterRepository } from "@usecases/otter/otter-repository";
import { roomUserAttemptContext, roomTeamDispatchContext, teamReplyContext } from "./room-user-attempt-context";
import type { EntryRepository, RoomUserAttempt, YieldCommit } from "./entry-repository";
import type { InvokeRepository } from "./invoke-repository";
import { assertExternalYieldAllowed } from "./yield-assignment";
import { makeInvokeEndEntry } from "./invoke-end-entry";
import type { CreateYieldEntryInput, YieldEntryResult } from "./send-entry";

type YieldDeps = {
  entryRepo: EntryRepository;
  invokeRepo: InvokeRepository;
  otterRepo: OtterRepository;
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

function buildYieldMetadata(input: CreateYieldEntryInput): Record<string, unknown> | null {
  const metadata: Record<string, unknown> = {};
  if (input.replyToYield) metadata.replyToYield = input.replyToYield;
  if (input.terminate) metadata.terminateRequested = true;
  if (input.assignmentRole) metadata.assignmentRole = input.assignmentRole;
  if (input.yieldMode) metadata.yieldMode = input.yieldMode;
  if (input.yieldReason) metadata.yieldReason = input.yieldReason;
  if (input.handoffNote) metadata.handoffNote = input.handoffNote;
  if (input.expectsPartnerDecision) metadata.expectsPartnerDecision = true;
  return Object.keys(metadata).length > 0 ? metadata : null;
}

function buildYieldEntry(input: CreateYieldEntryInput, otterName: string, now: string): Entry {
  return {
    id: crypto.randomUUID(), conversationId: input.conversationId, sequenceNum: 0, entryType: "yield",
    senderType: null, senderId: null, body: `→ 交给 ${input.yieldTargets.join(", ")}`, invokeId: input.invokeId,
    yieldTargets: input.yieldTargets, status: "completed", source: null,
    metadata: buildYieldMetadata(input),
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
  const roomHandover = isRoomInvoke(invoke) && !roomUserAttempt && !input.replyToYield && !liveDispatch &&
    input.yieldTargets.every(target => target === "user");
  if (input.terminate && roomHandover) throw new DomainError("当前受保护交棒不允许请求显式结束。", "validation");
  return { reply, dispatch, binding, liveDispatch, roomUserAttempt, previousRoomUserAttempt, roomHandover };
}

async function commitYield(deps: YieldDeps, input: CommitInput, signal?: AbortSignal, isHostAborted?: () => boolean) {
  // 宿主可先收到取消而 SDK 尚未同步。最后一次查阅已结束；检查后同步进入事务。
  if (signal?.aborted || isHostAborted?.()) throw new DomainError("本轮已中断，未提交本次交棒。", "validation");
  const committed = await deps.entryRepo.commitYieldAtomic(input);
  if (!committed) throw new DomainError("当前回合不能交棒：同一目标刚完成紧邻交棒（重复提交已拦截），或当前回合已结束/中断、执行权归属已变更。", "validation");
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
