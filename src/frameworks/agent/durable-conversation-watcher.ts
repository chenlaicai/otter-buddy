import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { WatchHandle } from "@earendil-works/chord/watch";
import type { Conversation, ConversationView, EntryId } from "@earendil-works/pi-durable";
import { DurableEventStream, DurableLiveEdges } from "./durable-event-stream";

export class DurableConversationWatcher {
  private watcher?: WatchHandle<ConversationView>;
  private started = false;
  private lastEntry?: number;
  private sink?: DurableEventStream;
  private readonly liveEdges: DurableLiveEdges;

  constructor(private readonly conversation: Conversation, private readonly emit: (event: unknown) => void) {
    this.liveEdges = new DurableLiveEdges(event => {
      if (this.sink) this.sink.dispatch(event);
      else this.emit(event);
    });
  }

  private async watch(): Promise<WatchHandle<ConversationView>> {
    if (!this.watcher) {
      this.watcher = await this.conversation.watch(BACKGROUND_CONTEXT, { min: 100, max: 200 });
      this.liveEdges.seed(this.watcher.value);
    }
    return this.watcher;
  }

  private async apply(call: { kind: string; value?: ConversationView; ops?: readonly unknown[] }): Promise<void> {
    if (call.kind !== "value" || !call.value) return;
    this.liveEdges.observe(call.value);
    const before = this.lastEntry;
    const newest = Math.max(0, ...call.value.entries.map(entry => Number(entry.id)));
    if (before !== undefined && (call.value.before === undefined || Number(call.value.before) < before)) {
      const missed = await this.conversation.entries({ minEntryId: (before + 1) as EntryId, order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT);
      await this.sink?.apply({ ...call.value, entries: missed.items }, []);
    }
    this.lastEntry = Math.max(before ?? 0, newest);
    await this.sink?.apply(call.value, call.ops);
  }

  async close(): Promise<void> {
    await this.watcher?.stop();
  }

  async start(stream: DurableEventStream): Promise<{ sink: DurableEventStream; watcher: WatchHandle<ConversationView> }> {
    const watcher = await this.watch();
    // Historical entries and compaction summaries do not belong to this prompt.
    const boundary = Math.max(0, ...watcher.value.entries.map(entry => Number(entry.id)));
    const sink = new DurableEventStream(event => { this.emit(event); stream.dispatch(event); }, undefined, boundary);
    this.sink = sink;
    // Chord watches start once; later prompts replace only the sink.
    if (!this.started) {
      this.started = true;
      watcher.start(call => this.apply(call));
    }
    return { sink, watcher };
  }
}
