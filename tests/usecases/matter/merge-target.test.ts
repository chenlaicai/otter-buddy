import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from '../../helpers/db';
import type { Matter, MatterMergeTarget } from '@entities/matter/matter';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import { parseMergeConfirmationTarget, parseMergePresentationTarget, verifyMergeConfirmationTarget } from '@usecases/matter/merge-target';
import { SendEntry } from '@usecases/conversation/send-entry';
import { SqliteEntryRepository } from '@frameworks/db/conversation/sqlite-entry-repository';
import type { Logger } from '@usecases/ports/logger';
import { buildCardReplyBody } from '../../../web/src/lib/html-card';

const PR_URL = 'https://github.com/chenlaicai/otter-buddy/pull/2128';
const SOURCE_ID = '11111111-1111-4111-8111-111111111111';

function target(overrides: Partial<MatterMergeTarget> = {}): MatterMergeTarget {
  return {
    host: 'github.com',
    repository: 'chenlaicai/otter-buddy',
    number: 2128,
    sourceRef: SOURCE_ID,
    ...overrides,
  };
}

function makeMatter(overrides: Partial<Matter> = {}): Matter {
  return {
    id: crypto.randomUUID(),
    conversationId: 'conv-1',
    title: '待合入后处置',
    originMessageId: null,
    ownerOtterId: 'otter-owner',
    level: 'L2',
    closureKind: 'fact',
    carrierKind: 'partner_board',
    carrierRef: null,
    mergeTarget: null,
    state: 'WAITING_PARTNER',
    waitingOn: 'partner',
    waitingFor: '确认 PR 合入后闭环',
    payload: null,
    resolution: null,
    resolvedBy: null,
    waitingSince: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

function mergeEvidenceBody(url = PR_URL, summary = '2128合入', dataPr = 2128): string {
  return `请拍板合入\n\n${url}\n\n`
    + '```html-card title="合入"\n<div>无残留</div>\n'
    + '<button id="merge-action">合入</button>\n<script>'
    + "document.getElementById('merge-action').addEventListener('click', () => { "
    + `otterCard.submit({ summary: '${summary}', data: { pr: ${dataPr}, choice: 'merge' } });`
    + ' });</script>\n```';
}

async function sendCardReceipt(db: Database.Database, conversationId: string, cardId: string, pr = 2128): Promise<string> {
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as unknown as Logger;
  const send = new SendEntry(new SqliteEntryRepository(db), {} as never, {} as never, {} as never, { logger });
  const body = buildCardReplyBody(`${pr}合入`, cardId, { pr, choice: 'merge' });
  const { entry } = await send.sendUserEntry({
    conversationId, senderId: 'partner-user', body, source: 'web', talkingStonePassedTo: ['otter-owner'],
  });
  return entry.id;
}

class StaleReadMatterRepository extends SqliteMatterRepository {
  private stale: Matter | null = null;

  returnStaleOnce(matter: Matter): void {
    this.stale = matter;
  }

  override async findById(id: string): Promise<Matter | null> {
    if (this.stale?.id === id) {
      const stale = this.stale;
      this.stale = null;
      return stale;
    }
    return super.findById(id);
  }
}

  let db: Database.Database;
  let repo: SqliteMatterRepository;

  function seedEvidence(
    id = SOURCE_ID,
    conversationId = 'conv-1',
    body = mergeEvidenceBody(),
    entryType = 'speak',
    sequenceNum = 1,
  ): void {
    db.prepare(`
      INSERT INTO entries (
        id, conversation_id, sequence_num, entry_type, sender_type, sender_id,
        body, invoke_id, yield_targets, status, source, metadata, sender_name,
        context_tokens, context_tokens_max, created_at, completed_at
      ) VALUES (?, ?, ?, ?, 'otter', 'otter-owner', ?, NULL, NULL,
        'completed', NULL, NULL, '大獭', NULL, NULL, '2026-12-16T00:00:00.000Z', NULL)
    `).run(id, conversationId, sequenceNum, entryType, body);
  }

  beforeEach(() => {
    db = createTestDb();
    db.prepare("INSERT INTO otters (id, name, type) VALUES ('otter-owner', '大獭', 'big')").run();
    db.prepare("INSERT INTO conversations (id, title, status) VALUES ('conv-1', '一会话', 'active')").run();
    db.prepare("INSERT INTO conversations (id, title, status) VALUES ('conv-2', '二会话', 'active')").run();
    repo = new SqliteMatterRepository(db);
  });

  afterEach(() => db.close());

describe('Matter merge_target 证据与写路径', () => {
  it('登记绑定：真实同会话 sourceRef 与 PR 身份一致时持久化结构化目标', async () => {
    seedEvidence();
    const created = await new RegisterMatter(repo).execute({
      conversationId: 'conv-1',
      title: '合入后关账',
      initialState: 'WAITING_PARTNER',
      ownerOtterId: 'otter-owner',
      level: 'L2',
      mergeTarget: target(),
    });

    expect(created.mergeTarget).toEqual(target());
    expect((await repo.findById(created.id))!.mergeTarget).toEqual(target());
  });

  it('登记负向：缺 sourceRef、非法 host/repo、伪造或跨会话证据均拒绝', async () => {
    seedEvidence();
    seedEvidence('22222222-2222-4222-8222-222222222222', 'conv-2');
    const register = new RegisterMatter(repo);
    const base = {
      conversationId: 'conv-1', title: '合入后关账', initialState: 'WAITING_PARTNER' as const,
      ownerOtterId: 'otter-owner', level: 'L2' as const,
    };
    const invalidTargets = [
      target({ sourceRef: '' }),
      target({ host: 'gitlab.com' as 'github.com' }),
      target({ repository: 'not-a-repository' }),
      target({ sourceRef: '33333333-3333-4333-8333-333333333333' }),
      target({ sourceRef: '22222222-2222-4222-8222-222222222222' }),
    ];
    for (const mergeTarget of invalidTargets) {
      await expect(register.execute({ ...base, mergeTarget })).rejects.toThrow(/merge_target/);
    }
    expect(await repo.findByConversation('conv-1')).toHaveLength(0);
  });

  it('sourceRef 指向 issue、其他 PR 或其他仓库均算证据错配', async () => {
    const register = new RegisterMatter(repo);
    const bodies = [
      'https://github.com/chenlaicai/otter-buddy/issues/2128',
      'https://github.com/chenlaicai/otter-buddy/pull/9999',
      'https://github.com/other/repository/pull/2128',
    ];
    for (const body of bodies) {
      seedEvidence(SOURCE_ID, 'conv-1', body);
      await expect(register.execute({
        conversationId: 'conv-1', title: '合入后关账', initialState: 'WAITING_PARTNER',
        mergeTarget: target(),
      })).rejects.toThrow(/merge_target/);
      db.prepare('DELETE FROM entries WHERE id = ?').run(SOURCE_ID);
    }
  });

  it('普通 PR 讨论、非 speak 条目、多 PR 或提交卡编号矛盾都不是合入证据', async () => {
    const register = new RegisterMatter(repo);
    const bodies = [
      `一般讨论 ${PR_URL}`,
      mergeEvidenceBody(`${PR_URL}\nhttps://github.com/chenlaicai/otter-buddy/pull/2225`),
      `${mergeEvidenceBody()}\nhttps://github.com/chenlaicai/otter-buddy/pull/not-a-number`,
      mergeEvidenceBody(PR_URL, '2225合入', 2128),
      mergeEvidenceBody(PR_URL, '2128合入', 2225),
      `请拍板 ${PR_URL}\n<div>otterCard.submit({ summary: '2128合入', data: { pr: 2128 } })</div>`,
      "请拍板 " + PR_URL + "\n```html-card\n<div>无残留</div>\n<pre><code>otterCard.submit({ summary: '2128合入', data: { pr: 2128 } })</code></pre>\n```",
    ];
    for (const body of bodies) {
      seedEvidence(SOURCE_ID, 'conv-1', body);
      await expect(register.execute({
        conversationId: 'conv-1', title: '合入后关账', initialState: 'WAITING_PARTNER',
        mergeTarget: target(),
      })).rejects.toThrow(/merge_target/);
      db.prepare('DELETE FROM entries WHERE id = ?').run(SOURCE_ID);
    }
    for (const entryType of ['user', 'yield', 'system']) {
      seedEvidence(SOURCE_ID, 'conv-1', mergeEvidenceBody(), entryType);
      await expect(register.execute({
        conversationId: 'conv-1', title: '合入后关账', initialState: 'WAITING_PARTNER',
        mergeTarget: target(),
      })).rejects.toThrow(entryType === 'user' ? /回执/ : /speak/);
      db.prepare('DELETE FROM entries WHERE id = ?').run(SOURCE_ID);
    }
  });

});

describe('Matter merge_target 双选与并发边界', () => {
  it('人工核验后可按回执定位补绑，自动登记使用回执则拒绝', async () => {
    const matter = makeMatter();
    await repo.create(matter);
    seedEvidence(SOURCE_ID, 'conv-1', mergeEvidenceBody());
    const receiptId = await sendCardReceipt(db, 'conv-1', `${SOURCE_ID}:0`);
    await expect(new RegisterMatter(repo).execute({
      conversationId: 'conv-1', title: '不允许自动回执绑定', initialState: 'WAITING_PARTNER',
      mergeTarget: target({ sourceRef: receiptId }),
    })).rejects.toThrow(/人工/);
    const patched = await new TransitionMatter(repo).execute({
      matterId: matter.id, conversationId: 'conv-1', to: matter.state,
      actor: 'otter-owner', mergeTarget: target({ sourceRef: receiptId }),
    });
    expect(patched.mergeTarget).toEqual(target({ sourceRef: receiptId }));
  });

  it('可玩卡在前时，回执卡序号与浏览器联合编号一致，错误序号拒绝', async () => {
    const matter = makeMatter();
    await repo.create(matter);
    const mixedBody = '先看可玩卡\n\n```html-card-play title="演示"\n<div>demo</div>\n```\n\n' + mergeEvidenceBody();
    seedEvidence(SOURCE_ID, 'conv-1', mixedBody);
    const wrongReceiptId = await sendCardReceipt(db, 'conv-1', `${SOURCE_ID}:0`);
    await expect(new TransitionMatter(repo).execute({
      matterId: matter.id, conversationId: 'conv-1', to: matter.state,
      actor: 'otter-owner', mergeTarget: target({ sourceRef: wrongReceiptId }),
    })).rejects.toThrow(/merge_target/);

    const receiptId = await sendCardReceipt(db, 'conv-1', `${SOURCE_ID}:1`);
    const patched = await new TransitionMatter(repo).execute({
      matterId: matter.id, conversationId: 'conv-1', to: matter.state,
      actor: 'otter-owner', mergeTarget: target({ sourceRef: receiptId }),
    });
    expect(patched.mergeTarget).toEqual(target({ sourceRef: receiptId }));
  });

  it('外层代码围栏展示的卡片源码不计数，偏移到展示卡的回执拒绝', async () => {
    const matter = makeMatter();
    await repo.create(matter);
    const displayedSource = '以下是示例\n\n````markdown\n```html-card\n<div>仅展示源码</div>\n```\n````\n\n';
    seedEvidence(SOURCE_ID, 'conv-1', displayedSource + mergeEvidenceBody());
    const wrongReceiptId = await sendCardReceipt(db, 'conv-1', `${SOURCE_ID}:1`);
    await expect(new TransitionMatter(repo).execute({
      matterId: matter.id, conversationId: 'conv-1', to: matter.state,
      actor: 'otter-owner', mergeTarget: target({ sourceRef: wrongReceiptId }),
    })).rejects.toThrow(/merge_target/);

    const receiptId = await sendCardReceipt(db, 'conv-1', `${SOURCE_ID}:0`);
    const patched = await new TransitionMatter(repo).execute({
      matterId: matter.id, conversationId: 'conv-1', to: matter.state,
      actor: 'otter-owner', mergeTarget: target({ sourceRef: receiptId }),
    });
    expect(patched.mergeTarget).toEqual(target({ sourceRef: receiptId }));
  });

  it('波浪线围栏的真实 html-card 与浏览器一样计入编号', async () => {
    const matter = makeMatter();
    await repo.create(matter);
    const tildeBody = mergeEvidenceBody().replace('```html-card', '~~~html-card').replace(/\n```$/, '\n~~~');
    seedEvidence(SOURCE_ID, 'conv-1', tildeBody);
    const receiptId = await sendCardReceipt(db, 'conv-1', `${SOURCE_ID}:0`);
    const patched = await new TransitionMatter(repo).execute({
      matterId: matter.id, conversationId: 'conv-1', to: matter.state,
      actor: 'otter-owner', mergeTarget: target({ sourceRef: receiptId }),
    });
    expect(patched.mergeTarget).toEqual(target({ sourceRef: receiptId }));
  });

  it('原卡表达式无法词法识别时，人工核验后仍能按回执定位补绑', async () => {
    const matter = makeMatter();
    await repo.create(matter);
    const dynamicBody = mergeEvidenceBody()
      .replace('<script>', '<script>const dynamicPr = 2128; ')
      .replace('pr: 2128', 'pr: dynamicPr');
    seedEvidence(SOURCE_ID, 'conv-1', dynamicBody);
    const receiptId = await sendCardReceipt(db, 'conv-1', `${SOURCE_ID}:0`);
    const patched = await new TransitionMatter(repo).execute({
      matterId: matter.id, conversationId: 'conv-1', to: matter.state,
      actor: 'otter-owner', mergeTarget: target({ sourceRef: receiptId }),
    });
    expect(patched.mergeTarget).toEqual(target({ sourceRef: receiptId }));
  });

  it('多 PR 消息中动态 data.pr 的原卡可按匹配的字面量合入 summary 走人工补证', async () => {
    const matter = makeMatter();
    await repo.create(matter);
    const body = [
      `主呈递 ${PR_URL} 另参考 https://github.com/chenlaicai/otter-buddy/pull/2129`,
      '```html-card',
      `<script>const dynPr = 2128; otterCard.submit({ summary: '2128合入', data: { pr: dynPr } });</script>`,
      '```',
      '```html-card',
      `<button onclick="otterCard.submit({ summary: '2129合入', data: { pr: 2129 } })">另一卡</button>`,
      '```',
    ].join('\n');
    seedEvidence(SOURCE_ID, 'conv-1', body);
    const receiptId = await sendCardReceipt(db, 'conv-1', `${SOURCE_ID}:0`, 2128);
    const patched = await new TransitionMatter(repo).execute({
      matterId: matter.id, conversationId: 'conv-1', to: matter.state,
      actor: 'otter-owner', mergeTarget: target({ sourceRef: receiptId }),
    });
    expect(patched.mergeTarget).toEqual(target({ sourceRef: receiptId }));
  });

  it('人工补证回退只兼容无冲突动态表达式：纯非合入卡、字面量 data.pr 矛盾、summary 指向他 PR 均拒绝', async () => {
    const otherUrl = 'https://github.com/chenlaicai/otter-buddy/pull/2129';
    const cases: Array<{ key: string; cardHtml: string; receiptPr: number }> = [
      {
        key: '11111111-1111-4111-8111-1111111111d1',
        cardHtml: `<button onclick="otterCard.submit({ summary: '先不合入' })">先不合入</button>`,
        receiptPr: 2128,
      },
      {
        key: '11111111-1111-4111-8111-1111111111d2',
        cardHtml: `<script>otterCard.submit({ summary: '2128合入', data: { pr: 2129 } });</script>`,
        receiptPr: 2128,
      },
      {
        key: '11111111-1111-4111-8111-1111111111d3',
        cardHtml: `<script>const v = 2129; otterCard.submit({ summary: '2129合入', data: { pr: v } });</script>`,
        receiptPr: 2128,
      },
    ];
    for (const [index, c] of cases.entries()) {
      const matter = makeMatter();
      await repo.create(matter);
      const body = `${PR_URL}\n${otherUrl}\n\n` + '```html-card\n' + c.cardHtml + '\n```';
      seedEvidence(c.key, 'conv-1', body, 'speak', 100 * (index + 1));
      const receiptId = await sendCardReceipt(db, 'conv-1', `${c.key}:0`, c.receiptPr);
      await expect(new TransitionMatter(repo).execute({
        matterId: matter.id, conversationId: 'conv-1', to: matter.state,
        actor: 'otter-owner', mergeTarget: target({ sourceRef: receiptId }),
      }), c.key).rejects.toThrow(/merge_target/);
    }
  });

  it('人工补证回退只认可执行区的动态 pr 标识符：展示区文字、字符串内假调用、缺 data/缺 pr 均拒绝', async () => {
    const otherUrl = 'https://github.com/chenlaicai/otter-buddy/pull/2129';
    const cases: Array<{ key: string; cardHtml: string }> = [
      {
        key: '11111111-1111-4111-8111-1111111111e1',
        cardHtml: `<pre>示例文本 otterCard.submit({ summary: '2128合入', data: { pr: dynX } })</pre>`,
      },
      {
        key: '11111111-1111-4111-8111-1111111111e2',
        cardHtml: `<script>const demo = "otterCard.submit({ summary: '2128合入', data: { pr: dynX } })";</script>`,
      },
      {
        key: '11111111-1111-4111-8111-1111111111e3',
        cardHtml: `<button onclick="otterCard.submit({ summary: '2128合入' })">无data</button>`,
      },
      {
        key: '11111111-1111-4111-8111-1111111111e4',
        cardHtml: `<script>otterCard.submit({ summary: '2128合入', data: { topic: 1 } });</script>`,
      },
    ];
    for (const [index, c] of cases.entries()) {
      const matter = makeMatter();
      await repo.create(matter);
      const body = `${PR_URL}\n${otherUrl}\n\n` + '```html-card\n' + c.cardHtml + '\n```';
      seedEvidence(c.key, 'conv-1', body, 'speak', 200 + index * 100);
      const receiptId = await sendCardReceipt(db, 'conv-1', `${c.key}:0`, 2128);
      await expect(new TransitionMatter(repo).execute({
        matterId: matter.id, conversationId: 'conv-1', to: matter.state,
        actor: 'otter-owner', mergeTarget: target({ sourceRef: receiptId }),
      }), c.key).rejects.toThrow(/merge_target/);
    }
  });

  it('回执编号错配、伪造引用、原卡缺失或跨会话都不能人工补绑', async () => {
    const matter = makeMatter();
    await repo.create(matter);
    const cases = [
      { cardId: `${SOURCE_ID}:0`, pr: 2225, receiptConversation: 'conv-1', withOriginal: true },
      { cardId: '99999999-9999-4999-8999-999999999999:0', pr: 2128, receiptConversation: 'conv-1', withOriginal: false },
      { cardId: `${SOURCE_ID}:0`, pr: 2128, receiptConversation: 'conv-2', withOriginal: true },
    ];
    for (const testCase of cases) {
      db.prepare('DELETE FROM entries').run();
      if (testCase.withOriginal) seedEvidence(SOURCE_ID, 'conv-1', mergeEvidenceBody());
      const receiptId = await sendCardReceipt(db, testCase.receiptConversation, testCase.cardId, testCase.pr);
      await expect(new TransitionMatter(repo).execute({
        matterId: matter.id, conversationId: 'conv-1', to: matter.state,
        actor: 'otter-owner', mergeTarget: target({ sourceRef: receiptId }),
      })).rejects.toThrow(/merge_target/);
    }
    await expect(new TransitionMatter(repo).execute({
      matterId: matter.id, conversationId: 'conv-1', to: matter.state,
      actor: 'otter-owner', mergeTarget: target({ sourceRef: 'nonexistent-receipt' }),
    })).rejects.toThrow(/merge_target/);
  });

});

describe('Matter merge_target 权限与并发边界', () => {
  it('真实双选呈递中，非合入选项不遮蔽唯一合入按钮', async () => {
    const body = PR_URL + '\n\n```html-card title="合入"\n<div>有需要你介入的残留</div>\n'
      + '<button onclick="otterCard.submit({ summary: \'先补齐再合\', data: { choice: \'defer\' } })">先补齐再合</button>\n'
      + '<button onclick="otterCard.submit({ summary: \'2128合入\', data: { pr: 2128 } })">带残留合入</button>\n```';
    seedEvidence(SOURCE_ID, 'conv-1', body);
    const created = await new RegisterMatter(repo).execute({
      conversationId: 'conv-1', title: '双选合入后关账', initialState: 'WAITING_PARTNER', mergeTarget: target(),
    });
    expect(created.mergeTarget).toEqual(target());
  });

  it('同态补证不改原 resolvedBy；终态事项不可再借补证改写闭环留痕', async () => {
    seedEvidence();
    const open = makeMatter({ resolvedBy: 'partner' });
    await repo.create(open);
    const patched = await new TransitionMatter(repo).execute({
      matterId: open.id, conversationId: 'conv-1', to: open.state,
      actor: 'otter-owner', mergeTarget: target(),
    });
    expect(patched.resolvedBy).toBe('partner');

    const closed = makeMatter({
      state: 'CLOSED', resolution: '原闭环结论', resolvedBy: 'partner',
      closedAt: '2026-12-16T01:00:00.000Z',
    });
    await repo.create(closed);
    await expect(new TransitionMatter(repo).execute({
      matterId: closed.id, conversationId: 'conv-1', to: 'CLOSED',
      actor: 'otter-owner', mergeTarget: target(),
    })).rejects.toThrow(/终态/);
    expect(await repo.findById(closed.id)).toMatchObject({
      mergeTarget: null, resolution: '原闭环结论', resolvedBy: 'partner',
      closedAt: '2026-12-16T01:00:00.000Z',
    });
  });

  it('并发补证后，基于旧关联的同态补救与真实迁移都冲突且不覆写新关联', async () => {
    seedEvidence();
    const staleRepo = new StaleReadMatterRepository(db);
    const original = makeMatter();
    await staleRepo.create(original);
    const transition = new TransitionMatter(staleRepo);
    await transition.execute({
      matterId: original.id, conversationId: 'conv-1', to: original.state,
      actor: 'otter-owner', mergeTarget: target(),
    });

    staleRepo.returnStaleOnce(original);
    await expect(transition.execute({
      matterId: original.id, conversationId: 'conv-1', to: original.state,
      actor: 'otter-owner', carrierKind: 'issue', carrierRef: '#2128',
    })).rejects.toThrow(/并发/);
    expect((await staleRepo.findById(original.id))?.mergeTarget).toEqual(target());

    staleRepo.returnStaleOnce(original);
    await expect(transition.execute({
      matterId: original.id, conversationId: 'conv-1', to: 'DONE_PENDING_CONFIRM',
      actor: 'partner', resolution: '批准交付',
    })).rejects.toThrow(/并发/);
    expect(await staleRepo.findById(original.id)).toMatchObject({
      state: 'WAITING_PARTNER', mergeTarget: target(), carrierKind: 'partner_board', carrierRef: null,
    });
  });

  it('并发载体补救后，旧快照的关联补证不得把新载体写回旧值', async () => {
    seedEvidence();
    const staleRepo = new StaleReadMatterRepository(db);
    const original = makeMatter();
    await staleRepo.create(original);
    const transition = new TransitionMatter(staleRepo);
    await transition.execute({
      matterId: original.id, conversationId: 'conv-1', to: original.state,
      actor: 'otter-owner', carrierKind: 'issue', carrierRef: '#2128',
    });

    staleRepo.returnStaleOnce(original);
    const patched = await transition.execute({
      matterId: original.id, conversationId: 'conv-1', to: original.state,
      actor: 'otter-owner', mergeTarget: target(),
    });
    expect(patched).toMatchObject({
      mergeTarget: target(), carrierKind: 'issue', carrierRef: '#2128',
    });
    expect(await staleRepo.findById(original.id)).toMatchObject({
      mergeTarget: target(), carrierKind: 'issue', carrierRef: '#2128',
    });
  });

  it('同会话同态补证成功；真实状态迁移保留既有目标', async () => {
    seedEvidence();
    const original = makeMatter();
    await repo.create(original);
    const transition = new TransitionMatter(repo);
    const patched = await transition.execute({
      matterId: original.id, conversationId: 'conv-1', to: 'WAITING_PARTNER',
      actor: 'otter-owner', mergeTarget: target(),
    });
    expect(patched.mergeTarget).toEqual(target());

    const decided = await transition.execute({
      matterId: original.id, conversationId: 'conv-1', to: 'DONE_PENDING_CONFIRM',
      actor: 'partner', resolution: '批准交付',
    });
    expect(decided.mergeTarget).toEqual(target());
  });

  it('补证仍执行归属和 actor 守卫，跨会话或无关獭不能写', async () => {
    seedEvidence();
    const original = makeMatter();
    await repo.create(original);
    const transition = new TransitionMatter(repo);
    for (const input of [
      { conversationId: 'conv-2', actor: 'otter-owner' },
      { conversationId: 'conv-1', actor: 'otter-other' },
    ]) {
      await expect(transition.execute({
        matterId: original.id, to: 'WAITING_PARTNER', mergeTarget: target(), ...input,
      })).rejects.toThrow(/不存在|补证/);
    }
    expect((await repo.findById(original.id))!.mergeTarget).toBeNull();
  });

  it('同态 merge_target 补丁夹带 closureKind 或其他禁列一律拒绝', async () => {
    seedEvidence();
    const original = makeMatter();
    await repo.create(original);
    const transition = new TransitionMatter(repo);
    const forbidden = [
      { closureKind: 'decision' as const },
      { resolution: '#2128' },
      { payload: '{}' },
      { waitingOn: 'partner' },
      { waitingFor: '改写等待' },
      { onBehalfOf: 'partner' },
    ];
    for (const extra of forbidden) {
      await expect(transition.execute({
        matterId: original.id, conversationId: 'conv-1', to: 'WAITING_PARTNER',
        actor: 'otter-owner', mergeTarget: target(), ...extra,
      })).rejects.toThrow(/同态补救/);
    }
    expect((await repo.findById(original.id))!.mergeTarget).toBeNull();
  });

  it('显式清空 merge_target 不是补证，拒绝且保留旧关联', async () => {
    const original = makeMatter({ mergeTarget: target() });
    await repo.create(original);
    await expect(new TransitionMatter(repo).execute({
      matterId: original.id, conversationId: 'conv-1', to: 'WAITING_PARTNER',
      actor: 'otter-owner', mergeTarget: null,
    })).rejects.toThrow(/清空/);
    expect((await repo.findById(original.id))!.mergeTarget).toEqual(target());
  });
});

describe('parseMergeConfirmationTarget 单卡确认解析（#2331）', () => {
  const URL_27 = 'https://github.com/chenlaicai/otter-buddy/pull/2327';
  const URL_28 = 'https://github.com/chenlaicai/otter-buddy/pull/2328';
  function cardFor(pr: number, extra = ''): string {
    return [
      `\`\`\`html-card title="PR ${pr}"`,
      '<div>无残留</div>',
      extra,
      `<button onclick="otterCard.submit({ summary: '${pr}合入', data: { pr: ${pr} } })">授权合入</button>`,
      '```',
    ].join('\n');
  }

  it('同一 speak 两张不同 PR 的卡各自可解析到被点卡的 PR 与仓库', () => {
    const body = `两张卡\n\n${URL_27}\n\n${URL_28}\n\n${cardFor(2327)}\n\n${cardFor(2328)}`;
    expect(parseMergeConfirmationTarget(body, 0)).toEqual({ host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 2327 });
    expect(parseMergeConfirmationTarget(body, 1)).toEqual({ host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 2328 });
    // 整条 speak 自动绑定口径不变：多 PR 仍不自动绑定单一待办目标
    expect(parseMergePresentationTarget(body)).toBeNull();
  });

  it('卡内「先不合入」等含合入字样的非合入选项（无 data）不影响唯一合入提交', () => {
    const hold = `<button onclick="otterCard.submit({ summary: '先不合入' })">先不合入</button>\n`;
    const body = `${URL_28}\n\n` + cardFor(2328, hold);
    expect(parseMergeConfirmationTarget(body, 0)?.number).toBe(2328);
    const scriptHold = `<script>function holdIt() { otterCard.submit({ summary: "先不合入" }); }</script>`;
    const body2 = `${URL_28}\n\n` + cardFor(2328, scriptHold);
    expect(parseMergeConfirmationTarget(body2, 0)?.number).toBe(2328);
  });

  it('正文顺带引用另一个 PR URL 不毒化当前卡，但卡内编号无对应 canonical URL 时仍拒绝', () => {
    const body = `顺带参考 ${URL_27}\n\n主呈递 ${URL_28}\n\n${cardFor(2328)}`;
    expect(parseMergeConfirmationTarget(body, 0)?.number).toBe(2328);
    const badBody = `只有 ${URL_27}\n\n` + cardFor(2329);
    expect(parseMergeConfirmationTarget(badBody, 0)).toBeNull();
  });

  it('负向保护：summary 与 data.pr 矛盾、一张卡多个合入提交、跨仓同编号歧义仍拒绝', () => {
    const mismatch = `${URL_27}\n\n` + [
      '```html-card',
      `<button onclick="otterCard.submit({ summary: '2327合入', data: { pr: 999 } })">x</button>`,
      '```',
    ].join('\n');
    expect(parseMergeConfirmationTarget(mismatch, 0)).toBeNull();
    const twoMerges = `${URL_27}\n${URL_28}\n\n` + [
      '```html-card',
      `<button onclick="otterCard.submit({ summary: '2327合入', data: { pr: 2327 } })">a</button>`,
      `<button onclick="otterCard.submit({ summary: '2328合入', data: { pr: 2328 } })">b</button>`,
      '```',
    ].join('\n');
    expect(parseMergeConfirmationTarget(twoMerges, 0)).toBeNull();
    const crossRepo = 'https://github.com/a/r1/pull/99\nhttps://github.com/b/r2/pull/99\n\n' + cardFor(99);
    expect(parseMergeConfirmationTarget(crossRepo, 0)).toBeNull();
    expect(verifyMergeConfirmationTarget(crossRepo, 0, 99)).toMatchObject({ ok: false, error: expect.any(String) });
  });
});

describe('单卡核验补充边界（#2331）', () => {
  it('合入按钮省略 data → 返回 card_merge_submission_invalid，预检同步拦截', async () => {
    const { validateMergeCardsForSpeak } = await import('@usecases/matter/merge-target');
    const body = [
      'https://github.com/o/r/pull/77',
      '```html-card',
      `<button onclick="otterCard.submit({ summary: '77合入' })">合入</button>`,
      '```',
    ].join('\n');
    expect(verifyMergeConfirmationTarget(body, 0, 77)).toMatchObject({ ok: false, code: 'card_merge_submission_invalid' });
    expect(validateMergeCardsForSpeak(body)).toContain('合入卡预检未通过（第 1 张 html-card）');
  });

  it('同 PR 编号跨仓链接只要出现在消息任意位置（含卡内与正文冲突）均拒，两处一致才通过', () => {
    const card = (withUrl: boolean) => [
      '```html-card',
      ...(withUrl ? ['<div>仓库 https://github.com/ownerA/r/pull/88</div>'] : []),
      `<button onclick="otterCard.submit({ summary: '88合入', data: { pr: 88 } })">合入</button>`,
      '```',
    ].join('\n');
    const conflict = `顺带看 https://github.com/ownerB/other/pull/88\n\n${card(true)}`;
    expect(parseMergeConfirmationTarget(conflict, 0)).toBeNull();
    expect(verifyMergeConfirmationTarget(conflict, 0, 88)).toMatchObject({ ok: false, code: 'card_merge_repo_unresolved' });
    const sameRepo = `主呈递 https://github.com/ownerA/r/pull/88\n\n${card(true)}`;
    expect(parseMergeConfirmationTarget(sameRepo, 0)).toEqual({ host: 'github.com', repository: 'ownera/r', number: 88 });
    const bodyOnly = `主呈递 https://github.com/ownerB/other/pull/88\n\n${card(false)}`;
    expect(parseMergeConfirmationTarget(bodyOnly, 0)).toEqual({ host: 'github.com', repository: 'ownerb/other', number: 88 });
  });

  it('非字面量 summary（变量提供）即使带 data.pr 也不被预检误拒，但若当确认卡点按仍 fail-closed 拒', async () => {
    const { validateMergeCardsForSpeak } = await import('@usecases/matter/merge-target');
    const card = [
      '```html-card',
      `<script>function later() { otterCard.submit({ summary: label, data: { pr: 88 } }); }</script>`,
      '```',
    ].join('\n');
    const body = `讨论第 88 号议题\n\n${card}`;
    expect(validateMergeCardsForSpeak(body)).toBeNull();
    expect(parseMergeConfirmationTarget(body, 0)).toBeNull();
    expect(validateMergeCardsForSpeak(`otterCard.submit(payload)\n${card}`)).toBeNull();
  });
});
