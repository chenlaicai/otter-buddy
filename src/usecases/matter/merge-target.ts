import { DomainError } from '@entities/errors';
import type { MatterMergeTarget } from '@entities/matter/matter';
import { parseGitHubPrUrl } from '@usecases/conversation/github-pr-identity';
import { collectMarkdownCodeNodes, parseHtmlCardFences } from '@entities/conversation/html-card-markdown';
import type { MatterMergeTargetIdentity, MatterRepository } from './matter-repository';

const REPOSITORY_PATTERN = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;
const PR_URL_RE = /https:\/\/github\.com\/[^\s<>()[\]{}"',，。；]+/gi;
const LABELED_PR_RE = /(?:\bPR\s*#?\s*)(\d+)\b|(?<![#\d])(?<!#[ \t]*)(\d+)[ \t]?合入/gim;
// 裸井号（含 #N / # N 后紧跟「合入」字样，如「#5675 合入后注明关闭」）形如 issue 引用，与 PR 编号空间不同，只作弱来源，绝不据此拒卡或制造第二个强 PR 号。
const BARE_HASH_RE = /(?:^|[^\w#])#[ \t]*(\d+)\b/g;
const DECLARED_PR_RE = /\bpr(?:["']?\s*[:=]\s*|\s+)["']?(\d+)(?![\w.])/gi;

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
  if (!REPOSITORY_PATTERN.test(repository) || repository.split('/').some(part => part === '.' || part === '..')) throw validationError('repository 必须是合法的 owner/name');
  if (!isPrNumber(number)) throw validationError('number 必须是正整数 PR 编号');
  if (!sourceRef) throw validationError('sourceRef 必填，且必须指向同会话原始证据条目');
  return { host: 'github.com', repository, number, sourceRef };
}

function collectTargets(source: string): MatterMergeTargetIdentity[] {
  return [...source.matchAll(PR_URL_RE)].flatMap(([url]) => {
    const identity = parseGitHubPrUrl(url.replace(/[.!;:！？；：]+$/u, ''));
    return identity ? [{ host: 'github.com', repository: `${identity.owner}/${identity.repo}`, number: identity.prNumber }] : [];
  });
}

/** 强来源（PR URL、pr: 声明、summary 合入、PR 前缀标签）与弱来源（裸井号）分层：
 *  卡面出现 issue 引用号不制造第二个 PR 号，只有零强来源时才允许唯一裸井号充当目标。 */
function resolveNumberEvidence(source: string, card: boolean): { strong: Set<number>; bareHash: Set<number> } {
  const cleaned = source.replace(/<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
  // CSS colors and fragment identifiers are not visible PR labels. Script/inline declarations can still name the PR.
  const visible = card ? cleaned.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>|<[^>]+>/gi, '') : cleaned;
  const strong = new Set([
    ...collectTargets(cleaned).map(target => target.number),
    ...[...visible.replace(PR_URL_RE, '').matchAll(LABELED_PR_RE)].map(match => Number(match[1] ?? match[2])),
    ...[...cleaned.replace(PR_URL_RE, '').matchAll(DECLARED_PR_RE)].map(match => Number(match[1])),
    ...[...cleaned.matchAll(/\bsummary["']?\s*:\s*["'`](?:PR\s*)?#?(\d+)\s*合入/gi)].map(match => Number(match[1])),
  ].filter(isPrNumber));
  const bareHash = new Set(
    [...visible.replace(PR_URL_RE, '').matchAll(BARE_HASH_RE)]
      .map(match => Number(match[1]))
      .filter(isPrNumber)
      .filter(number => !strong.has(number)),
  );
  return { strong, bareHash };
}

/** 唯一目标号：强来源恰好一个直接用；零强来源且恰好一个裸井号时才采纳弱来源。 */
function resolveUniqueNumber(evidence: { strong: Set<number>; bareHash: Set<number> }): number | null {
  if (evidence.strong.size === 1) {
    const [number] = evidence.strong;
    return number === undefined ? null : number;
  }
  if (evidence.strong.size === 0 && evidence.bareHash.size === 1) {
    const [number] = evidence.bareHash;
    return number === undefined ? null : number;
  }
  return null;
}

function uniqueRepository(targets: MatterMergeTargetIdentity[], number: number): string | null | undefined {
  const repositories = new Set(targets.filter(target => target.number === number).map(target => target.repository));
  if (repositories.size > 1) return null;
  return [...repositories][0];
}

/** 自动关联只提供只读提示：有唯一编号和仓库才贴标签，不猜测仓库或执行副作用。 */
export function parseMergePresentationTarget(body: string): MatterMergeTargetIdentity | null {
  const number = resolveUniqueNumber(resolveNumberEvidence(body, false));
  if (number === null) return null;
  const repository = uniqueRepository(collectTargets(body), number);
  return repository ? { host: 'github.com', repository, number } : null;
}

export function parseCardLocation(cardId: string): { originalEntryId: string; fenceIndex: number } | null {
  const separator = cardId.lastIndexOf(':');
  const fenceIndex = Number(cardId.slice(separator + 1));
  if (separator <= 0 || !Number.isSafeInteger(fenceIndex) || fenceIndex < 0) return null;
  return { originalEntryId: cardId.slice(0, separator), fenceIndex };
}

function outsideCodeBlocks(body: string): string {
  let text = body;
  for (const code of collectMarkdownCodeNodes(body).reverse()) {
    const offsets = code.position;
    if (offsets) text = `${text.slice(0, offsets.start.offset)}\n${text.slice(offsets.end.offset)}`;
  }
  return text;
}

/** 编号只取所点卡片；同编号的仓库提示可来自卡片或同条发言的正文，绝不借用另一张卡。 */
export function parseMergeConfirmationTarget(body: string, index: number): { number: number; repository?: string } | null {
  const fence = parseHtmlCardFences(body)[index];
  if (fence?.language !== 'html-card') return null;
  const number = resolveUniqueNumber(resolveNumberEvidence(fence.content, true));
  if (number === null) return null;
  const inCard = uniqueRepository(collectTargets(fence.content), number);
  const repository = inCard === undefined ? uniqueRepository(collectTargets(outsideCodeBlocks(body)), number) : inCard;
  return repository === null ? null : { number, repository };
}

/** 手动标签不是授权：只核形态和同会话条目是否存在。 */
export async function assertMergeTargetEvidence(
  repo: MatterRepository,
  conversationId: string,
  value: unknown,
): Promise<MatterMergeTarget> {
  const target = normalizeMergeTarget(value);
  const evidence = await repo.findEntryEvidence(target.sourceRef);
  if (!evidence || evidence.conversationId !== conversationId) {
    throw validationError('sourceRef 必须是同一会话中真实存在的证据条目');
  }
  return target;
}
