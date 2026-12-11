import type { FastifyInstance } from 'fastify'
import { ApiError, ok, sendError } from '../response.js'
import {
  previewTrends,
  publishRecord, backfillAbTest,
  approveFeishuRun, rejectFeishuRun, regenerateFeishuRun, reopenFeishuApproval,
  publishFeishuRun, backfillFeishuRun,
  recordFeishuPublish, recheckFeishuRun, ensureDailyLedgerTable, getAutomationStatus,
  profileChoices,
  checkAllLogins, listManualSessions, deleteManualSession, clearManualSessions,
} from '../services/automation.js'

/** 自动化执行器接口：全部调用真实服务层，失败由 sendError 统一返回明确原因 */
export async function automationRoutes(app: FastifyInstance): Promise<void> {
  const idOf = (req: { params: unknown }): string => (req.params as { id: string }).id
  const bodyOf = (req: { body: unknown }): Record<string, any> => (req.body || {}) as Record<string, any>

  // 试采：按页面填的关键词真搜一轮（榜单采集已下线），把数据回给页面
  app.post('/api/automation/trends/preview', async (req, reply) => {
    try {
      const body = bodyOf(req)
      return ok(await previewTrends({
        platforms: body.platforms,
        keywords: body.keywords,
        limit: body.limit,
        sort: body.sort,
        time: body.time,
        type: body.type,
      }))
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/automation/publish-records/:id/publish', async (req, reply) => {
    try { return ok(await publishRecord(idOf(req))) } catch (error) { return sendError(reply, error) }
  })
  app.post('/api/automation/ab-tests/:id/backfill', async (req, reply) => {
    try { return ok(backfillAbTest(idOf(req))) } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/automation/feishu/approve', async (req, reply) => {
    const body = bodyOf(req)
    try {
      return ok(await approveFeishuRun(
        String(body.runId || ''),
        body.version === undefined ? undefined : Number(body.version),
      ))
    } catch (error) { return sendError(reply, error) }
  })
  app.post('/api/automation/feishu/reject', async (req, reply) => {
    try { return ok(await rejectFeishuRun(String(bodyOf(req).runId || ''))) } catch (error) { return sendError(reply, error) }
  })
  // 对成片不满意：按原脚本/卖点重新排队生成，出来再推一张新审批卡
  app.post('/api/automation/feishu/regenerate', async (req, reply) => {
    try { return ok(await regenerateFeishuRun(String(bodyOf(req).runId || ''))) } catch (error) { return sendError(reply, error) }
  })
  // 审批超时挂起后：成片还在，重新开一个审批窗口并重推卡片（不重新生成）
  app.post('/api/automation/feishu/reopen', async (req, reply) => {
    try { return ok(await reopenFeishuApproval(String(bodyOf(req).runId || ''))) } catch (error) { return sendError(reply, error) }
  })
  app.post('/api/automation/feishu/publish', async (req, reply) => {
    const body = bodyOf(req)
    const runId = String(body.runId || '')
    // 前端人工回填了链接就落库；没有链接时才走平台发布执行器
    if (body.url && body.platform) {
      try {
        return ok(recordFeishuPublish(runId, String(body.platform), String(body.url), String(body.source || 'manual')))
      } catch (error) { return sendError(reply, error); return }
    }
    try { return ok(await publishFeishuRun(runId)) } catch (error) { return sendError(reply, error) }
  })
  app.post('/api/automation/feishu/backfill', async (req, reply) => {
    try { return ok(await backfillFeishuRun(String(bodyOf(req).runId || ''))) } catch (error) { return sendError(reply, error) }
  })
  app.post('/api/automation/feishu/recheck', async (req, reply) => {
    const body = bodyOf(req)
    try {
      return ok(await recheckFeishuRun(String(body.runId || ''), String(body.platform || '')))
    } catch (error) { return sendError(reply, error) }
  })
  app.post('/api/automation/feishu/table', async (_req, reply) => {
    // 「建表」= 拿今天的台账：当天已经建过就复用同一张（一天一张），跨天才新建。
    // 以前这里无条件 createFeishuTable，点两次就两份同名文档。
    try { return ok(await ensureDailyLedgerTable()) } catch (error) { return sendError(reply, error) }
  })
  app.get('/api/automation/feishu/profile-choices', async (_req, reply) => {
    try { return ok(await profileChoices()) } catch (error) { return sendError(reply, error) }
  })
  // 流程一：全平台登录态（页面「登录状态」面板与机器人手动触发共用）
  app.get('/api/automation/manual/login-status', async (_req, reply) => {
    try { return ok(await checkAllLogins()) } catch (error) { return sendError(reply, error) }
  })
  // 流程一：待处理会话（页面可看到「有几轮在等你飞书确认」）
  app.get('/api/automation/manual/sessions', async (_req, reply) => {
    try { return ok({ items: listManualSessions() }) } catch (error) { return sendError(reply, error) }
  })
  // 会话清理：单条删除 / 批量清掉已结束的；只操作当前租户的 settings
  app.delete('/api/automation/manual/sessions/:id', async (req, reply) => {
    try {
      const removed = deleteManualSession(idOf(req))
      if (!removed) throw new ApiError(404, '会话不存在或已被删除')
      return ok({ removed })
    } catch (error) { return sendError(reply, error) }
  })
  app.post('/api/automation/manual/sessions/clear', async (req, reply) => {
    try {
      const onlyFinished = bodyOf(req).onlyFinished !== false
      return ok({ removed: clearManualSessions(onlyFinished) })
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/automation/status', async (_req, reply) => {
    try { return ok(getAutomationStatus()) } catch (error) { return sendError(reply, error) }
  })
}
