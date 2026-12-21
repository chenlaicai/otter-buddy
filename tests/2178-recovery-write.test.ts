import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { buildApp, type BuiltApp } from '../src/app';
import { postInitDatabase } from '../src/bootstrap/database';
import { createDispatchChainEngine } from '../src/bootstrap/platforms';
import { loadConfig, resetConfigForTests } from '@frameworks/config';
import { initFauxModels } from '@frameworks/llm/models-factory';
import { ModelPool } from '@frameworks/llm/model-pool';
import { registerModelSource } from '@frameworks/agent/durable-model-runtime';
import { ResumeInterruptedService } from '@usecases/conversation/resume-interrupted-service';
import { createTestLogger } from './helpers/logger';
import { withIdentity } from './helpers/with-identity';
import { runOneSample, type GoldenScenario } from './capability/golden/golden.runner';
import type { CapabilityContext } from './capability/helpers/boot';

// Each case exclusively owns a fresh SQLite file. Stub only its OS loopback lease;
// keep the real database bootstrap, repositories and recovery writes below.
vi.mock('../src/bootstrap/instance-lock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/bootstrap/instance-lock')>();
  return {
    ...actual,
    acquireInstanceLock: async (dbPath: string) => ({ lockPath: actual.lockPathFor(dbPath), release: () => undefined }),
  };
});

vi.mock('@frameworks/execution/hub-connector-supervisor', () => ({
  HubConnectorSupervisor: class { async start() {} async stop() {} },
}));

const scenario: GoldenScenario = {
  id: 'recovery-attribution', source: { type: 'scar', ref: '#2178' },
  originTest: 'tests/2178-recovery-write.test.ts', input: 'synthetic input',
  sampling: { n: 1, minSuccess: 1 }, modelTag: 'faux', manualReview: false,
  settleMs: 0, // Exercise the score gate, not the separate whole-conversation settle window.
};

async function buildFixture(dir: string): Promise<BuiltApp> {
  const logger = createTestLogger();
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, JSON.stringify({
    llm: { models: [{ alias: 'faux', provider: 'openai', model: 'faux-model', handoffThresholdTokens: 40000 }] },
    database: { path: join(dir, 'test.sqlite') },
    server: { port: 0 },
    attachments: { storageRoot: join(dir, 'attachments') },
  }));
  const config = loadConfig(logger, configPath);
  const { model, models } = await initFauxModels([
    fauxAssistantMessage(fauxToolCall('speak', { body: 'synthetic successor' }, { id: 's1' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('yield', { to: ['user'] }, { id: 'y1' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('synthetic done'),
  ]);
  const modelPool = new ModelPool(config.llm.default, new Map(config.llm.models.map(item => [item.alias, { config: item, model }])));
  registerModelSource(modelPool, models);
  return buildApp({
    config, configPath, models: { model, modelPool }, logger,
    dataDir: join(dir, 'data'), sessionDir: join(dir, 'sessions'), rootDir: dir,
    startScheduler: false, startRhiWorker: false, startResume: false, syncAuth: false,
    enableDelayedReconcile: false, staticRoot: false,
  });
}

// Only the delay before the real append is injected; the production consumer chooses and writes C.
function schedulerGate() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

function startRecovery(built: BuiltApp) {
  const { repos, usecases, config, logger, agentGateway, agentInvoker } = built;
  return new ResumeInterruptedService({
    conversationRepo: repos.conversation, entryRepo: repos.entry, invokeRepo: repos.invoke,
    resumePendingRepo: repos.resumePending, healingRepo: repos.healingEvent, logger, delayMs: 0,
    dispatchChainEngine: createDispatchChainEngine(repos, usecases, config, logger, { agentGateway }),
    invokeFn: params => agentInvoker.invokeConversation(params),
    sendSystemEntry: async (conversationId, body) => {
      await usecases.sendEntry.createSystemEntry({ conversationId, body });
    },
  }).resume();
}

it.each(['auto', 'manual'] as const)('Golden recovery attribution: %s', { timeout: 25_000 }, async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'otter-2178-recovery-'));
  const beforeFirstPoll = schedulerGate();
  const beforeAudit = schedulerGate();
  let closeFixture = false;
  let built: BuiltApp | undefined;
  let recovery: Promise<void> | undefined;
  let sampleSettled: Promise<unknown> | undefined;
  vi.stubEnv('OTTER_EMBEDDING', 'off');

  try {
    built = await buildFixture(dir);
    const { app, db, repos, logger, usecases } = built;
    withIdentity(app);
    const otter = await usecases.createOtter.execute({ name: 'Fixture', type: 'big', systemPrompt: 'Only synthetic responses' });
    const createInvoke = usecases.sendEntry.createInvoke.bind(usecases.sendEntry);
    const cut = new Error('test cut: durable invoke written, model not started');
    vi.spyOn(usecases.sendEntry, 'createInvoke').mockImplementationOnce(async input => {
      await createInvoke(input);
      // Stop this dispatch at the crash boundary without stranding a live turn or killing a worker.
      throw cut;
    });
    // Observe the actual dispatch unwind before running the production reconcile on its DB.
    const invocation = vi.spyOn(built.agentInvoker, 'invokeConversation');
    const request = app.request.bind(app);
    let conversationId: string | undefined;
    let trigger: string | null = null;
    let pollReady = false;
    let entriesReads = 0;
    const routed = vi.spyOn(app, 'request').mockImplementation(async (url, init) => {
      if (url === '/api/conversations') {
        const res = await request(url, init);
        ({ id: conversationId } = await res.clone().json() as { id: string });
        await usecases.manageParticipant.join(conversationId!, otter.id, 'Fixture joined');
        return res;
      }
      if (url === `/api/conversations/${conversationId}/messages`) {
        const submitted = JSON.parse(String(init?.body)) as object;
        const res = await request(url, { ...init, body: JSON.stringify({ ...submitted, talkingStonePassedTo: [otter.id] }) });
        trigger = res.headers.get('x-otter-trigger-entry-id');
        return res;
      }
      if (typeof url === 'string' && url.startsWith(`/api/conversations/${conversationId}/entries?`)) {
        pollReady = true;
        await beforeFirstPoll.pending;
        if (closeFixture) throw new Error('test fixture closing');
        const res = await request(url, init);
        entriesReads++;
        return res;
      }
      return request(url, init);
    });
    const ctx: CapabilityContext = { built, tmpDir: dir, llmAvailable: false, cleanup: () => { /* owned by finally */ } };
    const score = vi.fn(async () => ({ ok: true, detail: 'scored' }));
    const sample = runOneSample(ctx, scenario, score);
    sampleSettled = sample.catch(() => undefined);

    await vi.waitFor(() => {
      expect(pollReady).toBe(true);
      expect(invocation).toHaveBeenCalledOnce();
    });
    await expect(invocation.mock.results[0].value).rejects.toBe(cut);
    expect(trigger).toBeTruthy();
    const parent = db.prepare(`SELECT id, status FROM invokes
      WHERE conversation_id=? AND otter_id=? AND trigger_entry_id=?`).get(conversationId, otter.id, trigger) as { id: string; status: string };
    expect(parent).toMatchObject({ status: 'running' });
    await postInitDatabase(db, repos, logger);
    const queue = () => repos.resumePending.getByInvokeId(parent.id);
    expect(await repos.invoke.getInvokeById(parent.id)).toMatchObject({ status: 'failed' });
    expect(await queue()).toMatchObject({ status: 'pending', recoveryInvokeId: null });

    if (mode === 'auto') {
      const append = repos.resumePending.appendRecoveryInvoke.bind(repos.resumePending);
      const audit = vi.spyOn(repos.resumePending, 'appendRecoveryInvoke').mockImplementation(async (...args) => {
        await beforeAudit.pending;
        return append(...args);
      });
      recovery = startRecovery(built);
      await vi.waitFor(() => expect(audit).toHaveBeenCalledOnce());
    } else {
      const res = await request(`/api/otters/${otter.id}/retry?conversationId=${conversationId}`, { method: 'POST' });
      expect(res.status).toBe(200);
      await res.text();
    }

    const children = db.prepare(`SELECT id, status FROM invokes
      WHERE trigger_entry_id=? AND conversation_id=? AND otter_id=?`).all(parent.id, conversationId, otter.id) as Array<{ id: string; status: string }>;
    expect(children).toEqual([{ id: expect.any(String), status: 'completed' }]);
    const [{ id: child }] = children;
    expect(db.prepare(`SELECT body FROM entries WHERE invoke_id=? AND entry_type='speak'
      AND sender_id=? AND conversation_id=?`).all(child, otter.id, conversationId)).toEqual([{ body: 'synthetic successor' }]);
    expect(await queue()).toMatchObject({ recoveryInvokeId: null });

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    beforeFirstPoll.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(entriesReads).toBe(1); // Actual entries HTTP + SQLite read, after C completed and spoke.
    expect(score).not.toHaveBeenCalled();

    if (mode === 'auto') {
      beforeAudit.release();
      await recovery;
      expect(await queue()).toMatchObject({ status: 'done', recoveryInvokeId: child });
      await vi.advanceTimersByTimeAsync(2000); // Next poll of the original runOneSample.
      expect(score, 'after the next poll of the same sample').toHaveBeenCalledOnce();
      await expect(sample).resolves.toMatchObject({ detail: 'scored' });
      expect(entriesReads).toBe(3); // Gate poll, next poll, then the score transcript read.
      await checkInvalidReceipts({ ctx, routed, request, conversationId: conversationId!, trigger: trigger!, parent: parent.id, child, otter: otter.id });
    } else {
      await vi.advanceTimersByTimeAsync(300_000);
      await expect(sample).rejects.toThrow('Golden 样本未判定');
      expect(score).not.toHaveBeenCalled();
      expect(await queue()).toMatchObject({ status: 'pending', recoveryInvokeId: null });
    }
  } finally {
    closeFixture = true;
    beforeFirstPoll.release();
    beforeAudit.release();
    try {
      await recovery;
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(300_000);
      await sampleSettled;
    } finally {
      vi.useRealTimers();
      try { await built?.dispose(); } finally {
        vi.restoreAllMocks();
        resetConfigForTests();
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

async function checkInvalidReceipts({ ctx, routed, request, conversationId, trigger, parent, child, otter }: {
  ctx: CapabilityContext;
  routed: { mockImplementation(fn: BuiltApp['app']['request']): unknown };
  request: BuiltApp['app']['request'];
  conversationId: string; trigger: string; parent: string; child: string; otter: string;
}) {
  const { db } = ctx.built;
  // Reuse only the real sample's two input anchors. Queries still hit the real HTTP/SQLite path.
  routed.mockImplementation((url, init) => url === '/api/conversations'
    ? Response.json({ id: conversationId }, { status: 201 })
    : url === `/api/conversations/${conversationId}/messages`
      ? new Response(null, { headers: { 'x-otter-trigger-entry-id': trigger } })
      : request(url, init));
  const variants = {
    'near-token': () => db.prepare('UPDATE restart_pending_resumes SET recovery_invoke_id=? WHERE invoke_id=?').run(`${child}-extra`, parent),
    'no-edge': () => db.prepare('UPDATE restart_pending_resumes SET recovery_invoke_id=NULL WHERE invoke_id=?').run(parent),
    'wrong-conversation': () => db.prepare("UPDATE restart_pending_resumes SET conversation_id='other' WHERE invoke_id=?").run(parent),
    'wrong-otter': () => db.prepare("UPDATE restart_pending_resumes SET otter_id='other' WHERE invoke_id=?").run(parent),
    'wrong-trigger': () => db.prepare("UPDATE restart_pending_resumes SET trigger_entry_id='other' WHERE invoke_id=?").run(parent),
    cycle: () => {
      db.prepare('UPDATE invokes SET trigger_entry_id=? WHERE id=?').run(child, parent);
      db.prepare('UPDATE restart_pending_resumes SET trigger_entry_id=? WHERE invoke_id=?').run(child, parent);
      db.prepare(`INSERT INTO restart_pending_resumes
        (invoke_id,conversation_id,otter_id,trigger_entry_id,created_at,recovery_invoke_id) VALUES (?,?,?,?,?,?)`
      ).run(child, conversationId, otter, parent, new Date().toISOString(), parent);
    },
  };
  for (const [label, change] of Object.entries(variants)) {
    db.exec('SAVEPOINT invalid_receipt');
    try {
      change();
      const score = vi.fn(async () => ({ ok: true, detail: 'scored' }));
      const verdict = expect(runOneSample(ctx, scenario, score), label).rejects.toThrow('Golden 样本未判定');
      // Register the rejecting assertion before advancing time to avoid an unhandled rejection.
      void verdict.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(300_000);
      await verdict;
      expect(score, label).not.toHaveBeenCalled();
    } finally {
      db.exec('ROLLBACK TO invalid_receipt; RELEASE invalid_receipt');
    }
  }
}
