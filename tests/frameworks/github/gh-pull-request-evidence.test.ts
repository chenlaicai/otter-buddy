import { describe, expect, it } from 'vitest';
import {
  classifyGhReadFailure,
  parseGhPullRequestEvidence,
} from '@frameworks/github/gh-pull-request-evidence';

const identity = { host: 'github.com' as const, repository: 'chenlaicai/otter-buddy', number: 2128 };

describe('GitHub PR 只读取证适配器', () => {
  it('保留 state/mergedAt/mergeCommit/url，交由对账层复核身份与完整性', () => {
    const result = parseGhPullRequestEvidence(identity, JSON.stringify({
      number: 2128, state: 'MERGED', mergedAt: '2026-12-16T06:00:00.000Z',
      mergeCommit: { oid: 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456' },
      url: 'https://github.com/chenlaicai/otter-buddy/pull/2128',
    }));
    expect(result).toEqual({ status: 'ok', evidence: {
      ...identity, state: 'MERGED', mergedAt: '2026-12-16T06:00:00.000Z',
      mergeCommit: 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456',
      url: 'https://github.com/chenlaicai/otter-buddy/pull/2128',
    } });
  });

  it('404/无权限是逐条未知；限流/超时中断扫描以便从游标续扫', () => {
    expect(classifyGhReadFailure(new Error('HTTP 404: Not Found'))).toEqual({ status: 'unknown', reason: 'not_found' });
    expect(classifyGhReadFailure(new Error('HTTP 403: Resource not accessible'))).toEqual({ status: 'unknown', reason: 'permission_denied' });
    expect(() => classifyGhReadFailure(new Error('API rate limit exceeded'))).toThrow(/rate_limited/);
    expect(() => classifyGhReadFailure(new Error('network timeout'))).toThrow(/timeout\/network/);
  });
});
