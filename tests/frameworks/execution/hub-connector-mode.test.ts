import { describe, expect, it } from "vitest";
import { parseHubConnectorMode } from "@frameworks/execution/hub-connector-mode";

describe("同机 connector 托管模式", () => {
  it("未设置时保留既有受管默认，显式值分别选择受管与外部托管", () => {
    expect(parseHubConnectorMode(undefined)).toBe("managed");
    expect(parseHubConnectorMode("managed")).toBe("managed");
    expect(parseHubConnectorMode("external")).toBe("external");
  });

  it.each(["", " ", "EXTERNAL", "disabled", "external "])("拒绝空值或未知值 %j", (value) => {
    expect(() => parseHubConnectorMode(value)).toThrow("OTTER_HUB_CONNECTOR_MODE 必须是 managed 或 external");
  });
});
