import { DomainError } from "@entities/errors";

export interface RoutineRetirementScope {
  otterId: string;
  callerOtterId: string;
  conversationId: string;
}

export interface RetirementSnapshot {
  generation: string;
}

export interface RoutineRetirementStore {
  inspect(scope: RoutineRetirementScope): RetirementSnapshot;
  commit(scope: RoutineRetirementScope, read: RetirementSnapshot, at: string): void;
}

export interface RetirementRuntime {
  withGenerationWrite<T>(otterId: string, run: () => Promise<T>): Promise<T>;
}

export class RoutineRetirement {
  constructor(private readonly store: RoutineRetirementStore, private readonly runtime: RetirementRuntime) {}

  async commit(scope: RoutineRetirementScope): Promise<void> {
    await this.runtime.withGenerationWrite(scope.otterId, async () => {
      const read = this.store.inspect(scope);
      // No await from the snapshot read through the synchronous host transaction.
      this.store.commit(scope, read, new Date().toISOString());
    });
  }
}

/** 解散链路的报错一律是真实异常（目标不可核实 / 乐观并发冲突 / 事务未按预期生效），
 *  不再有「业务闸式保留」。每条错误都说明实际发生了什么，由调用方如实呈递。 */
export function retirementConflict(otterId: string, detail: string): never {
  throw new DomainError(`解散 ${otterId} 中止：${detail}`, "conflict");
}
