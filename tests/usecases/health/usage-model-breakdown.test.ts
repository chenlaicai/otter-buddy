import { describe, expect, it } from "vitest";
import { buildInvokeStats } from "@usecases/health/usage-model-breakdown";

describe("buildInvokeStats token semantics", () => {
  it("只读带语义标记的新 token 均值；旧快照不混入，缺样本返回 null", () => {
    const stats = buildInvokeStats([
      { snapshot_date: "2026-12-03", metric_key: "invoke_count", metric_value: 2, metadata: JSON.stringify({ model: "k3" }) },
      { snapshot_date: "2026-12-03", metric_key: "avg_input_tokens", metric_value: 999999, metadata: JSON.stringify({ model: "k3" }) },
      { snapshot_date: "2026-12-03", metric_key: "avg_output_tokens", metric_value: 88888, metadata: JSON.stringify({ model: "k3" }) },
      { snapshot_date: "2026-12-03", metric_key: "avg_input_tokens", metric_value: 100, metadata: JSON.stringify({ model: "k3", tokenUsageSemantics: "turn_delta_v1" }) },
    ]);
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ model: "k3", invokeCount: 2, avgInputTokens: 100, avgOutputTokens: null });
  });
});
