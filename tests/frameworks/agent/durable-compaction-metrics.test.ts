import { describe, expect, it } from "vitest";
import { CompactionEntry, type ConversationView } from "@earendil-works/pi-durable";
import { DurableEventStream } from "@frameworks/agent/durable-event-stream";
import type { AgentStreamEvent } from "@usecases/ports/sdk-invoke-port";

function observedSummaries() {
  const entries = [
    { id: 5, kind: CompactionEntry.kind, data: { reason: "manual" } },
    { id: 6, kind: CompactionEntry.kind, data: { reason: "threshold" } },
    { id: 7, kind: CompactionEntry.kind, data: { reason: "overflow" } },
  ];
  return { entries, docs: {} } as unknown as ConversationView;
}

describe("durable stream compaction summaries", () => {
  it("reports only newly committed summaries, once per entry across repeated views", async () => {
    const events: AgentStreamEvent[] = [];
    const sink = new DurableEventStream(event => events.push(event), undefined, 5);
    const view = observedSummaries();
    await sink.apply(view);
    await sink.apply(view);

    expect(events).toEqual([
      { type: "compaction_committed", reason: "threshold" },
      { type: "compaction_committed", reason: "overflow" },
    ]);
  });
});
