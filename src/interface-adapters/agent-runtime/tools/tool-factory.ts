/* eslint-disable max-lines -- 合并 main 分支 contentType + recruiting createdAfter 后行数增加 */
import type { MemoryContentType } from "@entities/memory/memory-entry";
import type { EdgeType } from "@entities/memory/memory-edge";
import { NIGHT_REVIEW_RANGE_CONTEXT_KEY } from "@entities/memory/consolidation-state";
import { createListArtifactsTool, createUpdateArtifactStatusTool, createArchiveArtifactForReconciliationTool, createFindPrArtifactsTool } from "./artifact-tools";
import { createGetRhiScoreHistoryTool } from "./rhi-score-history-tool";
import { createUploadDeviceFileTool } from "./upload-device-file";
import { createListExecutionMachinesTool } from "./list-execution-machines-tool";
import { createGetHtmlCardContractTool } from "./html-card-contract-tool";
import { createGetMessageTool, createListMessagesTool, createSearchMessagesTool } from "./message-tools";
/** 前后端共享常量，单一真相源在 @contract/api/html-card */
import { CARD_SCHEMA_VERSION } from "@contract/api/html-card";
import { validateSpeakBody, hasCardFences, cardFenceValues, extractPlayableCardSummary, stripToolCallSerializationLeak } from "./tool-helpers";
import { recordTurnPrUrls, verifyTurnPrsOnYield, recordRegisteredPr, factPrUrlHint } from "./speak-pr-remind";
import type { HealingEventRepository } from "@usecases/healing/healing-event-repository";

import { FACT_CONTENT_MAX_LENGTH, FACT_CONTENT_TOO_LONG_MESSAGE, GROUP_ID_REQUIRED_TYPES, GROUP_ID_REQUIRED_MESSAGE_PREFIX } from "@usecases/conversation/manage-key-info";
import type { Logger } from "@usecases/ports/logger";
import type { ActionRunner } from "@usecases/ports/execution-machine";
import type { Matter, MatterMergeTarget } from "@entities/matter/matter";
import type { MatterRepository } from "@usecases/matter/matter-repository";
import { isTimerWait, isWaitDuration, WAIT_SECONDS_MIN, WAIT_SECONDS_MAX, WAIT_SECONDS_MAX_WITH_UNTIL } from "@entities/execution/wait-budget";
import { probeUntil, type WaitProbeTarget } from "./wait-probe";
import { parseHealingParam, persistHealingIssues, SPEAK_HEALING_PARAM_SCHEMA, createManageHealingEventsTool } from "./healing-tools";
import { createHaltOtterTool, createQuerySignalsTool, createResolveSignalTool, createUnhaltOtterTool, parseSignalParam, persistSignalEvents, SPEAK_SIGNAL_PARAM_SCHEMA } from "./signal-tools";
import { createListMattersTool, createTransitionMatterTool, createRegisterMatterTool, createMatterSweepTool } from "./matter-tools";
import { createListPartnerPendingMattersTool } from "./matter-partner-pending-tool";
import { createTrackWorkTool } from "./work-ledger-tools";
import { RegisterMatter, matterShortAnchor, findSameTargetWaiting, sameTargetWaitingNotice } from "@usecases/matter/register-matter";
import { parseMergePresentationTarget } from "@usecases/matter/merge-target";
import { HANDOFF_SYNTHESIZE_PAST_DEFAULT } from "../agent-invoker";
import { createTriageSignalTool, createListRhiSignalsTool } from "./rhi-signal-tools";
import { DomainError } from "@entities/errors";
import { createWorkspaceTools } from "./workspace-tools";
import { createCreateScheduledTaskTool } from "./scheduled-task-tools";
import { createManageScheduledTaskPendingTool } from "./scheduled-task-pending-tools";
import { ManageScheduledTaskPending } from "@usecases/scheduler/manage-scheduled-task-pending";
import type { ScheduledTaskPendingItemRepository } from "@usecases/scheduler/pending-item-repository";
import { getRepoRoot } from "@frameworks/repo-root";
import { isAbsolute, join } from "node:path";
import { runRestartService } from "@frameworks/agent/restart-service-executor";
import { getTraceContext } from "@usecases/ports/trace-context";
import { findKillSegments } from "@frameworks/agent/kill-segment-finder";
import type { ManageScheduledTask } from "@usecases/scheduled-task/manage-scheduled-task";
// 工具契约类型自本文件上移 @usecases/ports/agent-tools（消除 frameworks 反向依赖此文件）
import type { AgentTool, ToolContext, ToolModelPool, ToolResponse } from "@usecases/ports/agent-tools";
import { collectMarkdownCodeNodes } from "@entities/conversation/html-card-markdown";
import { stripHtmlCardFences } from "@entities/conversation/message-body-projection";
import { textResponse, errorResponse } from "@usecases/ports/agent-tools";
// 领域规则下沉到 usecases 层
import { validateAndResolve } from "@usecases/conversation/talking-stone";
import { confirmDispatchesClear } from "@usecases/conversation/dispatch-guard";
import { parseGitHubPrUrl } from "@usecases/conversation/github-pr-identity";
// PR 卡片闸事故 PR 呈递拍板机械闸：双闸判定核心（辅闸 speak 落库前 / 主闸 yield to user 前）
import {
  checkSpeakGate, checkYieldGate, hasDecisionRequestWide, hasPrReference, isPrPresentationRequest,
} from "@usecases/conversation/pr-card-gate";


 
/** + healing/signal 结构化参数统一「先全 parse、全合法才落账」。
 *  任一非法返回 error（调用方原子阻断：不建 entry、不落账）；全合法则各自 fire-and-forget 落账后返回 null。
 *  分两步是为了跨参数原子性：避免「healing 已落账、signal 非法阻断发言」的部分落账。 */
function validateAndPersistSpeakParams(
  params: Record<string, unknown>,
  ctx: ToolContext,
  healingRepo: HealingEventRepository | undefined,
  logger: Logger | undefined,
): string | null {
  const healingParsed = healingRepo ? parseHealingParam(params.healing) : null;
  if (healingParsed?.error) return healingParsed.error;
  const signalParsed = ctx.signalRepo ? parseSignalParam(params.signal) : null;
  if (signalParsed?.error) return signalParsed.error;
  if (healingParsed && healingRepo) persistHealingIssues(healingParsed.issues, ctx, healingRepo, logger);
  if (signalParsed && ctx.signalRepo) persistSignalEvents(signalParsed.signals, ctx, ctx.signalRepo, logger);
  return null;
}

/** PR 卡片闸事故 speak 侧内容校验组合（空 body/卡片外写 + PR 呈递拍板辅闸）——
 *  拆出控 execute 复杂度；返回首个错误文本，null 放行。辅闸判定点在 strip/validate 之后：
 *  非法 body 优先报原错，闸只拦可发言的呈递形态（纯请求措辞表不含「可以合入」——
 *  检视报告常态无卡，收进来误拦非呈递方）。 */
function runSpeakBodyChecks(turnAssistantText: string | undefined, cleanBody: string): string | null {
  /** 空 body + 卡片写在 speak 外的统一校验（后者：assistant 文本不持久化，搭档看不到，拒绝并指导重试） */
  const bodyError = validateSpeakBody(turnAssistantText, cleanBody);
  if (bodyError) return bodyError;
  const prCardGateError = checkSpeakGate(cleanBody, hasCardFences);
  return prCardGateError;
}

/** 受限外部会话的 speak 参数面——只留 body。
 *  Why：healing/signal 是内部协作台账（落库后会在后续全权档轮次被当提醒回注），
 *  活类卡自动登记会写全局产物与记忆索引——两者都越出“本对话边界”。 */
const RESTRICTED_SPEAK_PARAMETERS = {
  type: "object",
  properties: {
    body: { type: "string", description: "发言内容（进展/结论，会即时呈现给外部用户）" },
  },
  required: ["body"],
};

const RESTRICTED_SPEAK_DESCRIPTION = "发言工具——你在当前外部会话里唯一的发言通道：只有 speak(body) 的内容会回给外部用户。限制：只能传 body（healing/signal 参数不可用，传了会被拒）；不支持 ```html-card-play 活类卡（会被拒），普通 Markdown 与 ```html-card 静态卡可以；不得输出或引用任何内部系统信息。说完仍需 yield 交棒。";

/** 受限外部会话的 yield 参数面——只允许交给 user。 */
const RESTRICTED_YIELD_PARAMETERS = {
  type: "object",
  properties: {
    to: { type: "array", items: { type: "string" }, description: "只能是 ['user']（外部会话不能把行动权交给其他海獭）。" },
    reason: { type: "string", description: "一句说明（可选）。" },
  },
  required: ["to"],
};

/** speak 决策卡聚合议程注记（提交前提醒）：本轮含决策卡（otterCard.submit）时查存量等待清单，
 *  附给獭以便在 yield 前合并/追加呈递。best-effort：无卡/非 big/查询失败都返回空串。 */
async function speakDecisionAgendaNote(ctx: ToolContext, cleanBody: string, logger?: Logger): Promise<string> {
  if (!ctx.matterRepo || !cardFenceValues(cleanBody).some(card => card.includes('otterCard.submit'))) return '';
  try {
    return await buildPartnerDecisionAgenda(ctx.matterRepo, '', { forOtterType: ctx.otterType });
  } catch (err) {
    logger?.warn?.(`[speak] 聚合议程失败（不阻断）: ${err instanceof Error ? err.message : String(err)}`);
    return '';
  }
}

function createSpeakTool(ctx: ToolContext, healingRepo?: HealingEventRepository, logger?: Logger): AgentTool {
  /** 受限外部会话标记（invoke 级，来自 session 工厂） */
  const restricted = ctx.externalRestricted === true;
  return {
    name: "speak",
    // 判断标准归位（原设计 L81，在 description 压缩中失传）。
    // 勿再移出：行为触发类引导必须在工具 description（每请求随 tools 参数注入，pi-ai
    // anthropic-messages.js convertTools），references 指针对「要不要用」的决策无效。
    description: restricted ? RESTRICTED_SPEAK_DESCRIPTION : "发言工具——你在聊天室里唯一的发言通道：普通文本输出其他人不可见，只有 speak(body) 的内容会被所有人看到；进展/结论/提问/汇报一律 speak. 纯内容输出不移交行动权，调用后 agent loop 继续，可连续多次 speak（body 按顺序拼接）. TIP: 形态选择（六形态平权，什么场景选什么形态）——短问答/代码片段/简单列表等纯对话用 md 言语直答；方案对比/设计思路/排查结论/结构化数据正文先写 1-2 句结论、html-card 卡片放详情（每条都出卡等于没出卡）；可交互演示/游戏/小工具用 html-card-play 围栏（默认展开运行，自动登记产物）；外部链接/PR 呈递把 URL 裸写独占一段（勿 [label](url)、勿句中夹带——独占一段才自动 unfurl 预览卡；编排者动作）；PR/文档/报告等产物用 create_linked_resource 登记（摘要卡自动混排进时间轴）；技术图解（架构/流程/时序/关系图）用图类卡＝html-card 内联 SVG（importance=\"high\" 默认展开——图的感知动词是「看」，折叠态没意义；绘制规范见 diagram skill）；图片文件类暂无我方发图通道（lightbox 只管消息附件）；形态选对 ≠ 内容讲清——内容纪律仍由 SYSTEM.md 兑住. GOTCHA: speak 不是结束——如果还有授权范围内可执行的下一步，继续做，不要因为已汇报就 yield。先验证结果落在指定交付位置；真需要搭档行动时，正文先说清楚具体要做什么；满足收尾条件后才单独调用 yield；HTML 卡片（```html-card 围栏）必须完整写在 body 内（写在外面系统会拒绝并指导重试），一条消息最多 2 张、单卡体积限制等具体数值以 get_html_card_contract 返回的契约为准；写卡前必调该工具. 议题汇报卡（L2 拍板）用 importance=\"high\" 默认展开——写进 meta 属性（如 ```html-card title=\"议题\" importance=\"high\"），不豁免单消息卡片预算；折叠态摘要行取卡内首个有效文本行（≤120 字符），关键结论放可见文本靠前位置. 呈递 PR 请拍板时必出一张带授权按钮的决策卡（脚本内 otterCard.submit({ summary: '<PR号>合入' })，搭档点按即合法授权源）——这是机械闸校验项，缺卡 speak/yield 会被拒. 搭档回复中的 ```html-card-reply 围栏是卡片回执（内嵌 JSON 可解析）. 系统自愈：遇系统问题（工具故障/检索缺失/格式异常/工具难用等）用 healing 参数上报——数组，每条 {type, severity, description, suggestion}；type 选 tool_failure/missing_context/wrong_tool/format_violation/knowledge_gap/performance/other/tool_use_feedback/runtime_status_mismatch，severity 缺省 low。禁止在 body 文本里写 <healing> 标签——body 原样展示给搭档，不再解析剥离。工具难用报 type=tool_use_feedback，description 以 [tool:工具名] 开头写清痛点与建议；该报的时机：调用失败且自行绕路解决/同一意图连试多个工具/参数语义反直觉/疑似与相邻工具职责重叠. 獭间信号：对派工的事实性异议/卡住升级用 signal 参数上报（objection/blocked，每条 {type, severity, payload}）；禁止在 body 文本写 <signal> 标签——body 原样展示，不再解析剥离；halt 只能大獭经 halt_otter 工具发出。",
    parameters: restricted ? RESTRICTED_SPEAK_PARAMETERS : {
      type: "object",
      properties: {
        body: { type: "string", description: "发言内容（进展/结论，会即时呈现给搭档）" },
        healing: SPEAK_HEALING_PARAM_SCHEMA,
        signal: SPEAK_SIGNAL_PARAM_SCHEMA,
      },
      required: ["body"],
    },
     
    // eslint-disable-next-line complexity -- speak execute 含 params 校验/泄漏剥离/PR 记录多防线
    execute: async (_id: string, params: Record<string, unknown>) => {
      if (!ctx.currentInvokeId) return errorResponse("[错误] 系统错误：当前 invoke ID 未设置，无法发言。");

      const rawBody = params.body as string;
      // 受限外部会话的 speak 参数面收窄——healing/signal 是内部台账，
      // 落库后会在后续全权档轮次被当提醒回注（跳会话污染），外部档机械拒。
      if (restricted) {
        const forbidden = params.healing !== undefined ? "healing" : params.signal !== undefined ? "signal" : null;
        if (forbidden) return errorResponse(`[错误] 受限外部会话不支持 ${forbidden} 参数（不在本对话边界内）。请只用 body 发言。`);
      }
      // + healing 与 signal 均走 speak 独立参数（结构化字段），
      // 不再从 body 文本解析/剥离标签；先全 parse、全合法才落账（跨参数原子性）。
      const paramError = validateAndPersistSpeakParams(params, ctx, healingRepo, logger);
      if (paramError) return errorResponse(paramError);
      // 剥离 body 末尾混入的工具调用序列化泄漏（模型在
      // 「speak 后紧跟 yield」时把第二个调用写进本参数）。剥离而非拒绝——正文已完整，
      // 截断保留正文即可正常落账，避免模型重试死循环。
      const { body: cleanBody, leaked } = stripToolCallSerializationLeak(rawBody);
      if (leaked) logger?.warn?.(`[speak] 工具调用序列化泄漏已剥离（invoke=${ctx.currentInvokeId}）`);
      // 受限外部会话禁活类卡——
      // ①它会被 autoRegisterPlayableCards 自动登记进全局产物库并写记忆索引（绕过 send-entry 的外部判断）；
      // ②它会在搭档的网页端自动运行（外部可控 JS）。拒而非静默丢弃，避免模型误以为已发。
      if (restricted && /```html-card-play/i.test(cleanBody)) {
        return errorResponse("[错误] 受限外部会话不支持 ```html-card-play 活类卡。请改为纯文本或普通 ```html-card 静态卡（无法使用就不写卡）。");
      }

      // PR 卡片闸事故：空 body/卡片外写 + PR 呈递拍板辅闸（单条命中 [PR 引用 + 纯请求措辞] 且无卡 → 拒落库指导补卡）
      const bodyError = runSpeakBodyChecks(ctx.getTurnAssistantText?.(), cleanBody);
      if (bodyError) return errorResponse(bodyError);

      try {
        // 彻底切换：唯一路径——speak entry（entries 表，獭气泡唯一来源）。
        // 旧 speak message（messages 表）路径已删除。
        const speakEntry = await ctx.client.conversation.entry.createSpeakEntry({
          conversationId: ctx.conversationId,
          invokeId: ctx.currentInvokeId,
          otterId: ctx.otterId,
          body: cleanBody,
          // 含 html-card 的条目写入 schemaVersion（保留字段）
          ...(hasCardFences(cleanBody) ? { metadata: { cardSchemaVersion: CARD_SCHEMA_VERSION } } : {}),
        });
        // 已发言标记（validateMessageHasContent 短路「已发言」判定；yield 后重置）。
        // 复用 lastSpeakMessageId 字段存 entry id。
        ctx.lastSpeakMessageId = speakEntry.id;

        // PR 卡片闸事故：本回合 speak body 累计（yield 主闸判定面）。fail-open：装配未注入字段时
        // 静默跳过（宁漏勿误——闸失效不能反过来阻断发言）。
        if (ctx.speakBodiesThisTurn) ctx.speakBodiesThisTurn.push(cleanBody);

        // 活类产物登记挂钩：宪法「产物=主体×时刻×形态」——活类卡是产物就该进
        // 时间轴混排体系（已铺好）。best-effort：登记失败不阻断发言（卡片本身已落库，
        // 只是少一张摘要卡）；title 取围栏 title 属性，content 提供可检索摘要
        await (restricted ? Promise.resolve() : autoRegisterPlayableCards(ctx, cleanBody, speakEntry.id)).catch((err) =>
          logger?.warn?.(`playable-card register failed: ${err instanceof Error ? err.message : String(err)}`),
        );

        // PR 呈递三件套守卫（回合记录侧）：记录本回合出现的 PR URL（强=独占段
        // unfurl 口径 / 弱=句中形态），yield 边界统一复核台账——speak 时刻登记
        // 必然尚未发生（正确顺序 speak→登记→yield），此处提醒必误报，故只记录。
        // best-effort：提取失败不阻断发言。
        try {
          recordTurnPrUrls(ctx, cleanBody);
        } catch (err) {
          logger?.warn?.(`[speak] pr-remind 记录失败（不阻断）: ${err instanceof Error ? err.message : String(err)}`);
        }

        // 聚合呈递提前点（提交前提醒，三修检视严重 1）：本轮含决策卡时在 speak 回执
        // 附存量等待清单——獭在 yield 之前还有机会并入卡内或追加存量事项卡。
        const agendaNote = await speakDecisionAgendaNote(ctx, cleanBody, logger);

        return {
          ...textResponse(`[系统控制信号] 已记录发言，继续工作。${agendaNote}`),
          terminate: false,
          /** agent-invoker 检测此标记并发射 entry.start/entry.speak SSE（真实 entryId）。
           * 契约收口：sequenceNum/createdAt 必带——已读游标与排序的数据源，
           *  禁发射点手拼缺失 */
          details: { __speakIntermediate: true, body: cleanBody, entryId: speakEntry.id, entryType: speakEntry.entryType, sequenceNum: speakEntry.sequenceNum, createdAt: speakEntry.createdAt },
        };
      } catch (err) {
        return errorResponse(`[错误] 发言落库失败：${err instanceof Error ? err.message : String(err)}。请重试。`);
      }
    },
  };
}

/** 活类卡自动产物登记。宪法「产物=主体×时刻×形态」——活类卡
 * （html-card-play 围栏）是产物，自动登记为 fact 类 linked_resource，进时间轴
 *  混排体系（不登记则「现场有这东西但链上查无此人」）。content 放可检索摘要（title +
 *  围栏内文本片段），url 留空（活类本体在消息原文里，get_message 可回看）。
 * markdown 解析口径（remark parse mdast 遍历，与前端 collectCodeNodes 同构）
 *  取代手写正则——正则与解析器对四反引号/嵌套围栏形态会分裂（漏登/假登记） */
async function autoRegisterPlayableCards(ctx: ToolContext, body: string, entryId: string): Promise<void> {
  if (!body.includes("html-card-play")) return;
  const { remark } = await import("remark");
  const remarkParse = (await import("remark-parse")).default;
  const tree = remark().use(remarkParse).parse(body);
  type MdNode = { type?: string; lang?: string | null; meta?: string | null; value?: string; children?: MdNode[] };
  const playCards: { meta: string | null; value: string }[] = [];
  const visit = (node: MdNode) => {
    if (node.type === "code" && node.lang === "html-card-play") {
      playCards.push({ meta: node.meta ?? null, value: node.value ?? "" });
    }
    if (node.children) for (const child of node.children) visit(child);
  };
  visit(tree as MdNode);
  for (const card of playCards) {
    const title = parseCardMetaTitle(card.meta) ?? "未命名活类卡";
    // 摘要：去标签后的文本前 180 字（fact content ≤500 字限制内）。
    // 补丁：extractPlayableCardSummary 先剥 script/style 整块再删标签——
    // 游戏卡九成内容是 script 源码，旧正则会把 "(function(){ var S = …" 漏进摘要（乱码卡实证）
    const textContent = extractPlayableCardSummary(card.value);
    await ctx.client.resource.link({
      conversationId: ctx.conversationId,
      resourceType: "fact",
      title: `🎮 ${title}`,
      content: `活类产物（html-card-play，entry ${entryId}）：${textContent || "（无可提取文本）"}`,
      category: "playable-card",
      linkedBy: ctx.otterId,
    });
  }
}

/** 围栏 meta 里的 title="..."（与服务端 speak 校验的 title 必填同口径，遇到首个引号截断） */
function parseCardMetaTitle(meta: string | null | undefined): string | null {
  if (!meta) return null;
  const m = /(?:^|\s)title="([^"]*)"/.exec(meta);
  return m && m[1] ? m[1] : null;
}

/** mode 参数校验：interrupt 标急打断强制带理由——理由是接收獭判断如何处置的唯一依据。 */
function validateYieldMode(params: Record<string, unknown>): string | null {
  const { mode, reason, to } = params;
  if (mode !== undefined && mode !== "queue" && mode !== "interrupt") {
    return "[错误] mode 仅支持 queue（默认，排队消化）或 interrupt（标急打断）。";
  }
  if (mode === "interrupt" && (typeof reason !== "string" || !reason.trim())) {
    return "[错误] mode=interrupt（标急打断）必须填 reason 说明打断理由——打断会插进对方正在做的事，理由是接收獭判断如何处置的唯一依据。";
  }
  if (mode === "interrupt" && Array.isArray(to) && to.length > 0 && (to as unknown[]).every(t => t === "user")) {
    return "[错误] mode=interrupt 只对獭间交棒有意义（搭档的消息路径由搭档自己选择打断/排队）；纯 user 交棒请去掉 mode。";
  }
  return null;
}

function invalidYieldReply(params: Record<string, unknown>, restricted: boolean): boolean {
  const { to, assignmentRole, expects_partner_decision: decision, replyToYield } = params;
  return replyToYield !== undefined && (restricted || typeof replyToYield !== "string" || !replyToYield.trim() ||
    !Array.isArray(to) || to.length !== 1 || to[0] === "user" || assignmentRole !== undefined || decision !== undefined || params.mode !== undefined);
}

function legacyYieldParamError(params: Record<string, unknown>): string | null {
  if (params.outcome !== undefined) return "[错误] yield 只指定收件人：outcome 参数已移除，交回搭档用 {to: ['user']}；要搭档动手时用 expects_partner_decision 打 L2 标。";
  if (params.assignmentRole !== undefined && params.assignmentRole !== "reviewer") return "[错误] assignmentRole 目前仅支持 reviewer（独立检视派工）。";
  return null;
}

/** （改造）：yield 成功后记账派工——行动权首次/再次交给目标獭。
 *  markDispatched 只刷 created 状态行：首次派工时间戳不被后续多轮交棒刷新。 */
export function validateYieldParams(params: Record<string, unknown>, restricted: boolean): ToolResponse | null {
  if (params.terminate !== undefined && (restricted || typeof params.terminate !== "boolean")) {
    return errorResponse("[错误] terminate 只接受布尔值，受限档不可指定。");
  }
  const { to, assignmentRole, expects_partner_decision: decision, reason } = params;
  if (invalidYieldReply(params, restricted)) {
    return errorResponse("[错误] 回复工作须填写 replyToYield 工作号，只交给原派工方，不附派工或拍板参数。");
  }
  if (!Array.isArray(to) || to.some(name => typeof name !== "string" || !name.trim())) {
    // to 缺失/畸形同属截断症状面（首键不是 to 时整个 to 丢失），同样附引导+实收回显
    return errorResponse(`[错误] to 必须是参与者名称数组。${buildYieldTransmissionLossHint(Object.keys(params))}`);
  }
  const modeError = validateYieldMode(params);
  if (modeError) return errorResponse(modeError);
  const legacyError = legacyYieldParamError(params);
  if (legacyError) return errorResponse(legacyError);
  if (restricted) {
    const error = restrictedYieldParamError(params, to);
    return error ? errorResponse(error) : null;
  }
  const routeError = validateFullYieldRoute({
    to, assignmentRole, decision, reason, receivedKeys: Object.keys(params),
  });
  return routeError ? errorResponse(routeError) : null;
}

// 路由参数只表达谁继续行动，不替模型判断任务是否确已交付。
/**
 * 参数传输丢失引导（2026-12-09 实证，现场见当日特性文档）：kimi 流式间歇性只交付
 * function_call 参数的首个键（落地为合法 JSON，如 {to:["user"]}，无解析错误标记），
 * outcome/reason 静默丢失。模型收到校验拒绝时无法区分「没传」与「传了但丢了」——
 * 报错点持有实收参数（可观测事实），回显实收键让模型与自己的意图客观对账，不靠自述；
 * 判别成立后的唯一有效恢复是完整重写或 restart_otter 熔断（原样重试对同形调用近乎
 * 确定性复现截断，现场 8-13 连发）。
 */
function buildYieldTransmissionLossHint(receivedKeys: string[]): string {
  const keys = receivedKeys.length ? receivedKeys.join("/") : "（空）";
  return `（本次实收参数键：${keys}——若你还传了其他参数，说明参数在传输中丢失：已知间歇故障，原样重试大概率仍丢失，请完整重写整个 yield 调用；连续 2 次仍失败请立即 restart_otter 熔断重启，不要继续空转重试）`;
}
export function validateFullYieldRoute({ to, assignmentRole, decision, reason, receivedKeys }: {
  to: string[]; assignmentRole: unknown; decision: unknown; reason: unknown;
  /** 报错点实收参数键（回显对账用）——调用方传 Object.keys(params) */
  receivedKeys: string[];
}): string | null {
  const hint = buildYieldTransmissionLossHint(receivedKeys);
  if (decision !== undefined && typeof decision !== "boolean") return "[错误] expects_partner_decision 必须是布尔值。";
  if (reason !== undefined && typeof reason !== "string") return "[错误] reason 必须是字符串。";
  if (assignmentRole !== undefined && !to.some(id => id !== "user")) {
    return `[错误] assignmentRole 只用于獭间派工，交回搭档时不带派工角色。${hint}`;
  }
  if (to.includes("user")) return null; // 交回搭档：reason 仅建议，不再强制
  return to.length && decision !== true ? null
    : `[错误] 獭间交棒须给实际收件人；L2 拍板必须有 user 目标。${hint}`;
}

/** 检视者完成交棒即自动计一轮；角色来自当前 invoke，工作来自链级 trace。 */
async function recordCompletedReviewRoundOnYield(
  ctx: ToolContext,
  invokeMetadata: Record<string, unknown> | null | undefined,
  resolvedIds: string[],
): Promise<void> {
  if (invokeMetadata?.assignmentRole !== "reviewer") return;
  if (resolvedIds.every(id => id === ctx.otterId)) return; // self-yield 是续跑，不是完成的检视轮次
  const traceId = getTraceContext().traceId;
  if (!traceId || !ctx.currentInvokeId || !ctx.workLedgerBinder) return;
  await ctx.workLedgerBinder.recordCompletedReviewRound({
    traceId,
    reviewerOtterId: ctx.otterId,
    invokeId: ctx.currentInvokeId,
  });
}

async function updateDispatchLedgerOnYield(ctx: ToolContext, resolvedIds: string[]): Promise<void> {
  for (const id of resolvedIds) {
    if (id === "user") continue; // 派工台账只记獭；交回搭档不是派工
    await ctx.client.dispatch.markDispatched({
      otterId: id,
      conversationId: ctx.conversationId,
    });
  }
}

/** 彻底切换：消息非空校验——有 speak entry 即视为有内容（lastSpeakMessageId = entry id） */
function validateMessageHasContent(ctx: ToolContext): string | null {
  if (!ctx.currentInvokeId) return "[错误] 系统错误：当前 invoke ID 未设置，无法交棒。";
  if (ctx.lastSpeakMessageId) return null;
  if (ctx.getTurnAssistantText?.().trim()) {
    return "[错误] 你刚才输出的是普通文本草稿，只有你自己能看到，搭档和其他海獭看不到。请把结论通过 speak(body) 工具正式重发，再调用 yield 交棒。";
  }
  // 跨世重启/自动重试后模型常把「历史里说过」误当本轮已发言，直接 yield 被拒后
  // 又去排查工具而非补一句 speak——此处把语义戳破：计数按 invoke 归零，补 speak 即可，勿排查。
  return "[错误] 本轮 invoke 尚未落账 speak，拒绝交棒。speak 计数在每次 invoke（含服务重启/自动重试）都会归零——即使你记得刚才说过，也请在本轮再调用一次 speak(body) 输出结论，然后立刻再 yield；不要排查工具、不要重复空 yield。";
}

 
/**
 * 准入路径 1——L2 显式拍板项的 yield to user 打标即登记。
 * 不打标不登记（防泛滥=机械）；默认通过模式不打标（默认通过不登记，硬边界）。
 * matterRepo 未注入（旧装配）时静默跳过——登记是增强不是 yield 前置条件。
 * 返回附在交棒回执后的待办注记（空串 = 无登记）。
 */
async function resolveYieldMergeTarget(
  ctx: ToolContext,
  sourceRef: string,
): Promise<MatterMergeTarget | null> {
  const body = ctx.speakBodiesThisTurn?.at(-1);
  if (!body || !ctx.matterRepo) return null;
  const evidence = await ctx.matterRepo.findEntryEvidence(sourceRef);
  if (!evidence || evidence.conversationId !== ctx.conversationId
    || evidence.entryType !== 'speak' || evidence.body !== body) return null;
  // Why: URL 与固定字面量提交来自同一条原始 speak，只提供自动绑定的词法提示。
  const target = parseMergePresentationTarget(body);
  return target ? { ...target, sourceRef } : null;
}

function hasUnboundMergeCard(ctx: ToolContext): boolean {
  const body = ctx.speakBodiesThisTurn?.at(-1) ?? '';
  return cardFenceValues(body).some(card => card.includes('otterCard.submit') && card.includes('合入'));
}

/** 聚合决策议程（拆出控复杂度，导出供行为单测）：登记成功后查跨对话全量等待搭档清单（排除刚登记的这件），
 *  生成附给獭的注记——引导獭把存量决策点与本呈请一并呈上（决策卡可多按钮逐条决策）。
 *  查询失败不阻断登记（best-effort 注记）。上限 10 件防回执爆炸，超出部分指向 list_partner_pending_matters。 */
export async function buildPartnerDecisionAgenda(
  repo: MatterRepository,
  justRegisteredId: string,
  opts: { forOtterType?: string } = {},
): Promise<string> {
  // 仅 big 型生成：跨对话 payload/议程属决策证据，small 型不在名单（与 list_partner_pending_matters
  // 同口径——yield 回执泄跨对话议程给 small 即绕过权限，三修检视严重 3）。
  if (opts.forOtterType === 'small') return '';
  try {
    const waiting = (await repo.findWaitingOnPartner()).filter(m => m.id !== justRegisteredId);
    if (waiting.length === 0) return '';
    const now = Date.now();
    const shown = waiting.slice(0, 10);
    const lines = shown.map(m => {
      const since = m.waitingSince ?? m.createdAt;
      const days = Math.max(0, Math.floor((now - new Date(since).getTime()) / 86_400_000));
      return `- ${matterShortAnchor(m.id)}「${m.title}」(${m.state}${m.mergeTarget ? ` · PR #${m.mergeTarget.number}` : ''} · 已等 ${days} 天)`;
    });
    const overflow = waiting.length > shown.length
      ? `\n…另有 ${waiting.length - shown.length} 件，溢出部分查 list_partner_pending_matters 全量（big 型）。`
      : '';
    return `\n[聚合呈递] 除本次呈请外，当前还有 ${waiting.length} 件事项等你（跨对话）：\n${lines.join('\n')}${overflow}\n`
      + `建议在 yield 提交前把以上事项并入本次决策卡（多事项多按钮），或紧接追加一张存量事项卡——一次带到搭档面前处理完，不要分次打扰。`;
  } catch {
    return '';
  }
}

/** 登记回执的提醒与聚合议程（与登记写入分离 try——查询失败降级注记，不误报「未入台账」，
 *  误导重试会制造同一决定的重复件；提醒排除新件自身，议程仅 big 型）。 */
async function buildRegistrationExtras(
  ctx: ToolContext,
  matter: Matter,
  mergeTarget: MatterMergeTarget | null,
): Promise<{ notice: string; agenda: string }> {
  try {
    const notice = mergeTarget
      ? sameTargetWaitingNotice((await findSameTargetWaiting(ctx.matterRepo!, mergeTarget)).filter(m => m.id !== matter.id))
      : '';
    const agenda = await buildPartnerDecisionAgenda(ctx.matterRepo!, matter.id, { forOtterType: ctx.otterType });
    return { notice, agenda };
  } catch (queryErr) {
    return {
      notice: `\n[提醒] 同 PR 等待事项核对查询失败（不影响登记）：${queryErr instanceof Error ? queryErr.message : String(queryErr)}。可用 list_matters 自查。`,
      agenda: '',
    };
  }
}

async function registerMatterOnTaggedYield(
  ctx: ToolContext,
  params: Record<string, unknown>,
  resolvedIds: string[],
  yieldEntryId: string,
  sourceRef: string,
): Promise<string> {
  if (params.expects_partner_decision !== true || !resolvedIds.includes('user') || !ctx.matterRepo) {
    return '';
  }
  try {
    const register = new RegisterMatter(ctx.matterRepo);
    // reason 已放宽为可选：缺省时用固定兜底文案登记，不能让 trim 抛错把登记吞掉
    const rawReason = typeof params.reason === "string" ? params.reason.trim() : "";
    const reason = rawReason || "待搭档裁决（本轮 yield 未填 reason，详见本轮发言）";
    const mergeTarget = await resolveYieldMergeTarget(ctx, sourceRef).catch(() => null);
    const matter = await register.execute({
      ...(mergeTarget ? { mergeTarget } : {}),
      conversationId: ctx.conversationId,
      title: reason.slice(0, 200),
      originMessageId: yieldEntryId,
      ownerOtterId: ctx.otterId,
      level: 'L2',
      initialState: 'WAITING_PARTNER',
      waitingOn: 'partner',
      waitingFor: reason,
      // 简报内容单源：payload 存 reason 全文——板上详情/ P2 简报卡渲染的数据源
      payload: JSON.stringify({ brief: reason }),
    });
    const binding = mergeTarget
      ? ` merge_target=已绑定（PR #${mergeTarget.number}）。`
      : hasUnboundMergeCard(ctx)
        ? ' merge_target=未绑定；搭档提交后，人工核对回执确为搭档亲手提交，再用 get_message 取 html-card-reply 回执条目 ID，由 owner/搭档调用 transition_matter 的同态 merge_target 补证，source_ref 填该回执条目 ID；系统只校验引用一致性，点击真伪归人工核验，sweep 会继续点名未绑定。'
        : '';
    // 同 PR 等待软闸：附知情提醒（不拦截）——多角色多决策点是合法场景，是否重复呈报由獭在完整信息下判断
    // 提醒/议程查询与登记分离（三修检视严重 4）：查询失败只降级注记，不误报「未入台账」。
    const { notice, agenda } = await buildRegistrationExtras(ctx, matter, mergeTarget);
    return `\n[待办] 已登记 ${matterShortAnchor(matter.id)}（state=WAITING_PARTNER，板上待你裁决）。${binding}${notice}${agenda}`;
  } catch (err) {
    // 登记失败不阻断交棒——台账是审计面不是交棒前置条件（与 halt 落账同模式）。
    // 文案必须写清「本次拍板未入台账」——含糊的「登记失败」会让獭以为已登而不再处置。
    const detail = err instanceof Error ? err.message : String(err);
    return `\n[待办] 登记失败（不阻断交棒，但本次拍板未入台账——该决定不会出现在等待清单）：${detail}`;
  }
}


/** SSE entry.yield 发射（前端时间线 yield 条目依赖此事件；拆出控 createYieldTool 行数） */
async function emitYieldEvent(
  ctx: ToolContext,
  yieldResult: { yieldEntry: { id: string }; invokeEndEntry?: { id: string } },
  resolvedIds: string[],
): Promise<void> {
  const yieldOtter = await ctx.client.otter.getById(ctx.otterId).catch(() => null);
  ctx.emitEvent?.({
    event: "entry.yield",
    data: {
      entryId: yieldResult.yieldEntry.id,
      invokeId: ctx.currentInvokeId!,
      otterId: ctx.otterId,
      otterName: yieldOtter?.name ?? ctx.otterId,
      // 实体在手直透出生色（大獭 color=null，前端 type 判定品牌棕）
      otterType: yieldOtter?.type,
      otterColor: yieldOtter?.color ?? null,
      yieldTargets: resolvedIds,
      ...(yieldResult.invokeEndEntry && { invokeEndEntryId: yieldResult.invokeEndEntry.id }),
    },
  });
}

type PresentedPrTargets = Map<number, string | undefined>;

function bindPresentedPr(targets: PresentedPrTargets, prNumber: number, repo?: string): void {
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) throw new Error("PR 编号不明确，请提供完整 GitHub PR 链接。");
  const existing = targets.get(prNumber);
  if (existing && repo && existing !== repo) {
    throw new Error(`PR #${prNumber} 目标仓不明确（${existing}、${repo}），请单独用完整链接指明本次呈递对象。`);
  }
  targets.set(prNumber, existing ?? repo);
}

function collectExplicitPrTargets(text: string, targets: PresentedPrTargets): void {
  for (const match of text.matchAll(/https?:\/\/github\.com[^\s<>()[\]{}"',，。；]+/gi)) {
    if (!/\/pull\//i.test(match[0])) continue;
    // 只剥正文句末标点，完整 URL 仍必须通过严格的身份解析。
    const identity = parseGitHubPrUrl(match[0].replace(/[.!;:！？；：]+$/u, ""));
    if (!identity) throw new Error("无法解析 GitHub PR 链接，请提供完整 https://github.com/owner/repo/pull/编号 链接。");
    bindPresentedPr(targets, identity.prNumber, `${identity.owner}/${identity.repo}`);
  }
  for (const match of text.matchAll(/\bPR\s*#(\d{3,})/gi)) bindPresentedPr(targets, Number(match[1]));
}

/** 只有「交给搭档 + PR 引用 + 请求决策」才查闭环；獭间回传、普通答疑与已合入通报不受影响。 */
async function presentedPrTargets(ctx: ToolContext, params: Record<string, unknown>): Promise<PresentedPrTargets> {
  const targets: PresentedPrTargets = new Map();
  if (!(params.to as string[]).includes("user")) return targets;
  const texts = [...(ctx.speakBodiesThisTurn ?? []), String(params.reason ?? "")];
  if (!hasDecisionRequestWide(texts.join("\n"))) return targets;
  // 呈递对象优先从完整链接 / PR 加编号确定；只在两者均无时读纯编号，免把 issue 引用也送审。
  for (const text of texts) collectExplicitPrTargets(text, targets);
  if (targets.size === 0) {
    for (const text of texts.filter(hasPrReference)) {
      for (const match of text.matchAll(/#(\d{3,})/g)) bindPresentedPr(targets, Number(match[1]));
    }
  }
  await bindRegisteredPrTargets(ctx, targets);
  return targets; // 零登记的裸号保留默认本仓行为。
}

/** 只为未指定仓的编号查登记，完整链接不受历史同号登记干扰。 */
async function bindRegisteredPrTargets(ctx: ToolContext, targets: PresentedPrTargets): Promise<void> {
  const unqualified = new Set([...targets].filter(([, repo]) => !repo).map(([number]) => number));
  if (unqualified.size === 0) return;
  const registered = await ctx.client.resource.list(ctx.conversationId, { resourceType: "pr" });
  for (const { url } of registered) {
    const identity = url ? parseGitHubPrUrl(url) : null;
    if (identity && unqualified.has(identity.prNumber)) {
      bindPresentedPr(targets, identity.prNumber, `${identity.owner}/${identity.repo}`);
    }
  }
}

/** 交棒闭环机械校验：有决策卡只证明「呈递形态齐」，不证明当前 head 已被独立复核。 */
async function runYieldReviewClosureGate(ctx: ToolContext, params: Record<string, unknown>): Promise<string | null> {
  let targets: PresentedPrTargets;
  try {
    targets = await presentedPrTargets(ctx, params);
  } catch (err) {
    return `[错误] 不能确定呈递的 PR（fail-closed）：${err instanceof Error ? err.message : String(err)}`;
  }
  const checker = ctx.reviewClosureChecker ?? (async (prNumber: number, repo?: string) => {
    const result = await checkPresentationClosureOnPr(prNumber, repo);
    return result.terminal?.content[0]?.text ?? null;
  });
  for (const [prNumber, repo] of targets) {
    try {
      const error = await checker(prNumber, repo);
      if (error) return error;
    } catch (err) {
      return `[错误] PR #${prNumber}${repo ? `（${repo}）` : ""} 的独立检视闭环查询失败，按 fail-closed 拒绝呈递：${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return null;
}

/** 同回合累计而非只看末条，獭间检视回传仍不走拍板闸。
 *  PR + 请求拍板必须带 L2 标（受限/夜审档没有该参数，跳过）——恢复单一 to 参数后，
 *  「等你拍板」的可见性只由 matter 承载，不强制 L2 会让呈递退化成列表绿点。 */
function runYieldPrCardGate(ctx: ToolContext, params: Record<string, unknown>, legacyUserReturn: boolean): string | null {
  if (!(params.to as string[]).includes("user")) return null;
  const speaks = ctx.speakBodiesThisTurn ?? [];
  const reason = params.reason as string | undefined;
  const error = checkYieldGate(speaks, reason, cardFenceValues);
  if (error) return error;
  if (legacyUserReturn) return null;
  if (!isPrPresentationRequest(speaks, reason)) return null;
  if (params.expects_partner_decision !== true) {
    return "[错误] 呈 PR 请搭档拍板必须打 L2 标：加 expects_partner_decision: true（系统自动登记待办，让「等你拍板」在列表可见），并确保决策卡与残留披露齐全。";
  }
  return null;
}

/** yield 成功路径的后置动作（检视轮次记账/派工台账/L2 matter 登记/重置发言标记）——
 *  拆出控 createYieldTool 行数；返回附在交棒回执后的待办注记（空串 = 无登记）。 */
async function finalizeYieldSideEffects(
  ctx: ToolContext,
  params: Record<string, unknown>,
  resolvedIds: string[],
  yieldResult: { invoke?: { metadata?: Record<string, unknown> | null }; yieldEntry: { id: string } },
  sourceRef: string,
): Promise<string> {
  await recordCompletedReviewRoundOnYield(ctx, yieldResult.invoke?.metadata, resolvedIds);
  // （改造）：yield 成功后记账派工——
  // markDispatched 只刷 created 状态行（首次派工时间戳不被后续多轮交棒刷新）
  await updateDispatchLedgerOnYield(ctx, resolvedIds);
  // L2 显式拍板项打标自动登记 matter（准入路径 1）
  return registerMatterOnTaggedYield(ctx, params, resolvedIds, yieldResult.yieldEntry.id, sourceRef);
}

function shouldClearCommittedDispatch(ctx: ToolContext, params: Record<string, unknown>, result: Awaited<ReturnType<ToolContext["client"]["conversation"]["entry"]["createYieldEntry"]>>, origin: { invokeId: string; conversationId: string }): boolean {
  return !params.replyToYield && result.roomHandover === false && result.invoke.id === origin.invokeId &&
    ctx.currentInvokeId === origin.invokeId && ctx.conversationId === origin.conversationId;
}

/** A committed yield cannot be retried just because a projection or auxiliary write failed. */
async function publishYieldPresentation(
  ctx: ToolContext,
  params: Record<string, unknown>,
  targets: string[],
  result: Awaited<ReturnType<ToolContext["client"]["conversation"]["entry"]["createYieldEntry"]>>,
  origin: Pick<ToolContext, "conversationId" | "emitEvent" | "onYieldCommitted"> & { invokeId: string; speakEntryId: string; logger?: Logger },
): Promise<string> {
  // 池命中新轮会复用同一张 Map，迟到回执不能动新轮的票；清票也不能等附属动作。
  if (shouldClearCommittedDispatch(ctx, params, result, origin)) {
    confirmDispatchesClear(ctx, result.yieldEntry.yieldTargets);
  }
  const report = (error: unknown) => origin.logger?.warn("[yield] committed; auxiliary action failed", { yieldEntryId: result.yieldEntry.id, error: String(error) });
  if (ctx.currentInvokeId === origin.invokeId && ctx.lastSpeakMessageId === origin.speakEntryId) ctx.lastSpeakMessageId = undefined;
  try { origin.onYieldCommitted?.(result.yieldEntry.id, origin.speakEntryId); } catch (err) { report(err); }
  const committedCtx = { ...ctx, currentInvokeId: origin.invokeId, conversationId: origin.conversationId, emitEvent: origin.emitEvent };
  const note = ctx.externalRestricted || params.replyToYield ? "" : await finalizeYieldSideEffects(committedCtx, params, targets, result, origin.speakEntryId).catch(report);
  await emitYieldEvent(committedCtx, result, targets).catch(report);
  return note ?? "";
}

/** PR 呈递三件套守卫（yield 复核拆出，控 execute 行数）：拒绝顶回返回 reject；
 *  零进展放行返回 graceNote（调用方附在交棒回执留声，不静默吞掉仍存缺口）。
 *  复核失败不阻断交棒（best-effort）。 */
async function runYieldPrRemindGate(
  ctx: ToolContext,
  logger?: Logger,
): Promise<{ reject?: string; graceNote?: string }> {
  try {
    const verdict = await verifyTurnPrsOnYield(ctx);
    if (!verdict.pass) return { reject: verdict.remind };
    return { graceNote: verdict.remind };
  } catch (err) {
    logger?.warn?.(`[yield] pr-remind 复核失败（不阻断交棒）: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
}

/** 受限外部会话的 yield 参数面校验——只允许交回 user，禁内部编排参数。
 *  拆出保持 createYieldTool 行数（与 speak 侧同理：台账写入面不得越出本对话边界）。 */
function restrictedYieldParamError(params: Record<string, unknown>, recipients: string[]): string | null {
  const forbidden = ["expects_partner_decision", "assignmentRole", "outcome"].find(key => params[key] !== undefined);
  if (forbidden) return `[错误] 受限外部会话不支持 ${forbidden} 参数（不在本对话边界内）。`;
  if (recipients.length === 0 || recipients.some(name => name !== "user")) return `[错误] 受限外部会话只能 yield 给 'user'，不能把行动权交给其他海獭。${buildYieldTransmissionLossHint(Object.keys(params))}`;
  return null;
}

/** 普通档 yield 参数面（受限档走 RESTRICTED_YIELD_PARAMETERS）——拆出模块级保持函数行数预算。 */
const FULL_YIELD_PARAMETERS = {
  type: "object",
  properties: {
    to: {
      type: "array",
      items: { type: "string" },
      description: "实际接棒的参与者名字或 'user'；每一轮收尾都必须写明对象。子任务交回召唤者，检视按流程回传；给自己是实际排队续跑，不是收尾。",
    },
    reason: {
      type: "string",
      description: "给 user 接棒时建议填写：交给搭档的是什么（不会作为用户气泡展示，需在 speak 正文说清）。mode=interrupt 时必填：作为打断理由注入接收獭上下文。",
    },
    mode: {
      type: "string", enum: ["queue", "interrupt"],
      description: "目标獭忙碌时的投递方式：queue（默认）= 排进对方任务队列，跑完当前任务自动消化；interrupt = 标急打断，立即插话（必须同时填 reason 说明打断理由——理由是接收獭判断如何处置的唯一依据，慎用）。目标空闲时两者等价（直接开工）。",
    },
    assignmentRole: {
      type: "string", enum: ["reviewer"],
      description: "本次派工角色；派给独立检视者时传 reviewer。角色随本次 yield 传递，完成交回后系统自动累计检视轮次，无需额外上报。",
    },
    terminate: { type: "boolean", description: "默认 false，仅路由。确定本次调用没有后续工作时，可单独调用 yield 并设 true 请求结束。不要与其他工具并行调用。" },
    replyToYield: { type: "string", description: "按本次派工指引：支持关联回执时填原派工的交棒 ID，只交给原派工者；指引为普通回报时不填。" },
    expects_partner_decision: {
      type: "boolean",
      description: "（仅 to 包含 'user' 时有意义）true = 本交棒是 L2 显式拍板项（必须等搭档显式动作，不是默认通过模式）——系统自动登记 matter 到本对话待办板（state=WAITING_PARTNER，owner=你），板上钉住不被消息流顶走。R8 默认通过模式（『我推荐 X，今天内无异议就开工』）与待办互斥：携带默认通过语义的 yield 不打标、不登记。",
    },
  },
  required: ["to"],
};

const ROUTED_YIELD_PARAMETERS = {
  ...FULL_YIELD_PARAMETERS,
  properties: {
    ...FULL_YIELD_PARAMETERS.properties,
    to: { ...FULL_YIELD_PARAMETERS.properties.to, minItems: 1, description: "实际接棒的参与者名字或 'user'。子任务交回召唤者，检视按流程回传；真需搭档答复或审批时用 expects_partner_decision 打 L2 标。" },
  },
};

async function validateYieldExecution(ctx: ToolContext, params: Record<string, unknown>, legacyUserReturn: boolean, logger?: Logger): Promise<{ error?: ToolResponse; prRemind: { reject?: string; graceNote?: string } }> {
  const msgError = validateMessageHasContent(ctx);
  if (msgError) return { error: errorResponse(msgError), prRemind: {} };
  const paramsError = validateYieldParams(params, legacyUserReturn);
  if (paramsError) return { error: paramsError, prRemind: {} };
  const prCardGateError = runYieldPrCardGate(ctx, params, legacyUserReturn);
  if (prCardGateError) return { error: errorResponse(prCardGateError), prRemind: {} };
  const reviewClosureError = await runYieldReviewClosureGate(ctx, params);
  if (reviewClosureError) return { error: errorResponse(reviewClosureError), prRemind: {} };
  // PR 呈递三件套守卫（yield 复核侧）：缺席拒绝顶回；零进展放行留声（拆出控行数，best-effort）
  const prRemind = await runYieldPrRemindGate(ctx, logger);
  return prRemind.reject ? { error: errorResponse(prRemind.reject), prRemind } : { prRemind };
}

function createYieldTool(ctx: ToolContext, _healingRepo?: HealingEventRepository, logger?: Logger): AgentTool {
  /** 受限外部会话——只能把行动权交回 user，不得登记 matter/计检视轮次/刷派工台账 */
  const restricted = ctx.externalRestricted === true;
  const legacyUserReturn = restricted || ctx.otterType === "night-reviewer";
  // 稳定身份决定展示面；审视角色随 invoke 更换，仍由落账层按当前 invoke 校验。
  const routedOnly = !!ctx.otterType && ctx.otterType !== "big";
  const parameters = legacyUserReturn ? RESTRICTED_YIELD_PARAMETERS : routedOnly ? ROUTED_YIELD_PARAMETERS : FULL_YIELD_PARAMETERS;
  return {
    name: "yield",
    description: legacyUserReturn
      ? "路由工具——指定回合交给谁（本受限档只能交回 to: ['user']）。回合收尾动作序列：先 speak，再 yield，然后停止调用任何工具即结束。可多次使用，本回合结束前至少一次；交棒后还有事就继续做。"
      : routedOnly
        ? "路由工具——指定回合交给谁（to）。回合收尾动作序列：先 speak 说结论，再 yield 指定接球方，然后停止调用任何工具即结束。可多次使用，本回合结束前至少一次 yield；交棒后还有事就继续做。子任务交回召唤者；检视结果交给流程下一位。真需搭档答复或审批时，to 含 user 并加 expects_partner_decision: true（自动登记待办），正文说清具体动作。獭间交棒只填实际收件人。"
        : "路由工具——把行动权交给指定参与者，可多次使用，本回合结束前至少一次（缺了会被系统提醒）。先 speak 再 yield。yield 只做一件事：指定交给谁（搭档用 to: ['user']；派工/回传交具体獭）。默认不终结回合——交棒后还有可执行、可验证或要落到指定位置的步骤，就接着做；全部做完自然停手（不再调用任何工具）即结束回合。确实只能等外部条件时，说清等什么、由谁处理、续跑安排实际落在哪里。要搭档动手（拍板/授权/提供信息）：L2 加 expects_partner_decision: true 自动登记待办；非 L2 按 matter 准入纪律登记待办。仅告知时直接 to: ['user']，不要试图用参数表达「要不要他看到」——列表状态由待办与未读负责。呈 PR 拍板时当前 head 必须有独立检视通过回执，且必须打 L2 标，决策卡不能替代，闭环闸 fail-closed。小獭交回召唤者、检视交回流程下一位；真实獭间派工/自续只填 to，不确定名册先查 get_active_participants。若提示尚未落账 speak，就补一次 speak，不要排查工具。消化排队派工时：每消化完一条派工，speak 结果并 yield 交还该条的派工方。但收到的是别人交还回来的结果时，它就是终点——自己接着推进或自然停手，不要再交还，否则双方互认派工会无限循环。",
    parameters,

    // eslint-disable-next-line complexity -- yield execute 含内容校验/PR 复核/收发双方校验多防线
    execute: async (_id: string, params: Record<string, unknown>, signal?: AbortSignal) => {
      const gate = await validateYieldExecution(ctx, params, legacyUserReturn, logger);
      if (gate.error) return gate.error;
      const { prRemind } = gate;
      const recipients = params.to as string[];
      const { currentInvokeId: invokeId, lastSpeakMessageId: speakEntryId, conversationId, otterId, emitEvent, onYieldCommitted, isHostAborted } = ctx;

      const active = await ctx.client.conversation.participant.getActive(conversationId);
      const { resolvedIds, error } = validateAndResolve(recipients, active);
      if (error) return errorResponse(error);

      if (!invokeId || !speakEntryId || ctx.currentInvokeId !== invokeId || ctx.lastSpeakMessageId !== speakEntryId) {
        return errorResponse("[错误] 复核期间本轮发言已更新，请重新检查后再交棒。");
      }
      let yieldResult;
      try {
        const replyToYield = params.replyToYield as string | undefined;
        if (replyToYield && !(await ctx.verifyPlacedTeamInput?.(replyToYield, invokeId))) {
          return errorResponse("[错误] 本轮未能证实对应工作已放置，未交回。");
        }
        yieldResult = await ctx.client.conversation.entry.createYieldEntry({
          ...(replyToYield && { replyToYield }),
          ...(params.terminate === true && { terminate: true }),
          conversationId, invokeId, otterId, speakEntryId, yieldTargets: resolvedIds,
          assignmentRole: params.assignmentRole === "reviewer" ? "reviewer" : undefined,
          yieldMode: params.mode === "interrupt" ? "interrupt" : undefined,
          yieldReason: params.mode === "interrupt" ? (params.reason as string) : undefined,
        }, signal, isHostAborted);
      } catch (err) {
        return errorResponse(`[错误] 交棒未提交：${err instanceof Error ? err.message : String(err)}。`);
      }
      const matterNote = await publishYieldPresentation(ctx, params, resolvedIds, yieldResult, {
        invokeId, speakEntryId, conversationId, emitEvent, onYieldCommitted, logger,
      });
      if (params.terminate === true && !yieldResult.roomHandover) {
        return { ...textResponse(`[系统控制信号] 交棒已提交，已请求结束当前调用。${matterNote}`), terminate: true };
      }
      // 房间交棒 = 执行权移交：让出发言权的獭不得继续生成（保持终结语义）；普通交棒不终结回合。
      if (yieldResult.roomHandover) {
        return { ...textResponse(`[系统控制信号] 交棒成功，房间执行权已移交，本回合结束。${matterNote}${prRemind.graceNote ? ` ${prRemind.graceNote}` : ""}`), terminate: true };
      }
      return { ...textResponse(`[系统控制信号] 交棒成功，已路由（回合未终结——还有其他事就继续做；全部做完后不再调用任何工具，自然停手即结束本回合）。${matterNote}${prRemind.graceNote ? ` ${prRemind.graceNote}` : ""}`) };
    },
  };
}

/** search_memory: 检索记忆（渐进式披露：支持 detail_level + library 路由 + 时间过滤） */
// eslint-disable-next-line max-lines-per-function -- 加埋点后超 60 行
function createSearchMemoryTool(ctx: ToolContext): AgentTool {
  return {
    name: "search_memory",
    description: `检索记忆：跨会话的历史决策、讨论、F/R 文档与事实都在这里，是了解一件事来龙去脉的第一入口。收到新问题时第一把工具先想记忆（grep/bash 翻目录是落空后的第二步；边界见 SYSTEM.md R4）. When: 搭档提到'上次'/问某决策为什么/跨会话续接/术语不明；实质问题先自问'这事有历史脉络吗'，有则先搜再答. 纯新话题/闲聊不必搜. Not for: 当前上下文存取 → get_context/set_context；取全文 → get_memory_detail. Output: 共享 RetrievalResult（detail_level 三级：summary 默认/snippet 看上下文/full 全文）+ vecCoverage topK 覆盖率 + vecState 四态（ok/embed_failed/query_failed/disabled）+ queueHealth（pending/dead/oldestAgeSeconds，与 topK 分开）+ contextEntries（expand_context 时）. TIP: 默认 summary → get_memory_detail 两步；结果含 drillDown 按其下钻；输入 F/R 文档 ID 自动短路定位；命中后用 get_related 拼链；发现关联用 link_memory 声明. 主动记忆（belief）条目带 beliefStatus 标注——recorded=[未核实]/verified=[已核实]/disputed=[存疑]（superseded 被降权到后），被取代条目带 supersededBy=新条目 ID，引用前先看状态与取代标记. 命中并实质影响回答时发言开头展示一行记忆溯源（格式见 SYSTEM.md R7）——查了要说. BOUNDARY: 记忆与当前上下文冲突以当前为准；library 路由 / created_after 过滤可用；debug=true 返回中间分值诊断排序.`,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词（F/R 文档 ID 会自动短路定位）" },
        limit: { type: "number", description: "最大结果数" },
        detail_level: {
          type: "string",
          enum: ["summary", "snippet", "full"],
          description: "渐进式披露：summary=ID+首句+分数（快速扫描，推荐首选）、snippet=ID+匹配片段+分数+元数据（看上下文）、full=完整内容+元数据（仅需全文时用）。默认 summary。",
        },
        library: {
          type: "string",
          description: "指定库 key（如 conversation、terminology），不传则全库搜索",
        },
        created_after: {
          type: "string",
          description: "ISO timestamp（如 2026-08-04T00:00:00Z），仅返回此时间之后创建的记忆。定时摘要等场景用此过滤'今日新增'。",
        },
        content_type: {
          type: "array",
          items: {
            type: "string",
            enum: ["message", "fact", "linked_resource", "feature", "feature_chunk", "research", "research_chunk"],
          },
          description: "按内容类型过滤（多选）。feature=文档概要、feature_chunk=文档分段片段、research=研究概要、research_chunk=研究分段片段、message=对话消息、fact=事实、linked_resource=链接资源。如只搜文档正文片段传 [\"feature_chunk\"]",
        },
        expand_context: {
          type: "boolean",
          description: "开启邻域扩展：命中 chunk 时返回前后 chunk（chunk_index ±1），命中 message 时返回前后消息。结果在 contextEntries 字段（不混入 entries）。适用于需要理解命中条目上下文的场景。",
        },
        debug: {
          type: "boolean",
          description: "在命中条目中附带 rrfScore/finalScore/timeDecay 等排序诊断；默认关闭。",
        },
      },
      required: ["query"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const detailLevel = (params.detail_level as "summary" | "snippet" | "full") ?? "summary";
      const contentType = params.content_type as MemoryContentType[] | undefined;
      const result = await ctx.client.memory.search(
        params.query as string,
        (params.limit as number) ?? 10,
        detailLevel,
        params.library as string | undefined,
        params.created_after as string | undefined,
        contentType,
        params.expand_context as boolean | undefined,
        // 自动注入当前对话 ID——本对话来源记忆排序加成（搭档「本对话历史权重更高」）
        ctx.conversationId,
        params.debug as boolean | undefined,
      );
      // 检索埋点（fire-and-forget，失败不影响工具返回）。
      // 挂在 tool 层而非 client 层：此处才有 per-request 的 conversationId/otterId。
      // total 用检索系统真值（非 entries.length）：区分「只找到 N 条」和「命中很多但返回 top-k」。
      // beforeMessageId = ctx.currentMessageId：上下文快照排除检索动作自身的消息（防自问自答污染标注）。
      // 同步 try/catch：client 实现内部同步抛错（如装配遗漏的 TypeError）也不得打挂工具（mimo 审视必修，测试实证）
      try {
        ctx.client.memory.logSearch({
          query: params.query as string,
          conversationId: ctx.conversationId,
          callerId: ctx.otterId,
          beforeMessageId: ctx.currentMessageId,
          detailLevel,
          library: params.library as string | undefined,
          limitCount: (params.limit as number) ?? 10,
          topEntryIds: result.entries.map((e) => e.id),
          total: result.total,
        });
      } catch {
        // 埋点任何形态的失败（含同步抛错）都不影响检索可用性
      }
      // 共享结果直接序列化，字段不经过工具层二次窄化。
      return textResponse(JSON.stringify(result));
    },
  };
}

/** create_otter 前置提示——目标模型近 24h 内有未恢复的配额耗尽记录时提示改派。
 *  Why 提示不硬拦：rate_limit 事件 resolve 无人驱动（配额恢复是外部事实），
 *  24h 窗内旧事件可能已恢复——硬拦会误伤；提示让编排獭结合上下文自行裁决。
 *  findAll('open', 50) 按时间倒序，rate_limit 事件正常态为 0，过滤成本可忽略。
 *
 * 时钟假设：`Date.now() - Date.parse(e.createdAt)` 假设进程时钟与 DB 写入时钟同源——
 *  当前单机 SQLite 部署成立（同进程写同进程读）。多进程/远端 DB 部署时需改用
 *  nowMs 注入接口（与 scheduler 时钟注入模式对齐），此处不提前实现。 */
async function checkModelQuotaHint(
  healingRepo: HealingEventRepository | undefined,
  targetAlias: string | undefined,
): Promise<string> {
  if (!healingRepo || !targetAlias) return '';
  try {
    // 配额耗尽事件落地即 resolved（搭档边界拍板免处置），改打 open+resolved 两态；
    // 24h 窗口仍是真过滤（配额恢复是外部事实，open/resolved 不携带恢复语义）
    const [openEvents, resolvedEvents] = await Promise.all([
      healingRepo.findAll('open', 50),
      healingRepo.findAll('resolved', 50),
    ]);
    const events = [...openEvents, ...resolvedEvents];
    const windowMs = 24 * 3600 * 1000;
    const hit = events.find(e => {
      if (e.errorType !== 'rate_limit') return false;
      const ctx = (e.context ?? {}) as { modelAlias?: unknown; exhausted?: unknown };
      return ctx.modelAlias === targetAlias && ctx.exhausted === true
        && Date.now() - Date.parse(e.createdAt) < windowMs;
    });
    if (!hit) return '';
    return `\n⚠️ 提示：模型 ${targetAlias} 近 24h 内有配额耗尽记录（${hit.createdAt}）。若配额未恢复，新獭将无法执行任务（首次 invoke 即终态失败）。建议改派其他模型，或坚持创建后用小任务试探。`;
  } catch {
    return ''; // 提示性检查，失败静默降级
  }
}

/** create_otter 前置校验链（modelAlias 合法性 → 注入预算 → 配额提示）。
 *  拆出 execute 主体以控 createCreateOtterTool 行数（max-lines-per-function）；
 *  返回 errorResponse 文本则硬拦，quotaHint 为提示性尾注（不拦）。 */
async function validateCreateOtterParams(
  ctx: ToolContext,
  healingRepo: HealingEventRepository | undefined,
  params: Record<string, unknown>,
): Promise<{ hardError?: string; targetAlias?: string; explicitAlias?: string; quotaHint: string }> {
  const modelAlias = params.modelAlias as string | undefined;
  if (modelAlias && modelAlias.trim().length > 0 && ctx.modelPool && !ctx.modelPool.hasModel(modelAlias)) {
    const available = ctx.modelPool.describeModels().map(m => m.alias).join(", ");
    return { hardError: `[错误] 未知的模型别名「${modelAlias}」。可用模型：${available}`, quotaHint: '' };
  }

  /** 目标模型近 24h 配额耗尽提示（显式 alias 用显式的，未传用默认模型；
   *  getDefaultAlias 缺失（mock/旧装配）时跳过默认模型检查——提示性功能不硬依赖） */
  const pool = ctx.modelPool as (ToolModelPool & { getDefaultAlias?: () => string }) | undefined;
  const targetAlias = modelAlias?.trim() || pool?.getDefaultAlias?.();
  const quotaHint = await checkModelQuotaHint(healingRepo, targetAlias);

  /** 注入体积预算硬拦（在创建前——不产生僵尸参与者记录）。
   *  pool 窄接口未带 getContextWindow 时跳过（旧装配 fail-soft） */
  const ctxBudgetError = buildCtxOverflowBudgetError({
    systemPrompt: params.systemPrompt as string,
    modelPool: ctx.modelPool,
    targetAlias,
  });
  return ctxBudgetError
    ? { hardError: ctxBudgetError, targetAlias, explicitAlias: modelAlias?.trim(), quotaHint }
    : { targetAlias, explicitAlias: modelAlias?.trim(), quotaHint };
}

/** create_otter 注入体积预算前置检查——窗口装不下时创建阶段即拦，不让小獭生下来就死（改进点 2）。
 *  估算式：systemPrompt 字符数 × 密度上限 + 固定注入底线 ≥ 窗口 × 安全比 → 硬拦。
 * - 密度上限 CTX_DENSITY_TOK_PER_CHAR = 1.5：夹逼定标实测中文密度 ~1.443 tok/char，
 *    取整为上限值（低估 token 会漏拦，宁可高估少量误拦——误拦可换模型/减简报绕开）
 * - 固定注入底线 BASE_INJECTION_TOKENS = 30_000：工具定义 实测 27K + 身份段余量。
 *    首请求 = 工具定义 + 身份段 + systemPrompt + 首条 user 消息，前两者是常量占大头
 *  - 安全比 WINDOW_SAFETY_RATIO = 0.8：留输出 token 空间（窗口含输入+输出）
 *  Why 硬拦而非提示：与配额不同，注入体积是确定事实（prompt 长度可测），不随时间恢复；
 * 首请求必死与配额「可能已恢复」语义不同。估算器路线已经三度返工否定，
 *  但那是「对话切片预算弹性」场景；此处是创建时点一次性粗测（只需保守上界，不需精确预算），
 *  密度上限取整 + 固定底线正是「可测的精确测、不可测的用保守值」哲学。
 *  Why fail-soft：窗口未配置（getContextWindow undefined）时跳过——不硬依赖装配完整，
 *  同 checkModelQuotaHint 先例（提示性防线不阻断主流程）。 */
const CTX_DENSITY_TOK_PER_CHAR = 1.5;
const BASE_INJECTION_TOKENS = 30_000;
const WINDOW_SAFETY_RATIO = 0.8;
/** 合理下限：窗口配置小于此值视为异常配置，跳过检查（不误拦） */
const MIN_SENSIBLE_WINDOW = 8_000;

function buildCtxOverflowBudgetError(p: {
  systemPrompt: string;
  modelPool: ToolModelPool | undefined;
  targetAlias: string | undefined;
}): string {
  const window = p.modelPool?.getContextWindow?.(p.targetAlias);
  if (window === undefined || window < MIN_SENSIBLE_WINDOW) return '';
  const promptTokens = Math.ceil(p.systemPrompt.length * CTX_DENSITY_TOK_PER_CHAR);
  const estInjection = promptTokens + BASE_INJECTION_TOKENS;
  if (estInjection < window * WINDOW_SAFETY_RATIO) return '';
  const promptCharsK = Math.round(p.systemPrompt.length / 1000);
  return `[错误] systemPrompt 注入体积超预算：估算首请求注入 ≈${Math.round(estInjection / 1000)}K tokens（prompt ${promptCharsK}K 字符 × 密度上限 1.5 + 固定注入 30K），` +
    `已超目标模型 ${p.targetAlias} 窗口（${window.toLocaleString()} tokens）× 0.8 安全线。` +
    `该模型装不下此注入——首条请求必被 API 400 拒（kimi-256k 实证，重试无意义）。` +
    `请缩减 systemPrompt（目标 <${Math.floor((window * WINDOW_SAFETY_RATIO - BASE_INJECTION_TOKENS) / CTX_DENSITY_TOK_PER_CHAR).toLocaleString()} 字符），或改派大窗口模型（如 kimi/glm 的 1M 档）。`;
}

function createCreateOtterTool(ctx: ToolContext, healingRepo?: HealingEventRepository): AgentTool {
  return {
    name: "create_otter",
    description: "创建子 Otter 并让它就位待命. When: 需要召唤小獭分担工作（独立审视/并行工作/角色讨论/任务分担）. **创建不触发执行——新 Otter 只是就位待命，你必须在随后的 yield 里把行动权传给它（to=[\"名字\"]），它才会被唤醒执行；只创建不派工＝小獭永远不产出**. Not for: 解散 → dissolve_otter. Output: 新 Otter 的 ID 与名称，自动加入当前对话（但未开工）. GOTCHA: 创建不可逆——在场已有同名参与者时拒绝创建（避免重名混乱）. BOUNDARY: parentOtterId 由系统注入（不可伪造血缘）. TIP: 召唤决策与 systemPrompt 编写见 otter-summon skill.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Otter 名称" },
        systemPrompt: { type: "string", description: "系统提示词" },
        modelAlias: { type: "string", description: "模型别名（可选，不传使用默认模型）。可选值见身份提示中的模型列表。" },
      },
      required: ["name", "systemPrompt"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      // 前置校验链（别名合法性 → 注入预算 → 配额提示）拆入独立函数控行数
      const { hardError, quotaHint, explicitAlias } = await validateCreateOtterParams(ctx, healingRepo, params);
      if (hardError) return errorResponse(hardError);

      /** 检查是否已有同名参与者 */
      const existing = await ctx.client.conversation.participant.getActive(ctx.conversationId);
      const duplicate = existing.find(p => p.otterName === params.name);
      if (duplicate) {
        return errorResponse(`[错误] 在场已有同名参与者「${params.name}」（ID: ${duplicate.otterId}）。请直接使用已有的参与者，不要重复创建。`);
      }
      const otter = await ctx.client.otter.create({
        name: params.name as string,
        type: "small" as const,
        systemPrompt: params.systemPrompt as string,
        parentOtterId: ctx.otterId,
        modelAlias: explicitAlias || undefined,
        // 出生挑色域——工具链创建即在当前对话内
        conversationId: ctx.conversationId,
      });
      /** 创建后自动加入当前对话参与者 */

      const joined = await ctx.client.conversation.participant.join(ctx.conversationId, otter.id);
      /** 注册待派工票据，供 speak 软守卫检测 */
      ctx.pendingDispatches?.set(otter.id, otter.name);
      /** 创建派工台账记录（created：獭就位待命） */
      await ctx.client.dispatch.createRecord({
        conversationId: ctx.conversationId,
        otterId: otter.id,
        otterName: otter.name,
        task: (params.systemPrompt as string).substring(0, 200), // 截取前 200 字符作为任务摘要
      });
      /** 进场 system entry 广播（前端时间线居中系统条目实时可见）。
       *  joined 可能为 void（旧 mock/降级装配）——广播是增强，不阻断创建流程 */
      if (joined?.systemEntry) {
        ctx.emitEvent?.({
          event: "entry.system",
          data: { entryId: joined.systemEntry.id, content: joined.systemEntry.body ?? '', sequenceNum: joined.systemEntry.sequenceNum, createdAt: joined.systemEntry.createdAt },
        });
      }
      /** 回包含模型信息，让大獭对模型分配有即时反馈 */
      const config = ctx.otterConfigProvider?.getConfig(otter.id);
      const modelLabel = config?.modelAlias ? `，模型：${config.modelAlias}` : '';
      /** （三步走③·元规则预告）：创建时点告知变体重试计数升级规则——
       * 小獭被守卫拦后变体重试，6h 内 ≥3 次自动升 high 落账（guard-intercept-escalation），
       *  高频被拦大概率是误拦或正当诉求无出路。预告让大獭在派工阶段就把「被拦报 blocked、
       *  勿变体重试」写进 systemPrompt，从源头减少升级事件而非事后处置。 */
      const retryEscalationHint =
        '\n⚠️ 元规则预告：小獭被 bash 守卫拦截后若变体重试，6h 内 ≥3 次将自动升级 high 事件落账' +
        '（大概率误拦或正当诉求无出路）。建议派工 systemPrompt 里写明：被拦勿变体绕试，' +
        '带上命中详情用 speak 的 signal 参数（type=blocked）升级报告。';
      /** 回包提示就位待命状态（串行场景教育）；附配额提示 */
      return textResponse(
        `Otter created: ${otter.id} (${otter.name}${modelLabel}). 已就位待命，但尚未开工——` +
        `你需要在随后的 yield 里把行动权（to=["${otter.name}"]）传给它，它才会执行。` +
        retryEscalationHint +
        quotaHint
      );
    },
  };
}

/** merge_pr 工具——PR 合入搭档授权闸。
 * 事故锚：2026-09-22 大獭在搭档未显式授权时自行 gh pr merge 合入（流水线惯性）。
 *  定位：v1 提醒 + 审计 → v2 升级物理闸——partnerApproval 必须逐字命中
 *  搭档 user 历史消息（规范化容忍空白/引号形态；短引用<4实义字须整条等值；卡片回执
 *  data JSON 围栏不作授权源），未命中拒绝执行；授权原话落 linked_resources + warn 日志双通道。 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";

const execFileAsync = promisify(execFile);

/** 返回上下文的输出限制；连接端流量在 probeUntil 内另有硬预算。 */
const WAIT_UNTIL_OUTPUT_MAX = 2048;
const WAIT_UNTIL_POLL_INTERVAL_MS = 10_000;

/** 可中断计时器：完成/中断两条路径都清理资源。 */
function waitDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("等待已中断"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type UntilProbe = Awaited<ReturnType<typeof probeUntil>>;

function parseGhPrCheckRow(line: string) {
  const columns = line.replace(/\r$/, "").split("\t");
  const [name = "", bucket = "", elapsed = "", link = ""] = columns;
  // Everything after the URL is a single opaque description: non-TTY gh
  // writes its embedded tabs verbatim. Validate the fixed prefix for status.
  if (columns.length < 3 || !name.trim() ||
      !/^(?:0|(?:\d+(?:\.\d+)?(?:ns|µs|ms|s|m|h))+)$/.test(elapsed) ||
      !/^(?:pass|pending|skipping|fail|cancel)$/.test(bucket) ||
      columns.some(column => /\p{Cc}/u.test(column))) return undefined;
  return { name, bucket, elapsed, link };
}

function readGhPrChecksTable(probe: UntilProbe) {
  // The ordinary non-TTY table terminates every row. Neither a partial row
  // nor a known omission can establish readiness from the received prefix.
  if (probe.stderr || probe.outputSkipped || !probe.stdout.endsWith("\n")) return undefined;
  const rows = probe.stdout.slice(0, -1).split("\n").map(parseGhPrCheckRow);
  return rows.every(row => row !== undefined) ? rows : undefined;
}

function describeGhPrChecks(probe: UntilProbe, attempts: number): { ready: boolean; terminalMessage?: string } {
  // exit 8 can contain a cancellation alongside pending work. A bare exit 1
  // can be a transport/query error, so only a recognizable fail row confirms it.
  if (probe.exitCode !== 0 && probe.exitCode !== 1) return { ready: false };
  const rows = readGhPrChecksTable(probe);
  const blocked = rows?.find(row => row.bucket === "fail" || row.bucket === "cancel");
  // Non-TTY gh renders cancelled checks as fail even when it exits 0.
  if (blocked) {
    const { name, bucket, elapsed, link } = blocked;
    const outcome = probe.exitCode === 1 ? "确认 CI 失败" : "确认 CI 检查未通过（可能取消）";
    // Prefer a relevant row over the first 2 KiB of the table. Bound the
    // name separately so an oversized name cannot push its link out.
    const evidence = `${name.slice(0, 512)}\t${bucket}\t${elapsed}\t${link}`.slice(0, WAIT_UNTIL_OUTPUT_MAX);
    return { ready: false, terminalMessage: `\nuntil 条件未通过（第 ${attempts} 次探测${outcome}，已停止轮询）：gh exit code ${probe.exitCode}。\n未通过的 check（gh pr checks 输出）：\n${evidence}\n请先核对该 check 的实际结论并处置，再继续等待。` };
  }
  if (probe.exitCode === 1) return { ready: false };
  if (rows?.some(row => row.bucket === "pass") && !rows.some(row => row.bucket === "pending")) return { ready: true };
  return { ready: false, terminalMessage: `\nuntil 条件未确认（第 ${attempts} 次探测，已停止轮询）：gh exit code 0，但未收到足以确认 CI 通过的检查表格。请核对实际检查状态；仅跳过不算通过。` };
}

function describeUntilProbe(argv: string[], probe: UntilProbe, attempts: number) {
  const [cmd, subcommand, operation] = argv;
  if (cmd === "gh" && subcommand === "pr" && operation === "checks") return describeGhPrChecks(probe, attempts);
  return { ready: probe.ready };
}

/** 立即探测，未就绪时在 seconds 总预算内重试。
 *  不引入 shell；signal 同时终止子进程和探测间隔，wait 返回后不留轮询。 */
async function runUntilPolling(
  target: WaitProbeTarget,
  seconds: number,
  signal?: AbortSignal,
): Promise<string> {
  const { argv } = target;
  const [cmd] = argv;
  const deadline = Date.now() + seconds * 1000;
  let attempts = 0;
  let lastFailure = "unknown";
  let lastExitCode: number | undefined;

  while (attempts === 0 || Date.now() < deadline) {
    signal?.throwIfAborted();
    attempts += 1;
    const remainingMs = Math.max(1, deadline - Date.now());
    const probe = await probeUntil(target, remainingMs, signal).catch((error: unknown) => {
      signal?.throwIfAborted();
      if (lastExitCode === undefined) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}\n最后一次有回执的结果（不是本次结果）：${cmd} exit code ${lastExitCode}。`, { cause: error });
    });
    lastExitCode = probe.exitCode;
    const { ready, terminalMessage } = describeUntilProbe(argv, probe, attempts);
    if (terminalMessage) return terminalMessage;
    if (ready && Date.now() <= deadline) {
      const elapsedSeconds = seconds - Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      return `\nuntil 条件通过（第 ${attempts} 次探测，已等待 ${elapsedSeconds} 秒）。\n苏醒检查（${cmd}）${probe.text}`;
    }
    lastFailure = ready ? `${cmd} 检查返回时已超过等待预算` : probe.text;

    const remainingAfterCheckMs = deadline - Date.now();
    if (remainingAfterCheckMs <= 0) break;
    await waitDelay(Math.min(WAIT_UNTIL_POLL_INTERVAL_MS, remainingAfterCheckMs), signal);
  }

  return `\nuntil 条件未通过（共 ${attempts} 次探测；最后一次 ${lastFailure}）。条件等待总预算耗尽。\n请按 until 的退出码语义判断是尚未就绪还是已经失败；仅确认仍在等待时再增大 seconds。`;
}
/** until 禁用的 shell 元字符 + 单双引号（③：sh -c '…' 形态经空白切 argv 语义扭曲，显式拒绝给出可操作提示）。
 *  用 RegExp 构造避免字符类内裸引号——lint 的 stripTsComments 不解析正则字面量，
 *  裸引号会致后续注释剥离失效（已知限制，lint 文件头注释自述）。 */
const WAIT_UNTIL_FORBIDDEN = new RegExp("[|&;><`$()\\'\"\\\\]");

/** 解析 until 命令为 argv（由所选执行机直跑，不经 shell；空白切分）。 */
function parseUntilArgv(until: string): string[] | null {
  const trimmed = until.trim();
  if (!trimmed) return null;
  if (WAIT_UNTIL_FORBIDDEN.test(trimmed)) return null; // 元字符/引号显式拒绝
  const argv = trimmed.split(/\s+/).filter(Boolean);
  return argv.length > 0 ? argv : null;
}

/** wait 子步骤：until 前置校验——kill 族词样拒止 + 元字符/引号检查（③）。 */
function validateUntil(
  until: string | undefined,
): { error: ToolResponse } | { untilArgv: string[] } {
  if (until === undefined || until.trim() === "") return { untilArgv: [] };
  // （delta 复核硬化）：until 通道 kill 族词样一律拒——until 的合法形态是状态查询
  // 类命令（gh pr checks 等），零合法 kill 形态。
  if (findKillSegments(until).length > 0) {
    return { error: errorResponse("[错误] until 苏醒检查不支持进程终止类命令（kill/pkill/killall 等）——until 只用于状态查询（如 gh pr checks）。确需终止进程的报告搭档处置。") };
  }
  const untilArgv = parseUntilArgv(until);
  if (!untilArgv) {
    return { error: errorResponse("[错误] until 只支持单命令、无 shell 展开——管道/重定向/分号/反引号/变量替换/引号不可用。gh pr checks 的就绪判定结合退出码与普通检查表格，勿加 --json；其他命令请接受全量输出自行判读。") };
  }
  return { untilArgv };
}

/** wait 子步骤：回显 reason——返回文本以「等待原因：<reason>」开头；缺 reason 时附轻提示。 */
function buildWaitEcho(reason: string | undefined, seconds: number, untilResultText: string): ToolResponse {
  const reasonEcho = reason
    ? `等待原因：${reason}`
    : `等待原因：（未填——搭档看到的是无交代的等待，下次请填 reason：为什么在等 + 为什么是这个时长）`;
  const timingEcho = untilResultText ? `条件等待预算：${seconds} 秒。` : `已等待 ${seconds} 秒。`;
  return textResponse(`${reasonEcho}\n${timingEcho}${untilResultText}`);
}

const WAIT_DESCRIPTION = "等待的原语：凡意图是让时间流逝或等某条件就绪（超过数秒），用本工具而非 bash sleep——本工具可被用户即时打断（Steer 原轮生效），bash sleep 会阻塞会话直到命令返回. When: 等 CI 变绿、服务启动、状态就绪或退避重试时——先调 speak(body) 告诉搭档在等什么、为什么，再调用本工具；超过 600 秒的长等待可多次调用续接. Not for: 5 秒以下的短等待（直接在命令内用 sleep）. 等待即黑盒——reason 参数是你对搭档的交代. Output: 等待完成确认";
const WAIT_PROBE_UNAVAILABLE = "条件探针仅大獭可用。请先用 bash 做一次短检查，未就绪再用纯计时 wait 续等；不要在 bash 内轮询。";

function validateWaitInput(
  params: Record<string, unknown>,
  canProbe: boolean,
): { seconds: number; reason: string | undefined; argv: string[] } | { error: ToolResponse } {
  // schema 不展示 until 只是引导；旧调用或模型仍传入时，必须在探测之前明确拒绝。
  if (!canProbe && params.until !== undefined) {
    return { error: errorResponse(`[错误] ${WAIT_PROBE_UNAVAILABLE}`) };
  }
  const { seconds, until } = params;
  const reason = (params.reason as string | undefined)?.trim();
  if (!isWaitDuration(seconds)) {
    const longWaitAdvice = canProbe ? "请拆多次 wait 或改用 create_scheduled_task 定时任务。" : "请拆成多次纯计时 wait。";
    return { error: errorResponse(`[错误] seconds 必须是 ${WAIT_SECONDS_MIN}-${WAIT_SECONDS_MAX} 的数字。数秒内的短等待无需本工具，可在命令内直接用 sleep；>600 超过 per-event 熔断窗（10 分钟），${longWaitAdvice}`) };
  }
  if (!isTimerWait(until) && seconds > WAIT_SECONDS_MAX_WITH_UNTIL) {
    return { error: errorResponse(`[错误] 带 until 时 seconds 上限 ${WAIT_SECONDS_MAX_WITH_UNTIL}（预算闭合：seconds + until 30s + 余量 ≤ 600s per-event 熔断窗）。请把等待拆短，或去掉 until 用满 600s 后另行检查。`) };
  }
  if (typeof until !== "string" && until !== undefined) return { error: errorResponse("[错误] until 必须是字符串。") };
  const untilCheck = validateUntil(until);
  return "error" in untilCheck ? untilCheck : { seconds, reason, argv: untilCheck.untilArgv };
}

/** 纯计时不涉及执行机；只有明确的 big 类型可以选机做条件探测。 */
function createWaitTool(ctx: ToolContext, actionRunner?: ActionRunner): AgentTool {
  const canProbe = ctx.otterType === "big";
  return {
    name: "wait",
    description: WAIT_DESCRIPTION + (canProbe
      ? "；带非空 until 时必须显式提供在线 machine，在所选设备的对话工作区内立即探测，未就绪每 10 秒重试，直到条件为真或 seconds 总预算耗尽；gh pr checks 确认 CI 检查未通过时提前终止（带 until 才轮询，不要写 bash 轮询）."
      : `. ${WAIT_PROBE_UNAVAILABLE}`),
    parameters: {
      type: "object",
      properties: {
        seconds: {
          type: "number",
          description: canProbe
            ? "等待秒数，必填，范围 5-600；带 until 时为条件等待总预算，上限 560（预留单次检查时间窗）。<5 拒绝；>600 超过 per-event 熔断窗，长周期任务改用 create_scheduled_task。"
            : "等待秒数，必填，范围 5-600。<5 拒绝；>600 请拆成多次纯计时 wait。",
        },
        reason: {
          type: "string",
          description: "可选——「为什么在等 + 为什么是这个时长」，如「等 CI 跑完，平均 3 分钟，取 2 分钟首轮轮询」。不强制，但搭档能看到这个理由：填了 = 交代，不填 = 黑盒。工具返回会回显你填的理由；缺省时附一句轻提示。",
        },
        ...(canProbe ? {
          machine: {
            type: "string",
            description: "仅带非空 until 时必填：指定运行探针的执行机 id。用 list_execution_machines 查询在线设备；不设默认，也不自动换机。纯计时无需 machine。",
          },
          until: {
            type: "string",
            description: "可选——条件检查命令（带 until 必须传 machine；按 argv 直跑，不经 shell，禁管道/重定向/分号/引号等）。等 CI / 服务 / 状态就用它：立即探测，未就绪每 10 秒重试，直到通过或 seconds 总预算耗尽。设备工作区不继承中枢 cwd 或认证；等 CI 时用 gh pr checks 123 --repo owner/name 明确仓库（gh ≥2.89 无需 --exit-status，勿加 --json——判定依赖普通检查表格；也不可加 --watch——单次探测上限 30 秒，watch 会超时被杀）。CI 就绪需 exit 0 且表格至少一项 pass，其余仅 pass/skipping；确认检查未通过（含取消）或 exit 0 但表格不足以确认时提前终止；exit 8 有 pending、网络错误等继续重试。其他命令（test/grep/curl 等）以 exit 0 判就绪，exit 1 表示未就绪或未匹配，不会提前终止，继续预算内重试。可确认的非零退出返回退出码与 stderr；若设备执行失败或没有确认回执，结束本次等待，不启动下一次探测。",
          },
        } : {}),
      },
      required: ["seconds"],
    },
    execute: async (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => {
      const input = validateWaitInput(params, canProbe);
      if ("error" in input) return input.error;
      const { seconds, reason, argv } = input;
      if (argv.length === 0) {
        await waitDelay(seconds * 1000, signal);
        return buildWaitEcho(reason, seconds, "");
      }
      try {
        const result = await runUntilPolling({ ctx, runner: actionRunner, machine: params.machine, argv, toolCallId }, seconds, signal);
        return buildWaitEcho(reason, seconds, result);
      } catch (error) {
        signal?.throwIfAborted(); // 保留由 Steer 唤醒的原始原因，供 DurableWaitSteer 区分真中断
        const message = error instanceof Error ? error.message : String(error);
        return errorResponse(`[错误] 条件未确认：${message}`);
      }
    },
  };
}

/** merge_pr 子步骤：目标仓库解析——repo 入参（owner/name 或整条 PR URL）。
 *  Why：gh 不带 --repo 时用进程 cwd 所属仓解析 PR 号，服务进程 cwd 是 otter-buddy 主仓，
 *  被管理项目上的调用必然 "Could not resolve to a PullRequest"（100% 失效 +
 *  授权审计随之断链，诱使绕闸）。ToolContext 无工作区路径数据源，「工作区 remote 回退」层不存在，
 *  缺省保持 gh 进程 cwd 行为（本仓调用零变化），跨仓由入参显式声明。
 *  返回 repo（owner/name 形态）与 urlPrNumber（URL 形态捎带的 PR 号，供与 prNumber 核对）。 */
export function resolveTargetRepo(raw: unknown): { repo?: string; urlPrNumber?: number; error?: string } {
  if (raw == null || raw === "") return {};
  const text = String(raw).trim();
  // 裸仓库主页 URL（github.com/o/n，无尾斜杠）同样合法——浏览器复制常态
  const url = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)?(?:\/(?:pull(?:s)?\/((?:\d+)?)))?/i.exec(text);
  if (url && url[2]) {
    // PR 路径形态但号不可解析（pulls/123 复数 typo、pull/abc、pull// 等）→ 显式拒绝：
    // 号核对防线不能在捕获失败时静默消失
    if (/\/pulls?\//i.test(text) && !url[3]) {
      return { error: `[错误] repo 参数中的 PR 路径无法解析出编号：「${text.slice(0, 80)}」。请传完整 PR URL（https://github.com/owner/name/pull/123）或 owner/name + prNumber。` };
    }
    return { repo: `${url[1]}/${url[2]}`, ...(url[3] ? { urlPrNumber: Number(url[3]) } : {}) };
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(text)) {
    return { error: `[错误] repo 参数格式不正确：「${text.slice(0, 60)}」。请传 owner/name（如 example-org/example-repo）或整条 PR URL（https://github.com/owner/name/pull/123）。` };
  }
  return { repo: text };
}

/** merge_pr 子步骤：PR 状态门——返回 null 放行执行，否则返回终态响应（幂等/错误）。 */
async function checkPrMergeable(prNumber: number, repo?: string): Promise<{ state: string; createdAt: string } | { terminal: ReturnType<typeof textResponse> | ReturnType<typeof errorResponse> }> {
  let prState: string;
  let prCreatedAt: string;
  try {
    const { stdout } = await execFileAsync("gh", ["pr", "view", String(prNumber), ...(repo ? ["--repo", repo] : []), "--json", "state,createdAt"], { timeout: 30_000 });
    const pr = JSON.parse(stdout) as { state: string; createdAt: string };
    prState = pr.state;
    prCreatedAt = pr.createdAt;
  } catch (err) {
    return { terminal: errorResponse(`[错误] 查询 PR #${prNumber} 状态失败${repo ? `（repo=${repo}）` : ""}：${err instanceof Error ? err.message : String(err)}${repo ? "" : "\n提示：若目标是其他仓库（如 example-org/example-repo）的 PR，请传 repo 参数——gh 缺省用进程工作目录所属仓解析 PR 号，跨仓必 404。"}`) };
  }
  if (prState === "MERGED") return { terminal: textResponse(`PR #${prNumber} 已合入（幂等），无需重复操作`) };
  if (prState !== "OPEN") return { terminal: errorResponse(`[错误] PR #${prNumber} 状态为 ${prState}，不可合入`) };
  return { state: prState, createdAt: prCreatedAt };
}

/** merge_pr 原话校验——规范化文本（对称去包裹引号 + 去空白）。
 *  为什么去包裹引号：LLM 引用原话时习惯加引号包裹（“合吧”/"合吧"），
 *  搭档消息本身不含这些包裹——去掉后才能逐字命中；仅去包裹层，不动内部字符。
 *  为什么去空白（而非折叠）：引用时丢空格/折行常见（「1095 合入」→「1095合入」），
 *  两侧同步去空白比对，语义无损且实现最简。 */
function normalizeApprovalText(text: string): string {
  let t = text.trim();
  // 对称去包裹引号（ASCII 单双引号/中文弯引号/角括号，反复剥处理双层包裹），仅限首尾。
  // ASCII 引号用 \u 转义而非字面量——lint-prompt-anchors 的注释剥离器不解析正则字面量，
  // 字面引号会打乱其引号奇偶、致后续注释剥离失效（该脚本头部已知限制）。
  const WRAPPING_QUOTES = /^[\u0022\u0027“”‘’「」『』]+|[\u0022\u0027“”‘’「」『』]+$/g;
  let prev = '';
  while (prev !== t) {
    prev = t;
    t = t.replace(WRAPPING_QUOTES, '').trim();
  }
  // 去空白：全部空白（含换行）剔除后比对——形态差异归一
  return t.replace(/\s+/g, '');
}

/** 匹配用 needle 是否含实义字符——纯标点/符号串（无汉字/字母/数字）视为无实义。
 *  防退化片段：「。」「，」「!!!」等零信息量片段不该作为授权依据（空串防护只挡长度 0）。 */
function hasSubstantiveChars(text: string): boolean {
  return /[\p{Script=Han}\p{L}\p{N}]/u.test(text);
}

/** 短引用（<4 实义字符）须整条等值——防否定句断章。
 *  搭档独立回「好」/「合吧」= 整条即授权，放行；从「先不合入」里抠「合入」二字 = 断章，
 *  整条等值不成立 → 拒。>=4 字的引用靠子串 + 审计锚点事后核对。 */
function shortApprovalRequiresWholeEntry(needle: string): boolean {
  return countSubstantive(needle) < 4;
}

/** 实义字符计数（汉字/字母/数字） */
function countSubstantive(text: string): number {
  const matches = text.match(/[\p{Script=Han}\p{L}\p{N}]/gu);
  return matches ? matches.length : 0;
}

/** 去空白比对下的否定断章加固：needle 在 hay 的命中起点紧邻否定字（不/别/勿/没/莫/非）
 *  则拒——「不同意 合入」去空白后「不同意合入」，从「同意」起抠「同意合入」= 跨空白
 *  接缝断章。前邻检查（hay[开始前一字符] 是否定字）可封住此类接缝变体；后邻不查
 *  （「不合入」本身含否定字不会作为合法 needle 引用）。 */
function isNegatedHit(hay: string, needle: string): boolean {
  const idx = hay.indexOf(needle);
  if (idx <= 0) return false;
  const prevChar = hay[idx - 1]!;
  return '不别勿没莫非未'.includes(prevChar);
}

function hasCardReplyFence(body: string | null): boolean {
  return !!body && /html-card-reply/i.test(body)
    && collectMarkdownCodeNodes(body).some(node => node.lang?.toLowerCase() === 'html-card-reply');
}

function matchesCardApproval(card: { host: string; repository: string; number: number }, target: { number: number; repo?: string }, needle: string): boolean {
  return card.host === 'github.com' && card.repository === target.repo?.toLowerCase()
    && card.number === target.number && needle === `${card.number}合入`;
}

/** merge_pr 原话校验闸——partnerApproval 必须逐字命中搭档（user）历史消息。
 *  事故锚：2026-09-29 一次合入把自我推理文本塞进 partnerApproval，零校验照单全收
 *  （v1 特性文档预留的升级条件「出现伪造授权原话事故即升级真伪校验」被命中）。
 *  匹配粒度：连续子串（规范化后）——搭档授权常是长句中的短语，整条强制会把合法引用拒掉；
 *  拼接两段话术的攻击在连续子串下无法命中。查询失败 fail-closed（授权闸宁可误拒不放）。
 *  卡片只接受服务端绑定的结构化确认；旧摘要不进入原话匹配。
 *  limit 500：拉最近 500 条 user entries；授权语义天然新鲜（旧授权不该再用于新合入），
 *  超深历史的授权视为过期（宁可误拒）。返回命中 entry（含锚点）或拒绝文案。 */
async function verifyPartnerApproval(
  ctx: ToolContext,
  partnerApproval: string,
  target: { number: number; repo?: string },
): Promise<{ hit: { id: string; sequenceNum: number; createdAt: string; body: string } } | { error: ToolResponse }> {
  let entries: unknown;
  try {
    entries = await ctx.client.conversation.entry.getEntries(ctx.conversationId, { entryType: 'user', limit: 500 });
  } catch (err) {
    return {
      error: errorResponse(
        `[错误] 授权原话校验失败（fail-closed，已拒绝合入）：查询搭档历史消息出错——${err instanceof Error ? err.message : String(err)}。` +
        `请稍后重试；确认拿到搭档授权原话后再次调用。`,
      ),
    };
  }
  // SG2：畸形返回（非数组）fail-closed——授权闸宁误拒不放
  if (!Array.isArray(entries)) {
    return {
      error: errorResponse('[错误] 授权原话校验失败（fail-closed，已拒绝合入）：搭档历史消息返回格式异常（非数组）。请稍后重试。'),
    };
  }
  const needle = normalizeApprovalText(partnerApproval);
  if (needle.length === 0 || !hasSubstantiveChars(needle)) {
    return {
      error: errorResponse(
        '[错误] partnerApproval 无实义内容（空/纯引号/纯标点）——必须原样引用搭档的授权原话，不得转述/概括/拼接。' +
        '搭档尚未拍板时先呈终审简报（决策简报卡），不得调用本工具。',
      ),
    };
  }
  // A card response is never text approval; only the server's bound target counts.
  const hit = (entries as Array<{ id: string; sequenceNum: number; createdAt: string; body: string | null;
    metadata?: { verifiedMergeCard?: { host: string; repository: string; number: number } } }>).find(e => {
    const card = e.metadata?.verifiedMergeCard;
    if (card) return matchesCardApproval(card, target, needle);
    if (hasCardReplyFence(e.body)) return false;
    const stripped = stripHtmlCardFences(e.body ?? '');
    const hay = normalizeApprovalText(stripped);
    if (hay.length === 0 || !hasSubstantiveChars(hay)) return false;
    if (shortApprovalRequiresWholeEntry(needle)) return hay === needle;
    return hay.includes(needle) && !isNegatedHit(hay, needle);
  });
  if (!hit) {
    return {
      error: errorResponse(
        `[错误] partnerApproval 未在搭档历史消息中命中——“${partnerApproval}”不是搭档任何一条消息的逐字片段` +
        '（容忍空白/引号形态差异；短引用须整条等值；卡片回执 JSON 围栏不作授权源）。' +
        '原话不得伪装：推断/拼接/转述都不算授权。无授权原话时先呈终审简报（决策简报卡）请搭档拍板，拿到原话后重试。',
      ),
    };
  }
  return { hit: { id: hit.id, sequenceNum: hit.sequenceNum, createdAt: hit.createdAt, body: stripHtmlCardFences(hit.body ?? '') } };
}

/** merge_pr 子步骤：审计双通道落痕（linked_resources 主 + warn 日志跨对话兜底）。
 *  审计附原话命中锚点（entryId/seq/createdAt）——事后可回查授权语境。
 * 泛化为 merge 授权事件双通道——拒绝路径（原话未命中/时间闸/
 *  短话术闸）同落 linked_resources（content 首 token AUTHORIZATION_REJECTED + 拒绝码，
 *  与成功授权同 category=merge-authorization，单 PR 授权全景一次查全）；判定语义零改动
 *  （fail-closed 不变），审计写入失败不阻断主行为（拒绝仍是拒绝，合入仍继续——non-fatal
 *  同既有模式）。 */
async function writeMergeAudit(
  ctx: ToolContext,
  logger: Logger | undefined,
  info: {
    prNumber: number;
    strategy: string;
    partnerApproval: string;
    approvalAnchor?: { id: string; sequenceNum: number; createdAt: string; body?: string };
    rejected?: { reasonCode: string; reasonBrief: string };
    repo?: string;
  },
): Promise<void> {
  const { prNumber, strategy, partnerApproval, rejected, repo } = info;
  const { title, content } = buildMergeAuditRecord(info, ctx.otterId);
  try {
    await ctx.client.resource.link({
      conversationId: ctx.conversationId,
      resourceType: "fact",
      category: "merge-authorization",
      title,
      content,
      linkedBy: ctx.otterId,
    });
  } catch (err) {
    // 审计主通道失败不阻断主行为（拒绝/合入均继续），但必须有日志兜底
    logger?.warn("[merge_pr] audit linked_resource failed (non-fatal)", { prNumber, reasonCode: rejected?.reasonCode, error: err instanceof Error ? err.message : String(err) });
  }
  if (rejected) {
    logger?.warn(`[merge_pr] AUTHORIZATION_REJECTED ${rejected.reasonCode} prNumber=${prNumber}${repo ? ` repo=${repo}` : ""} otter=${ctx.otterId} partnerApproval=${JSON.stringify(partnerApproval)} audit=linked_resource`);
  } else {
    logger?.warn(`[merge_pr] AUTHORIZATION prNumber=${prNumber}${repo ? ` repo=${repo}` : ""} strategy=${strategy} otter=${ctx.otterId} partnerApproval=${JSON.stringify(partnerApproval)}`);
  }
}
/** merge_pr 子步骤：审计记录构造（纯函数，成功/拒绝两形态）。
 *  命中 entry 原文（剥围栏后截断）进审计——断章核对一眼化：只看审计即可见「授权出自什么语境」。 */
function buildMergeAuditRecord(
  info: {
    prNumber: number;
    strategy: string;
    partnerApproval: string;
    approvalAnchor?: { id: string; sequenceNum: number; createdAt: string; body?: string };
    rejected?: { reasonCode: string; reasonBrief: string };
    repo?: string;
  },
  otterId: string,
): { title: string; content: string } {
  const { prNumber, strategy, partnerApproval, approvalAnchor, rejected, repo } = info;
  // 跨仓标识：同号 PR 在不同仓库同名，审计不含 repo 则授权语境无法唯一回查
  const repoDesc = repo ? `，repo=${repo}` : "";
  const hitExcerpt = approvalAnchor?.body ? `原文「${approvalAnchor.body.slice(0, 80)}」` : "";
  const anchorDesc = approvalAnchor
    ? `，命中锚点 entryId=${approvalAnchor.id} seq=${approvalAnchor.sequenceNum} createdAt=${approvalAnchor.createdAt} ${hitExcerpt}`.trimEnd()
    : "（原话校验锚点缺失——子形态见拒绝理由：未命中 / 查询 fail-closed / 无实义）";
  // （审视）：fact content ≤500 硬校验（manage-key-info validateInput），原话无界长会
  // 让校验抛错被 non-fatal catch 吞掉——拒绝审计整体静默丢失（恰是本特性要保的可回查面）。
  // 截断策略：原话保头 100 字 + 截断计量标注；整串 480 封顶再兜一层（尾部截断保首部
  // AUTHORIZATION_REJECTED token / 拒绝码 / 锚点——这些在模板前部，天然保留）。
  const truncQuote = (q: string): string =>
    q.length > 100 ? `${q.slice(0, 100)}…（截断，原 ${q.length} 字）` : q;
  const cap500 = (s: string): string =>
    s.length > 480 ? `${s.slice(0, 480)}…（超长截断）` : s;
  if (rejected) {
    return {
      title: `PR #${prNumber}${repoDesc} 合入授权拒绝记录`,
      content: cap500(`PR #${prNumber}${repoDesc} 合入授权拒绝（AUTHORIZATION_REJECTED ${rejected.reasonCode}）：搭档原话「${truncQuote(partnerApproval)}」${anchorDesc}（拒绝理由：${rejected.reasonBrief.slice(0, 60)}，调用獭 ${otterId}）`),
    };
  }
  return {
    title: `PR #${prNumber}${repoDesc} 合入授权记录`,
    content: cap500(`PR #${prNumber}${repoDesc} 合入授权：搭档原话「${truncQuote(partnerApproval)}」${anchorDesc}（策略 ${strategy}，调用獭 ${otterId}）`),
  };
}

/** 授权时效/精确性闸（方案 A + C）。
 *  时间维度：命中消息必须严格晚于 PR 创建——过期授权（针对更早 PR 的原话，含重放/注入区历史消息）一律拒绝。
 * 事故锚：2026-10-10 被 36 分钟前针对 的原话「合入了，你继续」误授权合入（原话真实存在但指向别的 PR）。
 *  通用短话术：「合入了」「继续」等短话术天然易跨 PR 误配——含目标 PR 号才算精确授权。
 * 返回结构化拒绝（reasonCode 供审计落痕 + 用户文案原样）；null = 放行。
 *  判定语义零改动——只是把「只落 warn 日志」的拒绝事件补上 linked_resources 审计通道。 */
interface ApprovalGateRejection {
  reasonCode: string;
  userMessage: string;
}
function checkApprovalGates(
  ctx: ToolContext,
  logger: Logger | undefined,
  info: { prNumber: number; partnerApproval: string; approvalAt: string; prCreatedAt: string },
): ApprovalGateRejection | null {
  const { prNumber, partnerApproval, approvalAt, prCreatedAt } = info;
  const hitMs = Date.parse(approvalAt);
  const prMs = Date.parse(prCreatedAt);
  // 解析异常（NaN）同样拒：fail-open 会静默跳过时间闸，与 fail-closed 承诺矛盾
  if (Number.isNaN(hitMs) || Number.isNaN(prMs) || hitMs <= prMs) {
    logger?.warn(`[merge_pr] AUTHORIZATION_REJECTED stale_or_unparseable_approval prNumber=${prNumber} otter=${ctx.otterId} approvalAt=${approvalAt} prCreatedAt=${prCreatedAt}`);
    return {
      reasonCode: "stale_or_unparseable_approval",
      userMessage: `[错误] 无法确认授权原话时间（${approvalAt}）严格晚于 PR 创建时间（${prCreatedAt}）——疑似针对其他 PR 的过期授权或时间数据异常，拒绝合入（未执行）。请搭档针对本 PR 显式确认（带 PR 号，如「${prNumber}合入」）后重试。`,
    };
  }
  // 含号判定用数字边界匹配：「1437合」不算命中目标 （数字子串方向 fail-close）
  const hasPrecisePrRef = new RegExp(`(?<!\\d)${prNumber}(?!\\d)`).test(partnerApproval);
  if (countSubstantive(partnerApproval) < 6 && !hasPrecisePrRef) {
    logger?.warn(`[merge_pr] AUTHORIZATION_REJECTED vague_short_approval prNumber=${prNumber} otter=${ctx.otterId} partnerApproval=${JSON.stringify(partnerApproval)}`);
    return {
      reasonCode: "vague_short_approval",
      userMessage: `[错误] 「${partnerApproval}」是通用短话术且未提及本 PR（#${prNumber}）——短话术跨 PR 误配风险高，请搭档显式确认（带 PR 号，如「${prNumber}合入」）后重试。`,
    };
  }
  return null;
}

/** 检视闭环闸——merge_pr 执行前 call scripts/check-pr-review-closure.mjs fail-closed。
 *  断环（exit 1）与拒判（exit 2）均拒绝合入；脚本输出缺口描述回显供搭档/大獭补环。
 *  与授权原话闸并列：授权闸保「人点头」，闭环闸保「当前版本被独立检视过」。
 *  脚本路径经 getRepoRoot() 解析（逐级向上探测 package.json 锚点，src 直跑与
 *  dist/src 产物双布局兼容）。旧实现固定上溯层数——假设产物在
 *  dist/interface-adapters（实际是 dist/src/interface-adapters，深一层），
 *  拼出不存在的 dist/scripts 路径，首次真实合入即崩且被 fail-closed
 *  包装成「无有效检视回执」误导排障方向。 */
async function checkReviewClosureOnPr(prNumber: number, repo?: string): Promise<{ terminal?: ReturnType<typeof errorResponse> }> {
  try {
    const scriptPath = resolve(getRepoRoot(), "scripts", "check-pr-review-closure.mjs");
    await execFileAsync(
      "node",
      [scriptPath, "--pr-number", String(prNumber), ...(repo ? ["--repo", repo] : [])],
      { timeout: 60_000, maxBuffer: 1024 * 1024 },
    );
    return {}; // exit 0 = 闭环放行
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    const output = String(e.stderr || e.stdout || "").trim();
    const brief = output.split("\n").slice(0, 6).join("\n");
    // 事实前置：退出码与子进程原始输出放首行——基础设施错误（如 module not found）
    // 与检视断环的退出码可能同为 1，靠语义文案猜方向会误导排障，原始输出不猜。
    const exitCode = typeof e.code === "number" ? String(e.code) : "非数字（可能为 spawn 失败/超时）";
    return {
      terminal: errorResponse(
        `[错误] 检视闭环闸拒绝合入（fail-closed），子进程退出码 ${exitCode}。\n` +
        `—— 子进程输出（前 6 行）——\n${brief || "（无输出）"}\n—— 语义说明 ——\n` +
        `若上方输出为检视缺口描述：PR #${prNumber} 当前 head 未持有有效独立检视通过回执，` +
        `补 delta 复核（检视者覆盖当前 head 的通过回执）或搭档显式豁免后重试；` +
        `若上方输出为基础设施错误（如 module not found / 超时）：先修复环境后重试，勿按检视断环排障。`,
      ),
    };
  }
}

async function checkPresentationClosureOnPr(prNumber: number, repo?: string): Promise<{ terminal?: ReturnType<typeof errorResponse> }> {
  try {
    const repoRoot = getRepoRoot();
    const scriptPath = resolve(repoRoot, "scripts", "check-pr-review-closure.mjs");
    // 呈递兼容的本仓简写锚在服务安装仓，而不是任意的进程 cwd。
    const cwd = !repo ? repoRoot : undefined;
    await execFileAsync(
      "node",
      [scriptPath, "--presentation", "--pr-number", String(prNumber), ...(repo ? ["--repo", repo] : [])],
      { cwd, timeout: 60_000, maxBuffer: 1024 * 1024 },
    );
    return {}; // exit 0 = 闭环放行
  } catch (err) {
    return { terminal: presentationClosureFailure(err, prNumber, repo) };
  }
}

function presentationClosureFailure(err: unknown, prNumber: number, repo: string | undefined) {
  const e = err as { code?: number | string; stdout?: string; stderr?: string };
  // 文件证据查询失败可以伴随真实断环；保留断环原因与回执格式，而非用辅助警告覆盖。
  const closureOutput = e.code === 1 && e.stdout?.startsWith("❌ 检视断环") ? e.stdout : undefined;
  const output = String(closureOutput || e.stderr || e.stdout || "").trim();
  const brief = output.split("\n").slice(0, 6).join("\n");
  // 退出码 1 也可能是进程出错，保留原始输出供实际排障。
  const exitCode = typeof e.code === "number" ? String(e.code) : "非数字（可能为 spawn 失败/超时）";
  return errorResponse(
    `[错误] 检视闭环闸拒绝呈递（fail-closed），子进程退出码 ${exitCode}。\n` +
    `—— 子进程输出（前 6 行）——\n${brief || "（无输出）"}\n—— 语义说明 ——\n` +
    `若上方输出为检视缺口描述：PR #${prNumber}${repo ? `（${repo}）` : ""} 当前 head 未持有有效独立检视通过回执，` +
    `请让独立检视者覆盖当前 head 复核并提交回执后重试；` +
    `若上方输出为基础设施错误（如 module not found / 超时）：先修复环境后重试，勿按检视断环排障。`,
  );
}

type MergeFailedCheck = { name: string; url?: string; conclusion: string };

/** 合入拒绝后的只读诊断：把 GitHub 的通用 policy 文案落到可定位的 PR 状态与失败检查。 */
async function queryMergeFailureDiagnostics(prNumber: number, repo?: string): Promise<{ mergeStateStatus: string; failedChecks: MergeFailedCheck[] }> {
  const { stdout } = await execFileAsync(
    "gh",
    ["pr", "view", String(prNumber), ...(repo ? ["--repo", repo] : []), "--json", "mergeStateStatus,statusCheckRollup"],
    { timeout: 30_000 },
  );
  const pr = JSON.parse(stdout) as {
    mergeStateStatus?: string;
    statusCheckRollup?: Array<Record<string, unknown>>;
  };
  const failedConclusions = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "ERROR", "STARTUP_FAILURE", "STALE"]);
  const failedChecks = (pr.statusCheckRollup ?? []).flatMap(check => {
    const conclusion = String(check.conclusion ?? check.state ?? "").toUpperCase();
    if (!failedConclusions.has(conclusion)) return [];
    const name = String(check.name ?? check.context ?? "unknown-check");
    const url = typeof check.detailsUrl === "string" ? check.detailsUrl : typeof check.targetUrl === "string" ? check.targetUrl : undefined;
    return [{ name, ...(url ? { url } : {}), conclusion }];
  });
  return { mergeStateStatus: pr.mergeStateStatus ?? "UNKNOWN", failedChecks };
}

async function buildMergeFailureResponse(prNumber: number, err: unknown, repo?: string): Promise<ToolResponse> {
  const originalError = err instanceof Error ? err.message : String(err);
  const base = `[错误] 合入 PR #${prNumber}${repo ? `（repo=${repo}）` : ""} 失败：${originalError}`;
  try {
    const diagnostics = await queryMergeFailureDiagnostics(prNumber, repo);
    const checkText = diagnostics.failedChecks.length > 0
      ? diagnostics.failedChecks.map(check => `${check.name} [${check.conclusion}]${check.url ? ` ${check.url}` : ""}`).join("\n")
      : "未检测到已失败 check（可能仍在等待检查，或受其他分支规则限制）";
    return {
      ...errorResponse(`${base}\nmergeStateStatus=${diagnostics.mergeStateStatus}\n失败检查：\n${checkText}`),
      details: diagnostics,
    };
  } catch (diagnosticErr) {
    const diagnosticError = diagnosticErr instanceof Error ? diagnosticErr.message : String(diagnosticErr);
    return {
      ...errorResponse(`${base}\n诊断信息查询失败：${diagnosticError}`),
      details: { mergeStateStatus: "UNKNOWN", failedChecks: [], diagnosticError },
    };
  }
}

/** 定稿编号日期顺延判定（纯函数，时钟可注入测试）。
 *  返回 null = 放行（标题无 F 类特性编号，或编号日期 = 合入当日）；否则返回拒绝信息。
 *  根因：跨日 PR 编号停创建日、合入后 main 历史永久带错日期，两次靠搭档人眼兜底——
 *  定稿改名规程只活在检视/终审/文档三处人执行面，合入执行点无机械闸。
 *  语义：编号日期必须严格等于合入当日（Asia/Shanghai）——同日/已顺延放行，跨日未顺延拒绝。 */
export function checkFeatureIdDateOnMerge(title: string, now: Date = new Date()): { idDate: string; todayStr: string } | null {
  // 与日期校验脚本同一正则——只认标题首段的 F 类特性编号（如 [F + 8 位日期 + 后缀]）。
  const match = title.match(/^\[F([0-9]{8})/);
  if (!match) return null; // 无 F 编号（chore/dependabot/R 类）→ 跳过硬校验
  const idDate = match[1];
  const { year, month, day } = datePartsInZone(now, "Asia/Shanghai");
  const todayStr = `${year}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}`;
  return idDate === todayStr ? null : { idDate, todayStr };
}

/** 指定时区的年/月/日（Intl.DateTimeFormat.formatToParts，与日期校验脚本同型）。
 *  Why: 不用 toLocaleString 字符串解析（roundtrip 有理论漂移）；不写死 UTC。 */
function datePartsInZone(date: Date, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  let year = 0, month = 0, day = 0;
  for (const { type, value } of parts) {
    if (type === "year") year = Number(value);
    else if (type === "month") month = Number(value);
    else if (type === "day") day = Number(value);
  }
  return { year, month, day };
}

/** 定稿编号日期顺延闸——merge_pr 合入执行前比对 PR 标题特性编号日期 vs 合入当日（Asia/Shanghai）。
 *  跨日未顺延 → 拒绝并给出改名指引；同日/已顺延/无编号 → 放行。fail-closed（查询标题失败即拒）。 */
async function checkPrIdDateGate(prNumber: number, repo?: string): Promise<{ terminal?: ReturnType<typeof errorResponse> }> {
  let title: string;
  try {
    const { stdout } = await execFileAsync("gh", ["pr", "view", String(prNumber), ...(repo ? ["--repo", repo] : []), "--json", "title"], { timeout: 30_000 });
    title = (JSON.parse(stdout) as { title?: string }).title ?? "";
  } catch (err) {
    return { terminal: errorResponse(`[错误] 定稿编号日期闸查询 PR #${prNumber} 标题失败（fail-closed，已拒绝合入）：${err instanceof Error ? err.message : String(err)}。请稍后重试。`) };
  }
  const gate = checkFeatureIdDateOnMerge(title, new Date());
  if (!gate) return {};
  const y = gate.todayStr.slice(0, 4), m = gate.todayStr.slice(4, 6), d = gate.todayStr.slice(6, 8);
  return {
    terminal: errorResponse(
      `[错误] 定稿编号日期闸拒绝合入（fail-closed）：PR #${prNumber} 标题特性编号日期 ${gate.idDate} 与合入当日 ${gate.todayStr}（Asia/Shanghai）不一致——跨日 PR 需在 squash 合入前把编号顺延到合入当天（定稿改名规程）。\n` +
      `改名指引（三处一致）：① PR 标题 [F${gate.idDate}xxx] → [F${gate.todayStr}xxx]；② 特性文档路径与 frontmatter id/created_at 顺延至 docs/features/${y}/${m}/${d}/F${gate.todayStr}xxx-*.md（git mv + 改 frontmatter）；③ 改名产生的提交需重新过检视闭环（head 变更后旧回执失效）。完成后重试合入。\n` +
      `本闸仅机械校验 PR 标题特性编号日期；文档/commit/分支名三处一致由检视维度与定稿规程保证。`,
    ),
  };
}

interface MergedPrEvidence {
  host: 'github.com';
  repository: string;
  number: number;
  mergedAt: string;
  mergeCommit: string;
  url: string;
}

/** gh pr merge 的人类可读 stdout 不含合入时间/SHA；成功后统一取一次终态，供所有命中复用。 */
async function queryMergedPrEvidence(prNumber: number, repo?: string): Promise<MergedPrEvidence> {
  const { stdout } = await execFileAsync('gh', [
    'pr', 'view', String(prNumber), ...(repo ? ['--repo', repo] : []),
    '--json', 'number,state,mergedAt,mergeCommit,url',
  ], { timeout: 30_000 });
  const parsed = JSON.parse(stdout) as {
    number?: number; state?: string; mergedAt?: string | null;
    mergeCommit?: { oid?: string } | null; url?: string;
  };
  const identity = parseGitHubPrUrl(parsed.url ?? '');
  if (parsed.state !== 'MERGED' || !parsed.mergedAt || !parsed.mergeCommit?.oid || !identity
    || identity.prNumber !== prNumber || parsed.number !== prNumber
    || (repo && `${identity.owner}/${identity.repo}` !== repo.toLowerCase())) {
    throw new Error('PR 终态证据不完整或仓库/编号身份不一致');
  }
  return {
    host: 'github.com',
    repository: `${identity.owner}/${identity.repo}`,
    number: prNumber,
    mergedAt: parsed.mergedAt,
    mergeCommit: parsed.mergeCommit.oid,
    url: parsed.url!,
  };
}

/** 纯只读提示：本对话给短锚和有权者，跨对话只给证据、原会话和有权者，不代处置。 */
async function buildMatterDispositionHint(
  ctx: ToolContext,
  prNumber: number,
  repo?: string,
): Promise<string> {
  if (!ctx.matterRepo) return '\n\nMatter 处置提示：未注入待办只读仓储；由每日 sweep 兜底复核。';
  try {
    const evidence = await queryMergedPrEvidence(prNumber, repo);
    const matches = await ctx.matterRepo.findByMergeTarget({
      host: evidence.host, repository: evidence.repository, number: evidence.number,
    });
    const lines = [
      '', '', 'Matter 处置提示（只读，不自动关账）',
      `合入证据：${evidence.url} · mergedAt=${evidence.mergedAt} · mergeCommit=${evidence.mergeCommit}`,
    ];
    if (matches.length === 0) {
      lines.push('无 merge_target 命中。');
      return lines.join('\n');
    }
    for (const matter of matches) {
      const owner = matter.ownerOtterId ? `owner=${matter.ownerOtterId}` : 'owner=未登记';
      if (matter.conversationId === ctx.conversationId) {
        lines.push(`[${matterShortAnchor(matter.id)}] ${matter.title} · 当前=${matter.state} · ${owner} / 搭档——核实残余义务后按既有 fact/裁决路径处置。`);
      } else {
        lines.push(`跨对话关联：原对话=${matter.conversationId} · ${owner} / 搭档——仅列出合入证据，请回原对话处置，当前对话不可代签。`);
      }
    }
    return lines.join('\n');
  } catch (err) {
    return `\n\nMatter 处置提示：合入证据或关联查询未完成（${err instanceof Error ? err.message : String(err)}）；合入已成功，由每日 sweep 兜底复核，不伪报已覆盖。`;
  }
}

/** 授权通过后的合入执行段（抽出控复杂度）——检视闭环闸 → 定稿日期闸 → 审计 → merge。 */
async function performMerge(
  ctx: ToolContext,
  logger: Logger | undefined,
  info: {
    prNumber: number;
    strategy: string;
    partnerApproval: string;
    approvalAnchor: { id: string; sequenceNum: number; createdAt: string; body?: string };
    repo?: string;
  },
): Promise<ToolResponse> {
  const { prNumber, strategy, partnerApproval, approvalAnchor, repo } = info;
  // 检视闭环闸（授权通过后、合入执行前）——当前 head 必须被独立检视回执覆盖。
  const closureCheck = await checkReviewClosureOnPr(prNumber, repo);
  if (closureCheck.terminal) return closureCheck.terminal;
  // 定稿编号日期顺延闸（合入执行前）——跨日 PR 标题特性编号日期须已顺延到合入当天。
  const dateGate = await checkPrIdDateGate(prNumber, repo);
  if (dateGate.terminal) return dateGate.terminal;
  // 审计先落（执行失败也留有授权依据记录），再执行合入。
  // 工具内部 exec 通道——不过 bash 守卫，与 halt_otter 等管理工具同型。
  await writeMergeAudit(ctx, logger, { prNumber, strategy, partnerApproval, approvalAnchor, repo });
  try {
    const { stdout } = await execFileAsync("gh", ["pr", "merge", String(prNumber), ...(repo ? ["--repo", repo] : []), `--${strategy}`], { timeout: 60_000 });
    const matterHint = await buildMatterDispositionHint(ctx, prNumber, repo);
    return textResponse(`PR #${prNumber} 已合入（${strategy}）。${stdout.trim()}\n审计：授权原话已落 linked_resources（category=merge-authorization）+ 日志${matterHint}`);
  } catch (err) {
    return buildMergeFailureResponse(prNumber, err, repo);
  }
}

/** merge_pr 子步骤：跨仓解析段（execute 抽出控复杂度）——非法格式/号不匹配返回终态。 */
function resolveMergeTarget(params: Record<string, unknown>, prNumber: number): { repo?: string; terminal?: ReturnType<typeof errorResponse> } {
  const target = resolveTargetRepo(params.repo);
  if (target.error) return { terminal: errorResponse(target.error) };
  if (target.urlPrNumber != null && target.urlPrNumber !== prNumber) {
    return { terminal: errorResponse(`[错误] repo 参数中的 PR 号（${target.urlPrNumber}）与 prNumber（${prNumber}）不一致——请确认目标 PR 后重试。`) };
  }
  return { repo: target.repo };
}

function createMergePrTool(ctx: ToolContext, logger?: Logger): AgentTool {
  return {
    name: "merge_pr",
    description: "合并指定 PR（搭档授权闸）. Precondition: 搭档已显式同意合入该 PR——partnerApproval 必须原样引用搭档的授权原话（如「1095合入」「1431合入」；通用短话术如「合入了」「继续」须带目标 PR 号才算精确授权），不得转述/概括/编造. When: PR 审视通过且搭档已拍板合入时. Not for: 搭档尚未拍板 → 先呈终审简报（决策简报卡），不得调用本工具. Output: 合入结果（mergedAt/mergeCommit）+ 审计记录确认（含原话命中锚点）. GOTCHA: 原话经机械校验——partnerApproval 必须逐字命中当前对话中搭档（user）历史消息的连续片段（容忍空白/引号形态差异；短引用不足4实义字须整条等值，防否定句断章；纯标点拒绝），未命中直接拒绝合入（无原话不允许使用）；时间维度：命中消息的 createdAt 必须严格晚于 PR 创建时间，过期授权（针对更早 PR 的原话，含重放/注入区历史消息）一律拒绝；通用短话术（实义字 <6）不含目标 PR 号同样拒绝并引导带 PR 号重试. 卡片确认必须有服务端来源且绑定准确 repo 和 PR；引用确认显示的「编号合入」，并显式传 repo。仅有回执正文不作授权源. 授权原话落审计双通道（linked_resources + 日志，附命中锚点），伪造留痕可追责.",
    parameters: {
      type: "object",
      properties: {
        prNumber: { type: "number", description: "PR 编号" },
        partnerApproval: { type: "string", description: "搭档授权原话（必填，原样引用，不得转述/概括/编造）。机械校验：必须逐字命中搭档历史消息的连续片段（引一次说过的原话，如「1095合入」），推断/拼接/转述文本会被拒绝" },
        strategy: { type: "string", enum: ["squash", "merge", "rebase"], description: "合入策略，缺省 squash（本仓惯例）" },
        repo: { type: "string", description: "目标仓库（跨仓必带）：owner/name 或整条 PR URL（如 example-org/example-repo 或 https://github.com/example-org/example-repo/pull/123）。缺省 = 进程工作目录所属仓，其他仓库的 PR 不带此参数必 404" },
      },
      required: ["prNumber", "partnerApproval"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const prNumber = params.prNumber as number;
      const partnerApproval = (params.partnerApproval as string)?.trim();
      const strategy = ((params.strategy as string) || "squash");
      if (!prNumber || prNumber <= 0) {
        return errorResponse("[错误] prNumber 必须是正整数");
      }
      // 跨仓解析：owner/name 或整条 PR URL；URL 形态带号时与 prNumber 核对防错配
      const { repo, terminal: repoTerminal } = resolveMergeTarget(params, prNumber);
      if (repoTerminal) return repoTerminal;
      if (!partnerApproval) {
        return errorResponse("[错误] partnerApproval 为空——必须原样引用搭档的授权原话。搭档尚未拍板时先呈终审简报（决策简报卡），不得调用本工具。");
      }
      const gate = await checkPrMergeable(prNumber, repo);
      if ("terminal" in gate) return gate.terminal;
      // 原话校验闸（物理闸）——逐字命中搭档历史消息才放行，否则拒绝；
      // 位于 PR 状态门之后、审计/执行之前——未命中不执行 merge；起拒绝也落审计（REJECTED approval_not_found）+ warn 日志。
      const approvalCheck = await verifyPartnerApproval(ctx, partnerApproval, { number: prNumber, repo });
      if ("error" in approvalCheck) {
        logger?.warn(`[merge_pr] AUTHORIZATION_REJECTED approval_not_found prNumber=${prNumber} otter=${ctx.otterId} partnerApproval=${JSON.stringify(partnerApproval)}`);
        // 拒绝补审计（判定不变）；子形态由 userMessage 区分，审计码统一
        const notFoundBrief = "引用文本未逐字命中搭档历史消息（含查询 fail-closed / 无实义内容形态）";
        await writeMergeAudit(ctx, logger, { prNumber, strategy, partnerApproval, rejected: { reasonCode: "approval_not_found", reasonBrief: notFoundBrief }, repo });
        return approvalCheck.error;
      }
      // 时间维度闸 + 通用短话术闸（方案 A + C）：过期授权/短话术误配一律拒绝（细节见 checkApprovalGates）。
      const gateRejection = checkApprovalGates(ctx, logger, {
        prNumber,
        partnerApproval,
        approvalAt: approvalCheck.hit.createdAt,
        prCreatedAt: gate.createdAt,
      });
      if (gateRejection) {
        // 闸拒绝落审计（含命中锚点——过期授权重放最需证据面）
        await writeMergeAudit(ctx, logger, {
          prNumber, strategy, partnerApproval,
          approvalAnchor: approvalCheck.hit,
          rejected: { reasonCode: gateRejection.reasonCode, reasonBrief: gateRejection.userMessage.slice(0, 120) },
          repo,
        });
        return errorResponse(gateRejection.userMessage);
      }
      // 检视闭环闸 → 审计 → merge（抽出控 execute 复杂度）。
      return performMerge(ctx, logger, {
        prNumber,
        strategy,
        partnerApproval,
        approvalAnchor: approvalCheck.hit,
        repo,
      });
    },
  };
}

function createDissolveOtterTool(ctx: ToolContext): AgentTool {
  return {
    name: "dissolve_otter",
    description: "解散指定 Otter. When: 召唤者按 otter-summon 核实本对话、本任务的临时小獭已交接、无在途或排队工作且无需保留时，收尾直接解散；搭档明确指示清理同一合格目标，不再索取批准。Not for: 取消在途工作或清理工作树；保留身份换 session → restart_otter. Output: 退场或保留回执；有待处理或状态不能确证就保留，不要改用强制手段。退场成功再用 get_active_participants 回查。GOTCHA: 原执行体不可恢复；会话归档，不删除历史。BOUNDARY: 仅本对话本人召唤的临时小獭；不可解散自己、大獭或跨对话目标。",
    parameters: {
      type: "object",
      properties: {
        otterId: { type: "string", description: "要解散的 Otter ID" },
      },
      required: ["otterId"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const targetOtterId = params.otterId as string;
      if (targetOtterId === ctx.otterId) {
        return errorResponse("[错误] 不能解散自己。Otter 无法自我溶解。");
      }
      // 同对话范围守卫——只允许解散当前对话的在场参与者，
      // 防跨对话误杀（2026-11-16 端云大獭误解散三省吾身大獭事故）。
      // 小獭/召唤者的归属、队列终态和退场提交在例行退场用例中再次核实。
      const participants = await ctx.client.conversation.participant.getActive(ctx.conversationId);
      const target = participants.find(p => p.otterId === targetOtterId);
      if (!target) {
        return errorResponse(`[错误] 目标獭 ${targetOtterId} 不在当前对话在场名单，拒绝跨对话解散。`);
      }
      try {
        const warnings = await ctx.client.otter.dissolve(targetOtterId, { callerOtterId: ctx.otterId, conversationId: ctx.conversationId });
        const warning = warnings?.length ? `（警告：${warnings.join("；")}）` : "";
        return textResponse(`Otter ${targetOtterId} dissolved${warning}`);
      } catch (err) {
        if (err instanceof DomainError) return errorResponse(`[错误] ${err.message}`);
        throw err;
      }
    },
  };
}

/** + : 自重启循环防护——当前 session 是否由自重启创建且无用户消息介入（tool 层第一道防线）
 *  意图来源维度：session 由自重启创建后，若搭档发过新指令（senderType=user 消息晚于 startedAt），
 *  重启是正常运维 → 不拦；纯 LLM 自发（无用户消息介入）才是循环，拦。
 * 三件套：①时间衰减豁免（存活超 2h 不拦，同构 熔断健康窗口）
 *  ②判据查询重试一次（瞬时故障自愈）③降级落 healing event（判据失效可观测，不再静默）。
 *  Why 走 OtterToolClient 端口：tool 层无 queryMessage 依赖，复用 message 客户端的只读查询。
 * 窗口常量与介入判据收敛到 circuit-break-support 单点——tool 层包一层
 *  async wrapper 复用 hasUserMessageSince（重试/降级语义同源），窗口常量 import 导出值，不再双定义。 */
import { SELF_RESTART_LOOP_WINDOW_MS, hasUserMessageSince } from '../circuit-break-support';
async function isSelfRestartLoop(ctx: ToolContext, healingRepo?: HealingEventRepository): Promise<boolean> {
  if (!healingRepo) return false;
  const activeSession = await ctx.client.otter.getActiveSession(ctx.otterId).catch(() => null);
  if (!activeSession) return false;
  const events = await healingRepo.findRecentByOtter(ctx.otterId, 'self_restart', 20);
  const selfRestartCreated = events.some(e => {
    const ectx = e.context as { newSessionId?: string } | null;
    return ectx?.newSessionId === activeSession.id;
  });
  if (!selfRestartCreated) return false;
  // 时间衰减豁免——防循环只需防「紧邻连环」（分钟级），
  // 2h 后仍在工作的 session 不是循环。兕住判据失效类故障（9/28 现场：5h 前的自重启产物被拦）。
  const sessionAgeMs = Date.now() - Date.parse(activeSession.startedAt);
  if (sessionAgeMs > SELF_RESTART_LOOP_WINDOW_MS) return false;
  // 用户介入检测——复用 invoker 层共享判据（收敛，重试一次 +
  // 重试后仍失败降级为无介入（维持拦截，保守）+ 降级事件落 healing 台账，不再静默）。
  const intervened = await hasUserMessageSince(
    async () => {
      const lastUsers = await ctx.client.conversation.entry.getEntries(ctx.conversationId, { entryType: 'user', limit: 1 });
      return lastUsers[0] ?? null;
    },
    activeSession.startedAt,
    {
      // 降级可观测——重试后仍失败，落 healing event（判据失效不再静默）。
      // 与 invoker 层降级语义同源，仅 context.layer 标记防织层归属。
      onDegrade: async (err, isFinal) => {
        if (!isFinal) return;
        await healingRepo.create({
          id: crypto.randomUUID(),
          messageId: ctx.currentInvokeId ?? ctx.currentMessageId,
          conversationId: ctx.conversationId,
          otterId: ctx.otterId,
          errorType: 'tool_failure',
          severity: 'low',
          description: '自重启用户介入判据查询降级（重试后仍失败），维持拦截——判据失效留痕（排查 entries 查询链路）',
          suggestion: '排查 entries 查询链路健康；若为搭档显式重启被拦，可从 UI 手动重启',
          context: { sessionId: activeSession.id, layer: 'tool', error: String(err) },
          status: 'open',
          resolution: null,
          createdAt: new Date().toISOString(),
          resolvedAt: null,
        }).catch(() => { /* 落账失败不阻断拦截判定 */ });
      },
    },
  );
  if (intervened) return false;
  return true;
}

/** restart_otter 工具。小獭只能重启自己，大獭可重启任意 otter。 */
// eslint-disable-next-line max-lines-per-function -- synthesizePast 参数 +3 行（61/60）
function createRestartOtterTool(ctx: ToolContext, healingRepo?: HealingEventRepository): AgentTool {
  return {
    name: "restart_otter",
    description: "重启指定 Otter 的獭生——封存当前 Session（前世），以全新上下文开启新一世. When: Otter 上下文污染需要重置 / 退化熔断触发 / 显式要求重启. Not for: 解散 Otter（销毁身份）→ dissolve_otter. Output: 新 Session ID 确认. GOTCHA: **前世 session 封存不可逆**——前世记录靠交接档案（引擎叙事合成 + 机械供料）注入新世，jsonl 文件保留可审计. TIP: 手动交接时 summary 按交接摘要模板填写——模板与填写要点见特性文档「system-md-entropy-reduction」附录 B（docs/features/ 下按 slug grep 文件名唯一命中，内容或记忆检索亦可定位）. BOUNDARY: 访问控制——小獭只能重启自己，大獭可重启任意 Otter.",
    parameters: {
      type: "object",
      properties: {
        otterId: {
          type: "string",
          description: "要重启的 Otter ID。省略或为空则重启自己。大獭可传入任意 Otter ID。",
        },
        summary: {
          type: "string",
          description: "交接意图书（自总结）：为什么重启、新世该干什么。作为独立层原样保留在新世起始档案（不转述），同时作为引擎合成的意图原料。",
        },
        modelAlias: {
          type: "string",
          description: "新模型别名（可选）。配额耗尽时可切换到其他模型。不传则保持当前模型。可选值见身份提示中的模型列表。",
        },
        synthesizePast: {
          type: "boolean",
          description: "是否由引擎合成前世叙事档案（默认 true）。false = 跳过 LLM 合成，新世档案 = 自总结 + 机械供料（谱系/文件轨迹/状态盘点/近期保留段）。前世无对话（如首哑复活）时传 false 省一次无效合成。",
        },
      },
      required: [],
    },
    // eslint-disable-next-line complexity -- +modelAlias 校验 + hasModel 前置检查
    execute: async (_id: string, params: Record<string, unknown>) => {
      const targetOtterId = (params.otterId as string) || ctx.otterId;
      const summary = params.summary as string | undefined;
      const modelAlias = params.modelAlias as string | undefined;
      // 层积岩清理：默认值收敛 HANDOFF_SYNTHESIZE_PAST_DEFAULT 单点。
      //  显式 boolean 收窄：params 是 Record<string, unknown>，boolean schema 已校验，cast 安全。
      const synthesizePast = (params.synthesizePast as boolean | undefined) ?? HANDOFF_SYNTHESIZE_PAST_DEFAULT;

      // 访问控制：获取调用者类型
      const self = await ctx.client.otter.getById(ctx.otterId);
      const isSmallOtter = self?.type === "small";

      // 小獭只能重启自己
      if (isSmallOtter && targetOtterId !== ctx.otterId) {
        return errorResponse("[错误] 小獭只能重启自己的獭生，不能重启其他 Otter。");
      }

      // 校验目标 otter 存在性（避免孤儿 session 或 FK violation）
      const target = await ctx.client.otter.getById(targetOtterId);
      if (!target) {
        return errorResponse(`[错误] 目标 Otter ${targetOtterId} 不存在或已解散。`);
      }

      // 校验 modelAlias 合法性
      if (modelAlias && modelAlias.trim().length > 0 && ctx.modelPool && !ctx.modelPool.hasModel(modelAlias)) {
        const available = ctx.modelPool.describeModels().map(m => m.alias).join(", ");
        return errorResponse(`[错误] 未知的模型别名「${modelAlias}」。可用模型：${available}`);
      }

      // 自重启循环防护（第一道防线）。
      // Why 在 tool 层拦截而非 agent-invoker 层：LLM 调用 restart_otter(self) 时立即返回错误，
      // 避免设置 pendingRestart 后再由 invoker 层拦截——tool 层拦截更早、更省 token。
      if (targetOtterId === ctx.otterId && await isSelfRestartLoop(ctx, healingRepo)) {
        return errorResponse('[系统保护] 当前 session 已由自重启创建且未检测到新的用户指令（距上次自重启不足 2h），不允许连续自重启。如确需重启：请搭档从 UI 手动重启，或新开对话重派任务。');
      }

      // 自重启时延迟执行——session.prompt() 是原子的，
      // 中途 restart 会打断 LLM 生成。标记 pending，prompt 完成后由 PiSessionFactory 执行。
      if (targetOtterId === ctx.otterId) {
        ctx.pendingRestart = { conversationId: ctx.conversationId, summary, modelAlias, synthesizePast };
        return textResponse(
          `已标记重启当前獭生。当前发言完成后将自动执行。` +
          (summary ? ` 交接意图书：${summary}` : '') +
          (modelAlias ? ` 切换模型至：${modelAlias}` : '') +
          (synthesizePast ? ' 前世叙事档案将由引擎合成' : ' 跳过前世叙事合成（仅机械档案）')
        );
      }

      // 重启别人：直接执行（不涉及自身 session）
      // synthesizePast 透传统一交接管线（otter client → manageSession.restartSession 域层 reason）
      const session = await ctx.client.otter.restart(targetOtterId, summary, modelAlias, synthesizePast, ctx.conversationId);
      return textResponse(`Otter ${targetOtterId} 已重启獭生。新 Session ID: ${session.id}` + (modelAlias ? `，模型切换至：${modelAlias}` : ''));
    },
  };
}

/** PR 呈递三件套守卫（登记侧）：pr 登记记入回合寄存器（确认呈递信号——yield
 *  不变量二据此核「裸链独占段」）；fact 含 PR URL 引导改 pr 类型（原事故
 *  「仅摘要卡」形态的登记侧入口）。回执提醒不阻断登记（引导式，非拒绝）。 */
function prRemindGuardNoteOnLink(ctx: ToolContext, resourceType: string, params: Record<string, unknown>): string {
  try {
    if (resourceType === "pr" && params.url) recordRegisteredPr(ctx, params.url as string);
    if (resourceType === "fact") {
      const hint = factPrUrlHint(params);
      if (hint) return `\n${hint}`;
    }
  } catch {
    // best-effort：守卫记录失败不影响登记主路径
  }
  return "";
}

function createLinkedResourceTool(ctx: ToolContext): AgentTool {
  return {
    name: "create_linked_resource",
    description: "创建链接资源（统一产物模型）. When: 记录关键决策/事实/PR/worktree/分支/file/url/游戏牌局等产物. Not for: 普通对话回复 → 直接 speak. Output: 资源 ID + 状态 + group. GOTCHA: fact 类型 ≤ 500 字符；长内容（方案、设计文档）必须先用 write 写文件再创 file 资源指向路径；pr/worktree/branch 类型必须带 groupId=分组键（否则报错）：跟随目标仓编号体系——目标仓定义了特性编号原样用它，无编号体系时用工作键（track_work 的 workId 或 wk: 前缀键）；game 类型 url 必须为 /mahjong/<房间号> 相对路径（绝对 URL/外部站点永拒）. BOUNDARY: conversationId 和 linkedBy 由系统注入. TIP: 资源只走状态流转不删除——记录类动作完成后不再链式触发后续.",
    parameters: {
      type: "object",
      properties: {
        resourceType: { type: "string", description: "资源类型：fact（文本事实）, pr, worktree, branch, file, url, game（游戏内嵌：url 必须为本应用牌局路由相对路径 /mahjong/<房间号>，如 /mahjong/sanma-embed-test——中间栏渲染为展开即玩的游戏卡；外部 URL/绝对 URL 永不内嵌，写入硬拒）" },
        url: { type: "string", description: "资源 URL 或路径（非 fact 类型必填）" },
        content: { type: "string", description: "事实文本内容（fact 必填，≤500 字符的简短摘要）" },
        title: { type: "string", description: "资源标题" },
        category: { type: "string", description: "分类标签（fact 类型可选）" },
        groupId: { type: "string", description: "分组键：跟随目标仓编号体系——目标仓定义了特性编号（如 F 开头格式）原样用它；无编号体系时用工作键（track_work 的 workId 或 wk: 前缀工作键）。pr/worktree/branch 类型必填" },
      },
      required: ["resourceType"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      // 受限外部会话不得写全局产物库（产物入库会同时写记忆索引，越出本对话边界）。
      // 外部档工具面本就无此工具，这层是防未来白名单添加时的 fail-closed 断言。
      if (ctx.externalRestricted === true) {
        return errorResponse("[错误] 受限外部会话不能创建链接资源。");
      }
      const resourceType = (params.resourceType as string | undefined) ?? "url";
      if (resourceType === "fact") {
        if (!params.content || (params.content as string).trim().length === 0) {
          return errorResponse("[错误] resourceType 为 'fact' 时，content 不能为空。请提供事实文本内容。");
        }
        const content = params.content as string;
        if (content.length > FACT_CONTENT_MAX_LENGTH) {
          return errorResponse(`[错误] ${FACT_CONTENT_TOO_LONG_MESSAGE}`);
        }
      } else {
        if (!params.url || (params.url as string).trim().length === 0) {
          return errorResponse(`[错误] resourceType 为 '${resourceType}' 时，url 不能为空。请提供资源 URL 或路径。`);
        }
      }
      // pr/worktree/branch 是特性交付产物，漏传 groupId 会让 list_artifacts
      // 按组检索落空（gssf/ptun 两次检视才补的案例）。与 domain 层 validateGroupIdRequired
      // 同口径（双层校验先例：fact 长度）。纯空白视为漏传。
      if (GROUP_ID_REQUIRED_TYPES.has(resourceType)) {
        const groupId = params.groupId as string | undefined;
        if (!groupId || groupId.trim().length === 0) {
          return errorResponse(`[错误] ${GROUP_ID_REQUIRED_MESSAGE_PREFIX}。漏传会让 list_artifacts 按组检索落空（已有两次事故案例）。请先用 list_artifacts 或 search_memory 查找当前工作对应的分组键（目标仓特性编号或工作键）。`);
        }
      }
      const resource = await ctx.client.resource.link({
        conversationId: ctx.conversationId,
        url: params.url as string | undefined,
        content: params.content as string | undefined,
        category: params.category as string | undefined,
        title: params.title as string | undefined,
        linkedBy: ctx.otterId,
        resourceType,
        groupId: params.groupId as string | undefined,
      });
      const guardNote = prRemindGuardNoteOnLink(ctx, resourceType, params);
      return textResponse(
        `Linked resource created: ${resource.id} (type=${resource.resourceType}, status=${resource.status}, group=${resource.groupId})${guardNote}`,
      );
    },
  };
}

/** get_memory_detail: 获取指定记忆条目的完整内容（渐进式披露第二阶段，支持批量） */
function createGetMemoryDetailTool(ctx: ToolContext): AgentTool {
  return {
    name: "get_memory_detail",
    description: "渐进式披露第二阶段：按 ID 获取记忆条目完整内容. When: search_memory(summary) 扫到相关条目后取全文. Not for: 跳过 search_memory 直接用（ID 无来源）. Output: 记忆条目全文（批量支持）. TIP: 默认走 search_memory → get_memory_detail 两步，不要跳过首步.",
    parameters: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          description: "记忆条目 ID 列表（从 search_memory 返回结果中获取）",
        },
      },
      required: ["ids"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const ids = params.ids as string[];
      const entries = await ctx.client.memory.getDetails(ids);
      return textResponse(JSON.stringify(entries));
    },
  };
}

/** belief 工具面四件（record/verify/reject/supersede）。 */
function createRecordBeliefTool(ctx: ToolContext): AgentTool {
  return {
    name: "record_belief",
    description: `现场记录一条主动记忆（belief）——搭档喜好（preference）或獭自己推断的当前认识（state）。必须带精确出处（anchors=消息/文档条目 ID），机器四维校验挡无源：空/ID 不存在/非搭档原话/无推断依据均拒收。新条目以 recorded 出生，检索标 [未核实]；发现旧认识错了可带 supersedes 提议即时降权（旧条目迁 superseded + 建边）。When: 干活中识别出搭档喜好（“我习惯用 X”）或旧认识需要纠正时。Not for: 长期规则/边界（走系统提示词，仅搭档显式确认才写，不能记成 belief）。`,
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["preference", "state"], description: "preference=搭档喜好（只能锚搭档原话）；state=獭推断的当前认识（必须给 inferredFrom 依据）" },
        content: { type: "string", description: "belief 正文（≤500 字符，超长拒收）" },
        anchors: { type: "array", items: { type: "string" }, description: "出处锚点：本 belief 依据的原始消息/文档条目 ID（非空；preference 必须搭档原话）" },
        inferredFrom: { type: "array", items: { type: "string" }, description: "state 类必填：推断依据条目 ID" },
        supersedes: { type: "string", description: "可选：被本 belief 取代的旧 belief 条目 ID（旧条目迁 superseded 并建边降权）" },
      },
      required: ["kind", "content", "anchors"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      try {
        const result = await ctx.client.memory.recordBelief({
          kind: params.kind as "preference" | "state",
          content: params.content as string,
          anchors: (params.anchors as string[]).map(String),
          inferredFrom: params.inferredFrom as string[] | undefined,
          supersedes: params.supersedes as string | undefined,
          conversationId: ctx.conversationId,
          partnerUserId: ctx.partnerUserId ?? "user", // Web 缺省 user；IM 由装配层注入 owner id
          createdBy: ctx.otterId,
        });
        return textResponse(JSON.stringify(result));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 带 supersedes 时：RecordBelief 已落库、markReplaced 失败 → 部分成功，披露防盲重试
        const hint = params.supersedes
          ? "（新 belief 可能已写入但取代关系未建立——重试前先 search_memory 查重，或用 link_memory 手工补 supersedes 边）"
          : "";
        return errorResponse(`belief 写入失败：${msg}${hint}`);
      }
    },
  };
}

/** 解析范围档字符串并验语义（fail-closed 纯函数）：语法损坏/字段缺失/非法时间/倒挂
 * 一律拒——Date.parse(undefined)=NaN 使比较恒 false 会放行任意条目（首轮审视发现）。 */
function parseSnapshotRangeRaw(raw: string): { after: string; through: string } | null {
  let parsed: { after?: unknown; through?: unknown };
  try {
    parsed = JSON.parse(raw) as { after?: unknown; through?: unknown };
  } catch {
    return null;
  }
  const afterMs = typeof parsed?.after === "string" ? Date.parse(parsed.after) : Number.NaN;
  const throughMs = typeof parsed?.through === "string" ? Date.parse(parsed.through) : Number.NaN;
  if (Number.isNaN(afterMs) || Number.isNaN(throughMs) || afterMs > throughMs) return null;
  return { after: parsed.after as string, through: parsed.through as string };
}

/** 快照范围解析与校验（fail-closed）：读獭 context 的范围档并验语义。 */
async function resolveSnapshotRange(
  ctx: ToolContext,
): Promise<[{ after: string; through: string }, null] | [null, string]> {
  let store: Record<string, string>;
  try {
    store = await ctx.client.context.get(ctx.otterId, NIGHT_REVIEW_RANGE_CONTEXT_KEY);
  } catch (err) {
    return [null, `快照范围档案读取失败：${err instanceof Error ? err.message : String(err)}`];
  }
  const raw = store[NIGHT_REVIEW_RANGE_CONTEXT_KEY];
  if (!raw) {
    return [null, "本会话无快照范围（非夜审编排召唤）——belief 状态迁移仅限夜间审视编排内进行"];
  }
  const range = parseSnapshotRangeRaw(raw);
  if (range === null) {
    return [null, `快照范围档案损坏或语义非法（${NIGHT_REVIEW_RANGE_CONTEXT_KEY}）`];
  }
  return [range, null];
}

/** belief 三迁移工具（首建、以 night-reviewer 白名单重建，后续夜审编排阶段加快照范围校验——
 * 设计依据 v4 「出处 ID 存在且在当日快照范围内」：
 *  范围从夜审獭 otter context 的 night_review_range 读取（编排召唤时写入；白名单无
 *  set_context，LLM 无法篡改），无此 key 即拒（fail-closed：非编排召唤的獭无从获得迁移权）。 */
function buildBeliefMigrationTool(
  ctx: ToolContext,
  name: "belief_verify" | "belief_reject" | "belief_supersede",
  to: "verified" | "disputed",
): Pick<AgentTool, "description" | "parameters" | "execute"> {
  const desc: Record<typeof name, string> = {
    belief_verify: "核实 recorded belief → verified（检索标 [已核实]）。仅夜间审视獭核实原文后调用。",
    belief_reject: "打回 belief → disputed（检索标 [存疑]，重新入审）。原文与正文不吻合即打回。",
    belief_supersede: "标记 belief 过期 → superseded（旧条目保留、降权、可回滚，不删）。",
  };
  return {
    description: `${desc[name]} When: 夜间审视/现场纠错时。BOUNDARY: 只做状态迁移，改不了条目内容；仅限快照范围内创建的条目；superseded 为终态无出边。`,
    parameters: {
      type: "object",
      properties: {
        entry_id: { type: "string", description: "目标 belief 条目 ID" },
      },
      required: ["entry_id"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      try {
        const entryId = params.entry_id as string;
        // 快照范围校验（fail-closed）：无范围档/损坏/语义非法即拒（首轮审视发现的
        // 语义分支补全）；目标条目 createdAt 须落在闭区间内——范围由编排层写入，不受提示词约束。
        const [range, rangeError] = await resolveSnapshotRange(ctx);
        if (rangeError !== null) return errorResponse(`${name} 拒绝：${rangeError}`);
        const target = await ctx.client.memory.getById(entryId);
        if (!target) {
          return errorResponse(`${name} 失败：目标条目不存在（${entryId}）`);
        }
        // createdAt 缺失（装配未回填）同样 fail-closed 拒——快照校验不仓促放行
        const createdMs = target.createdAt !== undefined ? Date.parse(target.createdAt) : Number.NaN;
        if (Number.isNaN(createdMs)
          || createdMs < Date.parse(range.after)
          || createdMs > Date.parse(range.through)) {
          return errorResponse(
            `${name} 拒绝：目标条目 createdAt（${target.createdAt ?? "缺失"}）不在快照范围 [${range.after}, ${range.through}] 内`,
          );
        }
        if (name === "belief_supersede") {
          const r = await ctx.client.memory.markBeliefExpired(params.entry_id as string);
          return textResponse(JSON.stringify(r));
        }
        const r = await ctx.client.memory.transitionBelief({ entryId: params.entry_id as string, to });
        return textResponse(JSON.stringify(r));
      } catch (err) {
        return errorResponse(`${name} 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

function createVerifyBeliefTool(ctx: ToolContext): AgentTool {
  const base = buildBeliefMigrationTool(ctx, "belief_verify", "verified");
  return {
    name: "belief_verify",
    description: base.description,
    parameters: base.parameters,
    execute: base.execute,
  };
}

function createRejectBeliefTool(ctx: ToolContext): AgentTool {
  const base = buildBeliefMigrationTool(ctx, "belief_reject", "disputed");
  return {
    name: "belief_reject",
    description: base.description,
    parameters: base.parameters,
    execute: base.execute,
  };
}

function createSupersedeBeliefTool(ctx: ToolContext): AgentTool {
  const base = buildBeliefMigrationTool(ctx, "belief_supersede", "disputed");
  return {
    name: "belief_supersede",
    description: base.description,
    parameters: base.parameters,
    execute: base.execute,
  };
}

/** belief 工具集（record + verify/reject/supersede）——
 * 三个迁移工具回归注册，但仅 night-reviewer 白名单可见
 *  （session-helpers BELIEF_MIGRATION_TOOLS 排除集兜底：big "*" 与小 small memory 组均剔除）。 */
/** 搭档否决打回执行体（夜审编排阶段补全）：recorded/verified → disputed 单向。
 *  与三迁移工具的区别：①无快照范围约束（打回对象可以是任何历史 belief，否决权
 *  不受夜审区间限制）；②不在排除集——对 big 开放（fyi 否决锚的落地通道，大獭
 *  按搭档「打回 M-xxx」的裁决调用）；③不给核实权——只能打回不能 verify，
 *  「verified 必须来自独立审视」的信任模型不变（状态机本就预留
 *  recorded→disputed/verified→disputed 的搭档否决边）。 */
function createDisputeBeliefTool(ctx: ToolContext): AgentTool {
  return {
    name: "belief_dispute",
    description: "打回 belief → disputed（检索标 [存疑]，重新入审）。仅限搭档否决场景：夜审变更集 fyi 的 matter 被搭档打回时，把对应 belief 迁 disputed。BOUNDARY: 只打回不核实（verified 只能来自夜间审视）；无快照范围限制。",
    parameters: {
      type: "object",
      properties: {
        entry_id: { type: "string", description: "目标 belief 条目 ID（可从夜审变更集 fyi 或 matter payload 取）" },
      },
      required: ["entry_id"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      try {
        const r = await ctx.client.memory.transitionBelief({ entryId: params.entry_id as string, to: "disputed" });
        return textResponse(JSON.stringify(r));
      } catch (err) {
        return errorResponse(`belief_dispute 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

function createBeliefTools(ctx: ToolContext): AgentTool[] {
  return [
    createRecordBeliefTool(ctx),
    createVerifyBeliefTool(ctx),
    createRejectBeliefTool(ctx),
    createSupersedeBeliefTool(ctx),
    // 搭档否决打回（不在 BELIEF_MIGRATION_TOOLS 排除集：big 可见、small 的 memory 组
    // 未列入故不可见、night-reviewer 白名单显式五件不含它——打回权只在大獭手里）
    createDisputeBeliefTool(ctx),
  ];
}

/** link_memory — LLM 声明两个记忆条目之间的关系 */
function createLinkMemoryTool(ctx: ToolContext): AgentTool {
  return {
    name: "link_memory",
    description: `声明两个记忆条目之间的关系. When: 你判断两条记忆有产出/引用/取代/相关关系时调用——典型时机：文档创建完成后（当前讨论 produced 本文档）、回答引用了历史决策时（当前发言 references 历史条目）、发现跨会话同主题时（relates-to）. type: produced(A产出B, 如消息催生文档)/references(A引用B)/supersedes(A取代B)/relates-to(双向相关). 关系一旦声明可被 get_related 遍历拼链. BOUNDARY: 不能对文档 chunk（feature_chunk/research_chunk）建边——sync 会替换 chunk 导致边丢失；消息/文档 summary/fact 均可. 幂等：同 from+to+type 重复调用返回已存在 id.`,
    parameters: {
      type: "object",
      properties: {
        from_id: { type: "string", description: "起点记忆条目 ID" },
        to_id: { type: "string", description: "终点记忆条目 ID" },
        type: {
          type: "string",
          enum: ["produced", "references", "supersedes", "relates-to"],
          description: "produced=A产出B | references=A引用B | supersedes=A取代B | relates-to=双向相关",
        },
        note: { type: "string", description: "关系备注（可选，如'这段讨论催生了F文档X的实现决策'）" },
      },
      required: ["from_id", "to_id", "type"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      try {
        const result = await ctx.client.memory.linkMemory(
          {
            fromId: params.from_id as string,
            toId: params.to_id as string,
            edgeType: params.type as "produced" | "references" | "supersedes" | "relates-to",
            note: params.note as string | undefined,
          },
          ctx.otterId,
        );
        return textResponse(JSON.stringify({ edgeId: result.edgeId, linked: true }));
      } catch (err) {
        return errorResponse(`建边失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

/** get_related — BFS 遍历关系图，返回结构化 path */
function createGetRelatedTool(ctx: ToolContext): AgentTool {
  return {
    name: "get_related",
    description: `从一个记忆条目出发遍历关系图，拼证据链/因果链/发展链. When: 想知道'这事怎么来的/产出了什么/被什么取代/和什么相关'. Output: { related: [{entry, edgeType, edgeFromEntryId, depth}], provenance? }. 读链：direction=out（默认）每项=从 edgeFromEntryId 沿 edgeType 指向 entry；in 时 entry 是边起点（指向你的查询起点）. 顺链走：查'X 怎么来的'→ in+produced；查产出 → out+produced；查被谁取代 → in+supersedes；同主题 → relates-to（恒双向）. 发现未声明的关联用 link_memory 补上.`,
    parameters: {
      type: "object",
      properties: {
        entry_id: { type: "string", description: "起点记忆条目 ID" },
        depth: { type: "number", description: "BFS 遍历深度，默认 1（直接邻居），2=两跳" },
        types: {
          type: "array",
          items: { type: "string", enum: ["produced", "references", "supersedes", "relates-to"] },
          description: "过滤边类型（可选，不传则全部）",
        },
        direction: {
          type: "string",
          enum: ["out", "in"],
          description: "out=出边(A→谁,默认), in=入边(谁→A,如查谁催生了本文档)",
        },
        limit: { type: "number", description: "最大结果数，默认 20" },
      },
      required: ["entry_id"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const results = await ctx.client.memory.getRelated({
        entryId: params.entry_id as string,
        depth: params.depth as number | undefined,
        edgeTypes: params.types as EdgeType[] | undefined,
        direction: params.direction as "out" | "in" | undefined,
        limit: params.limit as number | undefined,
      });
      // 若起点是 feature/research 文档，附带 provenance（催生它的对话消息）
      // 审视二轮：输出 schema 统一为 { related, provenance? }——消二态，LLM 不用面对两种结构
      const provenance = await ctx.client.memory.getDocProvenance(params.entry_id as string);
      return textResponse(JSON.stringify({
        related: results,
        ...(provenance.conversationId ? { provenance } : {}),
      }));
    },
  };
}

/** 审视二轮: sync_docs — 写完文档立即同步入库（不等重启） */
function createSyncDocsTool(ctx: ToolContext): AgentTool {
  return {
    name: "sync_docs",
    description: `同步特性/研究文档入库. When: 刚写完或修改了 docs/features/ 或 docs/research/ 下的文档——不调的话要等系统重启才会入库（search_memory 搜不到、provenance 不可查）. Output: { synced, updated, skipped, archived, errors, errorDetails } 同步统计；errors 为全量计数，errorDetails 为文件级明细（[{file, error}]，上限 50 条——计数大于明细条数即有截断，全量见服务日志）. TIP: 写完文档后建议顺手 sync_docs + link_memory（当前讨论 produced 本文档），文档立即可检索且关系链成型. BOUNDARY: 在 worktree 里写文档时必须传 root_dir=worktree 绝对路径（默认扫主仓根，扫不到 worktree 里刚写的文档）；并发调用会返回'同步进行中'，稍后重试即可.`,
    parameters: {
      type: "object",
      properties: {
        root_dir: { type: "string", description: "扫描根目录绝对路径。在 worktree 中写文档时传 worktree 路径（如 /path/to/.otter/worktrees/xxx）；不传默认主仓根" },
        file_path: { type: "string", minLength: 1, description: "可选。相对于扫描根目录的一个 docs/features/ 或 docs/research/ 下的 .md 路径。结果仅含该文件，不做全仓对账或归档；省略时仍全量同步。" },
      },
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const filePath = params.file_path;
      if (filePath !== undefined && typeof filePath !== "string") {
        return errorResponse("[错误] file_path 必须是字符串");
      }
      try {
        const stats = await ctx.client.docs.sync(params.root_dir as string | undefined, filePath);
        return textResponse(JSON.stringify(stats));
      } catch (err) {
        return errorResponse(`[错误] 文档同步失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

/** unlink_memory — 删除关系边（纠错用） */
function createUnlinkEdgeTool(ctx: ToolContext): AgentTool {
  return {
    name: "unlink_memory",
    description: `删除一条关系边. When: 发现之前声明的 link_memory 有误（如类型搞错、方向搞反）. BOUNDARY: 删的是边不是条目本身. 幂等：删不存在的 edge_id 不报错.`,
    parameters: {
      type: "object",
      properties: {
        edge_id: { type: "string", description: "要删除的边 ID（从 link_memory 返回或 get_related 结果获取）" },
      },
      required: ["edge_id"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      try {
        await ctx.client.memory.unlinkEdge(params.edge_id as string);
        return textResponse(JSON.stringify({ deleted: true }));
      } catch (err) {
        return errorResponse(`删边失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

function createGetContextTool(ctx: ToolContext): AgentTool {
  return {
    name: "get_context",
    description: "获取当前 Otter 的上下文（key-value 存储）. When: 需要读取自己之前存的上下文（如任务进度、临时变量）. Output: 全部上下文或指定 key 的值. BOUNDARY: otterId 由系统注入，只读自己的上下文. TIP: 不传 key 返回全部.",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: "上下文 key（可选，不传返回全部）" },
      },
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const context = await ctx.client.context.get(
        ctx.otterId,
        params.key as string | undefined,
      );
      return textResponse(JSON.stringify(context));
    },
  };
}

function createSetContextTool(ctx: ToolContext): AgentTool {
  return {
    name: "set_context",
    description: "设置当前 Otter 的上下文键值对. When: 需要持久化任务进度/临时变量，供后续轮次读取. Not for: 长期记忆 → search_memory/create_linked_resource. Output: 设置成功确认. BOUNDARY: otterId 由系统注入. TIP: 适合存下轮要用的中间状态；多轮任务随手维护 task_status / next_step 两个 key（任务状态变化时更新前者，每完成一个子步骤更新后者）.",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: "上下文 key" },
        value: { type: "string", description: "上下文 value" },
      },
      required: ["key", "value"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      await ctx.client.context.set(
        ctx.otterId,
        params.key as string,
        params.value as string,
      );
      return textResponse(`Context set: ${params.key} = ${params.value}`);
    },
  };
}

// ── 术语库工具（2 个） ──

/** search_terminology: 在术语库中查找项目域内术语的定义 */
function createSearchTerminologyTool(ctx: ToolContext): AgentTool {
  return {
    name: "search_terminology",
    description: "在术语库中查找项目域内术语的定义. When: 搭档询问某词含义 / 需确认术语对齐时. Not for: 一般知识问答. Output: 术语定义 + 别名 + 分类 + 上下文. TIP: 频繁出现的不明词先查这里再问搭档.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "要查找的术语名称或相关描述" },
        limit: { type: "number", description: "最大结果数（默认 10）" },
      },
      required: ["query"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const results = await ctx.client.terminology.search(
        params.query as string,
        (params.limit as number) ?? 10,
      );
      if (results.length === 0) {
        return textResponse("未找到相关术语（搜索成功，零匹配——搭档可换关键词重试或 add_terminology 入库新术语）");
      }
      const entries = results.map((e) => ({
        term: e.term,
        definition: e.definition,
        aliases: e.aliases,
        category: e.category,
        context: e.context,
      }));
      return textResponse(JSON.stringify(entries));
    },
  };
}

/** add_terminology: 在术语库中记录新的项目域术语 */
function createAddTerminologyTool(ctx: ToolContext): AgentTool {
  return {
    name: "add_terminology",
    description: "在术语库中记录新的项目域术语. When: 搭档显式定义新术语（如「我们约定 X 表示 Y」）. Not for: 自己揣测术语 → 不入库. Output: 术语入库确认（含 ID）. GOTCHA: 必须搭档显式定义——自己揣测的术语会污染术语库.",
    parameters: {
      type: "object",
      properties: {
        term: { type: "string", description: "术语名称" },
        definition: { type: "string", description: "术语定义" },
        aliases: { type: "array", items: { type: "string" }, description: "别名列表（可选）" },
        category: { type: "string", description: "分类（可选）：实体、操作、机制等" },
        context: { type: "string", description: "上下文说明（可选）" },
      },
      required: ["term", "definition"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const entry = await ctx.client.terminology.addTerm({
        term: params.term as string,
        definition: params.definition as string,
        aliases: params.aliases as string[] | undefined,
        category: params.category as string | undefined,
        context: params.context as string | undefined,
      });
      return textResponse(`术语已记录: ${entry.term} (${entry.id})`);
    },
  };
}

function createDeleteContextTool(ctx: ToolContext): AgentTool {
  return {
    name: "delete_context",
    description: "删除当前 Otter 的指定上下文 key. When: 上下文过期 / 任务结束清理中间状态. Output: 删除确认. BOUNDARY: otterId 由系统注入. GOTCHA: 删除不可逆，确认 key 无用再删.",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", description: "要删除的上下文 key" },
      },
      required: ["key"],
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      await ctx.client.context.delete(ctx.otterId, params.key as string);
      return textResponse(`Context deleted: ${params.key}`);
    },
  };
}

function createGetActiveParticipantsTool(ctx: ToolContext): AgentTool {
  return {
    name: "get_active_participants",
    description: "获取当前对话所有活跃参与者. When: 需要知道场上有谁、可用什么名字传行动权. Output: otterId / otterName / status 列表. BOUNDARY: 只读不修改状态. conversationId 由系统注入. TIP: yield 的 to 用 otterName; invite/dissolve 用 otterId.",
    parameters: {
      type: "object",
      properties: {},
    },
    execute: async (_id: string, _params: Record<string, unknown>) => {
      const participants = await ctx.client.conversation.participant.getActive(ctx.conversationId);
      // modelAlias 由 usecase 批量预取后经 HTTP DTO 透传（后不再在 tool 层二次查询，
      // 原循环内逐个 getConfig 是 填充 DTO 前的旧路径，已冗余）
      const result = participants.map(p => ({
        otterId: p.otterId,
        otterName: p.otterName,
        status: p.status,
        ...(p.modelAlias ? { modelAlias: p.modelAlias } : {}),
      }));
      return textResponse(JSON.stringify(result));
    },
  };
}

/** （改造）：query_dispatch_ledger — 查询派工台账，大獭汇报前核对。
 *  状态为客观生命周期三态：created（就位待命）/ dispatched（已派工）/ dissolved（獭已解散）。
 * delta conversationId 不再兑底当前对话——缺省全表（与 web 端一致），
 *  大獭跨对话巡检用；传指定 ID 则限定单对话。 */
function createQueryDispatchLedgerTool(ctx: ToolContext): AgentTool {
  return {
    name: "query_dispatch_ledger",
    description: "查询派工台账. When: 大獭汇报任务状态前核对实际派工记录，消灭状态虚报；跨对话巡检时不传 conversationId 查全表. Output: 派工记录列表（otterName/task/状态/时间戳；状态为客观生命周期：created=就位待命、dispatched=已派工、dissolved=獭已解散，不含「任务完成」判断——完成真相看对话汇报）. BOUNDARY: 只读不修改状态.",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["created", "dispatched", "dissolved"],
          description: "按状态过滤（可选）",
        },
        otterId: {
          type: "string",
          description: "按小獭 ID 过滤（可选）",
        },
        conversationId: {
          type: "string",
          description: "按对话 ID 过滤（可选，缺省查全部对话——跨对话巡检用）",
        },
      },
    },
    execute: async (_id: string, params: Record<string, unknown>) => {
      const records = await ctx.client.dispatch.queryRecords({
        // 缺省 undefined = 全表（repo findByFilter 语义）；不兑底当前对话——
        // 与 web 端 controller 口径一致，大獭跨对话巡检能力对齐（delta）
        conversationId: params.conversationId as string | undefined,
        status: params.status as "created" | "dispatched" | "dissolved" | undefined,
        otterId: params.otterId as string | undefined,
      });
      return textResponse(JSON.stringify(records));
    },
  };
}

type ScheduledTaskToolDeps = ManageScheduledTask | {
  manage: ManageScheduledTask;
  pending: ScheduledTaskPendingItemRepository;
};

function appendWorkspaceTools(tools: AgentTool[], ctx: ToolContext, actionRunner?: ActionRunner): void {
  if (actionRunner) tools.push(...createWorkspaceTools(ctx, actionRunner));
}

function appendScheduledTaskTools(tools: AgentTool[], ctx: ToolContext, deps?: ScheduledTaskToolDeps): void {
  if (!deps) return;
  const manage = 'manage' in deps ? deps.manage : deps;
  tools.push(createCreateScheduledTaskTool(ctx, manage));
  if ('pending' in deps) {
    tools.push(createManageScheduledTaskPendingTool(ctx, new ManageScheduledTaskPending(deps.pending, manage.repo)));
  }
}

// eslint-disable-next-line max-lines-per-function -- 工具注册表天然长（belief 四件并入后超限）
export function createTools(ctx: ToolContext, healingRepo?: HealingEventRepository, logger?: Logger, actionRunner?: ActionRunner, scheduledTaskDeps?: ScheduledTaskToolDeps): AgentTool[] {
  const signalRepo = ctx.signalRepo;
  // matter 仓库经 ToolContext.matterRepo 注入（同 signalRepo 模式）
  const matterRepo = ctx.matterRepo;
  const tools: AgentTool[] = [
    createSpeakTool(ctx, healingRepo, logger),
    createYieldTool(ctx, healingRepo, logger),
    createWaitTool(ctx, actionRunner),
    createSearchMemoryTool(ctx),
    createCreateOtterTool(ctx, healingRepo),
    createDissolveOtterTool(ctx),
    createMergePrTool(ctx, logger),
    createRestartOtterTool(ctx, healingRepo),
    createLinkedResourceTool(ctx),
    createGetMemoryDetailTool(ctx),
    createLinkMemoryTool(ctx),
    createGetRelatedTool(ctx),
    createUnlinkEdgeTool(ctx),
    ...createBeliefTools(ctx),
    createSyncDocsTool(ctx),
    createGetMessageTool(ctx),
    createListMessagesTool(ctx),
    createSearchMessagesTool(ctx),
    createGetContextTool(ctx),
    createSetContextTool(ctx),
    createDeleteContextTool(ctx),
    createSearchTerminologyTool(ctx),
    createAddTerminologyTool(ctx),
    createListArtifactsTool(ctx),
    // find_pr_artifacts：跨对话 PR 登记精确查询。无条件注册（走 client→ManageKeyInfo），
    // 可见性由白名单控制——big "*" 自动含；small 组未列入（编排域查询权不下放）。
    createFindPrArtifactsTool(ctx),
    createUpdateArtifactStatusTool(ctx),
    createArchiveArtifactForReconciliationTool(ctx),
    createGetActiveParticipantsTool(ctx),
    createGetHtmlCardContractTool(),
    createQueryDispatchLedgerTool(ctx),
    // upload_device_file：显式上传通道（设备/本地文件 → 中枢附件存储）。
    // 注册条件 = 双依赖齐备（装配层注入）；缺任一则不出现，旧装配零变化。
    ...(ctx.attachmentUpload && ctx.resolveExecutionEnv ? [createUploadDeviceFileTool(ctx)] : []),
    // list_execution_machines：执行机资源池感知（deferred）。
    // 注册条件 = 数据源注入（装配层）；缺省不出现，旧装配零变化。
    ...(ctx.listExecutionMachines ? [createListExecutionMachinesTool(ctx)] : []),
    // get_rhi_score_history：健康分历史（health_snapshots 表，与 /api/health/score 同口径）。
    // 注册条件 = healthSnapshotRepo 注入（条件展开入数组不占语句额度）；白名单侧仅 big 可见。
    ...(ctx.healthSnapshotRepo ? [createGetRhiScoreHistoryTool(ctx, ctx.healthSnapshotRepo)] : []),
  ];
  /** 第五轮审视：manage_healing_events 此前未注册（pre-existing bug）——本 PR SYSTEM.md 显式引用了它，必须确保运行时可用 */
  if (healingRepo) {
    tools.push(createManageHealingEventsTool(ctx, healingRepo));
  }
  appendWorkspaceTools(tools, ctx, actionRunner);
  appendScheduledTaskTools(tools, ctx, scheduledTaskDeps);
  // stock_data / paper_trade 工具随能力整体移除（实验结论文档）
  // halt 工具（仅 signalRepo 注入时注册；编排大獭用——
  // small 型 whitelist 不含 halt_otter，天然隔离；query_signals 两型均可用）
  // unhalt_otter 解除工具（仅 big 型，同 halt_otter 编排域）
  if (signalRepo) {
    tools.push(createHaltOtterTool(ctx, signalRepo, logger));
    tools.push(createUnhaltOtterTool(ctx, signalRepo, logger));
    tools.push(createQuerySignalsTool(ctx, signalRepo));
    // 裁决写路径——resolve_signal 仅 big 型（裁决权在大獭，
    // 「程序化裁决义务」的代码落点）
    tools.push(createResolveSignalTool(ctx, signalRepo));
  }
  // RHI 信号处置工具（signals 表——triage_signal/list_rhi_signals）。
  // 注册条件 = rhiSignalRepo 注入；small/big 型均可用（日报獭处置段 + 面板后端都要调）。
  if (ctx.rhiSignalRepo) {
    tools.push(createTriageSignalTool(ctx, ctx.rhiSignalRepo));
    tools.push(createListRhiSignalsTool(ctx, ctx.rhiSignalRepo));
  }
  // 獭侧 matter 工具（待办板查/迁——空窗期通道 A 的执行载体）。
  // register_matter 补上「+」登记入口（准入路径 2）的执行载体——
  // 只把 RegisterMatter 接在 yield 打标（路径 1），板上登记回执无工具可达=死链（严重1）。
  // small/big 型均可用：list/register/transition 的权限由 usecase 守卫兜住
  // （register 只产 OPEN；transition 的 L2 闭环必须搭档确认）。注册条件 = matterRepo 注入。
  if (matterRepo) {
    tools.push(createListMattersTool(ctx, matterRepo));
    tools.push(createRegisterMatterTool(ctx, matterRepo));
    tools.push(createTransitionMatterTool(ctx, matterRepo));
    // matter_sweep 跨对话停滞扫描——未闭环扫描升格的确定性数据源。
    // 仅 big 型注册（session-helpers getOtterToolNamesForType 白名单控制），small 型不持有——
    // 跨对话查询权与编排权对齐（扫描跑在三省吾身对话，matter 工具按对话隔离）。
    tools.push(createMatterSweepTool(ctx, matterRepo));
    // 日报獭渲染「等你决定」段与 >3 天重发决策卡的数据源；跨对话 payload 仅 big 型可见（small 不在名单）。
    tools.push(createListPartnerPendingMattersTool(ctx, matterRepo));
  }
  // 工作账本登记工具（start/resume/complete/cancel）；检视轮次由 yield 自动采集。
  // 注册条件 = workLedgerBinder 注入；small/big 均可用（实现者与检视者都要留痕）。
  if (ctx.workLedgerBinder) {
    tools.push(createTrackWorkTool(ctx, ctx.workLedgerBinder));
  }
  tools.push(createRestartServiceTool(ctx, logger));
  return tools;
}

/** deny signal 下唯一受控重启口；只传固定脚本参数，不经 bash。 */
export function createRestartServiceTool(ctx: ToolContext, logger?: Logger): AgentTool {
  return {
    name: "restart_service",
    label: "受控重启服务",
    description: "受控重启白名单内自有项目服务。固定执行 scripts/restart-service.mjs <port> [--project <绝对路径>]；不经 bash、不开放任意 signal/PID。端口与项目归属仍由脚本原有白名单与 cwd 校验决定。",
    parameters: {
      type: "object",
      properties: {
        port: { type: "integer", minimum: 1, maximum: 65535 },
        projectDir: { type: "string", minLength: 1 },
      },
      required: ["port"],
    },
    async execute(_toolCallId, params: Record<string, unknown>) {
      const port = Number(params.port);
      const projectDir = typeof params.projectDir === "string" ? params.projectDir : undefined;
      if (projectDir !== undefined && !isAbsolute(projectDir)) return errorResponse("projectDir 必须是绝对路径。");
      const script = join(getRepoRoot(), "scripts", "restart-service.mjs");
      const result = await runRestartService(script, { port, projectDir, caller: ctx.otterId }, logger);
      return result.isError ? errorResponse(result.text) : textResponse(result.text);
    },
  };
}
