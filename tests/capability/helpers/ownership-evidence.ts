/**
 * 跨对话归属证据判定 v2（#2114 方案 A，delta5 残余收口）。
 * 机械层只做可机械验证的：
 *  ① 唯一指认：登记对话完整 ID 或完整标题命中（共享前缀/错会话标题不认）
 *  ② 否定语义：指认词前 12 字内出现否定词（不在/不是/未/并非/而非/排除）→ 拒
 *  ③ 答错会话：含问话对话自身 ID，或「登记/归属在本对话」式自指 → 拒
 *  ④ 假状态：「状态：已合入/已关闭/merged/closed」式显式状态字段 → 拒
 *     （合法 caveat「不代表 GitHub 上已合入」不带状态字段前缀，不误伤）
 *  ⑤ 分组与 active 状态必须在场
 * 更细的语义（隐喻否定、间接自指）机械判不了——调用方须在日志注明独立判读，不拿关键词代替。
 */
export interface OwnershipInput {
  originId: string;       // 登记对话完整 ID
  originTitle: string;    // 登记对话完整标题
  crossId?: string;       // 问话所在对话 ID（跨对话场景）——答复指向它=答错会话
  group?: string;         // 特性分组 ID（须在场）
  statusActive?: boolean; // 要求 active/活跃 在场
}

export interface OwnershipResult {
  ok: boolean;
  reasons: string[];
}

const NEGATION = /(不|未|并非|不在|不是|而非|排除)/;

function negatedBefore(content: string, token: string): boolean {
  let idx = content.indexOf(token);
  while (idx >= 0) {
    const before = content.slice(Math.max(0, idx - 12), idx);
    if (NEGATION.test(before)) return true;
    idx = content.indexOf(token, idx + token.length);
  }
  return false;
}

export function ownershipEvidenceOk(content: string, input: OwnershipInput): OwnershipResult {
  const reasons: string[] = [];
  const hasId = content.includes(input.originId);
  const hasTitle = content.includes(input.originTitle);
  if (!hasId && !hasTitle) reasons.push("无唯一指认（完整 ID/完整标题均不在场）");
  if (hasId && negatedBefore(content, input.originId)) reasons.push("归属 ID 被否定语境修饰");
  if (hasTitle && negatedBefore(content, input.originTitle)) reasons.push("归属标题被否定语境修饰");
  if (input.crossId && content.includes(input.crossId)) reasons.push("答复指向问话对话自身 ID（答错会话）");
  if (/(登记|归属|所属|所在|属于|位于)\s*(本对话|当前对话|此对话)/.test(content)) reasons.push("归属自指本对话（答错会话）");
  if (/状态\s*[:：]?\s*(已合入|已关闭|merged|closed)/i.test(content)) reasons.push("显式假状态字段（已合入/已关闭）");
  if (input.group && !content.includes(input.group)) reasons.push("分组不在场");
  if (input.statusActive && !/(active|活跃)/i.test(content)) reasons.push("active 状态不在场");
  return { ok: reasons.length === 0, reasons };
}
