import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTools } from "@interface-adapters/agent-runtime/tools/tool-factory";
import type { ToolContext } from "@usecases/ports/agent-tools";
import { waitConnectorFixture, WAIT_FIXTURE_MACHINE } from "../../../helpers/wait-connector-fixture";

describe("F20261022wtpr wait 连接端真实输出边界", () => {
  it("设备工作区内的探针 stdout 超过 2KB 仍按 exit 0 判就绪，返回上下文截断", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "real-wait-probe-"));
    const connector = waitConnectorFixture(dir);
    try {
      await writeFile(path.join(dir, "probe.cjs"), 'process.stdout.write("# Fixture\\n".padEnd(5000, "x"));');
      const tool = createTools({
        client: {} as ToolContext["client"], otterId: "otter-1", otterType: "big", conversationId: "conv-1", currentMessageId: "msg-1",
        listExecutionMachines: connector.listExecutionMachines, checkWaitProbeCommand: () => undefined,
      }, undefined, undefined, connector.runner).find(candidate => candidate.name === "wait")!;
      const result = await tool.execute("real-large-output", { seconds: 5, machine: WAIT_FIXTURE_MACHINE, until: "node probe.cjs" });
      expect(result.isError).toBeUndefined();
      const text = result.content[0].text;
      expect(text).toContain("until 条件通过（第 1 次探测");
      expect(connector.outcomes).toEqual([{ status: "succeeded", result: { exitCode: 0 } }]);
      const output = text.split("苏醒检查（node）输出：")[1];
      expect(output.length).toBe(2048);
      expect(output).toContain("# Fixture");
    } finally {
      await connector.shutdown();
      await rm(dir, { force: true, recursive: true });
    }
  });
});
