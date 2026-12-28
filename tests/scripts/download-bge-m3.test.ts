/**
 * scripts/download-bge-m3.mjs 黑盒测试。
 *
 * 用临时目录 + fs.truncateSync 稀疏文件模拟各 dtype 权重（stat.size 匹配真实清单字节数，
 * 但几乎不占物理磁盘块），并将 PATH 指向空目录使外部 curl 必然失败——从而验证：
 * 「文件齐全时不尝试任何外部下载；缺失时手动指引只针对当前 dtype 的权重」。
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import FILES from "../../src/frameworks/embedding/bge-m3-files.json" with { type: "json" };
import { resolveEmbeddingDtype } from "../../src/frameworks/embedding/embedding-env-config";

const REPO_ROOT = path.resolve(__dirname, "../..");
const SCRIPT = path.join(REPO_ROOT, "scripts/download-bge-m3.mjs");

interface FileEntry { path: string; size: number }

const allEntries: FileEntry[] = Array.isArray(FILES)
  ? FILES
  : [...FILES.common, ...FILES.q8, ...FILES.fp32];

function sizeOf(rel: string): number {
  const hit = allEntries.find((f) => f.path === rel);
  if (!hit) throw new Error(`manifest 缺少 ${rel}`);
  return hit.size;
}

const COMMON_PATHS = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "special_tokens_map.json",
];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function placeFiles(modelDir: string, relPaths: string[]): void {
  for (const rel of relPaths) {
    const full = path.join(modelDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "");
    fs.truncateSync(full, sizeOf(rel));
  }
}

function runDownload(modelDir: string, dtypeEnv?: string) {
  const emptyBin = makeTempDir("bge-m3-empty-bin-");
  // 用 process.execPath 绝对路径起 node（子进程 PATH 被刻意置空防 curl，不能再靠 PATH 解析 node）
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: emptyBin,
      BGE_M3_DIR: modelDir,
      CI: "",
      OTTER_EMBED_DTYPE: dtypeEnv ?? "",
    },
  });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("download-bge-m3.mjs dtype 必需清单", () => {
  it("默认 q8：common + model_quantized.onnx 齐全即通过，绝不触发 fp32 下载（PATH 无 curl 仍 exit 0）", () => {
    const modelDir = makeTempDir("bge-m3-q8-ok-");
    placeFiles(modelDir, [...COMMON_PATHS, "onnx/model_quantized.onnx"]);
    const res = runDownload(modelDir);
    expect(res.status).toBe(0);
    expect(res.output).toContain("q8");
  });

  it("默认 q8：缺 model_quantized.onnx 时失败，手动指引只给 q8 文件 URL、不给 model.onnx_data 下载命令", () => {
    const modelDir = makeTempDir("bge-m3-q8-miss-");
    placeFiles(modelDir, COMMON_PATHS);
    const res = runDownload(modelDir);
    expect(res.status).toBe(1);
    expect(res.output).toContain("onnx/model_quantized.onnx");
    expect(res.output).not.toContain("model.onnx_data");
  });

  it("OTTER_EMBED_DTYPE=fp32：缺 model.onnx_data 时失败，手动指引包含 model.onnx_data", () => {
    const modelDir = makeTempDir("bge-m3-fp32-miss-");
    placeFiles(modelDir, [...COMMON_PATHS, "onnx/model_quantized.onnx"]);
    const res = runDownload(modelDir, "fp32");
    expect(res.status).toBe(1);
    expect(res.output).toContain("model.onnx_data");
  });

  it("OTTER_EMBED_DTYPE=fp32：仅 common + fp32 文件（无任何 q8 文件）也通过，不要求 q8 权重", () => {
    const modelDir = makeTempDir("bge-m3-fp32-only-ok-");
    placeFiles(modelDir, [...COMMON_PATHS, "onnx/model.onnx", "onnx/model.onnx_data"]);
    const res = runDownload(modelDir, "fp32");
    expect(res.status).toBe(0);
  });

  const itPosixSh = process.platform === "win32" ? it.skip : it;

  itPosixSh("自定义 BGE_M3_DIR（含空格、字面 $ 与单引号）缺文件时：重试提示经 sh 解析后精确还原目录，小文件不显示 0 MB", () => {
    const base = makeTempDir("bge-m3-shell-base-");
    const modelDir = path.join(base, "dir with $MODEL_LABEL and 'quote'");
    fs.mkdirSync(modelDir, { recursive: true });
    placeFiles(modelDir, ["tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "onnx/model_quantized.onnx"]);
    // 上面只缺 config.json（770 B）
    const res = runDownload(modelDir);
    expect(res.status).toBe(1);
    expect(res.output).toContain("config.json (770 B)");
    expect(res.output).not.toContain("0 MB");

    // 不只看打印文本：抽出重试行 ` npm run` 之前的赋值前缀交给 POSIX sh 真正解析执行，校验读回的变量值与原目录逐字节相等
    const retryLine = res.output.split("\n").map((l) => l.trim()).find((l) => l.startsWith("BGE_M3_DIR="));
    expect(retryLine).toBeDefined();
    const npmIdx = retryLine!.indexOf(" npm run download:bge-m3");
    expect(npmIdx).toBeGreaterThan(0);
    const assignmentPrefix = retryLine!.slice(0, npmIdx);
    const sh = spawnSync("/bin/sh", ["-c", `${assignmentPrefix}\nprintf '%s' "$BGE_M3_DIR"`], { encoding: "utf8" });
    expect(sh.status).toBe(0);
    expect(sh.stdout).toBe(modelDir);
  });

  it("非法 OTTER_EMBED_DTYPE 在脚本与 TS resolveEmbeddingDtype 中都回落 q8", () => {
    const modelDir = makeTempDir("bge-m3-invalid-dtype-");
    placeFiles(modelDir, [...COMMON_PATHS, "onnx/model_quantized.onnx"]);
    const res = runDownload(modelDir, "fp16");
    expect(res.status).toBe(0);
    expect(res.output).toContain("q8");
    expect(resolveEmbeddingDtype("fp16")).toBe("q8");
  });
});
