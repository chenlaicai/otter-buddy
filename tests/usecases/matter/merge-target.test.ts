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

  it('#2369：卡内「#5675 合入后注明关闭」是 issue 引用非第二 PR 目标，跨仓卡确认正常解析', () => {
    const cardBody = 'CI 全绿了（run 52203258356，含之前挂的 Application gate），呈更新版终审决策卡——比上一版多了 CI 修复 commit 08fe29dbd，实现逻辑与已过检视的版本完全一致。\n\nhttps://github.com/colink-group/CoLink/pull/7217\n\n```html-card title="#7217 合入终审（CI 全绿）：#5675 未读水位列分叉修复" importance="high"\n<style>\n  .kv .key { width: 88px; }\n  .risk li { margin: 3px 0; }\n  .head { display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; }\n  .sha { font-family: monospace; font-size: 11px; color: var(--ink-3); }\n</style>\n<div class="wrap">\n  <div class="head">\n    <span class="badge badge-ok">CI 全绿 · 检视 delta 通过</span>\n    <span class="sha">HEAD 08fe29dbd · colink-group/CoLink</span>\n  </div>\n  <div class="kv">\n    <div class="key">改动</div><div class="val">channel_members 分支 identityColumn \'id\'→\'user_id\'：未读水位查询 SELECT 动态列与硬编码过滤列对齐到读者身份，游标快照从行主键修正为 user_id（1 行核心 + 注释 + 测试语义更新）</div>\n    <div class="key">CI 修复</div><div class="val">08fe29dbd：补 SDK 平台 review 记录（sdkImpact=false，契约无变化）+ 水位列一致性 SDK 行为测试——实现逻辑与已过检视的 637f1cb2b 完全一致</div>\n    <div class="key">CI</div><div class="val"><span class="ok">10 pass / 1 skipping（合规跳过）</span>：Application gate 19s · quality-gate 26m · Split verify (apps) 6m43s · frontend/ops 19m · release-safety 等（run 52203258356）</div>\n    <div class="key">检视</div><div class="val">初轮 2 严重 + 3 建议全部 narrow-fix 闭环，delta 复核 0 严重 0 悬置（覆盖 637f1cb2b；08fe29dbd 为纯增量：记录+测试，本地 gate + CI 双重验证）</div>\n  </div>\n  <div class="sec">风险</div>\n  <ul class="risk">\n    <li>在途游标一次性失效：部署后首次续读收 RESOURCE_UNAVAILABLE，客户端重读即恢复，无数据风险</li>\n    <li>稳态取舍：退出频道重进不再强制重新起读（读者身份语义，沿用上次已读水位）——有异议随时叫停</li>\n  </ul>\n  <div class="sec">残留与后续</div>\n  <ul class="risk">\n    <li>#6247（base main-dm-v2，同区域改动）交叉提醒转交其作者——<b>不需要你介入</b></li>\n    <li>#5675 合入后注明关闭——<b>不需要你介入</b></li>\n    <li>合入后我做善后收尾（worktree/分支/产物/待办）——<b>不需要你介入</b></li>\n  </ul>\n  <div class="foot">revert 即完全回滚</div>\n  <div class="btns">\n    <button class="btn btn-primary" onclick="otterCard.submit({ summary: \'7217合入\', data: { pr: 7217 } })">授权合入（squash）</button>\n  </div>\n</div>\n```'.replace(/\r?\n/g, '\n');
    expect(parseMergeConfirmationTarget(cardBody, 0)).toEqual({ number: 7217, repository: 'colink-group/colink' });
    // 无按钮 pr 声明、正文写「#2306 合入后关闭」：#2306 仍是弱来源井号引用
    const weakOnly = '```html-card\n<div>#2306 合入后注明关闭</div>\n<button>合入</button>\n```';
    expect(parseMergeConfirmationTarget(weakOnly, 0)).toEqual({ number: 2306 });
    // 首轮检视建议：井号后带空格的「# 5675 合入…」同样只作弱来源
    const spacedHash = '```html-card\n<div># 5675 合入后注明关闭</div>\n<button onclick="otterCard.submit({ summary: \'7217合入\', data: { pr: 7217 } })">合入</button>\n```';
    expect(parseMergeConfirmationTarget(spacedHash, 0)).toEqual({ number: 7217 });
    const spacedWeakOnly = '```html-card\n<div># 2306 合入后关闭</div>\n<button>合入</button>\n```';
    expect(parseMergeConfirmationTarget(spacedWeakOnly, 0)).toEqual({ number: 2306 });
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
