import type { Context } from "@earendil-works/chord/context";
import type { JsonObject } from "@earendil-works/pi-durable";
import { defineTool, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ToolResponse } from "@usecases/ports/agent-tools";

export type DurableToolIdentity = Readonly<Pick<ToolExecutionApi, "taskId" | "conversationId" | "callId">>;

export type LegacyTool = {
  name: string;
  label: string;
  description: string;
  parameters: object;
  prepareArguments?: (args: unknown) => Record<string, unknown>;
  execute(toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResponse>;
  executeWithDurableIdentity?(identity: DurableToolIdentity, params: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResponse>;
};

/** Every Otter/MCP side effect is unsafe to replay. A fresh invoke is explicit. */
export function toDurableTool(tool: LegacyTool, constrainArgs?: (args: Record<string, unknown>, api: ToolExecutionApi, context: Context) => Promise<Record<string, unknown>>): ToolRegistration<any> {
  return defineTool<any>({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    replay: "unsafe",
    prepareArguments: tool.prepareArguments,
    execute: async (args, api: ToolExecutionApi, context) => {
      const finalArgs = constrainArgs ? await constrainArgs(args, api, context) : args;
      const response = await (tool.executeWithDurableIdentity
        ? tool.executeWithDurableIdentity({ taskId: api.taskId, conversationId: api.conversationId, callId: api.callId }, finalArgs, context.abortSignal)
        : tool.execute(api.callId, finalArgs, context.abortSignal));
      return {
        output: response.content,
        details: response.details as never,
        isError: response.isError ?? false,
        control: { terminate: response.terminate ?? false },
      };
    },
  });
}

export function asJsonObject(args: Record<string, unknown>): JsonObject {
  return args as JsonObject;
}
