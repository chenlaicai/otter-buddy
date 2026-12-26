import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import path from "node:path";

const mockSpawnSync = vi.fn();
const mockExistsSync = vi.fn();
const mockStatSync = vi.fn();

vi.mock("node:child_process", () => ({ spawnSync: mockSpawnSync }));
vi.mock("node:fs", () => ({ existsSync: mockExistsSync, statSync: mockStatSync }));

import FILES from "../../../src/frameworks/embedding/bge-m3-files.json" with { type: "json" };

interface FileEntry { path: string; size: number }

/** 尺寸取自单一真相源 bge-m3-files.json（改模型只改数据文件，测试不自抄魔法数字） */
const allEntries: FileEntry[] = Array.isArray(FILES)
  ? FILES
  : [...FILES.common, ...FILES.q8, ...FILES.fp32];

function entriesToMap(entries: FileEntry[]): Record<string, number> {
  return Object.fromEntries(entries.map((f) => [f.path, f.size]));
}

const COMMON = Array.isArray(FILES) ? allEntries.filter((f) => !f.path.startsWith("onnx/")) : FILES.common;
const Q8_ONNX = Array.isArray(FILES) ? allEntries.filter((f) => f.path.includes("quantized")) : FILES.q8;
const FP32_ONNX = Array.isArray(FILES) ? allEntries.filter((f) => f.path.startsWith("onnx/") && !f.path.includes("quantized")) : FILES.fp32;

const Q8_PRESENT = entriesToMap([...COMMON, ...Q8_ONNX]);
const FP32_PRESENT = entriesToMap([...COMMON, ...FP32_ONNX]);

/** 按文件路径命中模拟存在与尺寸——不依赖调用次数顺序，清单增减文件时测试不失真 */
function mockPresentFiles(present: Record<string, number>): void {
  const suffix = (rel: string) => rel.split("/").join(path.sep);
  mockExistsSync.mockImplementation((p: unknown) => {
    const s = String(p);
    if (s.endsWith(`download-bge-m3.mjs`)) return true;
    return Object.keys(present).some((rel) => s.endsWith(path.sep + suffix(rel)));
  });
  mockStatSync.mockImplementation((p: unknown) => {
    const s = String(p);
    const hit = Object.keys(present).find((rel) => s.endsWith(path.sep + suffix(rel)));
    return { size: hit ? present[hit] : 0 };
  });
}

const logger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
  child: function () { return this; },
};

let ensureBgeM3Model: typeof import("../../../src/frameworks/embedding/ensure-model").ensureBgeM3Model;
let isModelPresent: typeof import("../../../src/frameworks/embedding/ensure-model").isModelPresent;

beforeEach(async () => {
  vi.clearAllMocks();
  delete process.env.OTTER_EMBED_DTYPE;
  mockPresentFiles(Q8_PRESENT);
  mockSpawnSync.mockReturnValue({ status: 0 });
  const mod = await import("../../../src/frameworks/embedding/ensure-model");
  ensureBgeM3Model = mod.ensureBgeM3Model;
  isModelPresent = mod.isModelPresent;
});

afterEach(() => {
  delete process.env.OTTER_EMBED_DTYPE;
});

describe("isModelPresent", () => {
  it("q8 默认：common + model_quantized.onnx 齐全即就位（不要求 2.11GB fp32 权重）", () => {
    expect(isModelPresent("/models/bge-m3", "q8")).toBe(true);
  });

  it("q8 默认：common + model_quantized.onnx 齐全时，OTTER_EMBED_DTYPE 未设也判定就位", () => {
    expect(isModelPresent("/models/bge-m3")).toBe(true);
  });

  it("q8 缺 model_quantized.onnx -> false", () => {
    const withoutQ8 = { ...Q8_PRESENT };
    delete withoutQ8["onnx/model_quantized.onnx"];
    mockPresentFiles(withoutQ8);
    expect(isModelPresent("/models/bge-m3", "q8")).toBe(false);
  });

  it("file missing -> false", () => {
    mockExistsSync.mockReturnValue(false);
    expect(isModelPresent("/models/bge-m3", "q8")).toBe(false);
  });

  it("size mismatch -> false", () => {
    mockStatSync.mockReturnValue({ size: 999 });
    expect(isModelPresent("/models/bge-m3", "q8")).toBe(false);
  });

  it("dtype=fp32：fp32 权重齐全时 q8 文件不参与必需判定；缺 model.onnx_data -> false", () => {
    mockPresentFiles(FP32_PRESENT);
    expect(isModelPresent("/models/bge-m3", "fp32")).toBe(true);

    const withoutFp32Data = { ...FP32_PRESENT };
    delete withoutFp32Data["onnx/model.onnx_data"];
    mockPresentFiles(withoutFp32Data);
    expect(isModelPresent("/models/bge-m3", "fp32")).toBe(false);
  });
});

describe("ensureBgeM3Model", () => {
  it("remote mode (no localModelPath) -> skip, no download triggered", () => {
    ensureBgeM3Model({}, logger);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it("local mode + q8 文件齐全（无 fp32 文件）-> logs present, no download", () => {
    ensureBgeM3Model({ localModelPath: "./models", modelPath: "bge-m3" }, logger);
    expect(logger.info).toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it("OTTER_EMBED_DTYPE=fp32：q8 齐全但缺 fp32 model.onnx_data -> 触发下载并透传 dtype=fp32", () => {
    process.env.OTTER_EMBED_DTYPE = "fp32";
    expect(() =>
      ensureBgeM3Model({ localModelPath: "./models", modelPath: "bge-m3" }, logger),
    ).not.toThrow();
    expect(mockSpawnSync).toHaveBeenCalled();
    const spawnEnv = mockSpawnSync.mock.calls[0][2]?.env as Record<string, string>;
    expect(spawnEnv.OTTER_EMBED_DTYPE).toBe("fp32");
  });

  it("非法 OTTER_EMBED_DTYPE 回落 q8（与 worker resolveEmbeddingDtype 口径一致）", () => {
    process.env.OTTER_EMBED_DTYPE = "fp16";
    ensureBgeM3Model({ localModelPath: "./models", modelPath: "bge-m3" }, logger);
    expect(mockSpawnSync).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("local mode + files missing + script missing -> warns fallback, not throw", () => {
    mockExistsSync.mockReturnValue(false);
    expect(() => ensureBgeM3Model({ localModelPath: "./models", modelPath: "bge-m3" }, logger)).not.toThrow();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("local mode + files missing + download fails -> warns fallback, not throw", () => {
    mockPresentFiles({});
    mockSpawnSync.mockReturnValue({ status: 1 });
    expect(() => ensureBgeM3Model({ localModelPath: "./models", modelPath: "bge-m3" }, logger)).not.toThrow();
    expect(logger.warn).toHaveBeenCalled();
  });
});
