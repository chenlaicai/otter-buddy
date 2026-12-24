import fs from "node:fs";
import path from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { McpClient, StdioTransport, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type { Logger } from "@usecases/ports/logger";
import type { McpServerConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";
import { McpOAuthConnection, isTrustedLocalPixso, oauthIdentity } from "./mcp-oauth-http";
import { checkMcpDeadline, McpOAuthError, type McpDeadline, type McpOAuthIdentity } from "./mcp-oauth-store";

/** Public MCP configuration accepted by the native durable bridge. */
export function readMcpEntries(raw: unknown): McpServerEntry[] {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const servers = value.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  return Object.entries(servers).map(([name, config]) => ({ name, config: config as McpServerConfig, source: "mcp.json" }));
}

const OPTIONAL_MCP_BUDGET_MS = 3000;
interface OptionalMcp { identity: McpOAuthIdentity; credentialDir?: string }

class Connection {
  private client?: McpClient;
  private openingClient?: McpClient;
  private connecting?: Promise<McpClient>;
  private oauth?: McpOAuthConnection;
  private closed = false;
  tools: Awaited<ReturnType<McpClient["listTools"]>> = [];
  instructions?: string;
  hasResources = false;
  constructor(readonly entry: McpServerEntry, private readonly cwd: string, readonly optional?: OptionalMcp) {}

  private transport(deadline?: McpDeadline) {
    const config = this.entry.config;
    if (!("url" in config)) return new StdioTransport({ command: config.command, args: config.args, cwd: config.cwd ?? this.cwd, env: config.env });
    if (!this.optional) return new StreamableHttpTransport({ url: config.url, headers: config.headers });
    if (!deadline || this.oauth) throw new McpOAuthError("stale");
    this.oauth = new McpOAuthConnection(this.optional.identity, this.optional.credentialDir, config.headers, deadline);
    return this.oauth.transport;
  }

  private async open(signal?: AbortSignal, deadline?: McpDeadline): Promise<McpClient> {
    const transport = this.transport(deadline);
    const client = new McpClient({ name: "otter-buddy", version: "1.5.0", roots: [{ uri: `file://${this.cwd}`, name: "conversation workspace" }] });
    this.openingClient = client;
    client.onClose(() => { this.client = undefined; });
    try {
      await client.connect(transport);
      const tools = await client.listTools({ signal });
      if (this.closed) throw new Error("MCP connection is closed");
      this.oauth?.ready();
      this.client = client;
      this.tools = tools;
      this.instructions = client.instructions;
      this.hasResources = client.serverCapabilities?.resources !== undefined;
      return client;
    } catch (error) {
      this.oauth?.cancel();
      await client.close().catch(() => undefined);
      throw error;
    } finally { this.openingClient = undefined; }
  }

  private async connect(signal?: AbortSignal, deadline?: McpDeadline): Promise<McpClient> {
    if (this.closed) throw new Error("MCP connection is closed");
    if (this.client) return this.client;
    this.connecting ??= this.open(signal, deadline);
    try { return await this.connecting; } finally { this.connecting = undefined; }
  }

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try { return await action(); }
    catch (error) {
      if (!this.optional || error instanceof McpOAuthError) throw error;
      throw new McpOAuthError("remote");
    }
  }

  async ready(signal?: AbortSignal, deadline?: McpDeadline): Promise<void> {
    await this.run(() => this.connect(signal, deadline));
  }
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    return this.run(async () => (await this.connect(signal)).callTool(name, args, { signal, timeoutMs: (this.entry.config.timeout ?? 60) * 1000 }));
  }
  readResource(uri: string, signal?: AbortSignal) {
    return this.run(async () => (await this.connect(signal)).readResource(uri, { signal }));
  }
  async close(): Promise<void> {
    this.closed = true;
    this.oauth?.cancel();
    await (this.client ?? this.openingClient)?.close();
    this.client = undefined;
  }
}

/** Only fully initialized candidates participate. Never wait for SDK cleanup on the deadline path. */
async function readyOptional(connections: Connection[], signal?: AbortSignal, onFailure?: (error: unknown) => void): Promise<Set<Connection>> {
  const done = new Set<Connection>();
  if (!connections.length || signal?.aborted) return done;
  const timer = new AbortController();
  const alarm = setTimeout(() => timer.abort(), OPTIONAL_MCP_BUDGET_MS);
  const budget = { at: performance.now() + OPTIONAL_MCP_BUDGET_MS, signal: signal ? AbortSignal.any([timer.signal, signal]) : timer.signal };
  let stopped!: () => void;
  const timeout = new Promise<void>(resolve => { stopped = resolve; });
  budget.signal.addEventListener("abort", stopped, { once: true });
  try {
    await Promise.race([timeout, Promise.all(connections.map(async connection => {
      try {
        await connection.ready(budget.signal, budget);
        checkMcpDeadline(budget);
        done.add(connection);
      } catch (error) { onFailure?.(error); }
    }))]);
  } finally {
    clearTimeout(alarm);
    budget.signal.removeEventListener("abort", stopped);
    for (const connection of connections) if (!done.has(connection)) void connection.close().catch(() => undefined);
  }
  return done;
}

export async function listOAuthMcpTools(entry: McpServerEntry, sessionDir: string, signal?: AbortSignal): Promise<string[]> {
  const identity = oauthIdentity(entry);
  if (!identity) throw new McpOAuthError("config");
  const connection = new Connection(entry, sessionDir, { identity, credentialDir: sessionDir });
  let failure: unknown;
  if (!(await readyOptional([connection], signal, error => { failure = error; })).has(connection)) {
    throw failure instanceof McpOAuthError ? failure : new McpOAuthError("remote");
  }
  try { return connection.tools.map(tool => tool.name); }
  finally { await connection.close(); }
}

function toolName(server: string, tool: string, used: Set<string>): string {
  const safe = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");
  let name = `mcp__${safe(server)}__${safe(tool)}`;
  let index = 2;
  while (used.has(name)) name = `mcp__${safe(server)}_${index++}__${safe(tool)}`;
  used.add(name);
  return name;
}

async function readConfig(file: string, scope: "global" | "project"): Promise<McpServerEntry[]> {
  try { return readMcpEntries(JSON.parse(await fs.promises.readFile(file, "utf8"))).map(entry => ({ ...entry, scope, source: file })); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Invalid MCP config ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  return [];
}

export function readAdminMcpConfig(sessionDir: string): Promise<McpServerEntry[]> {
  return readConfig(path.resolve(sessionDir, "mcp.json"), "global");
}

export async function readMcpConfigFiles(cwd: string, agentPath: string): Promise<McpServerEntry[]> {
  const entries = [...await readConfig(agentPath, "global"), ...await readConfig(path.join(cwd, "mcp.json"), "project")];
  return entries.filter((entry, index) => entries.findIndex(other => other.name === entry.name) === index);
}

/** External 外部会话只接受 App 注册的唯一回环历史 MCP。配置文件一旦被加入其他 server，
 * 整轮 fail-closed；不能靠后续工具过滤，因为连接本身和 MCP resource 也可能产生副作用。 */
function invalidExternalMcpConfig(): never {
  throw new Error("Invalid external MCP config: exactly one constrained server is required");
}

function validateExternalUrl(raw: unknown): void {
  if (typeof raw !== "string") invalidExternalMcpConfig();
  let url: URL;
  try { url = new URL(raw); } catch { return invalidExternalMcpConfig(); }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/mcp" ||
      url.search || url.hash || url.username || url.password) invalidExternalMcpConfig();
}

function validateExternalAuthorization(raw: unknown): void {
  const headers = raw as Record<string, unknown> | null;
  if (!headers || Object.keys(headers).length !== 1 || typeof headers.authorization !== "string" ||
      !/^Bearer [A-Za-z0-9_-]{43}$/.test(headers.authorization)) invalidExternalMcpConfig();
}

function validateExternalServer(entry: McpServerEntry | undefined): void {
  if (!entry) invalidExternalMcpConfig();
  const config = entry.config as unknown as Record<string, unknown>;
  if (Object.keys(config).sort().join(",") !== "exposure,headers,timeout,url" || config.exposure !== "direct") invalidExternalMcpConfig();
  validateExternalUrl(config.url);
  validateExternalAuthorization(config.headers);
  if (!Number.isInteger(config.timeout) || (config.timeout as number) < 1 || (config.timeout as number) > 300) invalidExternalMcpConfig();
}

function readExternalMcpEntries(raw: unknown): McpServerEntry[] {
  const entries = readMcpEntries(raw);
  if (entries.length !== 1) invalidExternalMcpConfig();
  validateExternalServer(entries[0]);
  return entries;
}

/** External 外部会话只读工作区 MCP；不加载 sessionDir 全局或其他静态工具。 */
export async function readWorkspaceMcpConfig(cwd: string): Promise<McpServerEntry[]> {
  const file = path.join(cwd, "mcp.json");
  try { return readExternalMcpEntries(JSON.parse(await fs.promises.readFile(file, "utf8"))).map(entry => ({ ...entry, scope: "project", source: file })); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`Invalid MCP config ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** Session 启动时的 MCP 来源路由：外部会话仅工作区，普通会话保留全局+工作区。 */
export async function readSessionMcpConfig(cwd: string, globalFile: string, externalProfile?: 'restricted'): Promise<McpServerEntry[]> {
  return externalProfile === 'restricted' ? readWorkspaceMcpConfig(cwd) : readMcpConfigFiles(cwd, globalFile);
}

/** Native MCP client lifecycle; no coding-agent AgentSession is created. */
export class DurableMcpBridge {
  private readonly connections: Connection[];
  private readonly skipped = new Set<Connection>();
  constructor(entries: McpServerEntry[], cwd: string, private readonly logger: Logger, private readonly options?: {
    allowResources?: boolean; oauthSessionDir?: string; trustedPixsoSessionDir?: string; readOnly?: boolean;
  }) {
    this.connections = entries.flatMap(entry => {
      if (entry.config.enabled === false) return [];
      const identity = oauthIdentity(entry);
      if (identity && options?.readOnly) return [];
      const credentialDir = options?.oauthSessionDir ?? (isTrustedLocalPixso(entry) ? options?.trustedPixsoSessionDir : undefined);
      const optional = identity ? { identity, credentialDir } : undefined;
      return [new Connection(entry, cwd, optional)];
    });
  }
  private mcpTool(connection: Connection, tool: Connection["tools"][number], used: Set<string>): ToolRegistration | undefined {
    const config = connection.entry.config;
    const exposure = config.toolExposure?.[tool.name] ?? config.exposure ?? "codemode";
    if (exposure === "hidden") return;
    const name = toolName(connection.entry.name, tool.name, used);
    return defineTool<any>({
      name,
      description: `[MCP ${connection.entry.name}] ${tool.description ?? tool.name}`,
      parameters: (tool.inputSchema ?? { type: "object" }) as object,
      replay: "unsafe",
      deferred: exposure === "direct" ? undefined : true,
      execute: async (args, _api, context) => {
        const raw = await connection.callTool(tool.name, args, context.abortSignal);
        const content = (raw.content ?? []).map(block => block.type === "text" ? { type: "text" as const, text: block.text } : { type: "text" as const, text: JSON.stringify(block) });
        return { output: content, structuredOutput: raw.structuredContent as never, details: raw as never, isError: raw.isError ?? false };
      },
    });
  }

  private resourceTool(connection: Connection, used: Set<string>): ToolRegistration | undefined {
    if (this.options?.allowResources === false || !connection.hasResources) return;
    return defineTool<any>({
      name: toolName(connection.entry.name, "read_resource", used), description: "Read an MCP resource by URI", replay: "unsafe",
      parameters: { type: "object", properties: { uri: { type: "string" } }, required: ["uri"] },
      execute: async (args, _api, context) => {
        const response = await connection.readResource(args.uri, context.abortSignal);
        return { output: [{ type: "text", text: JSON.stringify(response.contents) }], details: response as never };
      },
    });
  }

  async registrations(signal?: AbortSignal): Promise<ToolRegistration[]> {
    const candidates = this.connections.filter(connection => connection.optional);
    const optional = await readyOptional(candidates, signal);
    try { return await this.collect(optional, signal); }
    catch (error) {
      // Legacy connections still fail the session; don't leave optional transports running in that case.
      void this.close().catch(() => undefined);
      throw error;
    }
  }

  private async collect(optional: Set<Connection>, signal?: AbortSignal): Promise<ToolRegistration[]> {
    const result: ToolRegistration[] = [];
    const used = new Set<string>();
    for (const connection of this.connections) {
      if (connection.optional && !optional.has(connection)) {
        this.skipped.add(connection);
        this.logger.warn("Optional remote MCP unavailable; skipped");
        continue;
      }
      if (!connection.optional) await connection.ready(signal);
      for (const tool of connection.tools) {
        const registration = this.mcpTool(connection, tool, used);
        if (registration) result.push(registration);
      }
      const resource = this.resourceTool(connection, used);
      if (resource) result.push(resource);
    }
    return result;
  }
  instructions(): string { return this.connections.map(c => !this.skipped.has(c) && c.instructions ? `${c.entry.name}: ${c.instructions}` : "").filter(Boolean).join("\n"); }
  async close(): Promise<void> { await Promise.all(this.connections.map(connection => connection.close())); }
}
