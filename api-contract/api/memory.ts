/**
 * 检索来源（纯字符串联合，不依赖 usecases 层）。
 * 扩展契约。
 * 收敛——删 keyword-fallback（用因已被 jieba 双表消解）和
 * related-expand（重工程收益不明）。anchor + context-expand 由 实施。
 */
export type RetrievalSource =
  | "fts"
  | "vec"
  | "both"
  | "anchor"
  | "context-expand";

/** 详细程度 */
export type DetailLevel = "summary" | "snippet" | "full";

/**
 * vec 路径覆盖率（默认返回）。
 * 审视 加 vecDisabled，消除 ratio=0 歧义。
 */
export interface VecCoverageDTO {
  total: number;
  withVec: number;
  /** topK 中按策略无向量的条目，排除在 ratio 分母之外。 */
  policyExcluded?: number;
  ratio: number;
  /** vec 路径运行时禁用（disableVec 清表后） */
  vecDisabled?: boolean;
}

/** debug 模式注入的中间分值 */
export interface RetrievalDebugInfoDTO {
  rrfScore: number;
  finalScore: number;
  timeDecay: number;
  frequencyBoost: number;
  multiHitCount?: number;
}

/** 记忆条目 DTO */
export interface MemoryEntryDTO {
  id: string;
  layer: string;
  contentType: string;
  sourceId: string;
  sourceTable: string;
  conversationId: string | null;
  granularity: string;
  content: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  score?: number;
  source?: RetrievalSource;
  snippet?: string;
  userFlagged?: boolean;
  debug?: RetrievalDebugInfoDTO;
  drillDown?: { tool: string; params: Record<string, unknown> };
}

/** 检索结果 DTO */

/** 最近记忆列表（记忆搜索页初始态数据源） */
export interface RecentMemoryDTO {
  entries: MemoryEntryDTO[];
  total: number;
}
export interface SearchResultDTO {
  entries: MemoryEntryDTO[];
  total: number;
  vecCoverage: VecCoverageDTO;
  similarityUnavailable?: "source_vector_missing";
  /** 邻域扩展条目（仅 expand_context=true 时存在） */
  contextEntries?: MemoryEntryDTO[];
}

/** 记忆检索请求 query 参数 */
export interface SearchQueryDTO {
  query: string;
  limit?: number;
  layer?: string;
  granularity?: string;
  conversationId?: string;
  detail_level?: DetailLevel;
  library?: string;
  debug?: boolean;
  /** 开启邻域扩展（chunk ±1 / message 前后条） */
  expand_context?: boolean;
  /** /contentType 多选（逗号分隔），如 ?content_type=feature_chunk,feature */
  content_type?: string;
  /** 时间过滤（ISO timestamp），仅返回此时间之后创建的记忆 */
  created_after?: string;
}

/** 相似检索请求 DTO */
export interface SearchSimilarRequestDTO {
  memoryEntryId: string;
  limit?: number;
}

/** 标记记忆请求 DTO */
export interface FlagMemoryRequestDTO {
  flagged: boolean;
}
