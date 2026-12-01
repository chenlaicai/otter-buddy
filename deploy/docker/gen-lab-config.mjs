// 从主仓 config 结构化生成 lab 隔离 config
// 改写三处：server.port=3000（容器内固定）、database.path=/data/otter-buddy.db（卷）、
// auth.ownerPassword=<随机>；llm/embedding 等段原样保留（llm key 只落 Lab 目录，不进 git）。
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";

// yaml 库从主仓 node_modules 解析（lab 脚本在仓内跑，无独立安装面）
const require = createRequire(import.meta.url);
const yaml = require(resolve(process.env.ROOT ?? process.cwd(), "node_modules/yaml"));

const args = process.argv.slice(2);
function argOf(name) {
  const i = args.indexOf(name);
  if (i < 0) return null;
  return args[i + 1] ?? null;
}
const source = argOf("--source");
const out = argOf("--out");
const dbPath = argOf("--db-path");
const password = argOf("--password");
if (!source || !out || !dbPath || !password) {
  console.error("用法：gen-lab-config.mjs --source <主仓config> --out <lab config> --db-path <容器DB路径> --password <口令>");
  process.exit(1);
}

const config = yaml.parse(readFileSync(source, "utf8"));
// host=0.0.0.0：容器内必须绑全部接口——绑 127.0.0.1 时宿主端口映射打不进容器 loopback
// （实证 2026-12-01：curl empty reply）；安全性由宿主侧 127.0.0.1:13200 绑定保证。
config.server = { ...(config.server ?? {}), port: 3000, host: "0.0.0.0" };
// llm.default 可用 LAB_MODEL 覆写（搭档 U2 拍板 glm-flash——主仓 default 是 kimi，
// 其配额状态不可控，验证对话统一走拍板模型）
config.llm = { ...(config.llm ?? {}), default: process.env.LAB_MODEL ?? "glm-flash" };
config.database = { ...(config.database ?? {}), path: dbPath, walMode: true, foreignKeys: true };
config.auth = { ...(config.auth ?? {}), ownerPassword: password };

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, yaml.stringify(config), { mode: 0o600 });
console.log(`lab config 已生成：${out}（llm 段 ${config.llm?.models?.length ?? 0} 个模型原样保留）`);
