import type { ManageScheduledTask } from '@usecases/scheduled-task/manage-scheduled-task';
import type { ScheduledTaskRepository } from '@usecases/scheduled-task/scheduled-task-repository';
import {
  RECRUITING_SUMMARY_TASK_NAME,
  RECRUITING_SUMMARY_CRON,
  RECRUITING_SUMMARY_TIMEZONE,
  buildRecruitingSummaryBody,
} from './constants';

/**
 * boot 时幂等创建每日摘要 scheduled task。
 *
 * 参考 的 ensureHealingScheduler：检查同名 active 任务存在则跳过，
 * 否则创建。body 用固定 prompt 文本（不是 [self-healing-analysis] 拦截标记），
 * 因为大獭 prompt 已能驱动它主动 search_memory（spike 5 实测）。
 */
export async function ensureRecruitingScheduler(deps: {
  manageScheduledTask: ManageScheduledTask;
  scheduledTaskRepo: ScheduledTaskRepository;
  recruitingConversationId: string;
  bigOtterId: string;
}): Promise<void> {
  const tasks = await deps.scheduledTaskRepo.getByConversationId(deps.recruitingConversationId);
  const existing = tasks.find(t => t.name === RECRUITING_SUMMARY_TASK_NAME);
  const todayIso = new Date().toISOString().slice(0, 10);
  const body = buildRecruitingSummaryBody(todayIso);
  if (existing && existing.status === 'active') {
    // 启动对账必须更新存量 body，否则新 prompt 只服务新建任务，旧任务仍从首次接触推算邀请和待回复。
    if (existing.body !== body) await deps.manageScheduledTask.update(existing.id, { body });
    return;
  }

  await deps.manageScheduledTask.create({
    conversationId: deps.recruitingConversationId,
    name: RECRUITING_SUMMARY_TASK_NAME,
    cron: RECRUITING_SUMMARY_CRON,
    timezone: RECRUITING_SUMMARY_TIMEZONE,
    body,
    executorRole: '大獭',
    talkingStonePassedTo: [deps.bigOtterId],
    senderId: 'system',
  });
}
