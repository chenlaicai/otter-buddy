import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseGitHubPrUrl } from "@usecases/conversation/github-pr-identity";
import { parseCardLocation, parseMergeConfirmationTarget } from "@usecases/matter/merge-target";
import type { Entry, EntryMetadata } from "@entities/conversation/entry";
import type { Identity } from "../identity-middleware";
import type { Context } from "hono";
import type { QueryMessage } from "@usecases/conversation/query-message";
import type { ManageReadState } from "@usecases/conversation/manage-read-state";
import type { QueryOtter } from "@usecases/otter/query-otter";
import type { AgentInvoker } from "../../agent-runtime/agent-invoker";
import type { Logger } from "@usecases/ports/logger";
import type { MessageBroadcaster } from "@usecases/im/message-broadcaster";
import { WEB_USER_SENDER_ID } from "@usecases/im/partner-resolver";
import type { SSEEvent } from "@contract/sse/events";
import type { DispatchChainEngine } from "@usecases/conversation/dispatch-chain-engine";
import type { SignalRouter } from "@usecases/conversation/signal-router";
import type { SendEntry } from "@usecases/conversation/send-entry";
import type { SignalEventRepository } from "@usecases/signal/signal-event-repository";
import { handleError, param } from "../http-error";
// 整合：safeJsonBody 取 main 版（/JSON null body 防御）；
// dto-builder/toMessageDTO 族随 messages 视图退役（本 PR 删除），只保留请求 DTO
import { safeJsonBody } from "../parse-json-body";
import type { SendMessageRequestDTO, MarkReadRequestDTO } from "../dto/message-dto";
import { streamEvents } from "../sse-streamer";
import { awaitTriggerAttemptsSettled } from "../sse-settle-waiter";

function allowsCardConfirmation(c: Context, actor: Identity): boolean {
  return actor.role !== 'guest' && c.req.header('sec-fetch-site') === 'same-origin';
}

function parseConfirmationLocation(cardId: unknown) {
  return typeof cardId === 'string' && cardId.length <= 100 && /:\d+$/.test(cardId) ? parseCardLocation(cardId) : null;
}

function isOriginalCard(entry: Entry | null | undefined, conversationId: string): entry is Entry & { senderId: string } {
  return entry?.conversationId === conversationId && entry.entryType === 'speak' && entry.senderType === 'otter'
    && entry.status === 'completed' && typeof entry.senderId === 'string' && entry.senderId.length > 0;
}

async function resolveDefaultCardRepository(number: number): Promise<string> {
  const { stdout } = await promisify(execFile)('gh', ['pr', 'view', String(number), '--json', 'url', '--jq', '.url'], { timeout: 10_000 });
  const identity = parseGitHubPrUrl(stdout);
  if (!identity || identity.prNumber !== number) throw new Error('GitHub did not identify the PR in the default repository');
  return `${identity.owner}/${identity.repo}`;
}

function externalProfileForSource(source: string | null | undefined): 'restricted' | undefined {
  if (source === 'external') return 'restricted';
  return undefined;
}

/** test12：Magic Word 系统级急停判定（严格口径——搭档拍板「单用才生效」）。
 *  规则：消息去除「首尾标点/空白 + 句首称呼（你们/大家/各位/给我/快/都）+ 句末语气词（吧/了/啊/呢/嘛/呀）」后，
 *  剩余核心恰好是停手指令词「停下」——整句就是停手命令才命中。
 *  命中：「停下」「停下吧」「你们停下吧！」「快停下」「都停下。」
 *  不命中：「别停下手头工作」（粘连文字）、「我们讨论停下一词」（引用）、「停下来的感觉」（片段）。
 *  引用/复述不触发（SYSTEM.md Magic Words 口径）；系统级 halt 是硬动作，必须排除误伤。 */
const HALT_WORD = "停下";
/** 句首可剥离：语气词（哎/喂/嗯/那个）+ 称呼/限定（你们/大家/各位/给我/快/都/请/麻烦）——不构成词义的纯语气与称呼。
 *  允许多段组合（「哎，你们」「喂，快」），段间可夹标点空白。 */
const HALT_PREFIX_RE = /^(?:(?:哎|喂|嗯|那个|你们|大家|各位|给我|快|都|请|麻烦)[\p{P}\p{Zs}\s]*)*/u;
const HALT_SUFFIX_RE = /(?:吧|了|啊|呢|嘛|呀|啦|哦)?[\p{P}\p{Zs}\s]*$/u;

function matchesSystemHaltWord(body: string): boolean {
  if (!body) return false;
  const trimmed = body.trim().replace(/^[\p{P}\p{Zs}\s]+|[\p{P}\p{Zs}\s]+$/gu, "");
  if (trimmed === HALT_WORD) return true;
  // 去句首语气/称呼 + 句末语气词后，核心须恰好等于指令词（整句即命令，无其他粘连文字）
  const core = trimmed.replace(HALT_PREFIX_RE, "").replace(HALT_SUFFIX_RE, "");
  return core === HALT_WORD;
}
import type { EntryRepository } from "@usecases/conversation/entry-repository";
import type { InvokeRepository } from "@usecases/conversation/invoke-repository";
/** 多模态：附件注入策略归位 usecases 层——controller 只透传调用 */
 
import type { AttachmentInjectionService } from "@usecases/conversation/attachment-injection-service";
/** web 助理对话 8h 静默 session 重启检查（HTTP 链补链） */
import type { AssistantSessionManager } from "@usecases/im/assistant-session";
import type { ConversationRepository } from "@usecases/conversation/conversation-repository";


export class MessageController {
  // eslint-disable-next-line max-params -- 依赖由 DI 装配，参数数量由依赖决定
  constructor(
    private readonly queryMessage: QueryMessage,
    private readonly manageReadState: ManageReadState,
    private readonly agentInvoker: AgentInvoker,
    private readonly logger: Logger,
    private readonly queryOtter: QueryOtter,
    private readonly dispatchChainEngine: DispatchChainEngine,
    private readonly messageBroadcaster?: MessageBroadcaster,
    /** 消息 DTO signals 挂载（徽章数据源） */
    private readonly signalRepo?: SignalEventRepository,
    /** 多模态：附件注入服务（usecases 层策略——校验+真图+document 文本）；可选装配 */
    private readonly attachmentInjection?: AttachmentInjectionService,
    /** 信号路由器——主入口调度收敛（火车头换轨）。可选注入：
     *  未注入时降级田直连链（旧装配/存量测试不变，灰度回滚面） */
    private readonly signalRouter?: SignalRouter,
    /** 切换清扫：user 消息双写 entries（时间线真相源） */
    private readonly sendEntry?: SendEntry,
    /** 补漏：settle 判据数据源（K3 关流读 entries/invokes） */
    private readonly settleEntryRepo?: EntryRepository,
    private readonly settleInvokeRepo?: InvokeRepository,
    /** web 助理对话 session 重启检查——注入后 sendMessage 对
     *  kind=web-assistant 对话在 precheck 后、sendEntry 前调 checkIdleAndRestartSession
     *  （严格限定 web-assistant，IM 助理对话由 IM 入站链保证不重复触发）；可选注入 */
    private readonly webAssistantSession?: {
      checkIdleAndRestartSession: AssistantSessionManager["checkIdleAndRestartSession"];
    },
    private readonly conversationRepo?: Pick<ConversationRepository, "getById">,
  ) {}

  /** 批量解析 otter 消息的发送者显示名（dissolve 不删行，永远可解析） */
  /** DTO 组装 helper 依赖包（合并适配：从本类拆出，见 message-dto-builder.ts） */
  /** settle 判据数据源（entries tsp + invokes running） */
  private settleRepos(): { entryRepo?: EntryRepository; invokeRepo?: InvokeRepository } {
    return { entryRepo: this.settleEntryRepo, invokeRepo: this.settleInvokeRepo };
  }

  /** 订阅消息广播（SSE 长连接） */
  async subscribe(c: Context): Promise<Response> {
    const conversationId = param(c, "id");

    if (!this.messageBroadcaster) {
      return c.json({ error: "Message broadcaster not configured" }, 500);
    }

    this.logger.info("[subscribe] SSE subscription request", { conversationId });

    const { response, push, close } = streamEvents(c, undefined, this.logger);

    // 批4a：只订阅事件流（entry.*/invoke.*）——消息回调链路删除：
    // broadcaster.broadcast 已无调用方（messages 停写），前端只消费 entry.* 事件
    const unsubscribe = this.messageBroadcaster.subscribeEvents(
      conversationId,
      (event) => {
        this.logger.info("[subscribe] Forwarding streaming event to SSE", {
          conversationId,
          eventType: event.event,
        });
        push(event);
      },
    );

    // 客户端断连时取消订阅
    c.req.raw.signal.addEventListener("abort", () => {
      this.logger.info("[subscribe] Client abort signal received", { conversationId });
      unsubscribe();
      close();
    });

    return response;
  }

  /** 路由器在位时只校验；降级直连入口保留既有内容注入 */
  private async validateAttachmentPayload(attachmentIds?: string[]): Promise<Response | Awaited<ReturnType<AttachmentInjectionService["validateAndBuild"]>>> {
    const payload = this.signalRouter
      ? await this.attachmentInjection?.validateForSendOnly(attachmentIds) ?? undefined
      : await this.attachmentInjection?.validateAndBuild(attachmentIds);
    if (typeof payload === "string") {
      return Response.json({ error: payload }, { status: 400 });
    }
    return payload;
  }

  /** test12：全场急停——abort 会话内全部 running invoke。
   *  agentInvoker.abort 内部走 SDK session abort（userAborted 标记 + invoke 终态化
   *  aborted 的完整链路由 orchestrator abortTerminal 接管：invoke_end entry + SSE）。 */
  private async haltAllRunningInvokes(c: Context, conversationId: string, matchedWords: string[]): Promise<Response> {
    let halted = 0;
    try {
      if (!this.settleInvokeRepo) {
        this.logger.warn('[magic-word] 停下：invokeRepo 未注入，无法查询 running invokes', { conversationId });
      } else {
        const running = await this.settleInvokeRepo.getInvokes(conversationId, { status: "running", limit: 200 });
        for (const inv of running) {
          if (this.agentInvoker.abort(inv.otterId, inv.id) !== false) halted++;
        }
      }
    } catch (err) {
      this.logger.error('全场急停查询/中断异常', err instanceof Error ? err : new Error(String(err)), { conversationId });
    }
    this.logger.warn('[magic-word] 停下：全场急停', { conversationId, matchedWords, halted });
    return c.json({ status: "halted", halted, matched: matchedWords }, 202);
  }

  /** 发送前置校验（自 sendMessage 拆出控复杂度）——
   *  请求体合法性 + 附件校验 + Magic Word「停下」全场急停（落库/点火前，急停优先）。
   *  返回 response 非 null = 短路返回它；payload = 附件注入载荷（通过校验时） */
  private async precheckSend(
    c: Context,
    conversationId: string,
    body: SendMessageRequestDTO,
  ): Promise<{ response: Response | null; payload: Awaited<ReturnType<AttachmentInjectionService["validateAndBuild"]>> }> {
    /** 请求体校验（在写入 DB 之前，避免孤儿消息）。talkingStonePassedTo 允许为空：
     *  无 @ 时由 usecase 层按领域规则解析默认目标 */
    const requestError = this.validateSendMessageRequest(body);
    if (requestError) return { response: requestError, payload: undefined };

    /** 多模态：附件前置校验（usecases 层策略：存在性 + 每轮 ≤2 图硬限制） */
    const payloadResult = await this.validateAttachmentPayload(body.attachmentIds);
    if (payloadResult instanceof Response) return { response: payloadResult, payload: undefined };

    /** test12：Magic Word「停下」系统级全场急停。
     *  搭档拍板：用户消息命中（含「停下」即触发，大獭指令口径）时直接 halt 所有
     *  running invoke（system 级，不依赖大獭 LLM 自觉）——在落库/点火前执行，急停优先。
     *  误报而 abort 的损失 = 一次可重试的中断，可接受（fail-safe 方向）。
     *  返回 202 语义：消息不落库不点火（「停下」无需回应）；被 halt 的 invoke
     *  各自走 abort 终态链路（invoke_end entry + SSE） */
    if (matchesSystemHaltWord(body.body ?? "")) {
      return { response: await this.haltAllRunningInvokes(c, conversationId, ["停下"]), payload: undefined };
    }
    return { response: null, payload: payloadResult };
  }

  /** web 助理对话 session 重启检查——precheck 后、sendEntry 前。
   *  失败不阻塞发送（与 IM 链「丢摘要代价 < 丢消息代价」语义一致），只记日志。 */
  private async checkWebAssistantSession(conversationId: string): Promise<void> {
    if (!this.webAssistantSession || !this.conversationRepo) return;
    try {
      const conv = await this.conversationRepo.getById(conversationId);
      if (conv?.kind !== "web-assistant") return; // 严格限定：只碰 web 助理对话
      await this.webAssistantSession.checkIdleAndRestartSession(conversationId);
    } catch (err) {
      this.logger.error("Web assistant session idle check failed (message continues)", err instanceof Error ? err : undefined, { conversationId });
    }
  }

  async confirmCard(c: Context): Promise<Response> {
    try {
      const actor = c.get("verifiedWebIdentity" as never) as Identity | undefined;
      if (!actor || !allowsCardConfirmation(c, actor)) {
        return c.json({ error: 'Card confirmation requires a signed-in Web user' }, 403);
      }
      const conversationId = param(c, 'id');
      const request = await safeJsonBody<{ cardId?: unknown; pr?: unknown }>(c);
      const location = parseConfirmationLocation(request.cardId);
      if (!location) return c.json({ error: 'Invalid card reference' }, 400);
      if (!this.settleEntryRepo) return c.json({ error: 'Card not found in this conversation' }, 404);
      const original = await this.settleEntryRepo.getEntryById(location.originalEntryId);
      if (!isOriginalCard(original, conversationId)) {
        return c.json({ error: 'Card not found in this conversation' }, 404);
      }
      const target = parseMergeConfirmationTarget(original.body ?? '', location.fenceIndex);
      if (!target || target.number !== request.pr) return c.json({ error: 'Card target changed or cannot be verified; request a new card' }, 409);
      const cardId = `${original.id}:${location.fenceIndex}`;
      const key = createHash('sha256').update(JSON.stringify([conversationId, cardId, original.body, actor.userId])).digest('hex');
      const entryId = `card-confirm-${key}`;
      const recorded = await this.settleEntryRepo.getEntryById(entryId);
      if (recorded) return this.confirmationReadback(c, recorded);
      const repository = target.repository ?? await resolveDefaultCardRepository(target.number);
      const metadata: EntryMetadata = { verifiedMergeCard: { host: 'github.com', repository, number: target.number, cardId, actorId: actor.userId } };
      const body = `${target.number}合入\n\n\`\`\`html-card-reply card="${cardId}"\n${JSON.stringify({ pr: target.number })}\n\`\`\``;
      // entry senderId 必须走 web 渠道约定 WEB_USER_SENDER_ID（'user'）——事故锚：
      // 误用 session 身份 actor.userId（'owner'）会被 PartnerResolver 判为访客，
      // 名册注入「非我的搭档」、搭档专属判定全链污染。审计身份留在 metadata.actorId。
      return await this.sendUserMessage(c, { senderId: WEB_USER_SENDER_ID, body, talkingStonePassedTo: [original.senderId] }, { entryId, metadata });
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  private confirmationReadback(c: Context, entry?: Entry | null): Response {
    const source = entry?.metadata?.verifiedMergeCard;
    if (!entry || !source) return c.json({ error: 'Recorded confirmation could not be read' }, 409);
    return c.json({ status: 'already_recorded', entry: {
      entryId: entry.id, sequenceNum: entry.sequenceNum, senderId: entry.senderId, body: entry.body,
      createdAt: entry.createdAt, yieldTargets: entry.yieldTargets, verifiedCardId: source.cardId,
    } });
  }

  async sendMessage(c: Context): Promise<Response> {
    return this.sendUserMessage(c);
  }

  // eslint-disable-next-line complexity -- shared chat/confirmation ingress keeps validation and dispatch identical
  private async sendUserMessage(c: Context, confirmedBody?: SendMessageRequestDTO,
    confirmed?: { entryId: string; metadata: EntryMetadata }): Promise<Response> {
    try {
      const conversationId = param(c, "id");
      const body = confirmedBody ?? await safeJsonBody<SendMessageRequestDTO>(c);
      const recorded = confirmed && await this.settleEntryRepo?.getEntryById(confirmed.entryId);
      if (recorded) return this.confirmationReadback(c, recorded);
      const source = body.source === 'external' ? 'external' : 'web';

      /** 1. 前置校验（请求体 + 附件 + Magic Word 全场急停）——response 非 null 即短路 */
      const early = await this.precheckSend(c, conversationId, body);
      if (early.response) return early.response;
      const payload = early.payload;

      /** 1.5 ：web 助理对话 8h 静默 session 重启检查
       *  （precheck 后、sendEntry 前——重启先于新消息落库，新消息天然落新 session；
       * restart 内部有并发防重，不中断进行中的 dispatch/流式输出，边界） */
      await this.checkWebAssistantSession(conversationId);

      /** 2. 彻底切换：user 消息唯一落点 = entries（messages 表停写）。
       *  目标解析（默认派发/@提及）在 SendEntry 内完成；显式目标透传；talkingStonePassedTo 是点火依据。
       *  mode 透传（injectionMode）：目标 running 时 steer=打断（默认）/followUp=排队 */
      const sent = await this.sendEntry!.sendUserEntry({
        ...confirmed,
        conversationId,
        senderId: body.senderId,
        body: body.body,
        authoredByUserId: readWebAuthor(c, source),
        source,
        talkingStonePassedTo: body.talkingStonePassedTo ?? [],
        ...(body.mode && { injectionMode: body.mode }),
        ...(body.attachmentIds && body.attachmentIds.length > 0 && { attachmentIds: body.attachmentIds }),
      });

      if (confirmed && sent.created === false) {
        return this.confirmationReadback(c, await this.settleEntryRepo?.getEntryById(confirmed.entryId));
      }
      const { entry: userEntry, talkingStonePassedTo, mentionFeedback } = sent;

      /** 附件关联（多模态）：user entry 挂附件（内存载荷仅降级直连链用） */
      // 终审修复：附件绑定已下沉 sendUserEntry（三入口统一）——
      // 此处手动 attach 删除（冗余）；返回的 userEntry 已带 attachments 投影

      /** 广播 entry 事件（user 气泡，前端 entry 通道消费；旧 message 广播已退役）。
       *  yieldTargets = 发言石目标（前端时间线 user 氙底「→ 目标」传递行数据源）
       *  attachments/senderName（终审修复）：带附件消息实时不丢缩略图；显示名防误示 */
      if (this.messageBroadcaster) {
        this.messageBroadcaster.broadcastEvent(conversationId, {
          event: "entry.user",
          // source 显式标 web：IM 出站通道消费 entry.user 时的防回环闸（只投 Web 来源）
          data: {
            entryId: userEntry.id, sequenceNum: userEntry.sequenceNum, senderId: body.senderId, body: body.body, createdAt: userEntry.createdAt, yieldTargets: talkingStonePassedTo, source,
            ...(confirmed?.metadata.verifiedMergeCard && { verifiedCardId: confirmed.metadata.verifiedMergeCard.cardId }),
            ...(userEntry.senderName ? { senderName: userEntry.senderName } : {}),
            ...(userEntry.attachments && userEntry.attachments.length > 0 && { attachments: userEntry.attachments }),
          },
        });
      }

      /** 兼容路由器：routeSignals 读 messages 行的 tsp——构造轻量 message 视图（不入库） */
      const userMessage = {
        id: userEntry.id,
        conversationId,
        senderType: "user" as const,
        senderId: body.senderId,
        talkingStonePassedTo,
        status: "completed" as const,
        segments: [],
        sequenceNum: userEntry.sequenceNum,
      };

      return this.streamDispatchResponse(c, {
        conversationId, body, userMessage, mentionFeedback, payload, entryId: userEntry.id,
        externalProfile: externalProfileForSource(userEntry.source),
      });
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** POST SSE 流 + 调度循环启动（自 sendMessage 拆出）。
   * 多模态：注入载荷已随前置校验组装（validateAndBuild）——
   *  image 真图 + document 文本块；≤2 图硬限制已拒绝；未读历史统一文本投影在 dispatch-chain-engine 内做。 */
  private streamDispatchResponse(
    c: Context,
    ctx: {
      conversationId: string;
      body: SendMessageRequestDTO;
      /** 彻底切换：路由器信号视图（轻量内存对象，不入库） */
      userMessage: { id: string; conversationId: string; senderType: "user"; senderId: string; talkingStonePassedTo: string[]; status: "completed"; segments: never[]; sequenceNum: number };
      mentionFeedback?: string;
      payload?: Awaited<ReturnType<AttachmentInjectionService["validateAndBuild"]>>;
      /** user entry id（触发锚） */
      entryId: string;
      /** 持久化 user entry.source 投影出的受限外部档；不信任 senderId 前缀。 */
      externalProfile?: 'restricted';
    },
  ): Response {
    const { conversationId, body, userMessage, mentionFeedback, payload, externalProfile } = ctx;
    /** 首轮立即派发（以解析后的目标为准，含默认解析结果） */
    const firstTurnTargets = userMessage.talkingStonePassedTo ?? [];

    /** SSE 流（长连接贯穿多轮）。客户端断开不中止 Agent——发言生命周期由后端状态机管理（UA-刷新续跑） */
    const allTargets = new Set(firstTurnTargets);
    const { response, push, close } = streamEvents(c);
    // 外部适配器以精确 entry id 收敛本轮 invoke；不得用正文和时间窗口猜测轮次。
    response.headers.set('x-otter-trigger-entry-id', ctx.entryId);

    // + 广播订阅收口
    const unsubscribe = this.subscribeBroadcasterForPostStream(conversationId, push, mentionFeedback);

    const injection = payload && typeof payload !== "string" ? payload : undefined;
    // 主入口火车头换轨——调度收敛到信号路由器（投递即点火）。
    // K3：SSE 生命周期挂消息终态——本轮信号到终态或超时才关流。
    if (this.signalRouter) {
      // 整合修复：传入 triggerMessageId 只路由本轮触发消息——
      // 不扫历史（历史已处理信号的重复点火是 09-09 实测双触发根因）
      this.signalRouter.routeSignals(conversationId, { triggerMessageId: userMessage.id })
        .then(async (results) => {
          return results.length > 0 && results.every(r => r.action.startsWith("skipped"))
            ? undefined
            : awaitTriggerAttemptsSettled(this.settleRepos(), this.logger, conversationId, userMessage.id)
                .catch(e => this.logger.warn("[k3] settle 轮询异常（兜底关流）", { conversationId, error: e instanceof Error ? e.message : String(e) }));
        })
        .finally(() => {
          unsubscribe?.();
          push({ event: "stream.end", data: {} });
          close();
        });
      return response;
    }
    this.dispatchTurnLoop(firstTurnTargets, {
      conversationId, userMessageContent: this.withDocumentBlock(body.body, injection?.documentBlock),
      senderId: body.senderId, allTargets, images: injection?.images,
      ...(externalProfile && { externalProfile }),
      // 触发消息 ID（派发台账首 hop 记账）
      triggerMessageId: userMessage.id,
      // 触发消息序列号（安全词证据锚点 seq 位）
      triggerSequenceNum: userMessage.sequenceNum,
    })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error('发言链调度异常', err instanceof Error ? err : new Error(msg), { conversationId });
        push({ event: "error", data: { message: `发言链调度失败: ${msg}`, otterId: "" } });
      })
      .finally(() => {
        // 清理订阅，防止内存泄漏
        unsubscribe?.();
        // 兜底：如果 subscribe 回调没有关闭流（如无 agent 事件），在此关闭
        setTimeout(() => { push({ event: "stream.end", data: {} }); close(); }, 100);
      });

    return response;
  }

  /** sendMessage 请求体校验（自 sendMessage 拆出控复杂度） */
  private validateSendMessageRequest(body: SendMessageRequestDTO): Response | null {
    if (!body.senderId) {
      return Response.json({ error: "senderId is required" }, { status: 400 });
    }
    if (body.senderId.startsWith('external:') && body.source !== 'external') {
      return Response.json({
        error: 'external sender requires source=external', code: 'external_source_required',
      }, { status: 400 });
    }
    const ids = body.attachmentIds;
    if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id))) {
      return Response.json({ error: "attachmentIds 必须是附件 ID 数组" }, { status: 400 });
    }
    if (typeof body.body !== "string" || (!body.body && !ids?.length)) {
      return Response.json({ error: "body is required" }, { status: 400 });
    }
    return null;
  }

  /** document 提取块追加在正文之后（多模态 ① 注入格式） */
  private withDocumentBlock(body: string, documentBlock?: string): string {
    return documentBlock ? `${body}\n\n${documentBlock}` : body;
  }

  /** POST SSE 流的 broadcaster 订阅 + mentionFeedback 推送（自 sendMessage 拆出） */
  private subscribeBroadcasterForPostStream(
    conversationId: string,
    push: (event: SSEEvent) => void,
    mentionFeedback?: string,
  ): (() => void) | undefined {
    // 发送 @提及解析 feedback 给用户
    if (mentionFeedback) {
      push({ event: 'mention.feedback', data: { feedback: mentionFeedback } });
    }
    if (!this.messageBroadcaster) return undefined;
    // 消息回调链路死面删除——POST SSE 流只订阅事件流
    // （当前请求触发的 agent 事件；其他消息通过 GET SSE 订阅接收，避免重复推送）
    return this.messageBroadcaster.subscribeEvents(
      conversationId,
      (event) => { push(event); },
    );
  }

  /** Turn 级调度循环：派发一批 otter → 等待全部完成 → 聚合 turn → 派发下一轮 */
  private async dispatchTurnLoop(
    targets: string[],
    ctx: { conversationId: string; userMessageContent: string; senderId: string; externalProfile?: 'restricted'; allTargets: Set<string>; images?: Array<{ type: "image"; data: string; mimeType: string }>; triggerMessageId?: string; triggerSequenceNum?: number },
  ): Promise<void> {
    const { conversationId, userMessageContent, senderId, externalProfile, allTargets, images, triggerMessageId, triggerSequenceNum } = ctx;

    // 使用 DispatchChainEngine 执行发言链（事件通过 broadcastEvent 统一推送到订阅者）
    await this.dispatchChainEngine.executeChain({
      conversationId,
      userMessageContent,
      senderId,
      ...(externalProfile && { externalProfile }),
      initialTargets: targets,
      // 触发消息 ID（首 hop 派发记账）
      triggerMessageId,
      // 触发消息恒为 user entry（sendMessage 主入口）——安全词扫描闸放行，
      // seq 透传作证据锚点
      triggerSenderType: "user",
      triggerSequenceNum,
      ...(images && { images }),
      invokeFn: async (params) => {
        for (const id of params.otterId ? [params.otterId] : []) allTargets.add(id);
        return this.agentInvoker.invokeConversation(params);
      },
    });
  }

  /** 未读状态（消息级，基于 last_read_message_seq） */
  async getUnreadState(c: Context): Promise<Response> {
    try {
      const conversationId = param(c, "id");
      const userId = c.req.query("userId") ?? "web-user";
      const state = await this.queryMessage.getUnreadState(conversationId, userId);
      return c.json(state);
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

  /** 标记已读（只前进不后退） */
  async markRead(c: Context): Promise<Response> {
    try {
      const conversationId = param(c, "id");
      const userId = c.req.query("userId") ?? "web-user";
      const body = await safeJsonBody<MarkReadRequestDTO>(c);
      if (typeof body.messageSeq !== "number" || body.messageSeq < 0) {
        return c.json({ error: "messageSeq must be a non-negative number" }, 400);
      }
      const result = await this.manageReadState.markRead(conversationId, userId, body.messageSeq);
      return c.json(result);
    } catch (err) {
      return handleError(c, err, this.logger);
    }
  }

}

function readWebAuthor(c: Context, source: string): string | undefined {
  return source === "web" ? (c.get("identity" as never) as Identity | undefined)?.userId : undefined;
}
