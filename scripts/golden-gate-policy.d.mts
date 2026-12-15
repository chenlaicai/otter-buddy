export const GOLDEN_POLICY_PATH: string;
export const GOLDEN_DISABLED_STATUS: string;
export function parseGoldenPolicy(text: string, source: string): boolean;
export function readGoldenPolicy(file?: string): boolean;
export function goldenMode(enabled: boolean): "enabled" | "disabled";
