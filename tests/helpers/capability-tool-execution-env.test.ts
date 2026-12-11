import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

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
