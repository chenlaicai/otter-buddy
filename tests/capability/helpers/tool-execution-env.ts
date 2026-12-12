import { delimiter, dirname } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

/** Capability-test tools get runtime paths, not the model runner's environment. */
export function createCapabilityToolEnv(cwd: string, sandbox: string): NodeExecutionEnv {
  const env = new NodeExecutionEnv({ cwd });
  const exec = env.exec.bind(env);
  env.exec = (command, options, context) => exec(command, {
    ...options,
    inheritEnv: false,
    env: {
      PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
      HOME: sandbox,
      TMPDIR: sandbox,
    },
  }, context);
  return env;
}
