/**
 * 定时任务离线语义（F20261223schof）——执行证据端口。
 *
 * 证据归属总纲：一次运行的证据只归本轮 execution（executionId 归属），
 * 不串账到另一轮。句柄由触发方按 executionId 创建，经 invoke 上下文（ALS）
 * 穿透到闸与执行机；闸与执行机只负责「落证据」，判定权限恒在调度器
 * （assertAutoRerunAllowed / 结算裁决）。
 */

/** 结构化失败归因。值域冻结为四值；新值视为新机制（需走提案与审视）。 */
export const SCHEDULED_FAILURE_REASONS = [
  /** 闸 pre-RPC 拒绝：约束机离线或调用机不在冻结集合（绑定违反）。 */
  'target_machine_offline',
  /** 执行机 waiter 终态不可证：session-down / 超时 / 发送不可证，统一 unknown。 */
  'action_result_unknown',
  /** 结算窗内未能拿到正向完成证明（模型正常结束+invoke_end 不构成完成依据）。 */
  'settlement_unconfirmed',
  /** 启动对账把遗留 running 行收敛为 failed（重启前状态不可证）。 */
  'reconcile_stale',
] as const;

export type ScheduledFailureReason = (typeof SCHEDULED_FAILURE_REASONS)[number];

export function isScheduledFailureReason(value: string): value is ScheduledFailureReason {
  return (SCHEDULED_FAILURE_REASONS as readonly string[]).includes(value);
}

/** 证据严重度序（单调合并的「升」向）：结果不可证（可能已产生效果）最重，
 *  已知离线拒绝次之，结算未确认再次，对账收敛最轻。
 *  合并规则=严重度只升不降：未知结果只能升级覆盖较轻原因，绝不能被抹掉。 */
export function scheduledFailureSeverity(reason: ScheduledFailureReason): number {
  switch (reason) {
    case 'action_result_unknown': return 3;
    case 'target_machine_offline': return 2;
    case 'settlement_unconfirmed': return 1;
    case 'reconcile_stale': return 0;
  }
}

/**
 * 执行证据句柄（invoke 级上下文注入）。
 * record 语义：仓储层单调合并——failure_reason 只升不降
 * （已写非空 reason 的行不被覆盖；attempt_machine_id 仅在行内为空时补写）。
 * 写失败必须抛错——「结果不可证旗标」先验依赖证据可读性。
 */
export interface ScheduledExecutionEvidenceHandle {
  readonly executionId: string;
  record(reason: ScheduledFailureReason, attemptMachineId: string | null): Promise<void>;
  /** 内存旗标：本执行已落过「结果未知」类证据（action_result_unknown /
   *  target_machine_offline / settlement_unconfirmed）。重跑守卫 O(1) 先验用；
   *  持久 reason 仍是最终裁决依据（旗标只是快速通道）。 */
  readonly hasUnprovableEvidence: boolean;
}

/** 证据句柄登记表（进程内共享）：换轨路径（signalRouter fire-and-forget）下，
 *  调度器触发时按锚点 entry id 登记，路由器点火投影 ChainInput 时按 triggerMessageId 取回。
 *  登记/清理由调度器负责（watch 完成后 delete）；拿不到句柄 = 无证据可落（遗留路径），
 *  闸按无句柄降级（不落证据不报错——遗留行为不变）。 */
export class ScheduledEvidenceRegistry {
  private readonly handles = new Map<string, ScheduledExecutionEvidenceHandle>();

  set(triggerEntryId: string, handle: ScheduledExecutionEvidenceHandle): void {
    this.handles.set(triggerEntryId, handle);
  }

  get(triggerEntryId: string): ScheduledExecutionEvidenceHandle | undefined {
    return this.handles.get(triggerEntryId);
  }

  delete(triggerEntryId: string): void {
    this.handles.delete(triggerEntryId);
  }
}
