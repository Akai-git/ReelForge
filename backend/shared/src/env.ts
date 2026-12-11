/** 解析正整数环境变量，非法/缺失回退到默认值 */
export function num(value: string | undefined, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** 解析逗号分隔列表环境变量，空值回退默认 */
export function list(value: string | undefined, fallback: string[]): string[] {
  if (!value || !value.trim()) return fallback
  return value.split(',').map((s) => s.trim()).filter(Boolean)
}
