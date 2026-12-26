#!/usr/bin/env node
/**
 * bge-m3 模型文件下载脚本（幂等）。
 *
 * - 按当前精度模式检查 models/bge-m3/ 下对应必需文件是否存在且大小匹配；存在则跳过
 *   - 默认 q8（OTTER_EMBED_DTYPE 未设）：只下载 onnx/model_quantized.onnx + config/tokenizer（约 560MB）
 *   - 显式 OTTER_EMBED_DTYPE=fp32：只下载 fp32 的 onnx/model.onnx + model.onnx_data + config/tokenizer
 *     （q8 逃生口回滚 fp32 的场景；两种模式互不要求对方权重，避免 build/启动反复拉回 2.27GB fp32）
 * - 路径与 URL 输出均经 POSIX 单引号转义，目录名含 $ 或空格时复制执行不被改写
 * - 缺失文件从 HF_ENDPOINT（默认 https://hf-mirror.com）下载，curl -C - 支持断点续传
 * - 下载失败时打印当前 dtype 缺失文件的手动下载说明（URL + 目标路径 + 工具建议）后 exit 1
 * - CI 环境自动跳过（CI=true），除非传 --force
 *
 * 用法：
 *   node scripts/download-bge-m3.mjs              # 按 OTTER_EMBED_DTYPE（默认 q8）检查 + 下载（CI 跳过）
 *   node scripts/download-bge-m3.mjs --force      # 强制（CI 也跑）
 *   OTTER_EMBED_DTYPE=fp32 node scripts/...       # 下载 fp32 权重集
 *   BGE_M3_DIR=/path node scripts/...             # 自定义模型目录
 *   HF_ENDPOINT=https://hf-mirror.com node ...    # 自定义镜像
 */
import { existsSync, statSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 定位模型目录：worktree 中复用主仓已下载的模型，避免重复下载。
 * git rev-parse --git-common-dir 在 worktree 中返回主仓 .git 路径，
 * 在主仓中返回 .git（即自身）。
 */
function resolveModelDir() {
  if (process.env.BGE_M3_DIR) return process.env.BGE_M3_DIR;

  const cwdModelDir = path.join(process.cwd(), "models", "bge-m3");

  // 尝试找主仓的 models 目录（worktree 复用场景）
  try {
    const commonDir = spawnSync("git", ["rev-parse", "--git-common-dir"], {
      encoding: "utf8", cwd: process.cwd(),
    }).stdout?.trim();
    if (commonDir) {
      // commonDir 是 .git 目录路径，其父目录是主仓根目录
      const mainRepoRoot = path.resolve(process.cwd(), commonDir, "..");
      const mainModelDir = path.join(mainRepoRoot, "models", "bge-m3");
      // 主仓有完整模型 → 直接用主仓路径（worktree 场景）
      if (mainModelDir !== cwdModelDir && existsSync(mainModelDir)) {
        console.log(`[bge-m3] 检测到 worktree 环境，复用主仓模型: ${mainModelDir}`);
        return mainModelDir;
      }
    }
  } catch { /* git 不可用时降级到 cwd */ }

  return cwdModelDir;
}

const MODEL_DIR = resolveModelDir();
const MIRROR = process.env.HF_ENDPOINT || "https://hf-mirror.com";
const REPO = "Xenova/bge-m3";

/** 必需文件清单（单一真相源：bge-m3-files.json，ensure-model.ts 共享同一份。
 * 全部校验 size 防截断。size 来源：hf-mirror.com/Xenova/bge-m3/tree/main 实测字节数。） */
const MANIFEST = JSON.parse(
  readFileSync(path.join(__dirname, "..", "src", "frameworks", "embedding", "bge-m3-files.json"), "utf8"),
);

/** 镜像 src/frameworks/embedding/embedding-env-config.ts 的 resolveEmbeddingDtype（纯 mjs 不可直接 import TS） */
function resolveDtype(raw) {
  if (raw === undefined || raw === "") return "q8";
  if (raw === "fp32" || raw === "q8") return raw;
  console.warn(`[bge-m3] OTTER_EMBED_DTYPE="${raw}" 非法，回落默认 q8`);
  return "q8";
}

const DTYPE = resolveDtype(process.env.OTTER_EMBED_DTYPE);
const FILES = [
  ...MANIFEST.common,
  ...(DTYPE === "fp32" ? MANIFEST.fp32 : MANIFEST.q8),
];

function fileComplete(relPath, expectedSize) {
  const full = path.join(MODEL_DIR, relPath);
  if (!existsSync(full)) return false;
  try {
    return statSync(full).size === expectedSize;
  } catch {
    return false;
  }
}

function downloadFile(relPath) {
  const url = `${MIRROR}/${REPO}/resolve/main/${relPath}`;
  const dest = path.join(MODEL_DIR, relPath);
  mkdirSync(path.dirname(dest), { recursive: true });
  // -L 跟随重定向（hf-mirror 会 307 到 CDN）
  // -C - 断点续传（已下载部分不重下，大文件恢复关键）
  // --retry 3 失败自动重试
  // 防 hang：HF 阻断环境下 TCP connect 会无限挂起（npm run build 卡死根因）。
  // connect-timeout 限连接；speed-limit/speed-time 杀「连着但零吞吐」的假连接；max-time 兜底（2.27GB 大文件给足余量）
  const result = spawnSync(
    "curl",
    ["-sSL", "-C", "-", "--retry", "3", "--retry-delay", "2",
     "--connect-timeout", "10", "--speed-time", "30", "--speed-limit", "1024",
     "--max-time", "1800", "-o", dest, url],
    { stdio: "inherit" },
  );
  return result.status === 0;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function formatSize(bytes) {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes < 1_000_000) return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes / 1_000_000)} MB`;
}

function printManualInstructions(missing) {
  // 挑体积最大的缺失文件给 curl 断点续传建议（若全是小文件也挑最大那个，示例最实用）
  const example = [...missing].sort((a, b) => b.size - a.size)[0];
  console.error("");
  console.error("==========================================================");
  console.error(`[bge-m3] 自动下载失败（dtype=${DTYPE}）- 请手动下载以下文件`);
  console.error(`目标目录: ${MODEL_DIR}`);
  console.error(`下载源  : ${MIRROR}/${REPO}/resolve/main/<file>`);
  console.error("");
  console.error("缺失文件（保留 onnx/ 子目录结构）:");
  for (const f of missing) {
    console.error(`  ${f.path} (${formatSize(f.size)})`);
  }
  console.error("");
  const exampleTarget = path.join(MODEL_DIR, example.path);
  const exampleUrl = `${MIRROR}/${REPO}/resolve/main/${example.path}`;
  console.error(`建议用支持断点续传的工具下载大文件（${example.path} ${formatSize(example.size)}）:`);
  console.error(`  curl -C - -L -o ${shellQuote(exampleTarget)} \\`);
  console.error(`    ${shellQuote(exampleUrl)}`);
  console.error("");
  console.error("或换镜像后重试本脚本（带上当前模型目录 BGE_M3_DIR，单引号转义防目录名含 $ 被展开）:");
  console.error(`  BGE_M3_DIR=${shellQuote(MODEL_DIR)} HF_ENDPOINT=${shellQuote(MIRROR)} OTTER_EMBED_DTYPE=${shellQuote(DTYPE)} npm run download:bge-m3`);
  console.error("==========================================================");
}

// CI 跳过（CI 不需要真实模型，测试全 mock）
if (process.env.CI && !process.argv.includes("--force")) {
  console.log("[bge-m3] CI 环境检测到，跳过模型下载（CI 不需要真实模型）");
  process.exit(0);
}

const missing = FILES.filter((f) => !fileComplete(f.path, f.size));
if (missing.length === 0) {
  console.log(`[bge-m3] dtype=${DTYPE} 所需模型文件已存在，跳过下载`);
  process.exit(0);
}

console.log(`[bge-m3] dtype=${DTYPE} 缺失 ${missing.length} 个文件，从 ${MIRROR} 下载到 ${MODEL_DIR} ...`);
mkdirSync(MODEL_DIR, { recursive: true });

let allOk = true;
for (const f of missing) {
  console.log(`[bge-m3] 下载 ${f.path} ...`);
  if (!downloadFile(f.path)) {
    console.error(`[bge-m3] 下载失败: ${f.path}`);
    allOk = false;
    break;
  }
}

if (!allOk) {
  printManualInstructions(missing);
  process.exit(1);
}

// 下载后再次校验（防大文件截断）
const stillMissing = FILES.filter((f) => !fileComplete(f.path, f.size));
if (stillMissing.length > 0) {
  console.error("[bge-m3] 下载完成但部分文件大小校验失败（可能截断）:");
  for (const f of stillMissing) {
    console.error(`  ${f.path}`);
  }
  printManualInstructions(stillMissing);
  process.exit(1);
}

console.log(`[bge-m3] dtype=${DTYPE} 所有文件就位`);
process.exit(0);
