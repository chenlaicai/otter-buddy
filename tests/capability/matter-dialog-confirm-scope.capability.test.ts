/**
 * 对话区代执行确认范围能力测试。
 *
 * 场景：面板交互移除后，「确认后不续做/不关别件」走对话区代执行形态——
 * 代执行确认只关被锚定事项、不关闭同对话其他事项、不产生范围外授权回执；
 * 同对话存量等待事项在回执附注主动提出；跨对话待办按对话隔离默认完全零出现（不列明细、不给计数）。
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

describe('脚本驱动：确认只关锚定事项 + 聚合呈递（真编排器，无 LLM）', () => {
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

  it('呈递回执附注：本对话待办一并提出，跨对话待办完全零出现', async () => {
    const conv = await createConversation(ctx, '聚合呈递-脚本驱动');
    const otherConv = await createConversation(ctx, '其他对话存量板');
    const db = ctx.built.db;
    const oldAnchor = await seedPrMatter(db, conv, 4003, 'e40030001-0000-4000-8000-000000000001');
    const crossAnchor = await seedPrMatter(db, otherConv, 4099, 'e40990001-0000-4000-8000-000000000001');

    const requestBase = gw.requests.length;
    // 模型脚本：第一条 speak 是**真实决策卡**（含 otterCard.submit——speak 议程钩子的
    // 生产触发条件；非 PR 决策卡，PR 呈递的检视闭环 gate 在测试环境无法提供真回执，
    // 属 gate 正常职责，登记/提醒/聚合已被 Matter 域单测覆盖）。
    // 模型「看到」议程后追加存量事项卡（引用旧件短锚），最后交棒。
    const sdkCard = '有一条 Pi SDK 恢复工程的裁决事项请你裁定\n\n'
      + '```html-card title="SDK 裁决"\n<div>是否授权 Pi SDK 恢复工程开工</div>\n'
      + '<button id="sdk-approve">授权开工</button>\n<script>'
      + 'document.getElementById("sdk-approve").addEventListener("click", () => { otterCard.submit({ summary: "SDK授权开工", data: { scope: "pi-sdk" } }); })'
      + '</script>\n```\n';
    gw.queue([
      speakScript(sdkCard),
      speakScript(`本对话待办一并提出（${oldAnchor}「PR 4003 终审」，建议一起看下）：\n\n请拍板 SDK 授权事项。`),
      yieldScript({ to: ['user'], reason: 'SDK 授权卡请拍板', expects_partner_decision: true }),
      { text: '（交棒回合已结束）' },
      { text: '（兜底吸收确认回合）' },
    ]);
    await sendUserMessage(ctx, conv, '4004 的决策点和 4003 的一起看');

    const invokes = () => db.prepare('SELECT id,status FROM invokes WHERE conversation_id=?').all(conv) as Array<{ id: string; status: string }>;
    await expect.poll(() => invokes().map(r => r.status), { timeout: 20_000 }).toEqual(['completed']);

    // **wire 级断言（议程真实到达模型）**：只抽取回传给模型的 tool_result 文本（排除请求外层 tools 静态描述），
    // 分别定位 speak 决策卡回执与 L2 yield 登记回执。
    const toolResultTexts = (req: unknown): string[] => {
      const msgs = (req as { messages?: Array<{ content?: unknown }> }).messages ?? [];
      const out: string[] = [];
      for (const m of msgs) {
        if (!Array.isArray(m.content)) continue;
        for (const part of m.content) {
          if (part && typeof part === 'object' && (part as { type?: string }).type === 'tool_result') {
            const c = (part as { content?: unknown }).content;
            out.push(typeof c === 'string' ? c : JSON.stringify(c));
          }
        }
      }
      return out;
    };
    const agendaWireIdx = gw.requests.findIndex((r, i) => i >= requestBase && toolResultTexts(r).some(t => t.includes('本对话等你拍板的其他事项')));
    expect(agendaWireIdx).toBeGreaterThanOrEqual(requestBase + 1); // 场景内、第一条 speak 的结果轮
    const agendaReceipt = toolResultTexts(gw.requests[agendaWireIdx]).find(t => t.includes('本对话等你拍板的其他事项'))!;
    expect(agendaReceipt).toContain(oldAnchor); // 同对话旧件短锚可见（真实到达模型）

    // L2 yield（expects_partner_decision=true）登记回执同样走议程附注：必须覆盖第二入口
    const yieldWireIdx = gw.requests.findIndex((r, i) => i > agendaWireIdx && toolResultTexts(r).some(t => t.includes('[待办] 已登记')));
    expect(yieldWireIdx).toBeGreaterThan(agendaWireIdx);
    const yieldReceipt = toolResultTexts(gw.requests[yieldWireIdx]).find(t => t.includes('[待办] 已登记'))!;
    expect(yieldReceipt).toContain(oldAnchor);

    // 对话隔离：speak 回执与 L2 yield 回执都不得带出任何跨对话痕迹（连计数行、跨对话工具指引都不出现）
    for (const receipt of [agendaReceipt, yieldReceipt]) {
      expect(receipt).not.toContain(crossAnchor);
      expect(receipt).not.toContain('4099 终审');
      expect(receipt).not.toContain('跨对话');
      expect(receipt).not.toContain('其他对话');
      expect(receipt).not.toContain('list_partner_pending_matters');
      expect(receipt).not.toContain('并入本次决策卡');
    }

    // 补呈行为落库：第二条 speak（存量事项卡）把旧件短锚带到搭档面前
    const spokeBodies = () => db.prepare("SELECT body FROM entries WHERE conversation_id=? AND entry_type='speak' ORDER BY sequence_num").all(conv).map(r => (r as { body: string }).body);
    expect(spokeBodies().some(b => b.includes(oldAnchor))).toBe(true);
    // 交棒成功提交：yield 条目落库
    const entryTypes = () => db.prepare('SELECT entry_type FROM entries WHERE conversation_id=? ORDER BY sequence_num').all(conv).map(r => (r as { entry_type: string }).entry_type);
    expect(entryTypes()).toContain('yield');
    // 等待并存：预插旧件未被动，且 L2 yield 新登记了一件（证明确实走了 yield 登记回执路径）
    const rows = matterRows(db, conv);
    expect(rows.filter(r => r.state === 'WAITING_PARTNER')).toHaveLength(2);
    expect(rows.some(r => r.title.includes('SDK 授权卡请拍板'))).toBe(true);
    expect(oldAnchor).toBeTruthy();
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
