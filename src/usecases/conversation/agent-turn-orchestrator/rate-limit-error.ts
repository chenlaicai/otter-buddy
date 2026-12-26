/**
 * 模型限流 429 / 配额耗尽识别与告警文案。
 *
 * 现状（问题）：LLM api_error 终态只走 failTerminal——无 healing 落账、无通知，
 * 配额对编排层完全黑盒（检视席空转 3 小时无告警实证，见 ）。
 *
 * 本模块把「模型客户端上抛的错误消息」翻译成编排层可落账的结构化事实：
 * - 是否配额耗尽（终态限流：SDK 已判定不可重试，退避无意义，需告警改派）
 * - 是否瞬时限流（SDK 内置重试耗尽后上抛，短窗后可恢复）
 * - 重置时间提示（尽力提取）
 *
 * 识别策略：正则匹配错误消息文本。数据源是 pi-ai formatProviderError 格式化 +
 * checkSessionError 加 `LLM API error:` 前缀后的字符串（终端形态，跨 provider 统一）。
 *
 * 重置时间的边界：pi-ai 的 openai-completions 路径（GLM 走这条）不透传
 * Retry-After 响应头，Reset-After 元数据拿不到——重置提示从错误正文尽力提取
 * （智谱 code 1310 响应体常含「每日/每周/每月」粒度说明），提取不到则落
 * 观察时间戳（原文：没有则记观察时间戳）。宁可保守缺省，不误报。
 */

/** 配额耗尽（终态限流）：SDK isTerminalRateLimitError 同族信号 + 智谱中文文案 */
const QUOTA_EXHAUSTED_PATTERNS: readonly RegExp[] = [
  /usage_limit_reached/i, // OpenAI Responses code 1310 族（同任务简报实证）
  /usage_not_included/i,
  /insufficient_quota/i, // OpenAI
  /quota[^\n]{0,20}(exceeded|exhaust)/i, // GLM code 1310「quota exceeded」
  /配额[^\n]{0,8}(耗尽|用尽|超限)/, // 智谱中文文案
  /(insufficient[^\n]{0,10}balance|balance[^\n]{0,10}insufficient)/i, // 余额不足（智谱 arrearage 族，英文文案形态）
  /余额不足/, // 智谱 1113 中文文案「余额不足或无可用资源包,请充值」（2026-12-02 GLM 渠道实证：
  //   旧表只有英文 insufficient balance，中文正文被判瞬时限流 → 首哑 _firstDumb 未挂 → 大獭未唤醒）
  /(无可用资源包|可用资源包[^\n]{0,6}(耗尽|用完))/, // 同上族中文变体：资源包耗尽
  /\[1113\]/, // 智谱余额包耗尽 error code 1113 文案前缀「[1113][...]」（不裸匹配数字：request_id 里可能含 1113 片段）
  /"code"\s*:\s*"?1113"?(?![0-9a-zA-Z])/i, // 同 code 走 JSON 字段形态（右边界防 11130 / 1113abc 段位误命中）
  /arrearage/i,
  /(使用|用量)[^\n]{0,6}上限/, // 智谱「使用上限」文案
  /(每周|每月)[^\n]{0,12}(上限|限额|重置)/, // 智谱每周/每月上限文案
  /Consumer is forbidden/i, // APIG 403 配额/token 耗尽文案（完整短语匹配，不裸匹配 403 以免误伤接口权限错误）
  /access_terminated_error/i, // kimi 403 配额型终态 type——周配额耗尽报 403 而非 429（实证 .otter-buddy.log 2026-09-18，首哑因此未触发）
  /(reached|hit|exceeded)[^\n]{0,40}usage[ _-]?limit/i, // kimi "You've reached your weekly (7-day) usage limit"（动词在前语序）
  /usage[ _]?limit[^\n]{0,40}(reached|hit|exceeded)/i, // Codex "The usage limit has been reached"（宾语在前语序，双向补洞；不含连字符，避免 URL usage-limit 形态误命中）
];

/** 瞬时限流：SDK 重试耗尽后上抛（含裸 429 status 码） */
const TRANSIENT_RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /\b429\b/,
  /\brate[ _-]?limit/i,
];

/** 重置时间提示（尽力提取，非硬保证） */
const RESET_HINT_PATTERNS: readonly RegExp[] = [
  /(每日|每周|每月|今日)[^，。\n]{0,16}(重置|恢复|更新)/, // 智谱 code 1310 中文粒度说明
  /(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?)[^，。\n]{0,8}(重置|恢复)/, // ISO 时间戳 + 重置词
  /reset[^，。\n]{0,16}(time|at)[^\n]{0,24}/i, // 英文 reset time
];

/** rate_limit 识别结果 */
export interface RateLimitMatch {
  /** true=配额耗尽（终态，重试无意义；按搭档边界拍板：severity:low + 落地即 resolved + 不入 C3 告警）；false=瞬时限流（SDK 重试耗尽，severity:medium，保持 open） */
  exhausted: boolean;
  /** 重置时间提示（尽力提取；undefined=错误正文未携带，落观察时间戳） */
  resetHint?: string;
}

/** 识别错误消息是否为限流类；非限流返回 null */
export function matchRateLimitError(errorMessage: string): RateLimitMatch | null {
  const exhausted = QUOTA_EXHAUSTED_PATTERNS.some(p => p.test(errorMessage));
  const transient = exhausted || TRANSIENT_RATE_LIMIT_PATTERNS.some(p => p.test(errorMessage));
  if (!exhausted && !transient) return null;
  const resetHint = RESET_HINT_PATTERNS
    .map(p => errorMessage.match(p)?.[0]?.trim())
    .find(hint => !!hint);
  return { exhausted, resetHint };
}

/** 告警系统消息文案（会话内可见：搭档 + 在场獭）
 * 告警文案分态——transient/exhausted 两套 */
export function buildRateLimitSystemMsg(p: {
  otterName: string;
  modelAlias: string;
  exhausted: boolean;
  resetHint?: string;
}): string {
  const reset = p.resetHint ? `（${p.resetHint}）` : '';
  if (p.exhausted) {
    return `[系统告警] ${p.otterName} 的模型 ${p.modelAlias} 配额耗尽（配额终态），本轮发言已终止${reset}。` +
      `该模型在配额恢复前无法执行任务——可改派其他模型的獭，或恢复配额（充值/重置）后手动重试。`;
  }
  return `[系统提示] ${p.otterName} 的模型 ${p.modelAlias} 瞬时限流（SDK 重试耗尽），本轮发言已终止${reset}。` +
    `短时后可重试，或改派其他模型的獭。`;
}

/** healing 事件 description 文案（台账可 grep） */
export function buildRateLimitDescription(p: { modelAlias: string; exhausted: boolean }): string {
  return p.exhausted
    ? `模型 ${p.modelAlias} 配额耗尽（配额终态）：SDK 判定不可重试，退避无意义`
    : `模型 ${p.modelAlias} 瞬时限流（429）：SDK 内置重试耗尽后上抛`;
}
