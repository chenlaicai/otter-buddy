import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { expect, it } from "vitest";
import { GOLDEN_DISABLED_STATUS, readGoldenPolicy } from "../../scripts/golden-gate-policy.mjs";
import { checkGoldenEvidence } from "../../scripts/check-pr-evidence.mjs";
// @ts-expect-error This script exposes CLI helpers without TypeScript declarations.
import { newGoldenReplayDeclarations } from "../../scripts/lint-intent.mjs";

const policy = new URL("../../scripts/golden-gate-policy.mjs", import.meta.url);
const evidence = new URL("../../scripts/check-pr-evidence.mjs", import.meta.url);
const withRepo = (fn: (dir: string, git: (...args: string[]) => string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "golden-policy-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: dir, encoding: "utf8" });
  try { git("init", "-q"); fn(dir, git); }
  finally { rmSync(dir, { recursive: true, force: true }); }
};

it("reads the real off policy independently of cwd, and fails clearly on invalid or missing fixtures", () => withRepo(dir => {
  expect(spawnSync(process.execPath, [policy.pathname], { cwd: dir, encoding: "utf8" }).stdout.trim()).toBe("disabled");
  const fixture = join(dir, "policy.json");
  expect(() => readGoldenPolicy(fixture)).toThrow(/policy\.json.*ENOENT/);
  for (const bad of ["{", "null", '{"enabled":"false"}', "{}"] ) {
    writeFileSync(fixture, bad);
    expect(() => readGoldenPolicy(fixture)).toThrow(/policy\.json/);
  }
  writeFileSync(fixture, '{"enabled":true}');
  expect(readGoldenPolicy(fixture)).toBe(true);
}));

it("rejects new/changed/staged replay declarations, preserves old values through rename, and refuses unknown base", () => withRepo((dir, git) => {
  const path = (name: string) => `docs/features/${name}.md`;
  mkdirSync(join(dir, "docs/features"), { recursive: true });
  const write = (name: string, type: string) => writeFileSync(join(dir, path(name)), JSON.stringify({ intent: { verify_by: { type } } }));
  const check = (...names: string[]) => newGoldenReplayDeclarations(dir, JSON.parse, names.map(path));
  write("old", "golden_replay"); write("change", "human_judge"); write("partial", "behavior_check");
  git("add", "."); git("commit", "-qm", "base");
  expect(() => check("old")).toThrow(/fetch origin\/main/);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  renameSync(join(dir, path("old")), join(dir, path("renamed"))); git("add", "-A");
  write("change", "golden_replay"); write("new", "golden_replay");
  write("partial", "golden_replay"); git("add", path("partial")); write("partial", "behavior_check");
  expect(check("renamed", "new", "change", "partial")).toEqual([path("change"), path("new"), path("partial")]);
}));

it("uses the committed policy, not a local override or a quote, and prints transitions", () => withRepo((dir, git) => {
  const section = `## Verification\n${GOLDEN_DISABLED_STATUS}\n`;
  const quoted = `## Summary\n${GOLDEN_DISABLED_STATUS}\n## Verification\n> ${GOLDEN_DISABLED_STATUS}\n`;
  const fenced = `## Verification\n\`\`\`\n${GOLDEN_DISABLED_STATUS}\n\`\`\`\n`;
  expect(checkGoldenEvidence(quoted, true, false)).toEqual([]);
  expect(checkGoldenEvidence(fenced, false, true)).not.toEqual([]);
  expect(checkGoldenEvidence(section, true, false)).not.toEqual([]);
  expect(checkGoldenEvidence(section, false, true)).toEqual([]);
  mkdirSync(join(dir, "config"));
  const config = join(dir, "config/golden-gate.json");
  const body = (text: string) => `${text}\n## Rollback\nRevert this PR.\n## 证据分层声明\n机器锚点：fixture\nagent 陈述：无\n`;
  const run = (text: string) => spawnSync(process.execPath, [evidence.pathname], { cwd: dir, env: { ...process.env, PR_BODY: body(text) }, encoding: "utf8" });
  writeFileSync(config, '{"enabled":true}'); git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(dir, "changed.js"), "export {};"); git("add", "."); git("commit", "-qm", "on");
  writeFileSync(config, '{"enabled":false}');
  expect(run(section).status).toBe(1);
  git("add", "."); git("commit", "-qm", "off");
  expect(run(quoted).status).toBe(1);
  const disabled = run(section);
  expect(disabled.status).toBe(0);
  expect(disabled.stdout).toContain("enabled → disabled");
}));


it("gates every expensive Golden CI step, while leaving ordinary jobs untouched", () => {
  const workflow = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const steps = workflow.jobs["golden-selftest"].steps;
  expect(steps.slice(0, 2).map(({ name }: {name:string}) => name)).toEqual(["Checkout repository", "Read Golden Gate repository policy"]);
  expect(steps[1]).toMatchObject({ id:"golden_policy", run:expect.stringContaining("node scripts/golden-gate-policy.mjs") });
  expect(steps.slice(2).map(({ name }: {name:string}) => name)).toEqual([
    "Setup Node.js", "Upgrade npm to match local version", "Install dependencies", "Build project",
    "Cache bge-m3 model", "Download bge-m3 if not cached", "Run golden selftest (zero LLM, exit code enforced)",
  ]);
  for (const step of steps.slice(2)) expect(step.if).toBe("steps.golden_policy.outputs.mode == 'enabled'");
  for (const name of ["check", "e2e"]) expect(JSON.stringify(workflow.jobs[name])).not.toContain("golden_policy");
});


it("writes a GitHub summary only when disabled, using the actual workflow step", () => withRepo(dir => {
  const workflow = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const command = workflow.jobs["golden-selftest"].steps.find((step: {id?:string}) => step.id === "golden_policy").run;
  mkdirSync(join(dir, "config"));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts/golden-gate-policy.mjs"), readFileSync(policy));
  const summary = join(dir, "summary");
  for (const enabled of [true, false]) {
    writeFileSync(summary, "");
    writeFileSync(join(dir, "config/golden-gate.json"), JSON.stringify({ enabled }));
    const result = spawnSync("bash", ["-e", "-c", command], { cwd: dir, encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: join(dir, "output"), GITHUB_STEP_SUMMARY: summary } });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(summary, "utf8")).toBe(enabled ? "" : `${GOLDEN_DISABLED_STATUS} (not run)\n`);
  }
}));
