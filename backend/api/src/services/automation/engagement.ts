import crypto from 'node:crypto'
import { ApiError } from '../../response.js'
import { nowIso } from '../../ids.js'
import { getEntity, insertEntity, listEntities, updateEntity } from '../../modules/data/index.js'
import { db, getSetting } from '../../db.js'
import { runtime } from '../../platform-config.js'
import { sumByVideoId } from '../analytics.js'
import {
  loginInfo, loginStart, loginStartQrcode, loginVerify, loginStatus, loginLogout,
  qrcodePng, searchRaw, runCli, type ItemSearchOptions,
} from '../../modules/analysis/index.js'
import { safeFetch } from '../../security.js'
import { humanizeFeishu } from './feishu-errors.js'

/**
 * 互动 / 数据自动化：关键词搜爆款（searchTrends）、试采（previewTrends）、采集账号登录、A/B 数据回填。
 * 采集能力全部来自内嵌的 OpenMediaCrawl 适配器；第三方榜单采集与代理已整体下线。
 * fetchJson / num / rowsOf 为本模块与 publish.ts、analytics.ts 共享的工具函数。
 */

export async function fetchJson(url: string, init: RequestInit, timeoutMs = 15000): Promise<any> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await safeFetch(url, { ...init, signal: controller.signal, headers: { Accept: 'application/json', ...(init.headers || {}) } })
    const text = await res.text()
    let payload: any
    try { payload = text ? JSON.parse(text) : {} } catch { throw new ApiError(502, `上游接口返回的不是 JSON（HTTP ${res.status}）`) }
    // 飞书的字段是 msg 不是 message；漏掉它会把「99991672 缺权限」降级成「HTTP 400」
    if (!res.ok) throw new ApiError(502, humanizeFeishu(payload?.error?.message || payload?.msg || payload?.message || `上游接口 HTTP ${res.status}`))
    return payload
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof Error && error.name === 'AbortError') throw new ApiError(504, '上游接口超时')
    throw new ApiError(502, error instanceof Error ? error.message : '上游接口不可用')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 飞书专用：飞书的业务错误是 **HTTP 200 + code !== 0**，fetchJson 不会抛。
 * 调用方只看到 data 为空，就很容易把它们误判成「飞书没返回 xxx」（真实案例：
 * 创建数据表 body 少包一层 table，飞书回 1254001 WrongRequestBody，页面却显示
 * 「飞书没有返回 table_id」）。这里统一拦下来，翻成中文再抛。
 */
export async function fetchFeishuJson(url: string, init: RequestInit, timeoutMs = 15000): Promise<any> {
  const payload = await fetchJson(url, init, timeoutMs)
  const code = Number(payload?.code ?? 0)
  if (code && (payload?.msg || payload?.error)) {
    throw new ApiError(502, humanizeFeishu(`飞书返回 ${code}：${payload?.msg || payload?.error?.message || '未知错误'}`))
  }
  return payload
}

export function rowsOf(payload: any): any[] {
  if (Array.isArray(payload)) return payload
  const data = payload?.data ?? payload
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.items)) return data.items
  if (Array.isArray(data?.list)) return data.list
  if (Array.isArray(data?.trends)) return data.trends
  if (Array.isArray(data?.records)) return data.records
  return []
}

/**
 * 平台统一标识：只认有搜索通道的 3 个平台（抖音/小红书/快手）。
 * B站、微博、视频号等既搜不到爆款，也不在带货投放范围内，不做别名映射。
 * TikTok 已于 2026-12 下线，不再做别名映射。
 */
export function normalizeTrendPlatform(raw: unknown): string {
  const value = String(raw ?? '').trim().toLowerCase()
  if (!value) return 'douyin'
  const aliases: Record<string, string> = {
    xhs: 'xiaohongshu', rednote: 'xiaohongshu', xiaohongshu: 'xiaohongshu', '小红书': 'xiaohongshu',
    dy: 'douyin', douyin: 'douyin', '抖音': 'douyin',
    ks: 'kuaishou', kuaishou: 'kuaishou', '快手': 'kuaishou',
  }
  return aliases[value] || value
}

export function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** 各平台支持的登录方式与当前登录态（前端「采集账号登录」面板） */
export async function trendsLoginInfo(): Promise<any> {
  return loginInfo()
}

/** 开始登录：method = qrcode | sms | cookie；sms 需 phone，cookie 需 cookie 字符串 */
export async function trendsLoginStart(params: { platform: string; method: string; phone?: string; cookie?: string }): Promise<any> {
  if (params.method === 'qrcode') return loginStartQrcode(params.platform)
  return loginStart(params)
}

/** 短信登录第二步：提交验证码 */
export async function trendsLoginVerify(params: { platform: string; code: string }): Promise<any> {
  return loginVerify(params)
}

/** 查询某平台登录态 */
export async function trendsLoginStatus(platform: string): Promise<any> {
  return loginStatus(platform)
}

/** 退出登录 */
export async function trendsLoginLogout(platform: string): Promise<any> {
  return loginLogout(platform)
}

/** 扫码登录的二维码图片（PNG 字节） */
export async function trendsQrcodePng(platform: string): Promise<Buffer> {
  return qrcodePng(platform)
}

/** 采集筛选的合法取值：试采页面、机器人配置、定时任务共用同一套口径 */
export const TREND_SORT_VALUES = ['popular', 'latest', 'general'] as const
export const TREND_TIME_VALUES = ['day', 'week', 'half_year', 'all'] as const
export const TREND_TYPE_VALUES = ['video', 'image', 'all'] as const

export type TrendSort = (typeof TREND_SORT_VALUES)[number]
export type TrendTime = (typeof TREND_TIME_VALUES)[number]
export type TrendType = (typeof TREND_TYPE_VALUES)[number]

/** 旧配置/旧请求没有这些字段时统一回落：最热 · 一周内 · 视频 */
export function normalizeTrendFilter(filter: 'sort', raw: unknown): TrendSort
export function normalizeTrendFilter(filter: 'time', raw: unknown): TrendTime
export function normalizeTrendFilter(filter: 'type', raw: unknown): TrendType
export function normalizeTrendFilter(
  filter: 'sort' | 'time' | 'type',
  raw: unknown,
): TrendSort | TrendTime | TrendType {
  const values = filter === 'sort' ? TREND_SORT_VALUES : filter === 'time' ? TREND_TIME_VALUES : TREND_TYPE_VALUES
  const value = String(raw ?? '').trim()
  return (values as readonly string[]).includes(value)
    ? (value as TrendSort | TrendTime | TrendType)
    : (filter === 'sort' ? 'popular' : filter === 'time' ? 'week' : 'video')
}

/** 关键词搜爆款的参数：筛选尽量下推给平台，本地只做兜底排序 */
export interface SearchViralParams extends ItemSearchOptions {
  keyword: string
  /** 单平台（兼容旧调用）；'all' 或空表示全部平台 */
  platform?: string
  /** 多选平台，优先于 platform */
  platforms?: string[]
  /** 是否把结果写进爆款库（trend_items），默认 true */
  save?: boolean
}

const SEARCH_PLATFORM_LABEL: Record<string, string> = { xhs: '小红书', douyin: '抖音', kuaishou: '快手' }

/** 把采集内核的英文错误翻成能照着做的中文：搜索类报错九成是没登录 */
function humanizeSearchError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error || '搜索失败')
  if (/AUTH_REQUIRED|需要登录|AUTH_EXPIRED|登录态/i.test(text)) {
    return '搜索需要先登录采集账号 → 到「设置 → 采集账号登录」扫码后再试'
  }
  if (/timeout|超时/i.test(text)) return '搜索超时，稍后重试或减少条数'
  if (/RATE_LIMIT|频繁|风控|验证码/i.test(text)) return '被平台限流，换时间再试或配采集代理'
  return text
}

/** 采集内核归一化 Item → 前端 TrendItem；stats 在 row.stats 里，作者是对象不是字符串 */
function mapSearchRow(row: any, platform: string): Record<string, any> {
  const stats = row.stats || {}
  const media = Array.isArray(row.media) ? row.media : []
  const video = media.find((m: any) => m && m.type === 'video') || media[0] || {}
  const author = row.author
  const views = num(stats.views ?? row.views ?? row.playCount)
  const likes = num(stats.likes ?? row.likes ?? row.diggCount)
  const comments = num(stats.comments ?? row.comments)
  const collects = num(stats.collects ?? row.collects)
  const shares = num(stats.shares ?? row.shares)
  const title = String(row.title || row.text || row.desc || '').trim()
  const sourceUrl = String(row.url || row.link || '')
  const nativeId = String(row.id || '').trim()
  // 实体 ID 走全局校验 /^[a-zA-Z0-9_-]{1,64}$/，冒号会被判「ID 格式不合法」导致整批静默丢库，
  // 所以平台前缀用下划线连接；原生 id 里若混进其他字符先剔掉，剔空才回退哈希
  const safeNative = nativeId.replace(/[^a-zA-Z0-9_-]/g, '')
  return {
    // 平台作品 id 做主键：重复搜索同一条会覆盖而不是堆一堆重复行
    id: safeNative
      ? `${platform}_${safeNative}`.slice(0, 64)
      : crypto.createHash('sha256').update(`${platform}|${title}|${sourceUrl}`).digest('hex').slice(0, 20),
    itemId: nativeId,
    title,
    platform,
    category: String(row.category || ''),
    cover: String(row.cover || row.image || ''),
    author: String(author?.name || author?.nickname || row.ownerName || ''),
    authorUrl: String(author?.url || ''),
    views,
    likes,
    comments,
    collects,
    shares,
    growth: num(row.growth ?? row.growthRate),
    duration: Math.round(num(video.duration ?? row.duration)),
    tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
    // heat 保持「平台热度 / 采集内核回落成点赞数」的既有口径；
    // 0-100 的爆款指数单独放 viral，只在爆款视频页排序和展示
    heat: likes,
    viral: viralScore({ views, likes, comments, collects, shares }),
    capturedAt: nowIso(),
    /** 平台发布时间（爆款的时间窗按它筛，不能用抓取时间） */
    publishedAt: String(row.created_at || row.publishedAt || ''),
    sourceUrl,
    // 采集结果里的媒体直链：前端可直接预览/下载；过期时仍可用 sourceUrl 走 item download
    videoUrl: String(video.url || video.playUrl || ''),
  }
}

/**
 * 爆款指数 0-100：播放量贡献 60 分（1 亿≈60），互动率贡献 40 分（10%≈40）。
 * 抖音搜索结果常缺 play_count，此时用点赞量兜底估一个量级，至少还能排序。
 */
export function viralScore(m: { views: number; likes: number; comments: number; collects: number; shares: number }): number {
  const views = m.views > 0 ? m.views : m.likes * 30
  const engagement = m.likes + m.comments * 2 + m.collects * 2 + m.shares * 3
  const viewScore = Math.min(60, (Math.log10(Math.max(views, 1)) / 8) * 60)
  const rate = views > 0 ? engagement / views : 0
  const rateScore = Math.min(40, rate * 400)
  return Math.max(0, Math.min(100, Math.round(viewScore + rateScore)))
}

/** 把搜到的爆款写进 trend_items（同 id 覆盖），供爆款库与机器人流水线复用 */
export function saveViralItems(items: Array<Record<string, any>>): number {
  let saved = 0
  for (const item of items) {
    try {
      insertEntity('trend_items', item, String(item.id))
    } catch (error) {
      if (error instanceof ApiError && error.code === 409) {
        try {
          updateEntity('trend_items', String(item.id), item)
        } catch (inner) {
          // 覆盖失败不能连带整批中断：留日志，其余条目继续入库
          console.warn(`[trends] 覆盖失败 ${item.id}：`, inner instanceof Error ? inner.message : inner)
          continue
        }
      } else {
        // 以前这里直接 continue，ID 不合法等问题全被吞掉，页面只看到「本轮结果 20 / 爆款库 0」
        console.warn(`[trends] 入库失败 ${item.id}：`, error instanceof Error ? error.message : error)
        continue
      }
    }
    saved += 1
  }
  return saved
}

/**
 * 爆款库保留策略：超过「设置 → 数据管理 → 爆款库保留天数」的记录直接删掉。
 * 保留期是用户自己的设置（租户库 app 配置，默认 7 天，最长 30 天），不再走管理端平台配置。
 * captured_at 是 trend_items 的物理列，ISO 字符串按字典序比较等价于按时间比较。
 */
export function purgeOldTrends(): number {
  const app = getSetting<Record<string, any>>('app', {})
  const days = Math.min(30, Math.max(1, Math.round(Number(app.trendRetentionDays) || 7)))
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString()
  const result = db.prepare(
    "DELETE FROM trend_items WHERE captured_at IS NOT NULL AND captured_at <> '' AND captured_at < ?",
  ).run(cutoff)
  return Number(result.changes) || 0
}

/**
 * 库里已有的爆款主键：重复采集时要把这些排除掉，只把「新」视频给页面/流水线。
 * 直接按分页扫 id（trend_items 通常几百条，两三页就扫完），读失败时当空集处理。
 */
function existingTrendIds(): Set<string> {
  const ids = new Set<string>()
  try {
    for (let page = 1; page <= 20; page += 1) {
      const res = listEntities('trend_items', { page, pageSize: 100 })
      for (const row of res.list) ids.add(String(row.id))
      if (page * 100 >= Number(res.total) || !res.list.length) break
    }
  } catch {
    // 库读不了不影响搜索本身，只是没法去重
  }
  return ids
}

/**
 * 关键词搜爆款视频：按平台并发调用内嵌的 OpenMediaCrawl。
 * 排序 / 时间窗 / 类型（视频）直接下推给抖音、小红书，拉回来就是「最热 · 一周内 · 视频」。
 *
 * 库里已有的视频会整体排除：多次采集同一关键词时，自动把抓取深度翻倍往后翻页，
 * 直到凑满 limit 条「新」视频（池子最大 100）；平台没有更多新视频时返回空并明确提示。
 */
export async function searchTrends(params: SearchViralParams): Promise<any[]> {
  const keyword = params.keyword
  const requested = params.platforms?.length
    ? params.platforms
    : params.platform && params.platform !== 'all'
      ? [params.platform]
      // 「全部平台」真的搜所有平台，而不是只搜 xhs（否则登录了别的平台也搜不到）
      : ['xhs', 'douyin', 'kuaishou']
  const platforms = [...new Set(requested.map((p) => (p === 'xiaohongshu' ? 'xhs' : p)))]
  const want = Math.min(100, Math.max(1, Number(params.limit) || runtime.searchLimit))
  const seen = existingTrendIds()
  const errors: string[] = []
  let crawled = 0
  const results: any[] = await Promise.all(
    platforms.map(async (p) => {
      try {
        let pool = want
        let fresh: any[] = []
        // 库里已有的排在前面：想要 want 条新的，就得往后翻页。抓取深度逐轮翻倍，池子封顶 100
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const rows = await searchRaw(p, keyword, { ...params, limit: pool })
          const mapped = rows.map((row: any) => mapSearchRow(row, p))
          crawled += mapped.length
          fresh = mapped.filter((it: any) => !seen.has(String(it.id)))
          if (fresh.length >= want || pool >= 100) break
          pool = Math.min(100, pool * 2)
        }
        return fresh.slice(0, want)
      } catch (error) {
        // 单平台失败（未登录/被反爬）不阻断其他平台；全失败时把原因一起给前端
        errors.push(`${SEARCH_PLATFORM_LABEL[p] || p}：${humanizeSearchError(error)}`)
        return []
      }
    }),
  )
  const items = results.flatMap((r) => (Array.isArray(r) ? r : []))
  if (!items.length) {
    if (errors.length) {
      throw new ApiError(502, `没搜到结果 —— ${errors.slice(0, 3).join('；')}`)
    }
    if (crawled > 0) {
      throw new ApiError(404, `这次搜到的 ${crawled} 条都已经入过库，没有新视频 —— 换个关键词，或把排序改成「最新」、时间窗放宽再试`)
    }
    throw new ApiError(404, '没有找到匹配的爆款视频，换个关键词或放宽时间窗试试')
  }
  // 快手不支持服务端排序，这里统一按爆款指数兜底排一遍
  items.sort((a, b) => (b.viral || 0) - (a.viral || 0))
  return items
}

/**
 * 采集内核登录态。抖音/快手/小红书的推荐流要求登录，
 * 未登录时内核报 AUTH_REQUIRED；这里先问一句，能把「搜不到」和「没登录」分开说清楚。
 */
export async function trendLoginState(platform: string): Promise<{ logged: boolean; who?: string }> {
  const crawl = platform === 'xiaohongshu' ? 'xhs' : platform
  try {
    // 登录态查询很快，用短超时；默认 120s 会把整轮采集卡死
    const env: any = await runCli([crawl, 'auth', 'status', '--quiet'], { timeoutMs: 25000 })
    const user = env?.data?.user || {}
    return { logged: Boolean(env?.data?.logged_in), who: String(user.nickname || user.name || '') }
  } catch {
    return { logged: false }
  }
}

/** 有采集内核搜索通道的平台：只保留带货用得上的这 3 个（B站/微博没有搜索通道） */
const CRAWL_SEARCH_PLATFORMS = new Set(['xhs', 'douyin', 'kuaishou'])

const TREND_PLATFORM_LABEL: Record<string, string> = {
  douyin: '抖音', xiaohongshu: '小红书', kuaishou: '快手',
}

/** 关键词切分：和正式流程同一口径（中英文逗号、顿号、空白都算分隔） */
export function splitTrendKeywords(raw: unknown): string[] {
  return String(raw ?? '')
    .split(/[,，、\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * 试采：按页面填的关键词真搜一轮，把搜到的爆款直接回给页面。
 * 榜单采集已下线，试采只走采集内核的关键词搜索；排序/时间窗/内容类型由页面传入，
 * 旧调用方没传时回落「最热 · 一周内 · 视频」。
 * 「采集数量」= 每个平台 × 每个关键词抓多少条（默认 20），不做热度门槛；
 * 不抓评论内容。
 */
export async function previewTrends(params: {
  platforms?: unknown
  keywords?: unknown
  limit?: unknown
  sort?: unknown
  time?: unknown
  type?: unknown
} = {}): Promise<{
  platforms: Array<{ platform: string; label: string; ok: boolean; fetched: number; inserted: number; source: string; fallback?: boolean; searched?: boolean; error?: string }>
  items: Array<{ title: string; platform: string; label: string; heat: number; url: string; cover: string; capturedAt: string }>
  samples: Array<{ title: string; platform: string; label: string; heat: number; url: string; cover: string; capturedAt: string }>
  fetched: number
  matched: number
  keywords: string[]
  limit: number
  sort: TrendSort
  time: TrendTime
  type: TrendType
  note: string
}> {
  const sort = normalizeTrendFilter('sort', params.sort) as TrendSort
  const time = normalizeTrendFilter('time', params.time) as TrendTime
  const type = normalizeTrendFilter('type', params.type) as TrendType
  const platforms = [...new Set((Array.isArray(params.platforms) ? params.platforms : []).map((p) => normalizeTrendPlatform(p)).filter(Boolean))]
  if (!platforms.length) throw new ApiError(400, '先勾选至少一个采集平台再试采')
  const keywords = splitTrendKeywords(params.keywords)
  if (!keywords.length) throw new ApiError(400, '先填关键词再试采，例如「防晒衣」或「防晒,面膜」')
  const limit = Math.min(100, Math.max(1, Number(params.limit) || 20))

  const searchedIds = new Set<string>()
  const runs = await Promise.all(
    platforms.map(async (platform) => {
      const crawlPlatform = platform === 'xiaohongshu' ? 'xhs' : platform
      const label = TREND_PLATFORM_LABEL[platform] || platform
      if (!CRAWL_SEARCH_PLATFORMS.has(crawlPlatform)) {
        return { platform, label, ok: false, fetched: 0, inserted: 0, source: '', searched: true, error: '该平台没有关键词搜索通道，只能搜抖音/小红书/快手' }
      }
      try {
        const merged = new Map<string, Record<string, any>>()
        for (const kw of keywords.slice(0, 3)) {
          const found = await searchTrends({
            keyword: kw, platforms: [crawlPlatform], sort, time, type, limit,
          })
          for (const item of found) merged.set(String(item.id), item)
        }
        const items = [...merged.values()]
        items.forEach((i) => searchedIds.add(String(i.id)))
        return { platform, label, ok: true, fetched: items.length, inserted: saveViralItems(items), source: 'crawl:search', searched: true }
      } catch (error) {
        return { platform, label, ok: false, fetched: 0, inserted: 0, source: '', searched: true, error: error instanceof Error ? error.message : '搜索失败' }
      }
    }),
  )

  // 从爆款库读回（含之前搜过的历史数据），本轮搜索结果优先
  let pool: Array<Record<string, any>> = []
  try {
    pool = listEntities('trend_items', { page: 1, pageSize: 200 }).list
  } catch {
    pool = []
  }
  const toItem = (t: Record<string, any>) => ({
    title: String(t.title || ''),
    platform: normalizeTrendPlatform(t.platform),
    label: TREND_PLATFORM_LABEL[normalizeTrendPlatform(t.platform)] || String(t.platform || ''),
    heat: num(t.heat),
    url: String(t.sourceUrl || ''),
    cover: String(t.cover || ''),
    capturedAt: String(t.capturedAt || ''),
  })
  const filtered = pool
    .filter((t) => platforms.includes(normalizeTrendPlatform(t.platform)))
    // searchTrends 已把库里已有的排除，这里只认本轮真搜到的新条目；
    // 不再按标题包含关键词捞旧数据，否则每次试采看到的还是同一批老面孔
    .filter((t) => searchedIds.has(String(t.id)))
    .sort((a, b) => (num(b.viral) || num(b.heat)) - (num(a.viral) || num(a.heat)))

  // 每个平台每个关键词抓 limit 条，多平台时列表总长按上限放大，别把别的平台的结果截掉
  const okPlatforms = runs.filter((r) => r.ok).length || 1
  const items = filtered.slice(0, limit * okPlatforms).map(toItem)
  // 命中 0 条时给一份「未经关键词/热度过滤」的样本，让人能看出库里到底有什么
  const samples = items.length
    ? []
    : pool
      .filter((t) => platforms.includes(normalizeTrendPlatform(t.platform)))
      .sort((a, b) => (num(b.viral) || num(b.heat)) - (num(a.viral) || num(a.heat)))
      .slice(0, 10)
      .map(toItem)

  const fetched = runs.reduce((sum, r) => sum + r.fetched, 0)
  const failed = runs.filter((r) => !r.ok && r.error)
  const sortLabel = { popular: '最热', latest: '最新', general: '综合' }[sort]
  const timeLabel = { day: '一天内', week: '一周内', half_year: '半年内', all: '不限时间' }[time]
  const typeLabel = { video: '视频', image: '图文', all: '全部内容' }[type]
  const note = `关键词「${keywords.join('、')}」按平台真搜（${timeLabel}${sortLabel}${typeLabel}，每平台每词 ${limit} 条，库里已有的已排除），本轮新抓到 ${fetched} 条`
    + (failed.length ? `；${failed.map((r) => `${r.label}：${r.error}`).join('；')}` : '')

  return { platforms: runs, items, samples, fetched, matched: filtered.length, keywords, limit, sort, time, type, note }
}

/** 从 analytics_snapshots 按 videoId 回填，没有真实快照就保持原样 */
export function backfillAbTest(id: string): Record<string, any> {
  const test = getEntity('ab_tests', id)
  const variants: Array<Record<string, any>> = Array.isArray(test.variants) ? [...test.variants] : []
  if (!variants.length) throw new ApiError(400, 'A/B 测试没有配置变体')
  let backfilled = 0
  const next = variants.map((variant) => {
    const videoId = String(variant.videoId || '')
    if (!videoId) return variant
    const stats = sumByVideoId(videoId)
    if (!stats.count) return variant
    backfilled += 1
    const conversionRate = stats.views > 0 ? stats.orders / stats.views : 0
    const metrics = {
      views: stats.views,
      likes: stats.likes,
      comments: stats.comments,
      shares: stats.shares,
      gmv: stats.gmv,
      orders: stats.orders,
      conversionRate,
      checkedAt: nowIso(),
    }
    return { ...variant, ...metrics, metrics }
  })
  if (backfilled > 0) updateEntity('ab_tests', id, { variants: next })
  return { ...getEntity('ab_tests', id), backfilled }
}
