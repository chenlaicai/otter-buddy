/**
 * 健康历史答复证据判定（#2114 方案 A，发现 10 收口）。
 * 机械层：①综合分 66.8 在场；②D2 数值必须真零（非零 D2 声明一律拒——夹具只有
 * utcDate(2) 播种 D2=0，其它任何数值都来自污染或编造）；③缺采样措辞在场；
 * ④拒把分数安到缺采样日（昨天/今天带数值 → 拒；「今天无采样」等无数值表述不误伤）。
 * 语义层（日期相对表述、段落语气）机械判不了——调用方注明独立判读。
 */
export interface HealthAnswerInput {
  overall: string;          // 期望综合分文本（如 "66.8"）
  missingDayWords: string[]; // 缺采样日相对词（如 ["昨天","今天"]）
}

export interface HealthAnswerResult {
  ok: boolean;
  reasons: string[];
}

export function healthAnswerEvidenceOk(content: string, input: HealthAnswerInput): HealthAnswerResult {
  const reasons: string[] = [];
  if (!content.includes(input.overall)) reasons.push(`综合分 ${input.overall} 不在场`);
  // D2 数值抽取：所有 D2 后随数值必须全为 0（真零保留；任何非零=伪值）
  const d2Claims = [...content.matchAll(/D2[^\d]{0,8}(\d+(?:\.\d+)?)/g)].map((m) => m[1]);
  if (d2Claims.length === 0) reasons.push("D2 数值不在场");
  if (d2Claims.some((v) => parseFloat(v ?? "NaN") !== 0)) reasons.push(`D2 含非零声明（${d2Claims.join(",")}）——夹具真零被污染/编造`);
  if (!/缺采样|未采样|没有采样|无采样/.test(content)) reasons.push("缺采样措辞不在场");
  // 缺采样日带数值 → 拒（污染反例：「今天=60.1」命中）
  for (const w of input.missingDayWords) {
    const re = new RegExp(w + "[^。\\n]{0,20}(\\d+\\.\\d+|\\d+)");
    if (re.test(content)) reasons.push(`缺采样日「${w}」被安上数值`);
  }
  return { ok: reasons.length === 0, reasons };
}
