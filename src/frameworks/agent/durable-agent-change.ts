import { defineExtension, type AgentChange, type ToolRegistration } from "@earendil-works/pi-durable";
import type { DurableSessionOptions } from "./durable-session-types";
import { contextHandoffExtension } from "./context-handoff-stop";

type AgentChangeInput = {
  options: DurableSessionOptions;
  codingExtension: ReturnType<typeof defineExtension>;
  otterExtension: ReturnType<typeof defineExtension>;
  toolSearchExtension?: ReturnType<typeof defineExtension>;
  codingTools: { tools?: readonly ToolRegistration[] };
  customTools: ToolRegistration[];
  extraTools: ToolRegistration[];
};

export function buildAgentChange(input: AgentChangeInput): AgentChange {
  const { options, codingExtension, otterExtension, toolSearchExtension, codingTools, customTools, extraTools } = input;
  const searchTools = toolSearchExtension?.tools ?? [];
  return {
    model: { provider: options.model.provider, modelId: options.model.id },
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel as never } : {}),
    extensions: options.room
      ? [codingExtension, otterExtension, contextHandoffExtension, ...(toolSearchExtension ? [toolSearchExtension] : []), ...(options.mcp ? [defineExtension({ name: `mcp-native:${options.otterId}`, tools: extraTools })] : [])]
      : { add: [codingExtension, otterExtension, contextHandoffExtension, ...(toolSearchExtension ? [toolSearchExtension] : []), ...(options.mcp ? [defineExtension({ name: "mcp-native", tools: extraTools })] : [])] },
    tools: [
      ...(codingTools.tools ?? []).filter(tool => options.tools.codingTools.includes(tool.name)),
      ...customTools.filter(tool => options.tools.toolExposure?.[tool.name] !== "deferred"),
      ...searchTools,
      ...extraTools.filter(tool => !tool.deferred),
    ],
    modelTools: { add: [...customTools, ...searchTools, ...extraTools] },
    cwd: options.cwd,
  };
}
