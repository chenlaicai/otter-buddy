/**
 * 招聘桥接：常量定义
 *
 * settings 表 key + 任务定义集中在这里，避免散落。
 */

/** 专用对话 ID 在 settings 表的 key */
export const RECRUITING_CONVERSATION_KEY = '__recruiting_conversation_id__';

/** 专用对话 big otter ID 在 settings 表的 key */
export const RECRUITING_BIG_OTTER_ID_KEY = '__recruiting_big_otter_id__';

/** 扩展最后活动时间戳（ISO string），用于诊断"扩展是否在跑" */
export const RECRUITING_LAST_BRIDGE_EVENT_AT_KEY = '__recruiting_last_bridge_event_at__';

/** 专用对话标题 */
export const RECRUITING_CONVERSATION_TITLE = '💼 求职助手';

/** 定时摘要任务 name（唯一标识，用于幂等检测） */
export const RECRUITING_SUMMARY_TASK_NAME = 'recruiting-daily-summary';

/** 定时摘要 cron：每日 9:07（off-minute，避开 :00 减少并发） */
export const RECRUITING_SUMMARY_CRON = '7 9 * * *';

/** 定时摘要时区 */
export const RECRUITING_SUMMARY_TIMEZONE = 'Asia/Shanghai';

/**
 * 定时摘要任务 body：固定 prompt 文本，让大獭主动 search_memory。
 * 用 today 变量替换占位符（在 ensure 时计算）。
 */
export function buildRecruitingSummaryBody(todayIso: string): string {
  return `请汇总今日（${todayIso}；执行时以当前日期重算，不沿用本日期）的招聘消息，分三类取数并分别注明来源：\n1. 新增接触：用 search_memory 查 created_after=今日0点的「求职接触」fact，按公司+HR去重。\n2. 面试邀请：查当日桥接消息原文（message + created_after），统计分类为「面试邀请」的消息；不要从首次接触 fact 推算。\n3. 待回复：在当日需要搭档回复的消息中核对截至汇总是否已有搭档回复；查不到就标「未核实」，不猜成未回复。\n最后列出三类数量、对应消息来源和建议处理顺序。`;
}

/**
 * 求职助手角色 systemPrompt 路径（boot 时读取注入）。
 * 文件位于 prompts/contexts/RECRUITING_INTAKE.md（注意拼写：RECRUITING）。
 */
export const RECRUITING_SYSTEM_PROMPT_PATH = 'prompts/contexts/RECRUITING_INTAKE.md';
