import { readFileSync } from "node:fs";
import { URL, fileURLToPath, pathToFileURL } from "node:url";

export const GOLDEN_POLICY_PATH = "config/golden-gate.json";
export const GOLDEN_DISABLED_STATUS = "Golden Gate: disabled by repository policy";
const policyFile = fileURLToPath(new URL(`../${GOLDEN_POLICY_PATH}`, import.meta.url));

export function parseGoldenPolicy(text, source) {
  try {
    const value = JSON.parse(text);
    if (!value || typeof value.enabled !== "boolean") throw new Error("expected a boolean enabled field");
    return value.enabled;
  } catch (error) {
    throw new Error(`[golden-policy] ${source}: ${error.message}`, { cause: error });
  }
}

export function readGoldenPolicy(file = policyFile) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`[golden-policy] ${file}: ${error.message}`, { cause: error });
  }
  return parseGoldenPolicy(text, file);
}

export function goldenMode(enabled) {
  return enabled ? "enabled" : "disabled";
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(goldenMode(readGoldenPolicy())); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
