interface Bucket {
  hits: number[]
}

const buckets = new Map<string, Bucket>()

interface RateRule {
  /** 窗口长度（毫秒） */
  windowMs: number
  /** 窗口内最大请求数 */
  max: number
}

const DEFAULT_RULE: RateRule = { windowMs: 60_000, max: 300 }
const RULES: Array<{ test: (url: string) => boolean; rule: RateRule }> = [
  {
    test: (url) => /^\/api\/auth\/(login|setup)(\?|$)/.test(url),
    rule: { windowMs: 5 * 60_000, max: 20 },
  },
  {
    test: (url) => /^\/api\/settings\/models\/test(\?|$)/.test(url)
      || /^\/api\/analytics\/collect(\?|$)/.test(url)
      || /^\/api\/automation\//.test(url),
    rule: { windowMs: 60_000, max: 30 },
  },
  {
    // 烧 LLM token 的脚本辅助接口：单次输入已限长，调用频率也要单独压低，
    // 否则登录租户可一分钟刷几百次把 token 额度烧光。
    test: (url) => /^\/api\/video\/script\/(hooks|check|publish-copy)(\?|$)/.test(url)
      || /^\/api\/video\/clone\/rewrite(\?|$)/.test(url),
    rule: { windowMs: 60_000, max: 30 },
  },
]

function ruleFor(url: string): RateRule {
  return RULES.find((entry) => entry.test(url))?.rule || DEFAULT_RULE
}

/** 返回 true 表示允许通过；false 表示应回复 429 */
export function allowRequest(ip: string, url: string): boolean {
  const path = url.split('?')[0]
  const rule = ruleFor(path)
  const key = `${ip}:${path}`
  const now = Date.now()
  let bucket = buckets.get(key)
  if (!bucket) {
    bucket = { hits: [] }
    buckets.set(key, bucket)
  }
  while (bucket.hits.length && bucket.hits[0] <= now - rule.windowMs) bucket.hits.shift()
  if (bucket.hits.length >= rule.max) return false
  bucket.hits.push(now)
  return true
}

/** 定时清理长期不动的桶，避免 Map 随 IP 无限增长 */
export function pruneRateLimit(): void {
  const cutoff = Date.now() - 10 * 60_000
  for (const [key, bucket] of buckets) {
    bucket.hits = bucket.hits.filter((t) => t > cutoff)
    if (!bucket.hits.length) buckets.delete(key)
  }
}
