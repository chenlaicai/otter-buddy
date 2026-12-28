import { DomainError } from '@entities/errors';
import type { MatterMergeTarget } from '@entities/matter/matter';
import { parseGitHubPrUrl } from '@usecases/conversation/github-pr-identity';
import type { MatterMergeTargetIdentity, MatterRepository } from './matter-repository';

const REPOSITORY_PATTERN = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;
const PR_URL_RE = /https:\/\/github\.com\/[^\s<>()[\]{}"',，。；]+/gi;
const LABELED_PR_RE = /(?:\bPR\s*#?\s*)(\d+)\b|(?<!\d)(\d+)[ \t]?合入/gim;
// 裸井号形如 issue 引用（如「关闭某 issue 编号」），与 PR 编号空间不同，只作弱来源，绝不据此拒卡。
const BARE_HASH_RE = /(?:^|[^\w#])#(\d+)\b/g;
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
function resolveNumberEvidence(source: string): { strong: Set<number>; bareHash: Set<number> } {
  const cleaned = source.replace(/<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
  // CSS colors and fragment identifiers are not visible PR labels. Script/inline declarations can still name the PR.
  const visible = cleaned;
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
  const number = resolveUniqueNumber(resolveNumberEvidence(body));
  if (number === null) return null;
  const repository = uniqueRepository(collectTargets(body), number);
  return repository ? { host: 'github.com', repository, number } : null;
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
