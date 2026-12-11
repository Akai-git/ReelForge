const SH_OFFSET = 8 * 3600_000

interface ShParts { y: number; mo: number; d: number; h: number; mi: number; wd: number }

/** 把真实时间换成上海墙钟分量（用 getUTC* 读，避开本机时区） */
function shParts(ms: number): ShParts {
  const d = new Date(ms + SH_OFFSET)
  const wd = d.getUTCDay()
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth(),
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
    wd: wd === 0 ? 7 : wd, // 1=周一 … 7=周日
  }
}

const p2 = (n: number): string => String(n).padStart(2, '0')

/**
 * 台账文档名：`YYYY-MM-DD HH:mm <前缀>`，默认前缀「带货台账」。
 *
 * **每次会话一张**：每轮飞书触发都在配置文件夹下新建一张表，表名带当天日期与时分，
 * 同一轮内的多个商品写进这一张表；不复用当天早些时候建过的旧表。
 * 流程二用产品池里配的前缀（默认「带货任务」）当后缀。
 */
export function ledgerDocName(at: Date = new Date(), prefix = '带货台账'): string {
  const p = shParts(at.getTime())
  const suffix = String(prefix || '').trim() || '带货台账'
  return `${p.y}-${p2(p.mo + 1)}-${p2(p.d)} ${p2(p.h)}:${p2(p.mi)} ${suffix}`
}

/** 台账表名（兼容旧调用）：等价于 ledgerDocName(at) */
export function ledgerTableNameAt(at: Date = new Date()): string {
  return ledgerDocName(at)
}
