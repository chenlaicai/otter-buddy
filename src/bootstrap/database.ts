import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import type Database from "better-sqlite3";
import type { AppConfig } from "@frameworks/config";
import type { Model, Api } from "@earendil-works/pi-ai";
import type { Logger } from "@usecases/ports/logger";
import { initDatabase, closeDatabase } from "@frameworks/db/database";
import { initSchema } from "@frameworks/db/schema";
import { initModels } from "@frameworks/llm/models-factory";
import { ModelPool } from "@frameworks/llm/model-pool";
import { initEmbeddingService } from "@frameworks/embedding/embedding-init";
import type { EmbeddingGateway, EmbedModelMeta } from "@usecases/memory/embedding-gateway";
import { ensureBgeM3Model } from "@frameworks/embedding/ensure-model";
import { acquireInstanceLock } from "./instance-lock";
import { migrateDatabase, migrateExistingData, migrateFeatureBodyToChunks, migrateMessageSegments } from "@frameworks/db/migration";
import { SqliteOtterConfigProvider } from "@frameworks/db/otter/sqlite-otter-config-provider";
import type { OtterConfigProvider } from "@usecases/ports/otter-config-provider";
import { backfillSessionLedger } from "@frameworks/db/otter/backfill-session-ledger";
import { seedTerminologyData } from "@frameworks/db/memory/seed-terminology";
import type { SyncResult } from "@usecases/document/sync-documents";
import type { FailRunningInvokesGuard } from "@usecases/conversation/invoke-repository";
import type { Repositories } from "./types";
import { initRepositories } from "./repositories";

export interface DatabaseBootstrapResult {
  db: Database.Database;
  otterConfigProvider: OtterConfigProvider;
  model: Model<Api>;
  modelPool: ModelPool;
  /** 查询 lane——只服务 search_memory（延迟优先） */
  queryEmbedding: EmbeddingGateway;
  /** 实时写 lane——store-memory fireAndForget（fail-fast） */
  liveEmbedding: EmbeddingGateway;
  /** 回填 lane——持久化队列批量消费（无墙钟批死线） */
  backfillEmbedding: EmbeddingGateway;
  dispose: () => void;
}

/** 测试注入预构建模型（如 initFauxModels）时，未带 pool 则按 llm 配置的全部别名合成池（共享同一模型对象） */
function synthesizePool(model: Model<Api>, llm: AppConfig["llm"]): ModelPool {
  return new ModelPool(llm.default, new Map(
    llm.models.map((mc) => [mc.alias, { config: mc, model }]),
  ));
}

export async function initDatabaseAndModels(
  appConfig: AppConfig,
  logger: Logger,
  /** 测试注入预构建模型（如 initFauxModels），跳过 initModels（无密钥环境下 initModels 会抛错） */
  modelsOverride?: { model: Model<Api>; modelPool?: ModelPool },
): Promise<DatabaseBootstrapResult> {
  const dbPath = appConfig.db.path;
  // 单实例锁：打开数据库前先拿进程互斥锁——双进程共写同一 SQLite 是红线。
  // 首启目录预建：云部署数据卷（如 /var/lib/otter-buddy）首次可能不存在，
  // 否则锁文件创建直接 ENOENT fail-closed（首启检视发现）。
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const instanceLock = await acquireInstanceLock(dbPath);
  logger.info("Instance lock acquired", { lockPath: instanceLock.lockPath, pid: process.pid });
  const isNewDb = !fs.existsSync(dbPath);
  const db = initDatabase(appConfig.db, logger);

  /** initSchema 无条件执行（幂等，全 IF NOT EXISTS）——
   *  新库建全表，老库补缺失表。消灭「新表需在 initSchema + migrateDatabase 两处登记」
   *  的誊抄结构（历史四案：embedding_meta / RHI 两表 / signal_events+restart_pending_resumes /
   *  search_query_logs 漏登，最后一例被 fire-and-forget 吞错静默丢数据）。 */
  initSchema(db, logger);
  /** initSchema 不含历史补丁列（如 agent_sessions.session_file）。
   *  migrateDatabase 幂等（PRAGMA 检查 + IF NOT EXISTS），新库也必须跑到最新结构——
   * 否则下方 migrateExistingData 读 session_file 直接崩（曾把两者做成互斥分支，新库无法启动）。 */
  migrateDatabase(db, logger);
  migrateMessageSegments(db, logger);

  const otterConfigProvider = new SqliteOtterConfigProvider(db);
  // 嵌入开关：OTTER_EMBEDDING=off 显式禁用嵌入——不 fork 双 worker、
  // 不加载/下载模型（云端小内存机降级 FTS-only 检索；语义召回缺失向消费方暴露）。
  // 消费侧降级已内建：searchVec 的 embed 抛错即回落 FTS5，无需改动检索链。
  const embeddingOff = process.env.OTTER_EMBEDDING === "off";
  if (!embeddingOff) {
    ensureBgeM3Model(appConfig.embedding, logger);
  } else {
    logger.warn("Embedding disabled via OTTER_EMBEDDING=off — memory search degrades to FTS-only");
  }
  const { model, modelPool } = modelsOverride
    ? { model: modelsOverride.model, modelPool: modelsOverride.modelPool ?? synthesizePool(modelsOverride.model, appConfig.llm) }
    : await initModels(appConfig.llm, logger, {
      // OAuth 凭证仓：与 db 同目录，重启后登录态不丢
      credentialsPath: path.join(path.dirname(dbPath), "llm-credentials.json"),
    });
  const {
    liveService: liveEmbedding,
    backfillService: backfillEmbedding,
    dispose: disposeEmbedding,
  } = embeddingOff
    ? disabledEmbeddingServices()
    : await initEmbeddingService(appConfig.embedding, logger);

  if (isNewDb) {
    migrateExistingData(db, otterConfigProvider, logger);
  }

  return {
    db, otterConfigProvider, model, modelPool,
    queryEmbedding: liveEmbedding, liveEmbedding, backfillEmbedding,
    dispose: () => {
      disposeEmbedding();
      instanceLock.release();
    },
  };
}

/** 禁用态嵌入服务（导出供单测/诊断）：available=false + embed 恒拒——检索侧 catch 后自动 FTS-only（降级链） */
export function disabledEmbeddingServices(): {
  liveService: EmbeddingGateway;
  backfillService: EmbeddingGateway;
  dispose: () => void;
} {
  const makeDisabled = (): EmbeddingGateway => ({
    available: false,
    embed: () => Promise.reject(new Error("embedding disabled (OTTER_EMBEDDING=off)")),
  });
  return { liveService: makeDisabled(), backfillService: makeDisabled(), dispose: () => {} };
}

export function initRepositoriesWithDb(db: Database.Database, logger?: Logger): Repositories {
  return initRepositories(db, logger);
}

/**
 * 重建：重启 reconcile——running invokes 全部置 failed
 * （进程死亡时在跑的 invoke，页面刷新后不残留「运行中」假象），
 * RETURNING 原子取回被标记行详情并逐条入队 restart_pending_resumes
 * （pending 状态跨重启持久，恢复服务 fire-and-forget 消费）。
 * 处置：scheduler 来源 invoke 排除入队（trigger_entry_id 为 NULL 或
 * 指向 system entry——定时任务有自己的重触发语义，误恢复会重复产出）。
 * 失败仅日志不阻断启动（对齐既有 non-fatal 纪律）。
 */
type ReconciledInvoke = Awaited<ReturnType<Repositories["invoke"]["failRunningInvokes"]>>[number];

function isRetiredRoomAssignment(metadata: ReconciledInvoke["metadata"]): boolean {
  return metadata?.roomYieldFence !== undefined || metadata?.roomAssignmentKey !== undefined;
}

function interruptedInvokeSkip(invoke: ReconciledInvoke): "exact" | "room-user" | "room-team" | "restricted" | "committed-yield" | undefined {
  if (invoke.exactRecovery) return "exact";
  if (invoke.committedYield) return "committed-yield";
  // A committed room→user route was terminal before the hot continuation change. Never enqueue it for replay.
  if (invoke.metadata?.roomUserYieldCommitted === 1) return "room-user";
  if (isRetiredRoomAssignment(invoke.metadata) || typeof invoke.metadata?.roomTeamAttempt === "string") return "room-team";
  // 受限外部 invoke 没有新事件对应的在线 bearer/授权，重启后只允许保持失败终态。
  if (invoke.metadata?.externalProfile === "restricted") return "restricted";
}

function isCommittedRoutingSkip(skip: ReturnType<typeof interruptedInvokeSkip>): boolean {
  return skip === "room-user" || skip === "room-team" || skip === "committed-yield";
}

export async function reconcileRunningInvokes(db: Database.Database, repos: Repositories, logger: Logger, guard?: FailRunningInvokesGuard): Promise<void> {
  let failedInvokes: Awaited<ReturnType<typeof repos.invoke.failRunningInvokes>>;
  try {
    failedInvokes = await repos.invoke.failRunningInvokes(new Date().toISOString(), guard);
  } catch (err) {
    logger.warn("Failed to reconcile running invokes (non-fatal)", { error: err instanceof Error ? err.message : String(err) });
    return;
  }
  if (failedInvokes.length === 0) return;
  logger.warn(`Reconciled running invokes on restart: ${failedInvokes.length} marked failed`);
  let queued = 0;
  let restrictedSkipped = 0;
  for (const invoke of failedInvokes) {
    const skip = interruptedInvokeSkip(invoke);
    if (skip === "exact") {
      logger.info("Reconciled registered exact turn before SDK entry", { invokeId: invoke.id, outcome: invoke.exactRecovery });
      continue;
    }
    if (isCommittedRoutingSkip(skip)) continue;
    if (skip === "restricted") {
      restrictedSkipped++;
      continue;
    }
    try {
      // 三点裁决：① 不再排除 scheduler 来源——定时任务中断与用户消息
      // 中断本质相同（意外中断的工作该续上）；「防重复产出」由恢复侧的「獭已恢复」
      // 判据统一覆盖（中断后该獭已有新 invoke 即跳过——cron 重触发场景自然被挡）。
      // trigger_entry_id 为 NULL 的直调路径（无锚 invokeConversation）同样入队——
      // 队列只存 invoke 自身信息，恢复不依赖 trigger entry。
      // 链级 attempts：恢复 invoke 的 trigger_entry_id 指向父恢复 invoke，
      // 入队继承父行 attempts；普通首闯/父行不存在仍为 0。新 invoke_id 不再把崩溃链计数重置。
      db.prepare(
        `INSERT OR IGNORE INTO restart_pending_resumes
          (invoke_id, conversation_id, otter_id, trigger_entry_id, status, attempts, created_at)
         SELECT ?, ?, ?, ?, 'pending',
           COALESCE((SELECT parent.attempts FROM restart_pending_resumes AS parent WHERE parent.invoke_id = ?), 0),
           ?`,
      ).run(invoke.id, invoke.conversationId, invoke.otterId, invoke.triggerEntryId, invoke.triggerEntryId, new Date().toISOString());
      queued++;
    } catch (enqueueErr) {
      logger.warn("Failed to enqueue interrupted invoke for resume (non-fatal)", {
        invokeId: invoke.id,
        error: enqueueErr instanceof Error ? enqueueErr.message : String(enqueueErr),
      });
    }
  }
  if (queued > 0 || restrictedSkipped > 0) {
    logger.info("Interrupted invokes reconciled for auto-resume", { queued, restrictedSkipped });
  }
}

/** DB 初始化后的种子数据 + 孤儿修复 + ledger 回填 */
export async function postInitDatabase(db: Database.Database, repos: Repositories, logger: Logger): Promise<void> {
  await seedTerminologyData(db, logger);
  // 重建：重启 reconcile + 恢复入队（提取 reconcileRunningInvokes 控复杂度）
  await reconcileRunningInvokes(db, repos, logger);
  await backfillSessionLedger(db, repos.otter, logger);

  // ── 派发台账启动任务（顺序固定：死亡证明 → backfill 墓碑）──
  // ① 死亡证明：上个进程遗留的 in_progress 一律标 failed（进程内不可能有存活的
  //    in_progress 跨越重启；先例 reconcile-orphans failInFlightMessages 同款语义）。
  //    每次重启都跑（记账面收尾，非迁移）。
  // ② backfill 墓碑：**仅一次**——后续核查发现墓碑每次重启都重跑
  // （3589→3607），会吞掉崩溃窗口的真 pending（场景：用户消息落库后进程死、
  //    无人应答，该由补扫点燃——被下次重启的墓碑误标翻篇）。守卫：settings CAS 一次性锁，
    //    tryInsertIfAbsent 先到先得；老库已跑过墓碑（无守卫期）的处理见下方 comment。
  // 两者失败均仅日志——台账是记账面不是控制面，任何失败不阻断启动（硬约束 1）。
  try {
    // dispatch_attempts ledger retired
    logger.info('[signal-ledger] 台账已退役，跳过启动记账');
    // seq 刻度存量回填（观察项①收尾前置）。守卫 = NULL 行计数（幂等：只更新 NULL 行，
    // 全量覆盖后计数恒 0，重复启动零代价）；回填后 markBatchRead 停写旧列，读路径 NULL
    // 回退保留（seq 列不会因停写回 NULL，回退分支只服务极端脏数据）。
    try {
      const nullRows = db.prepare(
        "SELECT count(*) AS n FROM conversation_participants WHERE last_read_seq IS NULL"
      ).get() as { n: number };
      if (nullRows.n > 0 && repos.conversation.backfillLastReadSeq) {
        const backfilled = repos.conversation.backfillLastReadSeq();
        logger.info('[cursor-seq] 存量 participants last_read_seq 回填完成（观察项①收尾）', { backfilled });
      }
    } catch (e) {
      logger.warn('[cursor-seq] seq 回填失败（不阻塞启动；读路径 NULL 回退仍在）', { error: e instanceof Error ? e.message : String(e) });
    }
    // 进场游标零点修正存量迁移（一次性，守卫同上：零游标行计数，
    // 空对话重写 max(seq)=0 等价零改动，重复启动零代价）。仅推进「active 参与者 ×
    // active 对话 × last_read_seq=0」——这些游标是 口径的事故值
    //（零游标獭把全历史当未读，多为换世后爆窗锁死），不是合法已读位置；失败仅日志，
    // 不阻断启动（否则修复本身会打断生产启动，得不偿失）。
    try {
      const zeroRows = db.prepare(
        "SELECT count(*) AS n FROM conversation_participants cp WHERE cp.last_read_seq = 0 AND cp.status = 'active' AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = cp.conversation_id AND c.status = 'active')"
      ).get() as { n: number };
      if (zeroRows.n > 0 && repos.conversation.advanceZeroCursorsForActiveJoin) {
        const advanced = repos.conversation.advanceZeroCursorsForActiveJoin();
        logger.info('[cursor-zero-fix] 存量零游标进场獭迁移完成（F20260929czi0）', { advanced });
      }
    } catch (e) {
      logger.warn('[cursor-zero-fix] 零游标迁移失败（不阻塞启动）', { error: e instanceof Error ? e.message : String(e) });
    }
  } catch (e) {
    logger.warn('[signal-ledger] 启动任务失败（不影响启动）', { error: e instanceof Error ? e.message : String(e) });
  }
}

/** sync 完成后的 chunk 迁移（独立于 migrateDatabase，PR 审视 -01） */
export function postSyncMigrations(db: Database.Database, logger: Logger, syncResult: SyncResult): void {
  migrateFeatureBodyToChunks(db, logger, syncResult.errors.length);
}

export function validateModelAliases(db: Database.Database, modelPool: { hasModel(alias: string): boolean }, logger: Logger): void {
  const allConfigs = db.prepare("SELECT otter_id, model_alias FROM otter_configs WHERE model_alias IS NOT NULL").all() as Array<{ otter_id: string; model_alias: string }>;
  for (const row of allConfigs) {
    if (!modelPool.hasModel(row.model_alias)) {
      logger.warn(`Otter ${row.otter_id} 引用了不存在的模型别名「${row.model_alias}」，invoke 时将回退到默认模型`);
    }
  }
}

export function shutdownDatabase(db: Database.Database, logger: Logger): void {
  closeDatabase(db, logger);
}

/**
 * Embedding 版本锚校验。
 *
 * bootstrap 时比对 worker 实际加载的模型元信息（modelId/modelRev/dim）与 embedding_meta 表存储的基线。
 * 不一致则禁用 vec 路径（检索结果的 vecCoverage.vecDisabled 向消费方暴露降级状态）。
 * 初次启动（表为空）写入基线。
 *
 * 失败模式：无 getMeta 方法（老接口）或 getMeta 超时/失败时跳过校验（vecEnabled=true）。
 *
 * 审视记录：原设计的 otter_context('system','embedding_degraded') 写入是双重死代码——
 * a) FK 约束（otter_id → otters.id）挡住 'system' 幽灵 id，写入必失败；
 * b) agent 的 get_context 工具按注入 otterId 读，无任何路径读 'system' 行，写了也没人消费。
 * agent 感知实际由 search_memory 结果的 vecCoverage 字段承担，故移除该写入。
 */
const GET_META_TIMEOUT_MS = 30_000;

/** 取 worker 当前 meta，带超时。超时/失败返回 null（调用方跳过校验，不崩 boot）。
 * 超时只截断"worker 永不 ready 也永不报错"的挂起态（onnxruntime 死锁等），
 * 不掩盖 mismatch——mismatch 在 meta 成功拿到后才判定（审视项）。
 * 依赖：getMeta 内部 waitForReady 的 waiters 由 worker ready/error/exit 事件兜底回收，
 * 超时后残留 waiter 最坏滞留为有界对象，无泄漏。 */
async function fetchCurrentMeta(
  embeddingGateway: EmbeddingGateway,
  logger: Logger,
): Promise<EmbedModelMeta | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const meta = await Promise.race([
      embeddingGateway.getMeta!(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`getMeta timeout after ${GET_META_TIMEOUT_MS}ms`)), GET_META_TIMEOUT_MS);
      }),
    ]);
    return meta;
  } catch (err) {
    logger.warn(`Failed to read embedding meta from worker, skipping version check: ${err}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 读存储基线。IO 错误（磁盘满/只读等）返回 null（跳过校验，不崩 boot）。
 * schema 缺失（no such table）单独识别并 error 级告警——那是 migration 没跑到的信号，
 * 不能像 IO 错误一样静默 skip（否则重演"静默跳过藏 10 天"，二轮审视项）。 */
async function readStoredMeta(repos: Repositories, logger: Logger): Promise<Partial<EmbedModelMeta> | null> {
  try {
    return await repos.memoryReader.getEmbeddingMeta();
  } catch (err) {
    if (err instanceof Error && err.message.includes("no such table")) {
      logger.error(`embedding_meta table missing — version anchor silently inactive, check migration: ${err}`);
    } else {
      logger.warn(`Failed to read embedding_meta from db, skipping version check: ${err}`);
    }
    return null;
  }
}

/** 初次启动写基线。写失败仅 warn（跳过校验，不崩 boot）。 */
async function writeBaseline(
  repos: Repositories,
  currentMeta: EmbedModelMeta,
  logger: Logger,
): Promise<void> {
  try {
    await repos.memoryWriter.setEmbeddingMeta(currentMeta);
    logger.info(`Embedding meta baseline recorded: ${currentMeta.modelId} rev=${currentMeta.modelRev} dim=${currentMeta.dim}`);
  } catch (err) {
    logger.warn(`Failed to write embedding meta baseline: ${err}`);
  }
}

export async function verifyEmbeddingVersion(
  embeddingGateway: EmbeddingGateway,
  repos: Repositories,
  logger: Logger,
): Promise<{ vecEnabled: boolean; reason?: string }> {
  // 显式禁用：OTTER_EMBEDDING=off 时无 worker 可校——直接降级
  // vec 路径（vecCoverage 如实报 disabled，storeEmbedding 跳过），
  // 不走 getMeta（禁用服务无该方法，且 waitForReady 会永久挂起）。
  if (process.env.OTTER_EMBEDDING === "off") {
    const sqliteMemoryRepo = repos.memory as { disableVec?: () => void };
    if (typeof sqliteMemoryRepo.disableVec === "function") {
      sqliteMemoryRepo.disableVec();
    }
    logger.warn("Embedding disabled via OTTER_EMBEDDING=off — vec path degraded, memory search is FTS-only");
    return { vecEnabled: false, reason: "OTTER_EMBEDDING=off" };
  }
  // 兼容老接口（无 getMeta）：跳过校验，保持原有行为。
  // 注意不能用 available 判断——它是 worker ready 的时序快照，bootstrap 时恒为 false，
  // 会让校验永远走不到（根因）。getMeta 内部会 waitForReady，直接调用即可。
  if (typeof embeddingGateway.getMeta !== "function") {
    return { vecEnabled: true };
  }

  const currentMeta = await fetchCurrentMeta(embeddingGateway, logger);
  if (!currentMeta) return { vecEnabled: true };

  const stored = await readStoredMeta(repos, logger);
  if (!stored) return { vecEnabled: true };

  // 初次启动：表为空，写入基线
  if (!stored.modelId) {
    await writeBaseline(repos, currentMeta, logger);
    return { vecEnabled: true };
  }

  // 一致性校验
  const consistent =
    stored.modelId === currentMeta.modelId &&
    stored.modelRev === currentMeta.modelRev &&
    stored.dim === currentMeta.dim;

  if (consistent) {
    return { vecEnabled: true };
  }

  // 不一致 → 降级
  logger.error(`Embedding version mismatch, degrading to FTS-only: stored=${JSON.stringify(stored)} current=${JSON.stringify(currentMeta)}`);

  // 禁用 vec 路径（SqliteMemoryRepository 特有方法）
  const sqliteMemoryRepo = repos.memory as { disableVec?: () => void };
  if (typeof sqliteMemoryRepo.disableVec === "function") {
    sqliteMemoryRepo.disableVec();
  }

  return { vecEnabled: false, reason: "version_mismatch" };
}

export function syncApiKeyToAgentAuth(llmConfig: AppConfig["llm"], logger: Logger): void {
  const homeDir = os.homedir();
  const agentDir = path.join(homeDir, ".pi", "agent");
  const authPath = path.join(agentDir, "auth.json");
  let auth: Record<string, string> = {};
  try {
    auth = JSON.parse(fs.readFileSync(authPath, "utf-8"));
  } catch {
    /* 文件不存在或格式错误，使用空对象 */
  }

  let changed = false;

  for (const mc of llmConfig.models) {
    if (!mc.apiKey) continue;
    const key = mc.alias;
    if (auth[key] !== mc.apiKey) {
      auth[key] = mc.apiKey;
      changed = true;
    }
  }

  if (changed) {
    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(authPath, JSON.stringify(auth, null, 2), { mode: 0o600 });
    logger.info(`Synced API keys to ${authPath}`);
  }
}

/** 启动窗口期孤儿 invoke 延迟 reconcile 设置已拆至 invoke-reconcile.ts
 *  （结构性拆分）。本文件曾残留同名死代码副本（app.ts 实际 import 自 invoke-reconcile.ts），
 * 顺手清理。 */
