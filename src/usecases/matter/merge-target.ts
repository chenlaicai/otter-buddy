import { DomainError } from '@entities/errors';
import type { MatterMergeTarget } from '@entities/matter/matter';
import { parseGitHubPrUrl } from '@usecases/conversation/github-pr-identity';
import type { MatterRepository } from './matter-repository';

const REPOSITORY_PATTERN = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;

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

/**
 * 关联必须能回到同一会话中真实存在、且明确指向同一 PR 的原始条目。
 * 裸编号与 issue URL 不足以证明仓库和类型，不能靠运行目录或标题补全。
 */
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
  const matches = [...(evidence.body ?? '').matchAll(/https:\/\/github\.com\/[^\s<>()[\]{}"',，。；]+/gi)]
    .map(match => parseGitHubPrUrl(match[0].replace(/[.!;:！？；：]+$/u, '')))
    .some(identity => identity
      && identity.prNumber === target.number
      && `${identity.owner}/${identity.repo}` === target.repository);
  if (!matches) throw validationError('sourceRef 条目与 {host, repository, number} 不一致');
  return target;
}
