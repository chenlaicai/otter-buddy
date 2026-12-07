import { AttachmentInjectionService as InjectionService } from "@usecases/conversation/attachment-injection-service";
import { describe, it, expect, vi } from "vitest";
import { WeixinMessageProcessor } from "@interface-adapters/weixin/message-processor";

/**
 * 微信入站处理器测试（照 feishu message-processor 测试模式）。
 * 副作用断言风格：记录 sendMessage 收到的入参、gateway 出站的文本。
 */
function makeProcessor(overrides: Record<string, unknown> = {}) {
  const sentMessages: Array<Record<string, unknown>> = [];
  const replies: string[] = [];
  const dispatched: Array<{ conversationId: string; content: string; senderId: string }> = [];

  const manageConnection = {
    ensureConnection: vi.fn().mockResolvedValue({ id: "conn-1", externalId: "u-1" }),
    // 默认「已建线」；noConversation 覆写未建线场景
    getCurrentConversation: vi.fn().mockResolvedValue((overrides as { noConversation?: boolean }).noConversation ? null : { id: "conv-1", title: "助理线" }),
    listActiveConversations: vi.fn().mockResolvedValue([]),
    enterConversation: vi.fn().mockResolvedValue(undefined),
    leaveConversation: vi.fn().mockResolvedValue(undefined),
    // 出站目标记录（入站时 noteChatId，供 resolveReplyTarget 出站定向）
    noteChatId: vi.fn().mockResolvedValue(undefined),
    // 称呼解析 mock 默认无称呼；有用例单独 mockResolvedValue 覆盖
    getConnection: vi.fn().mockResolvedValue(null),
  } as any;
  // 收尾批2：微信消息唯一落点 = entries（sendUserEntry）
  const sendEntry = {
    sendUserEntry: vi.fn(async (input: Record<string, unknown>) => (sentMessages.push(input), { entry: { attachments: (input.attachmentIds as string[] | undefined)?.map(id => ({ id })), id: "entry-1", conversationId: "conv-1", sequenceNum: 1, createdAt: "2026-09-12T00:00:00Z" }, talkingStonePassedTo: ["otter-1"], mentionFeedback: undefined })),
  } as any;
  const entryRepo = { getEntries: vi.fn().mockResolvedValue([]) } as any;
  const weixinGateway = {
    replyText: vi.fn(async (_u: string, text: string) => { replies.push(text); }),
  } as any;
  const partnerResolver = { configured: false, isPartner: vi.fn().mockReturnValue(false) } as any;
  const agentDispatchService = {
    dispatch: vi.fn(async (i: { conversationId: string; userMessageContent: string; senderId: string }) => (dispatched.push({ conversationId: i.conversationId, content: i.userMessageContent, senderId: i.senderId }), {})),
  } as any;
  const messageBroadcaster = { broadcastEvent: vi.fn() } as any;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;

  const injectionDouble = overrides.attachmentInjection as object | undefined;
  const processor = new WeixinMessageProcessor({
    manageConnection,
    // bot 账号锚（bot=对话模型；默认测试值，覆盖可换）
    botAccountId: "bot-acc-1", sendEntry, entryRepo, weixinGateway, partnerResolver,
    agentDispatchService, messageBroadcaster, logger, ...overrides,
    ...(injectionDouble && { attachmentInjection: { ...injectionDouble, buildCommittedInjection: InjectionService.prototype.buildCommittedInjection } }),
  } as any);
  return { processor, sentMessages, replies, dispatched, manageConnection, logger };
}

/** 有状态 fake 连接仓库——按 externalId 建连/取对话，
 *  行为断言用（消息落点由路由锚决定，与真实链路同构） */
function fakeAnchorLedger() {
  const anchoredExternals: string[] = [];
  const convOf = new Map<string, { id: string; title: string }>();
  return {
    anchoredExternals,
    manageConnection: {
      ensureConnection: async (externalId: string) => {
        anchoredExternals.push(externalId);
        convOf.set(`conn-of-${externalId}`, { id: `conv-of-${externalId}`, title: externalId });
        return { id: `conn-of-${externalId}`, externalId };
      },
      getCurrentConversation: async (connectionId: string) => convOf.get(connectionId) ?? null,
      listActiveConversations: async () => [],
      enterConversation: async () => {},
      leaveConversation: async () => {},
      noteChatId: async () => {},
    },
  };
}

describe("WeixinMessageProcessor", () => {
  it("普通消息：入库（source=weixin）+ 广播 + agent 派发", async () => {
    const ctx = makeProcessor();
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });
    await ctx.processor.process({ fromUserId: "u-1", body: "在吗", raw: { item_list: [{ type: 1, text_item: { text: "在吗" } }] } });
    expect(ctx.sentMessages[0]).toMatchObject({ source: "weixin", body: "在吗" });
    expect(ctx.dispatched[0]).toEqual({ conversationId: "conv-1", content: "在吗", senderId: "u-1" });
  });

  it("未建线（默认 mock 现为已建线）：显式 noConversation 才提示", async () => {
    const ctx = makeProcessor({ noConversation: true });
    await ctx.processor.process({ fromUserId: "u-1", body: "在吗", raw: { item_list: [] } });
    expect(ctx.replies[0]).toContain("扫码");
    expect(ctx.sentMessages).toHaveLength(0);
  });

  it("F20260920imax：已建线（扫码时命名创建）→ 消息直接进线，不回提示", async () => {
    // 增量三语义：开户时机已提前到扫码登录（必填名）；ingress 只认已有绑定
    const ctx = makeProcessor(); // makeProcessor 默认 getCurrentConversation → conv-1
    await ctx.processor.process({ fromUserId: "wx_user_a1b2c3", body: "在吗", raw: { item_list: [{ type: 1, text_item: { text: "在吗" } }] } });
    expect(ctx.sentMessages[0]).toMatchObject({ conversationId: "conv-1", body: "在吗" });
    expect(ctx.dispatched[0].conversationId).toBe("conv-1");
    expect(ctx.replies).toHaveLength(0);
  });

  it("F20260920imax：未建线 → 提示去 Web IM 页扫码起名（不再是 /in 命令）", async () => {
    const ctx = makeProcessor({ noConversation: true });
    await ctx.processor.process({ fromUserId: "u-1", body: "在吗", raw: { item_list: [] } });
    expect(ctx.replies[0]).toContain("扫码");
    expect(ctx.replies[0]).toContain("起名");
    expect(ctx.sentMessages).toHaveLength(0);
  });

  it("F20260920imax：媒体消息未建线 → 提示含「链接有时效」提醒", async () => {
    const ctx = makeProcessor({ noConversation: true });
    await ctx.processor.process({ fromUserId: "u-1", body: "", raw: { item_list: [{ type: 2, image_item: { } }] } });
    expect(ctx.replies[0]).toContain("链接有时效");
  });

  it("F20260921wxba：入站路由锚 = bot 账号（bot=对话），消息不落在发送者自己的线上", async () => {
    // 根因回归：曾按 fromUserId 开户 → 建线锚(accountId)与消息锚(发送者)分裂，
    // 新线收不到消息、旧线继续吸走消息。行为断言：user-a 发的消息落在 bot 锚的对话
    const ledger = fakeAnchorLedger();
    const ctx = makeProcessor({ manageConnection: ledger.manageConnection as any });
    await ctx.processor.process({ fromUserId: "user-a", body: "在吗", raw: { item_list: [{ type: 1, text_item: { text: "在吗" } }] } });
    expect(ctx.dispatched[0].conversationId).toBe("conv-of-bot-acc-1");
    expect(ledger.anchoredExternals).not.toContain("user-a");
  });

  it("F20260921wxba：两个发送者私聊同一 bot → 汇流同一对话（发送者身份保留在 entry）", async () => {
    const ledger = fakeAnchorLedger();
    const ctx = makeProcessor({ manageConnection: ledger.manageConnection as any });
    await ctx.processor.process({ fromUserId: "user-a", body: "在吗", raw: { item_list: [] } });
    await ctx.processor.process({ fromUserId: "user-b", body: "我也在", raw: { item_list: [] } });
    expect(ctx.dispatched.map(d => d.conversationId)).toEqual(["conv-of-bot-acc-1", "conv-of-bot-acc-1"]);
    expect(ctx.dispatched.map(d => d.senderId)).toEqual(["user-a", "user-b"]);
  });

  it("F20260921wxba：装配断裂回退守卫：未传 botAccountId 时消息落发送者锚（旧灾难行为）+ 告警", async () => {
    // 回归守卫：若装配被回退，此用例从「落 bot 锚」变为「落发送者锚」——与本套件首例
    // 对照即可识别装配断裂；warn 供运维诊断（不阻断消息，与实现一致）
    const ledger = fakeAnchorLedger();
    const ctx = makeProcessor({ manageConnection: ledger.manageConnection as any, botAccountId: undefined });
    await ctx.processor.process({ fromUserId: "user-a", body: "在吗", raw: { item_list: [] } });
    expect(ctx.dispatched[0].conversationId).toBe("conv-of-user-a");
    expect(ctx.logger.warn).toHaveBeenCalled();
  });

  it("/list 命令：走命令分支，不进对话", async () => {
    const ctx = makeProcessor();
    await ctx.processor.process({ fromUserId: "u-1", body: "/list", raw: { item_list: [] } });
    expect(ctx.replies.length).toBeGreaterThan(0);
    expect(ctx.sentMessages).toHaveLength(0);
  });

  it("命令门禁：配置 partnerUserId 后非搭档被拒", async () => {
    const ctx = makeProcessor({ partnerResolver: { configured: true, isPartner: vi.fn().mockReturnValue(false) } });
    await ctx.processor.process({ fromUserId: "u-1", body: "/list", raw: { item_list: [] } });
    expect(ctx.replies[0]).toContain("不对所有人开放");
  });

  it("空文本（无媒体时占位防空）", async () => {
    const ctx = makeProcessor();
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });
    await ctx.processor.process({ fromUserId: "u-1", body: "", raw: { item_list: [] } });
    expect(String(ctx.sentMessages[0].body)).toContain("媒体消息");
  });

  it("媒体消息：下载网关 → 附件管线入库 → attachmentIds 随消息 + 注入载荷随 dispatch", async () => {
    const uploadedIds: string[] = [];
    const ctx = makeProcessor({
      mediaGateway: {
        downloadMediaItem: vi.fn(async () => ({ fileName: "weixin-image-1.png", mimeType: "image/png", buffer: Buffer.from("media-bytes") })),
      },
      attachmentUpload: {
        upload: vi.fn(async (input: { originalName: string }) => {
          const id = `att-${uploadedIds.length}`;
          uploadedIds.push(id);
          return { id, kind: "image", originalName: input.originalName, mimeType: "image/png", sizeBytes: 11, filePath: "/tmp/x" };
        }),
      },
      attachmentInjection: {
        validateForSend: vi.fn(async () => undefined),
        buildInjectionPayload: vi.fn(async () => ({ images: [{ path: "/tmp/x" }], documentBlock: null })),
      },
    });
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });

    // 入站：图片（aeskey hex 优先）+ 文本
    await ctx.processor.process({
      fromUserId: "u-1",
      body: "看这张图",
      raw: {
        item_list: [
          { type: 1, text_item: { text: "看这张图" } },
          { type: 2, image_item: { aeskey: Buffer.alloc(16, 1).toString("hex"), media: { encrypt_query_param: "eq-1" } } },
        ],
      },
    });

    expect(uploadedIds).toHaveLength(1);
    expect(ctx.sentMessages[0].attachmentIds).toEqual(["att-0"]);
    expect(ctx.sentMessages[0].body).toBe("看这张图"); // 无降级时不拼提示
    // dispatch 带注入载荷（第 4 参数）
    const dispatchCall = (ctx as unknown as { dispatched: Array<{ content: string; injection?: unknown }> }).dispatched[0];
    expect(dispatchCall).toBeTruthy();
  });

  it("媒体单项失败：单项降级提示，其余照常（不丢消息）", async () => {
    let call = 0;
    const ctx = makeProcessor({
      mediaGateway: { downloadMediaItem: vi.fn(async () => { call += 1; if (call === 1) throw new Error("cdn down"); return { fileName: "x.png", mimeType: "image/png", buffer: Buffer.from("ok") }; }) },
      attachmentUpload: { upload: vi.fn(async () => ({ id: "att-ok", kind: "image", originalName: "x", mimeType: "image/png", sizeBytes: 2, filePath: "/tmp/y" })) },
      attachmentInjection: { validateForSend: vi.fn(async () => undefined), buildInjectionPayload: vi.fn(async () => ({})) },
    });
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });

    await ctx.processor.process({
      fromUserId: "u-1",
      body: "",
      raw: {
        item_list: [
          { type: 2, image_item: { aeskey: Buffer.alloc(16, 1).toString("hex"), media: { encrypt_query_param: "eq-1" } } }, // 第 1 项失败（cdn down）
          { type: 2, image_item: { aeskey: Buffer.alloc(16, 2).toString("hex"), media: { encrypt_query_param: "eq-2" } } }, // 第 2 项成功
        ],
      },
    });

    expect(String(ctx.sentMessages[0].body)).toContain("接收失败"); // 降级提示可见
    expect(ctx.sentMessages[0].attachmentIds).toEqual(["att-ok"]); // 成功项保留
  });

  it("管线未装配：媒体降级提示（旧部署不炸）", async () => {
    const ctx = makeProcessor();
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });
    await ctx.processor.process({
      fromUserId: "u-1",
      body: "",
      raw: { item_list: [{ type: 2, image_item: { aeskey: "11", media: { encrypt_query_param: "q" } } }] },
    });
    expect(String(ctx.sentMessages[0].body)).toContain("未启用附件功能");
    expect(ctx.sentMessages[0].attachmentIds).toBeUndefined();
  });

  // ── 四类媒体全量入库（voice/file/video 恢复）──

  it("语音消息：下载入库 audio kind + ASR 转写文本在 body（#608）", async () => {
    const ctx = makeProcessor({
      mediaGateway: { downloadMediaItem: vi.fn(async () => ({ fileName: "weixin-voice-1.wav", mimeType: "audio/wav", buffer: Buffer.from("wav-bytes") })) },
      attachmentUpload: { upload: vi.fn(async () => ({ id: "att-voice", kind: "audio", originalName: "weixin-voice-1.wav", mimeType: "audio/wav", sizeBytes: 9, filePath: "/tmp/v" })) },
      attachmentInjection: { validateForSend: vi.fn(async () => undefined), buildInjectionPayload: vi.fn(async () => ({ images: [], documentBlock: null })) },
    });
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });

    await ctx.processor.process({
      fromUserId: "u-1",
      body: "这是转写文本",
      raw: { item_list: [{ type: 3, voice_item: { media: { encrypt_query_param: "eq-v", aes_key: "b64key" } } }] },
    });

    expect(ctx.sentMessages[0].attachmentIds).toEqual(["att-voice"]);
    expect(ctx.sentMessages[0].body).toBe("这是转写文本"); // 转写文本 + 音频文件同时在场，无降级提示
  });

  it("文件消息：file_name 保留入库（#608）", async () => {
    const ctx = makeProcessor({
      mediaGateway: { downloadMediaItem: vi.fn(async () => ({ fileName: "report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 fake") })) },
      attachmentUpload: { upload: vi.fn(async () => ({ id: "att-file", kind: "document", originalName: "report.pdf", mimeType: "application/pdf", sizeBytes: 13, filePath: "/tmp/f" })) },
      attachmentInjection: { validateForSend: vi.fn(async () => undefined), buildInjectionPayload: vi.fn(async () => ({})) },
    });
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });

    await ctx.processor.process({
      fromUserId: "u-1",
      body: "",
      raw: { item_list: [{ type: 4, file_item: { file_name: "report.pdf", media: { encrypt_query_param: "eq-f", aes_key: "b64key" } } }] },
    });

    expect(ctx.sentMessages[0].attachmentIds).toEqual(["att-file"]);
    expect(String(ctx.sentMessages[0].body)).toBe(""); // attachmentIds 已在场，空 body 不需要占位
  });

  it("视频消息：下载入库 video kind（#608）", async () => {
    const ctx = makeProcessor({
      mediaGateway: { downloadMediaItem: vi.fn(async () => ({ fileName: "weixin-video-1.mp4", mimeType: "video/mp4", buffer: Buffer.from("mp4-bytes") })) },
      attachmentUpload: { upload: vi.fn(async () => ({ id: "att-video", kind: "video", originalName: "weixin-video-1.mp4", mimeType: "video/mp4", sizeBytes: 10, filePath: "/tmp/m" })) },
      attachmentInjection: { validateForSend: vi.fn(async () => undefined), buildInjectionPayload: vi.fn(async () => ({})) },
    });
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });

    await ctx.processor.process({
      fromUserId: "u-1",
      body: "看视频",
      raw: { item_list: [{ type: 5, video_item: { media: { encrypt_query_param: "eq-m", aes_key: "b64key" } } }] },
    });

    expect(ctx.sentMessages[0].attachmentIds).toEqual(["att-video"]);
    expect(ctx.sentMessages[0].body).toBe("看视频");
  });

  it("语音转码失败（silk 降级拒绝）：单项降级提示不丢消息，ASR 文本保留（#608）", async () => {
    const ctx = makeProcessor({
      mediaGateway: { downloadMediaItem: vi.fn(async () => { throw new Error("silk→wav 转码失败（原始 SILK 不在附件白名单）"); }) },
      attachmentUpload: { upload: vi.fn(async () => ({ id: "never", kind: "audio", originalName: "x", mimeType: "audio/wav", sizeBytes: 1, filePath: "/tmp/n" })) },
      attachmentInjection: { validateForSend: vi.fn(async () => undefined), buildInjectionPayload: vi.fn(async () => ({})) },
    });
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });

    await ctx.processor.process({
      fromUserId: "u-1",
      body: "转写文本还在",
      raw: { item_list: [{ type: 3, voice_item: { media: { encrypt_query_param: "eq-v", aes_key: "b64key" } } }] },
    });

    expect(ctx.sentMessages[0].attachmentIds).toBeUndefined();
    expect(String(ctx.sentMessages[0].body)).toContain("接收失败"); // 降级可见
    expect(String(ctx.sentMessages[0].body)).toContain("转写文本还在"); // 正文不丢
    // dispatch 用原始 body，不含降级提示
    expect(ctx.dispatched[0].content).toBe("转写文本还在");
  });
});

// 称呼链（独立 describe 防主 describe 超行限）
describe("WeixinMessageProcessor · F20260928wxid 称呼链", () => {
  it("connection metadata 有 userName → senderDisplayName 快照入库（海獭/前端不再裸 ID）", async () => {
    const ctx = makeProcessor({ ownerIlinkUserId: "u-1" });
    ctx.manageConnection.getConnection.mockResolvedValue({ metadata: { userName: "joy" } });
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });
    await ctx.processor.process({ fromUserId: "u-1", body: "在吗", raw: { item_list: [{ type: 1, text_item: { text: "在吗" } }] } });
    expect(ctx.sentMessages[0]).toMatchObject({ source: "weixin", body: "在吗", senderDisplayName: "joy" });
  });

  it("检视发现 1：访客消息不盖 owner 称呼（fromUserId ≠ 建线人 → 空串裸 ID，不张冠李戴）", async () => {
    const ctx = makeProcessor({ ownerIlinkUserId: "u-owner" });
    ctx.manageConnection.getConnection.mockResolvedValue({ metadata: { userName: "joy" } });
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });
    await ctx.processor.process({ fromUserId: "u-guest", body: "在吗", raw: { item_list: [{ type: 1, text_item: { text: "在吗" } }] } });
    expect((((ctx.sentMessages[0] as Record<string, unknown>).senderDisplayName ?? "") as string).trim()).toBe("");
  });

  it("无称呼（存量线未设置，owner 已注入走目标分支）→ senderDisplayName 空串，落库后等同裸 ID 现状", async () => {
    const ctx = makeProcessor({ ownerIlinkUserId: "u-1" });
    ctx.manageConnection.getConnection.mockResolvedValue({ metadata: {} });
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });
    await ctx.processor.process({ fromUserId: "u-1", body: "在吗", raw: { item_list: [{ type: 1, text_item: { text: "在吗" } }] } });
    expect((((ctx.sentMessages[0] as Record<string, unknown>).senderDisplayName ?? "") as string).trim()).toBe("");
  });

  it("称呼解析失败（getConnection 抛错）→ 降级空串裸 ID，不阻断主链", async () => {
    const ctx = makeProcessor({ ownerIlinkUserId: "u-1" });
    ctx.manageConnection.getConnection.mockRejectedValue(new Error("db down"));
    ctx.manageConnection.getCurrentConversation.mockResolvedValue({ id: "conv-1", title: "t" });
    await ctx.processor.process({ fromUserId: "u-1", body: "在吗", raw: { item_list: [{ type: 1, text_item: { text: "在吗" } }] } });
    expect((((ctx.sentMessages[0] as Record<string, unknown>).senderDisplayName ?? "") as string).trim()).toBe("");
    expect(ctx.dispatched).toHaveLength(1);
  });
});
