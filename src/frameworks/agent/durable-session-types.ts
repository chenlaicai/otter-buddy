import type { Context } from "@earendil-works/chord/context";
import type { AgentChange, HarnessOptions, ToolHooks, ToolRegistration } from "@earendil-works/pi-durable";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import type { ExecutionMachinePoolSnapshot, ExecutionMachineResolver } from "@usecases/ports/execution-machine";
import type { RoomRecoveryAdmission } from "@usecases/ports/yield-routing";
import type { Logger } from "@usecases/ports/logger";
import type { InvokeRegister } from "./tool-builder";
import type { toDurableTool } from "./durable-tool-registry";
import type { HandoffWriteFence } from "./handoff-write-fence";
import type { RoomSessionAttachment } from "./room-runtime";

export interface DurablePromptOptions {
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  beforeSubmit?: () => void;
  observeRoomUserAttempt?: boolean;
  teamSourceId?: string;
  roomRecovery?: RoomRecoveryAdmission;
  ordinaryRoomDispatch?: boolean;
  ownsRoomFailureSettlement?: () => boolean;
  /** 发出獭决定的忙碌时投递方式（yield 参数逐层透传）：interrupt=steer 打断，缺省=followUp 排队。
   *  仅作用于 room 正式认领的原子 admit；忙闲判定由 SDK 原子语义接管，宿主不预检。 */
  roomYieldMode?: "interrupt";
}
export type DurableSessionState = "running" | "idle" | "failed" | "closed";

export interface DurableToolBundle {
  customTools: Parameters<typeof toDurableTool>[0][];
  codingTools: string[];
  readOnly?: boolean;
  toolExposure?: Record<string, "direct" | "deferred">;
}

export interface DurableSessionOptions {
  handoffWriteFence?: HandoffWriteFence;
  otterId: string;
  file: string;
  models: Models;
  model: Model<Api>;
  thinkingLevel?: string;
  cwd: string;
  executionMachines: ExecutionMachineResolver;
  tools: DurableToolBundle;
  logger: Logger;
  register: InvokeRegister;
  invokeId?: string;
  context: Context;
  mcp?: { registrations(signal?: AbortSignal): Promise<ToolRegistration[]>; instructions(): string; close(): Promise<void> };
  haltRegistry?: { takeForBlock(otterId: string): any[]; isHalted(otterId: string): boolean };
  haltSignal?: { addHook(otterId: string, hook: () => void): void };
  onHaltFirstBlock?: (directive: unknown) => void;
  /** Host hook seam for tool-result boundary tests and observability. */
  afterTool?: ToolHooks["afterTool"];
  /** 执行机池快照回调（机器必选参数的 fail-closed 校验清单源；缺省时 gate 降级文案）。 */
  machinePool?: () => Promise<ExecutionMachinePoolSnapshot>;
  room?: {
    attach(input: {
      harness: Pick<HarnessOptions, "registry" | "env" | "settings">;
      agent: AgentChange;
      context: Context;
    }): Promise<RoomSessionAttachment>;
  };
  /** Stable assignment issued by the committed room yield for this invoke. */
  roomAssignmentKey?: string;
}
