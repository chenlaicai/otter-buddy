/**
 * yield 单等待预检的失败降级测试——fail-closed 契约（先红后绿）。
 *
 * 审视 delta 发现：预检把证据/冲突查询异常 catch 后放行，暂时性 DB 失败时
 * 退回「先交棒、后置未入台账」的老路。修复后：非 PR 呈递是唯一合法放行路径，
 * 查询异常一律拒绝交棒（安全闸不确定时不开闸）。
 */
import { describe, expect, it, vi } from 'vitest';
import { validateSingleWaitingPreflight } from '@interface-adapters/agent-runtime/tools/tool-factory';
import type { ToolContext } from '@usecases/ports/agent-tools';
import type { MatterRepository } from '@usecases/matter/matter-repository';

const CONV = 'conv-11111111-2222-3333-4444-555555555555';
const SOURCE_REF = 'speak-entry-1';

function prCardBody(number: number): string {
  const url = `https://github.com/chenlaicai/otter-buddy/pull/${number}`;
  return `请拍板合入\n\n${url}\n\n`
    + '```html-card title="合入"\n<div>是否合入</div>\n'
    + '<button id="merge-action">合入</button>\n<script>'
    + `document.getElementById('merge-action').addEventListener('click', () => { otterCard.submit({ summary: '${number}合入', data: { pr: ${number} } }); })`
    + '</script>\n```\n';
}

function makeCtx(repo: MatterRepository, speakBody: string | null): ToolContext {
  return {
    conversationId: CONV,
    otterId: 'otter-owner',
    matterRepo: repo,
    lastSpeakMessageId: SOURCE_REF,
    speakBodiesThisTurn: speakBody ? [speakBody] : [],
  } as unknown as ToolContext;
}

describe('yield 单等待预检失败降级（fail-closed）', () => {
  it('非 PR 呈递（无 PR 目标）：合法放行，返回 null', async () => {
    const repo = { findEntryEvidence: async () => ({ id: SOURCE_REF, conversationId: CONV, entryType: 'speak', body: '普通文字，没有 PR 卡' }) } as unknown as MatterRepository;
    const result = await validateSingleWaitingPreflight(makeCtx(repo, '普通文字，没有 PR 卡'), { expects_partner_decision: true });
    expect(result).toBeNull();
  });

  it('证据查询异常（暂时性 DB 失败）：拒绝交棒（fail-closed），不放行', async () => {
    const repo = { findEntryEvidence: async () => { throw new Error('SQLITE_BUSY: database is locked'); } } as unknown as MatterRepository;
    const result = await validateSingleWaitingPreflight(makeCtx(repo, prCardBody(1095)), { expects_partner_decision: true });
    expect(result).toContain('fail-closed');
    expect(result).toContain('交棒被拒绝');
    expect(result).toContain('SQLITE_BUSY');
  });

  it('冲突查询异常：拒绝交棒（fail-closed），不放行', async () => {
    const repo = {
      findEntryEvidence: async () => ({ id: SOURCE_REF, conversationId: CONV, entryType: 'speak', body: prCardBody(1095) }),
      findByMergeTarget: async () => { throw new Error('disk I/O error'); },
    } as unknown as MatterRepository;
    const result = await validateSingleWaitingPreflight(makeCtx(repo, prCardBody(1095)), { expects_partner_decision: true });
    expect(result).toContain('fail-closed');
    expect(result).toContain('交棒被拒绝');
  });

  it('预检异常不向上抛（内部转拒绝文案）——yield 校验链不会因查询崩溃走异常路径', async () => {
    const repo = { findEntryEvidence: vi.fn(async () => { throw new Error('boom'); }) } as unknown as MatterRepository;
    await expect(validateSingleWaitingPreflight(makeCtx(repo, prCardBody(1095)), { expects_partner_decision: true })).resolves.toContain('fail-closed');
  });

  it('非 L2 打标（无 expects_partner_decision）：不触发预检，返回 null', async () => {
    const repo = { findEntryEvidence: vi.fn(async () => { throw new Error('should not be called'); }) } as unknown as MatterRepository;
    const result = await validateSingleWaitingPreflight(makeCtx(repo, prCardBody(1095)), {});
    expect(result).toBeNull();
    expect(repo.findEntryEvidence).not.toHaveBeenCalled();
  });
});
