import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ensureRecruitingConversation } from '@usecases/recruiting/ensure-recruiting-conversation';
import type { ConversationRepository } from '@usecases/conversation/conversation-repository';
import type { ManageConversation } from '@usecases/conversation/manage-conversation';
import type { OtterRepository } from '@usecases/otter/otter-repository';
import type { SettingsRepository } from '@usecases/settings/settings-repository';
import type { SendEntry } from '@usecases/conversation/send-entry';
import type { CreateOtter } from '@usecases/otter/create-otter';
import type { Logger } from '@usecases/ports/logger';
import type { OtterConfig, OtterConfigProvider } from '@usecases/ports/otter-config-provider';
import type { Otter } from '@entities/otter/otter';
import { createTestLogger, createCapturingLogger } from "../../helpers/logger";

/** 大獭 mock */
function mockBigOtter(): Otter {
  return {
    id: 'otter-big-001',
    name: '大獭',
    type: 'big',
    status: 'active',
    color: null,
    role: null,
    parentOtterId: null,
    createdAt: '2026-01-01T00:00:00Z',
    dissolvedAt: null,
  };
}

describe('ensureRecruitingConversation', () => {
  let convRepo: ConversationRepository;
  let otterRepo: OtterRepository;
  let createOtter: CreateOtter;
  let manageConversation: ManageConversation;
  let settings: SettingsRepository;
  let sendEntry: SendEntry;
  let logger: Logger;

  beforeEach(() => {
    convRepo = {
      getById: vi.fn(),
      create: vi.fn(async () => 'conv-123'),
      createParticipants: vi.fn(),
      getActiveParticipants: vi.fn(async () => []),
    } as unknown as ConversationRepository;

    otterRepo = {
      getById: vi.fn(async () => mockBigOtter()),
    } as unknown as OtterRepository;

    createOtter = {
      execute: vi.fn(async () => mockBigOtter()),
    } as unknown as CreateOtter;

    manageConversation = {
      pin: vi.fn(),
    } as unknown as ManageConversation;

    settings = {
      get: vi.fn(async () => null),
      update: vi.fn(),
      getAll: vi.fn(async () => ({})),
      tryInsertIfAbsent: vi.fn(async () => true),
      tryDeleteIfValueMatches: vi.fn(async () => true),
    } as unknown as SettingsRepository;

    // 批4a：welcome 切 entries
    sendEntry = {
      createSystemEntry: vi.fn(async () => ({ entry: { id: 'sys-entry-1', sequenceNum: 1 } })),
    } as unknown as SendEntry;

    logger = createTestLogger();
  });

  it('CAS 模式：对方已抢先创建，复用已有对话', async () => {
    const otter = mockBigOtter();

    // tryInsertIfAbsent 返回 false，表示锁被其他进程持有
    vi.mocked(settings.tryInsertIfAbsent).mockResolvedValueOnce(false);

    // settings.get 返回已有的对话 ID 和大獭 ID
    vi.mocked(settings.get)
      .mockResolvedValueOnce('conv-existing') // RECRUITING_CONVERSATION_KEY
      .mockResolvedValueOnce(otter.id); // RECRUITING_BIG_OTTER_ID_KEY

    // convRepo.getById 返回已存在的对话
    vi.mocked(convRepo.getById).mockResolvedValue({
      id: 'conv-existing',
      title: '💼 求职助手',
      status: 'active',
      summary: null,
      pinned: false,
      kind: "normal",
      workspaceDir: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      completedAt: null,
      archivedAt: null,
    });

    const result = await ensureRecruitingConversation({
      manageConversation,
      convRepo,
      otterRepo,
      createOtter,
      settings,
      sendEntry,
      logger,
    });

    // 应该复用已有对话，而不是创建新对话
    expect(result.conversationId).toBe('conv-existing');
    expect(result.bigOtterId).toBe(otter.id);
    expect(result.created).toBe(false);
    expect(createOtter.execute).not.toHaveBeenCalled();
    expect(manageConversation.pin).toHaveBeenCalled();
  });

  it('复用存量助理时刷新 systemPrompt，旧实例也按三类数据汇总', async () => {
    vi.mocked(settings.get)
      .mockResolvedValueOnce('conv-existing')
      .mockResolvedValueOnce('otter-big-001');
    vi.mocked(convRepo.getById).mockResolvedValue({
      id: 'conv-existing',
      title: '💼 求职助手',
      status: 'active',
      summary: null,
      pinned: false,
      kind: 'normal',
      workspaceDir: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      completedAt: null,
      archivedAt: null,
    });
    let savedPrompt = '';
    const otterConfigProvider = {
      getConfig: vi.fn(() => ({ otterType: 'big', systemPrompt: '查今日新接触记录后推算全部指标' })),
      setConfig: vi.fn((_otterId: string, config: OtterConfig) => { savedPrompt = String(config.systemPrompt); }),
    } as unknown as OtterConfigProvider;

    const result = await ensureRecruitingConversation({
      manageConversation,
      convRepo,
      otterRepo,
      createOtter,
      settings,
      sendEntry,
      logger,
      otterConfigProvider,
    });

    expect(result.created).toBe(false);
    expect(savedPrompt).toContain('面试邀请 Y');
    expect(savedPrompt).toContain('待回复 Z');
  });

  it('锁获取失败后 recheck 成功', async () => {
    const otter = mockBigOtter();

    // tryInsertIfAbsent 始终返回 false，表示锁被其他进程持有
    vi.mocked(settings.tryInsertIfAbsent).mockResolvedValue(false);

    // settings.get 返回已有的对话 ID 和大獭 ID
    vi.mocked(settings.get)
      .mockResolvedValueOnce(null) // 第一次 tryReuseExisting
      .mockResolvedValueOnce(null) // waitForLockRelease 中的 get
      .mockResolvedValueOnce('conv-existing') // recheck
      .mockResolvedValueOnce(otter.id); // recheck 中的 get

    // convRepo.getById 返回已存在的对话
    vi.mocked(convRepo.getById).mockResolvedValue({
      id: 'conv-existing',
      title: '💼 求职助手',
      status: 'active',
      summary: null,
      pinned: false,
      kind: "normal",
      workspaceDir: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      completedAt: null,
      archivedAt: null,
    });

    const result = await ensureRecruitingConversation({
      manageConversation,
      convRepo,
      otterRepo,
      createOtter,
      settings,
      sendEntry,
      logger,
    });

    // recheck 应该返回已有的对话
    expect(result.created).toBe(false);
    expect(result.bigOtterId).toBe(otter.id);
    expect(manageConversation.pin).toHaveBeenCalled();
  });

  it('新建路径：无已有对话时创建后调用 pin', async () => {
    // settings.get 返回 null（无已有对话），tryInsertIfAbsent 返回 true（拿到锁）
    vi.mocked(settings.get).mockResolvedValue(null);
    vi.mocked(settings.tryInsertIfAbsent).mockResolvedValue(true);

    const result = await ensureRecruitingConversation({
      manageConversation,
      convRepo,
      otterRepo,
      createOtter,
      settings,
      sendEntry,
      logger,
    });

    expect(result.created).toBe(true);
    expect(manageConversation.pin).toHaveBeenCalled();
    expect(sendEntry.createSystemEntry).toHaveBeenCalled();
  });

  it('pin 失败不中断 ensure：pin 抛错时主流程仍正常返回', async () => {
    const capturingLogger = createCapturingLogger();

    // pin 抛异常
    vi.mocked(manageConversation.pin).mockRejectedValue(new Error('pin failed'));
    // 复用路径
    vi.mocked(settings.get)
      .mockResolvedValueOnce('conv-existing')
      .mockResolvedValueOnce('otter-big-001');
    vi.mocked(convRepo.getById).mockResolvedValue({
      id: 'conv-existing',
      title: '💼 求职助手',
      status: 'active',
      summary: null,
      pinned: false,
      kind: "normal",
      workspaceDir: null,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      completedAt: null,
      archivedAt: null,
    });

    const result = await ensureRecruitingConversation({
      manageConversation,
      convRepo,
      otterRepo,
      createOtter,
      settings,
      sendEntry,
      logger: capturingLogger,
    });

    expect(result.conversationId).toBe('conv-existing');
    expect(result.created).toBe(false);
    expect(capturingLogger.captured.warns.length).toBeGreaterThan(0);
  });

  it('创建失败时清理 pending 值', async () => {
    // createOtter 抛异常
    vi.mocked(createOtter.execute).mockRejectedValue(new Error('Database error'));

    // settings.get 返回 pending 锁值（模拟拿到锁后的状态）
    vi.mocked(settings.get).mockResolvedValue('pending:1234567890');
    vi.mocked(settings.tryInsertIfAbsent).mockResolvedValue(true);

    await expect(ensureRecruitingConversation({
      manageConversation,
      convRepo,
      otterRepo,
      createOtter,
      settings,
      sendEntry,
      logger,
    })).rejects.toThrow('Database error');

    // 应该清理 pending 值
    expect(vi.mocked(settings.tryDeleteIfValueMatches).mock.calls.length).toBeGreaterThan(0);
  });
});
