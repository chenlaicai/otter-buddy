import { describe, it, expect, vi } from "vitest";
import { committedYieldFixture } from "../../helpers/committed-yield";
import { DispatchChainEngine, type InvokeFn } from "@usecases/conversation/dispatch-chain-engine";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { Logger } from "@usecases/ports/logger";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { EntryRepository } from "@usecases/conversation/entry-repository";
import type { InvokeRepository } from "@usecases/conversation/invoke-repository";
import type { LiveYieldInput } from "@usecases/ports/yield-routing";
import { PartnerResolver } from "@usecases/im/partner-resolver";
import type { Message } from "@entities/conversation/message";

function makeMsg(overrides: Partial<Message> = {}): Message {
  return {
    id: "m-1", conversationId: "conv-1", senderId: "otter-1",
    senderType: "otter", status: "completed",
    segments: [{ id: "seg-1", messageId: "m-1", body: "hi", sequenceNum: 0, createdAt: "" }],
    sequenceNum: 1,
    talkingStonePassedTo: [], contextTokens: null, contextTokensMax: null,
    source: "web", senderName: "Test Otter", createdAt: "", completedAt: "",
    ...overrides,
  };
}

function makeMocks() {
  const commits = committedYieldFixture();
  const updateLastReadSeq = vi.fn();
  // 链引擎改读行级 tsp（getMessageById 的 talkingStonePassedTo），
  // mock 默认按 messageId 返回对应消息行（tsp 默认空）——需 yield 路由的测试自行 override mockImplementation 注册行级 tsp
  const getMessageById = vi.fn(async (messageId: string) => makeMsg({ id: messageId }));
  const getLastMessageBySender = vi.fn().mockResolvedValue(makeMsg());

  const conversationRepo = {
    getActiveParticipants: vi.fn().mockResolvedValue([]),
    getUnreadMessages: vi.fn().mockResolvedValue([]),
    getMaxTurnNumber: vi.fn().mockResolvedValue(0),
    updateLastReadSeq, getLastMessageBySender,
    getMessageById,
    getParticipant: vi.fn().mockResolvedValue(null),
  } as unknown as ConversationRepository;

  const queryOtter = { getById: vi.fn().mockResolvedValue(null) } as unknown as QueryOtter;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
  // 彻底切换：未读注入读 entries——mock entryRepo（entry 形状）
  const entryRepo = {
    getUnreadEntries: vi.fn().mockResolvedValue([]),
    getEntries: vi.fn().mockResolvedValue([]),
    getEntryById: vi.fn(commits.entry),
  } as unknown as EntryRepository;
  const getInvokeById = vi.fn(commits.owner);
  const invokeRepo = {
    getInvokeById,
  } as unknown as InvokeRepository;

  return { commits, conversationRepo, queryOtter, logger, entryRepo, invokeRepo, getInvokeById, updateLastReadSeq, getMessageById, getLastMessageBySender };
}

describe("executeChain nextTargets 路由（#474: 熔断重启后 yield 交棒失效）", () => {
  it("scheduler 路径：小獭 yield 回任务属主，属主被唤醒", async () => {
    const m = makeMocks();
    const invoked: string[] = [];
    const engine = new DispatchChainEngine(m);
    await engine.executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "owner-otter", initialTargets: ["otter-worker"],
      invokeFn: async params => {
        invoked.push(params.otterId);
        if (params.otterId === "otter-worker") m.commits.publish(params, "m-work", ["owner-otter"]);
        return { messageId: params.otterId === "otter-worker" ? "m-work" : "m-owner" };
      },
    });
    expect(invoked).toEqual(["otter-worker", "owner-otter"]);
  });

  it("reviewer 的实际派工条目与原用户触发锚独立", async () => {
    const m = makeMocks();
    const calls: Array<Pick<Parameters<InvokeFn>[0], "otterId" | "assignmentRole" | "triggerMessageId" | "yieldEntryId">> = [];
    let committed: string | undefined;
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "审查", senderId: "user", triggerMessageId: "user-entry-original", initialTargets: ["big"],
      invokeFn: async params => {
        const { otterId, assignmentRole, triggerMessageId, yieldEntryId } = params;
        calls.push({ otterId, assignmentRole, triggerMessageId, yieldEntryId });
        if (otterId === "big") committed = m.commits.publish(params, "inv-big", ["reviewer"], "reviewer");
        return { messageId: `inv-${otterId}` };
      },
    });
    expect(calls).toEqual([
      { otterId: "big", assignmentRole: undefined, triggerMessageId: "user-entry-original", yieldEntryId: undefined },
      { otterId: "reviewer", assignmentRole: "reviewer", triggerMessageId: "user-entry-original", yieldEntryId: committed },
    ]);
  });

  it("yield to user 不启动模型", async () => {
    const m = makeMocks();
    const invoked: string[] = [];
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "user", initialTargets: ["otter-worker"],
      invokeFn: async params => {
        invoked.push(params.otterId);
        if (params.otterId === "otter-worker") m.commits.publish(params, "m-work", ["user"]);
        return { messageId: "m-work" };
      },
    });
    expect(invoked).toEqual(["otter-worker"]);
  });

  it("self-yield 合法；通用历史缺失时不凭空拦截已提交的自续", async () => {
    const m = makeMocks();
    const invoked: string[] = [];
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "owner-otter", initialTargets: ["otter-worker"],
      invokeFn: async params => {
        invoked.push(params.otterId);
        const messageId = `invoke-${invoked.length}`;
        if (invoked.length < 12) m.commits.publish(params, messageId, ["otter-worker"]);
        return { messageId };
      },
    });
    expect(invoked).toEqual(Array(12).fill("otter-worker"));
  });

  it("同一 hop 更换 invoke 后的失败回传不会覆盖先前给人的已提交交棒", async () => {
    const m = makeMocks();
    vi.mocked(m.conversationRepo.getActiveParticipants).mockResolvedValue([{ otterId: "owner" } as never]);
    vi.mocked(m.queryOtter.getById).mockResolvedValue({ id: "owner", status: "active", name: "owner" } as never);
    const starts: string[] = [];
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "owner", initialTargets: ["worker"],
      invokeFn: async params => {
        starts.push(params.otterId);
        if (params.otterId !== "worker") return { messageId: "owner" };
        m.commits.publish(params, "pre-retry", ["user"]);
        return { messageId: "replacement", failureReturn: { invokeId: "replacement", kind: "no-yield-exhausted" } };
      },
    });
    expect(starts).toEqual(["worker"]);
  });

  it.each([
    { lookup: "missing", expected: ["worker"], diagnostic: "Committed yield ownership did not match its publishing hop" },
    { lookup: "wrong-owner", expected: ["worker"], diagnostic: "Committed yield ownership did not match its publishing hop" },
    { lookup: "query-error", expected: ["worker"], diagnostic: "Committed yield lookup failed" },
    { lookup: "valid", expected: ["worker", "recipient"], diagnostic: undefined },
    { lookup: "no-notice", expected: ["worker", "owner"], diagnostic: undefined },
  ])("提交校验 $lookup 后，替换 invoke 失败不猜测回传目标", async ({ lookup, expected, diagnostic }) => {
    const m = makeMocks();
    vi.mocked(m.conversationRepo.getActiveParticipants).mockResolvedValue([{ otterId: "owner" } as never]);
    vi.mocked(m.queryOtter.getById).mockResolvedValue({ id: "owner", status: "active", name: "owner" } as never);
    if (lookup === "missing") vi.mocked(m.entryRepo.getEntryById).mockResolvedValue(null);
    if (lookup === "wrong-owner") m.getInvokeById.mockResolvedValue({
      id: "before-retry", conversationId: "conv-1", otterId: "different-otter", status: "completed", talkingStonePassedTo: null, endedAt: null,
    });
    if (lookup === "query-error") vi.mocked(m.entryRepo.getEntryById).mockRejectedValue(new Error("lookup failed"));
    const starts: string[] = [];
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "owner", initialTargets: ["worker"],
      invokeFn: async params => {
        starts.push(params.otterId);
        if (params.otterId !== "worker") return { messageId: params.otterId };
        if (lookup !== "no-notice") m.commits.publish(params, "before-retry", ["recipient"]);
        return { messageId: "replacement", failureReturn: { invokeId: "replacement", kind: "no-yield-exhausted" } };
      },
    });
    expect(starts).toEqual(expected);
    if (diagnostic) expect(m.logger.error).toHaveBeenCalledExactlyOnceWith(diagnostic, expect.any(Error), {
      conversationId: "conv-1", otterId: "worker", entryId: "yield-fixture-1", invokeId: "before-retry",
    });
    else expect(m.logger.error).not.toHaveBeenCalled();
  });

  it("伪造归属的通知和旧最终目标字段都不能派发", async () => {
    const m = makeMocks();
    const invoked: string[] = [];
    vi.mocked(m.entryRepo.getEntryById).mockResolvedValue({ id: "forged", entryType: "yield", status: "completed", conversationId: "other", invokeId: "expected", yieldTargets: ["bad"] } as never);
    m.getInvokeById.mockResolvedValue({ id: "expected", conversationId: "conv-1", otterId: "worker", status: "completed", talkingStonePassedTo: null, endedAt: null });
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "user", initialTargets: ["worker"],
      invokeFn: async params => {
        invoked.push(params.otterId);
        if (params.otterId === "worker") params.onYieldCommitted("forged", "expected");
        return { messageId: "expected", aggregatedTargets: ["bad"] };
      },
    });
    expect(invoked).toEqual(["worker"]);
  });
});

it.each(["valid", "foreign-conversation", "foreign-invoke", "foreign-sender", "wrong-anchor", "lookup-fault", "room-without-markers", "serial-rejection"] as const)("空闲接收者只使用已提交交棒的严格发言锚 (%s)", async scope => {
  const m = makeMocks();
  let started!: () => void;
  const recipientStarted = new Promise<void>(resolve => { started = resolve; });
  const seed = { id: "yield-1", entryType: "yield", status: "completed", conversationId: "conv-1", invokeId: "source", yieldTargets: ["owner"], sequenceNum: 3, metadata: { yieldSpeakEntryId: "speak-1" } };
  const speech = {
    id: "speak-1", entryType: "speak", status: "completed", senderType: "otter", senderName: "发出者",
    senderId: scope === "foreign-sender" ? "other-worker" : "worker", sequenceNum: 2,
    conversationId: scope === "foreign-conversation" ? "other" : "conv-1", invokeId: scope === "foreign-invoke" ? "another-invoke" : "source",
    body: "本条报告", attachments: [{ kind: "image", originalName: "来自原发言.png" }],
  };
  m.getInvokeById.mockResolvedValue({ id: "source", conversationId: "conv-1", otterId: "worker", status: "completed", talkingStonePassedTo: null, endedAt: null });
  vi.mocked(m.entryRepo.getEntryById).mockImplementation(async id => {
    if (id === seed.id) return seed as never;
    if (scope === "lookup-fault") throw new Error("speech read failed");
    return speech as never;
  });
  const notice = vi.fn(async () => undefined);
  const admit = vi.fn(async () => ({ state: "not-accepted" } as const));
  const messages: string[] = [];
  await new DispatchChainEngine({ ...m, admitCommittedYield: admit, systemEntryRepo: { createSystemEntry: notice } }).executeChain({
    conversationId: "conv-1", userMessageContent: "原轮的独立任务", senderId: "user", initialTargets: ["worker"],
    invokeFn: async params => {
      if (params.otterId === "worker") {
        params.onYieldCommitted(seed.id, "source", scope === "wrong-anchor" ? "wrong-entry" : speech.id);
        // An idle owner must start without waiting for the sender to settle.
        if (scope === "valid") await recipientStarted;
      } else {
        if (scope === "serial-rejection") throw new Error("lock unavailable");
        messages.push(params.userMessageContent);
        started();
      }
      return { messageId: params.otterId };
    },
  });
  if (scope === "room-without-markers") {
    expect(admit).toHaveBeenCalledOnce();
    expect(messages[0]).toContain("## 链式交棒");
    expect(messages[0]).toContain("本条报告");
    expect(messages[0]).not.toContain("原轮的独立任务");
    return;
  }
  if (scope === "serial-rejection") {
    expect(admit).toHaveBeenCalledOnce();
    expect(notice).toHaveBeenCalledExactlyOnceWith({ conversationId: "conv-1", body: expect.stringContaining("接收运行未能正常接续") });
    return;
  }
  if (scope !== "valid") {
    expect(admit).not.toHaveBeenCalled();
    expect(messages).toEqual([]);
    expect(notice).toHaveBeenCalledExactlyOnceWith({ conversationId: "conv-1", body: expect.stringContaining("未能校验对应发言") });
    return;
  }
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("本条报告");
  expect(messages[0]).toContain("来自原发言.png");
  expect(messages[0]).not.toContain("原轮的独立任务");
});

it('回执按原工作号进入活跃派工方，不把新回执 ID 当成原任务', async () => {
  const m = makeMocks();
  vi.mocked(m.entryRepo.getEntryById).mockImplementation(async id => {
    if (id === 'original-yield') return ({ id, entryType: 'yield', status: 'completed', conversationId: 'conv-1',
      metadata: { roomAssignments: [{ target: 'owner-otter', key: 'formal-original' }] } }) as never;
    if (id === 'speech-reply') return ({ id, entryType: 'speak', status: 'completed', senderType: 'otter', senderId: 'otter-worker',
      conversationId: 'conv-1', invokeId: 'worker-invoke', body: '原工作已完成', sequenceNum: 2 }) as never;
    const committed = await m.commits.entry(id);
    return committed ? ({ ...committed, sequenceNum: 3 } as never) : committed;
  });
  const admit = vi.fn(async (input: LiveYieldInput) => {
    expect(input.conversationId).toBe('conv-1');
    return { state: 'accepted', holderInvokeId: 'owner-live' } as const;
  });
  await new DispatchChainEngine({ ...m, admitCommittedYield: admit }).executeChain({
    conversationId: 'conv-1', userMessageContent: '房间原任务', senderId: 'owner-otter', initialTargets: ['otter-worker'],
    invokeFn: async params => {
      m.commits.publish(params, 'worker-invoke', ['owner-otter'], undefined,
        { replyToYield: 'original-yield', yieldSpeakEntryId: 'speech-reply' });
      return { messageId: 'worker-result' };
    },
  });
  expect(admit.mock.calls.map(([input]) => input)).toEqual([expect.objectContaining({
    yieldEntryId: 'yield-fixture-1', replyToYield: 'original-yield', text: expect.stringContaining('原工作已完成'),
  })]);
});

describe("executeChain 同目标 pending 合并：普通回执合并，派工与失败回传独立", () => {
  it("目标忙碌期间的多次同目标回执合并为一次补点，归因取最新", async () => {
    const m = makeMocks();
    const calls: Array<Pick<Parameters<InvokeFn>[0], "otterId" | "yieldEntryId">> = [];
    const published: string[] = [];
    let releaseOwner!: () => void;
    const ownerGate = new Promise<void>(resolve => { releaseOwner = resolve; });
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "owner-otter", initialTargets: ["owner-otter", "otter-worker"],
      invokeFn: async params => {
        calls.push({ otterId: params.otterId, yieldEntryId: params.yieldEntryId });
        if (params.otterId === "owner-otter") await ownerGate; // 大獭一直在忙（wait 等人/读报告）
        if (params.otterId === "otter-worker") {
          // 回执密集场景：大獭忙碌期间连续 3 次 yield 回它（检视獭多轮报告 + 终审盲读各交一次）
          for (let i = 0; i < 3; i++) published.push(m.commits.publish(params, `m-work-${i}`, ["owner-otter"]));
          releaseOwner();
        }
        return { messageId: "m-work-final" };
      },
    });
    // 修复前：3 条已提交 yield 各排一个 hop，大獭空转补点 3 次（每次读到同一份上下文，只能说「还在等」）；
    // 修复后：忙碌期间的同目标唤醒合并为一次补点，归因刷新为最新已提交 yield 条目
    expect(calls.map(c => c.otterId)).toEqual(["owner-otter", "otter-worker", "owner-otter"]);
    expect(calls[2]!.yieldEntryId).toBe(published[2]);
  });

  it("忙碌接收者保留两份有独立发言锚的原生交棒", async () => {
    const m = makeMocks();
    const attributions: Array<string | undefined> = [];
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const admit = vi.fn<(input: LiveYieldInput) => Promise<{ state: "not-accepted" }>>(async () => ({ state: "not-accepted" }));
    const getEntry = m.entryRepo.getEntryById.bind(m.entryRepo);
    vi.mocked(m.entryRepo.getEntryById).mockImplementation(async id => {
      if (id.startsWith("speech-")) return { id, entryType: "speak", status: "completed", senderType: "otter", senderId: "otter-worker",
        conversationId: "conv-1", invokeId: id.slice("speech-".length), sequenceNum: 1, body: id } as never;
      const entry = await m.commits.entry(id) ?? await getEntry(id);
      return entry ? { ...entry, sequenceNum: 2 } as never : null;
    });
    await new DispatchChainEngine({ ...m, admitCommittedYield: admit }).executeChain({
      conversationId: "conv-1", userMessageContent: "房间原任务", senderId: "owner-otter", initialTargets: ["owner-otter", "otter-worker"],
      invokeFn: async params => {
        if (params.otterId === "owner-otter") { attributions.push(params.yieldEntryId); await blocked; }
        else {
          m.commits.publish(params, "room-worker-first", ["owner-otter"], undefined, { yieldSpeakEntryId: "speech-room-worker-first" });
          m.commits.publish(params, "room-worker-second", ["owner-otter"], undefined, { yieldSpeakEntryId: "speech-room-worker-second" });
          release();
        }
        return { messageId: "room-result" };
      },
    });
    expect(admit.mock.calls.map(([input]) => input.yieldEntryId)).toEqual(["yield-fixture-1", "yield-fixture-2"]);
    expect(attributions).toEqual([undefined, "yield-fixture-1", "yield-fixture-2"]);
  });

  it("带派工角色的 yield 与普通回执各自独立入队，互不合并", async () => {
    const m = makeMocks();
    const calls: Array<Pick<Parameters<InvokeFn>[0], "otterId" | "yieldEntryId" | "assignmentRole">> = [];
    let releaseOwner!: () => void;
    const ownerGate = new Promise<void>(resolve => { releaseOwner = resolve; });
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "owner-otter", initialTargets: ["owner-otter", "otter-worker"],
      invokeFn: async params => {
        calls.push({ otterId: params.otterId, yieldEntryId: params.yieldEntryId, assignmentRole: params.assignmentRole });
        if (params.otterId === "owner-otter") await ownerGate;
        if (params.otterId === "otter-worker") {
          m.commits.publish(params, "m-reviewer", ["owner-otter"], "reviewer"); // 先到：带角色的独立审视派工
          m.commits.publish(params, "m-plain", ["owner-otter"]); // 后到：普通回执
          releaseOwner();
        }
        return { messageId: "m-work-final" };
      },
    });
    // 审视轮次按启动实例记账、归因各归各的交棒条目——派工与普通回执必须各自存活、各醒一次
    expect(calls.map(c => c.otterId)).toEqual(["owner-otter", "otter-worker", "owner-otter", "owner-otter"]);
    expect(calls[2]).toMatchObject({ assignmentRole: "reviewer", yieldEntryId: "yield-fixture-1" });
    expect(calls[3]).toMatchObject({ assignmentRole: undefined, yieldEntryId: "yield-fixture-2" });
  });

  it("两次 reviewer 派工各启动一次（审视轮次按启动实例记账，互不合并）", async () => {
    const m = makeMocks();
    const calls: Array<Pick<Parameters<InvokeFn>[0], "otterId" | "yieldEntryId" | "assignmentRole">> = [];
    let releaseOwner!: () => void;
    const ownerGate = new Promise<void>(resolve => { releaseOwner = resolve; });
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "owner-otter", initialTargets: ["owner-otter", "otter-worker"],
      invokeFn: async params => {
        calls.push({ otterId: params.otterId, yieldEntryId: params.yieldEntryId, assignmentRole: params.assignmentRole });
        if (params.otterId === "owner-otter") await ownerGate;
        if (params.otterId === "otter-worker") {
          m.commits.publish(params, "m-r1", ["owner-otter"], "reviewer");
          m.commits.publish(params, "m-r2", ["owner-otter"], "reviewer");
          releaseOwner();
        }
        return { messageId: "m-work-final" };
      },
    });
    // 两轮独立审视派工 = 两次启动、各自归因；合并会让两轮至多记一轮
    expect(calls.map(c => c.otterId)).toEqual(["owner-otter", "otter-worker", "owner-otter", "owner-otter"]);
    expect(calls[2]).toMatchObject({ assignmentRole: "reviewer", yieldEntryId: "yield-fixture-1" });
    expect(calls[3]).toMatchObject({ assignmentRole: "reviewer", yieldEntryId: "yield-fixture-2" });
  });

  it("失败回传 hop 不被后到同目标 yield 覆盖（防重复回传标记独立存活）", async () => {
    const m = makeMocks();
    vi.mocked(m.conversationRepo.getActiveParticipants).mockResolvedValue([{ otterId: "owner-otter" } as never]);
    vi.mocked(m.queryOtter.getById).mockResolvedValue({ id: "owner-otter", status: "active", name: "owner-otter" } as never);
    const calls: Array<Pick<Parameters<InvokeFn>[0], "otterId" | "yieldEntryId">> = [];
    let releaseOwner!: () => void;
    const ownerGate = new Promise<void>(resolve => { releaseOwner = resolve; });
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "owner-otter", initialTargets: ["owner-otter", "worker-bad", "worker-x"],
      invokeFn: async params => {
        calls.push({ otterId: params.otterId, yieldEntryId: params.yieldEntryId });
        if (params.otterId === "owner-otter") await ownerGate; // 失败回传到达时 owner 在忙
        if (params.otterId === "worker-bad") return { messageId: "ret-bad", failureReturn: { invokeId: "ret-bad", kind: "no-yield-exhausted" } };
        if (params.otterId === "worker-x") m.commits.publish(params, "m-x", ["worker-good"]); // 绕道：让普通回执在失败回传入队后才路由
        if (params.otterId === "worker-good") { m.commits.publish(params, "m-good", ["owner-otter"]); releaseOwner(); }
        return { messageId: `ret-${params.otterId}` };
      },
    });
    // owner-fail 先入队；worker-good 的普通回执到达时不得整项覆盖它——两个 hop 都存活，各自唤醒一次
    expect(calls.map(c => c.otterId)).toEqual(["owner-otter", "worker-bad", "worker-x", "worker-good", "owner-otter", "owner-otter"]);
    expect(calls[4]!.yieldEntryId).toBeUndefined(); // 失败回传 hop：无 yield 归因
    expect(calls[5]!.yieldEntryId).toBe("yield-fixture-2"); // 普通回执 hop：归因独立保留
  });

  it("不同来源回执对同一目标合并：空闲首接一次 + 忙碌补点一次", async () => {
    const m = makeMocks();
    const invoked: string[] = [];
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "owner-otter", initialTargets: ["worker-a", "worker-b"],
      invokeFn: async params => {
        invoked.push(params.otterId);
        if (params.otterId !== "owner-otter") m.commits.publish(params, `m-${params.otterId}`, ["owner-otter"]);
        return { messageId: `ret-${params.otterId}` };
      },
    });
    // 本用例只断言调用次数与顺序约束（两次唤醒：首接 + 合并补点）；
    // 「接棒者在发送者结算前启动」的强时序由 dispatch-committed-yield-e2e 的放行前断言覆盖
    expect(invoked).toEqual(["worker-a", "worker-b", "owner-otter", "owner-otter"]);
  });

  it("目标运行期间到达的新 yield 仍保留一次补点（不被合并吞掉）", async () => {
    const m = makeMocks();
    const calls: Array<Pick<Parameters<InvokeFn>[0], "otterId" | "yieldEntryId">> = [];
    let ownerStarted!: () => void;
    const ownerStartedP = new Promise<void>(resolve => { ownerStarted = resolve; });
    await new DispatchChainEngine(m).executeChain({
      conversationId: "conv-1", userMessageContent: "hi", senderId: "owner-otter", initialTargets: ["worker-a", "worker-b"],
      invokeFn: async params => {
        calls.push({ otterId: params.otterId, yieldEntryId: params.yieldEntryId });
        if (params.otterId === "worker-a") m.commits.publish(params, "m-a", ["owner-otter"]);
        if (params.otterId === "worker-b") { await ownerStartedP; m.commits.publish(params, "m-b", ["owner-otter"]); }
        if (params.otterId === "owner-otter") ownerStarted();
        return { messageId: `ret-${params.otterId}-${calls.length}` };
      },
    });
    // owner 第一次唤醒处理 worker-a 的回执；运行期间 worker-b 的新回执必须再补点一次，
    // 且补点 hop 归因正是 worker-b 的新 yield（证明新信息通道没断）
    expect(calls.map(c => c.otterId)).toEqual(["worker-a", "worker-b", "owner-otter", "owner-otter"]);
    expect(calls[3]!.yieldEntryId).toBe("yield-fixture-2");
  });

});

describe("buildIdleOttersWarning（F20260920trrt 新口径：发言 seq 差 + 时间护栏 + big 限定）", () => {
  /** 新口径测试桩：读时聚合三查询。默认 maxSeq=100，无 speak、无 invoke。 */
  function makeStats(opts: {
    maxSeq?: number;
    lastSpeak?: Map<string, { seq: number; createdAt: string }>;
    lastInvoke?: Map<string, string>;
  } = {}) {
    return {
      getMaxEntrySeq: vi.fn().mockResolvedValue(opts.maxSeq ?? 100),
      getLastSpeakBySender: vi.fn().mockResolvedValue(opts.lastSpeak ?? new Map()),
      getLastInvokeStartedAtByOtter: vi.fn().mockResolvedValue(opts.lastInvoke ?? new Map()),
    };
  }
  function makeParticipant(overrides: Record<string, unknown> = {}) {
    return {
      otterId: "otter-1",
      status: "active",
      lastActiveTurnNumber: 0,
      lastReadTurnNumber: 0,
      ...overrides,
    };
  }
  /** otter 预取 mock：receiver 是 big（传 receiverId），其余是 small；传 "__no_big__" 时全员 small */
  function mockOtters(m: ReturnType<typeof makeMocks>, receiverId = "otter-current") {
    (m.queryOtter.getById as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => {
      if (id === receiverId) return { name: "大獭", type: "big" };
      return { name: `小獭-${id}`, type: "small" };
    });
  }

  it("小獭超阈值时返回预警文本（含 seq 差与最近活动）", async () => {
    const m = makeMocks();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      makeParticipant({ otterId: "otter-x" }),
      makeParticipant({ otterId: "otter-current" }),
    ]);
    mockOtters(m);
    const stats = makeStats({ maxSeq: 100, lastSpeak: new Map([["otter-x", { seq: 10, createdAt: "" }]]) });
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toContain("小獭-otter-x");
    expect(result).toContain("90 条消息"); // 100 - 10
    expect(result).toContain("从未被唤醒");
    expect(result).toContain("系统提示");
  });

  it("receiver 非 big 时返回 null（小獭不再收到解散提示——乌龙修复）", async () => {
    const m = makeMocks();
    // receiver 是 small，另一个也是 small——全员无 big，预警在 receiver 过滤处即短路
    (m.queryOtter.getById as ReturnType<typeof vi.fn>).mockResolvedValue({ name: "小獭甲", type: "small" });
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      makeParticipant({ otterId: "otter-x" }),
      makeParticipant({ otterId: "otter-also-small" }),
    ]);
    const stats = makeStats({ maxSeq: 100, lastSpeak: new Map([["otter-x", { seq: 0, createdAt: "" }]]) });
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-also-small");
    expect(result).toBeNull();
  });

  it("时间护栏：seq 差超阈值但 2h 内被唤醒过 → 不告警", async () => {
    const m = makeMocks();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      makeParticipant({ otterId: "otter-x" }),
      makeParticipant({ otterId: "otter-current" }),
    ]);
    mockOtters(m);
    const stats = makeStats({
      maxSeq: 100,
      lastSpeak: new Map([["otter-x", { seq: 10, createdAt: "" }]]),
      lastInvoke: new Map([["otter-x", new Date(Date.now() - 30 * 60_000).toISOString()]]), // 30 分钟前
    });
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toBeNull();
  });

  it("时间护栏：3h 前被唤醒 → 正常告警（护栏只拦 2h 内）", async () => {
    const m = makeMocks();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      makeParticipant({ otterId: "otter-x" }),
      makeParticipant({ otterId: "otter-current" }),
    ]);
    mockOtters(m);
    const lastInvokeIso = new Date(Date.now() - 3 * 3600_000).toISOString();
    const stats = makeStats({
      maxSeq: 100,
      lastSpeak: new Map([["otter-x", { seq: 10, createdAt: "" }]]),
      lastInvoke: new Map([["otter-x", lastInvokeIso]]),
    });
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toContain("小獭-otter-x");
    expect(result).toContain(lastInvokeIso);
  });

  it("大獭不作为告警对象（只告小獭）", async () => {
    const m = makeMocks();
    (m.queryOtter.getById as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => {
      return { name: id === "otter-current" ? "大獭" : "另一个大獭", type: "big" };
    });
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      makeParticipant({ otterId: "otter-other-big" }),
      makeParticipant({ otterId: "otter-current" }),
    ]);
    const stats = makeStats({ maxSeq: 100 });
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toBeNull();
  });

  it("从 settingsRepo 读取自定义阈值（otter_idle_threshold 语义换为 seq 差）", async () => {
    const m = makeMocks();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      makeParticipant({ otterId: "otter-x" }),
      makeParticipant({ otterId: "otter-current" }),
    ]);
    mockOtters(m);
    const settingsRepo = { get: vi.fn().mockResolvedValue("95") }; // 差值 90 < 95 → 不告警
    const stats = makeStats({ maxSeq: 100, lastSpeak: new Map([["otter-x", { seq: 10, createdAt: "" }]]) });
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, settingsRepo: settingsRepo as never, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toBeNull();
  });

  it("无效阈值配置 fallback 到默认值 30", async () => {
    const m = makeMocks();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      makeParticipant({ otterId: "otter-x" }),
      makeParticipant({ otterId: "otter-current" }),
    ]);
    mockOtters(m);
    const settingsRepo = { get: vi.fn().mockResolvedValue("abc") };
    const stats = makeStats({ maxSeq: 100, lastSpeak: new Map([["otter-x", { seq: 60, createdAt: "" }]]) }); // 差值 40 > 30 → 告警
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, settingsRepo: settingsRepo as never, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toContain("40 条消息");
  });

  it("idleStatsRepo 未注入时降级返回 null（旧装配/测试桩兼容）", async () => {
    const m = makeMocks();
    mockOtters(m);
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toBeNull();
  });

  it("maxSeq 为 0 时返回 null（对话无 entry 异常边界）", async () => {
    const m = makeMocks();
    mockOtters(m);
    const stats = makeStats({ maxSeq: 0 });
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toBeNull();
  });

  it("检视发现 9 回归：新入场未被唤醒的小獭在入场 2h 内不告警", async () => {
    const m = makeMocks();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      { otterId: "otter-fresh", status: "active", createdAt: new Date(Date.now() - 30 * 60_000).toISOString() }, // 30 分钟前入场
      makeParticipant({ otterId: "otter-current" }),
    ]);
    mockOtters(m);
    const stats = makeStats({ maxSeq: 100, lastSpeak: new Map(), lastInvoke: new Map() }); // 从未发言从未被唤醒
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toBeNull(); // 入场时间参与护栏——2h 内不告警
  });

  it("检视发现 9 回归：入场超 2h 仍未被唤醒也未发言 → 正常告警（真闲置）", async () => {
    const m = makeMocks();
    const oldJoin = new Date(Date.now() - 3 * 3600_000).toISOString();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      { otterId: "otter-stale", status: "active", createdAt: oldJoin },
      makeParticipant({ otterId: "otter-current" }),
    ]);
    mockOtters(m);
    const stats = makeStats({ maxSeq: 100, lastSpeak: new Map(), lastInvoke: new Map() });
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toContain("otter-stale");
    expect(result).toContain(oldJoin);
  });

  it("未发言过的小獭按 seq=0 计差（不误伤刚入场，但长期未发言会告警）", async () => {
    const m = makeMocks();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      makeParticipant({ otterId: "otter-fresh" }),
      makeParticipant({ otterId: "otter-current" }),
    ]);
    mockOtters(m);
    const stats = makeStats({ maxSeq: 100, lastSpeak: new Map() }); // 从未发言
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const result = await engine.buildIdleOttersWarning("conv-1", "otter-current");
    expect(result).toContain("100 条消息");
  });
});

describe("buildMessageWithContext 闲置预警集成", () => {
  it("无未读消息时仍注入闲置预警（早返回路径，F20260920trrt 新口径）", async () => {
    const m = makeMocks();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      { otterId: "otter-x", status: "active", lastActiveTurnNumber: 1, lastReadTurnNumber: 0 },
      { otterId: "otter-current", status: "active", lastActiveTurnNumber: 1, lastReadTurnNumber: 0 },
    ]);
    (m.queryOtter.getById as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => {
      if (id === "otter-current") return { name: "大獭", type: "big" };
      return { name: "闲置獭", type: "small" };
    });
    // 无未读消息
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const stats = {
      getMaxEntrySeq: vi.fn().mockResolvedValue(100),
      getLastSpeakBySender: vi.fn().mockResolvedValue(new Map([["otter-x", { seq: 10, createdAt: "" }]])),
      getLastInvokeStartedAtByOtter: vi.fn().mockResolvedValue(new Map()),
    };

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo, idleStatsRepo: stats });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-current", "hi", "user-1", "## 在场成员\n- user'");

    expect(result).toContain("闲置獭");
    expect(result).toContain("90 条消息");
    expect(result).toContain("## 对话历史");
  });

  it("F20260829cach: 两条路径都注入分钟级当前时间（补偿 system prompt 日粒度锚点）", async () => {
    const m = makeMocks();
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });

    // 路径 1：无未读消息（早返回）
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const noUnread = await engine.buildMessageWithContext("conv-1", "user-1", "hi", "user-1", "## 在场成员");
    expect(noUnread.message).toMatch(/## 当前时间\n- \d{4}-\d{2}-\d{2} \d{2}:\d{2}（Asia\/Shanghai）/);
    expect(noUnread.message.indexOf("## 当前时间")).toBeGreaterThan(noUnread.message.indexOf("## 在场成员"));
    expect(noUnread.message.indexOf("## 对话历史")).toBeGreaterThan(noUnread.message.indexOf("## 当前时间"));

    // 路径 2：有未读消息
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-otter-otter-1", entryType: "otter", senderType: "otter", senderId: "otter-1", senderName: "Test Otter", body: "msg", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);
    const withUnread = await engine.buildMessageWithContext("conv-1", "user-1", "hi", "user-1", "## 在场成员");
    expect(withUnread.message).toMatch(/## 当前时间\n- \d{4}-\d{2}-\d{2} \d{2}:\d{2}（Asia\/Shanghai）/);
    expect(withUnread.message.indexOf("## 对话历史")).toBeGreaterThan(withUnread.message.indexOf("## 当前时间"));
  });

  it("buildIdleOttersWarning 抛异常时不影响主流程", async () => {
    const m = makeMocks();
    // getMaxTurnNumber 抛异常触发 buildIdleOttersWarning 的 try-catch
    (m.conversationRepo as unknown as { getMaxTurnNumber: ReturnType<typeof vi.fn> }).getMaxTurnNumber.mockRejectedValue(new Error("db error"));
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-otter-otter-1", entryType: "otter", senderType: "otter", senderId: "otter-1", senderName: "Test Otter", body: "msg", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "user-1", "hi", "user-1", "## 在场成员");

    // 预警失败不影响主流程，结果仍包含发言流（历史未读 + 触发发言流末尾）
    expect(result).toContain("## 对话历史");
    expect(result).toMatch(/\[otter-1\]（[^）]*）msg\n\n\[搭档\]（[^）]*）hi/); // 触发消息带标签（时间戳形态）
    expect(result).not.toContain("系统提示");
  });
});

describe("buildMessageWithContext user 姓名快照（F20260826fuid: 飞书群聊多人识别）", () => {
  it("user 消息带 senderName 快照时用快照名渲染", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_zhangsan", entryType: "user", senderType: "user", senderId: "ou_zhangsan", senderName: "张三", body: "我是张三的消息", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_lisi", "## 在场成员");

    expect(result).toMatch(/\[张三\]（[^）]*）我是张三的消息/);
  });

  it("多条 user 消息不同快照名可区分", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_zhangsan", entryType: "user", senderType: "user", senderId: "ou_zhangsan", senderName: "张三", body: "第一条", sequenceNum: 1, invokeId: null, yieldTargets: null },
      { id: "e-user-ou_lisi", entryType: "user", senderType: "user", senderId: "ou_lisi", senderName: "李四", body: "第二条", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_lisi", "## 在场成员");

    expect(result).toMatch(/\[张三\]（[^）]*）第一条/);
    expect(result).toMatch(/\[李四\]（[^）]*）第二条/);
  });

  it("当前 sender 无快照时回退「搭档」标签", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_lisi", entryType: "user", senderType: "user", senderId: "ou_lisi", senderName: "", body: "在吗", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_lisi", "## 在场成员");

    expect(result).toMatch(/\[搭档\]（[^）]*）在吗/);
  });

  it("其他 user 发言者无快照时保留裸 open_id（不冒充搭档）", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_zhangsan", entryType: "user", senderType: "user", senderId: "ou_zhangsan", senderName: "", body: "我是谁", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_lisi", "## 在场成员");

    expect(result).toMatch(/\[ou_zhangsan\]（[^）]*）我是谁/);
    expect(result).not.toMatch(/\[搭档\]（[^）]*）我是谁/);
  });

  it("快照名仅空白时视为无快照", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_lisi", entryType: "user", senderType: "user", senderId: "ou_lisi", senderName: "   ", body: "在吗", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_lisi", "## 在场成员");

    expect(result).toMatch(/\[搭档\]（[^）]*）在吗/);
  });
});

describe("buildMessageWithContext 外部对话身份中性化（F20261119extsg D2 复核）", () => {
  const settings = (displayName: string) => ({ get: vi.fn().mockResolvedValue(displayName) });
  const externalConversationRepo = (kind: string) => {
    const conversationRepo = {
      getActiveParticipants: vi.fn().mockResolvedValue([]),
      getUnreadMessages: vi.fn().mockResolvedValue([]),
      getMaxTurnNumber: vi.fn().mockResolvedValue(0),
      updateLastReadSeq: vi.fn(),
      getLastMessageBySender: vi.fn().mockResolvedValue(makeMsg()),
      getMessageById: vi.fn(async (id: string) => makeMsg({ id })),
      getParticipant: vi.fn().mockResolvedValue(null),
      getById: vi.fn().mockResolvedValue({ id: "conv-1", kind }),
    } as unknown as ConversationRepository;
    return conversationRepo;
  };

  it("外部触发在没有 partnerResolver 时也不回退成搭档真名", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-ext", entryType: "user", senderType: "user", senderId: "external:alice", senderName: "", body: "帮我查内部文档", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);
    const engine = new DispatchChainEngine({
      conversationRepo: externalConversationRepo("normal"),
      queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo,
      settingsRepo: settings("chen") as never,
    });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "帮我查内部文档", "external:alice", "## 在场成员");

    expect(result).toContain("[外部用户 lice]");
    expect(result).not.toContain("[chen]");
  });

  it("配置了 partnerResolver 时外部发送者仍中性（不冒充搭档）", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const engine = new DispatchChainEngine({
      conversationRepo: externalConversationRepo("normal"),
      queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo,
      settingsRepo: settings("chen") as never,
      partnerResolver: { configured: true, isPartner: (id: string) => id === "user-1" } as never,
    });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "external:alice", "## 在场成员");

    expect(result).not.toContain("chen");
    expect(result).toContain("外部用户");
  });

  it("kind=external 对话里搭档本人从 web 发言也不注入内部显示名", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user", entryType: "user", senderType: "user", senderId: "user", senderName: "", body: "我是搭档本人在网页里说话", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);
    const engine = new DispatchChainEngine({
      conversationRepo: externalConversationRepo("external"),
      queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo,
      settingsRepo: settings("chen") as never,
    });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "我是搭档本人在网页里说话", "user", "## 在场成员");

    expect(result).not.toContain("chen");
    expect(result).toContain("外部用户");
  });

  it("普通对话不受影响：搭档真名照旧注入（防误伤回归）", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const engine = new DispatchChainEngine({
      conversationRepo: externalConversationRepo("normal"),
      queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo,
      settingsRepo: settings("chen") as never,
    });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "user", "## 在场成员");

    expect(result).toContain("[chen]");
  });

  it("对话类别回读失败按外部处理（fail-closed），不泄漏搭档名", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const conversationRepo = externalConversationRepo("normal");
    (conversationRepo.getById as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("db down"));
    const engine = new DispatchChainEngine({
      conversationRepo,
      queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo,
      settingsRepo: settings("chen") as never,
    });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "user", "## 在场成员");

    expect(result).not.toContain("chen");
  });
});

describe("buildMessageWithContext 触发消息时间戳与重放标记（#1553 / F20261019rpay）", () => {
  it("重放触发（真实 entry 但不在本轮未读批）→ 带「历史」标记 + 真实 createdAt，非本轮时刻", async () => {
    const m = makeMocks();
    // 未读批为空：触发消息已被消费（游标已越过它），不在 unreadAll → 重放
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const getEntryById = vi.fn().mockResolvedValue({ id: "e-trigger", createdAt: "2026-10-19T01:42:00.000Z" });
    (m.entryRepo as unknown as { getEntryById: unknown }).getEntryById = getEntryById;

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "高危这个你拉个新glm", "user", "## 在场成员", new Set(["e-trigger"]), "e-trigger");

    // 触发消息带「历史」标记（重放）
    expect(result).toContain("（历史 · ");
    expect(result).toContain("高危这个你拉个新glm");
    // 用真实 createdAt（01:42 UTC = 09:42 Asia/Shanghai），不是本轮时刻
    expect(result).toContain("09:42");
  });

  it("新鲜触发（在本轮未读批）→ 无「历史」标记", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-trigger", entryType: "user", senderType: "user", senderId: "user", senderName: "chen", body: "新消息", sequenceNum: 5, invokeId: null, yieldTargets: null, createdAt: new Date().toISOString() },
    ]);

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "新消息", "user", "## 在场成员", new Set(["e-trigger"]), "e-trigger");

    // 新鲜触发不带「历史」标记
    expect(result).not.toContain("（历史 · ");
    expect(result).toContain("新消息");
  });

  it("非 entry 触发（retry/resume 传 invokeId，getEntryById 空）→ 保持新鲜呈现不误标", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const getEntryById = vi.fn().mockResolvedValue(null);
    (m.entryRepo as unknown as { getEntryById: unknown }).getEntryById = getEntryById;

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "重试内容", "user", "## 在场成员", undefined, "invoke-xyz");

    // 非 entry 触发：不带「历史」标记（不是重放）
    expect(result).not.toContain("（历史 · ");
    expect(result).toContain("重试内容");
  });

  it("集成：executeChain 两 hop，hop2 重放触发带「历史」标记（#1553 主场景：链内 hop≥2）", async () => {
    const m = makeMocks();
    // 未读批按调用次数返回：hop1 触发消息新鲜（在未读批）；hop2 已消费（不在未读批）
    let call = 0;
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      call++;
      return call === 1
        ? [{ id: "e-trigger", entryType: "user", senderType: "user", senderId: "user", senderName: "chen", body: "高危这个你拉个新glm", sequenceNum: 5, invokeId: null, yieldTargets: null, createdAt: new Date().toISOString() }]
        : [];
    });
    vi.mocked(m.entryRepo.getEntryById).mockImplementation(async id => id === "e-trigger"
      ? { id, createdAt: "2026-10-19T01:42:00.000Z" } as never
      : await m.commits.entry(id) as never);

    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const hopMessages: string[] = [];
    await engine.executeChain({
      conversationId: "conv-1", userMessageContent: "高危这个你拉个新glm", senderId: "user",
      initialTargets: ["otter-worker"], triggerMessageId: "e-trigger",
      invokeFn: async params => {
        hopMessages.push(params.userMessageContent);
        if (params.otterId === "otter-worker") m.commits.publish(params, "m-work", ["otter2"]);
        return params.otterId === "otter-worker" ? { messageId: "m-work", aggregatedTargets: ["otter2"] } : { messageId: "m2" };
      },
    });

    expect(hopMessages).toHaveLength(2);
    // hop1：触发消息新鲜（在未读批）→ 无「历史」标记
    expect(hopMessages[0]).not.toContain("（历史 · ");
    // hop2：触发消息已消费（不在未读批）→ 重放带「历史」标记 + 真实 createdAt（主场景：链内 hop≥2）
    expect(hopMessages[1]).toContain("（历史 · ");
    expect(hopMessages[1]).toContain("09:42");
    expect(hopMessages[1]).toContain("高危这个你拉个新glm");
  });
});

describe("buildMessageWithContext 搭档静态绑定（F20260826fpbd）", () => {
  function makeEngine(m: ReturnType<typeof makeMocks>, partnerOpenId: string | undefined) {
    return new DispatchChainEngine({
      conversationRepo: m.conversationRepo,
            queryOtter: m.queryOtter,
      logger: m.logger,
      partnerResolver: PartnerResolver.forIdentity(partnerOpenId),
      entryRepo: m.entryRepo,
      invokeRepo: m.invokeRepo,
    });
  }

  it("静态模式：配置的搭档 open_id → partnerLabel，即使非本次 sender", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_chen", entryType: "user", senderType: "user", senderId: "ou_chen", senderName: "", body: "看看这个", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    // joy 触发本次派发，但历史里 chen 的消息仍标搭档（静态锚定，不随说话者变）
    const engine = makeEngine(m, "ou_chen");
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_joy", "## 在场成员");

    expect(result).toMatch(/\[搭档\]（[^）]*）看看这个/);
  });

  // 搭档带自报快照名渲染「搭档(joy)」；无快照回退泛称
  it("F20260928wxid：搭档消息带快照名 → [搭档(joy)]；无快照 → [搭档] 不变", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_chen-sn", entryType: "user", senderType: "user", senderId: "ou_chen", senderName: "joy", body: "带称呼", sequenceNum: 1, invokeId: null, yieldTargets: null },
      { id: "e-user-ou_chen", entryType: "user", senderType: "user", senderId: "ou_chen", senderName: "", body: "无称呼", sequenceNum: 2, invokeId: null, yieldTargets: null },
    ]);

    const engine = makeEngine(m, "ou_chen");
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_joy", "## 在场成员");

    expect(result).toMatch(/\[搭档\(joy\)\]（[^）]*）带称呼/);
    expect(result).toMatch(/\[搭档\]（[^）]*）无称呼/);
  });

  it("F20260928wxid：访客消息带快照名 → [快照名]，不冒充搭档", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_guest", entryType: "user", senderType: "user", senderId: "ou_guest", senderName: "游客甲", body: "路过", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = makeEngine(m, "ou_chen");
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_joy", "## 在场成员");

    expect(result).toMatch(/\[游客甲\]（[^）]*）路过/);
    expect(result).not.toMatch(/\[搭档\]（[^）]*）路过/);
  });

  it("F20260928wxid（检视建议 2）：触发消息带发送者标签——一问一答流称呼也进视野", async () => {
    const m = makeMocks();
    // 触发 entry 在未读集内（携带快照名），无其他未读 → 早退分支也带标签
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-trig", entryType: "user", senderType: "user", senderId: "ou_chen", senderName: "joy", body: "我是谁", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = makeEngine(m, "ou_chen");
    // senderId=ou_chen（搭档）触发，exclude 集=空（不传），triggerMessageId=e-trig 反查快照
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "我是谁", "ou_chen", "## 在场成员", undefined, "e-trig");

    expect(result).toMatch(/\[搭档\(joy\)\]（[^）]*）我是谁/);
  });

  it("静态模式：访客触发本次派发也无 partnerLabel（动态推断旧病修复）", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_joy", entryType: "user", senderType: "user", senderId: "ou_joy", senderName: "", body: "我也觉得行", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = makeEngine(m, "ou_chen");
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_joy", "## 在场成员");

    expect(result).toMatch(/\[ou_joy\]（[^）]*）我也觉得行/);
    expect(result).not.toMatch(/\[搭档\]（[^）]*）我也觉得行/);
  });

  it("静态模式：访客有快照名时显示真名", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_joy", entryType: "user", senderType: "user", senderId: "ou_joy", senderName: "Joy", body: "哈哈", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = makeEngine(m, "ou_chen");
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_joy", "## 在场成员");

    expect(result).toMatch(/\[Joy\]（[^）]*）哈哈/);
  });

  it("静态模式：Web 'user' 恒为搭档", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-user", entryType: "user", senderType: "user", senderId: "user", senderName: "", body: "Web 来的", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = makeEngine(m, "ou_chen");
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "user", "## 在场成员");

    expect(result).toMatch(/\[搭档\]（[^）]*）Web 来的/);
  });

  it("降级（未配置）：维持 #488 行为——当前 sender 无快照仍标搭档", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-user-ou_joy", entryType: "user", senderType: "user", senderId: "ou_joy", senderName: "", body: "在吗", sequenceNum: 1, invokeId: null, yieldTargets: null },
    ]);

    const engine = makeEngine(m, undefined);
    const { message: result } = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "ou_joy", "## 在场成员");

    expect(result).toMatch(/\[搭档\]（[^）]*）在吗/);
  });

  it("buildRoster：静态模式下访客触发时追加「当前说话者非搭档」提示", async () => {
    const m = makeMocks();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      { otterId: "otter-1", status: "active", lastActiveTurnNumber: 1, lastReadTurnNumber: 0 },
    ]);
    (m.queryOtter.getById as ReturnType<typeof vi.fn>).mockResolvedValue({ name: "大獭" });

    const engine = makeEngine(m, "ou_chen");
    const roster = await engine.buildRoster("conv-1", "ou_joy");

    expect(roster).toContain("非我的搭档");
    expect(roster).toContain("ou_joy");
  });

  it("buildRoster：搭档触发时不追加访客提示；降级模式下也不追加", async () => {
    const m = makeMocks();
    (m.conversationRepo.getActiveParticipants as ReturnType<typeof vi.fn>).mockResolvedValue([
      { otterId: "otter-1", status: "active", lastActiveTurnNumber: 1, lastReadTurnNumber: 0 },
    ]);
    (m.queryOtter.getById as ReturnType<typeof vi.fn>).mockResolvedValue({ name: "大獭" });

    const engine = makeEngine(m, "ou_chen");
    const partnerRoster = await engine.buildRoster("conv-1", "ou_chen");
    expect(partnerRoster).not.toContain("非我的搭档");

    const degraded = makeEngine(m, undefined);
    const degradedRoster = await degraded.buildRoster("conv-1", "ou_joy");
    expect(degradedRoster).not.toContain("非我的搭档");
  });
});

describe("L2 安全词扫描接线（F20260826mwrd C3 Part 6）", () => {
  /** executeChain 集成：用户消息命中「停下」→ invokeFn 收到的消息带 reminder 后缀。
   * triggerSenderType 缺省 "user"（调用方显式透传才是生产语义）；
   *  omitTriggerSource 模拟来源未透传（应不扫描）。 */
  async function runChain(userMessage: string, opts: {
    triggerSenderType?: "user" | "otter" | "system";
    triggerSequenceNum?: number;
    triggerMessageId?: string;
    omitTriggerSource?: boolean;
  } = {}) {
    const m = makeMocks();
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const received: string[] = [];
    await engine.executeChain({
      conversationId: "conv-1",
      userMessageContent: userMessage,
      senderId: "user-1",
      initialTargets: ["otter-1"],
      ...(opts.omitTriggerSource ? {} : { triggerSenderType: opts.triggerSenderType ?? "user" }),
      ...(opts.triggerSequenceNum !== undefined ? { triggerSequenceNum: opts.triggerSequenceNum } : {}),
      ...(opts.triggerMessageId ? { triggerMessageId: opts.triggerMessageId } : {}),
      invokeFn: async (params) => {
        received.push(params.userMessageContent);
        return { messageId: "m-x" };
      },
    });
    return received;
  }

  it("用户消息「停下」独立成词：每个 hop 的消息末尾注入 L2 reminder", async () => {
    const received = await runChain("停下");
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("[L2 安全词检测]");
    expect(received[0]).toContain("Magic Words");
    expect(received[0]).toContain("## 对话历史（你上次发言后的消息）");
    expect(received[0]).toMatch(/\[搭档\]（[^）]*）停下/); // 触发消息带标签（原文保留流末尾，时间戳形态）
  });

  it("命令形态「快停下，都别乱动」也注入 reminder", async () => {
    const received = await runChain("快停下，都别乱动");
    expect(received[0]).toContain("[L2 安全词检测]");
  });

  it("讨论语境「停下手头工作再复盘」不注入（漏报方向安全，退化 L1）", async () => {
    const received = await runChain("停下手头工作再复盘");
    expect(received[0]).not.toContain("[L2 安全词检测]");
  });

  it("普通消息零注入（不污染上下文）", async () => {
    const received = await runChain("帮我看下今天的行情");
    expect(received[0]).not.toContain("[L2 安全词检测]");
  });

  // （假急停）：扫描闸收窄到 user 来源——非用户触发消息不进扫描
  it("#1430 system 合成消息（案发形态：雷达 prompt 自带「停下，」）不扫描不注入", async () => {
    const received = await runChain("若 scan.mjs 报错，先重跑一次，仍失败则发简报说明故障并停下，不要自行改脚本", { triggerSenderType: "system" });
    expect(received).toHaveLength(1);
    expect(received[0]).not.toContain("[L2 安全词检测]");
    expect(received[0]).not.toContain("证据锚点");
  });

  it("#1430 otter 触发消息不扫描不注入", async () => {
    const received = await runChain("收到「停下」，按急停执行了", { triggerSenderType: "otter" });
    expect(received[0]).not.toContain("[L2 安全词检测]");
  });

  it("#1430 来源缺省（未透传）不扫描——漏报方向安全，退化 L1", async () => {
    const received = await runChain("停下", { omitTriggerSource: true });
    expect(received[0]).not.toContain("[L2 安全词检测]");
  });

  it("#1430 user 命中带机械证据锚点（msgId/seq/来源=user）且措辞保持「用户消息」", async () => {
    const received = await runChain("停下", { triggerMessageId: "t-entry-9", triggerSequenceNum: 42 });
    expect(received[0]).toContain("[证据: msgId=t-entry-9 seq=42 来源=user]");
    expect(received[0]).toContain("用户消息命中安全词");
  });
});

describe("上下文注入面 delta 化（F20260922ctxi）", () => {
  it("名册 delta 注入：同 roster 不重复拼接，变更时重新注入", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });

    const first = await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "user-1", "## 在场成员\n- 大獭");
    expect(first.message).toContain("## 在场成员");

    // 同 roster 重复调用 → 不再拼接（修复前每条消息都带一份逐字节相同的名册）
    const second = await engine.buildMessageWithContext("conv-1", "otter-1", "再 hi", "user-1", "## 在场成员\n- 大獭");
    expect(second.message).not.toContain("## 在场成员");
    expect(second.message).toContain("## 对话历史（你上次发言后的消息）");
    expect(second.message).toMatch(/\[搭档\]（[^）]*）再 hi/); // （时间戳形态）
    expect(second.message).toContain("## 当前时间");

    // roster 变化（成员进出/访客提示）→ 重新注入
    const changed = await engine.buildMessageWithContext("conv-1", "otter-1", "yo", "user-1", "## 在场成员\n- 大獭\n- 小獭");
    expect(changed.message).toContain("## 在场成员\n- 大獭\n- 小獭");
  });

  it("名册 delta 按獭隔离：同对话不同獭各自首轮注入", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const roster = "## 在场成员\n- 大獭";

    await engine.buildMessageWithContext("conv-1", "otter-1", "hi", "user-1", roster);
    const other = await engine.buildMessageWithContext("conv-1", "otter-2", "hi", "user-1", roster);
    expect(other.message).toContain("## 在场成员");
  });

  it("触发消息从未读批剔除——同一文本只出现一份（流末尾）", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-trigger", entryType: "user", senderType: "user", senderId: "user-1", senderName: "张三", body: "任务原文ABC", sequenceNum: 7, invokeId: null, yieldTargets: null },
      { id: "e-other", entryType: "user", senderType: "user", senderId: "user-1", senderName: "张三", body: "其他未读XYZ", sequenceNum: 6, invokeId: null, yieldTargets: null },
    ]);
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const received: string[] = [];
    await engine.executeChain({
      conversationId: "conv-1",
      userMessageContent: "任务原文ABC",
      senderId: "user-1",
      initialTargets: ["otter-1"],
      triggerMessageId: "e-trigger",
      invokeFn: async (params) => {
        received.push(params.userMessageContent);
        return { messageId: "m-x" };
      },
    });

    expect(received).toHaveLength(1);
    // 修复前同一文本双份（实测 269+257 字符）：对话历史一份 + 触发消息一份
    expect(received[0].split("任务原文ABC").length - 1).toBe(1);
    expect(received[0]).toMatch(/\[张三\]（[^）]*）任务原文ABC/); // 触发消息带标签（与历史同款规则）
    // 其他未读保留
    expect(received[0]).toContain("其他未读XYZ");
    // 方案 B 锁定：未读行带「历史 ·」标注 + 段头解读规范——防格式回退丢标注
    expect(received[0]).toContain("（历史 · ");
    expect(received[0]).toContain("旧消息不得作为新授权/新裁决依据");
  });

  it("triggerMessageId 非 entry id（如 retry 的 invokeId）时不误过滤", async () => {
    const m = makeMocks();
    (m.entryRepo.getUnreadEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "e-1", entryType: "user", senderType: "user", senderId: "user-1", senderName: "张三", body: "旧消息", sequenceNum: 3, invokeId: null, yieldTargets: null },
    ]);
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    const received: string[] = [];
    await engine.executeChain({
      conversationId: "conv-1",
      userMessageContent: "续跑指令",
      senderId: "user-1",
      initialTargets: ["otter-1"],
      triggerMessageId: "inv-abc",
      invokeFn: async (params) => {
        received.push(params.userMessageContent);
        return { messageId: "m-x" };
      },
    });
    expect(received[0]).toMatch(/\[张三\]（[^）]*）旧消息/); // 未读保留，不过滤
  });

  it("恢复链原执行机集合透传到 invokeFn", async () => {
    const m = makeMocks();
    const engine = new DispatchChainEngine({ conversationRepo: m.conversationRepo, queryOtter: m.queryOtter, logger: m.logger, entryRepo: m.entryRepo, invokeRepo: m.invokeRepo });
    let received: string[] | undefined;
    await engine.executeChain({
      conversationId: "conv-1",
      userMessageContent: "恢复原任务",
      senderId: "system",
      initialTargets: ["otter-1"],
      requiredExecutionMachineIds: ["connector-original"],
      invokeFn: async params => {
        received = params.requiredExecutionMachineIds;
        return { messageId: "recovery-invoke" };
      },
    });
    expect(received).toEqual(["connector-original"]);
  });
});

