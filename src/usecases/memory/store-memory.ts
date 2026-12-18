import type {
  MemoryLayer,
  MemoryContentType,
  RetrievalGranularity,
  MemoryEntry,
} from "@entities/memory/memory-entry";
import type { EntryProjectionApplyResult } from "./entry-memory-projector";
import { shouldGenerateMemoryVector } from "./memory-vector-policy";
import type { MemoryWriter } from "./memory-writer";
import type { MemoryQueue } from "./memory-queue";
import type { EmbeddingGeneration } from "./memory-types";
import { EMBED_TASK_PRIORITY } from "./memory-queue";
import type { EmbeddingGateway } from "./embedding-gateway";
import type { Logger } from "@usecases/ports/logger";
import { redactSecrets, redactMetadataSecrets } from "@usecases/security/redact-secrets";

export interface MemoryEntryInput {
  layer: MemoryLayer;
  contentType: MemoryContentType;
  sourceId: string;
  sourceTable: string;
  conversationId?: string;
  granularity: RetrievalGranularity;
  content: string;
  metadata?: Record<string, unknown>;
}

/** 污染判定的 trim 阈值（<10 字符的 chunk 无检索价值，写入即污染）
 * 双阈值设计（回应）：
 *  - execute/replaceBySource 只拦「空」（trim 后 0 字符）——初版曾用 <10 阈值，
 *    误伤了存量测试里的 9 字符合法短消息（"用户询问了天气情况"），故收窄；
 *    消息/fact 类内容的短文本（如「继续」）是合法记忆，不可误伤。
 *  - chunk 批量路径（replaceChunksBySource）用 <10 阈值——文档段落 <10 字符
 *    无检索价值（历史污染实证：8-26 入库 43% 为 `.` / `\n` / `2.` 类碎片）。
 *  语义根源：两类内容的价值下限不同，阈值故意不统一。 */
const MIN_VALID_CONTENT_CHARS = 10;

/** trim 后内容低于阈值时拒绝入库（空/超短 content 占召回坑位，稀释信噪比） */
export class PollutedContentError extends Error {
  constructor(content: string) {
    super(
      `Refusing to store polluted memory entry: trimmed content length ${content.trim().length} < ${MIN_VALID_CONTENT_CHARS}`,
    );
    this.name = "PollutedContentError";
  }
}

export class StoreMemory {
  /** bge-m3 8192 tokens 上限的 ~75%，中英文混合留余量 */
  private static readonly EMBED_MAX_CHARS = 6000;

  constructor(
    private readonly writer: MemoryWriter,
    private readonly queue: MemoryQueue,
    private readonly embeddingGateway: EmbeddingGateway,
    private readonly logger: Logger,
    /** 显式禁用：OTTER_EMBEDDING=off 时构造期解析一次——写入路径不入向量队 */
    private readonly embeddingExplicitlyDisabled: boolean = process.env.OTTER_EMBEDDING === "off",
  ) {}

  /** 截断 content 防 embedding worker OOM。FTS 灌全量不受影响 */
  private truncateForEmbed(content: string): string {
    return content.length > StoreMemory.EMBED_MAX_CHARS
      ? content.slice(0, StoreMemory.EMBED_MAX_CHARS)
      : content;
  }

  async execute(rawInput: MemoryEntryInput): Promise<string> {
    const input = this.redactInput(rawInput);
    this.assertValidContent(input);
    const id = this.generateId(input.sourceTable, input.sourceId);

    const entry = {
      id,
      layer: input.layer,
      contentType: input.contentType,
      sourceId: input.sourceId,
      sourceTable: input.sourceTable,
      conversationId: input.conversationId ?? null,
      granularity: input.granularity,
      content: input.content,
      metadata: input.metadata ?? null,
      createdAt: new Date().toISOString(),
    };

    /** 同步事务：entries + fts + weights */
    const generation = await this.writer.storeEntry(entry);

    /** 异步 fire-and-forget embedding（不阻塞返回）
     * 降级：嵌入失败时该条目仅可通过 FTS5 检索，不阻塞
     * 截断防超长 body OOM worker
     * 失败入 embedding_tasks 队列，retry worker 兜底
     * live 优先级（0）保留给仍需向量的实时写入（message 在统一入口跳过） */
    this.fireAndForgetEmbed(input.contentType, id, input.content, EMBED_TASK_PRIORITY.live, generation);

    return id;
  }

  /**
   * 投影条目主键 = 源实体 ID，消灭双 ID。
   * 此前投影条目另生成 UUID、仅 source_id 回指——link_memory 拿源实体 ID 直查
   * memory_entries 命中不了投影（entry not found），资源/文档类节点永远没有边。
   *
   * 豁免（保持随机 UUID）：
   * - `signals`：signals 表 INTEGER AUTOINCREMENT 主键 + upsert 复用导致 1:N
   *   （一条信号记录 critical 次数累计投影多条 fact，实证 13868 条 ↔ 122 个 signal id），
   *   统一会让不同信号的整数 ID 在 UUID 命名空间里互撞。修根超出本特性边界，
   * 详见特性文档 「设计」节——有意识的边界，不是漏接。
   * - chunk 类不走本路径（replaceChunksBySource 独立生成，1:N 共享 source_id 且 禁边）。
   */
  private generateId(sourceTable: string, sourceId: string): string {
    return sourceTable === "signals" ? crypto.randomUUID() : sourceId;
  }

  /**
   * fire-and-forget embedding 的统一封装。
   * embed 成功 → storeEmbedding；任一失败 → enqueueRetry 入队（ON CONFLICT 保留 attempts）。
   * 实时路径（execute/replaceBySource）专用——后台批量路径已改为直接落库（见 replaceChunksBySource）。
   *
   * 
   * - waitSlot——需向量的实时条目不再弹回 retry 队列等 1h tick，而是 FIFO 排队，
   *   由 worker 真实吞吐节流（回填泄洪期间活消息也能及时 embedding）。
   * - salvage 双轨——超时只是「不再等」：enqueueRetry 兜底入队，同时 worker
   *   晚到的向量经 salvage 落库 + markTaskDone 去重。窗口内可能重算一次，
   *   storeEmbedding 是 DELETE+INSERT 幂等覆盖，收敛不发散。
   *   注：晚到 salvage 可能给已删 entry 写孤儿 vec 行——searchVec 有
   *   JOIN memory_entries 守卫，孤儿永不浮现，惰性垃圾接受（窗口现状即存在）。
   *
   * priority 参数化——execute/replaceBySource分别传 live(0)/normal(1)。
   *
   * waitTimeoutMs 上界（service 默认 60s）——实时短通道同样有界，
   * 失败即入 retry 队列（bulk 优先级），不会无限挂起。至此本方法是 RAM 侧唯一
   * 合法的批量等待入口，每次最多挂 1 条文本（实时单条粒度）。
   */
  /** EntryMemoryProjector 已持久化后调度实时 embedding；content 已由统一政策脱敏。 */
  embedEntryProjection(result: Extract<EntryProjectionApplyResult, { kind: "projected" }>): void {
    this.fireAndForgetEmbed(result.contentType, result.entryId, result.content, EMBED_TASK_PRIORITY.live, result);
  }

  private fireAndForgetEmbed(
    contentType: MemoryContentType,
    entryId: string,
    content: string,
    priority: number,
    version: EmbeddingGeneration,
  ): void {
    // 显式禁用：off 时无 worker 可等——条目照存（FTS 可检索）不入队，
    // 避免每条写入积一条永不消费的 retry 任务。注意判据是显式 env 而非
    // gateway.available——后者是 worker ready 的时序快照（启动窗口恒 false），
    // 会被误判为禁用导致正常模式下启动期消息丢向量。
    if (this.embeddingExplicitlyDisabled || !shouldGenerateMemoryVector(contentType)) return;
    this.embeddingGateway
      .embed(this.truncateForEmbed(content), {
        waitSlot: true,
        priority,
        salvage: (emb) => {
          void this.writer.storeEmbedding(entryId, version.generation, version.contentHash, emb)
            .then(() => this.queue.markTaskDone(entryId, version.generation, version.contentHash))
            .catch(err =>
              this.logger.warn(`Embedding salvage failed for ${entryId} (task stays in retry queue): ${err}`),
            );
        },
      })
      .then((emb) => {
        this.writer.storeEmbedding(entryId, version.generation, version.contentHash, emb).catch((err) => {
          this.logger.warn(`Failed to store embedding for ${entryId}: ${err}`);
          this.queue.enqueueRetry(entryId, err, priority).catch(e =>
            this.logger.error(`enqueueRetry failed for ${entryId}: ${e}`),
          );
        });
      })
      .catch((err) => {
        this.logger.debug(`Embedding generation failed for ${entryId}: ${err}`);
        this.queue.enqueueRetry(entryId, err, priority).catch(e =>
          this.logger.error(`enqueueRetry failed for ${entryId}: ${e}`),
        );
      });
  }

  /**
   * 按 source 原子替换（单事务内删旧+插新），用于文档 upsert reindex。
   * 防 非原子问题：原 deleteBySource + execute 两事务，中间失败会丢 memory entry。
   */
  async replaceBySource(rawInput: MemoryEntryInput): Promise<string> {
    const input = this.redactInput(rawInput);
    this.assertValidContent(input);
    const id = this.generateId(input.sourceTable, input.sourceId);
    const entry = {
      id,
      layer: input.layer,
      contentType: input.contentType,
      sourceId: input.sourceId,
      sourceTable: input.sourceTable,
      conversationId: input.conversationId ?? null,
      granularity: input.granularity,
      content: input.content,
      metadata: input.metadata ?? null,
      createdAt: new Date().toISOString(),
    };

    const { embeddingKept, generation, contentHash } = await this.writer.replaceEntryBySource(entry);

    // + 截断防超长 body OOM worker；失败入队。
    // fact 类走 normal（1）——量小价值密度高，不与 bulk 重算同档
    // 复活轮 summary content 未变且 vec 已存在时保留向量，零重算。
    if (!embeddingKept) {
      this.fireAndForgetEmbed(input.contentType, id, input.content, EMBED_TASK_PRIORITY.normal, { generation, contentHash });
    }

    return id;
  }

  /**
   * 按 source 原子替换多条 entry（1:N），用于文档 chunk 索引 reindex。
   * 删旧全部 chunk + 插新 N 个 chunk（单事务）。
   * N 个 chunk embedding 串行排队 bge-m3 worker，首次部署 ~546 embedding 约 27s，
   *      期间实时搜索的 query embedding 会排队（FTS 不受影响）。批量接口/优先级队列见 follow-up。
   *
   * 内容寻址复用：新 chunk 列表先与旧 chunks 对齐（content +
   * heading_path + char_count 三重一致），命中的复用旧 entry id——向量/fts/weights 卫星
   * 数据全保留，不登记 embedding 任务；仅新建 chunk 删旧建新 + enqueueRetry。
   * 动机（案发）：此前无条件删旧插新+全量登记，归档-复活振荡下每轮全量重灌
   * ~6200 任务，worker 已算好的向量被级联删白算，排水速度（~119 条/分）永远追不上
   * 重灌速度，队列不收敛（实测 pending 6301 且涨）。
   */
  async replaceChunksBySource(rawInputs: MemoryEntryInput[]): Promise<string[]> {
    if (rawInputs.length === 0) return [];
    const inputs = rawInputs.map((raw) => this.redactInput(raw));
    // 逐条过滤污染 chunk（拒绝而非降级入库）——batch 内部分污染不拖累健康 chunk，但调用方需感知
    const validInputs = inputs.filter((input) => {
      if (input.content.trim().length < MIN_VALID_CONTENT_CHARS) {
        this.logger.warn(
          `Dropping polluted chunk (${input.sourceTable}/${input.sourceId}, contentType=${input.contentType}): trimmed length ${input.content.trim().length} < ${MIN_VALID_CONTENT_CHARS}`,
          { action: "polluted_chunk_dropped" },
        );
        return false;
      }
      // 一致性告警——metadata.char_count（raw markdown）与实际入库 content（cleaned 后）显著偏离时告警
      // 历史缺陷（833391fa：char_count=933 但 content=`2.`）表明提取层可能截断，此处兜底感知
      const charCount = input.metadata?.char_count;
      if (
        typeof charCount === "number" &&
        charCount > MIN_VALID_CONTENT_CHARS &&
        input.content.trim().length < charCount * 0.2
      ) {
        this.logger.warn(
          `Chunk char_count mismatch (${input.sourceTable}/${input.sourceId}): metadata char_count=${charCount} but cleaned content length=${input.content.trim().length}`,
          { action: "chunk_char_count_mismatch" },
        );
      }
      return true;
    });
    if (validInputs.length === 0) return [];

    // 读旧 chunks，按完整三重判据建「key → 旧 id 队列」。
    // 同一段 cleaned content 可能来自不同章节/raw 段落，也可能在同文档重复；
    // 每次命中 shift 一个旧 id，保证重复 chunk 在后续 reindex 全量收敛。
    const first = validInputs[0];
    const oldEntries = typeof this.writer.findEntriesBySourceAndType === "function"
      ? await this.writer.findEntriesBySourceAndType(first.sourceTable, first.sourceId, first.contentType)
      : [];
    const oldByReuseKey = StoreMemory.indexReusableChunks(oldEntries);

    const now = new Date().toISOString();
    // chunk 保持随机 UUID；复用例外见 planChunkEntry。
    const planned = validInputs.map((input) => this.planChunkEntry(input, oldByReuseKey, now));
    const reuseIds = new Set(planned.filter((p) => p.reused).map((p) => p.entry.id));
    const { reusedEntryIds } = await this.writer.replaceEntriesBySource(
      planned.map((p) => p.entry),
      reuseIds.size > 0 ? { reuseEntryIds: reuseIds } : undefined,
    );

    // 后台任务统一落库——chunk embedding 不再预占 RAM 槽位长队
    // （fireAndForgetEmbedBatch/slotWaiters 双账本时代的残留），全部先落
    // embedding_tasks（bulk 优先级），由 retry worker 批量领取消费。
    // 语义变化：同步路径不再依赖 gateway 可用性（worker 不可用时任务照样落库，
    // 恢复后由消费者吃掉）；RAM 只保留实时短通道（fireAndForgetEmbed）。
    // 失败不丢：DB 写入抛错时向上冒泡（调用方 sync 流程已有错误处理）。
    // 复用 chunk 的向量已在，不登记——消除重复计算（重复计算本身
    // 从未被 enqueueRetry 的 ON CONFLICT 拦住：entry id 每次全新，幂等键形同虚设）。
    for (const { entry } of planned) {
      // 以 repository 事务内核实后的实际复用集为准；stale 规划降级 INSERT 后必须登记。
      if (reusedEntryIds.has(entry.id) || !shouldGenerateMemoryVector(entry.contentType)) continue;
      await this.queue.enqueueRetry(
        entry.id,
        new Error("doc chunk pending embed (F20261109epqst unified queue)"),
        EMBED_TASK_PRIORITY.bulk,
      );
    }

    return planned.map((p) => p.entry.id);
  }

  private static chunkReuseKey(content: string, headingPath: string | null, charCount: number | null): string {
    return JSON.stringify([content, headingPath, charCount]);
  }

  private static indexReusableChunks(oldEntries: MemoryEntry[]): Map<string, string[]> {
    const oldByReuseKey = new Map<string, string[]>();
    for (const oe of oldEntries) {
      const meta = oe.metadata as Record<string, unknown> | null;
      const headingPath = Array.isArray(meta?.heading_path) ? JSON.stringify(meta.heading_path) : null;
      const charCount = typeof meta?.char_count === "number" ? meta.char_count : null;
      const key = StoreMemory.chunkReuseKey(oe.content, headingPath, charCount);
      const queue = oldByReuseKey.get(key) ?? [];
      queue.push(oe.id);
      oldByReuseKey.set(key, queue);
    }
    return oldByReuseKey;
  }

  /** 单个 chunk 的复用规划——content+heading_path+char_count 三重一致
   *  时从旧 id 队列 shift 一个复用（向量/fts/weights 卫星数据全保留）；否则新建随机 UUID
   * （1:N 共享 source_id 不能直接用；复用例外见上）。 */
  private planChunkEntry(
    input: MemoryEntryInput,
    oldByReuseKey: Map<string, string[]>,
    now: string,
  ): { entry: Parameters<MemoryWriter["replaceEntriesBySource"]>[0][number]; reused: boolean } {
    const meta = input.metadata ?? {};
    const newHeading = Array.isArray(meta.heading_path) ? JSON.stringify(meta.heading_path) : null;
    const newChars = typeof meta.char_count === "number" ? meta.char_count : null;
    const key = StoreMemory.chunkReuseKey(input.content, newHeading, newChars);
    const oldId = oldByReuseKey.get(key)?.shift();
    const reusable = oldId !== undefined;
    return {
      entry: {
        id: oldId ?? crypto.randomUUID(),
        layer: input.layer,
        contentType: input.contentType,
        sourceId: input.sourceId,
        sourceTable: input.sourceTable,
        conversationId: input.conversationId ?? null,
        granularity: input.granularity,
        content: input.content,
        metadata: input.metadata ?? null,
        createdAt: now,
      },
      reused: reusable,
    };
  }

  /**
   * 后台 chunk embedding 改为 replaceChunksBySource 内直接落库 embedding_tasks，
   * 由 EmbeddingRetryWorker 批量领取消费（embedBatch）——单一持久化账本，
   * 重启不丢、可观测、旧任务与 doc 任务同队列公平调度（claim 按
   * priority ASC, next_retry_at ASC）。
   * 原机制退役理由与接管表见 docs/features/（retirement handover）。
   */

  /**
   * 写入前 secrets 脱敏（content + metadata 字符串值）。
   * 所有记忆持久化（消息投影/fact/文档 summary+chunks）必经此三入口，
   * DB 双写表（entries/fts）与 embedding 拿到的均为脱敏后内容。
   * 命中时 warn 只记录来源定位，不记录原文。
   */
  private redactInput(input: MemoryEntryInput): MemoryEntryInput {
    const content = redactSecrets(input.content);
    const metadata = input.metadata
      ? redactMetadataSecrets(input.metadata)
      : input.metadata;
    if (content !== input.content || metadata !== input.metadata) {
      this.logger.warn(
        `Secrets redacted before storing memory entry (${input.sourceTable}/${input.sourceId}, contentType=${input.contentType})`,
      );
    }
    return metadata === input.metadata
      ? { ...input, content }
      : { ...input, content, metadata };
  }

  /** 按 source + contentType 删除 chunk entries（body 清空时清理旧 chunk） */
  async deleteChunksBySource(sourceTable: string, sourceId: string, contentType: MemoryContentType): Promise<void> {
    await this.writer.deleteBySourceAndType(sourceTable, sourceId, contentType);
  }

  /** 入库前 content 有效性拦截——trim 后空 content 无检索价值，写入即污染。
   *  阈值只拦“空”（0 字符）：短消息（如“继续”）是合法内容，不可误伤；
   *  超短阈值（<10）拦截只在 chunk 批量路径（replaceChunksBySource）生效——
   *  文档段落 <10 字符无检索价值，但消息/fact 类不适用。 */
  private assertValidContent(input: MemoryEntryInput): void {
    if (input.content.trim().length === 0) {
      throw new PollutedContentError(input.content);
    }
  }
}
