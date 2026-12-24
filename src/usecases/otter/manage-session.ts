import type { OtterSession } from "@entities/otter/otter-session";
import {
  canArchiveSession,
  archiveReasonToSessionStatus,
  buildNewSession,
} from "@entities/otter/otter-session";
import type { MemoryLayer } from "@entities/memory/memory-entry";
import { DomainError } from "@entities/errors";
import type { OtterRepository } from "./otter-repository";
import type { AgentGateway } from "./agent-gateway";
import type { Logger } from "@usecases/ports/logger";
import { redactSecrets } from "@usecases/security/redact-secrets";
// 有效模型解析（createSession/restartSession 快照用）
import type { OtterConfigProvider } from "@usecases/ports/otter-config-provider";
import type { ModelPoolLike } from "@usecases/ports/model-pool-like";
import { resolveEffectiveModel } from "@usecases/ports/otter-config-provider";

/** Gateway: 查询 otter 关联的对话 ID（由 main.ts 装配 ManageConversation 实现） */
export interface ConversationQueryGateway {
  getIdsByOtterId(otterId: string): Promise<string[]>;
}

/** Gateway: 记忆层转换（由 main.ts 装配 ManageMemory 实现） */
export interface MemoryLayerGateway {
  updateLayer(
    conversationId: string,
    from: MemoryLayer,
    to: MemoryLayer,
  ): Promise<void>;
}

export interface ArchiveSessionInput {
  reason: string;
  isNegativeCase: boolean;
  summary?: string;
}

export class ManageSession {
  /* eslint-disable max-params -- 新增 otterConfigProvider + modelPool 用于有效模型解析 */
  constructor(
    private readonly repo: OtterRepository,
    private readonly agentGateway: AgentGateway,
    /** 可读暴露（agent-invoker 手动重启空摘要自动交接解析对话 ID 用）
     *  ConversationQueryGateway 是纯查询窄接口，暴露不改变 usecase 写路径 */
    readonly conversationQuery: ConversationQueryGateway,
    private readonly memoryLayer: MemoryLayerGateway,
    private readonly logger: Logger,
    /** 可选——用于有效模型解析（createSession/restartSession 快照）。未注入时 session.modelAlias 不写入 */
    private readonly otterConfigProvider?: OtterConfigProvider,
    /** 可选——用于有效模型解析。未注入时 session.modelAlias 不写入 */
    private readonly modelPool?: ModelPoolLike,
  ) {}

  private generationWrite<T>(otterId: string, write: () => Promise<T>, resetChannel?: 'normal' | 'handoff'): Promise<T> {
    return this.agentGateway.withGenerationWrite?.(otterId, write, resetChannel) ?? write();
  }

  /**
   * 创建新 Session。
   * 前置条件：该 otter 无 active session。
   * previousSessionId 指向前一个 session（链式关系）。
   * summary：写入新行，供下一轮 invoke 注入新獭生上下文
   * （restart 的「前情摘要」原本只写旧行，新 session 永远读不到）。
   */
  async createSession(
    otterId: string,
    params?: { summary?: string },
  ): Promise<OtterSession> {
    return this.generationWrite(otterId, () => this.createSessionOwned(otterId, params));
  }

  private async createSessionOwned(otterId: string, params?: { summary?: string }): Promise<OtterSession> {
    /** 前置条件检查：不允许同时存在两个 active session */
    const activeSession = await this.repo.getActiveSession(otterId);
    if (activeSession) {
      throw new DomainError(
        `Otter ${otterId} already has an active session: ${activeSession.id}`,
        "conflict",
      );
    }

    /** 查询历史以获取前一个 session（链式关系） */
    const history = await this.repo.getSessionHistory(otterId);
    const previousSessionId = history.length > 0 ? history[0].id : null;

    // 解析有效模型作为 session 快照
    const resolvedModel = this.resolveModelForSession(otterId);
    // 前情摘要是 LLM 自由文本（restart_session 工具），写入前脱敏
    const session = buildNewSession(otterId, previousSessionId, params?.summary ? redactSecrets(params.summary) : null, resolvedModel);

    await this.repo.createSession(session);

    // 记录 Session 创建日志
    this.logger.info('Session created', {
      otterId,
      sessionId: session.id,
      previousSessionId,
      action: 'create',
    });

    return session;
  }

  async getActiveSession(otterId: string): Promise<OtterSession | null> {
    return this.repo.getActiveSession(otterId);
  }

  /** 更新 session 摘要（restart 竞态认领既有新行时补写前情；写入前脱敏） */
  async setSessionSummary(sessionId: string, summary: string): Promise<void> {
    await this.repo.setSessionSummary(sessionId, redactSecrets(summary));
  }

  /**
   * 归档 Session（完整业务操作）。
   * 含：状态更新 + 工作记忆转历史 + Agent reset。
   * 通过 Gateway 接口调用跨上下文能力，不直接依赖 conversation/memory 上下文。
   */
  async archiveSession(
    sessionId: string,
    params: ArchiveSessionInput,
    /** Agent reset 渠道——handoff=交接冻结锁已由调用方持有（走锁旁路，
     *  避免与交接锁自死锁：9/23 实证 4 獭连续「Lock acquire timeout」，等的是自己）。
     *  缺省 normal=常规 invoke 池复用锁路径。 */
    channel?: 'normal' | 'handoff',
  ): Promise<OtterSession> {
    if (!this.agentGateway.withGenerationWrite) return this.archiveSessionOwned(sessionId, params, channel);
    const session = await this.repo.getSessionById(sessionId);
    if (!session) throw new DomainError(`Session ${sessionId} not found`, 'not_found');
    return this.generationWrite(session.otterId, () => this.archiveSessionOwned(sessionId, params, channel), channel ?? 'normal');
  }

  private async archiveSessionOwned(sessionId: string, params: ArchiveSessionInput, channel?: 'normal' | 'handoff'): Promise<OtterSession> {
    // 二轮审视repo.archiveSession 会把 params.summary 写入旧行
    // otter_sessions.summary（restart/dissolve 传 LLM 原文），入口统一脱敏
    const safeParams: ArchiveSessionInput = params.summary
      ? { ...params, summary: redactSecrets(params.summary) }
      : params;
    const { session, targetStatus, archivedAt } =
      await this.archiveSessionCore(sessionId, safeParams);

    /** Agent reset（重置上下文） */
    await this.agentGateway.reset(session.otterId, undefined, channel ?? 'normal');

    // 记录 Session 归档日志
    this.logger.info('Session archived', {
      otterId: session.otterId,
      sessionId,
      reason: params.reason,
      isNegativeCase: params.isNegativeCase,
      action: 'archive',
    });

    return {
      ...session,
      status: targetStatus,
      archivedAt,
      archiveReason: safeParams.reason,
      isNegativeCase: safeParams.isNegativeCase,
      summary: safeParams.summary ?? null,
    };
  }

  /**
   * 归档核心逻辑（不含 Agent reset）。
   * 提取为独立方法，供 archiveSession 内部组合（reset 在其后统一执行）。
   */
  private async archiveSessionCore(
    sessionId: string,
    params: ArchiveSessionInput,
  ) {
    /** 1. 查询 session */
    const session = await this.repo.getSessionById(sessionId);
    if (!session) {
      throw new DomainError(`Session not found: ${sessionId}`, "not_found");
    }

    /** 2. 不变量校验 */
    if (!canArchiveSession(session.status)) {
      throw new DomainError(
        `Session is not active: ${sessionId} (status=${session.status})`,
        "validation",
      );
    }

    /** 保存归档前状态（用于回滚） */
    const originalStatus = session.status;

    /** 3. 计算目标状态（回归守护） */
    const targetStatus = archiveReasonToSessionStatus(params.reason);
    const archivedAt = new Date().toISOString();

    /** 4. 更新 session 状态 */
    await this.repo.archiveSession(sessionId, targetStatus, params, archivedAt);

    /** 5. 工作记忆转历史 */
    const conversationIds = await this.conversationQuery.getIdsByOtterId(
      session.otterId,
    );
    for (const conversationId of conversationIds) {
      await this.memoryLayer.updateLayer(
        conversationId,
        "working",
        "historical",
      );
    }

    return { session, targetStatus, archivedAt, conversationIds, originalStatus };
  }

  async getSessionHistory(otterId: string): Promise<OtterSession[]> {
    return this.repo.getSessionHistory(otterId);
  }

  /**
   * 重启獭生：归档当前 session + 创建新 session（含前情摘要）。
   * archiveSession 失败直接上抛，不做竞态认领——
   * 竞态窗口仅存在于 archive 成功后、create 之前的极短间隔。
   *
   * 竞态认领：archive 需等 pi 锁（in-flight invoke 可达数分钟），
   * 窗口内新 invoke 的兜底可能已建新行。此时 archive+reset 已真实执行，
   * 撞 conflict 不是用户错误——认领既有新行、补写 summary，按成功处理。
   *
   * 从 controller 提取，供 agent tool 和 HTTP API 共用。
   * 增可选 reason 参数——'compaction'（水位交接）与 'restart'（手动/自重启/熔断）
   * 在域层区分世代成因（UI Session Chain / 统计可按 reason 区分）；缺省 'restart' 兼容全部既有调用方。
   * 硬约束：archive 成功后 → 写 config → createSession，顺序不可调换。
   */
  async restartSession(
    otterId: string,
    summary?: string,
    modelAlias?: string,
    reason: 'restart' | 'compaction' = 'restart',
    /** Agent reset 渠道——handoff=交接冻结锁已由调用方持有（锁旁路）。缺省 normal。 */
    channel?: 'normal' | 'handoff',
  ): Promise<OtterSession> {
    return this.generationWrite(otterId, () => this.restartSessionOwned(otterId, summary, modelAlias, reason, channel), channel ?? 'normal');
  }

  // eslint-disable-next-line complexity -- 保留原重启顺序与兼容分支，只将所有权放到外层。
  private async restartSessionOwned(otterId: string, summary: string | undefined, modelAlias: string | undefined,
    reason: ArchiveSessionInput['reason'], channel?: 'normal' | 'handoff'): Promise<OtterSession> {
    // 1. 归档当前 active session（含 agent session reset，确保旧 agent 会话被清理）
    // summary 是 LLM 自由文本，入口统一脱敏（archive/create/adopt 各路径与返回值一致）
    const safeSummary = summary ? redactSecrets(summary) : undefined;
    const active = await this.repo.getActiveSession(otterId);
    if (active) {
      await this.archiveSessionOwned(active.id, {
        reason,
        isNegativeCase: false,
        summary: safeSummary,
      }, channel);
    } else {
      // M-9af49d4a 审视修复（严重 2）：重试半态防御——首次交接可能已归档旧世代但 transcript
      // reset 失败（active 已为 null 不代表 transcript 已 reset）。无条件补 agent reset：
      // 幂等（多一次 pi.reset 边界无害），否则「重试成功」会跳过 reset 静默复现
      // 水位循环根因（无 reset 的新世代 + 档案不注入）。
      await this.agentGateway.reset(otterId, undefined, channel ?? 'normal');
    }

    // 2. 硬约束：archive 成功后 → 写 config → createSession
    // 写回 config 必须在 archive 成功之后，否则 archive 失败会导致当前世下一次 invoke 偷换模型
    if (modelAlias && this.otterConfigProvider) {
      const existingConfig = this.otterConfigProvider.getConfig(otterId);
      this.otterConfigProvider.setConfig(otterId, {
        ...(existingConfig ?? { otterType: "big" }),
        modelAlias,
      });
    }

    // 3. 创建新 session（写入前情摘要 + 解析后的新模型快照）
    try {
      const session = await this.createSessionOwned(otterId, { summary: safeSummary });
      this.logger.info("Session restarted", {
        otterId,
        sessionId: session.id,
        action: "restart",
        ...(modelAlias && { newModelAlias: modelAlias }),
      });
      return session;
    } catch (err) {
      // An unexplained active row is not a receipt for an exclusive switch.
      if (this.agentGateway.holdsGenerationWrite?.(otterId)) throw err;
      // 4. 竞态认领（仅旧装配）
      if (err instanceof DomainError && err.kind === "conflict") {
        const adopted = await this.repo.getActiveSession(otterId);
        if (adopted) {
          if (safeSummary) {
            await this.repo.setSessionSummary(adopted.id, safeSummary);
          }
          this.logger.info("Restart adopted backfilled session", {
            otterId,
            sessionId: adopted.id,
            action: "restart_adopt",
          });
          return safeSummary ? { ...adopted, summary: safeSummary } : adopted;
        }
      }
      throw err;
    }
  }

  /**
   * 解析 otter 的有效模型用于 session 快照。
   * 未注入依赖时返回 null（不写入快照）。
   */
  private resolveModelForSession(otterId: string): string | null {
    if (!this.otterConfigProvider || !this.modelPool) return null;
    const config = this.otterConfigProvider.getConfig(otterId);
    return resolveEffectiveModel(config, this.modelPool).alias;
  }
}
