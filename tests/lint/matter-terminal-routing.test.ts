import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getRepoRoot } from '@frameworks/repo-root';

describe('Matter 终态处置路由（软代码静态契约）', () => {
  const root = getRepoRoot();

  it('post-merge-cleanup 在关 issue 与产物状态之间处置 Matter，未决不得静默', () => {
    const skill = readFileSync(join(root, '.pi/skills/post-merge-cleanup/SKILL.md'), 'utf8');
    const closeIssue = skill.indexOf('6. **关闭源头 issue**');
    const matter = skill.indexOf('7. **处置关联 Matter');
    const archiveList = skill.indexOf('8. **建立本轮正向归档名单（只读）**');
    const artifacts = skill.indexOf('10. **关键资源状态流转**');
    expect(closeIssue).toBeGreaterThan(-1);
    expect(matter).toBeGreaterThan(closeIssue);
    expect(archiveList).toBeGreaterThan(matter);
    expect(artifacts).toBeGreaterThan(archiveList);
    expect(skill.slice(archiveList, artifacts)).toContain('不在本步流转');
    const artifactStep = skill.slice(artifacts).split('\n\n')[0];
    expect(artifactStep).toContain('只逐 ID 流转第 8 步名单内仍为 active 的资源');
    expect(skill).toContain('PR 已合入不等于残余义务消失');
    expect(skill).toContain('跨对话命中只列证据和原对话');
    expect(skill).toContain('Matter 未决');
    expect(skill).toContain('state,mergedAt,mergeCommit,url,number,headRefName');
    expect(skill).toContain('清单截断');
    expect(skill).toContain('只有完整清单无命中才能报告「关联 Matter：无」');
  });

  it('每日扫描强制消费终态对账，未知/未扫页不得报清零', () => {
    const prompt = readFileSync(join(root, 'prompts/scheduled/未闭环扫描.md'), 'utf8');
    expect(prompt).toContain('## 终态对账节（强制消费');
    expect(prompt).toContain('MERGED 且仍 WAITING_PARTNER >0');
    expect(prompt).toContain('terminal_after');
    expect(prompt).toContain('未知与未扫页存在时结论是「证据不足」');
    expect(prompt).toContain('MERGED/未知/未绑定均为 0');
    expect(prompt).toContain('`fullCoverage=true` 才代表全集完整');
    expect(prompt).toContain('续扫读到表尾也只是尾段，不得据此清零');
  });
});
