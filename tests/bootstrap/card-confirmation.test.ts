
import fs from "node:fs";
import os from "node:os";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { buildApp, type BuiltApp } from "../../src/app";
import { loadConfig } from "@frameworks/config";
import { ModelPool } from "@frameworks/llm/model-pool";
import { initFauxModels } from "@frameworks/llm/models-factory";
import { registerModelSource } from "@frameworks/agent/durable-model-runtime";
import { identityMiddleware } from "@interface-adapters/http/identity-middleware";
import { OWNER_SESSION_USER_ID } from "@interface-adapters/http/controllers/auth-controller";
import { WEB_USER_SENDER_ID } from "@usecases/im/partner-resolver";
import { SESSION_COOKIE_NAME } from "@interface-adapters/http/auth/session-cookie";
import { createCapturingLogger } from "../helpers/logger";

vi.mock("@frameworks/execution/hub-connector-supervisor", () => ({
  HubConnectorSupervisor: class { async start() {} async stop() {} },
}));

type Responses = Parameters<typeof initFauxModels>[0];
async function boot(dir: string, responses: Responses): Promise<BuiltApp> {
  const logger = createCapturingLogger();
  const configPath = `${dir}/config.yaml`;
  fs.writeFileSync(configPath, `llm:\n  models:\n    - alias: faux\n      provider: openai\n      model: faux-model\n      handoffThresholdTokens: 40000\ndatabase:\n  path: ${dir}/test.sqlite\nserver:\n  port: 0\n`);
  const config = loadConfig(logger, configPath);
  const { model, models } = await initFauxModels(responses);
  const modelPool = new ModelPool(config.llm.default, new Map(config.llm.models.map(entry => [entry.alias, { config: entry, model }])));
  registerModelSource(modelPool, models);
  return buildApp({ config, configPath, models: { model, modelPool }, logger, rootDir: dir,
    dataDir: `${dir}/data`, sessionDir: `${dir}/sessions`, staticRoot: false, syncAuth: false,
    startScheduler: false, startRhiWorker: false, enableDelayedReconcile: false, startResume: false });
}

const card = [
  'https://github.com/sample/target/pull/12', '', '```html-card',
  `<button onclick="otterCard.submit({ summary: '12合入', data: { pr: 12 } })">确认</button>`, '```',
].join('\n');

it('records only the bound Web confirmation and reuses it on retry', async () => {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/card-confirmation-`);
  vi.stubEnv('OTTER_EMBEDDING', 'off');
  const app = await boot(dir, []);
  try {
    app.db.exec("INSERT INTO conversations(id,title) VALUES ('conv','fixture'), ('other','other');");
    app.db.prepare(`INSERT INTO entries(id,conversation_id,sequence_num,entry_type,sender_type,sender_id,body,status,created_at)
      VALUES ('card','conv',1,'speak','otter','author',?,'completed',datetime('now'))`).run(card);
    const http = new Hono();
    // 生产真实登录态：session userId = OWNER_SESSION_USER_ID（'owner'，auth-controller 登录固定值）——
    // 回归锚：旧 fixture 用 'user' 恰好与 web senderId 约定同值，永远复现不了访客误标
    http.use('/api/*', identityMiddleware(cookie => cookie === 'fixture-session' ? { userId: OWNER_SESSION_USER_ID, role: 'admin' } : null));
    http.post('/api/conversations/:id/card-confirmations', c => app.controllers.message.confirmCard(c));
    http.post('/api/conversations/:id/messages', c => app.controllers.message.sendMessage(c));
    const send = (path: string, body: unknown, site = 'same-origin') => http.request(`/api/conversations/${path}`, {
      method: 'POST', headers: { cookie: `${SESSION_COOKIE_NAME}=fixture-session`, 'content-type': 'application/json', 'sec-fetch-site': site },
      body: JSON.stringify(body),
    });
    expect((await send('conv/card-confirmations', { cardId: 'card:0', pr: 12 }, 'cross-site')).status).toBe(403);
    expect((await send('other/card-confirmations', { cardId: 'card:0', pr: 12 })).status).toBe(404);
    expect((await send('conv/card-confirmations', { cardId: 'card:0', pr: 13 })).status).toBe(409);
    const ordinary = await send('conv/messages', { senderId: 'user', body: 'fixture ordinary chat', talkingStonePassedTo: ['author'] });
    expect(ordinary.ok, ordinary.ok ? undefined : await ordinary.clone().text()).toBe(true);
    await ordinary.text();
    const results = await Promise.all(Array.from({ length: 2 }, () => send('conv/card-confirmations', { cardId: 'card:0', pr: 12 })));
    expect(results.every(response => response.ok)).toBe(true);
    const [readback] = results.filter(response => response.headers.get('content-type')?.includes('application/json'));
    expect(readback).toBeDefined();
    const persisted = await readback!.json() as { entry: { entryId: string } };
    expect(persisted).toMatchObject({ status: 'already_recorded', entry: { verifiedCardId: 'card:0' } });
    await Promise.all(results.filter(response => response !== readback).map(response => response.text()));
    const retry = await send('conv/card-confirmations', { cardId: 'card:0', pr: 12 });
    expect(await retry.json()).toEqual(persisted);
    const entries = await app.usecases.sendEntry.getEntries('conv', { entryType: 'user', limit: 10 });
    expect(entries).toHaveLength(2);
    expect(entries.find(e => e.metadata?.verifiedMergeCard)?.id).toBe(persisted.entry.entryId);
    expect(entries.find(e => e.body === 'fixture ordinary chat')?.metadata?.verifiedMergeCard).toBeUndefined();
    expect(entries.find(e => e.metadata?.verifiedMergeCard)?.metadata?.verifiedMergeCard).toEqual({
      host: 'github.com', repository: 'sample/target', number: 12, cardId: 'card:0', actorId: OWNER_SESSION_USER_ID,
    });
    // 核心断言：卡片回执 entry 的 senderId 必须是 web 渠道约定（'user'，PartnerResolver 恒搭档），
    // 不得是 session 身份（'owner'）——审计身份只进 metadata.actorId
    expect(entries.find(e => e.metadata?.verifiedMergeCard)?.senderId).toBe(WEB_USER_SENDER_ID);
  } finally {
    await app.dispose();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('confirms each card of a multi-PR speak and returns machine-readable reason on invalid cards', async () => {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/card-confirmation-multi-`);
  vi.stubEnv('OTTER_EMBEDDING', 'off');
  const app = await boot(dir, []);
  try {
    app.db.exec("INSERT INTO conversations(id,title) VALUES ('conv','fixture')");
    const mergeCard = (pr: number) => [
      '```html-card',
      `<button onclick="otterCard.submit({ summary: '先不合入' })">先不合入</button>`,
      `<button onclick="otterCard.submit({ summary: '${pr}合入', data: { pr: ${pr} } })">授权合入</button>`,
      '```',
    ].join('\n');
    const multiBody = [
      '呈递两个 PR',
      'https://github.com/sample/target/pull/101',
      'https://github.com/sample/target/pull/102',
      mergeCard(101),
      mergeCard(102),
    ].join('\n\n');
    const brokenBody = [
      '只有 101 的链接 https://github.com/sample/target/pull/101',
      '```html-card',
      `<button onclick="otterCard.submit({ summary: '999合入', data: { pr: 999 } })">授权</button>`,
      '```',
    ].join('\n\n');
    const insert = app.db.prepare(`INSERT INTO entries(id,conversation_id,sequence_num,entry_type,sender_type,sender_id,body,status,created_at)
      VALUES (?,?,?,'speak','otter','author',?,'completed',datetime('now'))`);
    insert.run('multi-card', 'conv', 1, multiBody);
    insert.run('broken-card', 'conv', 2, brokenBody);

    const http = new Hono();
    http.use('/api/*', identityMiddleware(cookie => cookie === 'fixture-session' ? { userId: OWNER_SESSION_USER_ID, role: 'admin' } : null));
    http.post('/api/conversations/:id/card-confirmations', c => app.controllers.message.confirmCard(c));
    const send = (cardId: string, pr: number) => http.request('/api/conversations/conv/card-confirmations', {
      method: 'POST', headers: { cookie: `${SESSION_COOKIE_NAME}=fixture-session`, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ cardId, pr }),
    });

    const r1 = await send('multi-card:0', 101);
    const r1Text = await r1.clone().text();
    expect(r1.status, r1Text).toBe(200);
    await r1.text();

    const r2 = await send('multi-card:1', 102);
    expect(r2.status, await r2.clone().text()).toBe(200);
    await r2.text();

    // S1: 缺失/非正整数 pr 请求必须 409，不得跳过比对签发 verifiedMergeCard
    const rawPost = (payload: unknown) => http.request('/api/conversations/conv/card-confirmations', {
      method: 'POST', headers: { cookie: `${SESSION_COOKIE_NAME}=fixture-session`, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify(payload),
    });
    for (const badPr of [undefined, '102', 0, -3, 1.5]) {
      const res = await rawPost({ cardId: 'multi-card:1', ...(badPr === undefined ? {} : { pr: badPr }) });
      expect(res.status, `badPr=${String(badPr)}`).toBe(409);
      expect(typeof ((await res.json()) as { code?: unknown }).code).toBe('string');
    }

    // S3: 多 PR 卡点击确认产生的 html-card-reply 回执可用于人工补绑 merge_target
    const { assertMergeTargetEvidence } = await import('@usecases/matter/merge-target');
    const receiptRows = app.db.prepare("SELECT id FROM entries WHERE entry_type='user' AND body LIKE '%html-card-reply%' ORDER BY sequence_num").all() as Array<{ id: string }>;
    expect(receiptRows.length).toBe(2);
    const receipt102 = receiptRows[1]!.id;
    const bound = await assertMergeTargetEvidence(app.repos.matter, 'conv', {
      host: 'github.com', repository: 'sample/target', number: 102, sourceRef: receipt102,
    }, { allowReceipt: true });
    expect(bound).toMatchObject({ repository: 'sample/target', number: 102, sourceRef: receipt102 });
    // 用 102 的回执补绑 101 → 仍拒绝
    await expect(assertMergeTargetEvidence(app.repos.matter, 'conv', {
      host: 'github.com', repository: 'sample/target', number: 101, sourceRef: receipt102,
    }, { allowReceipt: true })).rejects.toThrow();

    const bad = await send('broken-card:0', 999);
    expect(bad.status).toBe(409);
    const payload = await bad.json() as { code?: string; error?: string };
    expect(payload.code).toBe('card_merge_repo_unresolved');
    expect(typeof payload.error === 'string' && payload.error.length > 0).toBe(true);
  } finally {
    await app.dispose();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
