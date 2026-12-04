import type { ContextView, EntryId, HookApi } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { PROJECT_MIN_CHARS } from "./toolresult-externalizer";

/**
 * 发送层历史投影的 run 归属证明（durable 路径专用）。
 *
 * 为什么不用角色索引边界：同一活跃 run 内 steer 插入的 user 消息、tool_search 激活触发的
 * system 声明、多步工具链的后续 assistant 都会移动角色边界，把刚返回的工具结果误当历史。
 * 为什么不用消息引用：hook 的 messages 来自 generation 按 cutoff 装配的 view，hook 内另读
 * ContextView 是独立装配，跨快照对象引用不一致。
 *
 * 证明链：LiveDoc.run（taskId 必须等于当前 hook 任务，防串任务）的 first 是当前活跃 run
 * 的首条 entry；ContextView.entries/contributions 给出可见 entry 与实际贡献消息的配对。
 * 对每个 toolCallId 收集全部可见归属证据：任一证据属当前 run → 同 key 全部保留（覆盖 ID
 * 复用与快照歧义）；证据全部早于 first → 已结束 run，可投影；无证据或读取失败 → 保留。
 * 只读当前可见上下文，不扫描已被压缩/重置淘汰的原始历史。
 */

/** 投影候选快扫：存在图片块或超门槛文本的 toolResult 才值得读 run 归属（无候选零额外读，O(n) 纯内存）。 */
export function hasProjectionCandidate(messages: readonly unknown[]): boolean {
  for (const m of messages as any[]) {
    if (m?.role !== "toolResult" || !Array.isArray(m.content)) continue;
    for (const c of m.content) {
      if (c?.type === "image") return true;
      if (c?.type === "text" && typeof c.text === "string" && c.text.length > PROJECT_MIN_CHARS) return true;
    }
  }
  return false;
}

/** 消息归属证据键：toolResult 取 toolCallId；assistant 取首个 toolCall 块 id；其余无证据。 */
function evidenceKey(message: any): string | undefined {
  if (message?.role === "toolResult" && typeof message.toolCallId === "string") return message.toolCallId;
  if (message?.role === "assistant" && Array.isArray(message.content)) {
    for (const c of message.content) {
      if (c?.type === "toolCall" && typeof c.id === "string") return c.id;
    }
  }
  return undefined;
}

/** 收集 entry 贡献消息的全部归属证据键（toolResult 的 toolCallId + assistant 的 toolCall 块 id）。 */
function entryEvidenceKeys(model: readonly unknown[] | undefined): string[] {
  const keys: string[] = [];
  for (const m of model ?? []) {
    const key = evidenceKey(m);
    if (key !== undefined) keys.push(key);
  }
  return keys;
}

type RunEvidence = { historical: boolean; current: boolean };

/** 收集可见 entry 的 run 归属证据；entries 与 contributions 必须按 SDK 契约一一同位配对。 */
function collectRunEvidence(view: ContextView, pending: ReadonlySet<string>, first: EntryId): Map<string, RunEvidence> {
  if (view.entries.length !== view.contributions.length) throw new Error("ContextView entries/contributions length mismatch");
  const evidence = new Map<string, RunEvidence>();
  for (let i = 0; i < view.entries.length; i++) {
    const owner = view.entries[i].id;
    for (const key of entryEvidenceKeys(view.contributions[i])) {
      if (!pending.has(key)) continue;
      const state = evidence.get(key) ?? { historical: false, current: false };
      if (owner < first) state.historical = true;
      else state.current = true;
      evidence.set(key, state);
    }
  }
  return evidence;
}

/**
 * 构造「已结束 run 历史」逐消息判定；无法证明 run 归属时返回 undefined（调用方整体不投影）。
 * 判定三分：可见证据全属已结束 run → true（可投影）；任一证据属当前活跃 run → false；
 * 无证据/配对异常/读取失败 → false。viewReader 由持有公共 Conversation 的调用方提供。
 */
export async function resolveHistoricalPredicate(
  api: HookApi,
  context: Context,
  stage: readonly unknown[],
  viewReader: () => Promise<ContextView>,
): Promise<((message: any, index: number) => boolean) | undefined> {
  try {
    const live = await api.snapshot(LiveDoc, api.conversationId, context);
    const run = live?.run;
    if (!run || run.taskId !== api.taskId || run.first === undefined) return undefined;
    const pending = new Set<string>();
    for (const m of stage as any[]) {
      const key = evidenceKey(m);
      if (key !== undefined) pending.add(key);
    }
    if (pending.size === 0) return undefined;
    const evidence = collectRunEvidence(await viewReader(), pending, run.first);
    return (message) => {
      const key = evidenceKey(message);
      if (key === undefined) return false;
      const state = evidence.get(key);
      return state?.historical === true && !state.current;
    };
  } catch {
    return undefined;
  }
}
