
import { db } from '../db.js'
import { listEntities } from '../modules/data/index.js'

export interface EngagementMetrics {
  videoId: string
  views: number
  likes: number
  comments: number
  shares: number
  gmv: number
  orders: number
  engagementRate: number // (likes+comments+shares) / views * 100
  conversionRate: number // orders / views * 100
  cpm: number // cost per mille: gmv / views * 1000
  cpe: number // cost per engagement: gmv / (likes+comments+shares)
  grade: 'A' | 'B' | 'C' | 'D'
}

export interface MonetizationFunnel {
  views: number
  clicks: number
  orders: number
  gmv: number
  viewToClickRate: number // clicks / views
  clickToOrderRate: number // orders / clicks
  viewToOrderRate: number // orders / views
  avgOrderValue: number // gmv / orders
}

export interface EngagementInsight {
  lowEngagementVideos: Array<{ videoId: string; title: string; engagementRate: number; suggestion: string }>
  topPerformers: Array<{ videoId: string; title: string; gmv: number; engagementRate: number }>
  autoActions: string[]
}

/** 计算单条视频的互动指标 */
export function computeEngagementMetrics(videoId: string): EngagementMetrics {
  const row = db.prepare(`
    SELECT
      SUM(views) AS views, SUM(likes) AS likes, SUM(comments) AS comments,
      SUM(shares) AS shares, SUM(gmv) AS gmv
    FROM analytics_snapshots WHERE video_id = ?
  `).get(videoId) as any

  const views = Number(row?.views) || 0
  const likes = Number(row?.likes) || 0
  const comments = Number(row?.comments) || 0
  const shares = Number(row?.shares) || 0
  const gmv = Number(row?.gmv) || 0

  // 订单数从 data JSON 中提取
  const dataRows = db.prepare('SELECT data FROM analytics_snapshots WHERE video_id = ?').all(videoId) as Array<{ data: string }>
  let orders = 0
  for (const r of dataRows) {
    try {
      const data = JSON.parse(r.data)
      orders += Number(data.orders) || 0
    } catch { /* ignore */ }
  }

  const interactions = likes + comments + shares
  const engagementRate = views > 0 ? (interactions / views) * 100 : 0
  const conversionRate = views > 0 ? (orders / views) * 100 : 0
  const cpm = views > 0 ? (gmv / views) * 1000 : 0
  const cpe = interactions > 0 ? gmv / interactions : 0

  let grade: EngagementMetrics['grade'] = 'D'
  if (engagementRate >= 5 && gmv > 0) grade = 'A'
  else if (engagementRate >= 3 && gmv > 0) grade = 'B'
  else if (engagementRate >= 1) grade = 'C'

  return {
    videoId,
    views,
    likes,
    comments,
    shares,
    gmv,
    orders,
    engagementRate: Math.round(engagementRate * 100) / 100,
    conversionRate: Math.round(conversionRate * 100) / 100,
    cpm: Math.round(cpm * 100) / 100,
    cpe: Math.round(cpe * 100) / 100,
    grade,
  }
}

/** 变现漏斗分析 */
export function computeFunnel(videoId: string): MonetizationFunnel {
  const metrics = computeEngagementMetrics(videoId)
  // clicks 估算：views * 行业平均点击率（实际应从平台 API 获取真实点击数据）
  const clicks = Math.round(metrics.views * 0.03) // 3% 点击率估算

  return {
    views: metrics.views,
    clicks,
    orders: metrics.orders,
    gmv: metrics.gmv,
    viewToClickRate: metrics.views > 0 ? (clicks / metrics.views) * 100 : 0,
    clickToOrderRate: clicks > 0 ? (metrics.orders / clicks) * 100 : 0,
    viewToOrderRate: metrics.conversionRate,
    avgOrderValue: metrics.orders > 0 ? metrics.gmv / metrics.orders : 0,
  }
}

/** 互动洞察：低互动视频 + 优质视频 + 自动建议 */
export function getEngagementInsights(days = 7): EngagementInsight {
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString()

  // 获取所有有快照的视频
  const rows = db.prepare(`
    SELECT DISTINCT video_id FROM analytics_snapshots
    WHERE captured_at >= ? AND video_id != ''
  `).all(cutoff) as Array<{ video_id: string }>

  const lowEngagementVideos: EngagementInsight['lowEngagementVideos'] = []
  const topPerformers: EngagementInsight['topPerformers'] = []

  for (const { video_id } of rows) {
    const metrics = computeEngagementMetrics(video_id)

    // 获取视频标题
    const video = listEntities('videos', { where: 'id = ?', params: [video_id], page: 1, pageSize: 1 })
    const title = (video.list?.[0] as any)?.title || '未命名'

    if (metrics.engagementRate < 1 && metrics.views > 100) {
      lowEngagementVideos.push({
        videoId: video_id,
        title,
        engagementRate: metrics.engagementRate,
        suggestion: metrics.views > 1000
          ? '互动率偏低，建议优化钩子或投流加热'
          : '曝光量较低，建议检查发布时间或话题标签',
      })
    }

    if (metrics.gmv > 0) {
      topPerformers.push({
        videoId: video_id,
        title,
        gmv: metrics.gmv,
        engagementRate: metrics.engagementRate,
      })
    }
  }

  topPerformers.sort((a, b) => b.gmv - a.gmv)

  const autoActions: string[] = []
  if (lowEngagementVideos.length > 0) {
    autoActions.push(`${lowEngagementVideos.length} 条视频互动率低于 1%，建议自动评论引导互动`)
  }
  if (topPerformers.length > 0) {
    autoActions.push(`${topPerformers[0].title} GMV 最高 ¥${topPerformers[0].gmv}，建议加大投放`)
  }
  if (lowEngagementVideos.length > 3) {
    autoActions.push('低互动视频较多，建议开启自动互动：定时点赞 + 评论引导')
  }

  return {
    lowEngagementVideos: lowEngagementVideos.slice(0, 10),
    topPerformers: topPerformers.slice(0, 10),
    autoActions,
  }
}
