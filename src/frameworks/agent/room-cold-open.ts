import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { Harness, LiveDoc, defineDocFamily, type HarnessOptions, type LiveState, type TaskId } from "@earendil-works/pi-durable";
import { openExistingDurableStorageReadOnly } from "./durable-slice-source";
import { RoomFormalSlot, RoomRetirement, RoomWorkflows, RoomWorkflowTask } from "./room-task-commit";

type OpenHarness = Awaited<ReturnType<typeof Harness.open>>;
type Inventory = Awaited<ReturnType<OpenHarness["inspect"]>>;
type Record = Inventory["tasks"][number]["record"];
type Finding = { taskId: TaskId; classification: "owned_effect_unknown" | "ownership_unknown"; key: string | null };
export type ColdMark = Finding & { sdkMark: "marked" | "terminal"; cleanup: "unconfirmed" };

const Marks = defineDocFamily<{ classification: Finding["classification"] | null; key: string | null; sdkMark: ColdMark["sdkMark"] | null }, null>({
  kind: "otter.cold-open-mark", scope: "session", family: true, version: 1,
  initial: () => ({ classification: null, key: null, sdkMark: null }), checkpointWhen: () => true,
});

type LiveRun = NonNullable<LiveState["run"]>;

async function keyBindsRun(reader: OpenHarness, key: string, scope: { record: Record; inventory: Inventory; run: LiveRun }, context: Context): Promise<boolean> {
  const { record, inventory, run } = scope;
  const workflow = await reader.snapshot(RoomWorkflows, key, context);
  if (workflow?.accepted?.assignee !== record.conversationId || !workflow.attempt) return false;
  const id = workflow.attempt.submissionId;
  if (!inventory.submissions.some(row => row.id === id && row.conversationId === record.conversationId && row.status === "placed")) return false;
  return run.inputs.includes(id);
}

async function boundWorkflow(reader: OpenHarness, record: Record, inventory: Inventory, chain: ReadonlyMap<TaskId, Record>, context: Context) {
  const keys = (await reader.snapshot(RoomFormalSlot, record.conversationId, context))?.keys;
  const run = (await reader.snapshot(LiveDoc, record.conversationId, context))?.run;
  if (!keys?.length || !run) return null;
  for (const key of keys) {
    if (await keyBindsRun(reader, key, { record, inventory, run }, context) && ownsRun(record, run.taskId, chain)) return key;
  }
  return null;
}

function ownsRun(record: Record, generation: TaskId, chain: ReadonlyMap<TaskId, Record>) {
  let entry: Record | undefined = record;
  for (let depth = 0; entry && depth <= chain.size; depth++) {
    if (entry.conversationId !== record.conversationId) return false;
    if (entry.id === generation) return true;
    entry = entry.owner === undefined ? undefined : chain.get(entry.owner);
  }
  return false;
}

export function isRootWorkflowTask(record: Record, rootId: Record["conversationId"]): boolean {
  return record.conversationId === rootId && !!record.background && !record.owner &&
    record.kind === RoomWorkflowTask.definition.name && record.version === RoomWorkflowTask.definition.version;
}

export async function readColdInventory(file: string, { models, registry }: Pick<HarnessOptions, "models" | "registry">, context: Context, requireIdle = false): Promise<Finding[]> {
  const storage = await openExistingDurableStorageReadOnly(file);
  const reader = await Harness.open(storage, { models, registry, readOnly: true }, context).catch(async error => {
    await storage.close(BACKGROUND_CONTEXT);
    throw error;
  });
  try {
    if ((await reader.snapshot(RoomRetirement, context))?.retired) throw new Error("Room is retired; historical reads only");
    const root = await reader.root(context);
    const inventory = await reader.inspect(context);
    const chain = new Map(inventory.tasks.map(({ record }) => [record.id, record]));
    const findings: Finding[] = [];
    for (const record of chain.values()) {
      if (isRootWorkflowTask(record, root.id)) continue;
      const key = await boundWorkflow(reader, record, inventory, chain, context);
      findings.push({ taskId: record.id, classification: key ? "owned_effect_unknown" : "ownership_unknown", key });
    }
    if (requireIdle && (findings.length || inventory.submissions.length)) {
      throw new Error("Room cold work needs review; the shared scheduler was not opened");
    }
    return findings;
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

/** Durable classification before SDK mark; marks never count as cleanup acknowledgement. */
export async function markColdTask(harness: OpenHarness, finding: Finding, context: Context): Promise<ColdMark> {
  const key = String(finding.taskId);
  const root = await harness.root(context);
  await harness.commit(async tx => {
    const mark = await tx.doc(Marks, key, null);
    if (!mark.classification) {
      await tx.appendEntry(root.id, { kind: "otter.cold-open-held", data: { ...finding, cleanup: "unconfirmed" } });
      mark.classification = finding.classification;
      mark.key = finding.key;
    }
    if (mark.key) {
      const workflow = await tx.doc(RoomWorkflows, mark.key, null);
      if (!workflow.hold && !workflow.result) workflow.hold = "needs_review";
    }
  }, context);
  const sdkMark = await harness.abortTask(finding.taskId, context);
  await harness.commit(async tx => { (await tx.doc(Marks, key, null)).sdkMark = sdkMark; }, context);
  return { ...finding, sdkMark, cleanup: "unconfirmed" };
}
