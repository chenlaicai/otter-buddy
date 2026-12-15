import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { Harness, InboxDoc, LiveDoc, ResetEntry, createRegistry, type Storage, type Tx, type ConversationId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { openExistingDurableStorageReadOnly } from './durable-slice-source';
import { HandoffWriteBlocked } from './handoff-write-fence';

export interface ResetIdentity {
  key: string;
  source: string;
  target: string;
  conversation: number;
}

function suppressColdWrites(storage: Storage, allowed: () => boolean): Storage {
  return new Proxy(storage, {
    get(target, name) {
      if (name === 'commit') return (...args: Parameters<Storage['commit']>) => {
        if (!allowed() && args[0].some(batch => batch.length > 0)) throw new HandoffWriteBlocked();
        return target.commit(...args);
      };
      const member: unknown = Reflect.get(target, name, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}

/** Caller holds the reservation owner and the normal Pi lifecycle lock. Never use
 * this as a general-purpose restart: request identity must already be durable. */
export async function applyKeyedGenerationReset(file: string, identity: ResetIdentity, canReset: () => boolean = () => true): Promise<number> {
  let allowWrite = false;
  const storage = suppressColdWrites(await openNodeSqliteStorage(file, { mode: 'read-write' }), () => allowWrite);
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, ctx);
  try {
    const conversation = await harness.root(ctx);
    if (conversation.id !== identity.conversation) throw Error('Wrong durable conversation binding');
    allowWrite = true;
    await conversation.commit(async tx => {
      if (await tx.submissionByRequest(conversation.id, identity.key)) return;
      if ((await tx.doc(LiveDoc, conversation.id)).run || (await tx.doc(InboxDoc, conversation.id)).items.length) {
        throw new HandoffWriteBlocked();
      }
      const { items } = await tx.scanTasks({}, 1000);
      if (items.some(task => task.state.status !== 'terminal') || items.length >= 1000) {
        throw new HandoffWriteBlocked();
      }
      if (!canReset()) throw new KeyedResetPermissionLost('Watermark target lost permission before Pi reset');
      await conversation.admit(tx, { type: 'write', requestId: identity.key,
        entry: { kind: ResetEntry.kind, head: 'self', data: { ...identity } } });
    }, ctx);
    allowWrite = false;
    const receipt = await conversation.commit(tx => readReceipt(tx, conversation.id, identity), ctx);
    if (receipt === null) throw Error('Missing keyed reset receipt');
    return receipt;
  } finally { allowWrite = false; await harness.close(ctx); }
}

export class KeyedResetPermissionLost extends Error {}

/** No writes (including SDK cold-open repair) are permitted when checking revoked work. */
export async function findKeyedGenerationReset(file: string, identity: ResetIdentity): Promise<number | null> {
  const harness = await Harness.open(await openExistingDurableStorageReadOnly(file),
    { models: createModels(), registry: createRegistry(), readOnly: true }, ctx);
  try {
    const conversation = await harness.root(ctx);
    if (conversation.id !== identity.conversation) throw Error('Wrong durable conversation binding');
    return await conversation.commit(tx => readReceipt(tx, conversation.id, identity), ctx);
  } finally { await harness.close(ctx); }
}

// eslint-disable-next-line complexity -- Every field of the durable receipt is required for ownership.
async function readReceipt(tx: Tx, conversation: ConversationId, identity: ResetIdentity): Promise<number | null> {
  const existing = await tx.submissionByRequest(conversation, identity.key);
  if (!existing) return null;
  const row = existing.entry == null ? undefined : await tx.entry(existing.entry);
  const data = row?.data as Partial<ResetIdentity> | undefined;
  if (existing.type !== 'write' || existing.status !== 'done' || row?.id !== row?.head
    || row?.kind !== ResetEntry.kind || row.conversationId !== identity.conversation
    || data?.key !== identity.key || data.source !== identity.source || data.target !== identity.target
    || data.conversation !== identity.conversation) throw Error('Keyed reset receipt mismatch');
  return row.id;
}
