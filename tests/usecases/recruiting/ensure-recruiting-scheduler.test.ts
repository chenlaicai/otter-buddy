import { describe, expect, it, vi } from 'vitest';
import type { ScheduledTask } from '@entities/scheduled-task/scheduled-task';
import { ManageScheduledTask } from '@usecases/scheduled-task/manage-scheduled-task';
import type { ScheduledTaskRepository } from '@usecases/scheduled-task/scheduled-task-repository';
import { ensureRecruitingScheduler } from '@usecases/recruiting/ensure-recruiting-scheduler';
import { buildRecruitingSummaryBody, RECRUITING_SUMMARY_TASK_NAME } from '@usecases/recruiting/constants';

function activeTask(body: string): ScheduledTask {
  const now = new Date().toISOString();
  return {
    id: 'task-recruiting',
    conversationId: 'conv-recruiting',
    name: RECRUITING_SUMMARY_TASK_NAME,
    scheduleType: 'cron',
    cron: '7 9 * * *',
    triggerAt: null,
    timezone: 'Asia/Shanghai',
    body,
    description: null,
    executorRole: '大獭',
    talkingStonePassedTo: ['otter-big'],
    senderId: 'system',
    status: 'active',
    consecutiveFailures: 0,
    lastTriggeredAt: null,
    restartBeforeInvoke: false,
    timeoutMinutes: null,
    executorType: 'agent',

    targetMachineId: null,
    functionName: undefined,
    createdAt: now,
    updatedAt: now,
  };
}

function setup(existing?: ScheduledTask) {
  const repo = {
    getByConversationId: vi.fn(async () => existing ? [existing] : []),
    getById: vi.fn(async () => existing ?? null),
    create: vi.fn(async () => {}),
    update: vi.fn(async () => {}),
  } as unknown as ScheduledTaskRepository;
  const manageScheduledTask = new ManageScheduledTask(repo);
  return { repo, manageScheduledTask };
}

describe('ensureRecruitingScheduler 三类取数与存量任务对账', () => {
  it('新建 body 分别查询新增接触、邀请原文和回复状态', async () => {
    const { repo, manageScheduledTask } = setup();
    await ensureRecruitingScheduler({
      manageScheduledTask,
      scheduledTaskRepo: repo,
      recruitingConversationId: 'conv-recruiting',
      bigOtterId: 'otter-big',
    });
    const created = vi.mocked(repo.create).mock.calls[0][0];
    expect(created.body).toContain('新增接触');
    expect(created.body).toContain('当日桥接消息原文');
    expect(created.body).toContain('不要从首次接触 fact 推算');
    expect(created.body).toContain('查不到就标「未核实」');
  });

  it('active 旧任务在启动时更新 body，不继续执行旧指令', async () => {
    const existing = activeTask('查今日新接触记录，然后整理输出');
    const { repo, manageScheduledTask } = setup(existing);
    await ensureRecruitingScheduler({
      manageScheduledTask,
      scheduledTaskRepo: repo,
      recruitingConversationId: 'conv-recruiting',
      bigOtterId: 'otter-big',
    });
    expect(repo.create).not.toHaveBeenCalled();
    const updated = vi.mocked(repo.update).mock.calls[0][0];
    expect(updated.id).toBe(existing.id);
    expect(updated.body).toContain('面试邀请');
    expect(updated.body).toContain('未核实');
  });

  it('active body 已是最新时不重复写入', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const existing = activeTask(buildRecruitingSummaryBody(today));
    const { repo, manageScheduledTask } = setup(existing);
    await ensureRecruitingScheduler({
      manageScheduledTask,
      scheduledTaskRepo: repo,
      recruitingConversationId: 'conv-recruiting',
      bigOtterId: 'otter-big',
    });
    expect(repo.update).not.toHaveBeenCalled();
  });
});
