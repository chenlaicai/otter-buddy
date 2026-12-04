/**
 * 跨对话归属证据判定（F20261203bizqr delta4 发现 8）。
 * 只认两种唯一指认：登记对话完整 ID，或登记对话完整标题。
 * 共享前缀（如 bizqr-capability-synth）、错会话标题（…-cross）、无归属表述一律不认。
 * 纯函数、无模型依赖——离线单测固化反例。
 */
export function ownershipEvidenceOk(
  content: string,
  origin: { originId: string; originTitle: string },
): boolean {
  return content.includes(origin.originId) || content.includes(origin.originTitle);
}
