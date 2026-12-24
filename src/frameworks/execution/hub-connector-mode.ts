export type HubConnectorMode = "managed" | "external";

/**
 * 解析同机 connector 的托管方式。
 * Why：只有未设置才保留既有受管默认；拼错或显式空值必须在装配前失败，
 * 避免预期外置隔离时静默落回 Hub 子进程。
 */
export function parseHubConnectorMode(value: string | undefined): HubConnectorMode {
  if (value === undefined) return "managed";
  if (value === "managed" || value === "external") return value;
  throw new Error("OTTER_HUB_CONNECTOR_MODE 必须是 managed 或 external；空值与未知值均拒绝启动");
}
