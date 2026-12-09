/**
 * SignalRouter 附件注入重建回归测试。
 *
 * 覆盖（web 主路径带附件消息注入丢失回归锚）：
 * - 带附件 user entry 路由点火 → executeChain 收到 images 透传 + documentBlock 拼正文
 * - 无附件 → 不重建载荷，纯文本
 * - 重建失败 → warn 降级纯文本，invoke 照常（不阻断链路）
 * - 未装配 attachmentInjection → 降级纯文本（与装配前行为等价）
 * - 热池 steer/followUp：文档块拼注入文本；图片受文本接口限制降级 + warn 留痕
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { SignalRouter, type SignalRouterSessionFactory } from "@usecases/conversation/signal-router";
import type { AttachmentInjectionService, InjectionPayload } from "@usecases/conversation/attachment-injection-service";
import type { EntryRepository } from "@usecases/conversation/entry-repository";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";
import type { Logger } from "@usecases/ports/logger";
import type { Entry, EntryMetadata } from "@entities/conversation/entry";
import type { AttachmentRef } from "@entities/conversation/attachment";

function createLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn().mockReturnThis() } as unknown as Logger;
}

function createAttachmentRef(overrides: Partial<AttachmentRef> = {}): AttachmentRef {
  return {
    id: "att-1",
    kind: "image",
    originalName: "shot.png",
    mimeType: "image/png",
    sizeBytes: 1024,
    width: 100,
    height: 100,
    caption: null,
    ...overrides,
  };
}

function createEntry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: "entry-u1",
    conversationId: "conv-1",
    sequenceNum: 1,
    entryType: "user",
    senderType: "user",
    senderId: "user-1",
    body: "看这张图",
    invokeId: null,
    yieldTargets: ["otter-big"],
    status: "completed",
    source: "web",
    metadata: null,
    senderName: "",
    contextTokens: null,
    contextTokensMax: null,
    createdAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    ...overrides,
  };
}

interface CapturedChainCall {
  initialTargets: string[];
  triggerMessageId?: string;
  userMessageContent?: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
}

function makeDeps(overrides?: {
  entryRepo?: Partial<EntryRepository>;
  factory?: Partial<SignalRouterSessionFactory>;
  injectionPayload?: InjectionPayload | undefined;
  injectionThrows?: boolean;
  noInjectionService?: boolean;
}) {
  const entryUpdates: Array<{ entryId: string; metadata: EntryMetadata }> = [];
  const entryRepo = {
    getEntryById: vi.fn(async () => null),
    updateEntryMetadata: vi.fn(async (entryId: string, metadata: EntryMetadata) => {
      entryUpdates.push({ entryId, metadata });
    }),
    ...overrides?.entryRepo,
  } as unknown as EntryRepository;
  const conversationRepo = {
    updateMessageSignalMeta: vi.fn(async () => {}),
  } as unknown as ConversationRepository;
  const queryOtter = {
    getById: vi.fn(async (id: string) => ({ id, status: "active" })),
  } as unknown as QueryOtter;
  const chainCalls: CapturedChainCall[] = [];
  const dispatchChainEngine = {
    executeChain: vi.fn(async (params: CapturedChainCall & { initialTargets: string[] }) => {
      chainCalls.push({
        initialTargets: params.initialTargets,
        triggerMessageId: params.triggerMessageId,
        userMessageContent: params.userMessageContent,
        images: params.images,
      });
      return {};
    }),
  } as unknown as DispatchChainEngine;
  const invokeFn = vi.fn(async () => ({ messageId: "inv-mock" }));
  const logger = createLogger();
  const factory: SignalRouterSessionFactory = {
    isRunning: () => false,
    followUp: async () => false,
    steerSession: async () => false,
    ...overrides?.factory,
  };
  const buildInjectionPayload = vi.fn(async (attachmentIds?: string[]) => {
    if (overrides?.injectionThrows) throw new Error("disk read failed");
    const payload = overrides?.injectionPayload;
    if (!payload) return payload;
    // 行为衍生断言：收到的 ids 编进文档块——路由器传错/漏传 ids 时下游文档块断言自然失败
    //（不绑调用参数断言，与仓库 no-restricted-syntax 约定一致）
    return {
      ...payload,
      ...(payload.documentBlock
        ? { documentBlock: `${payload.documentBlock}\n[附件 ids:${(attachmentIds ?? []).join(",")}]` }
        : {}),
    };
  });
  const attachmentInjection = {
    available: true,
    buildInjectionPayload,
  } as unknown as AttachmentInjectionService;
  const router = new SignalRouter({
    conversationRepo, entryRepo, queryOtter, dispatchChainEngine, invokeFn, logger, factory,
    ...(overrides?.noInjectionService ? {} : { attachmentInjection }),
  });
  return { router, chainCalls, entryUpdates, logger, buildInjectionPayload };
}

const imagePayload: InjectionPayload = {
  images: [{ type: "image", data: "aW1hZ2UtYnl0ZXM=", mimeType: "image/png" }],
};
const docPayload: InjectionPayload = {
  documentBlock: "【附件文档】readme.txt：\n手动安装的说明内容",
};
const mixedPayload: InjectionPayload = {
  images: [{ type: "image", data: "aW1hZ2UtYnl0ZXM=", mimeType: "image/png" }],
  documentBlock: "【附件文档】readme.txt：\n手动安装的说明内容",
};

describe("SignalRouter 附件注入重建（web 主路径回归锚）", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("带图+文档附件 entry → invoke：images 透传 executeChain，documentBlock 拼正文", async () => {
    const entry = createEntry({
      attachments: [
        createAttachmentRef({ id: "att-img", kind: "image", mimeType: "image/png" }),
        createAttachmentRef({ id: "att-doc", kind: "document", originalName: "readme.txt", mimeType: "text/plain", width: null, height: null }),
      ],
    });
    const { router, chainCalls } = makeDeps({
      entryRepo: { getEntryById: vi.fn(async () => entry) },
      injectionPayload: mixedPayload,
    });

    const results = await router.routeSignals("conv-1", { triggerMessageId: "entry-u1" });

    expect(results).toHaveLength(1);
    expect(results[0]!.action).toBe("invoked");
    expect(chainCalls).toHaveLength(1);
    expect(chainCalls[0]!.images).toEqual([{ type: "image", data: "aW1hZ2UtYnl0ZXM=", mimeType: "image/png" }]);
    expect(chainCalls[0]!.userMessageContent).toContain("看这张图");
    expect(chainCalls[0]!.userMessageContent).toContain("【附件文档】readme.txt：\n手动安装的说明内容");
    // 附件 ids 编织断言：entry.attachments 全量 id 按序到达注入服务
    expect(chainCalls[0]!.userMessageContent).toContain("[附件 ids:att-img,att-doc]");
  });

  it("仅文档附件 entry → invoke：无 images 字段，documentBlock 拼正文", async () => {
    const entry = createEntry({
      attachments: [
        createAttachmentRef({ id: "att-doc", kind: "document", originalName: "readme.txt", mimeType: "text/plain", width: null, height: null }),
      ],
    });
    const { router, chainCalls } = makeDeps({
      entryRepo: { getEntryById: vi.fn(async () => entry) },
      injectionPayload: docPayload,
    });

    const results = await router.routeSignals("conv-1", { triggerMessageId: "entry-u1" });

    expect(results).toHaveLength(1);
    expect(results[0]!.action).toBe("invoked");
    expect(chainCalls[0]!.images).toBeUndefined();
    expect(chainCalls[0]!.userMessageContent).toContain("【附件文档】readme.txt：\n手动安装的说明内容");
  });

  it("仅图片附件 entry → invoke：images 透传，正文保持原文", async () => {
    const entry = createEntry({
      attachments: [createAttachmentRef({ id: "att-img", kind: "image" })],
    });
    const { router, chainCalls } = makeDeps({
      entryRepo: { getEntryById: vi.fn(async () => entry) },
      injectionPayload: imagePayload,
    });

    await router.routeSignals("conv-1", { triggerMessageId: "entry-u1" });

    expect(chainCalls[0]!.images).toEqual([{ type: "image", data: "aW1hZ2UtYnl0ZXM=", mimeType: "image/png" }]);
    expect(chainCalls[0]!.userMessageContent).not.toContain("【附件文档】");
  });

  it("无附件 entry → invoke：不重建载荷，纯文本无 images", async () => {
    const entry = createEntry({ attachments: undefined });
    const { router, chainCalls, buildInjectionPayload } = makeDeps({
      entryRepo: { getEntryById: vi.fn(async () => entry) },
      injectionPayload: mixedPayload,
    });

    await router.routeSignals("conv-1", { triggerMessageId: "entry-u1" });

    expect(buildInjectionPayload).not.toHaveBeenCalled();
    expect(chainCalls[0]!.images).toBeUndefined();
    expect(chainCalls[0]!.userMessageContent).not.toContain("【附件文档】");
  });

  it("载荷重建失败 → warn 留痕 + 降级纯文本，invoke 照常不阻断", async () => {
    const entry = createEntry({
      attachments: [createAttachmentRef({ id: "att-img", kind: "image" })],
    });
    const { router, chainCalls, logger } = makeDeps({
      entryRepo: { getEntryById: vi.fn(async () => entry) },
      injectionThrows: true,
    });

    const results = await router.routeSignals("conv-1", { triggerMessageId: "entry-u1" });

    expect(results[0]!.action).toBe("invoked");
    expect(chainCalls[0]!.images).toBeUndefined();
    expect(chainCalls[0]!.userMessageContent).toContain("看这张图");
    expect(logger.warn).toHaveBeenCalled();
  });

  it("未装配 attachmentInjection → 降级纯文本（与装配前行为等价），不报错", async () => {
    const entry = createEntry({
      attachments: [createAttachmentRef({ id: "att-img", kind: "image" })],
    });
    const { router, chainCalls } = makeDeps({
      entryRepo: { getEntryById: vi.fn(async () => entry) },
      noInjectionService: true,
    });

    const results = await router.routeSignals("conv-1", { triggerMessageId: "entry-u1" });

    expect(results[0]!.action).toBe("invoked");
    expect(chainCalls[0]!.images).toBeUndefined();
    expect(chainCalls[0]!.userMessageContent).toContain("看这张图");
  });

  it("热池 steer + 文档附件：steer 文本含文档块；图片降级时 warn 留痕", async () => {
    const entry = createEntry({
      attachments: [
        createAttachmentRef({ id: "att-img", kind: "image", mimeType: "image/png" }),
        createAttachmentRef({ id: "att-doc", kind: "document", originalName: "readme.txt", mimeType: "text/plain", width: null, height: null }),
      ],
    });
    const steeredCalls: Array<{ otterId: string; text: string }> = [];
    const steerSession = vi.fn(async (otterId: string, text: string) => {
      steeredCalls.push({ otterId, text });
      return true;
    });
    const { router, logger } = makeDeps({
      entryRepo: { getEntryById: vi.fn(async () => entry) },
      factory: { isRunning: () => true, steerSession },
      injectionPayload: mixedPayload,
    });

    const results = await router.routeSignals("conv-1", { triggerMessageId: "entry-u1" });

    expect(results[0]!.action).toBe("steered");
    expect(steeredCalls[0]!.text).toContain("【附件文档】readme.txt：\n手动安装的说明内容");
    // 图片受 steer 文本接口限制降级——warn 留痕防静默丢图
    expect(logger.warn).toHaveBeenCalled();
  });

  it("热池 followUp + 文档附件：followUp 文本含文档块", async () => {
    const entry = createEntry({
      metadata: { injectionMode: "followUp" },
      attachments: [
        createAttachmentRef({ id: "att-doc", kind: "document", originalName: "readme.txt", mimeType: "text/plain", width: null, height: null }),
      ],
    });
    const followUpCalls: Array<{ otterId: string; text: string }> = [];
    const followUp = vi.fn(async (otterId: string, text: string) => {
      followUpCalls.push({ otterId, text });
      return true;
    });
    const { router } = makeDeps({
      entryRepo: { getEntryById: vi.fn(async () => entry) },
      factory: { isRunning: () => true, followUp },
      injectionPayload: docPayload,
    });

    const results = await router.routeSignals("conv-1", { triggerMessageId: "entry-u1" });

    expect(results[0]!.action).toBe("followed_up");
    expect(followUpCalls[0]!.text).toContain("【附件文档】readme.txt：\n手动安装的说明内容");
  });
});
