import type { InboxState, SubmissionId } from "@earendil-works/pi-durable";
import { textResponse, type ToolResponse } from "@usecases/ports/agent-tools";
import type { Logger } from "@usecases/ports/logger";

const STEER_WAKE = Symbol("user Steer ended wait");

/** One prompt's local association of trusted submissions with executing waits, not another inbox. */
export class DurableWaitSteer {
  private readonly userSteers = new Set<SubmissionId>();
  private readonly waits = new Set<AbortController>();

  constructor(private readonly readInbox: () => Promise<InboxState | undefined>, private readonly logger: Logger) {}

  accepted(id: SubmissionId): void {
    this.userSteers.add(id);
    void this.checkPending();
  }

  async run(execute: (signal: AbortSignal) => Promise<ToolResponse>, upstream: AbortSignal | undefined, until: unknown): Promise<ToolResponse> {
    const wake = new AbortController();
    const signal = upstream ? AbortSignal.any([upstream, wake.signal]) : wake.signal;
    this.waits.add(wake);
    try {
      // Start the real wait before the inbox read, preserving its normal validation and cancellation.
      const result = execute(signal);
      void this.checkPending();
      return await result;
    } catch (error) {
      if (error !== STEER_WAKE) throw error;
      upstream?.throwIfAborted();
      // A blank until is a plain timer; there is no check result to report.
      const checking = typeof until === "string" && until.trim() !== "";
      return textResponse(checking ? "因插话提前结束等待，还没确认检查结果。" : "因插话提前结束等待。");
    } finally {
      this.waits.delete(wake);
    }
  }

  clear(): void {
    this.userSteers.clear();
    this.waits.clear();
  }

  private async checkPending(): Promise<void> {
    if (!this.userSteers.size) return;
    const steers = [...this.userSteers];
    const waits = [...this.waits];
    // Capture both sides before the read. A completed wait is removed and a newer wait
    // must make its own check: this snapshot can outlive an SDK postTools boundary.
    // Failure only loses the optional wake; it must not undo admission or replay the input.
    try {
      const inbox = await this.readInbox();
      const queued = new Set(inbox?.items.filter(item => item.mode === "steer").map(item => item.id));
      const canWake = steers.some(id => this.userSteers.has(id) && queued.has(id));
      for (const id of steers) if (!queued.has(id)) this.userSteers.delete(id);
      if (canWake) for (const wake of waits) if (this.waits.has(wake)) wake.abort(STEER_WAKE);
    } catch (error) {
      this.logger.warn("wait wake inbox read failed after user Steer admission", { error: String(error) });
    }
  }
}
