
import { db } from '../db.js'
import { ApiError } from '../response.js'
import { listEntities } from '../modules/data/index.js'

export interface AccountProfile {
  accountId: string
  platform: string
  accountName: string
  totalVideos: number
  totalViews: number
  totalGmv: number
  avgEngagementRate: number
  bestCategory: string
  bestVideoTitle: string
  bestVideoGmv: number
  trend: 'rising' | 'stable' | 'declining'
  contentTypes: Array<{ type: string; count: number; gmv: number }>
}

export interface AttributionResult {
  topVideos: Array<{ videoId: string; title: string; platform: string; gmv: number; views: number; gmvPerView: number }>
  platformAttribution: Array<{ platform: string; gmv: number; views: number; conversionRate: number }>
  categoryAttribution: Array<{ category: string; gmv: number; count: number }>
  contentTypeAttribution: Array<{ type: string; gmv: number; avgViews: number }>
}

/** 构建单个账号画像 */
export function buildAccountProfile(accountId: string): AccountProfile {
  const account = listEntities('publish_accounts', { where: 'id = ?', params: [accountId], page: 1, pageSize: 1 })
  const acc = account.list?.[0] as any
  if (!acc) throw new ApiError(404, '账号不存在')

  const platform = String(acc.platform || '')
  const accountName = String(acc.name || acc.accountName || '未命名账号')

  // 从 analytics_snapshots 聚合该账号的数据
  const rows = db.prepare(`
    SELECT
      video_id,
      SUM(views) AS views,
      SUM(likes) AS likes,
      SUM(comments) AS comments,
      SUM(shares) AS shares,
      SUM(gmv) AS gmv
    FROM analytics_snapshots
    WHERE account_id = ?
    GROUP BY video_id
  `).all(accountId) as any[]

  const totalVideos = rows.length
  const totalViews = rows.reduce((s, r) => s + (Number(r.views) || 0), 0)
  const totalGmv = rows.reduce((s, r) => s + (Number(r.gmv) || 0), 0)
  const totalInteractions = rows.reduce((s, r) => s + (Number(r.likes) || 0) + (Number(r.comments) || 0) + (Number(r.shares) || 0), 0)
  const avgEngagementRate = totalViews > 0 ? (totalInteractions / totalViews) * 100 : 0

  // 最佳视频
  const bestVideo = rows.reduce((best, r) => {
    const gmv = Number(r.gmv) || 0
    return gmv > (best?.gmv || 0) ? r : best
  }, null as any)

  const bestVideoRow = bestVideo ? db.prepare('SELECT title FROM videos WHERE id = ?').get(String(bestVideo.video_id)) as any : null

  // 趋势判断：最近 7 天 vs 前 7 天
  const now = Date.now()
  const recentRow = db.prepare(`
    SELECT SUM(gmv) AS gmv FROM analytics_snapshots
    WHERE account_id = ? AND captured_at >= ?
  `).get(accountId, new Date(now - 7 * 86400_000).toISOString()) as any
  const previousRow = db.prepare(`
    SELECT SUM(gmv) AS gmv FROM analytics_snapshots
    WHERE account_id = ? AND captured_at >= ? AND captured_at < ?
  `).get(accountId, new Date(now - 14 * 86400_000).toISOString(), new Date(now - 7 * 86400_000).toISOString()) as any

  const recentGmv = Number(recentRow?.gmv) || 0
  const previousGmv = Number(previousRow?.gmv) || 0
  let trend: AccountProfile['trend'] = 'stable'
  if (recentGmv > previousGmv * 1.2) trend = 'rising'
  else if (recentGmv < previousGmv * 0.8) trend = 'declining'

  // 内容类型分布（从视频 category 字段）
  const contentTypes: AccountProfile['contentTypes'] = []
  for (const row of rows) {
    const video = db.prepare('SELECT JSON_EXTRACT(data, \'$.category\') AS category, type FROM videos WHERE id = ?').get(String(row.video_id)) as any
    const type = String(video?.category || video?.type || '通用')
    const existing = contentTypes.find((c) => c.type === type)
    if (existing) {
      existing.count++
      existing.gmv += Number(row.gmv) || 0
    } else {
      contentTypes.push({ type, count: 1, gmv: Number(row.gmv) || 0 })
    }
  }
  contentTypes.sort((a, b) => b.gmv - a.gmv)

  return {
    accountId,
    platform,
    accountName,
    totalVideos,
    totalViews,
    totalGmv,
    avgEngagementRate: Math.round(avgEngagementRate * 100) / 100,
    bestCategory: (() => {
      if (!bestVideo) return '通用'
      const row = db.prepare('SELECT JSON_EXTRACT(data, \'$.category\') AS category FROM videos WHERE id = ?').get(String(bestVideo.video_id)) as any
      return String(row?.category || '通用')
    })(),
    bestVideoTitle: String(bestVideoRow?.title || '无'),
    bestVideoGmv: Number(bestVideo?.gmv) || 0,
    trend,
    contentTypes,
  }
}

/** 归因分析：哪条视频/哪个平台/哪个品类贡献最多 GMV */
export function attributionAnalysis(days = 30): AttributionResult {
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString()

  // Top videos by GMV
  const topVideoRows = db.prepare(`
    SELECT video_id, SUM(gmv) AS gmv, SUM(views) AS views
    FROM analytics_snapshots
    WHERE captured_at >= ? AND video_id != ''
    GROUP BY video_id
    ORDER BY gmv DESC
    LIMIT 20
  `).all(cutoff) as any[]

  const topVideos = topVideoRows.map((r) => {
    const video = db.prepare('SELECT title FROM videos WHERE id = ?').get(String(r.video_id)) as any
    const account = db.prepare('SELECT platform FROM publish_accounts WHERE id = (SELECT account_id FROM analytics_snapshots WHERE video_id = ? LIMIT 1)').get(String(r.video_id)) as any
    return {
      videoId: String(r.video_id),
      title: String(video?.title || '未命名'),
      platform: String(account?.platform || 'unknown'),
      gmv: Number(r.gmv) || 0,
      views: Number(r.views) || 0,
      gmvPerView: Number(r.views) > 0 ? Math.round((Number(r.gmv) / Number(r.views)) * 1000) / 1000 : 0,
    }
  })

  // Platform attribution
  const platformRows = db.prepare(`
    SELECT platform, SUM(gmv) AS gmv, SUM(views) AS views, COUNT(DISTINCT video_id) AS videos
    FROM analytics_snapshots
    WHERE captured_at >= ? AND video_id != ''
    GROUP BY platform
    ORDER BY gmv DESC
  `).all(cutoff) as any[]

  const platformAttribution = platformRows.map((r) => ({
    platform: String(r.platform || 'unknown'),
    gmv: Number(r.gmv) || 0,
    views: Number(r.views) || 0,
    conversionRate: Number(r.views) > 0 ? Math.round((Number(r.gmv) / Number(r.views)) * 10000) / 100 : 0,
  }))

  // Category attribution（category 存于 videos.data JSON，无独立列）
  const categoryRows = db.prepare(`
    SELECT JSON_EXTRACT(v.data, '$.category') AS category, SUM(s.gmv) AS gmv, COUNT(DISTINCT s.video_id) AS count
    FROM analytics_snapshots s
    JOIN videos v ON s.video_id = v.id
    WHERE s.captured_at >= ? AND s.video_id != ''
    GROUP BY category
    ORDER BY gmv DESC
  `).all(cutoff) as any[]

  const categoryAttribution = categoryRows.map((r) => ({
    category: String(r.category || '通用'),
    gmv: Number(r.gmv) || 0,
    count: Number(r.count) || 0,
  }))

  // Content type attribution
  const contentTypeRows = db.prepare(`
    SELECT v.type, SUM(s.gmv) AS gmv, AVG(s.views) AS avgViews, COUNT(DISTINCT s.video_id) AS count
    FROM analytics_snapshots s
    JOIN videos v ON s.video_id = v.id
    WHERE s.captured_at >= ? AND s.video_id != ''
    GROUP BY v.type
    ORDER BY gmv DESC
  `).all(cutoff) as any[]

  const contentTypeAttribution = contentTypeRows.map((r) => ({
    type: String(r.type || 'create'),
    gmv: Number(r.gmv) || 0,
    avgViews: Math.round(Number(r.avgViews) || 0),
  }))

  return { topVideos, platformAttribution, categoryAttribution, contentTypeAttribution }
}

/** 所有账号画像列表 */
export function listAccountProfiles(): AccountProfile[] {
  const accounts = listEntities('publish_accounts', { page: 1, pageSize: 100 }).list as any[]
  return accounts
    .filter((a) => a.connected)
    .map((a) => {
      try {
        return buildAccountProfile(String(a.id))
      } catch {
        return null
      }
    })
    .filter((p): p is AccountProfile => p !== null)
}
