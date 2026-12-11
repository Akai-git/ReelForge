import type { FastifyInstance } from 'fastify'
import { ApiError, ok, sendError } from '../response.js'
import { startLocalVideoJob } from '../modules/workflows/index.js'
import { newId } from '../ids.js'

/**
 * MoneyPrinterTurbo 风格的视频生成路由
 *
 * 流程：topic/script → LLM脚本 → 素材匹配 → TTS配音 → FFmpeg渲染
 * 所有外部 API 调用走本项目的适配器体系
 */

export async function localVideoRoutes(app: FastifyInstance): Promise<void> {
  /** 与前端 el-input-number 的 10-120 秒保持一致，后端仍兜底，挡住直接调 API 的越界值 */
  const clampDuration = (raw: unknown): number => Math.min(120, Math.max(10, Number(raw) || 60))
  const MAX_BATCH = 20

  // POST /api/videos/local-generate — 生成本地视频
  app.post('/api/videos/local-generate', async (req, reply) => {
  try {
    const body = (req.body || {}) as Record<string, any>
    const topic = String(body.topic || '').trim()
    if (!topic) throw new ApiError(400, '请提供话题或关键词')

    const modelId = body.modelId as string | undefined
    const duration = clampDuration(body.duration)
    const ratio = String(body.ratio || '9:16')
    const ttsModelId = body.ttsModelId as string | undefined
    const voice = body.voice as string | undefined
    const addSubtitle = Boolean(body.addSubtitle)

    const taskId = newId('task')

    startLocalVideoJob({
      topic,
      script: body.script || undefined,
      modelId,
      duration,
      ratio,
      ttsModelId,
      voice,
      addSubtitle,
      taskId,
      productImageUrl: body.productImageUrl || undefined,
      characterImageUrl: body.characterImageUrl || undefined,
      category: body.category || undefined,
      style: body.style || undefined,
    })

    return ok({ taskId, message: '本地视频生成任务已提交' })
  } catch (error) { return sendError(reply, error) }
})

// POST /api/videos/local-generate/batch — 批量生成本地视频
app.post('/api/videos/local-generate/batch', async (req, reply) => {
  try {
    const body = (req.body || {}) as Record<string, any>
    const items = Array.isArray(body.items) ? body.items : []
    if (!items.length) throw new ApiError(400, '请提供至少一个生成任务')
    if (items.length > MAX_BATCH) throw new ApiError(400, `单次最多提交 ${MAX_BATCH} 个生成任务`)

    const results: string[] = []
    for (const item of items) {
      const topic = String(item.topic || '').trim()
      if (!topic) continue
      const taskId = newId('task')
      startLocalVideoJob({
        topic,
        script: item.script || undefined,
        modelId: item.modelId,
        duration: clampDuration(item.duration),
        ratio: String(item.ratio || '9:16'),
        ttsModelId: item.ttsModelId,
        voice: item.voice,
        addSubtitle: Boolean(item.addSubtitle),
        taskId,
        productImageUrl: item.productImageUrl || undefined,
        characterImageUrl: item.characterImageUrl || undefined,
        category: item.category || undefined,
        style: item.style || undefined,
      })
      results.push(taskId)
    }

    return ok({ taskIds: results, count: results.length, message: `已提交 ${results.length} 个本地视频生成任务` })
  } catch (error) { return sendError(reply, error) }
})
}