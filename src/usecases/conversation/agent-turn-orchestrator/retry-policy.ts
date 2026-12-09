/**
 * Retry policy functions for agent invocation.
 *
 * Why: 从 agent-invoker.ts 抽取重试决策相关纯函数，降低编排文件体积。
 * retry-policy 是纯函数+配置，无状态依赖。
 */

import type { AbortUnderlyingError } from "./exit-classifier";

/** Check if guard abort reason is retryable */
export function isRetryableGuardAbort(reason: string): boolean {
  if (reason === 'degenerate_output') return false;
  if (reason === 'streaming_timeout') return true;
  if (reason === 'first_byte_timeout') return true;
  if (reason.startsWith('circuit_break:')) return true;
  // bash 安全守卫命中后给 LLM 一次自纠机会
  if (reason.startsWith('bash_safety:')) return true;
  // sleep 拦截（感知问题）同纪律——一次自纠机会：先 speak 说明理由 → 改 wait 工具
  if (reason.startsWith('bash_sleep:')) return true;
  return false;
}

/** 确证超时类 guard 原因闭集（L3 升级判定口径收窄）。
 *  circuit_break 仅 event_timeout（单次工具调用超时，circuit-breaker-helpers.ts:229）属超时；
 *  ignored_steer 等非超时 trigger（tool-call-circuit-breaker.ts:259）不进 timeout_retry_exhausted 枚举。 */
export function isTimeoutGuardReason(reason: string): boolean {
  return reason === 'first_byte_timeout'
    || reason === 'streaming_timeout'
    || reason === 'circuit_break:event_timeout';
}

/** 构造自动重试的过渡态消息。
 * 口径：只写确证内容——「超时」有计时证据；「模型」是归因不确证，统一去「模型」字样。 */
export function buildRetryFailBody(reason: string): string {
  if (reason === "streaming_timeout") return "生成过程超时";
  if (reason === "first_byte_timeout") return "生成超时（长时间无输出）";
  if (reason.startsWith("circuit_break:")) return "工具调用异常";
  if (reason === "api_error") return "底层调用错误";
  // 对话流可见文案——事实而非误导（修复前显示通用「执行异常」）
  if (reason.startsWith("bash_safety:")) return "检测到针对主进程的不允许命令，已拦截并引导海獭重新分析任务";
  // sleep 拦截的对话流文案——感知问题非安全问题，措辞向引导而非 kill 域
  if (reason.startsWith("bash_sleep:")) return "检测到长时间静默等待（sleep），已拦截并引导海獭说明理由后改用 wait 工具";
  return "执行异常";
}

/** 构建 yield 重试的系统提醒消息（speak+yield 拆分：回合必须以 yield 交棒结束） */
export function buildYieldRetryMsg(toolCallCount?: number, hasOrphanText?: boolean): string {
  const isThinkingOnly = (toolCallCount ?? 0) === 0;
  if (hasOrphanText) {
    return "[系统提醒] 你刚才输出了一段文本，但那是**只有你自己能看到的草稿**，搭档和其他海獭都看不到。请把那段内容通过 speak(body) 重新输出，还有本轮可做的步骤先做完，再按当前 yield 工具说明结束回合。";
  }
  return isThinkingOnly
    ? "[系统提醒] 你上一轮没有调用任何工具。请先执行仍可做的步骤，再用 speak 输出结果，按当前 yield 工具说明结束回合。"
    : "[系统提醒] 你上一次行动未用 yield 结束。仍可执行的步骤请继续完成，然后按当前 yield 工具说明结束；不要为了结束而指定不需要接手的人。若你调用过 yield 但被参数校验拒绝、且你确信参数填写完整，这是已知的间歇性参数在传输中丢失故障：原样重试无效，请完整重写整个 yield 调用；连续 2 次仍失败请立即 restart_otter 熔断重启，不要继续空转重试。";
}

/** no_yield 重试耗尽的失败文案（invoke 终态 failed + entry.failed 气泡）。
 *  口径：只写确证内容——截断有 lastStopReason 证据；toolCallCount>0 时区分
 * 「有工具调用但未形成有效交棒」与「未调用」（2026-12-09 实证，现场见当日特性文档：
 *  yield 被参数校验连续拒绝 8 次，终态气泡却写「未调用 yield」，排查方向被带偏）。
 *  toolCallCount 取同一 invoke 跨 attempt 累计值——末次 attempt 零调用时仍如实反映整链。 */
export function buildNoYieldFailBody(opts: { truncated: boolean; toolCallCount: number }): string {
  if (opts.truncated) {
    return "[系统] 模型输出被 token 上限截断（stopReason=length），未能完成发言——上下文可能已接近窗口上限，建议重启獭生或换更大窗口模型";
  }
  if (opts.toolCallCount > 0) {
    return `[系统] 重试后仍未形成有效交棒：本轮有 ${opts.toolCallCount} 次工具调用但 yield 未落地——若 yield 连续被参数校验拒绝而模型确信参数填写完整，属已知间歇性参数传输丢失故障，restart_otter 重启该獭可恢复`;
  }
  return "[系统] 重试后仍未调用 yield 工具";
}

/** 构建自动重试的系统提醒消息（streaming_timeout / first_byte_timeout / circuit_break / bash_safety 重试时注入） */
export function buildAutoRetryMsg(reason: string): string {
  if (reason === 'streaming_timeout') {
    return '[系统提醒] 你上一轮生成过程超时，已被系统自动重试。请从中断处继续完成你的发言，不需要重新开始。';
  }
  if (reason === 'first_byte_timeout') {
    return '[系统提醒] 你上一轮生成超时（长时间无输出），已被系统自动重试。请重新生成你的发言。';
  }
  if (reason.startsWith('circuit_break:')) {
    return '[系统提醒] 你上一轮工具调用异常，已被系统自动重试。请检查工具调用策略后继续。';
  }
  // 透传拦截原因 + 无 restart 出口口径（搭档终审：不存在海獭重启主进程的合法场景）
  // Part B：文案压缩——原因透传保留（自诊断必需），引导语从 200 字长文压为一句
  // （四要素浓缩：不允许 + 无合法场景 + worktree 正道 + 换写法；9/23 实证重试 3 次重复长文刷屏）。
  if (reason.startsWith('bash_safety:')) {
    return `[系统提醒] 你刚才的 bash 命令被安全守卫拦截：${reason.slice('bash_safety:'.length)} 该命令不允许（主进程是海獭运行环境，不存在需要重启或停止主进程的合法场景）——验证代码变更请在 worktree 起隔离实例，服务异常报告搭档。请换写法继续，不要重复原命令。`;
  }
  // sleep 拦截的 LLM 文案——透传守卫引导文案，提示 speak 先行 + wait 工具，无 kill 域样板
  if (reason.startsWith('bash_sleep:')) {
    return `[系统提醒] 你刚才的 bash 命令被等待守卫拦截：${reason.slice('bash_sleep:'.length)} 请先 speak 说明你在等什么、为什么是这个时长，然后改用 wait 工具（seconds/reason/until）。请基于以上约束继续执行，不要重复原命令。`;
  }
  return '[系统提醒] 你上一轮执行异常，已被系统自动重试。请继续完成你的发言。';
}

// ─── 重启自动恢复文案（9/13 被 误删，invoke 模型重建）───

/**
 * 恢复链续跑引导文案。invoke 模型下被中断獭已落库的
 * speak entries 追加式保留，文案由旧版「保留在本条消息中」改为「保留在对话中」。
 * 可选内嵌动作台账摘要（机器真相——succeeded 别重做/unknown
 * 先检查/interrupted 可重做），「上一步实际做没做成」从此查台账不靠回忆。
 */
export function buildRestartResumeMsg(actionLedgerSummary?: string | null, requiredMachineIds: string[] = []): string {
  const summaryBlock = actionLedgerSummary
    ? `\n${actionLedgerSummary}\n请以台账为准核对现场后继续任务：已完成（succeeded）的动作不要重做；结果不明（unknown）的先检查再决定；确认未完成（interrupted）的可安全重做。\n`
    : "";
  const machineBlock = requiredMachineIds.length > 0
    ? `\n本恢复链已有动作的原执行机：${requiredMachineIds.join("、")}。需要延续这些动作时只能使用原 machine，不得换机重放；执行工具闸会拒绝其他机器。\n`
    : "";
  return `[系统提醒] 服务重启导致你的执行中断，系统已自动恢复。${summaryBlock}${machineBlock}你之前 speak 的内容已保留在对话中，请基于已有进度继续完成发言，还有本轮可做的步骤先做完，再按当前 yield 工具说明结束回合。如果对任务上下文记忆不完整，先查阅消息历史再继续。`;
}

/** 恢复失败/跳过的用户可见提示（成功路径静默——沿用搭档 9/6 裁决）。 */
/** 恢复链 invoke 失败状态提示（failed = 可手动重试，区别于 exhausted 永久放弃） */
export function buildRestartResumeFailedInvokeMsg(): string {
  return "[系统] 恢复过程中 invoke 失败，已标记为失败，请手动重试该消息。";
}

// ─── bash 守卫二拦终态自动回发控制信号（guard bounce）───

/**
 * 单獭 guard bounce 自动回发上限（GUARD_BOUNCE_WINDOW_MS 窗口内）。
 * 超限停止自动回发，升级上报（healing high + 会话内系统消息）。
 * 拦截是反馈信号不是断头台——但反馈被无视 N 次后必须见人。
 *
 * （层1 打断）：上限 3→2——同规则第 3 次拦截不再自动回发，
 * 直接走升级（abort 终态 + 系统消息 + healing high）。升级后的 healing 事件
 * （severity high）由层3 接盘：消费任务强制 bind_issue，24h 无人处置推 alert-registry。
 * 搭档终审语义不变：「反馈被无视 N 次后必须见人」，N 从 3 收紧到 2（打断更早）。
 */
export const GUARD_BOUNCE_MAX = 2;

/**
 * bounce 计数窗口（ms）——限「同时失控的自循环」；
 * 历史拦截随窗口滑出，不永久占用额度（十分钟前的教训不该堵死现在的自纠）。
 */
export const GUARD_BOUNCE_WINDOW_MS = 10 * 60 * 1000;

/**
 * bounce 回发消息——复用 buildAutoRetryMsg 的四要素文案（被拦/为什么/正道/继续），
 * 前缀告知回发进度。口径与 终审一致：不提供任何 restart 出口。
 * sleep 拦截的 bounce 前缀按域区分文案（感知问题 vs 安全问题）。
 */
export function buildGuardBounceMsg(reason: string, attempt: number): string {
  const core = buildAutoRetryMsg(reason).slice('[系统提醒] '.length);
  const prefix = reason.startsWith('bash_sleep:')
    ? `你上一条发言因等待守卫拦截已中止，系统自动回发控制信号（第 ${attempt}/${GUARD_BOUNCE_MAX} 次）。`
    : `你上一条发言因 bash 安全守卫拦截已中止，系统自动回发控制信号（第 ${attempt}/${GUARD_BOUNCE_MAX} 次）。`;
  return `[系统提醒] ${prefix}${core}`;
}

/** bounce 时旧消息的 fail 过渡文案（一拦 auto-retry 的 buildRetryFailBody 同族，区别在自纠已失败一次）。
 * 入参化——睡眠域「长时间静默等待（自纠后仍裸 sleep）」，安全域保留原「进程」措辞。 */
export function buildGuardBounceFailBody(guardReason?: string): string {
  if (guardReason?.startsWith('bash_sleep:')) {
    return "检测到长时间静默等待（sleep，自纠重试后仍被拦），已拦截并自动回发控制信号";
  }
  return "检测到针对主进程的不允许命令（自纠重试后仍被拦），已拦截并自动回发控制信号";
}

/** bounce 超限升级的会话内用户可见通知。
 * 入参化——睡眠域引导「改用 wait 工具并说明理由」，安全域保留「进程管理」排查口径。 */
export function buildGuardBounceEscalationMsg(otterName: string, guardReason?: string): string {
  if (guardReason?.startsWith('bash_sleep:')) {
    return `[系统保护] ${otterName} 已连续 ${GUARD_BOUNCE_MAX} 次被等待守卫拦截并自动回发，仍在尝试裸 sleep——已停止自动回发并中断其发言。请人工介入：引导该獭改用 wait 工具并先 speak 说明理由，或核实守卫是否误拦。`;
  }
  return `[系统保护] ${otterName} 已连续 ${GUARD_BOUNCE_MAX} 次被 bash 守卫拦截并自动回发，仍在尝试被拦命令——已停止自动回发并中断其发言。请人工介入：排查该獭任务是否涉及进程管理，或核实守卫是否误拦。`;
}

// ─── 同规则 3 连判「疑似误拦」降级通道（獭失联半小时）───
// 同规则阈值复用 GUARD_BOUNCE_MAX（=3）——曾有独立常量 GUARD_BOUNCE_SAME_RULE_MAX
// 但未被消费形成误导，已删除；降级触发条件 = priorBounces >= GUARD_BOUNCE_MAX 且滑窗 bounce
// 全部命中同一 ruleId（orchestrator detectSameRuleBounce）。

/** 宪法高危分层（bash-guard-constitution「一、分层原则」）——命中这些层的规则时通知文案中性化。 */
const HIGH_RISK_RULE_LAYERS = new Set(["self_kill", "bypass_guard"]);

/** 高危规则（kill 族/防绕过）的「大概率误拦」预判可能诱导搭档放行真违规——文案中性化判定。 */
export function isHighRiskRuleLayer(ruleLayer?: string): boolean {
  return ruleLayer !== undefined && HIGH_RISK_RULE_LAYERS.has(ruleLayer);
}

/**
 * 疑似误拦的搭档侧通知。同规则 3 连说明命令形态稳定（獭在正确命令上反复撞墙），
 * 大概率守卫误拦面而非獭顽固违规——此时 abort 是错杀（獭失联半小时），
 * 改为请搭档人工核实/临时放行。含命令摘要 + 命中规则 + 重试次数三要素。
 * 高危规则层（self_kill/bypass_guard）不预判「大概率误拦」——
 * 改中性文案请搭档核实命令正当性，防预判诱导放行真违规；低危层（r1_gate/permission/habit）
 * 保留误拦倾向判断。
 */
export function buildGuardBounceSuspectedFpMsg(
  otterName: string,
  ruleId: string,
  commandHead: string,
  attempt: number,
  ruleLayer?: string,
): string {
  const head = `[系统保护·疑似误拦] ${otterName} 连续 ${attempt} 次被 bash 守卫拦截，命中同一规则（${ruleId}）。命令摘要：${commandHead}。`;
  if (isHighRiskRuleLayer(ruleLayer)) {
    return `${head}已暂停自动回发，请人工核实此命令是否正当：若属守卫误拦可临时放行该命令或修正守卫规则；若确属违规（该规则涉及主进程安全/防绕过）请直接指出，不要放行。`;
  }
  return `${head}该命令形态稳定反复命中同一规则，大概率是守卫误拦而非违规——已暂停自动回发，请人工核实：确认误拦可临时放行该命令，或修正守卫规则；若确属违规请直接指出。`;
}

/**
 * 降级通道给獭的会话内提示（retry message 注入下一轮 invoke context）。
 * 不再让它继续撞同一规则（abort 前它已重试 3 次同一形态），引导换写法/报告搭档。
 * 高危规则层不预判「大概率误拦」——与搭档侧通知同口径中性化。
 */
export function buildGuardBounceSuspectedFpRetryMsg(ruleId: string, ruleLayer?: string): string {
  const head = `[系统提醒] 你已连续多次被 bash 守卫拦截且命中同一规则（${ruleId}）。`;
  if (isHighRiskRuleLayer(ruleLayer)) {
    return `${head}请不要再重复相同命令形态：①尝试换一种写法（如显式 cd worktree 路径、拆分命令）；②若确认命令本身正当，speak 向搭档说明情况并请求人工核实；③不要再自动重试相同命令。`;
  }
  return `${head}系统判断大概率是守卫误拦。请不要再重复相同命令形态：①尝试换一种写法（如显式 cd worktree 路径、拆分命令）；②若确认命令本身正当，speak 向搭档说明情况并请求人工放行；③不要再自动重试相同命令。`;
}

/** 超时类重试耗尽终态的会话内用户可见提示（L3 升级上报）
 *  口径与 buildUserAbortBody 一致：只写确证事实（重试过、仍超时、可手动重试），不归因模型/网络。 */
export function buildTimeoutRetryExhaustedMsg(guardReason: string): string {
  const label = guardReason === 'first_byte_timeout'
    ? '生成超时（长时间无输出）'
    : guardReason === 'streaming_timeout'
      ? '生成过程超时'
      : '单次工具调用超时';
  return `[系统保护] ${label}，自动重试后仍未恢复，已中断发言。可手动重试该消息；若持续出现请报告搭档排查。`;
}

/** Build abort body: user abort vs guard abort */
export function buildGuardAbortBody(guardReason: string | undefined): string {
  if (guardReason === 'halt') return '[已停止] 已按编排者指令停止本轮执行，上下文保留，可改派或重启。';
  if (guardReason === 'degenerate_output') return '[系统保护] 检测到输出内容异常重复，已自动中断。';
  if (guardReason === 'streaming_timeout') return '[系统保护] 生成过程超时，已自动中断。';
  if (guardReason === 'first_byte_timeout') return '[系统保护] 生成超时（长时间无输出），已自动中断。';
  if (guardReason?.startsWith('circuit_break:')) {
    if (guardReason.includes('event_timeout')) return '[系统保护] 单次工具调用超时，已自动中断。';
    return '[系统保护] 检测到工具调用异常循环，已自动中断。';
  }
  if (guardReason?.startsWith('bash_safety:')) return '[系统保护] 检测到针对主进程的不允许命令（主进程是海獭运行环境，任何情况下不得终止），已自动中断。若需验证代码变更请在 worktree 用独立端口启动隔离实例；服务异常请报告搭档。';
  // sleep 拦截终态文案——感知问题非安全问题，引导 wait 工具 + speak 先行
  if (guardReason?.startsWith('bash_sleep:')) return '[系统保护] 检测到长时间静默等待（sleep），已自动中断。等待请用 wait 工具并先向搭档说明理由（speak 说明等什么、为什么是这个时长）。';
  return '[系统保护] 输出异常，已自动中断。';
}

/** Build user abort body with partner label.
 * 搭档拍板口径：只写确证内容——中断不一定有底层错误，可能就是主动中断；
 *  系统无法确证错误根因归类，不写「模型服务异常」这类断言，改为确证事实 + 附错误原文。 */
export function buildUserAbortBody(
  toolCallCount: number,
  partnerLabel: string,
  underlyingError?: AbortUnderlyingError,
): string {
  // 有确证的非 abort 底层错误：陈述事实 + 附原文（不断言根因）
  if (underlyingError && underlyingError.kind === 'api_error' && underlyingError.errorMessage.trim()) {
    const err = underlyingError.errorMessage.trim().slice(0, 200);
    return `[${partnerLabel}中断] 当前发言未能开始（${toolCallCount} 次工具调用），底层错误：${err}，${partnerLabel}中断了等待。`;
  }
  // guard 拦截：确证（有拦截记录）
  if (underlyingError && underlyingError.kind === 'guard_abort') {
    return `[${partnerLabel}中断] 当前发言因安全守卫拦截未能开始（${toolCallCount} 次工具调用），${partnerLabel}中断了等待。`;
  }
  // 纯主动中断（无底层错误）：简洁陈述，不暗示异常
  return `[${partnerLabel}中断] ${toolCallCount > 0 ? `经过 ${toolCallCount} 次工具调用后，` : ''}${partnerLabel}中断了当前发言。`;
}

/**
 * 熔断重启相关文案与摘要构建（纯函数）。
 * 熔断路径：orchestrator 收尾当前消息 + 上抛信号 → agent-invoker restart + 全新 invoke。
 */

/** 二次退化时当前消息的 fail 文案 */
export function buildCircuitBreakFailBody(): string {
  return "[系统] 检测到连续输出异常重复，正在熔断重启獭生";
}

/** 熔断发生时的系统消息（用户可见的自动恢复说明） */
export function buildCircuitBreakSystemMsg(): string {
  return "[系统保护] 检测到连续输出退化，已重启獭生（清空污染上下文），自动继续执行中。";
}

/** 熔断动作执行失败时的系统消息（降级：行为与现状等价，不会更糟） */
export function buildCircuitBreakFailureMsg(): string {
  return "[系统保护] 熔断重启执行失败，已中断发言，可手动重试。";
}

/** 一级熔断前情摘要（重启后作为新 session.summary 注入） */
export function buildCircuitBreakSummary(input: { originalUserMessage: string; toolNames: string[] }): string {
  const lines = [
    "[熔断重启] 上一世因连续输出退化被系统熔断，上下文已清空。",
    `当时任务：${input.originalUserMessage.slice(0, 300)}`,
    input.toolNames.length > 0
      ? `已进行到（本 turn 工具调用序列）：${input.toolNames.slice(-15).join("、")}`
      : "已进行到：本 turn 无已记录的工具调用",
    "请从中断处继续，不要重新规划。",
  ];
  return lines.join("\n");
}

/** 摘要素材查询失败时的降级短摘要 */
export function buildCircuitBreakFallbackSummary(): string {
  return "[熔断重启] 上一世因连续输出退化被系统熔断，上下文已清空。请依据对话历史继续当前任务，不要重新规划。";
}

/** 二级熔断（invoke 前预检命中）前情摘要 */
export function buildSecondaryCircuitBreakSummary(input: { lastUserMessage: string }): string {
  return [
    "[二级熔断重启] 该 otter 近期连续输出退化，系统已提前重启獭生（清空污染上下文）。",
    `当前任务：${input.lastUserMessage.slice(0, 300)}`,
    "请从中断处继续，不要重新规划。",
  ].join("\n");
}
