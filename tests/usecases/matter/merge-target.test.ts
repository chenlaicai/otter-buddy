import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from '../../helpers/db';
import type { Matter, MatterMergeTarget } from '@entities/matter/matter';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { RegisterMatter } from '@usecases/matter/register-matter';
import { TransitionMatter } from '@usecases/matter/transition-matter';
import { parseMergeConfirmationTarget, parseMergePresentationTarget } from '@usecases/matter/merge-target';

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

  it('登记时坏标签静默丢弃，不挡待办创建', async () => {
    const register = new RegisterMatter(repo);
    const result = await register.execute({
      conversationId: 'conv-1', title: '手工登记', ownerOtterId: 'otter-owner', level: 'L2', initialState: 'WAITING_PARTNER', mergeTarget: target(),
    });
    expect(result).toMatchObject({ title: '手工登记', mergeTarget: null });
  });

  it('只有被点卡的明确编号参与确认，多个提交和对象属性顺序无关', () => {
    const card = ['```html-card-play', 'empty', '```', '', '```html-card', '<style>p{color:#123}</style>',
      '<div>PR #2128</div><script>', "otterCard.submit({data:{pr:2128},summary:'2128合入'}); otterCard.submit({summary:'暂缓'});", '</script>', '```'].join('\n');
    expect(parseMergeConfirmationTarget(card, 0)).toBeNull();
    expect(parseMergeConfirmationTarget(card, 1)).toEqual({ number: 2128 });
    expect(parseMergeConfirmationTarget(card.replace('pr:2128', 'pr:2129'), 1)).toBeNull();
    expect(parseMergeConfirmationTarget('~~~html-card\n<button>暂缓</button>\n~~~', 0)).toBeNull();
  });

  it('自动标签只在编号和仓库唯一时绑定，接受内联链接、重复编号和 pr 声明', () => {
    expect(parseMergePresentationTarget(`可核对 [PR](${PR_URL})，也可见 PR #2128 及 pr: 2128`)).toEqual({ host: 'github.com', repository: 'chenlaicai/otter-buddy', number: 2128 });
    expect(parseMergePresentationTarget(`${PR_URL} 或 PR #2129`)).toBeNull();
    expect(parseMergePresentationTarget('PR #2128')).toBeNull();
  });

  it('卡面 issue 引用号不制造第二个 PR 号：含「关闭 #2306」的合入卡确认不误拦', () => {
    const card = ['```html-card', '<div>关闭 #2306，无残留</div>',
      '<button onclick="otterCard.submit({ summary: \'2352合入\', data: { pr: 2352 } })">合入</button>', '```'].join('\n');
    const body = `https://github.com/chenlaicai/otter-buddy/pull/2352\n${card}`;
    expect(parseMergeConfirmationTarget(body, 0)).toEqual({ number: 2352, repository: 'chenlaicai/otter-buddy' });
  });

  it('卡内出现两个不同的明确 PR 号仍拒判，裸井号只在零强来源时唯一采纳', () => {
    const twoPrs = ['```html-card', '<div>修 PR 2128，关联 PR 2352</div>',
      '<button onclick="otterCard.submit({ summary: \'2352合入\', data: { pr: 2352 } })">合入</button>', '```'].join('\n');
    expect(parseMergeConfirmationTarget(twoPrs, 0)).toBeNull();
    // 零强来源 + 唯一裸井号：采纳弱来源（目标号清晰可辨）
    const bareOnly = '```html-card\n<div>关闭 #2306</div>\n<button>合入</button>\n```';
    expect(parseMergeConfirmationTarget(bareOnly, 0)).toEqual({ number: 2306 });
    const bareTwo = '```html-card\n<div>关闭 #2306 与 #2307</div>\n<button>合入</button>\n```';
    expect(parseMergeConfirmationTarget(bareTwo, 0)).toBeNull();
    // presentation 无 PR URL 仓库来源时静默不绑（返回 null），绝不猜测仓库
    expect(parseMergePresentationTarget('关闭 #2306，见仓库 issue')).toBeNull();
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

  it('真实迁移可同时设置标签；普通会话条目作为来源，不要求 owner 或固定回执', async () => {
    seedEvidence(SOURCE_ID, 'conv-1', '普通留言，无卡片', 'user');
    const matter = makeMatter();
    await repo.create(matter);
    const transition = new TransitionMatter(repo);
    const result = await transition.execute({
      matterId: matter.id, conversationId: 'conv-1', to: 'DONE_PENDING_CONFIRM',
      actor: 'other-otter', mergeTarget: target(),
    });
    expect(result).toMatchObject({ state: 'DONE_PENDING_CONFIRM', mergeTarget: target() });
    const cleared = await transition.execute({
      matterId: matter.id, conversationId: 'conv-1', to: result.state, actor: 'other-otter', mergeTarget: null,
    });
    expect(cleared.mergeTarget).toBeNull();
  });

  it('手动拒绝非法形态、缺失来源以及跨会话来源，不改原标签', async () => {
    seedEvidence(SOURCE_ID, 'conv-2');
    const matter = makeMatter();
    await repo.create(matter);
    const transition = new TransitionMatter(repo);
    for (const mergeTarget of [target(), target({ sourceRef: crypto.randomUUID() }), target({ number: -1 })]) {
      await expect(transition.execute({ matterId: matter.id, conversationId: 'conv-1', to: matter.state, actor: 'partner', mergeTarget })).rejects.toThrow();
    }
    expect((await repo.findById(matter.id))?.mergeTarget).toBeNull();
  });
});
