import { DomainError } from "@entities/errors";

export interface RoutineRetirementScope {
  otterId: string;
  callerOtterId: string;
  conversationId: string;
}

export interface RetirementSnapshot {
  generation: string;
  roomEpoch: number | null;
  roomKeys: readonly string[];
  deliveryEntryId: string;
  roomDeliveryKey: string | null;
  lastInvoke: string | null;
}

export interface RoutineRetirementStore {
  inspect(scope: RoutineRetirementScope): RetirementSnapshot;
  commit(scope: RoutineRetirementScope, read: RetirementSnapshot, at: string): void;
}

export interface RetirementRuntime {
  isRunning(otterId: string): boolean;
  withGenerationWrite<T>(otterId: string, run: () => Promise<T>): Promise<T>;
  confirmIdle(scope: RoutineRetirementScope, read: RetirementSnapshot): Promise<boolean>;
}

export function preserveOtter(otterId: string, reason: string): never {
  throw new DomainError(`保留小獭 ${otterId}：${reason}。未执行退场`, "conflict");
}

export class RoutineRetirement {
  constructor(private readonly store: RoutineRetirementStore, private readonly runtime: RetirementRuntime) {}

  async commit(scope: RoutineRetirementScope): Promise<void> {
    const { otterId } = scope;
    await this.runtime.withGenerationWrite(otterId, async () => {
      const read = this.store.inspect(scope);
      let provenIdle = false;
      try { provenIdle = await this.runtime.confirmIdle(scope, read); }
      catch { /* Missing or unreadable runtime proof is not an empty inbox. */ }
      if (!provenIdle) preserveOtter(otterId, "运行时工作未结束或无法确证");
      // No await from the live-owner check through the synchronous host transaction.
      if (this.runtime.isRunning(otterId)) preserveOtter(otterId, "执行体仍在运行");
      this.store.commit(scope, read, new Date().toISOString());
    });
  }
}
