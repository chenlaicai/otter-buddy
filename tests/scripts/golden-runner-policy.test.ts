import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, it, expect, vi } from "vitest";
import { registerGoldenScenarios, runSelftest, type GoldenModule } from "../capability/golden/golden.runner";

const offline = vi.hoisted(() => ({
  file: undefined as string | undefined,
  boot: 0, acquire: 0, release: 0, cleanup: 0, send: 0,
  samples: [] as string[],
}));
vi.mock("../../scripts/golden-gate-policy.mjs", async (load) => {
  const actual = await load<typeof import("../../scripts/golden-gate-policy.mjs")>();
  return { ...actual, readGoldenPolicy: () => actual.readGoldenPolicy(offline.file) };
});
vi.mock("../capability/helpers/boot", () => ({ bootCapabilityApp: async () => {
  offline.boot++;
  return { llmAvailable: false, skipReason: "synthetic offline fixture", cleanup: () => { offline.cleanup++; } };
} }));
vi.mock("../helpers/sleep-assertion", () => ({ acquireSleepAssertion: () => {
  offline.acquire++;
  return { release: () => { offline.release++; } };
} }));
vi.mock("../capability/helpers/assert-behavior", () => ({ sendUserMessage: () => {
  offline.send++;
  throw new Error("offline fixture must never sample a model");
} }));

const dir = mkdtempSync(join(tmpdir(), "golden-runner-policy-"));
const result = join(dir, "result.jsonl");
vi.stubEnv("GOLDEN_RESULTS_PATH", result);
afterAll(() => {
  try {
    expect(offline.release, "release").toBe(1);
    expect(offline.cleanup, "cleanup").toBe(1);
  } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
});

const check = async ({ convId }: { convId: string }) => {
  offline.samples.push(convId);
  return { ok: convId === "fixture-good", detail: convId };
};
const scenario: GoldenModule = {
  golden: { id: "policy-fixture", source: { type: "trace", ref: "synthetic" }, originTest: "synthetic", input: "offline", sampling: { n: 1, minSuccess: 1 }, modelTag: "fixture", manualReview: false },
  assert: check,
  selftest: { good: { convId: "fixture-good", messages: [], expectedOk: true }, bad: { convId: "fixture-bad", messages: [], expectedOk: false } },
};

describe("repository Golden execution switch", () => {
  registerGoldenScenarios([scenario]); // actual committed default, no fake credential
  it("off never calls boot, wake assertion, sample or append", () => {
    expect(offline.boot).toBe(0);
    expect(offline.acquire).toBe(0);
    expect(offline.send).toBe(0);
    expect(offline.samples).toEqual([]);
    expect(existsSync(result)).toBe(false);
  });

  offline.file = join(dir, "invalid.json");
  writeFileSync(offline.file, '{"enabled":"true"}');
  try {
    registerGoldenScenarios([scenario]);
    throw new Error("invalid config did not fail");
  } catch (error) { expect(String(error)).toMatch(/invalid\.json.*boolean/); }

  it("selftest rejects an assertion that accepts even the bad synthetic sample", async () => {
    const fixture = { ...scenario, assert: async () => ({ ok: true, detail: "deliberately permissive" }) };
    const ctx = {} as Parameters<typeof runSelftest>[0];
    await expect(runSelftest(ctx, fixture)).resolves.toMatchObject({ passed: false });
  });

  offline.file = join(dir, "enabled.json");
  writeFileSync(offline.file, '{"enabled":true}');
  registerGoldenScenarios([scenario]);
  it("on reuses setup, real good/bad selftest, append and cleanup without a model", () => {
    expect(offline.boot, "boot").toBe(1);
    expect(offline.acquire, "acquire").toBe(1);
    expect(offline.samples).toEqual(["fixture-good", "fixture-bad"]);
    expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ selftest: true, passed: true, good_ok: true, bad_ok: false });
    expect(offline.send).toBe(0);
  });
});
