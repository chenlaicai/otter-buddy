import { DomainError } from '@entities/errors';
import type { MatterMergeTarget } from '@entities/matter/matter';
import { parseGitHubPrUrl } from '@usecases/conversation/github-pr-identity';
import type { MatterMergeTargetIdentity, MatterRepository } from './matter-repository';

const REPOSITORY_PATTERN = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;
const PR_URL_RE = /https:\/\/github\.com\/[^\s<>()[\]{}"',，。；]+/gi;
const CARD_FENCE_RE = /```html-card(?:[ \t][^\n]*)?\n([\s\S]*?)```/g;
const BUTTON_RE = /<button\b([^>]*)>[\s\S]*?<\/button\s*>/gi;
const ONCLICK_RE = /(?:^|\s)onclick\s*=\s*(["'])([\s\S]*?)\1/i;
const DISPLAY_REGION_RE = /<!--[\s\S]*?-->|<(code|pre|textarea|script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const BUTTON_SUBMIT_RE = /^\s*otterCard\.submit\s*\(\s*\{\s*summary\s*:\s*(['"`])([^'"`]*?)\1\s*,\s*data\s*:\s*\{([\s\S]*?)\}\s*,?\s*\}\s*\)\s*;?\s*$/;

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

/** HTML 属性中的固定载荷；不支持任意表达式，无法确认时留空而不猜。 */
function decodeOnclick(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, '&');
}

/** number=合入提交；undefined=非合入按钮；null=有合入意图但载荷矛盾或形态不完整。 */
function matchedGroup(source: string, pattern: RegExp, group = 1): string | null {
  return source.match(pattern)?.[group] ?? null;
}

function buttonMergeSubmission(attributes: string): number | null | undefined {
  const onclick = matchedGroup(attributes, ONCLICK_RE, 2);
  if (!onclick) return undefined;
  const source = decodeOnclick(onclick);
  if (!source.includes('otterCard.submit')) return undefined;
  const submit = source.match(BUTTON_SUBMIT_RE);
  if (!submit) return source.includes('合入') ? null : undefined;
  const summaryNumber = matchedGroup(submit[2] ?? '', /^(?:PR\s*)?#?(\d+)\s*合入$/i);
  if (!summaryNumber) return undefined;
  const dataNumber = matchedGroup(submit[3] ?? '', /^\s*pr\s*:\s*(\d+)\s*,?\s*$/);
  if (!dataNumber || dataNumber !== summaryNumber) return null;
  return Number(dataNumber);
}

/** 只认真实 button 的固定 onclick 提交；script、字符串和展示区都不是授权用途。 */
function mergeSubmissionNumbers(cards: string[]): number[] | null {
  const numbers: number[] = [];
  for (const card of cards) {
    const interactiveHtml = card.replace(DISPLAY_REGION_RE, '');
    for (const button of interactiveHtml.matchAll(BUTTON_RE)) {
      const submission = buttonMergeSubmission(button[1] ?? '');
      if (submission === null) return null;
      if (submission !== undefined) numbers.push(submission);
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
