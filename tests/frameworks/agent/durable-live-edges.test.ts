import { describe, expect, it } from "vitest";
import type { ConversationView } from "@earendil-works/pi-durable";
import { DurableLiveEdges } from "@frameworks/agent/durable-event-stream";
import type { AgentStreamEvent } from "@usecases/ports/sdk-invoke-port";

function observedFailure(taskId: number, trigger: "threshold" | "overflow") {
  return {
    entries: [],
    docs: { "pi.live": { compactionFailure: { taskId, trigger, error: "no summary" } } },
  } as unknown as ConversationView;
}

describe("live compaction failures across watcher attachment", () => {
  it("ignores a failure from the initial snapshot and emits a subsequent failure only once", () => {
    const events: AgentStreamEvent[] = [];
    const edges = new DurableLiveEdges(event => events.push(event));
    const historical = observedFailure(3, "threshold");
    const failing = observedFailure(4, "overflow");
    edges.seed(historical);
    edges.observe(historical);
    edges.observe(failing);
    edges.observe(failing);
    expect(events).toEqual([{ type: "compaction_end", reason: "overflow", errorMessage: "no summary" }]);
  });
});
