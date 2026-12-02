#!/usr/bin/env node
/**
 * OpenAI Codex（ChatGPT 订阅）OAuth 登录 CLI（F20261202codxs）。
 *
 * 用法：npm run codex:login
 * 流程：pi-ai openai-codex provider 的 OAuth 流程（浏览器授权 或 设备码）→
 * 凭证写入与服务端同一口径的路径（dirname(db.path)/llm-credentials.json，0600，已 gitignore）→ 冒烟请求验证。
 * token 到期由 SDK 在请求时自动刷新并写回同一文件，无需重复登录；
 * 刷新失败（如 refresh token 被吊销）时重跑本脚本即可。
 */
import path from "node:path";
import readline from "node:readline";

const PROVIDER_ID = "openai-codex";
/** 冒烟请求用的模型（订阅档可用的中档模型；仅验证凭证可用性） */
const SMOKE_MODEL = "gpt-5.6-luna";

/** 凭证路径必须与服务端同一来源（database.ts: dirname(db.path)/llm-credentials.json）——
 *  手写死路径会与默认部署（db 在仓库根）分歧：登录写 A 文件、服务读 B 文件，auth 永远失败 */
async function resolveCredentialsPath() {
  const { loadConfig } = await import("../dist/src/frameworks/config-service.js");
  const config = loadConfig();
  return path.join(path.dirname(config.db.path), "llm-credentials.json");
}

async function main() {
  const credentialsPath = await resolveCredentialsPath();
  const { createModels } = await import("@earendil-works/pi-ai");
  const { openaiCodexProvider } = await import("@earendil-works/pi-ai/providers/openai-codex");
  const { FileCredentialStore } = await import("../dist/src/frameworks/llm/file-credential-store.js");

  const store = new FileCredentialStore(credentialsPath);
  const existing = await store.read(PROVIDER_ID);
  if (existing) {
    console.log(`[codex-login] 已存在 ${PROVIDER_ID} 凭证（expires: ${new Date(existing.expires).toLocaleString()}），继续将覆盖。`);
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const question = (q) => new Promise((resolve) => rl.question(q, (a) => resolve(a.trim())));

  const interaction = {
    prompt: async (p) => {
      if (p.type === "select") {
        console.log(`\n${p.message}`);
        for (const [i, opt] of p.options.entries()) {
          console.log(`  ${i + 1}) ${opt.label}${opt.description ? ` — ${opt.description}` : ""}`);
        }
        for (;;) {
          const answer = await question(`选择 [1-${p.options.length}]: `);
          const idx = Number(answer) - 1;
          if (idx >= 0 && idx < p.options.length) return p.options[idx].id;
          // 直接输入 option id 也接受
          const hit = p.options.find((o) => o.id === answer);
          if (hit) return hit.id;
          console.log("无效选择，请重试。");
        }
      }
      return question(`\n${p.message}${p.placeholder ? `（如 ${p.placeholder}）` : ""}\n> `);
    },
    notify: (e) => {
      if (e.type === "device_code") {
        console.log("\n=== 设备码登录 ===");
        console.log(`1. 浏览器打开：${e.verificationUri}`);
        console.log(`2. 输入码：${e.userCode}`);
        console.log("完成后本脚本会自动继续（轮询中）…\n");
      } else if (e.type === "auth_url") {
        console.log("\n=== 浏览器登录 ===");
        console.log(`打开：${e.url}`);
        console.log(`${e.instructions ?? "完成授权"}（若本机无浏览器，复制链接到任意浏览器，完成后把回调 URL 粘回来）\n`);
      } else if (e.type === "info" || e.type === "progress") {
        console.log(`[codex-login] ${e.message}`);
      }
    },
  };

  const models = createModels({ credentials: store });
  models.setProvider(openaiCodexProvider());

  try {
    const credential = await models.login(PROVIDER_ID, "oauth", interaction, { agentName: "otter-buddy" });
    console.log(`\n[codex-login] 登录成功，凭证已写入 ${credentialsPath}（expires: ${new Date(credential.expires).toLocaleString()}）`);
  } finally {
    rl.close();
  }

  // 冒烟验证：登录成功 ≠ 订阅可用，发一个最小请求确认端到端通
  const model = models.getModel(PROVIDER_ID, SMOKE_MODEL);
  if (!model) {
    console.warn(`[codex-login] 冒烟跳过：模型目录无 ${SMOKE_MODEL}（SDK 目录可能已更新，请人工发一条消息验证）`);
    return;
  }
  try {
    console.log(`[codex-login] 冒烟请求（${SMOKE_MODEL}）…`);
    const reply = await models.complete(model, { messages: [{ role: "user", content: "ping，回复 pong 即可", timestamp: Date.now() }] });
    const text = reply.content?.filter((b) => b.type === "text").map((b) => b.text).join("") ?? "";
    console.log(`[codex-login] 冒烟通过，模型回复：${text.slice(0, 80)}`);
  } catch (err) {
    console.warn(`[codex-login] 冒烟失败（凭证已保存，但请求未通）：${err instanceof Error ? err.message : String(err)}`);
    console.warn("[codex-login] 常见原因：账号无该模型权限 / 网络需代理。可改 config.yaml 的 model 后重启重试。");
    process.exitCode = 1;
    return;
  }

  console.log("\n下一步：config.yaml 的 llm.models[] 加 codex 条目（见 config/config.yaml.example），重启服务生效。");
}

main().catch((err) => {
  console.error(`[codex-login] 失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
