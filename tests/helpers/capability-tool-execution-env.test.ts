import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { ExecutionMachineRegistry } from "@usecases/execution/execution-machine-registry";
import { seedLocalExecutionMachine } from "../capability/helpers/boot";
import { createTestDb } from "./db";

it("runs commands in the capability sandbox without inheriting parent credentials", () => {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "cap-tool-env-")));
  try {
    const envModule = new URL("../capability/helpers/tool-execution-env.ts", import.meta.url).href;
    const script = `
      import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
      const { createCapabilityToolEnv } = await import(process.argv[1]);
      const sandbox = process.argv[2];
      const env = createCapabilityToolEnv(sandbox, sandbox);
      const probe = 'if (process.env.OTTER_TEST_LLM_API_KEY !== undefined || process.env.SYNTHETIC_UNRELATED_CREDENTIAL !== undefined) process.exit(17); if (process.env.HOME !== process.cwd() || process.env.TMPDIR !== process.cwd() || process.argv[1] !== "fixture-argument") process.exit(18);';
      const result = await env.exec("node -e '" + probe + "' fixture-argument", { inheritEnv: true, env: {} }, BACKGROUND_CONTEXT);
      console.log(result.ok ? result.value.exitCode : result.error.code);
    `;
    // Even a regression only inherits these synthetic values; no host env is passed to the fixture.
    const fixture = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, envModule, sandbox], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), OTTER_TEST_LLM_API_KEY: "fixture-only", SYNTHETIC_UNRELATED_CREDENTIAL: "fixture-only" },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(fixture.error).toBeUndefined();
    expect(fixture.status, fixture.stderr).toBe(0);
    expect(fixture.stdout.trim()).toBe("0");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});


it("uses the isolated environment through the capability boot registration", async () => {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "cap-tool-registry-")));
  const db = createTestDb();
  // Observe the arguments at the real registered factory's SDK boundary, without spawning.
  const exec = vi.spyOn(NodeExecutionEnv.prototype, "exec").mockResolvedValue({ ok: true, value: { exitCode: 0 } });
  try {
    const executionMachines = new ExecutionMachineRegistry();
    seedLocalExecutionMachine({ db, executionMachines }, sandbox);
    expect(db.prepare("SELECT status FROM online_sessions WHERE device_id = ?").get("cap-local")).toEqual({ status: "online" });
    const env = executionMachines.resolve("cap-local").createExecutionEnvironment?.(sandbox);
    expect(env?.cwd).toBe(sandbox);
    await env?.exec("fixture-command", { inheritEnv: true, env: { SYNTHETIC_OPTION_CREDENTIAL: "fixture-only" } }, BACKGROUND_CONTEXT);
    expect(exec).toHaveBeenCalledExactlyOnceWith("fixture-command", {
      inheritEnv: false,
      env: { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: sandbox, TMPDIR: sandbox },
    }, BACKGROUND_CONTEXT);
  } finally {
    exec.mockRestore();
    db.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
});
