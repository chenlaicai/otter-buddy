/**
 * 启动时确保 bge-m3 模型文件就位（本地模式）。
 *
 * 按运行时实际 dtype（OTTER_EMBED_DTYPE，经 resolveEmbeddingDtype 解析，默认 q8）核对对应权重：
 * - q8：只要求 config/tokenizer + onnx/model_quantized.onnx（约 560MB）；
 * - fp32（显式回滚路径）：要求 fp32 的 onnx/model.onnx + model.onnx_data（约 2.27GB），不要求 q8 文件。
 *
 * 若 localModelPath 配置了但当前 dtype 的文件缺失：调 scripts/download-bge-m3.mjs 下载对应清单。
 * 下载失败不阻塞启动——worker 加载会失败、走 FTS-only 降级（embedding-service 已处理）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { Logger } from "@usecases/ports/logger";
import { resolveEmbeddingDtype } from "./embedding-env-config";
import FILES from "./bge-m3-files.json" with { type: "json" };

/** 必需文件项 */
interface RequiredModelFile {
  rel: string;
  size: number;
}

/**
 * 按 dtype 取必需文件清单（单一真相源：bge-m3-files.json，scripts/download-bge-m3.mjs 共享同一份）。
 * 与 worker 推理只加载单份权重对齐（bge-m3-worker.ts 只加载当前 dtype 的文件）。
 */
export function getRequiredModelFiles(dtype: "fp32" | "q8"): RequiredModelFile[] {
  const weights = dtype === "fp32" ? FILES.fp32 : FILES.q8;
  return [...FILES.common, ...weights].map((f) => ({ rel: f.path, size: f.size }));
}

export function isModelPresent(
  modelDir: string,
  dtype: "fp32" | "q8" = resolveEmbeddingDtype(process.env.OTTER_EMBED_DTYPE),
): boolean {
  return getRequiredModelFiles(dtype).every((f) => {
    const full = path.join(modelDir, f.rel);
    if (!existsSync(full)) return false;
    try {
      return statSync(full).size === f.size;
    } catch {
      return false;
    }
  });
}

/**
 * 本地模式下检查当前 dtype 的模型文件；缺失则调下载脚本。
 * 远程模式（localModelPath 未设）直接返回--worker 自行处理远程下载。
 */
export function ensureBgeM3Model(
  config: { localModelPath?: string; modelPath?: string },
  logger: Logger,
): void {
  if (!config.localModelPath) return;

  const dtype = resolveEmbeddingDtype(process.env.OTTER_EMBED_DTYPE);
  const modelDir = path.resolve(
    process.cwd(),
    config.localModelPath,
    config.modelPath ?? "bge-m3", // 与 config-service.ts applyDefaults 本地默认 "bge-m3" 对齐
  );

  if (isModelPresent(modelDir, dtype)) {
    logger.info(`Embedding model files present at ${modelDir} (dtype=${dtype})`);
    return;
  }

  logger.warn(`Embedding model files missing for dtype=${dtype} at ${modelDir}, attempting download...`);
  const scriptPath = path.join(process.cwd(), "scripts", "download-bge-m3.mjs");
  if (!existsSync(scriptPath)) {
    logger.warn(`Download script not found: ${scriptPath}`);
    logger.warn("Worker will fail to load and fall back to FTS-only. Please download model manually.");
    return;
  }

  // 同步等待下载完成（启动时阻塞可接受；正常情况文件已存在，跳过）。
  // 显式传 OTTER_EMBED_DTYPE，确保下载脚本校验的清单与上面 isModelPresent 完全一致。
  const result = spawnSync("node", [scriptPath], {
    stdio: "inherit",
    env: { ...process.env, BGE_M3_DIR: modelDir, OTTER_EMBED_DTYPE: dtype },
  });

  if (result.status !== 0 || !isModelPresent(modelDir, dtype)) {
    logger.warn("Embedding model download failed or incomplete. See script output above for manual download instructions.");
    logger.warn("Continuing startup - embedding will fall back to FTS-only. Vector search disabled until model is available.");
  } else {
    logger.info("Embedding model downloaded successfully");
  }
}
