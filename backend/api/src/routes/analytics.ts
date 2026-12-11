import type { FastifyInstance } from 'fastify'
import { ok, sendError } from '../response.js'
import { getOverview, listRecords, listVideoMetrics, startCollectTask } from '../services/analytics.js'
import { computeEngagementMetrics, computeFunnel, getEngagementInsights } from '../services/engagement.js'
import { buildAccountProfile, attributionAnalysis, listAccountProfiles } from '../services/account-profile.js'

/** 数据回收 / 分析：所有数字都来自 analytics_snapshots 真实快照 */
export async function analyticsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/analytics/overview', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      const days = Math.min(365, Math.max(1, Math.floor(Number(q.days) || 7)))
      return ok(getOverview(days))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/analytics/records', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      return ok(listRecords({
        platform: q.platform || undefined,
        page: Math.max(1, Math.floor(Number(q.page) || 1)),
        pageSize: Math.min(100, Math.max(1, Math.floor(Number(q.pageSize) || 20))),
      }))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/analytics/videos/:id', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      const q = req.query as Record<string, string>
      const result = listVideoMetrics(
        id,
        Math.max(1, Math.floor(Number(q.page) || 1)),
        Math.min(100, Math.max(1, Math.floor(Number(q.pageSize) || 100))),
      )
      return ok({ videoId: id, ...result })
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/analytics/collect', async (_req, reply) => {
    try {
      return ok(startCollectTask())
    } catch (error) { return sendError(reply, error) }
  })

  // 互动指标计算（AiToEarn）：互动率/转化率/CPM/CPE
  app.get('/api/analytics/engagement/:videoId', async (req, reply) => {
    try {
      const { videoId } = req.params as { videoId: string }
      return ok(computeEngagementMetrics(videoId))
    } catch (error) { return sendError(reply, error) }
  })

  // 变现漏斗分析（AiToEarn）：播放→点击→下单→GMV
  app.get('/api/analytics/funnel/:videoId', async (req, reply) => {
    try {
      const { videoId } = req.params as { videoId: string }
      return ok(computeFunnel(videoId))
    } catch (error) { return sendError(reply, error) }
  })

  // 互动洞察（AiToEarn）：低互动视频 + 优质视频 + 自动建议
  app.get('/api/analytics/engagement-insights', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      return ok(getEngagementInsights(Number(q.days) || 7))
    } catch (error) { return sendError(reply, error) }
  })

  // Easel 账号画像
  app.get('/api/analytics/account-profiles', async (_req, reply) => {
    try {
      return ok(listAccountProfiles())
    } catch (error) { return sendError(reply, error) }
  })

  // Easel 单个账号画像
  app.get('/api/analytics/account-profile/:accountId', async (req, reply) => {
    try {
      const { accountId } = req.params as { accountId: string }
      return ok(buildAccountProfile(accountId))
    } catch (error) { return sendError(reply, error) }
  })

  // Easel 归因分析
  app.get('/api/analytics/attribution', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      return ok(attributionAnalysis(Number(q.days) || 30))
    } catch (error) { return sendError(reply, error) }
  })
}
