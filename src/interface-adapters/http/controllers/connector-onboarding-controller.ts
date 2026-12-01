import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Context } from "hono";
import type { Logger } from "@usecases/ports/logger";
import type { IssueConnectorPairingCode } from "@usecases/execution/issue-connector-pairing-code";
import type { ConnectorRegistryRepository } from "@usecases/ports/connector-registry-repository";

export interface ConnectorArtifact {
  filePath: string;
  fileName: string;
  version: string;
}

/** 可执行安装包的平台段白名单（文件名形态 otter-connector-<platform>-<arch>-<version>.zip） */
const APP_PLATFORMS = ["macos", "windows", "linux"] as const;

/** 从安装包文件名提取平台段；形态不符 → null */
export function platformFromAppFileName(fileName: string): string | null {
  const match = /^otter-connector-([a-z]+)-[a-z0-9]+-[\d.]+\.zip$/.exec(fileName);
  return match ? match[1]! : null;
}

/** 从安装包文件名提取版本段（与平台段同一文件名形态契约）；形态不符 → null。
 *  部署面放异版 zip 时 manifest 与 X-Otter-Connector-Version 如实标注文件名版本，
 *  不得谎报为 hub 构建版本（扫描处 fallback 仅防御形态双检间的窗口）。 */
export function versionFromAppFileName(fileName: string): string | null {
  const match = /^otter-connector-[a-z]+-[a-z0-9]+-([\d.]+)\.zip$/.exec(fileName);
  return match ? match[1]! : null;
}

/** 配对码形态校验（与签发字母表完全同规，不含 0/1/I/O；形态不过的直接 400，不进 repo 查询） */
const PAIRING_CODE_SHAPE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;

/**
 * 登录态设备接入口：签发配对码 + CLI tarball + 可执行安装包/引导文件。
 * 公开核销仍由 ConnectorPairController 独立承担。
 */
export class ConnectorOnboardingController {
  constructor(
    private readonly issuePairingCode: IssueConnectorPairingCode,
    private readonly artifact: ConnectorArtifact,
    private readonly logger: Logger,
    private readonly connectorRepo?: ConnectorRegistryRepository,
    private readonly appPackages?: { hub?: ConnectorArtifact; platforms?: readonly ConnectorArtifact[] },
  ) {}

  async issueCode(ctx: Context): Promise<Response> {
    try {
      const issued = await this.issuePairingCode.execute();
      return ctx.json(issued, 201);
    } catch (err) {
      // Why: 配对码不得进入日志——只保留错误类型，不记录可能带 SQL 参数的错误正文。
      this.logger.error("connector pairing code issuance failed", undefined, {
        errorType: err instanceof Error ? err.name : "unknown",
      });
      return ctx.json({ error: "Failed to issue connector pairing code" }, 500);
    }
  }

  /** 共享的静态产物下载读盘逻辑（tarball 与 app zip 同规）：读盘 → hash 头 → 失败 503 */
  private async serveArtifact(ctx: Context, artifact: ConnectorArtifact, contentType: string, missingErrorCode: string, missingMessage: string): Promise<Response> {
    try {
      const bytes = await readFile(artifact.filePath);
      const sha256 = createHash("sha256").update(bytes).digest();
      return ctx.body(new Uint8Array(bytes), 200, {
        "Content-Type": contentType,
        "Content-Length": String(bytes.byteLength),
        "Content-Disposition": `attachment; filename="${artifact.fileName}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Otter-Connector-Version": artifact.version,
        "X-Otter-Connector-SHA256": sha256.toString("hex"),
        Digest: `sha-256=${sha256.toString("base64")}`,
      });
    } catch (err) {
      this.logger.error("connector artifact unavailable", undefined, {
        errorType: err instanceof Error ? err.name : "unknown",
        artifact: artifact.fileName,
      });
      return ctx.json({ error: missingMessage, code: missingErrorCode }, 503);
    }
  }

  async download(ctx: Context): Promise<Response> {
    return this.serveArtifact(
      ctx,
      this.artifact,
      "application/gzip",
      "connector_package_missing",
      "Connector CLI package is unavailable; rebuild the hub before downloading",
    );
  }

  /** 可执行安装包：双击启动器 + 内嵌 Node 运行时 + connector 产物。
   *  不含设备秘密（配对码走独立 bootstrap 端点）。
   *  平台路由：无 ?platform → hub 自有平台包（向后兼容）；带 ?platform → 多平台清单
   *  匹配（U1=b：任何设备打开中枢页按平台下载）；平台不在白名单 → 400；
   *  白名单内但仓里无对应包 → 503 fail-closed（与缺包同码，不返回空包或伪成功）。 */
  async downloadApp(ctx: Context): Promise<Response> {
    const platform = ctx.req.query("platform");
    if (platform === undefined || platform === "") {
      if (this.appPackages?.hub === undefined) {
        return ctx.json({ error: "Connector app package is not assembled on this hub", code: "connector_app_package_missing" }, 503);
      }
      return this.serveArtifact(
        ctx,
        this.appPackages.hub,
        "application/zip",
        "connector_app_package_missing",
        "Connector app package is unavailable; rebuild the hub before downloading",
      );
    }
    if (!(APP_PLATFORMS as readonly string[]).includes(platform)) {
      return ctx.json({ error: `Unknown platform: ${platform}`, code: "invalid_platform" }, 400);
    }
    const target = this.appPackages?.platforms?.find(a => platformFromAppFileName(a.fileName) === platform);
    if (target === undefined) {
      this.logger.warn("connector app package for platform unavailable", { platform });
      return ctx.json({ error: `Connector app package for platform '${platform}' is not assembled on this hub`, code: "connector_app_package_missing", platform }, 503);
    }
    return this.serveArtifact(ctx, target, "application/zip", "connector_app_package_missing", "Connector app package is unavailable; rebuild the hub before downloading");
  }

  /** 多平台清单（web 添加设备页按平台渲染下载项）；platforms 未装配 → 空清单 */
  async listAppPlatforms(ctx: Context): Promise<Response> {
    const platforms = (this.appPackages?.platforms ?? [])
      .map(a => ({ platform: platformFromAppFileName(a.fileName), fileName: a.fileName, version: a.version }))
      .filter((entry): entry is { platform: string; fileName: string; version: string } => entry.platform !== null);
    return ctx.json({ platforms }, 200);
  }

  /** 引导文件：把签发的活跃码与当前中枢地址打包成向导可自动带入的 JSON。
   *  admin 档（码=注册设备的秘密，与签发同轨）；码不存在/已核销/已过期一律 404
   *  不区分原因（与核销口防探测同口径）；hub 取请求自身 origin——不接受调用方指定。 */
  async downloadBootstrap(ctx: Context): Promise<Response> {
    const body = await ctx.req.json().catch(() => null) as { code?: unknown } | null;
    const code = typeof body?.code === "string" ? body.code.trim().toUpperCase() : "";
    if (!PAIRING_CODE_SHAPE.test(code)) {
      return ctx.json({ error: "Invalid pairing code format", code: "invalid_pairing_code" }, 400);
    }
    if (this.connectorRepo === undefined) {
      return ctx.json({ error: "Connector registry is not wired on this hub", code: "connector_registry_missing" }, 503);
    }
    const active = await this.connectorRepo.findActivePairingCode(code, new Date().toISOString());
    if (active === null) {
      return ctx.json({ error: "Pairing code is not available (unknown, redeemed, or expired)", code: "pairing_code_unavailable" }, 404);
    }
    const hub = new URL(ctx.req.url).origin;
    return ctx.json({ hub, code, expiresAt: active.expiresAt }, 200, {
      "Content-Disposition": "attachment; filename=\"otter-connector-bootstrap.json\"",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
  }
}
