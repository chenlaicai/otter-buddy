import { describe, it, expect } from "vitest";
import { matchRateLimitError, buildRateLimitSystemMsg, buildRateLimitDescription } from "@usecases/conversation/agent-turn-orchestrator/rate-limit-error";

describe("matchRateLimitError", () => {
  it("智谱 code 1310 配额耗尽（中文粒度说明 + 重置提示提取）", () => {
    const msg = "LLM API error: {" + '"code":"1310","message":"code: 1310, 本月配额已耗尽，将于 2026-09-04 20:22 重置"}';
    const m = matchRateLimitError(msg);
    expect(m).not.toBeNull();
    expect(m!.exhausted).toBe(true);
    expect(m!.resetHint).toBeTruthy(); // 中文/ISO 重置提示尽力提取
  });

  it("OpenAI usage_limit_reached 判配额耗尽", () => {
    const m = matchRateLimitError('LLM API error: 429 {"error":{"code":"usage_limit_reached","message":"Monthly usage limit reached"}}');
    expect(m!.exhausted).toBe(true);
  });

  it("insufficient_quota 判配额耗尽", () => {
    const m = matchRateLimitError("LLM API error: 429 You exceeded your current quota, please check your plan and billing details. (insufficient_quota)");
    expect(m!.exhausted).toBe(true);
  });

  it("GLM「quota exceeded」判配额耗尽", () => {
    const m = matchRateLimitError("LLM API error: 429 code: 1310, total quota exceeded");
    expect(m!.exhausted).toBe(true);
  });

  it("裸 429 / rate limit（无配额词）判瞬时限流不判耗尽", () => {
    const m = matchRateLimitError("LLM API error: 429 Too Many Requests");
    expect(m!.exhausted).toBe(false);
    const m2 = matchRateLimitError("LLM API error: Rate limit exceeded, please retry after 60s");
    expect(m2!.exhausted).toBe(false);
  });

  it("非限流 API 错误返回 null（不误报）", () => {
    expect(matchRateLimitError("LLM API error: connection reset by peer")).toBeNull();
    expect(matchRateLimitError("LLM API error: 500 Internal Server Error")).toBeNull();
    expect(matchRateLimitError("LLM API error: Context overflow recovery failed")).toBeNull();
    expect(matchRateLimitError("LLM API error: invalid api key")).toBeNull();
  });

  it("网络 503/连接类错误不含 429/limit 词返回 null", () => {
    expect(matchRateLimitError("LLM API error: service unavailable")).toBeNull();
  });

  it("SDK 重试耗尽形态（Rate limit after 4 retries）判瞬时限流", () => {
    const m = matchRateLimitError("LLM API error: Rate limit hit, max retries exceeded");
    expect(m!.exhausted).toBe(false);
  });

  it("kimi 403 周配额耗尽（实证文本）判配额耗尽", () => {
    // 实证：2026-09-18 11:50:55 .otter-buddy.log:1483，kimi 配额耗尽报 403 而非 429
    const msg =
      'LLM API error: OpenAI API error (403): {"message":"You\'ve reached your weekly (7-day) usage limit. ' +
      'Your quota will reset when the current 7-day window ends. To continue now, purchase extra usage or upgrade your plan: ' +
      'https://www.kimi.com/membership/subscription?tab=quota","type":"access_terminated_error"}';
    const m = matchRateLimitError(msg);
    expect(m).not.toBeNull();
    expect(m!.exhausted).toBe(true);
  });

  it("Codex「usage limit has been reached」判配额耗尽——2026-12-09 Codex 渠道实证文本", () => {
    // 实证：2026-12-09 15:16 检视獭（codex）首哑，invoke_end 条目 880：Codex error: The usage limit has been reached
    const msg = 'Durable turn unanswered: model_error ("Codex error: The usage limit has been reached")';
    const m = matchRateLimitError(msg);
    expect(m).not.toBeNull();
    expect(m!.exhausted).toBe(true);
  });

  it("Codex「The usage limit has been reached」裸文本（宾语在前语序）判配额耗尽", () => {
    const m = matchRateLimitError("Codex error: The usage limit has been reached");
    expect(m).not.toBeNull();
    expect(m!.exhausted).toBe(true);
  });

  it("URL 连字符形态「usage-limit-reached」不误判配额耗尽（收窄后）", () => {
    const m = matchRateLimitError("Visit https://x.com/usage-limit-reached for details");
    expect(m).toBeNull();
  });

  it("智谱 1113 余额不足（余额包耗尽）判配额耗尽——2026-12-02 GLM 渠道实证文本", () => {
    // 实证：2026-12-02 04:39 隔离獭首哑，entries 原文（此前被判瞬时限流 → 首哑信号未触发）
    const msg =
      'Durable turn unanswered: model_error ("429 {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"rate_limit_error\\",' +
      '\\"code\\":\\"1113\\",\\"message\\":\\"[1113][余额不足或无可用资源包,请充值。]\\"}}")';
    const m = matchRateLimitError(msg);
    expect(m).not.toBeNull();
    expect(m!.exhausted).toBe(true);
  });

  it("裸 1113 余额不足正文（无 429 前缀）仍判配额耗尽", () => {
    const m = matchRateLimitError("[1113][余额不足或无可用资源包,请充值。]");
    expect(m).not.toBeNull();
    expect(m!.exhausted).toBe(true);
  });

  it("无可用资源包字样判配额耗尽", () => {
    const m = matchRateLimitError('{"error":{"type":"rate_limit_error","message":"无可用资源包，请充值后重试"}}');
    expect(m).not.toBeNull();
    expect(m!.exhausted).toBe(true);
  });

  it("request_id 含 1113 片段的瞬时限流不误判配额耗尽（负向锁定）", () => {
    // 不裸匹配 1113 数字的守护：request_id / 时间戳（如 20261113…）可能含该片段
    const m = matchRateLimitError("LLM API error: 429 Too Many Requests request_id=20261113123456abc");
    expect(m).not.toBeNull();
    expect(m!.exhausted).toBe(false);
  });

  it("code 段位前缀（11130 / 1113abc）不判配额耗尽（右边界）", () => {
    for (const code of ["11130", "1113abc"]) {
      const m = matchRateLimitError(`LLM API error: 429 {"code":"${code}","message":"rate limit"}`);
      expect(m).not.toBeNull();
      expect(m!.exhausted).toBe(false);
    }
  });

  it("APIG 403 Consumer is forbidden 判配额耗尽（#2336 实证原文两种包裹形态）", () => {
    for (const msg of [
      "LLM API error: 403 Consumer is forbidden.",
      'Durable turn unanswered: model_error ("403 Consumer is forbidden.")',
    ]) {
      const m = matchRateLimitError(msg);
      expect(m).not.toBeNull();
      expect(m!.exhausted).toBe(true);
    }
  });

  it("裸 403 Forbidden（无 Consumer is forbidden 完整短语）不判配额耗尽", () => {
    expect(matchRateLimitError("LLM API error: 403 Forbidden")).toBeNull();
    expect(matchRateLimitError("LLM API error: 403 permission denied, consumer disabled")).toBeNull();
  });

  it("非配额型 403（permission denied / invalid key）不误报", () => {
    expect(matchRateLimitError('LLM API error: OpenAI API error (403): {"message":"permission denied for this resource","type":"forbidden"}')).toBeNull();
    expect(matchRateLimitError("LLM API error: OpenAI API error (403): invalid api key")).toBeNull();
  });
});

describe("buildRateLimitSystemMsg", () => {
  it("配额耗尽：含改派指引与台账指引", () => {
    const msg = buildRateLimitSystemMsg({ otterName: "检视獭", modelAlias: "glm", exhausted: true, resetHint: "将于 2026-09-04 20:22 重置" });
    expect(msg).toContain("[系统告警]");
    expect(msg).toContain("检视獭");
    expect(msg).toContain("glm");
    expect(msg).toContain("配额耗尽");
    expect(msg).not.toContain("429");
    expect(msg).toContain("改派");
    // rate_limit reference removed from system message
    expect(msg).toContain("2026-09-04 20:22");
  });

  it("瞬时限流：提示短时恢复", () => {
    const msg = buildRateLimitSystemMsg({ otterName: "小獭", modelAlias: "glm-flash", exhausted: false });
    expect(msg).toContain("[系统提示]");
    expect(msg).toContain("glm-flash");
    expect(msg).toContain("重试耗尽");
  });
});

describe("buildRateLimitDescription", () => {
  it("耗尽/瞬时文案区分", () => {
    expect(buildRateLimitDescription({ modelAlias: "glm", exhausted: true })).toContain("配额耗尽");
    expect(buildRateLimitDescription({ modelAlias: "glm", exhausted: true })).not.toContain("429");
    expect(buildRateLimitDescription({ modelAlias: "glm", exhausted: false })).toContain("瞬时限流");
  });
});
