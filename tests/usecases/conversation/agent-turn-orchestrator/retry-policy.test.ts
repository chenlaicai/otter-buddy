import { describe, it, expect } from "vitest";
import { buildYieldRetryMsg, buildNoYieldFailBody, buildAutoRetryMsg, buildRetryFailBody, isRetryableGuardAbort, isTimeoutGuardReason, buildGuardAbortBody, GUARD_BOUNCE_MAX, GUARD_BOUNCE_WINDOW_MS, buildGuardBounceMsg, buildGuardBounceFailBody, buildGuardBounceEscalationMsg, buildUserAbortBody, buildTimeoutRetryExhaustedMsg } from "@usecases/conversation/agent-turn-orchestrator/retry-policy";

describe("buildYieldRetryMsg", () => {
  it("hasOrphanText=true 时返回旁白流失专项文案", () => {
    const msg = buildYieldRetryMsg(3, true);
    expect(msg).toContain("只有你自己能看到的草稿");
    expect(msg).toContain("speak(body)");
    expect(msg).toContain("按当前 yield 工具说明结束回合");
  });

  it("hasOrphanText=false + toolCallCount=0 时返回思考型文案", () => {
    const msg = buildYieldRetryMsg(0, false);
    expect(msg).toContain("没有调用任何工具");
    expect(msg).toContain("speak");
    expect(msg).not.toContain("草稿");
  });

  it("hasOrphanText=false + toolCallCount>0 时返回遗漏 yield 文案", () => {
    const msg = buildYieldRetryMsg(5, false);
    expect(msg).toContain("yield");
    expect(msg).not.toContain("草稿");
    expect(msg).not.toContain("speak");
  });

  it("toolCallCount>0 分支附参数传输丢失识别与熔断引导（F20261209erbom）", () => {
    // 案发现场：yield 被参数校验连续拒绝（模型侧参数截断，仅 to 到达），
    // 模型看到「未用 yield 结束」只能空转重试 8-13 次。修复后文案须点破两种可能并给出熔断出口。
    const msg = buildYieldRetryMsg(5, false);
    expect(msg).toContain("参数在传输中丢失");
    expect(msg).toContain("restart_otter");
  });

  it("toolCallCount=0 分支不附传输丢失引导（无工具调用，无截断嫌疑）", () => {
    const msg = buildYieldRetryMsg(0, false);
    expect(msg).not.toContain("参数在传输中丢失");
  });

  it("hasOrphanText 优先于 toolCallCount 判定", () => {
    // 即使 toolCallCount>0，有旁白流失时也应走专项文案
    const msg = buildYieldRetryMsg(5, true);
    expect(msg).toContain("草稿");
  });

  it("未传 hasOrphanText 时走原有逻辑（兼容旧调用）", () => {
    const msg = buildYieldRetryMsg(0);
    expect(msg).toContain("没有调用任何工具");
    expect(msg).not.toContain("草稿");
  });
});

describe("buildNoYieldFailBody（F20261209erbom）", () => {
  it("stopReason=length → 截断专项文案（原有语义不变）", () => {
    const body = buildNoYieldFailBody({ truncated: true, toolCallCount: 3 });
    expect(body).toContain("token 上限截断");
    expect(body).not.toContain("参数传输丢失");
  });

  it("toolCallCount>0 → 区分「有调用但未交棒」，点名参数传输丢失故障与恢复路径", () => {
    // 现场：终态气泡「重试后仍未调用 yield 工具」误导排查方向（实际调用了 8 次都被校验拒绝）
    const body = buildNoYieldFailBody({ truncated: false, toolCallCount: 8 });
    expect(body).toContain("未形成有效交棒");
    expect(body).toContain("参数传输丢失");
    expect(body).toContain("restart_otter");
    expect(body).not.toContain("未调用 yield 工具");
  });

  it("toolCallCount=0 → 保留原文案（确证未调用）", () => {
    const body = buildNoYieldFailBody({ truncated: false, toolCallCount: 0 });
    expect(body).toContain("重试后仍未调用 yield 工具");
  });
});

describe("isRetryableGuardAbort", () => {
  it("bash_safety:* 前缀返回可重试（R2-1 delta 复核裁决）", () => {
    expect(isRetryableGuardAbort('bash_safety:kill main process PID detected')).toBe(true);
  });

  it("degenerate_output 返回不可重试", () => {
    expect(isRetryableGuardAbort('degenerate_output')).toBe(false);
  });

  it("streaming_timeout 返回可重试", () => {
    expect(isRetryableGuardAbort('streaming_timeout')).toBe(true);
  });

  it("未知 reason 返回不可重试", () => {
    expect(isRetryableGuardAbort('unknown_reason')).toBe(false);
  });
});

describe("buildGuardAbortBody", () => {
  it("#1674：halt 是不可自动重试的明确停止终态", () => {
    expect(isRetryableGuardAbort('halt')).toBe(false);
    expect(buildGuardAbortBody('halt')).toContain('已按编排者指令停止本轮执行');
    expect(buildGuardAbortBody('halt')).toContain('可改派或重启');
  });
  it("bash_safety:* 返回不允许命令中断文案（无 restart 出口）", () => {
    const msg = buildGuardAbortBody('bash_safety:kill main process');
    expect(msg).toContain('不允许命令');
    expect(msg).toContain('worktree');
    // 终审口径：不提供任何 restart 出口（含转手版）
    expect(msg).not.toContain('otter-buddy.sh restart');
    expect(msg).not.toContain('大獭');
  });
});

describe("buildAutoRetryMsg", () => {
  it("streaming_timeout 返回超时重试提醒", () => {
    const msg = buildAutoRetryMsg('streaming_timeout');
    expect(msg).toContain("超时");
    expect(msg).toContain("继续");
    expect(msg).not.toContain("yield");
  });

  it("first_byte_timeout 返回生成超时提醒（F20260913ctlv：去「模型」归因，只说确证的超时）", () => {
    const msg = buildAutoRetryMsg('first_byte_timeout');
    expect(msg).toContain("生成超时");
    expect(msg).not.toContain("模型");
    expect(msg).toContain("重新生成");
  });

  it("circuit_break:* 返回工具异常提醒", () => {
    const msg = buildAutoRetryMsg('circuit_break:event_timeout');
    expect(msg).toContain("工具调用异常");
    expect(msg).toContain("检查");
  });

  // 事故 C 回归——bash_safety 拦截后重试提示必须携带拦截原因与替代路径
  it("bash_safety:* 透传拦截原因（不再落到通用兜底文案）", () => {
    const msg = buildAutoRetryMsg('bash_safety:bash 命令包含针对主进程 PID 的终止命令');
    expect(msg).toContain("安全守卫拦截");
    expect(msg).toContain("bash 命令包含针对主进程 PID 的终止命令");
    // F20260923gld：四要素浓缩（不允许 + 无合法场景 + worktree + 换写法），长引导已压为一句
    expect(msg).toContain("该命令不允许");
    expect(msg).toContain("不存在需要重启或停止主进程的合法场景");
    expect(msg).toContain("worktree");
    expect(msg).toContain("不要重复原命令");
    // 无 restart 出口（终审口径）
    expect(msg).not.toContain("otter-buddy.sh restart");
  });

  it("未知 reason 返回通用异常提醒", () => {
    const msg = buildAutoRetryMsg('unknown_reason');
    expect(msg).toContain("异常");
    expect(msg).toContain("继续");
    // 通用文案不应泄漏 bash_safety 专项内容
    expect(msg).not.toContain("安全守卫拦截");
  });
});

describe("#731 guard bounce 文案与常量", () => {
  it("GUARD_BOUNCE_MAX 默认 2 次（#1356 层1 打断：第 3 次拦截前即升级，消灭终态后连环撞墙形态）", () => {
    expect(GUARD_BOUNCE_MAX).toBe(2);
  });

  it("GUARD_BOUNCE_WINDOW_MS 默认 10 分钟滑窗", () => {
    expect(GUARD_BOUNCE_WINDOW_MS).toBe(10 * 60 * 1000);
  });

  it("buildGuardBounceMsg：回发进度 + 透传拦截原因 + 四要素引导（无 restart 出口）", () => {
    const msg = buildGuardBounceMsg("bash_safety:测试拦截原因文案", 2);
    expect(msg).toContain("第 2/2 次");
    expect(msg).toContain("自动回发控制信号");
    expect(msg).toContain("测试拦截原因文案");
    // 复用四要素口径
    expect(msg).toContain("该命令不允许");
    expect(msg).toContain("worktree");
    expect(msg).toContain("不要重复原命令");
    // 终审口径：不提供 restart 出口
    expect(msg).not.toContain("otter-buddy.sh restart");
    expect(msg).not.toContain("请使用 restart");
  });

  it("buildGuardBounceFailBody：fail 过渡文案区分于一拦 auto-retry", () => {
    const body = buildGuardBounceFailBody();
    expect(body).toContain("自动回发控制信号");
    expect(body).toContain("仍被拦");
  });

  it("buildGuardBounceEscalationMsg：升级文案含次数 + 人工介入引导 + 误拦排查提示", () => {
    const msg = buildGuardBounceEscalationMsg("mimo");
    expect(msg).toContain("mimo");
    expect(msg).toContain("已连续 2 次");
    expect(msg).toContain("停止自动回发");
    expect(msg).toContain("请人工介入");
    expect(msg).toContain("误拦");
  });
});

describe("F20260922txes isTimeoutGuardReason（L3 升级判定闭集，检视发现 2 收窄）", () => {
  it("三个确证超时原因命中", () => {
    expect(isTimeoutGuardReason('first_byte_timeout')).toBe(true);
    expect(isTimeoutGuardReason('streaming_timeout')).toBe(true);
    expect(isTimeoutGuardReason('circuit_break:event_timeout')).toBe(true);
  });

  it("非超时 circuit_break trigger 不命中（ignored_steer/unknown 等）", () => {
    expect(isTimeoutGuardReason('circuit_break:ignored_steer')).toBe(false);
    expect(isTimeoutGuardReason('circuit_break:unknown')).toBe(false);
  });

  it("bash_safety / degenerate_output / 未知原因不命中", () => {
    expect(isTimeoutGuardReason('bash_safety:kill detected')).toBe(false);
    expect(isTimeoutGuardReason('degenerate_output')).toBe(false);
    expect(isTimeoutGuardReason('unknown_reason')).toBe(false);
  });
});

describe("F20260922txes buildTimeoutRetryExhaustedMsg（超时重试耗尽 L3 升级提示）", () => {
  it("first_byte_timeout → 生成超时（长时间无输出）口径", () => {
    const msg = buildTimeoutRetryExhaustedMsg('first_byte_timeout');
    expect(msg).toContain("生成超时（长时间无输出）");
    expect(msg).toContain("自动重试后仍未恢复");
    expect(msg).toContain("手动重试");
  });

  it("streaming_timeout → 生成过程超时口径", () => {
    const msg = buildTimeoutRetryExhaustedMsg('streaming_timeout');
    expect(msg).toContain("生成过程超时");
    expect(msg).toContain("自动重试后仍未恢复");
  });

  it("circuit_break:event_timeout → 单次工具调用超时口径（与 L2 buildGuardAbortBody 标签一致，检视发现 7）", () => {
    const msg = buildTimeoutRetryExhaustedMsg('circuit_break:event_timeout');
    expect(msg).toContain("单次工具调用超时");
    expect(msg).toContain("自动重试后仍未恢复");
  });

  it("文案只写确证事实：不归因服务波动/模型状态（F20260913ctlv 口径，检视发现 7）", () => {
    for (const reason of ['first_byte_timeout', 'streaming_timeout', 'circuit_break:event_timeout']) {
      const msg = buildTimeoutRetryExhaustedMsg(reason);
      expect(msg).not.toContain("服务波动");
      expect(msg).not.toContain("模型服务状态");
    }
  });
});

describe("buildUserAbortBody（F20260913ctlv：只写确证内容，不写根因断言）", () => {
  it("无 underlyingError（纯主动中断）→ 简洁陈述，不暗示异常", () => {
    const msg = buildUserAbortBody(5, "搭档");
    expect(msg).toBe("[搭档中断] 经过 5 次工具调用后，搭档中断了当前发言。");
  });

  it("0 次工具调用的纯主动中断 → 不提工具次数，不暗示异常", () => {
    const msg = buildUserAbortBody(0, "搭档");
    expect(msg).toBe("[搭档中断] 搭档中断了当前发言。");
    expect(msg).not.toContain("未能开始");
    expect(msg).not.toContain("异常");
  });

  it("有确证 api_error → 陈述事实 + 附错误原文，不断言根因（不写「模型服务异常/限流」）", () => {
    const msg = buildUserAbortBody(0, "chen", { kind: 'api_error', errorMessage: 'LLM API error: 429 Too Many Requests' });
    expect(msg).toContain("未能开始");
    expect(msg).toContain("底层错误：LLM API error: 429 Too Many Requests");
    expect(msg).toContain("chen中断了等待");
    // 根因断言被移除：不再出现「模型服务异常」「模型服务限流」这类无法确证的归类
    expect(msg).not.toContain("模型服务");
  });

  it("执行中（有工具调用）的 api_error → 同样附原文（不再只报工具次数）", () => {
    const msg = buildUserAbortBody(3, "chen", { kind: 'api_error', errorMessage: 'LLM API error: Connection refused' });
    expect(msg).toContain("3 次工具调用");
    expect(msg).toContain("底层错误：LLM API error: Connection refused");
  });

  it("guard_abort → 确证的守卫拦截（保留归因，有拦截记录）", () => {
    const msg = buildUserAbortBody(0, "搭档", { kind: 'guard_abort', guardReason: 'bash_safety:kill detected' });
    expect(msg).toContain("安全守卫拦截");
    expect(msg).toContain("未能开始");
    expect(msg).toContain("搭档中断了等待");
  });
});

// ─── V5：bash_sleep 前缀全链 ───

describe("bash_sleep: 分支（F20260928slan）", () => {
  it("isRetryableGuardAbort: bash_sleep:* 可重试（一次自纠机会，同 bash_safety 纪律）", () => {
    expect(isRetryableGuardAbort("bash_sleep:sleep detected")).toBe(true);
  });

  it("buildRetryFailBody: bash_sleep:* → sleep 语义文案，不含 kill 域「主进程」措辞", () => {
    const body = buildRetryFailBody("bash_sleep:sleep 30 detected");
    expect(body).toContain("长时间静默等待");
    expect(body).toContain("wait 工具");
    expect(body).not.toContain("主进程");
    expect(body).not.toContain("不允许命令");
  });

  it("buildAutoRetryMsg: bash_sleep:* → 透传守卫 reason + 引导 speak + wait，无 kill 域样板", () => {
    const msg = buildAutoRetryMsg("bash_sleep:检测到你使用了 sleep 等待（约 30 秒）");
    expect(msg).toContain("等待守卫拦截");
    expect(msg).toContain("检测到你使用了 sleep 等待（约 30 秒）");
    expect(msg).toContain("先 speak 说明你在等什么");
    expect(msg).toContain("wait 工具");
    expect(msg).not.toContain("主进程是所有海獭");
    expect(msg).not.toContain("不得终止");
  });

  it("buildGuardAbortBody: bash_sleep:* → 终态 sleep 文案，引导 wait 工具 + speak 先行", () => {
    const body = buildGuardAbortBody("bash_sleep:sleep detected");
    expect(body).toContain("长时间静默等待");
    expect(body).toContain("wait 工具");
    expect(body).toContain("speak");
    expect(body).not.toContain("主进程");
  });

  it("buildGuardBounceFailBody: bash_sleep:* → sleep 域 bounce 文案，区分 kill 域", () => {
    expect(buildGuardBounceFailBody("bash_sleep:x")).toContain("长时间静默等待");
    expect(buildGuardBounceFailBody("bash_sleep:x")).toContain("自纠重试后仍被拦");
    // kill 域保持原文案
    expect(buildGuardBounceFailBody("bash_safety:x")).toContain("主进程");
    // 无参默认保持 kill 域（向后兼容）
    expect(buildGuardBounceFailBody()).toContain("主进程");
  });

  it("buildGuardBounceEscalationMsg: bash_sleep:* → 引导 wait 工具 + speak，不再硬编码「进程管理」", () => {
    const msg = buildGuardBounceEscalationMsg("mimo", "bash_sleep:x");
    expect(msg).toContain("等待守卫拦截");
    expect(msg).toContain("wait 工具");
    expect(msg).toContain("speak");
    expect(msg).not.toContain("进程管理");
    // kill 域保持原文案
    expect(buildGuardBounceEscalationMsg("mimo", "bash_safety:x")).toContain("进程管理");
  });

  it("buildGuardBounceMsg: bash_sleep:* → 前缀「等待守卫拦截」（区别于 kill 域「bash 安全守卫拦截」）", () => {
    expect(buildGuardBounceMsg("bash_sleep:x", 2)).toContain("等待守卫拦截");
    expect(buildGuardBounceMsg("bash_safety:x", 2)).toContain("bash 安全守卫拦截");
  });
});
