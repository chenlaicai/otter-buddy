/**
 * 能力测试：模型可见内容重建比对（前置）。
 *
 * 机制：boot 指向本地录音网关（伪 anthropic 端点），SDK 全链路照常发真实请求——
 * wire 级请求体即模型可见输入的最终真相（system + messages + tools）。
 * 网关回放脚本化 speak+yield 响应驱动确定性对话。录音 → 规范化 → 快照。
 *
 * 三种运行模式：
 * - 默认（无环境变量）：结构健全性 + 规范化确定性自检——CI 常规价值
 * - A3_SNAPSHOT_CAPTURE=<file>：写基线快照（在基线分支/旧代码上跑）
 * - A3_SNAPSHOT_FILE=<file>：与基线快照逐字段比对（在重构分支上跑）——
 *   重构工作流：旧分支 capture → 新分支 compare，diff 为空 = 模型所见零漂移
 *
 * 注：本用例走录音网关而非真 LLM 端点（确定性要求），与 llmAvailable skip 逻辑无关。
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { readSSEEvents } from "../helpers/sse";
import { bootCapabilityApp, type CapabilityContext } from "./helpers/boot";
import {
  createConversation,
  sendUserMessage,
  waitForOtterMessage,
  listMessages,
  latestUserSeq,
} from "./helpers/assert-behavior";
import {
  RecordingGateway,
  speakScript,
  yieldScript,
  canonicalizeRequests,
  stableStringify,
  diffCanonical,
  buildSnapshot,
  writeSnapshot,
  readSnapshot,
} from "./helpers/model-visible";

const SCENARIO = "model-visible-parity-v1";

describe("A3: 模型可见内容重建比对（录音网关确定性场景）", () => {
  let gateway: RecordingGateway;
  let ctx: CapabilityContext;

  beforeAll(async () => {
    gateway = await RecordingGateway.start();
    gateway.queue([
      speakScript("第一轮固定答复：收到，一切正常。"),
      yieldScript(),
      speakScript("第二轮固定答复：任务完成。"),
      yieldScript(),
    ]);
    ctx = await bootCapabilityApp({ recordingGatewayUrl: gateway.url });
  });

  afterAll(async () => {
    ctx?.cleanup();
    await gateway?.stop();
  });

  it("默认房间两轮对话各完成两次模型请求，收尾事件与历史对齐且无接棒", async () => {
    const convId = await createConversation(ctx, "A3 比对场景");
    const sent = await ctx.built.app.request(`/api/conversations/${convId}/messages`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ senderId: "capability-tester", body: "A3-第一轮：请直接收尾，不需要工具。" }),
    });
    expect(sent.status).toBe(200);
    const events = await readSSEEvents(sent);
    // 新建对话默认走房间，交回搭档即移交执行权。
    const yieldEvents = events.filter(e => e.event === "entry.yield");
    expect(yieldEvents).toHaveLength(1);
    expect(yieldEvents[0]!.data.invokeEndEntryId).toBeTruthy();
    // 无接棒：交给搭档（yieldTargets 仅 user，无其他獭）；旧 protocol 下这里用「无 entry.yield」表达，现已变为非空。
    expect(yieldEvents[0]!.data.yieldTargets).toEqual(["user"]);
    expect(events.filter(e => e.event === "entry.retry")).toEqual([]);
    const invokeEnd = events.filter(e => e.event === "invoke.end" && e.data.status === "completed");
    expect(invokeEnd).toHaveLength(1);
    expect(invokeEnd[0]!.data.invokeEndEntryId).toBeUndefined();
    const history = await (await ctx.built.app.request(`/api/conversations/${convId}/entries?limit=20`)).json() as { entries: unknown[] };
    expect(history.entries).toContainEqual(expect.objectContaining({
      id: yieldEvents[0]!.data.invokeEndEntryId, entryType: "invoke_end",
    }));
    const listed = await (await ctx.built.app.request("/api/conversations")).json() as { items: unknown[] };
    expect(listed.items).toContainEqual(expect.objectContaining({ id: convId, activityStatus: "idle" }));
    const first = await waitForOtterMessage(ctx, convId, { timeoutMs: 120_000 });
    expect(first.status).toBe("completed");

    /** 锚定第二轮 user 消息的 seq：waitForOtterMessage 的 afterSeq 必须越过第一轮的全部消息
     *  （锚第一轮 user 的 seq 会误匹配第一轮 otter 的 completed） */
    await sendUserMessage(ctx, convId, "A3-第二轮：再次收尾。");
    const userSeq2 = latestUserSeq((await listMessages(ctx, convId)).filter((m) => m.st === "user"));
    const second = await waitForOtterMessage(ctx, convId, { timeoutMs: 120_000, afterSeq: userSeq2 });
    expect(second.status).toBe("completed");

    /** speak+yield 拆分：每轮 = speak 请求 + yield 请求（speak 不终止回合） */
    expect(gateway.requests.length).toBe(4);

    /** 第 1 次请求：system 非空、工具表含 speak 与 yield、消息含本轮 user 输入 */
    const r0 = gateway.requests[0] as {
      system?: unknown;
      tools?: Array<{ name: string }>;
      messages?: unknown[];
    };
    expect(JSON.stringify(r0.system ?? "").length).toBeGreaterThan(100);
    expect(r0.tools?.map((t) => t.name)).toContain("speak");
    expect(r0.tools?.map((t) => t.name)).toContain("yield");
    expect(JSON.stringify(r0.messages)).toContain("A3-第一轮");

    /** 第 3 次请求（第二轮 speak）：上下文累积——含speak/yield tool_use、其 tool_result、新的 user 输入 */
    const r2dump = JSON.stringify(gateway.requests[2]);
    expect(r2dump).toContain("speak");
    expect(r2dump).toContain("yield");
    expect(r2dump).toContain("tool_result");
    expect(r2dump).toContain("A3-第二轮");
  }, 300_000);

  it("规范化确定性：同一份原始请求两次规范化结果完全一致", () => {
    const a = canonicalizeRequests(gateway.requests, { tmpDir: ctx.tmpDir });
    const b = canonicalizeRequests(gateway.requests, { tmpDir: ctx.tmpDir });
    expect(stableStringify(a)).toBe(stableStringify(b));
    /** 规范化确实发生了：快照里不含原始 tmpDir 路径与裸 UUID */
    const dump = stableStringify(a);
    expect(dump).not.toContain(ctx.tmpDir);
    expect(dump).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  });

  it("快照模式：A3_SNAPSHOT_CAPTURE 写基线 / A3_SNAPSHOT_FILE 逐字段比对", () => {
    const canonical = canonicalizeRequests(gateway.requests, { tmpDir: ctx.tmpDir });

    const captureTo = process.env.A3_SNAPSHOT_CAPTURE;
    if (!captureTo && !process.env.A3_SNAPSHOT_FILE) {
      /** 默认模式也不能空跑：至少断言快照规模（防 vacuous pass） */
      expect(canonical.length).toBe(4);
      return;
    }
    if (captureTo) {
      writeSnapshot(captureTo, buildSnapshot(SCENARIO, canonical));
      console.log(`[A3] 基线快照已写入 ${captureTo}（${canonical.length} 次请求）`);
      return;
    }

    const compareWith = process.env.A3_SNAPSHOT_FILE;
    if (compareWith) {
      const snap = readSnapshot(compareWith);
      expect(snap.scenario, `快照场景不匹配：期望 ${SCENARIO}，实际 ${snap.scenario}`).toBe(SCENARIO);
      const diffs = diffCanonical(snap.canonical, canonical);
      expect(
        diffs,
        `模型可见输入与基线漂移（${diffs.length} 处差异，前若干条）：\n${diffs.join("\n")}`,
      ).toEqual([]);
      console.log(`[A3] 与基线 ${compareWith} 比对通过：${canonical.length} 次请求逐字段等价`);
    }
  });
});

// 独立录音网关，不让普通回合的自然退出请求混入房间的四请求快照。
it("普通对话交棒不终结，第三次请求自然停手后唯一结束事件与历史同 ID", async () => {
  const gateway = await RecordingGateway.start();
  let ctx: CapabilityContext | undefined;
  try {
    gateway.queue([speakScript("普通对话答复。"), yieldScript(), { text: "结束。" }]);
    ctx = await bootCapabilityApp({ recordingGatewayUrl: gateway.url });
    const id = await createConversation(ctx, "普通交棒");
    // 在首次发消息前，仅将临时库中本用例的会话还原成没有房间路由的存量会话。
    expect(ctx.built.db.prepare("DELETE FROM conversation_runtime_routes WHERE conversation_id = ? AND mode = 'room'").run(id).changes).toBe(1);
    const sent = await ctx.built.app.request(`/api/conversations/${id}/messages`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ senderId: "capability-tester", body: "请直接收尾。" }),
    });
    expect(sent.status).toBe(200);
    const events = await readSSEEvents(sent);
    const yields = events.filter(e => e.event === "entry.yield");
    const ends = events.filter(e => e.event === "invoke.end");
    expect(yields).toHaveLength(1);
    expect(yields[0]!.data.yieldTargets).toEqual(["user"]);
    expect(yields[0]!.data).not.toHaveProperty("invokeEndEntryId");
    expect(ends).toHaveLength(1);
    expect(ends[0]!.data).toMatchObject({ status: "completed", invokeEndEntryId: expect.any(String) });
    expect(events.indexOf(ends[0]!)).toBeGreaterThan(events.indexOf(yields[0]!));
    expect(events.some(e => e.event === "entry.retry")).toBe(false);
    expect(gateway.requests).toHaveLength(3);
    const history = await (await ctx.built.app.request(`/api/conversations/${id}/entries?limit=20`)).json() as { entries: { id: string; entryType: string }[] };
    expect(history.entries.filter(e => e.entryType === "invoke_end").map(e => e.id)).toEqual([ends[0]!.data.invokeEndEntryId]);
  } finally {
    ctx?.cleanup();
    await gateway.stop();
  }
}, 120_000);
