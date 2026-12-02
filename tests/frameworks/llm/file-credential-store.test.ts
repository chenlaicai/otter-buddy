import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { FileCredentialStore } from "../../../src/frameworks/llm/file-credential-store";

function oauthCred(access: string): Credential {
  return { type: "oauth", access, refresh: `refresh-${access}`, expires: Date.now() + 3600_000 };
}

describe("FileCredentialStore", () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cred-store-"));
    filePath = path.join(dir, "llm-credentials.json");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("read 在文件不存在时返回 undefined（空仓）", async () => {
    const store = new FileCredentialStore(filePath);
    expect(await store.read("openai-codex")).toBeUndefined();
    expect(await store.list()).toEqual([]);
  });

  it("modify 写入后持久化，新实例可读回（重启不丢登录态）", async () => {
    const store = new FileCredentialStore(filePath);
    await store.modify("openai-codex", async () => oauthCred("a1"));

    const reopened = new FileCredentialStore(filePath);
    const cred = await reopened.read("openai-codex");
    if (cred?.type !== "oauth") throw new Error("expected oauth credential");
    expect(cred.access).toBe("a1");
    expect(await reopened.list()).toEqual([{ providerId: "openai-codex", type: "oauth" }]);
  });

  it("modify 的 fn 返回 undefined 时保持原值不落盘，且返回当前凭证（对齐 SDK InMemory 语义）", async () => {
    const store = new FileCredentialStore(filePath);
    // 无现存凭证：返回 undefined
    expect(await store.modify("openai-codex", async () => undefined)).toBeUndefined();
    expect(fs.existsSync(filePath)).toBe(false);

    // 有现存凭证：fn 返回 undefined = 保持原值，modify 须返回当前凭证——
    // SDK 刷新链以返回 falsy 判定「已登出」，返回 undefined 会把并发刷新窗口误判成登出
    await store.modify("openai-codex", async () => oauthCred("keep-me"));
    const result = await store.modify("openai-codex", async () => undefined);
    if (result?.type !== "oauth") throw new Error("expected oauth credential");
    expect(result.access).toBe("keep-me");
  });

  it("delete 移除凭证并持久化", async () => {
    const store = new FileCredentialStore(filePath);
    await store.modify("openai-codex", async () => oauthCred("a1"));
    await store.delete("openai-codex");

    const reopened = new FileCredentialStore(filePath);
    expect(await reopened.read("openai-codex")).toBeUndefined();
  });

  it("并发 modify 按 provider 串行（SDK 在 modify 内刷新 token，防双刷）", async () => {
    const store = new FileCredentialStore(filePath);
    const order: string[] = [];
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const p1 = store.modify("openai-codex", async () => {
      order.push("first-in");
      await sleep(30);
      order.push("first-out");
      return oauthCred("first");
    });
    const p2 = store.modify("openai-codex", async (current) => {
      order.push("second-in");
      // 串行语义：第二个 fn 必须看到第一个写入的结果
      if (current?.type !== "oauth") throw new Error("expected oauth credential");
      expect(current.access).toBe("first");
      return oauthCred("second");
    });
    await Promise.all([p1, p2]);

    expect(order).toEqual(["first-in", "first-out", "second-in"]);
    const stored = await store.read("openai-codex");
    if (stored?.type !== "oauth") throw new Error("expected oauth credential");
    expect(stored.access).toBe("second");
  });

  it("凭证文件落盘权限为 0600（含 refresh token，按密码同级对待）", async () => {
    const store = new FileCredentialStore(filePath);
    await store.modify("openai-codex", async () => oauthCred("a1"));

    const mode = fs.statSync(filePath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("损坏的凭证文件被隔离改名，空仓启动不崩", async () => {
    fs.writeFileSync(filePath, "{ not json");
    const errors: string[] = [];
    const logger = {
      info: () => {}, warn: () => {}, debug: () => {},
      error: (msg: string) => { errors.push(msg); },
    };
    const store = new FileCredentialStore(filePath, logger as never);

    expect(await store.read("openai-codex")).toBeUndefined();
    expect(errors.length).toBe(1);
    // 原文件被隔离为 .corrupt-*，原路径不再存在
    expect(fs.existsSync(filePath)).toBe(false);
    expect(fs.readdirSync(dir).some((f) => f.startsWith("llm-credentials.json.corrupt-"))).toBe(true);
  });
});
