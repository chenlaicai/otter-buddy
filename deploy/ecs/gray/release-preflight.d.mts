export interface ReleasePreflightOptions {
  releaseRoot: string;
  expectedDigest: string;
  expectedDeviceId: string;
  expectedDeviceName: string;
  expectedUid: number;
  expectedGid: number;
  dataDir: string;
  configPath: string;
  hubUrl: string;
  requireOnline: boolean;
}

export interface ReleasePreflightResult {
  releaseRoot: string;
  digest: string;
  deviceId: string;
  deviceName: string;
  homeDir: string;
  workspaceRoot: string;
  databasePath: string;
  ledgerPath: string;
  online: boolean;
}

export declare function computeReleaseDigest(releaseRoot: string): string;
export declare function verifyReleasePreflight(options: ReleasePreflightOptions): ReleasePreflightResult;
