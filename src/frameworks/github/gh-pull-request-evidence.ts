import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { MatterMergeTargetIdentity } from '@usecases/matter/matter-repository';
import type { MatterTerminalEvidenceReader, MatterTerminalEvidenceResult } from '@usecases/matter/matter-sweep';

const execFileAsync = promisify(execFile);

export function parseGhPullRequestEvidence(
  identity: MatterMergeTargetIdentity,
  stdout: string,
): MatterTerminalEvidenceResult {
  const parsed = JSON.parse(stdout) as {
    number?: number;
    state?: string;
    mergedAt?: string | null;
    mergeCommit?: { oid?: string } | null;
    url?: string;
  };
  if (typeof parsed.number !== 'number' || typeof parsed.state !== 'string' || typeof parsed.url !== 'string') {
    return { status: 'unknown', reason: 'GitHub PR 取证返回结构不完整' };
  }
  return {
    status: 'ok',
    evidence: {
      host: identity.host,
      repository: identity.repository,
      number: parsed.number,
      state: parsed.state,
      mergedAt: parsed.mergedAt ?? null,
      mergeCommit: parsed.mergeCommit?.oid ?? null,
      url: parsed.url,
    },
  };
}

/** 永久未知可以逐条保留；传输/限流必须中断并留下分页游标，不能把未扫页伪报为已覆盖。 */
export function classifyGhReadFailure(error: unknown): MatterTerminalEvidenceResult {
  const e = error as { message?: string; stderr?: string; killed?: boolean; code?: string | number };
  const detail = `${e.message ?? ''}\n${e.stderr ?? ''}`;
  if (/rate limit|secondary rate|too many requests/i.test(detail)) {
    throw new Error(`GitHub 取证限流（rate_limited）：${detail.trim()}`);
  }
  if (e.killed || e.code === 'ETIMEDOUT' || /timed out|timeout|network|ECONN|ENOTFOUND|EAI_AGAIN/i.test(detail)) {
    throw new Error(`GitHub 取证传输失败（timeout/network）：${detail.trim()}`);
  }
  if (/404|Not Found/i.test(detail)) return { status: 'unknown', reason: 'not_found' };
  if (/401|403|forbidden|permission|unauthorized/i.test(detail)) return { status: 'unknown', reason: 'permission_denied' };
  throw error;
}

export class GhPullRequestEvidenceReader implements MatterTerminalEvidenceReader {
  async read(identity: MatterMergeTargetIdentity): Promise<MatterTerminalEvidenceResult> {
    try {
      const { stdout } = await execFileAsync('gh', [
        'pr', 'view', String(identity.number),
        '--repo', identity.repository,
        '--json', 'number,state,mergedAt,mergeCommit,url',
      ], { timeout: 30_000 });
      return parseGhPullRequestEvidence(identity, stdout);
    } catch (error) {
      return classifyGhReadFailure(error);
    }
  }
}
