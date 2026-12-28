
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
  '另一条 PR：https://github.com/sample/other/pull/99', '', '```html-card',
  '<a href="https://github.com/sample/target/pull/12">PR 12</a>',
  `<button onclick="otterCard.submit({ data: { pr: 12 }, summary: '12合入' })">确认</button>`,
  `<button onclick="otterCard.submit({ summary: '暂缓' })">暂缓</button>`, '```',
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


it('#2369 回归：跨仓卡内带「#issue 合入后…」文字时确认端点返回 200 并绑定正确仓库', async () => {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/card-confirmation-2369-`);
  vi.stubEnv('OTTER_EMBEDDING', 'off');
  const app = await boot(dir, []);
  try {
    const crossRepoCard = [
      'CI 全绿了，呈终审卡。',
      '',
      'https://github.com/colink-group/CoLink/pull/7217',
      '',
      '```html-card title="#7217 合入终审：#5675 未读水位" importance="high"',
      '<div class="wrap"><div>改动：#5675 相关问题修复</div>',
      '<ul><li>#6247（base main-dm-v2）交叉提醒——不需要你介入</li>',
      '<li>#5675 合入后注明关闭——不需要你介入</li></ul>',
      `<button class="btn btn-primary" onclick="otterCard.submit({ summary: '7217合入', data: { pr: 7217 } })">授权合入（squash）</button>`,
      '</div>', '```',
    ].join('\n');
    app.db.exec("INSERT INTO conversations(id,title) VALUES ('conv','fixture')");
    app.db.prepare(`INSERT INTO entries(id,conversation_id,sequence_num,entry_type,sender_type,sender_id,body,status,created_at)
      VALUES ('card-2369','conv',1,'speak','otter','author',?,'completed',datetime('now'))`).run(crossRepoCard);
    const http = new Hono();
    http.use('/api/*', identityMiddleware(cookie => cookie === 'fixture-session' ? { userId: OWNER_SESSION_USER_ID, role: 'admin' } : null));
    http.post('/api/conversations/:id/card-confirmations', c => app.controllers.message.confirmCard(c));
    const res = await http.request('/api/conversations/conv/card-confirmations', {
      method: 'POST', headers: { cookie: `${SESSION_COOKIE_NAME}=fixture-session`, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ cardId: 'card-2369:0', pr: 7217 }),
    });
    await res.text();
    expect(res.status).toBe(200);
    const saved = app.db.prepare("SELECT body, metadata FROM entries WHERE metadata LIKE '%verifiedMergeCard%'").get() as { body: string; metadata: string } | undefined;
    expect(saved).toBeDefined();
    expect(saved!.body).toContain('7217合入');
    const meta = JSON.parse(saved!.metadata);
    expect(meta.verifiedMergeCard).toMatchObject({ host: 'github.com', repository: 'colink-group/colink', number: 7217, cardId: 'card-2369:0' });
  } finally {
    await app.dispose();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
