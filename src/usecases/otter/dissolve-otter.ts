import { canDissolveOtter } from "@entities/otter/otter";
import { DomainError } from "@entities/errors";
import type { OtterRepository } from "./otter-repository";
import type { AgentGateway } from "./agent-gateway";
import type { ManageSession, ArchiveSessionInput } from "./manage-session";
import { type RoutineRetirement, type RoutineRetirementScope } from "./routine-retirement";

export class DissolveOtter {
  constructor(
    private readonly repo: OtterRepository,
    private readonly agentGateway: AgentGateway,
    private readonly manageSession: ManageSession,
    private readonly deps?: {
      /** dissolve 事务内 settle 其 pending——
       *  行动人不存在后，名下 in_progress 派发无主，落 failed 终态（清账侧，
       *  与 pendingClause 的 dissolved 过滤互为哑火/清账两面）。可选注入，失败仅日志。 */
      settlePendingForOtter?: (otterId: string) => Promise<number>;
      /** dissolve 出站清算——该獭已发出、tsp 指向
       *  active 目标但从未记账的信号槽位，补 aborted 墓碑（发言人已不存在，
       *  信号永不派发；不补则永久 pending，僵尸信号）。可选注入，失败仅日志。 */
      abortUnattemptedOutgoing?: (otterId: string) => Promise<number>;
      /** dissolve 入站清算——别人 yield 给已解散獭、从未记账的信号槽位补
       *  aborted 墓碑（目标不存在，信号永不点火；不补则每次补扫被 skipped_inactive
       *  静默跳过，无账无痕且占 SCAN_LIMIT 名额）。可选注入，失败仅日志。 */
      abortUnattemptedIncoming?: (otterId: string) => Promise<number>;
      /** 派工台账 dissolve 记账钩子（created/dispatched → dissolved）。
       *  可选注入，失败仅日志。 */
      markDispatchDissolved?: (otterId: string) => Promise<number>;
      /** 等待方生命周期规则①：獭解散 → 其名下 WAITING_OTTER 的
       *  matter 自动转回 OPEN 待重派（消灭无声悬挂；每日扫描兜底）。可选注入，失败仅日志。 */
      reopenMattersForDissolvedOwner?: (otterId: string) => Promise<number>;
      logger?: { warn(message: string, context?: Record<string, unknown>): void; info?: (message: string, context?: Record<string, unknown>) => void };
      routineRetirement?: RoutineRetirement;
    },
  ) {}

  /**
   * 解散 Otter（完整业务操作）。
   * 含：归档 active session（含记忆转换 + Agent reset）+ 状态更新 + Agent 销毁。
   * 复杂度控制：两段清账副作用抽私有方法（settlePendingDispatches / abortOutgoingSignals）。
   */
  async execute(otterId: string, summary?: string): Promise<void> {
    /** 1. 查询 Otter */
    const otter = await this.repo.getById(otterId);
    if (!otter) {
      throw new DomainError(`Otter not found: ${otterId}`, "not_found");
    }

    /** 2. 不变量校验 */
    // 大獭永远不可解散（搭档 2026-11-17 定调）。
    // big 獭是对话常驻/宿主执行体，解散不可逆且影响面跨对话——任何入口（工具/HTTP/清理）一律拒绝。
    // 事故背景：2026-11-16 端云改造大獭按不属本对话的 ID 误解散了「三省吾身」大獭。
    if (otter.type === 'big') {
      throw new DomainError(
        `大獭（big 獭）不可解散，永久保留: ${otterId}`,
        "validation",
      );
    }
    if (!canDissolveOtter(otter.status)) {
      throw new DomainError(
        `Cannot dissolve otter with status: ${otter.status}`,
        "validation",
      );
    }

    /** 3. 归档 active session（含记忆层转换 + Agent reset） */
    const activeSession = await this.manageSession.getActiveSession(otterId);
    if (activeSession) {
      const archiveInput: ArchiveSessionInput = {
        reason: "dissolve",
        isNegativeCase: false,
        summary,
      };
      await this.manageSession.archiveSession(activeSession.id, archiveInput);
    }

    /** 4. 更新状态为 dissolved（回归守护） */
    await this.repo.dissolve(otterId, new Date().toISOString());
    await this.cleanupDissolved(otterId);
  }

  /** The tool uses only this path; explicit administrative operations retain execute(). */
  async retireRoutine(scope: RoutineRetirementScope): Promise<string[]> {
    const { otterId } = scope;
    if (!this.deps?.routineRetirement) {
      throw new DomainError(`例行退场依赖未注入，无法解散 ${otterId}`, "validation");
    }
    await this.deps.routineRetirement.commit(scope);
    // Host archive + participant departure + non-admittable status are committed.
    // Do not change the whole conversation's memory layer for a single temporary actor.
    // reset 失败如实上抛（不再吞成警告）：解散已落库，但执行体上下文未清理是真实异常，
    // 回执必须说明实际状态（已解散、清理未完成），不能伪装成干净成功。
    try { await this.agentGateway.reset(otterId); }
    catch (error) {
      this.deps.logger?.warn("Routine retirement reset failed after archive", { otterId, error: String(error) });
      throw new DomainError(`解散 ${otterId} 已落库，但执行体上下文清理失败：${error instanceof Error ? error.message : String(error)}（执行体可能仍占用资源，需人工核查）`, "conflict");
    }
    try { await this.cleanupDissolved(otterId); }
    catch (error) {
      this.deps.logger?.warn("Routine retirement cleanup failed after archive", { otterId, error: String(error) });
      throw new DomainError(`解散 ${otterId} 已落库，但执行体回收失败：${error instanceof Error ? error.message : String(error)}（执行体可能仍占用资源，需人工核查）`, "conflict");
    }
    return [];
  }

  private async cleanupDissolved(otterId: string): Promise<void> {
    /** 派工台账记账——该獭名下全部派工记录落 dissolved 终态
     *  （dissolve 销毁獭本体，全局事件不分对话）。失败仅日志：台账是记账面不是控制面，
     *  与 4.5/4.6/4.7 清账同模式，不阻断 dissolve 主流程。 */
    await this.markDispatchRecordsDissolved(otterId);

    /** 4.5/4.6/4.7 信号台账双面清账（均失败仅日志，不阻断主流程） */

    /** 4.5/4.6/4.7 信号台账双面清账（均失败仅日志，不阻断主流程） */
    await this.settlePendingDispatches(otterId);
    await this.abortOutgoingSignals(otterId);
    await this.abortIncomingSignals(otterId);

    /** 待办板等待方消亡规则——名下 WAITING_OTTER 事项转回 OPEN */
    await this.reopenOwnerMatters(otterId);

    /** 5. 销毁 Agent（回归守护） */
    await this.agentGateway.destroy(otterId);
  }

  /** 派工台账 dissolve 记账——该獭名下全部 created/dispatched
   *  记录落 dissolved（全局事件，不分对话）。失败仅日志：与 4.5/4.6/4.7 清账同模式。 */
  private async markDispatchRecordsDissolved(otterId: string): Promise<void> {
    if (!this.deps?.markDispatchDissolved) return;
    try {
      const dissolved = await this.deps.markDispatchDissolved(otterId);
      if (dissolved > 0) {
        this.deps.logger?.info?.('[dispatch-ledger] dissolve 记账：派工记录落 dissolved', { otterId, dissolved });
      }
    } catch (e) {
      this.deps?.logger?.warn('[dispatch-ledger] dissolve 记账失败（不阻断解散）', { otterId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** 阻尼 dissolve 事务内销账名下 in_progress 派发——
   *  行动人已不存在，其 in_progress 永无 settle 来源（孤儿账）。落 failed 终态
   *  与 pendingClause 的 dissolved 过滤双保险（09-03 事故的场景根治）。
   *  失败仅日志：账面清理不阻断 dissolve 主流程。 */
  private async settlePendingDispatches(otterId: string): Promise<void> {
    if (!this.deps?.settlePendingForOtter) return;
    try {
      const settled = await this.deps.settlePendingForOtter(otterId);
      if (settled > 0) {
        this.deps.logger?.warn(`[signal-ledger] dissolve 翻篇：已解散獭名下 in_progress 派发落 failed`, { otterId, settled });
      }
    } catch (e) {
      this.deps.logger?.warn('[signal-ledger] dissolve 销账失败（不阻断解散）', { otterId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** dissolve 出站清算——该獭发出的 completed 消息，
   *  tsp 指向 active 目标且从未记账的槽位补 aborted/dissolve 墓碑。发言人已解散，
   *  其 yield 信号永不派发；不补则 pendingClause（sender 不限 dissolved）会把这些
   *  槽位永久算 pending（僵尸信号，本次事故的弹药库残余）。
   *  与 4.5 的分工：4.5 清【入站】in_progress 孤儿账；4.6 清【出站】从未记账的裸槽位。
   *  失败仅日志：账面清理不阻断 dissolve 主流程。 */
  private async abortOutgoingSignals(otterId: string): Promise<void> {
    if (!this.deps?.abortUnattemptedOutgoing) return;
    try {
      const aborted = await this.deps.abortUnattemptedOutgoing(otterId);
      if (aborted > 0) {
        this.deps.logger?.warn(`[signal-ledger] dissolve 出站清算：已解散獭的未派发信号补 aborted 墓碑`, { otterId, aborted });
      }
    } catch (e) {
      this.deps.logger?.warn('[signal-ledger] dissolve 出站清算失败（不阻断解散）', { otterId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** 等待方生命周期规则①：owner 獭解散 → WAITING_OTTER 事项回 OPEN。
   *  与 4.5/4.6/4.7 同模式：账面清理不阻断 dissolve 主流程，失败仅日志。 */
  private async reopenOwnerMatters(otterId: string): Promise<void> {
    if (!this.deps?.reopenMattersForDissolvedOwner) return;
    try {
      const reopened = await this.deps.reopenMattersForDissolvedOwner(otterId);
      if (reopened > 0) {
        this.deps.logger?.warn(`[matter-loop] dissolve 等待方消亡：已解散獭名下 ${reopened} 件 WAITING_OTTER 事项转回 OPEN 待重派`, { otterId, reopened });
      }
    } catch (e) {
      this.deps.logger?.warn('[matter-loop] dissolve 事项重开失败（不阻断解散）', { otterId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** dissolve 入站清算——别人 yield 给已解散獭、从未记账的信号槽位补 aborted 墓碑。
   *  与 abortOutgoingSignals 对称：出站清「它发给别人的」，入站清「别人发给它的」。
   *  不补则这些信号永远停在 pending 判据边缘——每次补扫被 routeTarget 判
   *  skipped_inactive 静默跳过，无账无痕（排查不可见）且占 SCAN_LIMIT 名额。 */
  private async abortIncomingSignals(otterId: string): Promise<void> {
    if (!this.deps?.abortUnattemptedIncoming) return;
    try {
      const aborted = await this.deps.abortUnattemptedIncoming(otterId);
      if (aborted > 0) {
        this.deps.logger?.warn(`[signal-ledger] dissolve 入站清算：指向已解散獭的未消费信号补 aborted 墓碑（#827）`, { otterId, aborted });
      }
    } catch (e) {
      this.deps.logger?.warn('[signal-ledger] dissolve 入站清算失败（不阻断解散）', { otterId, error: e instanceof Error ? e.message : String(e) });
    }
  }
}
