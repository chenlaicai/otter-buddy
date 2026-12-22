/** 显式时区 ISO 子集，精确至毫秒；歧义或不可表示的时间不参与范围比较。 */
export function parseHealingTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || value !== value.trim()) return null;
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) return null;
  if (value.endsWith('-00:00')) return null; // 表示偏移未知，而非明确 UTC。
  const day = value.slice(0, 10);
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return null;
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? instant : null;
}
