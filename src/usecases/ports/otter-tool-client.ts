import type { ReplyOrigin } from "./reply-origin";
/**
 * OtterToolClient 端口（自 interface-adapters/agent-runtime/otter-tool-client.ts
 * 整体上移）——usecase 门面：agent 工具经此访问对话/记忆/文档领域查询，bootstrap/clients.ts
 * 装配具体实现。其 import 全部落在 entities/usecases（上移合法的前提）。
 */
import type { ArtifactStatus, ConversationParticipant } from "@entities/conversation/conversation";
import type { PrArtifactLookupResult } from "@usecases/conversation/manage-key-info";
import type { Otter } from "@entities/otter/otter";
import type { OtterSession } from "@entities/otter/otter-session";
import type { LinkedResource } from "@entities/conversation/conversation";
import type { DetailLevel, MemoryContentType } from "@entities/memory/memory-entry";
import type { RetrievalResult } from "@usecases/memory/search-memory";
import type { EdgeType, RelatedEntryItem } from "@entities/memory/memory-edge";

export interface ToolMessageEntry {
  id: string; conversationId: string; entryType: string;
  senderType: string | null; senderId: string | null; body: string | null;
  status: string; sequenceNum: number;
  createdAt: string; completedAt: string | null;
}

/** 记忆条目（search_memory 返回结构，渐进式披露） */
export interface MemorySearchEntry {
  id: string;
  content: string;
  /** 检索分数（getDetails 返回时无此字段） */
  score?: number;
  layer: string;
  /** detail_level="snippet" 时的匹配片段 */
  snippet?: string;
  contentType?: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
}

/** 创建 Otter 输入 */
export interface CreateOtterInput {
  name: string;
  type: "big" | "small";
  systemPrompt: string;
  parentOtterId: string;
  /** 模型别名（多模型路由，可选） */
  modelAlias?: string;
  /** 出生挑色域——工具链创建时恒为当前对话（tool-factory 注入 ctx.conversationId） */
  conversationId?: string;
}

/** 链接资源输入 */
export interface LinkResourceInput {
  conversationId: string;
  url?: string;
  title?: string;
  content?: string;
  category?: string;
  linkedBy: string;
  resourceType?: string;
  groupId?: string;
}

/**
 * OtterToolClient：工具访问 Otter 数据的统一门面。
 * 不是机制层，是便利层——替代每个工具各自注入 use case 的模式。
 * main.ts 装配时创建，包装所有 use case 实例。
 */
export interface OtterToolClient {
  conversation: {
    // 批4a：message 命名空间删除——tool 层全切 entry/participant 命名空间，
    // messages 客户端方法（getById/list/search/expand/getTurnHistory/...）零消费。
    // entry 和 invoke 子命名空间（新模型，渐进迁移）
    entry: {
      /** 创建 speak 条目 */
      createSpeakEntry(params: {
        replyOrigin?: ReplyOrigin;
        conversationId: string;
        invokeId: string;
        otterId: string;
        body: string;
        metadata?: Record<string, unknown>;
      }): Promise<{ id: string; entryType: string; body: string; sequenceNum: number; createdAt: string; replyOrigin?: ReplyOrigin }>;
      /** 提交 yield 与目标；仅房间移交附带 invoke_end */
      createYieldEntry(params: {
        conversationId: string;
        invokeId: string;
        otterId: string;
        speakEntryId?: string;
        yieldTargets: string[];
        replyToYield?: string;
        terminate?: true;
        assignmentRole?: "reviewer";
        /** 投递方式：interrupt=标急打断（随 entry metadata 传给链引擎）；缺省 queue 排队 */
        yieldMode?: "interrupt";
        /** interrupt 时的打断理由（链引擎 steer 注入文本用） */
        yieldReason?: string;
        /** 面向搭档的交棒说明（对话流交棒条目展示） */
        handoffNote?: string;
        /** 是否请搭档拍板 */
        expectsPartnerDecision?: boolean;
      }, signal?: AbortSignal, isHostAborted?: () => boolean): Promise<{
        yieldEntry: { id: string; entryType: string; yieldTargets: string[]; sequenceNum: number; createdAt: string };
        invokeEndEntry?: { id: string; entryType: string };
        invoke: { id: string; status: string; endedAt: string | null; toolCallCount: number; tokenUsageInput: number | null; tokenUsageOutput: number | null; tokenUsageCacheRead: number | null; tokenUsageCacheWrite: number | null; metadata: Record<string, unknown> | null };
        /** 房间执行权随本次交棒移交——工具层据此保持终结语义（让出发言权的獭不得继续生成） */
        roomHandover: boolean;
      }>;
      /** 查询条目列表（批3：返回 createdAt/senderId——自重启用户介入检测等只读消费；补 sequenceNum：实现层 Entry 全量含此字段，merge_pr 原话校验需它做命中锚点） */
      getEntries(conversationId: string, opts?: { entryType?: string; limit?: number }): Promise<Array<{ id: string; entryType: string; body: string | null; senderId: string | null; senderType: string | null; sequenceNum: number; createdAt: string; metadata?: Record<string, unknown> | null }>>;
      /** 批3：全文搜索（entries_fts，时间线唯一真相源） */
      searchEntries(conversationId: string, query: string, limit?: number): Promise<Array<{ id: string; entryType: string; senderId: string | null; senderType: string | null; body: string | null; sequenceNum: number; createdAt: string }>>;
      /** 批4a：按 ID 取条目（get_message 工具——卡片全文回看源） */
      getEntryById(entryId: string): Promise<ToolMessageEntry | null>;
      getEntryByShortAnchor(conversationId: string, prefix: string): Promise<ToolMessageEntry | "ambiguous" | null>;
      /** 批4a：时间线倒序分页（list_messages 工具） */
      listEntries(conversationId: string, opts?: { entryType?: string; limit?: number }): Promise<Array<{
        id: string; entryType: string; senderType: string | null; senderId: string | null;
        body: string | null; sequenceNum: number; createdAt: string;
      }>>;
    };
    invoke: {
      /** 追加 invoke 事件。
 * 返回落库事件标识（id/sequenceNum/createdAt）——agent-invoker
 *  拿去广播 invoke.event SSE（Session 弹窗实时观察数据源）。落库异常时抛错（调用方 catch） */
      appendInvokeEvent(invokeId: string, eventType: string, payload: Record<string, unknown>): Promise<{ id: string; sequenceNum: number; createdAt: string } | null>;
      /** 获取 invoke 信息 */
      getInvokeById(invokeId: string): Promise<{ id: string; status: string; toolCallCount: number } | null>;
      /** 更新 invoke 工具调用计数 */
      incrementToolCallCount(invokeId: string): Promise<void>;
    };
    participant: {
      /** 返回 participant + 进场 system entry 投影（create_otter 广播 entry.system SSE 用） */
      join(conversationId: string, otterId: string): Promise<ConversationParticipant & { systemEntry?: { id: string; body: string | null; sequenceNum: number; createdAt: string } }>;
      /** modelAlias 由 ManageParticipant.getActiveParticipants 批量预取后透传 */
      getActive(conversationId: string): Promise<Array<ConversationParticipant & { otterName: string; modelAlias?: string }>>;
      /** 标记 otter 在指定对话中已离开（dissolve_otter 顺带修） */
      leave(conversationId: string, otterId: string): Promise<void>;
    };
  };
  memory: {
    getById(id: string): Promise<MemorySearchEntry | null>;
    search(query: string, limit?: number, detailLevel?: DetailLevel, library?: string, createdAfter?: string, contentType?: MemoryContentType[], expandContext?: boolean, currentConversationId?: string, debug?: boolean): Promise<RetrievalResult>;
    /**
     * 检索埋点（fire-and-forget）。
     * search_memory 工具 execute 后调用——记录查询 + top 命中 + 对话上下文，供评估基线标注。
     * beforeMessageId：上下文快照上界（不含），传触发检索的当前消息 ID，防检索动作自身发言污染标注。
     * total 必须传检索系统真值（search 返回的 total），非 entries.length。
     * 实现在 bootstrap/clients.ts（指向 RecordSearchQuery use case）。
     */
    logSearch(params: { query: string; conversationId: string; callerId: string | null; beforeMessageId?: string | null; detailLevel?: string; library?: string; limitCount?: number; topEntryIds: string[]; total: number }): void;
    /** 按 ID 批量获取完整记忆条目（渐进式披露 get_memory_detail） */
    getDetails(ids: string[]): Promise<MemorySearchEntry[]>;
    /** 声明两个记忆条目之间的关系（LLM 自主判断） */
    linkMemory(params: { fromId: string; toId: string; edgeType: EdgeType; note?: string }, createdBy?: string): Promise<{ edgeId: string }>;
    /** 从某 entry 出发 BFS 遍历关系图，返回结构化 path */
    getRelated(params: { entryId: string; depth?: number; edgeTypes?: EdgeType[]; direction?: "out" | "in"; limit?: number }): Promise<RelatedEntryItem[]>;
    /** 删除一条关系边（纠错用） */
    unlinkEdge(edgeId: string): Promise<void>;
    /**
     * 现场记录 belief（kind/content/anchors/inferredFrom/supersedes）。
     * supersedes 可选——带则同步建 supersedes 边 + 旧条目迁 superseded。
     */
    recordBelief(params: {
      kind: "preference" | "state";
      content: string;
      anchors: string[];
      inferredFrom?: string[];
      supersedes?: string;
      conversationId: string;
      partnerUserId: string;
      createdBy?: string;
    }): Promise<{ entryId: string; edgeId?: string }>;
    /** belief 状态迁移（verify/reject/supersede 共用） */
    transitionBelief(params: { entryId: string; to: "verified" | "disputed" | "superseded" }): Promise<{ entryId: string; from: string; to: string }>;
    /** belief 标记过期（无新条目，只迁 superseded） */
    markBeliefExpired(entryId: string): Promise<{ entryId: string }>;
    /**
     * 查文档 provenance——该文档由哪段对话产出 + 该对话的消息。
     * 只对 feature/research 文档有效；非文档或无 provenance 返回 conversationId=null。
     */
    getDocProvenance(entryId: string): Promise<{ conversationId: string | null; messages: MemorySearchEntry[] }>;
  };
  terminology: {
    search(query: string, limit?: number): Promise<Array<{ id: string; term: string; definition: string; aliases: string[]; category: string | null; context: string | null }>>;
    addTerm(params: { term: string; definition: string; aliases?: string[]; category?: string; context?: string }): Promise<{ id: string; term: string }>;
  };
  otter: {
    create(params: CreateOtterInput): Promise<Otter>;
    dissolve(otterId: string, scope: { callerOtterId: string; conversationId: string }): Promise<string[] | void>;
    getById(id: string): Promise<Otter | null>;
    /** 获取当前 active session（自重启循环防护 tool 层拦截用） */
    getActiveSession(otterId: string): Promise<OtterSession | null>;
    /** 重启獭生：归档当前 session + 创建新 session（含前情摘要）。
     * 增可选 modelAlias 参数——配额耗尽时应急切模型 */
    /** synthesizePast 透传统一交接管线（缺省 true；false = 跳过引擎合成） */
    restart(otterId: string, summary?: string, modelAlias?: string, synthesizePast?: boolean, conversationId?: string): Promise<OtterSession>;
  };
  context: {
    get(otterId: string, key?: string): Promise<Record<string, string>>;
    set(otterId: string, key: string, value: string): Promise<void>;
    delete(otterId: string, key: string): Promise<void>;
  };
  resource: {
    link(params: LinkResourceInput, currentTurnNumber?: number): Promise<LinkedResource>;
    list(conversationId: string, filters?: { status?: ArtifactStatus; resourceType?: string }): Promise<LinkedResource[]>;
    listByGroup(conversationId: string, groupId: string): Promise<LinkedResource[]>;
    updateStatus(id: string, conversationId: string, status: ArtifactStatus, supersededBy?: string): Promise<void>;
    archiveForReconciliation(params: { artifactId: string; operatorOtterId: string; evidence: string }): Promise<LinkedResource>;
    /**
     * 按完整 GitHub PR 链接精确查登记（find_pr_artifacts）。
     * 返回白名单投影（无正文/metadata/绝对路径）；非法 URL 抛 DomainError(validation)。
     */
    findPrArtifacts(params: { prUrl: string }): Promise<PrArtifactLookupResult>;
    supersede(existingId: string, newInput: LinkResourceInput, currentTurnNumber: number): Promise<LinkedResource>;
    archive(id: string, conversationId: string, currentTurnNumber: number): Promise<void>;
  };
  /**
   * 审视二轮：文档同步工具。
   * 海獭写完 docs/features|research 下的文档后调用，立即入库（不等重启），
   * 让文档立刻可被 search_memory 检索 + provenance 立即可查。
   * 审视三轮 A-10：rootDir 可选——worktree 流程下文槛在 worktree 里，
   * 海獭应传 worktree 绝对路径，否则默认扫主仓根扫不到刚写的文档。
   */
  docs: {
    sync(rootDir?: string, filePath?: string): Promise<{ synced: number; updated: number; skipped: number; archived: number; errors: number; errorDetails: Array<{ file: string; error: string }> }>;
  };
  /**
   * 派工台账工具（数据源切 dispatch_records 正式表）。
   * 状态只记客观生命周期三态 created/dispatched/dissolved——不设完成终态
   * （「完成」真相在对话汇报里，无系统可判定信号；详见特性文档）。
   */
  dispatch: {
    createRecord(params: { conversationId: string; otterId: string; otterName: string; task: string }): Promise<{ id: string }>;
    /** 该獭在该对话全部 created 记录 → dispatched（创建到首派窗口闭合，批量语义） */
    markDispatched(params: { otterId: string; conversationId: string }): Promise<void>;
    queryRecords(params: { conversationId?: string; status?: 'created' | 'dispatched' | 'dissolved'; otterId?: string }): Promise<Array<{
      id: string; conversationId: string; otterId: string; otterName: string; task: string;
      status: 'created' | 'dispatched' | 'dissolved';
      createdAt: string; dispatchedAt: string | null; dissolvedAt: string | null;
    }>>;
  };
}
