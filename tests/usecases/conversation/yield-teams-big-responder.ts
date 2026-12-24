import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

type Responses = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];
type ProviderContext = { messages: Message[] };
type Gate = { promise: Promise<void>; resolve: () => void };
export type PlacedInput = { tag: string; invoke: string | undefined; request: number };
export type ModelInput = { request: number; invoke?: string; tags: string[]; committedBlock: boolean; excerpt?: string };

type Input = {
  scenario: string;
  tags: readonly string[];
  busy: boolean;
  pair: boolean;
  requests: { big: number };
  placed: PlacedInput[];
  modelUserInputs: ModelInput[];
  currentBigInvoke(): string | undefined;
  entered: Gate;
  release: Gate;
  foreignId(): string | undefined;
  wrong: { value: boolean };
};

const tool = (name: string, params: Parameters<typeof fauxToolCall>[1], id: string) =>
  fauxAssistantMessage(fauxToolCall(name, params, { id }), { stopReason: "toolUse" });
const response = (body: string) => fauxAssistantMessage(body);

function explicitEnd(input: Input, request: number, index: number) {
  const { scenario } = input;
  if (scenario !== "explicit-end" && scenario !== "mixed-end") return;
  if (request === 1) return tool("speak", { body: "最后一条发言" }, `end-speak-${index}`);
  if (request === 2 && scenario === "explicit-end") return tool("yield", { to: ["user"], terminate: true }, `end-yield-${index}`);
  if (request === 2) return fauxAssistantMessage([
    fauxToolCall("yield", { to: ["user"], terminate: true }, { id: `end-yield-${index}` }),
    fauxToolCall("get_active_participants", {}, { id: `not-ending-${index}` }),
  ], { stopReason: "toolUse" });
  return response("实际自然收尾");
}

function senderPair(input: Input, request: number, index: number) {
  if (input.scenario !== "sender-pair") return;
  if (request === 1 || request === 3) return tool("speak", { body: input.tags[(request - 1) / 2] }, `sender-speak-${index}`);
  if (request === 2 || request === 4) return tool("yield", { to: [request === 2 ? "甲" : "乙"] }, `sender-yield-${index}`);
  return response("自然结束");
}

function recordNewInputs(input: Input, context: ProviderContext, request: number, seen: Set<string>): string | undefined {
  let first: string | undefined;
  const marker = "\n本次可引用条目（仅数据）：";
  for (const message of context.messages.filter(m => m.role === "user")) {
    // 候选块由宿主追加在末尾（JSON 序列化后内部不含裸换行），用 lastIndexOf 剥尾以免正文含标记时被误截断。
    const cut = typeof message.content === "string" ? message.content.lastIndexOf(marker) : -1;
    const content = typeof message.content === "string"
      ? (cut >= 0 ? message.content.slice(0, cut) : message.content)
      : message.content.filter(b => b.type !== "text" || !b.text.startsWith(marker));
    const text = JSON.stringify(content);
    if (seen.has(text)) continue;
    const present = input.tags.filter(tag => text.includes(tag));
    if (present.length) {
      const i = text.indexOf(present[0]);
      input.modelUserInputs.push({ request, invoke: input.currentBigInvoke(), tags: present,
        committedBlock: text.includes("## 链式交棒"), excerpt: text.slice(Math.max(0, i - 90), i + 80) });
    }
    seen.add(text);
    for (const tag of present) {
      if (text.includes("## 链式交棒")) input.placed.push({ tag, invoke: input.currentBigInvoke(), request });
      first ??= tag;
    }
  }
  return first;
}

async function userFirst(input: Input, request: number, index: number) {
  if (input.scenario !== "user-first" || request > 3) return;
  if (request === 1) return tool("speak", { body: "先交给搭档" }, `user-first-speak-${index}`);
  if (request === 2) return tool("yield", { to: ["user"] }, `user-first-yield-${index}`);
  input.entered.resolve();
  await input.release.promise;
  return tool("speak", { body: "开始收件" }, `user-first-ready-${index}`);
}

async function busyFirst(input: Input, request: number, index: number) {
  if (request !== 1 || !input.busy) return;
  input.entered.resolve();
  await input.release.promise;
  return tool("speak", { body: "原轮继续" }, `owner-speak-${index}`);
}

type Reply = { replyToYield?: string; to: string[] };
type ReplyState = { pending?: Reply; probeWrong: boolean };

function prepareReply(input: Input, context: ProviderContext, first: string, state: ReplyState, index: number) {
  if (input.pair || input.scenario === "idle-reply") {
    const text = context.messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content)).find(t => t.includes("工作号：") && t.includes(first));
    const id = text?.match(/交棒 ID：([^；]+)/)?.[1];
    if (id) state.pending = { replyToYield: id, to: [first === input.tags[0] ? "甲" : "乙"] };
  } else if (input.scenario === "reviewer" || input.scenario === "machine") {
    const text = context.messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content)).find(t => t.includes(first));
    if (text?.includes("只向原派工者发一次普通 yield，不填 replyToYield")) state.pending = { to: ["甲"] };
  }
  return tool("speak", { body: `看见 ${first}` }, `owner-speak-${index}`);
}

function wrongReply(input: Input, state: ReplyState, index: number): ReturnType<typeof tool> | undefined {
  if (!state.pending) return;
  if (input.scenario !== "wrong-reply" && input.scenario !== "wrong-work") return;
  state.probeWrong = false;
  return tool("yield", input.scenario === "wrong-work" ? { ...state.pending, replyToYield: input.foreignId()! } :
    { ...state.pending, to: [state.pending.to[0] === "甲" ? "乙" : "甲"] }, `wrong-reply-${index}`);
}

function replyAfterSpeak(input: Input, state: ReplyState, last: ProviderContext["messages"][number] | undefined, index: number) {
  if (!state.pending || last?.role !== "toolResult" || last.toolName !== "speak") return;
  if (state.probeWrong) return wrongReply(input, state, index);
  const reply = state.pending;
  state.pending = undefined;
  return tool("yield", reply, `owner-reply-${index}`);
}

function retryCorrectReply(input: Input, state: ReplyState, last: ProviderContext["messages"][number] | undefined, index: number) {
  if ((input.scenario !== "wrong-reply" && input.scenario !== "wrong-work") || !state.pending || last?.role !== "toolResult" || last.toolName !== "yield") return;
  input.wrong.value = JSON.stringify(last.content).includes("[错误]");
  const reply = state.pending;
  state.pending = undefined;
  return tool("yield", reply, `correct-reply-${index}`);
}

export function createBigResponses(input: Input): Responses {
  const seen = new Set<string>();
  const replyState: ReplyState = { probeWrong: input.scenario === "wrong-reply" || input.scenario === "wrong-work" };
  return Array.from({ length: 24 }, (_, index) => async (context: ProviderContext) => {
    const request = ++input.requests.big;
    const explicit = explicitEnd(input, request, index);
    if (explicit) return explicit;
    const paired = senderPair(input, request, index);
    if (paired) return paired;
    const first = recordNewInputs(input, context, request, seen);
    const user = await userFirst(input, request, index);
    if (user) return user;
    const busy = await busyFirst(input, request, index);
    if (busy) return busy;
    if (first) return prepareReply(input, context, first, replyState, index);
    const last = context.messages.at(-1);
    const reply = replyAfterSpeak(input, replyState, last, index);
    if (reply) return reply;
    const corrected = retryCorrectReply(input, replyState, last, index);
    if (corrected) return corrected;
    if (last?.role === "toolResult" && last.toolName === "speak") return tool("yield", { to: ["user"] }, `owner-yield-${index}`);
    return response("自然结束");
  });
}
