import type { ManageScheduledTask } from "@usecases/scheduled-task/manage-scheduled-task";
import type { AgentTool, ToolContext } from "@usecases/ports/agent-tools";
import { textResponse, errorResponse, type ToolResponse } from "@usecases/ports/agent-tools";

/** 校验参数，返回错误消息或 null */
function validateScheduledTaskParams(
  params: Record<string, unknown>,
): string | null {
  const name = params.name as string | undefined;
  const body = params.body as string | undefined;
  const scheduleType = (params.scheduleType as string) ?? "cron";

  if (!name || name.trim().length === 0) return "[错误] name 不能为空";
  if (!body || body.trim().length === 0) return "[错误] body 不能为空";
  if (scheduleType !== "cron" && scheduleType !== "once") {
    return `[错误] scheduleType 必须是 'cron' 或 'once'，收到：${scheduleType}`;
  }
  return null;
}

const CREATE_TASK_PARAMETERS = {
  type: "object",
  properties: {
    name: { type: "string", description: "任务名称" },
    scheduleType: {
      type: "string",
      enum: ["cron", "once"],
      description: "调度类型：cron=周期性，once=一次性。默认 cron。",
    },
    cron: { type: "string", description: "cron 表达式（5字段），scheduleType=cron 时必填" },
    triggerAt: { type: "string", description: "一次性触发时间，ISO 8601，scheduleType=once 时必填" },
    timezone: { type: "string", description: "时区，默认 Asia/Shanghai" },
    body: { type: "string", description: "触发时发送给海獭的消息内容。写任务清单 + 判断委托（如「今日有 N 个 issue 待处理，请判断如何处理」）。不要写身份文本（如「你是小獭」），不要预设步骤——接收者自行判断处理方式。" },
    description: { type: "string", description: "任务的人类可读描述（≤500 字符），面板优先显示。一句话说明这个任务干什么，给搭档看的。推荐填写——不填则界面只能看到 body 开头，function 型任务会一片空白。" },
    restartBeforeInvoke: { type: "boolean", description: "每次触发前是否重启执行獭的 session（默认 false）。适合需要干净上下文的定期任务（如健康检查）。" },
    timeoutMinutes: { type: "integer", description: "任务级链超时配置（分钟，1-1440）。默认 15 分钟。长编排任务（如每日 issue 处理，需数小时）建议设 240。链活跃时不会误杀——超时窗口内链有新消息即续期等待，直到硬上限。" },
    targetMachineId: { type: "string", description: "目标执行机绑定（机器 id，connector-xxxxxxxx）。绑定后触发快照冻结约束，机器类工具只允许在绑定机执行；离线时闸 fail-closed 拒绝并记证据（离线/结果未确认不计连败，once 任务离线保留 error+通知）。缺省=不绑定（现状）。机器池可用 list_execution_machines 查询。" },
  },
  required: ["name", "body"],
} as const;

/** 创建成功响应拼装（含离线机显式提示，自 execute 拆出控复杂度）。 */
async function buildCreateSuccessText(
  manageScheduledTask: ManageScheduledTask,
  task: Awaited<ReturnType<ManageScheduledTask["create"]>>,
  scheduleType: string,
): Promise<ToolResponse> {
  const scheduleDesc = scheduleType === "once"
    ? `一次性，触发时间: ${task.triggerAt}`
    : `周期性，cron: ${task.cron}`;
  const timeoutDesc = task.timeoutMinutes ? `，链超时: ${task.timeoutMinutes} 分钟` : '';
  const machineDesc = task.targetMachineId ? `，绑定机: ${task.targetMachineId}` : '';
  // 离线机显式提示（创建不拒绝——触发期闸 fail-closed 裁决）
  const machineStatus = await manageScheduledTask.getTargetMachineStatus(task.targetMachineId);
  const offlineWarn = machineStatus && !machineStatus.online
    ? ` ⚠ 绑定机「${machineStatus.name}」当前离线——触发将记 target_machine_offline 证据并失败（不计连败），机器上线后下一轮正常。`
    : '';
  return textResponse(`定时任务已创建：${task.id}（${task.name}，${scheduleDesc}，时区: ${task.timezone}${timeoutDesc}${machineDesc}）${offlineWarn}`);
}

/** 创建 create_scheduled_task 工具 */
export function createCreateScheduledTaskTool(
  ctx: ToolContext,
  manageScheduledTask: ManageScheduledTask,
): AgentTool {
  return {
    name: "create_scheduled_task",
    description: "创建定时任务. When: 需要周期性或定时触发海獭执行（如每日摘要、定时提醒）. Not for: 即时通知 → 直接 speak. Output: 任务 ID + 调度信息确认. GOTCHA: scheduleType=cron 时 cron 必须是 5 字段；scheduleType=once 时 triggerAt 必须是 ISO 8601. BOUNDARY: 创建后立即生效，只能删不能暂停（所有獭均可创建）.",
    parameters: CREATE_TASK_PARAMETERS,
    execute: async (_id: string, params: Record<string, unknown>): Promise<ToolResponse> => {
      const validationError = validateScheduledTaskParams(params);
      if (validationError) return errorResponse(validationError);

      const scheduleType = (params.scheduleType as string) ?? "cron";
      try {
        const task = await manageScheduledTask.create({
          conversationId: ctx.conversationId,
          name: (params.name as string).trim(),
          scheduleType: scheduleType as 'cron' | 'once',
          cron: scheduleType === "cron" ? params.cron as string : undefined,
          triggerAt: scheduleType === "once" ? params.triggerAt as string : undefined,
          timezone: params.timezone as string | undefined,
          body: (params.body as string).trim(),
          description: params.description != null ? (params.description as string).trim() : undefined,
          restartBeforeInvoke: (params.restartBeforeInvoke as boolean) ?? false,
          timeoutMinutes: params.timeoutMinutes != null ? Number(params.timeoutMinutes) : undefined,
          executorRole: '大獭',
          talkingStonePassedTo: [],
          senderId: 'system',
          targetMachineId: (params.targetMachineId as string | undefined) ?? undefined,
        });

        return buildCreateSuccessText(manageScheduledTask, task, scheduleType);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return errorResponse(`[错误] 创建定时任务失败：${msg}`);
      }
    },
  };
}
