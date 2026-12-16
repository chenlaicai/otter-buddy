import { DomainError } from '@entities/errors';
import type { MatterMergeTarget } from '@entities/matter/matter';
import { parseGitHubPrUrl } from '@usecases/conversation/github-pr-identity';
import type { MatterMergeTargetIdentity, MatterRepository } from './matter-repository';

const REPOSITORY_PATTERN = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;
const PR_URL_RE = /https:\/\/github\.com\/[^\s<>()[\]{}"',，。；]+/gi;
const CARD_FENCE_RE = /```html-card(?:[ \t][^\n]*)?\n([\s\S]*?)```/g;
const MERGE_SUBMIT_RE = /otterCard\.submit\s*\(\s*\{\s*summary\s*:\s*(['"`])([^'"`]*?)\1\s*,\s*data\s*:\s*\{\s*pr\s*:\s*(\d+)\s*\}\s*,?\s*\}\s*\)/g;

function validationError(message: string): DomainError {
  return new DomainError(`merge_target 校验失败：${message}`, 'validation');
}

function normalizedString(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function sourceRefString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isPrNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** 机械形态与规范化；证据是否真实存在由 assertMergeTargetEvidence 另查。 */
export function normalizeMergeTarget(value: unknown): MatterMergeTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('必须是 {host, repository, number, sourceRef} 对象');
  }
  const candidate = value as Record<string, unknown>;
  const host = normalizedString(candidate.host);
  const repository = normalizedString(candidate.repository);
  const number = candidate.number;
  const sourceRef = sourceRefString(candidate.sourceRef);
  if (host !== 'github.com') throw validationError('host 只允许 github.com，任意外部主机不进入查询');
  if (!REPOSITORY_PATTERN.test(repository)) throw validationError('repository 必须是合法的 owner/name');
  if (!isPrNumber(number)) {
    throw validationError('number 必须是正整数 PR 编号');
  }
  if (!sourceRef) throw validationError('sourceRef 必填，且必须指向同会话原始证据条目');
  return { host: 'github.com', repository, number, sourceRef };
}

function uniqueCanonicalPr(body: string): MatterMergeTargetIdentity | null {
  const targets = new Map<string, MatterMergeTargetIdentity>();
  for (const match of body.matchAll(PR_URL_RE)) {
    const identity = parseGitHubPrUrl(match[0].replace(/[.!;:！？；：]+$/u, ''));
    if (!identity) {
      if (/\/pull\//i.test(match[0])) return null;
      continue;
    }
    const repository = `${identity.owner}/${identity.repo}`.toLowerCase();
    targets.set(`${repository}/${identity.prNumber}`, {
      host: 'github.com', repository, number: identity.prNumber,
    });
  }
  return targets.size === 1 ? [...targets.values()][0]! : null;
}

function defaultCardFenceValues(body: string): string[] {
  return [...body.matchAll(CARD_FENCE_RE)].map(match => match[1] ?? '');
}

/** 只接受合入决策卡的固定提交结构；其他 JS 形态留空，避免把普通文本讨论解释成授权用途。 */
function mergeSubmissionNumbers(cards: string[]): number[] | null {
  const numbers: number[] = [];
  for (const card of cards) {
    for (const script of card.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
      // Why: 注释里的示例不是提交动作；只分析 script 正文，不执行卡片脚本。
      const source = (script[1] ?? '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const matches = [...source.matchAll(MERGE_SUBMIT_RE)];
      const signalCount = source.match(/otterCard\.submit/g)?.length ?? 0;
      if (signalCount !== matches.length) return null;
      for (const match of matches) {
        const summary = match[2] ?? '';
        const summaryNumber = summary.match(/^(?:PR\s*)?#?(\d+)\s*合入$/i)?.[1];
        const dataNumber = match[3];
        if (!summaryNumber || summaryNumber !== dataNumber) return null;
        numbers.push(Number(dataNumber));
      }
    }
  }
  return numbers;
}

/** 同一 speak 的唯一 canonical PR 与唯一合入提交必须指向同一编号。 */
export function parseMergePresentationTarget(
  body: string,
  cards: string[] = defaultCardFenceValues(body),
): MatterMergeTargetIdentity | null {
  const target = uniqueCanonicalPr(body);
  if (!target) return null;
  const submissions = mergeSubmissionNumbers(cards);
  if (!submissions || submissions.length !== 1 || submissions[0] !== target.number) return null;
  return target;
}

/**
 * 关联必须能回到同一会话中真实存在的 speak，且正文含唯一 PR 与一致的合入提交。
 * 裸编号、普通讨论和不一致卡片不足以证明交付用途，不能进入自动对账。
 */
export async function assertMergeTargetEvidence(
  repo: MatterRepository,
  conversationId: string,
  value: unknown,
): Promise<MatterMergeTarget> {
  const target = normalizeMergeTarget(value);
  const evidence = await repo.findEntryEvidence(target.sourceRef);
  if (!evidence || evidence.conversationId !== conversationId || evidence.entryType !== 'speak') {
    throw validationError('sourceRef 必须是同一会话中真实存在的 speak 证据条目');
  }
  const presentation = parseMergePresentationTarget(evidence.body ?? '');
  if (!presentation || presentation.number !== target.number || presentation.repository !== target.repository) {
    throw validationError('sourceRef 必须是唯一 PR 与合入提交编号一致的原始条目');
  }
  return target;
}
