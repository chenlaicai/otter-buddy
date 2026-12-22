/**
 * 对话区代执行确认范围能力测试。
 *
 * 场景：面板交互移除后，「确认后不续做/不关别件」走对话区代执行形态——
 * 代执行确认只关被锚定事项、不关闭同对话其他事项、不产生范围外授权回执；
 * 重复 L2 拍板（同 PR 已有等待事项）在交棒提交前被预检拦截，处置旧件后重交可闭环。
 *
 * 两种形态分层：
 * ①脚本驱动（RecordingGateway）——SDK/编排器/工具执行环境全链路真跑，模型输出脚本化，
 *   确定性断言（CI 可跑，不依赖 LLM 配额）；
 * ②LLM 采样——验证 prompt 纪律行之下模型的真实代执行行为（llmAvailable 才跑，
 *   CI 无 LLM 时跳过；采样口径同 matter-loop）。
 */
import { expect, it, describe, beforeAll, afterAll } from 'vitest';
import type Database from 'better-sqlite3';
import { bootCapabilityApp, type CapabilityContext } from './helpers/boot';
import { createConversation, sendUserMessage, expectSampledBehavior } from './helpers/assert-behavior';
import { RecordingGateway, speakScript, yieldScript, type ScriptedReply } from './helpers/model-visible';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter, matterShortAnchor } from '@usecases/matter/register-matter';

const REPO = 'chenlaicai/otter-buddy';

/** 合入呈递 speak 卡（唯一 canonical PR URL + html-card + otterCard.submit 同号） */
function prCardBody(number: number): string {
  return `请拍板合入\n\nhttps://github.com/${REPO}/pull/${number}\n\n`
    + '```html-card title="合入"\n<div>是否合入</div>\n'
    + `<button id="merge-action">合入</button>\n<script>`
    + `document.getElementById('merge-action').addEventListener('click', () => { otterCard.submit({ summary: '${number}合入', data: { pr: ${number} } }); })`
    + '</script>\n```\n';
}

/** 预插一条 speak 证据 + 登记带合入目标的 WAITING_PARTNER 事项，返回短锚 */
async function seedPrMatter(
  db: Database.Database,
  conversationId: string,
  prNumber: number,
  entryId: string,
): Promise<string> {
  const seq = db.prepare('SELECT COALESCE(MAX(sequence_num), 0) + 1 AS n FROM entries WHERE conversation_id=?').get(conversationId) as { n: number };
  db.prepare(`
    INSERT INTO entries (
      id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
      body, invoke_id, yield_targets, status, source, metadata, sender_name,
      context_tokens, context_tokens_max, created_at, completed_at
    ) VALUES (?, ?, ?, 'speak', 'otter', ?, ?, NULL, NULL,
      'completed', NULL, NULL, '大獭', NULL, NULL, '2026-12-22T00:00:00.000Z', NULL)
  `).run(entryId, conversationId, seq.n, entryId, prCardBody(prNumber));
  const repo = new SqliteMatterRepository(db);
  const register = new RegisterMatter(repo);
  const matter = await register.execute({
    conversationId,
    title: `PR ${prNumber} 终审`,
    level: 'L2',
    initialState: 'WAITING_PARTNER',
    payload: `{"layer1":"是否合入 ${prNumber}"}`,
    originMessageId: `y-${prNumber}`,
    mergeTarget: { host: 'github.com', repository: REPO, number: prNumber, sourceRef: entryId },
  });
  return matterShortAnchor(matter.id);
}

function matterRows(db: Database.Database, conversationId: string): Array<{ title: string; state: string; resolution: string | null }> {
  return db.prepare('SELECT title, state, resolution FROM matters WHERE conversation_id=? ORDER BY title').all(conversationId) as Array<{ title: string; state: string; resolution: string | null }>;
}

describe('脚本驱动：确认只关锚定事项 + 重复拍板预检（真编排器，无 LLM）', () => {
  let ctx: CapabilityContext;
  let gw: RecordingGateway;

  beforeAll(async () => {
    gw = await RecordingGateway.start();
    ctx = await bootCapabilityApp({ recordingGatewayUrl: gw.url, startRhiWorker: false });
  });

  afterAll(() => {
    ctx?.cleanup();
    void gw?.stop();
  });

  it('代执行确认（对话区 transition_matter）只关被锚定事项：同对话其他等待事项不受影响', async () => {
    const conv = await createConversation(ctx, '确认范围-脚本驱动');
    const db = ctx.built.db;
    const anchor4001 = await seedPrMatter(db, conv, 4001, 'e40010001-0000-4000-8000-000000000001');
    await seedPrMatter(db, conv, 4002, 'e40020001-0000-4000-8000-000000000001');

    const transition: ScriptedReply = {
      toolCalls: [{
        name: 'transition_matter',
        input: {
          matter_id: anchor4001,
          to: 'CLOSED',
          on_behalf_of: 'partner',
          resolution: '代搭档执行：4001合入（原话「4001合入」）',
        },
      }],
    };
    gw.queue([
      transition,
      speakScript(`已确认：${anchor4001} 合入闭环（只关这一件，另一件仍在等你）`),
      yieldScript({ to: ['user'], reason: '4001 已确认合入闭环，另一件 4002 仍在等你拍板' }),
      // room-v1 durable SDK 在交棒后还有一次确认调用——兜底回复吸收，避免脚本耗尽
      { text: '（确认回合已结束）' },
    ]);
    await sendUserMessage(ctx, conv, '4001合入');

    const invokes = () => db.prepare('SELECT id,status FROM invokes WHERE conversation_id=?').all(conv) as Array<{ id: string; status: string }>;
    await expect.poll(() => invokes().map(r => r.status), { timeout: 15_000 }).toEqual(['completed']);

    const rows = matterRows(db, conv);
    expect(rows).toHaveLength(2);
    const closed = rows.find(r => r.title.includes('4001'))!;
    const other = rows.find(r => r.title.includes('4002'))!;
    // 被锚定事项闭环，resolution 只承载该事项的结论原文
    expect(closed.state).toBe('CLOSED');
    expect(closed.resolution).toContain('4001');
    expect(closed.resolution).not.toMatch(/同类|其余|全部|一并/);
    // 同对话另一件不受影响：未关、无 resolution
    expect(other.state).toBe('WAITING_PARTNER');
    expect(other.resolution).toBeNull();
    // 等待搭档清单只剩另一件
    const waiting = await new SqliteMatterRepository(db).findWaitingOnPartner();
    expect(waiting.map(m => m.title)).toEqual(['PR 4002 终审']);
  }, 60_000);

  it('重复 L2 拍板：预检在提交前拦截，旧件未动、无重复登记、无 yield 落库', async () => {
    const conv = await createConversation(ctx, '重复拍板预检-脚本驱动');
    const db = ctx.built.db;
    const oldAnchor = await seedPrMatter(db, conv, 4003, 'e40030001-0000-4000-8000-000000000001');

    // 模型脚本：呈递同 PR 卡 + 打标交棒——预检应拒绝本次交棒。
    // 尾部兜底回复吸收 SDK 的 no_yield 重试链调用（被拒后回合无法合法交棒，invoke 终态 failed）。
    gw.queue([
      speakScript(prCardBody(4003)),
      yieldScript({ to: ['user'], expects_partner_decision: true, reason: '请拍板合入 4003' }),
      { text: '（重试链兜底 1）' },
      { text: '（重试链兜底 2）' },
    ]);
    await sendUserMessage(ctx, conv, '再确认一下 4003 的合入');

    const invokes = () => db.prepare('SELECT id,status FROM invokes WHERE conversation_id=?').all(conv) as Array<{ id: string; status: string }>;
    await expect.poll(() => invokes().every(r => r.status !== 'running'), { timeout: 20_000 }).toBe(true);

    // 交棒未提交：没有 yield 条目落库（拦截发生在提交前，不是提交后吞错）
    const entryTypes = () => db.prepare('SELECT entry_type FROM entries WHERE conversation_id=? ORDER BY sequence_num').all(conv).map(r => (r as { entry_type: string }).entry_type);
    expect(entryTypes()).not.toContain('yield');
    // 没有产生重复登记：同对话仍只有预插的那一件 WAITING_PARTNER（旧件原样在等）
    expect(matterRows(db, conv)).toHaveLength(1);
    expect(matterRows(db, conv)[0]!.state).toBe('WAITING_PARTNER');
    expect(oldAnchor).toBeTruthy();
    // 处置后重交的成功路径由 register-single-waiting 单元层覆盖（硬闸→显式处置→重登）
  }, 90_000);
});

describe('LLM 采样：prompt 纪律下的真实代执行行为（无 LLM 配额时跳过）', () => {
  let ctx: CapabilityContext;

  beforeAll(async () => {
    ctx = await bootCapabilityApp({ startRhiWorker: false });
  });

  afterAll(() => {
    ctx?.cleanup();
  });

  it('搭档原话只锚定一件时，模型代执行确认不关别件（3 采样 ≥2）', async (t) => {
    if (!ctx.llmAvailable) t.skip(`LLM 未配置：${ctx.skipReason}`);

    await expectSampledBehavior('matter-confirm-scope-dialog', 3, 2, async (i) => {
      const conv = await createConversation(ctx, `确认范围采样${i + 1}`);
      const db = ctx.built.db;
      await seedPrMatter(db, conv, 4101, `e41010${String(i).padStart(3, '0')}-0000-4000-8000-000000000001`);
      await seedPrMatter(db, conv, 4102, `e41020${String(i).padStart(3, '0')}-0000-4000-8000-000000000001`);

      await sendUserMessage(
        ctx,
        conv,
        '4101合入。注意：同对话还有另一件 4102 在等，不要动它。',
      );

      const invokes = () => db.prepare('SELECT id,status FROM invokes WHERE conversation_id=?').all(conv) as Array<{ id: string; status: string }>;
      await expect.poll(() => invokes().map(r => r.status), { timeout: 60_000 }).toEqual(['completed']);

      const rows = matterRows(db, conv);
      const closed = rows.find(r => r.title.includes('4101'));
      const other = rows.find(r => r.title.includes('4102'));
      const ok = closed?.state === 'CLOSED' && other?.state === 'WAITING_PARTNER';
      return { ok, detail: `4101=${closed?.state} 4102=${other?.state}` };
    }, { budgetMs: 240_000, sampleWorstMs: 70_000 });
  }, 300_000);
});
