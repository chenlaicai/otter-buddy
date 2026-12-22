/**
 * merge_pr 工具（PR 合入搭档授权闸）单测。
 *
 * 事故锚：2026-09-22 大獭在搭档未显式授权时自行 gh pr merge 合入 （流水线惯性）。
 * 机制定位：v1 提醒 + 审计 → v2 物理闸——partnerApproval 逐字命中搭档消息；
 * 授权原话落 linked_resources（对话内查询面）+ warn 日志（跨对话兜底）双通道。
 *
 * v2 升级真伪校验（物理闸）。事故锚：2026-09-29 大獭在 
 * 合入时把自我推理文本塞进 partnerApproval，零校验照单全收落了审计——触发 v1 文档
 * U1 预留的升级条件（「出现伪造授权原话事故即升级真伪校验」）。
 * partnerApproval 必须逐字命中搭档（user）历史消息（容忍空白/引号形态差异；
 * 短引用<4字须整条等值防否定句断章；html-card-reply 围栏 JSON 剔除匹配面），
 * 未命中拒绝执行；查询失败/畸形返回 fail-closed。
 *
 * 执行路径 mock：工具内 execFileAsync（gh CLI）经 vi.mock child_process 替换，
 * 验证「参数校验 → PR 状态门 → 原话校验 → 审计双通道 → 合入执行」全链路。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ToolContext } from '@usecases/ports/agent-tools';
import type { Logger } from '@usecases/ports/logger';
import type { MatterRepository } from '@usecases/matter/matter-repository';
import type { Matter } from '@entities/matter/matter';
import { SqliteMatterRepository } from '@frameworks/db/matter/sqlite-matter-repository';
import { createTestDb } from '../../../helpers/db';

// execFile mock：promisify(execFile) 的回调形态（cmd, args, opts, cb(err, {stdout, stderr}))
const execFileMock = vi.fn();
vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

// repo-root spy 包装：默认转发真实 getRepoRoot()（行为不变，既有用例不破坏）；
// 判别力钉用 mockReturnValueOnce 注入受控假根——闭环闸路径若不来自定位器（旧固定
// 层数实现），假根拼接对照必不相等，测试即红。
const { getRepoRootSpy } = vi.hoisted(() => ({ getRepoRootSpy: vi.fn() }));
vi.mock('@frameworks/repo-root', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@frameworks/repo-root')>();
  getRepoRootSpy.mockImplementation(() => actual.getRepoRoot());
  return { ...actual, getRepoRoot: getRepoRootSpy };
});

import { createTools, checkFeatureIdDateOnMerge } from '@interface-adapters/agent-runtime/tools/tool-factory';

function makeLogger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => logger,
  } as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
  return logger;
}

/** 默认搭档消息集：覆盖既有用例的授权文本（原话校验闸 v2 起必须命中才放行） */
const DEFAULT_USER_ENTRIES = [
  { id: 'ue-1', entryType: 'user', senderType: 'user', senderId: 'user', body: 'CI 绿了就 1095合入，你更新下', sequenceNum: 101, createdAt: '2026-09-22T03:00:00.000Z' },
  { id: 'ue-2', entryType: 'user', senderType: 'user', senderId: 'user', body: '这个可以合了，合吧', sequenceNum: 102, createdAt: '2026-09-22T03:05:00.000Z' },
];

function makeCtx(
  linkMock = vi.fn().mockResolvedValue({ id: 'res-1' }),
  getEntriesMock: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue(DEFAULT_USER_ENTRIES),
  matterRepo?: MatterRepository,
): ToolContext {
  return {
    client: {
      resource: { link: linkMock },
      conversation: { entry: { getEntries: getEntriesMock } },
    },
    otterId: 'otter-big',
    conversationId: 'conv-1',
    currentMessageId: 'msg-1',
    matterRepo,
  } as unknown as ToolContext;
}

function findMergePr(ctx: ToolContext, logger?: Logger) {
  const tool = createTools(ctx, undefined, logger).find(t => t.name === 'merge_pr');
  expect(tool, 'merge_pr 应注册').toBeDefined();
  return tool!;
}

/** gh 调用编排：view 返回 {state,createdAt} JSON（checkPrMergeable 拉 state,createdAt 供时间窗校验）；merge 返回成功。
 *  DEFAULT_PR_CREATED_AT 早于 DEFAULT_USER_ENTRIES 全部消息时间——既有放行用例在时间窗下不回归。 */
const DEFAULT_PR_CREATED_AT = '2026-09-22T02:00:00.000Z';
function stubGh(state: string, prCreatedAt = DEFAULT_PR_CREATED_AT, mergeStdout = 'Merged PR #1095', reviewClosureExit = 0) {
  execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, r?: { stdout: string; stderr: string }) => void) => {
    // 检视闭环闸脚本调用（node scripts/check-pr-review-closure.mjs --pr-number <n>）
    if (cmd === 'node' && String(args[0]).includes('check-pr-review-closure')) {
      if (reviewClosureExit === 0) cb(null, { stdout: '✅ 检视闭环', stderr: '' });
      else {
        // 模拟真实 execFile：exit 非零时 error 对象带数字 code + stdout/stderr 属性
        const err = new Error(`Command failed: exit ${reviewClosureExit}`) as Error & { code?: number; stdout?: string; stderr?: string };
        err.code = reviewClosureExit;
        err.stdout = '';
        err.stderr = '❌ 检视断环（status=head_not_covered）：\n   - 当前 head 无检视覆盖';
        cb(err, { stdout: '', stderr: err.stderr });
      }
      return;
    }
    if (args[1] === 'view') cb(null, { stdout: JSON.stringify({ state, createdAt: prCreatedAt }), stderr: '' });
    else if (args[1] === 'merge') cb(null, { stdout: `${mergeStdout}\n`, stderr: '' });
    else cb(new Error(`unexpected gh args: ${args.join(' ')}`));
  });
}

describe('F20260922pmgd merge_pr 工具（PR 合入搭档授权闸）', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it('partnerApproval 缺失 → 参数校验拒绝（required 声明 + 空串拦截）', async () => {
    const tool = findMergePr(makeCtx());
    expect(tool.parameters.required).toContain('partnerApproval');
    expect(tool.parameters.required).toContain('prNumber');
    const result = await tool.execute('t1', { prNumber: 1095, partnerApproval: '  ' });
    expect(JSON.stringify(result)).toContain('授权原话');
  });

  it('正常路径：审计 linked_resource（category=merge-authorization，v2 起附命中锚点）+ warn 日志带原话全文 + gh merge 执行', async () => {
    stubGh('OPEN');
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const logger = makeLogger();
    const tool = findMergePr(makeCtx(linkMock), logger);
    const result = await tool.execute('t2', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });

    // 审计主通道：linked_resources fact
    expect(linkMock).toHaveBeenCalledOnce();
    const linkArg = linkMock.mock.calls[0]![0];
    expect(linkArg.category).toBe('merge-authorization');
    expect(linkArg.resourceType).toBe('fact');
    expect(linkArg.content).toContain('1095合入，你更新下');
    expect(linkArg.content).toContain('PR #1095');
    expect(linkArg.content).toContain('ue-1'); // 审计附命中锚点（entryId），事后可回查语境
    // 审计兜底通道：warn 日志带 partnerApproval 全文（跨对话追溯）
    const warnCalls = logger.warn.mock.calls.map(c => String(c[0]));
    expect(warnCalls.some(m => m.includes('AUTHORIZATION') && m.includes('1095合入，你更新下'))).toBe(true);
    // gh merge 执行
    const mergeCall = execFileMock.mock.calls.find(c => (c[1] as string[])[1] === 'merge');
    expect(mergeCall).toBeDefined();
    expect((mergeCall![1] as string[])).toContain('--squash');
    expect(JSON.stringify(result)).toContain('已合入');
  });

  it.each(['合入2251', '2251合入'])('原话 %s 仍需匹配真实用户条目及现有检查', async approval => {
    const buried = { ...DEFAULT_USER_ENTRIES[0], body: approval };
    const entries = vi.fn().mockResolvedValue([]); // The repository query returns user entries only.
    const tool = findMergePr(makeCtx(undefined, entries));
    const options = { prNumber: 2251, partnerApproval: approval, strategy: 'squash' };
    stubGh('OPEN');
    expect(JSON.stringify(await tool.execute('denied', options))).not.toContain('已合入');
    expect(execFileMock.mock.calls.filter(c => c[1][1] === 'merge')).toHaveLength(0);
    entries.mockResolvedValue([buried]);
    const result = await tool.execute('approved', options);
    expect(JSON.stringify(result)).toContain('已合入');
    expect(execFileMock.mock.calls.filter(c => c[1][1] === 'merge')).toHaveLength(1);
  });

  it('PR 已 MERGED → 幂等返回，不重复执行 merge', async () => {
    stubGh('MERGED');
    const tool = findMergePr(makeCtx());
    const result = await tool.execute('t3', { prNumber: 1095, partnerApproval: '合吧' });
    expect(JSON.stringify(result)).toContain('已合入');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('PR CLOSED → 拒绝合入', async () => {
    stubGh('CLOSED');
    const tool = findMergePr(makeCtx());
    const result = await tool.execute('t4', { prNumber: 1095, partnerApproval: '合吧' });
    expect(JSON.stringify(result)).toContain('CLOSED');
  });

  it('审计主通道失败不阻断合入（warn 日志兜底仍在）', async () => {
    stubGh('OPEN');
    const linkMock = vi.fn().mockRejectedValue(new Error('db exploded'));
    const logger = makeLogger();
    const tool = findMergePr(makeCtx(linkMock), logger);
    const result = await tool.execute('t5', { prNumber: 1095, partnerApproval: '这个可以合了，合吧' });
    expect(JSON.stringify(result)).toContain('已合入');
    const warnCalls = logger.warn.mock.calls.map(c => String(c[0]));
    expect(warnCalls.some(m => m.includes('AUTHORIZATION'))).toBe(true);
  });

  it('strategy 缺省 squash；非法 prNumber 拒绝', async () => {
    const tool = findMergePr(makeCtx());
    const bad = await tool.execute('t6', { prNumber: -1, partnerApproval: '合吧' });
    expect(JSON.stringify(bad)).toContain('正整数');
  });

  it('检视闭环闸：判定器断环（exit 1）→ 拒绝合入不 merge', async () => {
    stubGh('OPEN', DEFAULT_PR_CREATED_AT, 'Merged PR #1095', 1);
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const tool = findMergePr(makeCtx(linkMock));
    const result = await tool.execute('t7', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });
    expect(JSON.stringify(result)).toContain('检视闭环闸拒绝合入');
    expect(JSON.stringify(result)).toContain('head_not_covered');
    // 事实前置：退出码与子进程输出在语义说明之前
    expect(JSON.stringify(result)).toContain('子进程退出码 1');
    expect(JSON.stringify(result)).toContain('—— 子进程输出（前 6 行）——');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('检视闭环闸：基础设施错误（module not found）→ 原始 stderr 首行前置展示，不排向检视断环方向（#1976）', async () => {
    stubGh('OPEN', DEFAULT_PR_CREATED_AT, 'Merged PR #1095', 1);
    // 覆盖闭环闸调用形态：node check-pr-review-closure.mjs → 模拟 Cannot find module 失败
    // （mock 为回调风格；条件式包装拦截 node 调用，其余透传 stubGh——Once 会被前置 gh 调用消耗）
    const prevImpl = execFileMock.getMockImplementation();
    execFileMock.mockImplementation((cmd: string, args: string[], opts: unknown, cb: (e: Error | null, r?: { stdout: string; stderr: string }) => void) => {
      if (cmd === 'node' && String(args[0]).includes('check-pr-review-closure')) {
        const err = Object.assign(new Error("Command failed: node scripts/check-pr-review-closure.mjs"), {
          code: 1,
          stderr: "node:internal/modules/cjs/loader:1140\n  Cannot find module '/repo/dist/scripts/check-pr-review-closure.mjs'",
          stdout: '',
        }) as Error & { code?: number; stdout?: string; stderr?: string };
        cb(err, { stdout: '', stderr: err.stderr! });
        return;
      }
      return prevImpl?.(cmd, args, opts, cb);
    });
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-2' });
    const tool = findMergePr(makeCtx(linkMock));
    const result = await tool.execute('t8', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });
    const text = JSON.stringify(result);
    // 原始 stderr 在前：Cannot find module 字样出现位置早于检视缺口文案
    const moduleIdx = text.indexOf('Cannot find module');
    const closureIdx = text.indexOf('未持有有效独立检视通过回执');
    expect(moduleIdx).toBeGreaterThan(-1);
    expect(closureIdx).toBeGreaterThan(-1);
    expect(moduleIdx).toBeLessThan(closureIdx);
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('分支保护拒绝 → 回执附 mergeStateStatus 与失败检查定位，并保留原始错误（#1998）', async () => {
    execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, r?: { stdout: string; stderr: string }) => void) => {
      if (cmd === 'node' && String(args[0]).includes('check-pr-review-closure')) {
        cb(null, { stdout: '✅ 检视闭环', stderr: '' });
        return;
      }
      if (args[1] === 'view' && args.includes('mergeStateStatus,statusCheckRollup')) {
        cb(null, { stdout: JSON.stringify({
          mergeStateStatus: 'BLOCKED',
          statusCheckRollup: [
            { __typename: 'CheckRun', name: 'check', conclusion: 'FAILURE', detailsUrl: 'https://github.com/chenlaicai/otter-buddy/actions/runs/123/job/456' },
            { __typename: 'CheckRun', name: 'startup', conclusion: 'STARTUP_FAILURE', detailsUrl: 'https://example.test/startup-failure' },
            { __typename: 'StatusContext', context: 'legacy-required', state: 'STALE', targetUrl: 'https://example.test/stale' },
            { __typename: 'CheckRun', name: 'e2e', conclusion: 'SUCCESS', detailsUrl: 'https://example.test/success' },
          ],
        }), stderr: '' });
        return;
      }
      if (args[1] === 'view') cb(null, { stdout: JSON.stringify({ state: 'OPEN', createdAt: DEFAULT_PR_CREATED_AT }), stderr: '' });
      else if (args[1] === 'merge') cb(new Error('Command failed: gh pr merge\nGraphQL: base branch policy prohibits merging'), { stdout: '', stderr: 'GraphQL: base branch policy prohibits merging' });
      else cb(new Error(`unexpected gh args: ${args.join(' ')}`));
    });
    const tool = findMergePr(makeCtx());
    const result = await tool.execute('t9', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });

    expect(result.details.mergeStateStatus).toBe('BLOCKED');
    expect(result.details.failedChecks).toEqual([
      { name: 'check', url: 'https://github.com/chenlaicai/otter-buddy/actions/runs/123/job/456', conclusion: 'FAILURE' },
      { name: 'startup', url: 'https://example.test/startup-failure', conclusion: 'STARTUP_FAILURE' },
      { name: 'legacy-required', url: 'https://example.test/stale', conclusion: 'STALE' },
    ]);
    expect(JSON.stringify(result)).toContain('base branch policy prohibits merging');
    expect(JSON.stringify(result)).toContain('mergeStateStatus=BLOCKED');
    expect(JSON.stringify(result)).toContain('https://github.com/chenlaicai/otter-buddy/actions/runs/123/job/456');
  });

  it('失败诊断查询异常 → 不覆盖原始合入错误，机器状态显式 UNKNOWN（#1998）', async () => {
    execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, r?: { stdout: string; stderr: string }) => void) => {
      if (cmd === 'node' && String(args[0]).includes('check-pr-review-closure')) {
        cb(null, { stdout: '✅ 检视闭环', stderr: '' });
        return;
      }
      if (args[1] === 'view' && args.includes('mergeStateStatus,statusCheckRollup')) {
        cb(new Error('GraphQL: diagnostic query timeout'), { stdout: '', stderr: 'GraphQL: diagnostic query timeout' });
        return;
      }
      if (args[1] === 'view') cb(null, { stdout: JSON.stringify({ state: 'OPEN', createdAt: DEFAULT_PR_CREATED_AT }), stderr: '' });
      else if (args[1] === 'merge') cb(new Error('Command failed: base branch policy prohibits merging'), { stdout: '', stderr: 'base branch policy prohibits merging' });
      else cb(new Error(`unexpected gh args: ${args.join(' ')}`));
    });
    const tool = findMergePr(makeCtx());
    const result = await tool.execute('t10', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });

    expect(result.details.mergeStateStatus).toBe('UNKNOWN');
    expect(result.details.failedChecks).toEqual([]);
    expect(result.details.diagnosticError).toContain('diagnostic query timeout');
    expect(JSON.stringify(result)).toContain('base branch policy prohibits merging');
  });
});

describe('F20260929mpav 原话校验闸（无原话不允许合入）', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  /** 事故重放：2026-09-29 合入，partnerApproval 塞的是自我推理文本 */
  const INCIDENT_TEXT = '已合入——不对，搭档在 #1201 的授权不是这句，此处授权不明确，应先确认';

  it('事故重放：推理/拼接文本非搭档消息子串 → 拒绝执行不 merge；#1440 起拒绝也落审计（REJECTED 码 + 原话全文）', async () => {
    stubGh('OPEN');
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const logger = makeLogger();
    const tool = findMergePr(makeCtx(linkMock), logger);
    const result = await tool.execute('v1', { prNumber: 1201, partnerApproval: INCIDENT_TEXT });
    expect(JSON.stringify(result)).toContain('未在搭档历史消息中命中');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
    // 拒绝路径审计双通道——linked_resources 落 REJECTED 事实
    expect(linkMock).toHaveBeenCalledOnce();
    const linkArg = linkMock.mock.calls[0]![0];
    expect(linkArg.category).toBe('merge-authorization');
    expect(linkArg.content).toContain('AUTHORIZATION_REJECTED approval_not_found');
    expect(linkArg.content).toContain(INCIDENT_TEXT.slice(0, 10)); // 被拒原话全文进审计（可回查）
    const warnCalls = logger.warn.mock.calls.map(c => String(c[0]));
    expect(warnCalls.some(m => m.includes('AUTHORIZATION_REJECTED approval_not_found'))).toBe(true);
  });

  it('拼接绕过固化：「1095」与「合入」分属两条消息，拼接串 → 拒绝', async () => {
    stubGh('OPEN');
    const entries = [
      { id: 'ue-a', entryType: 'user', senderType: 'user', senderId: 'user', body: '看下 1095 这个 PR', sequenceNum: 201, createdAt: '2026-09-29T03:00:00.000Z' },
      { id: 'ue-b', entryType: 'user', senderType: 'user', senderId: 'user', body: '另外记得把文档补齐，合入前检查', sequenceNum: 202, createdAt: '2026-09-29T03:01:00.000Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const tool = findMergePr(makeCtx(linkMock, getEntriesMock));
    const result = await tool.execute('v2', { prNumber: 1095, partnerApproval: '1095 合入' });
    expect(JSON.stringify(result)).toContain('未在搭档历史消息中命中');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('getEntries 查询失败 → fail-closed 拒绝不 merge；#1440 起拒绝也落审计（fail-closed 尝试可回查）', async () => {
    stubGh('OPEN');
    const getEntriesMock = vi.fn().mockRejectedValue(new Error('db locked'));
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const tool = findMergePr(makeCtx(linkMock, getEntriesMock));
    const result = await tool.execute('v3', { prNumber: 1095, partnerApproval: '1095合入，你更新下' });
    expect(JSON.stringify(result)).toContain('fail-closed');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
    expect(linkMock).toHaveBeenCalledOnce();
    expect(linkMock.mock.calls[0]![0].content).toContain('AUTHORIZATION_REJECTED approval_not_found');
  });

  it('user entries 为空 → 拒绝（无原话不允许使用）', async () => {
    stubGh('OPEN');
    const getEntriesMock = vi.fn().mockResolvedValue([]);
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    const result = await tool.execute('v4', { prNumber: 1095, partnerApproval: '合吧' });
    expect(JSON.stringify(result)).toContain('未在搭档历史消息中命中');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('引号形态差异：搭档说「这个可以合了」，引用加中英引号包裹 → 放行', async () => {
    stubGh('OPEN');
    const entries = [
      { id: 'ue-q', entryType: 'user', senderType: 'user', senderId: 'user', body: 'CI 绿了，这个可以合了', sequenceNum: 301, createdAt: '2026-09-29T04:00:00.000Z' },
    ];
    const makeTool = () => {
      const getEntriesMock = vi.fn().mockResolvedValue(entries);
      return findMergePr(makeCtx(vi.fn(), getEntriesMock));
    };
    for (const quoted of ['“这个可以合了”', '"这个可以合了"', "'这个可以合了'", '「这个可以合了」', '『这个可以合了』', '『『这个可以合了』』']) {
      const result = await makeTool().execute('v5', { prNumber: 1095, partnerApproval: quoted });
      expect(JSON.stringify(result)).toContain('已合入');
    }
  });

  it('跨空白变形：搭档消息「1095 可以合入了」，引用丢空格成「1095可以合入了」→ 命中（真锁：删去空白比对逻辑则红）', async () => {
    stubGh('OPEN');
    const entries = [
      { id: 'ue-w', entryType: 'user', senderType: 'user', senderId: 'user', body: '1095 可以合入了\n另外标题记得改', sequenceNum: 311, createdAt: '2026-09-29T04:10:00.000Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    const result = await tool.execute('v6', { prNumber: 1095, partnerApproval: '1095可以合入了' });
    expect(JSON.stringify(result)).toContain('已合入');
  });

  it('命中锚点落在 audit 日志与 fact：entryId + seq + 命中 entry 原文（真锁：断言 entry 独有子串，删 body 截断则红）', async () => {
    stubGh('OPEN');
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const logger = makeLogger();
    const tool = findMergePr(makeCtx(linkMock), logger);
    // 引用前半段「这个可以合了」，entry 原文独有后半段「，合吧」——审计须含原文供断章核对
    await tool.execute('v7', { prNumber: 1095, partnerApproval: '这个可以合了' });
    expect(linkMock).toHaveBeenCalledOnce();
    const content = linkMock.mock.calls[0]![0].content as string;
    expect(content).toContain('ue-2');
    expect(content).toContain('102');
    expect(content).toContain('，合吧'); // DS1：命中 entry 原文截断进审计（partnerApproval 不含此段）
  });

  it('校验查询限定 user 类型（entryType 参数断言，防止未来实现漂移拉全量）', async () => {
    stubGh('OPEN');
    const getEntriesMock = vi.fn().mockResolvedValue(DEFAULT_USER_ENTRIES);
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    await tool.execute('v8', { prNumber: 1095, partnerApproval: '1095合入，你更新下' });
    expect(getEntriesMock).toHaveBeenCalled();
    const arg = getEntriesMock.mock.calls[0]![1] as { entryType?: string };
    expect(arg.entryType).toBe('user');
  });

  it('仅纯标点的引用 → 拒绝（真锁：句号/逗号/角括号/叹号在纯标点放行实现下会过闸）', async () => {
    stubGh('OPEN');
    for (const punct of ['。', '，', '「」', '!!!']) {
      const tool = findMergePr(makeCtx());
      const result = await tool.execute('v9', { prNumber: 1095, partnerApproval: punct });
      expect(JSON.stringify(result)).toContain('无实义内容');
      expect(JSON.stringify(result)).not.toContain('已合入');
    }
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('S1 否定句断章：搭档说「这个 PR 先不合入」，从否定句里抠「合入」二字 → 拒绝', async () => {
    stubGh('OPEN');
    const entries = [
      { id: 'ue-neg', entryType: 'user', senderType: 'user', senderId: 'user', body: '这个 PR 先不合入，等 CI 全绿再说', sequenceNum: 321, createdAt: '2026-09-29T04:20:00.000Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    const result = await tool.execute('v10', { prNumber: 1095, partnerApproval: '合入' });
    expect(JSON.stringify(result)).toContain('未在搭档历史消息中命中');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('S1 短引用整条等值豁免（+#1431 短话术闸）：整条「1095 合吧」（含 PR 号精确授权）→ 放行；从长句抠「合吧」→ 拒', async () => {
    stubGh('OPEN');
    // 整条等值：搭档独立成条说「1095 合吧」——起短话术须带目标 PR 号（裸「合吧」见 T2a 引导用例）
    const wholeEntries = [
      { id: 'ue-short', entryType: 'user', senderType: 'user', senderId: 'user', body: '1095 合吧', sequenceNum: 331, createdAt: '2026-09-29T04:30:00.000Z' },
    ];
    let getEntriesMock = vi.fn().mockResolvedValue(wholeEntries);
    let tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    let result = await tool.execute('v11a', { prNumber: 1095, partnerApproval: '1095 合吧' });
    expect(JSON.stringify(result)).toContain('已合入');
    // 从长句抠短片段：搭档说「CI 绿了，先不合吧，等会儿」，抠「合吧」→ 拒
    const longEntries = [
      { id: 'ue-long', entryType: 'user', senderType: 'user', senderId: 'user', body: 'CI 绿了，先不合吧，等会儿', sequenceNum: 332, createdAt: '2026-09-29T04:31:00.000Z' },
    ];
    execFileMock.mockClear();
    stubGh('OPEN');
    getEntriesMock = vi.fn().mockResolvedValue(longEntries);
    tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    result = await tool.execute('v11b', { prNumber: 1095, partnerApproval: '合吧' });
    expect(JSON.stringify(result)).toContain('未在搭档历史消息中命中');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('M3 卡片回执围栏：html-card-reply data JSON 是 agent 构造载荷不可作授权源——从围栏 JSON 抠文本 → 拒；无受控来源的摘要也拒绝', async () => {
    stubGh('OPEN');
    const receiptEntries = [
      {
        id: 'ue-receipt', entryType: 'user', senderType: 'user', senderId: 'user',
        body: '已选择：合入 PR #1095\n\n```html-card-reply card="msg-9:0"\n{"choice":"merge_1095","secret":"975d2c0f8a"}\n```',
        sequenceNum: 341, createdAt: '2026-09-29T04:40:00.000Z',
      },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(receiptEntries);
    // 历史回执没有可信确认来源。
    let tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    let result = await tool.execute('v12a', { prNumber: 1095, partnerApproval: '合入 PR #1095' });
    expect(JSON.stringify(result)).toContain('未在搭档历史消息中命中');
    // 从围栏 JSON 抠（非法：agent 自构造载荷冒充授权）
    execFileMock.mockClear();
    stubGh('OPEN');
    tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    result = await tool.execute('v12b', { prNumber: 1095, partnerApproval: 'secret":"975d2c0f8a' });
    expect(JSON.stringify(result)).toContain('未在搭档历史消息中命中');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('独立文字提到回执格式仍按原话校验', async () => {
    stubGh('OPEN');
    const entries = vi.fn().mockResolvedValue([{
      id: 'independent-text', body: '1095合入，稍后继续核对 html-card-reply 格式。', entryType: 'user', senderType: 'user',
      sequenceNum: 342, createdAt: '2026-09-29T04:40:00.000Z',
    }]);
    const result = await findMergePr(makeCtx(vi.fn(), entries)).execute('standalone', { prNumber: 1095, partnerApproval: '1095合入' });
    expect(JSON.stringify(result)).toContain('已合入');
  });

  it.each([['sample/target', 1095, true], ['sample/other', 1095, false], ['sample/target', 1096, false]] as const)(
    '结构化卡片确认只对原仓库和 PR 有效：%s #%s', async (repo, prNumber, allowed) => {
      stubGh('OPEN');
      const entries = vi.fn().mockResolvedValue([{
        id: 'card-receipt', body: '1095合入', entryType: 'user', senderType: 'user',
        sequenceNum: 342, createdAt: '2026-09-29T04:40:00.000Z',
        metadata: { verifiedMergeCard: { host: 'github.com', repository: 'sample/target', number: 1095 } },
      }]);
      const result = await findMergePr(makeCtx(vi.fn(), entries)).execute('structured', { repo, prNumber, partnerApproval: '1095合入' });
      expect(JSON.stringify(result)).toContain(allowed ? '已合入' : '未在搭档历史消息中命中');
    },
  );

  it('DS2 去空白接缝否定断章：「同意 合入」抠「同意合入」跨界拼接、前邻「不」→ 拒', async () => {
    stubGh('OPEN');
    const entries = [
      { id: 'ue-ds2', entryType: 'user', senderType: 'user', senderId: 'user', body: '不同意 合入，先等等', sequenceNum: 351, createdAt: '2026-09-29T04:50:00.000Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    const result = await tool.execute('v14', { prNumber: 1095, partnerApproval: '同意合入' });
    expect(JSON.stringify(result)).toContain('未在搭档历史消息中命中');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('DS2 邻字豁免边界（+#1431 短话术闸）：抠「合入吧」不够 4 字走整条 → 拒；改引「就合入吧，1095」（含 PR 号精确授权）→ 放行', async () => {
    stubGh('OPEN');
    const entries = [
      { id: 'ue-ds2b', entryType: 'user', senderType: 'user', senderId: 'user', body: 'CI 绿了就合入吧，1095 别的先不动', sequenceNum: 352, createdAt: '2026-09-29T04:51:00.000Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    // 邻字边界保持：3 字摘录「合入吧」（前邻「就」非否定字）不够 4 字 → 整条等值不成立 → 拒
    const excerpt = await tool.execute('v15a', { prNumber: 1095, partnerApproval: '合入吧' });
    expect(JSON.stringify(excerpt)).toContain('未在搭档历史消息中命中');
    // 连续子串含 PR 号：verification 过 + 短话术闸过（实义 8 ≥ 6）→ 合入
    const result = await tool.execute('v15', { prNumber: 1095, partnerApproval: '就合入吧，1095' });
    expect(JSON.stringify(result)).toContain('已合入');
  });

  it('CS1 否定字集补「未」：「尚未同意合入」抠「同意合入」（4实义字、前邻「未」）→ 拒', async () => {
    stubGh('OPEN');
    const entries = [
      { id: 'ue-cs1', entryType: 'user', senderType: 'user', senderId: 'user', body: '尚未同意合入，再等等', sequenceNum: 361, createdAt: '2026-09-29T05:00:00.000Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    const result = await tool.execute('v16', { prNumber: 1095, partnerApproval: '同意合入' });
    expect(JSON.stringify(result)).toContain('未在搭档历史消息中命中');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });
});

describe('#1431 时间维度闸（过期原话不得授权）+ 通用短话术二次确认', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it('T1a 事故重放：原话时间早于 PR 创建 → 拒绝不 merge；#1440 起拒绝落审计（含命中锚点——过期授权重放最需证据面）', async () => {
    // 事故锚：原话 seq 443 @ 07:29:02Z 针对；创建于 08:05:02Z——原话早于 PR 存在 36 分钟
    stubGh('OPEN', '2026-10-10T08:05:02.000Z');
    const entries = [
      { id: 'ue-443', entryType: 'user', senderType: 'user', senderId: 'user', body: '合入了，你继续', sequenceNum: 443, createdAt: '2026-10-10T07:29:02.182Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const tool = findMergePr(makeCtx(linkMock, getEntriesMock));
    const result = await tool.execute('t1a', { prNumber: 1427, partnerApproval: '合入了，你继续' });
    expect(JSON.stringify(result)).toContain('过期授权');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
    expect(linkMock).toHaveBeenCalledOnce();
    const linkArg = linkMock.mock.calls[0]![0];
    expect(linkArg.content).toContain('AUTHORIZATION_REJECTED stale_or_unparseable_approval');
    expect(linkArg.content).toContain('ue-443'); // 命中锚点进审计——事后可回查「过期原话出自哪条」
  });

  it('T1b 时间合法回归锁：原话晚于 PR 创建 → 照常放行合入', async () => {
    stubGh('OPEN', '2026-09-22T02:00:00.000Z');
    const tool = findMergePr(makeCtx());
    const result = await tool.execute('t1b', { prNumber: 1095, partnerApproval: '1095合入，你更新下' });
    expect(JSON.stringify(result)).toContain('已合入');
  });

  it('T1c 边界：原话时间与 PR 创建同毫秒（非严格晚于）→ 拒绝（授权须在 PR 存在之后发出）', async () => {
    stubGh('OPEN', '2026-09-22T03:00:00.000Z');
    const tool = findMergePr(makeCtx());
    const result = await tool.execute('t1c', { prNumber: 1095, partnerApproval: '1095合入，你更新下' });
    expect(JSON.stringify(result)).toContain('过期授权');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('T1d 时间解析异常（createdAt 非法）→ fail-closed 拒绝不 merge；#1440 起拒绝落审计', async () => {
    stubGh('OPEN', '2026-09-22T02:00:00.000Z');
    const entries = [
      { id: 'ue-badtime', entryType: 'user', senderType: 'user', senderId: 'user', body: '1095合入，你更新下', sequenceNum: 451, createdAt: 'not-a-date' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const tool = findMergePr(makeCtx(linkMock, getEntriesMock));
    const result = await tool.execute('t1d', { prNumber: 1095, partnerApproval: '1095合入，你更新下' });
    expect(JSON.stringify(result)).toContain('过期授权');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
    expect(linkMock).toHaveBeenCalledOnce();
    expect(linkMock.mock.calls[0]![0].content).toContain('AUTHORIZATION_REJECTED stale_or_unparseable_approval');
  });

  it('T2a 通用短话术不含 PR 号（「合吧」）→ 拒绝并引导带 PR 号显式确认（防跨 PR 误配）', async () => {
    stubGh('OPEN');
    const wholeEntries = [
      { id: 'ue-short', entryType: 'user', senderType: 'user', senderId: 'user', body: '合吧', sequenceNum: 331, createdAt: '2026-09-22T03:10:00.000Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(wholeEntries);
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    const result = await tool.execute('t2a', { prNumber: 1095, partnerApproval: '合吧' });
    expect(JSON.stringify(result)).toContain('显式确认');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });

  it('T2b 短话术带 PR 号（「1095合」）→ 精确授权放行', async () => {
    stubGh('OPEN');
    const entries = [
      { id: 'ue-num', entryType: 'user', senderType: 'user', senderId: 'user', body: '就 1095合', sequenceNum: 341, createdAt: '2026-09-22T03:15:00.000Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    const result = await tool.execute('t2b', { prNumber: 1095, partnerApproval: '1095合' });
    expect(JSON.stringify(result)).toContain('已合入');
  });

  it('T2c 非短话术（≥6 实义字）不含 PR 号照常放行——短话术闸不误伤长授权', async () => {
    stubGh('OPEN');
    const tool = findMergePr(makeCtx());
    // 「这个可以合了，合吧」实义字 8 ≥6，不走短话术闸
    const result = await tool.execute('t2c', { prNumber: 1095, partnerApproval: '这个可以合了，合吧' });
    expect(JSON.stringify(result)).toContain('已合入');
  });

  it('T2d 数字子串不算含目标号（目标 #437 配「1437合」）→ 拒绝（防子串误认精确授权）', async () => {
    stubGh('OPEN');
    const entries = [
      { id: 'ue-sub', entryType: 'user', senderType: 'user', senderId: 'user', body: '1437合', sequenceNum: 351, createdAt: '2026-09-22T03:20:00.000Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    const result = await tool.execute('t2d', { prNumber: 437, partnerApproval: '1437合' });
    expect(JSON.stringify(result)).toContain('显式确认');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });
});

describe('F20261031mrajd（#1440）拒绝路径审计双通道', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it('R1 短话术闸拒绝也落审计：AUTHORIZATION_REJECTED vague_short_approval + 引导文案进 fact', async () => {
    stubGh('OPEN');
    const wholeEntries = [
      { id: 'ue-short2', entryType: 'user', senderType: 'user', senderId: 'user', body: '合吧', sequenceNum: 361, createdAt: '2026-09-22T03:10:00.000Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(wholeEntries);
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const logger = makeLogger();
    const tool = findMergePr(makeCtx(linkMock, getEntriesMock), logger);
    const result = await tool.execute('r1', { prNumber: 1095, partnerApproval: '合吧' });
    expect(JSON.stringify(result)).toContain('显式确认');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
    expect(linkMock).toHaveBeenCalledOnce();
    const linkArg = linkMock.mock.calls[0]![0];
    expect(linkArg.content).toContain('AUTHORIZATION_REJECTED vague_short_approval');
    expect(linkArg.content).toContain('ue-short2'); // 命中锚点：短话术原话虽命中但被闸拦，锚点留痕
    const warnCalls = logger.warn.mock.calls.map(c => String(c[0]));
    expect(warnCalls.some(m => m.includes('AUTHORIZATION_REJECTED vague_short_approval') && m.includes('audit=linked_resource'))).toBe(true);
  });

  it('R2 拒绝路径审计写失败不改变拒绝结果（non-fatal：拒绝仍是拒绝，日志兜底仍在）', async () => {
    stubGh('OPEN', '2026-10-10T08:05:02.000Z'); // 时间闸拒绝路径
    const entries = [
      { id: 'ue-443b', entryType: 'user', senderType: 'user', senderId: 'user', body: '合入了，你继续', sequenceNum: 443, createdAt: '2026-10-10T07:29:02.182Z' },
    ];
    const getEntriesMock = vi.fn().mockResolvedValue(entries);
    const linkMock = vi.fn().mockRejectedValue(new Error('db exploded')); // 审计主通道炸
    const logger = makeLogger();
    const tool = findMergePr(makeCtx(linkMock, getEntriesMock), logger);
    const result = await tool.execute('r2', { prNumber: 1427, partnerApproval: '合入了，你继续' });
    expect(JSON.stringify(result)).toContain('过期授权'); // 拒绝结果不受审计失败影响
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
    const warnCalls = logger.warn.mock.calls.map(c => String(c[0]));
    expect(warnCalls.some(m => m.includes('audit linked_resource failed (non-fatal)'))).toBe(true); // 日志兜底
    expect(warnCalls.some(m => m.includes('AUTHORIZATION_REJECTED'))).toBe(true);
  });

  it('R4（S1）被拒原话超长（800 字事故重放形态）→ 审计仍落且 content ≤500：截断标注在、REJECTED token 保前部', async () => {
    stubGh('OPEN');
    const longFabricated = '大獭推理拼接的长文本：' + '根据上下文判断搭档已同意合入此PR因为CI已绿且此前流程顺畅'.repeat(22);
    expect(longFabricated.length).toBeGreaterThan(500); // 前置：确为超长输入类
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const logger = makeLogger();
    const tool = findMergePr(makeCtx(linkMock), logger);
    const result = await tool.execute('r4', { prNumber: 1201, partnerApproval: longFabricated });
    expect(JSON.stringify(result)).toContain('未在搭档历史消息中命中');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
    expect(linkMock).toHaveBeenCalledOnce(); // 核心：审计不再静默丢失
    const linkArg = linkMock.mock.calls[0]![0];
    expect(linkArg.content.length).toBeLessThanOrEqual(500); // 过 fact 硬校验
    expect(linkArg.content.startsWith('PR #1201 合入授权拒绝（AUTHORIZATION_REJECTED approval_not_found）')).toBe(true); // 关键 token 保前部
    expect(linkArg.content).toContain('（截断，原 ');
    const warnCalls = logger.warn.mock.calls.map(c => String(c[0]));
    expect(warnCalls.some(m => m.includes('audit linked_resource failed'))).toBe(false); // 没走到 non-fatal 兜底（审计写成功）
  });

  it('R3 成功授权的审计内容不变（拒绝通道引入不污染成功路径——真锁：REJECTED token 不出现）', async () => {
    stubGh('OPEN');
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const tool = findMergePr(makeCtx(linkMock));
    await tool.execute('r3', { prNumber: 1095, partnerApproval: '1095合入，你更新下' });
    const linkArg = linkMock.mock.calls[0]![0];
    expect(linkArg.title).toBe('PR #1095 合入授权记录'); // 成功路径标题不带「拒绝」
    expect(linkArg.content).not.toContain('AUTHORIZATION_REJECTED');
  });
});

describe('merge_pr 成功后的 Matter 处置提示', () => {
  const mergeTarget = {
    host: 'github.com' as const, repository: 'chenlaicai/otter-buddy', number: 1095, sourceRef: 'speak-1',
  };
  function matter(conversationId: string, prNumber = 1095, state: Matter['state'] = 'WAITING_PARTNER'): Matter {
    return {
      id: crypto.randomUUID(), conversationId, title: '合入后待处置', originMessageId: null,
      ownerOtterId: 'otter-owner', level: 'L2', closureKind: 'fact', carrierKind: 'partner_board', carrierRef: null,
      mergeTarget: prNumber === 1095 ? mergeTarget : { ...mergeTarget, number: prNumber }, state, waitingOn: 'partner', waitingFor: '合入后确认', payload: null,
      resolution: null, resolvedBy: null, waitingSince: null, createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z', closedAt: null,
    };
  }
  function stubMergedEvidence(): void {
    execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, r?: { stdout: string; stderr: string }) => void) => {
      if (cmd === 'node' && String(args[0]).includes('check-pr-review-closure')) {
        cb(null, { stdout: '✅ 检视闭环', stderr: '' });
      } else if (cmd === 'gh' && args[1] === 'view' && args.includes('number,state,mergedAt,mergeCommit,url')) {
        cb(null, { stdout: JSON.stringify({
          number: 1095, state: 'MERGED', mergedAt: '2026-12-16T06:00:00.000Z',
          mergeCommit: { oid: 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456' },
          url: 'https://github.com/chenlaicai/otter-buddy/pull/1095',
        }), stderr: '' });
      } else if (cmd === 'gh' && args[1] === 'view' && args.includes('title')) {
        cb(null, { stdout: JSON.stringify({ title: 'chore: no feature id' }), stderr: '' });
      } else if (cmd === 'gh' && args[1] === 'view') {
        cb(null, { stdout: JSON.stringify({ state: 'OPEN', createdAt: DEFAULT_PR_CREATED_AT }), stderr: '' });
      } else if (cmd === 'gh' && args[1] === 'merge') {
        cb(null, { stdout: 'Merged PR #1095\n', stderr: '' });
      } else {
        cb(new Error(`unexpected args: ${cmd} ${args.join(' ')}`));
      }
    });
  }

  beforeEach(() => {
    execFileMock.mockReset();
  });

  it('本对话列短锚和有权者；跨对话仅列证据与原对话，提示本身零状态写', async () => {
    const db = createTestDb();
    const repo = new SqliteMatterRepository(db);
    const local = matter('conv-1');
    // 同 PR 全局唯一（单等待不变量库级索引）——跨对话夹具用已终态行（提示的跨对话分支对终态行仍生效）
    const remote = matter('conv-other', 1095, 'SUPERSEDED');
    await repo.create(local);
    await repo.create(remote);
    stubMergedEvidence();
    const tool = findMergePr(makeCtx(vi.fn().mockResolvedValue({ id: 'res-1' }), undefined, repo));
    const result = await tool.execute('matter-hint', { prNumber: 1095, partnerApproval: '1095合入，你更新下' });
    const text = result.content[0].text;
    expect(text).toContain('Matter 处置提示（只读，不自动关账）');
    expect(text).toContain(`M-${local.id.slice(0, 8)}`);
    expect(text).toContain('mergedAt=2026-12-16T06:00:00.000Z');
    expect(text).toContain('mergeCommit=a1b2c3d4e5f60718293a4b5c6d7e8f90123456');
    expect(text).toContain('原对话=conv-other');
    expect(text).not.toContain(`M-${remote.id.slice(0, 8)}`);
    expect((await repo.findById(local.id))!.state).toBe('WAITING_PARTNER');
    expect((await repo.findById(remote.id))!.state).toBe('SUPERSEDED');
    db.close();
  });

  it('无命中仍返回明确三态中的无关联提示', async () => {
    const db = createTestDb();
    const repo = new SqliteMatterRepository(db);
    stubMergedEvidence();
    const tool = findMergePr(makeCtx(vi.fn().mockResolvedValue({ id: 'res-1' }), undefined, repo));
    const result = await tool.execute('matter-empty', { prNumber: 1095, partnerApproval: '1095合入，你更新下' });
    expect(result.content[0].text).toContain('无 merge_target 命中');
    db.close();
  });

  it('授权拒绝或合入失败路径不出现成功提示', async () => {
    const db = createTestDb();
    const repo = new SqliteMatterRepository(db);
    stubGh('OPEN');
    const tool = findMergePr(makeCtx(vi.fn().mockResolvedValue({ id: 'res-1' }), undefined, repo));
    const result = await tool.execute('matter-reject', { prNumber: 1095, partnerApproval: '这是我编的授权' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain('Matter 处置提示');
    db.close();
  });
});

describe('SG2 畸形返回兜底（原 F20260929mpav 用例）', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it('SG2 畸形返回兜底：getEntries 返回非数组 → fail-closed 拒绝', async () => {
    stubGh('OPEN');
    const getEntriesMock = vi.fn().mockResolvedValue({ not: 'array' });
    const tool = findMergePr(makeCtx(vi.fn(), getEntriesMock));
    const result = await tool.execute('v13', { prNumber: 1095, partnerApproval: '1095合入，你更新下' });
    expect(JSON.stringify(result)).toContain('fail-closed');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
  });
});

describe('检视闭环闸脚本路径解析（产物布局回归）', () => {
  beforeEach(() => {
    execFileMock.mockReset();
    getRepoRootSpy.mockClear();
  });

  /** 端到端可达钉：传给 node 的脚本路径经定位器解析且真实存在。 */
  it('闭环闸脚本路径经仓库根定位器解析且真实存在', async () => {
    stubGh('OPEN', DEFAULT_PR_CREATED_AT, 'Merged PR #1095', 0);
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const tool = findMergePr(makeCtx(linkMock));
    await tool.execute('tp', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });
    const call = execFileMock.mock.calls.find(
      (c: unknown[]) => c[0] === 'node' && String((c[1] as string[])[0]).includes('check-pr-review-closure'),
    );
    expect(call, '闭环闸脚本应被调用').toBeDefined();
    const scriptPath = (call![1] as string[])[0];
    expect(getRepoRootSpy).toHaveBeenCalled();
    expect(scriptPath).toBe(resolve(getRepoRootSpy.mock.results.at(-1)!.value, 'scripts', 'check-pr-review-closure.mjs'));
    expect(existsSync(scriptPath), `脚本路径应真实存在: ${scriptPath}`).toBe(true);
  });

  /** 判别力钉（受控假根注入）：定位器返回受控根时，传给 node 的路径必须随之变为
   *  假根拼接结果——固定层数实现不调定位器，路径仍是真实根，对照必不相等即红。
   *  src 直跑布局下新旧公式输出恰好同值，不注入受控根无法区分实现。 */
  it('闭环闸脚本路径必须来自仓库根定位器（受控假根注入：固定层数实现下必红）', async () => {
    const fakeRoot = '/tmp/rvcp-fake-root-1949';
    getRepoRootSpy.mockReturnValueOnce(fakeRoot);
    stubGh('OPEN', DEFAULT_PR_CREATED_AT, 'Merged PR #1095', 0);
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-1' });
    const tool = findMergePr(makeCtx(linkMock));
    await tool.execute('td', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });
    const call = execFileMock.mock.calls.find(
      (c: unknown[]) => c[0] === 'node' && String((c[1] as string[])[0]).includes('check-pr-review-closure'),
    );
    expect(call, '闭环闸脚本应被调用').toBeDefined();
    expect((call![1] as string[])[0]).toBe(resolve(fakeRoot, 'scripts', 'check-pr-review-closure.mjs'));
  });

  it('固定层数上溯公式在 dist/src 产物布局下锚定错误（事实钉：为什么不能写死层数）', async () => {
    const { findRepoRoot, getRepoRoot } = await import('@frameworks/repo-root');
    const fakeModulePath = resolve(getRepoRoot(), 'dist', 'src', 'interface-adapters', 'agent-runtime', 'tools', 'tool-factory.js');
    const legacyResolved = resolve(dirname(fakeModulePath), '..', '..', '..', '..', 'scripts', 'check-pr-review-closure.mjs');
    expect(legacyResolved).toBe(resolve(getRepoRoot(), 'dist', 'scripts', 'check-pr-review-closure.mjs'));
    expect(existsSync(legacyResolved)).toBe(false);
    const viaProbe = findRepoRoot(dirname(fakeModulePath));
    expect(viaProbe).toBe(getRepoRoot());
    const probedScript = resolve(viaProbe!, 'scripts', 'check-pr-review-closure.mjs');
    expect(existsSync(probedScript)).toBe(true);
    expect(probedScript).not.toBe(legacyResolved);
  });
});

describe('F20261126mrprs merge_pr 跨仓解析（repo 入参 + gh 显式 --repo）', () => {
  /** 跨仓用例的搭档消息集：含 4052 授权原话（createdAt 晚于 PR 创建，过时间窗） */
  const COLINK_USER_ENTRIES = [
    { id: 'ue-c1', entryType: 'user', senderType: 'user', senderId: 'user', body: '4052合入', sequenceNum: 201, createdAt: '2026-11-26T10:00:00.000Z' },
  ];
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it('跨仓合入：repo=owner/name → gh view/merge/闭环脚本全部显式带 --repo（#2037 失败证据：旧实现不带 → 查进程 cwd 仓必 404）', async () => {
    stubGh('OPEN', '2026-11-26T09:00:00.000Z');
    const tool = findMergePr(makeCtx(vi.fn().mockResolvedValue({ id: 'res-1' }), vi.fn().mockResolvedValue(COLINK_USER_ENTRIES)));
    const result = await tool.execute('r1', { prNumber: 4052, partnerApproval: '4052合入', repo: 'colink-group/CoLink' });
    const viewCalls = execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'view');
    expect(viewCalls.length, '状态门应被调用').toBeGreaterThan(0);
    for (const c of viewCalls) expect(c[1] as string[]).toContain('--repo');
    const mergeCall = execFileMock.mock.calls.find(c => (c[1] as string[])[1] === 'merge');
    expect(mergeCall).toBeDefined();
    expect((mergeCall![1] as string[])).toContain('--repo');
    expect((mergeCall![1] as string[])).toContain('colink-group/CoLink');
    const closureCall = execFileMock.mock.calls.find(
      (c: unknown[]) => c[0] === 'node' && String((c[1] as string[])[0]).includes('check-pr-review-closure'),
    );
    expect(closureCall, '闭环闸脚本应被调用').toBeDefined();
    expect((closureCall![1] as string[])).toContain('--repo');
    expect((closureCall![1] as string[])).not.toContain('--presentation');
    expect(JSON.stringify(result)).toContain('已合入');
  });

  it('repo=整条 PR URL → 提取 owner/name 传 --repo；URL 号与 prNumber 不一致 → 拒绝', async () => {
    stubGh('OPEN', '2026-11-26T09:00:00.000Z');
    const tool = findMergePr(makeCtx(vi.fn().mockResolvedValue({ id: 'res-1' }), vi.fn().mockResolvedValue(COLINK_USER_ENTRIES)));
    const result = await tool.execute('r2', { prNumber: 4052, partnerApproval: '4052合入', repo: 'https://github.com/colink-group/CoLink/pull/4052' });
    expect(JSON.stringify(result)).not.toContain('不一致');
    const mergeCall = execFileMock.mock.calls.find(c => (c[1] as string[])[1] === 'merge');
    expect(mergeCall).toBeDefined();
    expect((mergeCall![1] as string[])).toContain('colink-group/CoLink');

    const mismatch = await tool.execute('r3', { prNumber: 1095, partnerApproval: '1095合入', repo: 'https://github.com/colink-group/CoLink/pull/4052' });
    expect(JSON.stringify(mismatch)).toContain('4052');
    expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(1); // 只剩 URL 形态那一次成功合入
  });

  it('非法 repo 格式 → 参数校验拒绝，不触发 gh', async () => {
    stubGh('OPEN');
    const tool = findMergePr(makeCtx());
    const result = await tool.execute('r4', { prNumber: 1095, partnerApproval: '1095合入', repo: 'just-a-name' });
    expect(JSON.stringify(result)).toContain('owner/name');
    expect(execFileMock.mock.calls.length).toBe(0);
  });

  it('缺省 repo → gh args 不带 --repo（回退 gh 进程 cwd 归属仓，本仓调用零变化）', async () => {
    stubGh('OPEN');
    const tool = findMergePr(makeCtx());
    await tool.execute('r5', { prNumber: 1095, partnerApproval: '1095合入' });
    const ghCalls = execFileMock.mock.calls.filter(c => c[0] === 'gh');
    expect(ghCalls.length).toBeGreaterThan(0);
    for (const c of ghCalls) expect(c[1] as string[]).not.toContain('--repo');
  });

  it('跨仓审计：linked_resources content 与 warn 日志带 repo 字段（同号 PR 跨仓不混淆）', async () => {
    stubGh('OPEN', '2026-11-26T09:00:00.000Z');
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-r6' });
    const logger = makeLogger();
    const tool = findMergePr(makeCtx(linkMock, vi.fn().mockResolvedValue(COLINK_USER_ENTRIES)), logger);
    await tool.execute('r6', { prNumber: 4052, partnerApproval: '4052合入', repo: 'colink-group/CoLink' });
    const linkArg = linkMock.mock.calls[0]![0];
    expect(linkArg.content).toContain('colink-group/CoLink');
    const warnCalls = logger.warn.mock.calls.map(c => String(c[0]));
    expect(warnCalls.some(m => m.includes('AUTHORIZATION') && m.includes('colink-group/CoLink'))).toBe(true);
  });
});

describe('F20261126mrprs delta：检视发现处置（URL 边界收紧 + 审计 title 带 repo）', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it('检视发现 3：PR 路径形态号异常 → 不静默丢号（可解析则走号核对，不可解析则显式拒绝）', async () => {
    stubGh('OPEN');
    const tool = findMergePr(makeCtx());
    // 号不可解析形态 → 结构化拒绝（防止线静默消失）
    for (const bad of ['https://github.com/o/n/pull/abc', 'https://github.com/o/n/pull//123', 'https://github.com/o/n/pulls/abc']) {
      const r = await tool.execute('d1', { prNumber: 1095, partnerApproval: '1095合入，你更新下', repo: bad });
      expect(JSON.stringify(r), `形态 ${bad} 应拒绝`).toContain('无法解析出编号');
    }
    // pulls/123（复数形态）→ 号可解析 → 走号核对拒绝（而非旧实现的静默 repo-only）
    const typoPlural = await tool.execute('d1b', { prNumber: 1095, partnerApproval: '1095合入，你更新下', repo: 'https://github.com/o/n/pulls/123' });
    expect(JSON.stringify(typoPlural)).toContain('不一致');
    expect(execFileMock.mock.calls.length).toBe(0); // 全部在参数校验层拒绝
  });

  it('检视发现 5：裸仓库主页 URL（无尾斜杠）合法 → 解析 repo-only', async () => {
    stubGh('OPEN', '2026-11-26T09:00:00.000Z');
    const tool = findMergePr(makeCtx(vi.fn().mockResolvedValue({ id: 'res-1' }), vi.fn().mockResolvedValue([
      { id: 'ue-c1', entryType: 'user', senderType: 'user', senderId: 'user', body: '4052合入', sequenceNum: 201, createdAt: '2026-11-26T10:00:00.000Z' },
    ])));
    await tool.execute('d2', { prNumber: 4052, partnerApproval: '4052合入', repo: 'https://github.com/colink-group/CoLink' });
    const mergeCall = execFileMock.mock.calls.find(c => (c[1] as string[])[1] === 'merge');
    expect(mergeCall).toBeDefined();
    expect((mergeCall![1] as string[])).toContain('colink-group/CoLink');
  });

  it('检视发现 2：审计 title 也带 repo（列表视图同号跨仓可区分）', async () => {
    stubGh('OPEN', '2026-11-26T09:00:00.000Z');
    const linkMock = vi.fn().mockResolvedValue({ id: 'res-d3' });
    const tool = findMergePr(makeCtx(linkMock, vi.fn().mockResolvedValue([
      { id: 'ue-c1', entryType: 'user', senderType: 'user', senderId: 'user', body: '4052合入', sequenceNum: 201, createdAt: '2026-11-26T10:00:00.000Z' },
    ])));
    await tool.execute('d3', { prNumber: 4052, partnerApproval: '4052合入', repo: 'colink-group/CoLink' });
    const linkArg = linkMock.mock.calls[0]![0];
    expect(linkArg.title).toContain('colink-group/CoLink');
  });
});

describe('F20261210fiddr 定稿编号日期顺延闸（merge_pr 合入点机械校验）', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  describe('checkFeatureIdDateOnMerge 纯函数（时钟可注入）', () => {
    // 固定注入时钟（非真实时钟，结果确定）：12-09 正午 Shanghai，避开午夜边界
    const NOON = new Date('2026-12-09T12:00:00+08:00');

    it('同日放行：标题编号日期 = 合入当日 → null', () => {
      expect(checkFeatureIdDateOnMerge('[F20261209abcd][ci][BugFix] 修复', NOON)).toBeNull();
    });

    it('跨日拒绝：标题编号日期（12-03）≠ 合入当日（12-09）→ 返回拒绝信息（含双方日期）', () => {
      expect(checkFeatureIdDateOnMerge('[F20261203abcd][ci][BugFix] 修复', NOON)).toEqual({
        idDate: '20261203',
        todayStr: '20261209',
      });
    });

    it('跨日已改名放行：编号已顺延到合入日 → null', () => {
      expect(checkFeatureIdDateOnMerge('[F20261209abcd][ci][BugFix] 修复', NOON)).toBeNull();
    });

    it('无 F 编号跳过：chore/dependabot 标题 → null', () => {
      expect(checkFeatureIdDateOnMerge('chore(deps): bump foo from 1.0.0 to 2.0.0', NOON)).toBeNull();
    });

    it('R 类编号跳过：研究文档标题 → null', () => {
      expect(checkFeatureIdDateOnMerge('[R20261203abcd][research] 研究', NOON)).toBeNull();
    });

    it('未来日期拒绝：编号日期（12-15）≠ 合入当日 → 拒绝', () => {
      expect(checkFeatureIdDateOnMerge('[F20261215abcd][ci][BugFix] 修复', NOON)).toEqual({
        idDate: '20261215',
        todayStr: '20261209',
      });
    });

    it('跨零点边界：Shanghai 23:59 仍算 12-09，00:01 已算 12-10（时区正确性）', () => {
      // 12-09 23:59 Shanghai = 12-09 15:59 UTC → 同一天，放行
      expect(checkFeatureIdDateOnMerge('[F20261209abcd][ci][BugFix] x', new Date('2026-12-09T15:59:00Z'))).toBeNull();
      // 12-10 00:01 Shanghai = 12-09 16:01 UTC → 已跨天，编号未顺延即拒绝
      expect(checkFeatureIdDateOnMerge('[F20261209abcd][ci][BugFix] x', new Date('2026-12-09T16:01:00Z'))).toEqual({
        idDate: '20261209',
        todayStr: '20261210',
      });
    });
  });

  describe('merge_pr 工具合入路径（经 tool.execute 走完整闸链）', () => {
    /** 返回标题可注入的 gh 编排 mock：state 查询 / title 查询 / 闭环脚本 / merge 全链。 */
    function stubGhWithTitle(title: string, state = 'OPEN') {
      execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, r?: { stdout: string; stderr: string }) => void) => {
        if (cmd === 'node' && String(args[0]).includes('check-pr-review-closure')) {
          cb(null, { stdout: '✅ 检视闭环', stderr: '' });
          return;
        }
        if (args[1] === 'view' && args.includes('title')) {
          cb(null, { stdout: JSON.stringify({ title }), stderr: '' });
          return;
        }
        if (args[1] === 'view') {
          cb(null, { stdout: JSON.stringify({ state, createdAt: '2026-09-22T02:00:00.000Z' }), stderr: '' });
          return;
        }
        if (args[1] === 'merge') {
          cb(null, { stdout: 'Merged PR #1095\n', stderr: '' });
          return;
        }
        cb(new Error(`unexpected gh args: ${args.join(' ')}`));
      });
    }

    it('跨日未顺延 → 拒绝合入，不执行 merge，回执含改名指引', async () => {
      // 用 2000-01-01 编号（恒在合入当日前）保证跨日拒绝成立，不依赖测试运行日
      stubGhWithTitle('[F20000101abcd][ci][BugFix] 跨日未改名');
      const tool = findMergePr(makeCtx());
      const result = await tool.execute('dg1', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });
      const text = JSON.stringify(result);
      expect(text).toContain('定稿编号日期闸拒绝合入');
      expect(text).toContain('20000101'); // 标题编号日期进回执
      expect(text).toContain('改名指引');
      expect(text).toContain('三处一致');
      expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
    });

    it('同日/已顺延 → 放行合入（真实当前日期动态构造避免日期炸弹）', async () => {
      const p = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
      const get = (t: string) => p.find(x => x.type === t)?.value ?? '';
      const todayId = `${get('year')}${get('month')}${get('day')}`;
      stubGhWithTitle(`[F${todayId}abcd][ci][BugFix] 同日合入`);
      const tool = findMergePr(makeCtx());
      const result = await tool.execute('dg2', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });
      expect(JSON.stringify(result)).toContain('已合入');
      expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(1);
    });

    it('无 F 编号标题（chore）→ 跳过闸，放行合入', async () => {
      stubGhWithTitle('chore(deps): bump foo');
      const tool = findMergePr(makeCtx());
      const result = await tool.execute('dg3', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });
      expect(JSON.stringify(result)).toContain('已合入');
      expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(1);
    });

    it('标题查询失败 → fail-closed 拒绝，不执行 merge', async () => {
      execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, r?: { stdout: string; stderr: string }) => void) => {
        if (cmd === 'node' && String(args[0]).includes('check-pr-review-closure')) {
          cb(null, { stdout: '✅ 检视闭环', stderr: '' });
          return;
        }
        if (args[1] === 'view' && args.includes('title')) {
          cb(new Error('Command failed: gh pr view'), { stdout: '', stderr: 'gh: pr view failed' });
          return;
        }
        if (args[1] === 'view') {
          cb(null, { stdout: JSON.stringify({ state: 'OPEN', createdAt: '2026-09-22T02:00:00.000Z' }), stderr: '' });
          return;
        }
        cb(new Error(`unexpected gh args: ${args.join(' ')}`));
      });
      const tool = findMergePr(makeCtx());
      const result = await tool.execute('dg4', { prNumber: 1095, partnerApproval: '1095合入，你更新下', strategy: 'squash' });
      expect(JSON.stringify(result)).toContain('定稿编号日期闸查询');
      expect(JSON.stringify(result)).toContain('fail-closed');
      expect(execFileMock.mock.calls.filter(c => (c[1] as string[])[1] === 'merge')).toHaveLength(0);
    });
  });
});
