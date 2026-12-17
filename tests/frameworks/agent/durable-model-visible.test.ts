/**
 * durable 模型可见输入回归：本地录音网关捕获真实 wire，零外部 LLM。
 * 不只检查 options/装配参数，而是断言身份与 skills 最终确实进入 system 面。
 */
import { describe, it, beforeAll, afterAll, expect, vi } from "vitest";
import { bootCapabilityApp, type CapabilityContext } from "../../capability/helpers/boot";
import {
  createConversation,
  sendUserMessage,
  waitForOtterMessage,
  listMessages,
  latestUserSeq,
} from "../../capability/helpers/assert-behavior";
import { RecordingGateway, speakScript, yieldScript } from "../../capability/helpers/model-visible";

describe("durable 模型可见身份与 skills（录音网关）", () => {
  let gateway: RecordingGateway;
  let ctx: CapabilityContext;

  beforeAll(async () => {
    gateway = await RecordingGateway.start();
    gateway.queue([
      speakScript("第一轮固定答复"),
      yieldScript({ to: ["user"], terminate: true }),
      speakScript("第二轮固定答复"),
      yieldScript({ to: ["user"], terminate: true }),
    ]);
    ctx = await bootCapabilityApp({ recordingGatewayUrl: gateway.url });
  }, 300_000);

  afterAll(async () => {
    ctx?.cleanup();
    await gateway?.stop();
  });

  it("两轮 4 次请求都携带身份，首轮 system 含真实 skills", async () => {
    const convId = await createConversation(ctx, "durable wire 身份与技能");
    await sendUserMessage(ctx, convId, "第一轮：请直接收尾。");
    const first = await waitForOtterMessage(ctx, convId, { timeoutMs: 120_000 });
    expect(first.status).toBe("completed");

    await sendUserMessage(ctx, convId, "第二轮：再次收尾。");
    const userSeq2 = latestUserSeq((await listMessages(ctx, convId)).filter(m => m.st === "user"));
    const second = await waitForOtterMessage(ctx, convId, { timeoutMs: 120_000, afterSeq: userSeq2 });
    expect(second.status).toBe("completed");

    expect(gateway.requests.length).toBe(4);
    for (const request of gateway.requests) {
      const system = JSON.stringify((request as { system?: unknown }).system ?? "");
      expect(system.length).toBeGreaterThan(100);
      expect(system).toContain("大獭");
    }
    const firstSystem = JSON.stringify((gateway.requests[0] as { system?: unknown }).system ?? "");
    expect(firstSystem).toContain("<available_skills>");
    expect(firstSystem).toContain("requirement-analysis");
  }, 300_000);

  it("HTTP 双轮通过真实 SDK 的冷启动和池复用交棒给另一位海獭", { timeout: 20_000 }, async () => {
    const convId = await createConversation(ctx, "冷启动与复用交棒");
    const peer = await ctx.built.usecases.createOtter.execute({ name: "接棒测试獭", type: "small", conversationId: convId });
    await ctx.built.usecases.manageParticipant.join(convId, peer.id, "接棒测试獭加入");
    const host = (await ctx.built.repos.conversation.getActiveParticipants(convId)).find(p => p.otterId !== peer.id)!;

    const hostName = (await ctx.built.repos.otter.getById(host.otterId))!.name;
    for (const text of ["冷启动", "复用"]) {
      gateway.queue([
        speakScript(`${text}发给同伴`),
        yieldScript({ to: [peer.name], terminate: true }),
        speakScript(`${text}接到棒`),
        yieldScript({ to: [hostName], terminate: true }),
        speakScript(`${text}收悉`),
        yieldScript({ to: ["user"], terminate: true }),
      ]);
      await sendUserMessage(ctx, convId, `${text}任务`, { talkingStonePassedTo: [host.otterId] });
      await vi.waitFor(async () => {
        const entries = await ctx.built.repos.entry.getEntries(convId, { entryType: "speak" });
        expect(entries.some(e => e.senderId === peer.id && e.body === `${text}接到棒`)).toBe(true);
        expect(entries.some(e => e.senderId === host.otterId && e.body === `${text}收悉`)).toBe(true);
        expect(ctx.built.agentInvoker.isRunning(host.otterId)).toBe(false);
        expect(ctx.built.agentInvoker.isRunning(peer.id)).toBe(false);
      }, { timeout: 8000 });
    }

    const yields = (await ctx.built.repos.entry.getEntries(convId, { entryType: "yield" })).filter(e => e.yieldTargets?.includes(peer.id));
    const returned = (await ctx.built.repos.entry.getEntries(convId, { entryType: "yield" })).filter(entry => entry.yieldTargets?.includes(host.otterId));
    expect(returned).toHaveLength(2);
    const hostHops = await ctx.built.repos.invoke.getInvokes(convId, { otterId: host.otterId });
    expect(hostHops.filter(hop => hop.metadata?.yieldEntryId).map(hop => hop.metadata?.yieldEntryId)).toEqual(returned.map(entry => entry.id));
    expect((await ctx.built.repos.conversation.listConversationsWithMeta("user")).items)
      .toContainEqual(expect.objectContaining({ id: convId, activityStatus: "idle" }));
    const hops = await ctx.built.repos.invoke.getInvokes(convId, { otterId: peer.id });
    expect(hops).toHaveLength(2);
    expect(hops.map(hop => hop.metadata?.yieldEntryId)).toEqual(yields.map(entry => entry.id));
  });
});
