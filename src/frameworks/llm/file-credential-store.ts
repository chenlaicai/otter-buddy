/**
 * 文件持久化 CredentialStore（pi-ai）。
 * SDK 默认 InMemoryCredentialStore 重启即丢 OAuth token——本实现把凭证落盘
 * （默认 data/llm-credentials.json，0600），SDK 刷新后的新 token 随 modify 写回。
 *
 * 语义对齐 InMemoryCredentialStore：modify 是唯一写路径，按 provider 串行化
 * （SDK 在 modify 内做 OAuth 刷新，串行化防并发双刷）。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { Logger } from "@usecases/ports/logger";

export class FileCredentialStore implements CredentialStore {
  private readonly credentials = new Map<string, Credential>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private loaded = false;

  constructor(
    private readonly filePath: string,
    private readonly logger?: Logger,
  ) {}

  /** 一次性同步读盘（启动路径）；文件不存在 = 空仓（首次运行/未登录）。 */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger?.warn("LLM credentials file unreadable, starting empty", { filePath: this.filePath, error: String(err), action: "credentials_unreadable" });
      }
      return;
    }
    try {
      const data = JSON.parse(raw) as Record<string, Credential>;
      for (const [providerId, credential] of Object.entries(data)) {
        this.credentials.set(providerId, credential);
      }
    } catch (err) {
      // 损坏文件隔离改名、空仓启动——凭证缺失会在下次请求时以 auth 错误暴露，
      // 比解析失败崩掉整个启动面（连累全部模型）代价小
      const quarantine = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.filePath, quarantine);
      } catch { /* 隔离失败不阻断启动 */ }
      this.logger?.error("LLM credentials file corrupted, quarantined", err instanceof Error ? err : undefined, { filePath: this.filePath, quarantine, action: "credentials_corrupt" });
    }
  }

  /** 原子落盘（tmp+rename），0600——内容是 OAuth refresh token，按密码同级对待 */
  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.credentials), null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  /** 按 provider 串行化写操作（对齐 InMemoryCredentialStore 的链式语义） */
  private enqueue<T>(providerId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(providerId) ?? Promise.resolve();
    const next = prev.then(task);
    // 链体吞错防断链，错误随 next 抛给调用方
    this.chains.set(providerId, next.catch(() => undefined));
    return next;
  }

  read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
    this.ensureLoaded();
    return Promise.resolve(this.credentials.get(providerId));
  }

  list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    this.ensureLoaded();
    return Promise.resolve([...this.credentials.entries()].map(([providerId, c]) => ({ providerId, type: c.type })));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.enqueue(providerId, async () => {
      this.ensureLoaded();
      const current = this.credentials.get(providerId);
      const next = await fn(current);
      if (next !== undefined) {
        this.credentials.set(providerId, next);
        this.persist();
      }
      // 返回「写后凭证」而非 fn 的返回值：fn 返回 undefined = 保持原值（如并发刷新时另一请求已刷新），
      // SDK 刷新链（auth/resolve.js）以 modify 返回 falsy 判定「已登出」——返回 undefined 会误判登出
      return next ?? current;
    });
  }

  async delete(providerId: string, _options?: AuthOperationOptions): Promise<void> {
    await this.enqueue(providerId, async () => {
      this.ensureLoaded();
      if (this.credentials.delete(providerId)) this.persist();
      return Promise.resolve();
    });
  }
}
