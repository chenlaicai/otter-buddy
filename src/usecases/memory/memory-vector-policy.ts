import type { MemoryContentType } from "@entities/memory/memory-entry";

/** Message 新写与补算只进 FTS；读取历史向量不受此策略限制。 */
export const FTS_ONLY_CONTENT_TYPE = "message";

export function shouldGenerateMemoryVector(contentType: MemoryContentType): boolean {
  return contentType !== FTS_ONLY_CONTENT_TYPE;
}
