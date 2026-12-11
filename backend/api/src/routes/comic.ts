import type { FastifyInstance } from 'fastify'
import { ApiError, ok, sendError } from '../response.js'
import { startComicJob, generateProductPlan, generateProductScene, createPlanJob, getPlanJob } from '../modules/workflows/index.js'
import { currentUserId } from '../tenant.js'
import { getTask, listTasks, taskToBusiness } from '../modules/jobs/index.js'
import { newId } from '../ids.js'
import { resolveModel } from '../modules/ai/index.js'

/**
 * 漫剧生成路由
 *
 * 流程：sourceText → LLM剧本拆解 → 角色一致性 → 分镜生成 → 漫画面板 → TTS配音 → FFmpeg合成
 * 参照 ArcReel 的全链路编排模式，用本项目的适配器体系重写
 */

export async function comicRoutes(app: FastifyInstance): Promise<void> {
  // POST /api/comic/generate — 生成漫剧
  app.post('/api/comic/generate', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const sourceText = String(body.sourceText || '').trim()
      if (!sourceText) throw new ApiError(400, '请提供带货脚本或商品卖点')

      const modelId = body.modelId as string | undefined
      const duration = Number(body.duration) || 60
      const style = body.style ? String(body.style) : undefined
      const clipSeconds = Number(body.clipSeconds) || undefined
      const ratio = String(body.ratio || '9:16')
      const resolution = body.resolution ? String(body.resolution) : undefined
      const ttsModelId = body.ttsModelId as string | undefined
      const imageModelId = body.imageModelId as string | undefined
      const videoModelId = body.videoModelId as string | undefined
      const voice = body.voice as string | undefined
      const cloneModelId = body.cloneModelId as string | undefined
      const avatarUrl = String(body.avatarUrl || '').trim()
      const productId = String(body.productId || '').trim()
      const addSubtitle = Boolean(body.addSubtitle)
      const characterConsistency = Boolean(body.characterConsistency)

      // 提交前校验：图片模型必配，视频模型选了就按同类型解析
      resolveModel('image', imageModelId)
      if (videoModelId) resolveModel('video', videoModelId)
      if (cloneModelId) resolveModel('voice-clone', cloneModelId)

      const taskId = newId('task')

      startComicJob({
        sourceText,
        modelId,
        duration,
        style,
        clipSeconds,
        ratio,
        resolution,
        ttsModelId,
        imageModelId,
        videoModelId,
        voice,
        cloneModelId,
        avatarUrl,
        productId,
        addSubtitle,
        characterConsistency,
        taskId,
      })

      return ok({ taskId, message: '漫剧生成任务已提交' })
    } catch (error) { return sendError(reply, error) }
  })

  // POST /api/comic/product-scene — 商品详情 → 一个可拍的场景偏好（不生成完整剧本）
  app.post('/api/comic/product-scene', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const productId = String(body.productId || '').trim()
      if (!productId) throw new ApiError(400, '请先从商品库选择商品')
      resolveModel('llm', body.modelId as string | undefined)
      return ok(await generateProductScene({
        productId,
        modelId: body.modelId as string | undefined,
        currentScene: String(body.currentScene || '').trim().slice(0, 500),
      }))
    } catch (error) { return sendError(reply, error) }
  })

  // POST /api/comic/product-plan/jobs — 后台出策划，前端轮询；慢模型不会再撞浏览器/nginx 超时
  app.post('/api/comic/product-plan/jobs', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const productId = String(body.productId || '').trim()
      if (!productId) throw new ApiError(400, '请先从商品库选择商品')
      resolveModel('llm', body.modelId as string | undefined)
      return ok(createPlanJob({
        productId,
        modelId: body.modelId as string | undefined,
        duration: Number(body.duration) || 60,
        sceneDesc: String(body.sceneDesc || '').trim(),
        style: body.style ? String(body.style) : undefined,
      }, currentUserId()))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/comic/product-plan/jobs/:id', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      return ok(getPlanJob(id, currentUserId()))
    } catch (error) { return sendError(reply, error) }
  })

  // POST /api/comic/auto-generate — 商品库商品 → 策划 → 短剧任务
  // 商品名/图片/链接一律不再取客户端传值：手填的信息模型没法核实，写出来的卖点是编的。
  app.post('/api/comic/auto-generate', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const productId = String(body.productId || '').trim()
      if (!productId) throw new ApiError(400, '请先从商品库选择商品')
      const sceneDesc = String(body.sceneDesc || '').trim()
      const modelId = body.modelId as string | undefined
      const duration = Number(body.duration) || 60
      const style = body.style ? String(body.style) : undefined
      const clipSeconds = Number(body.clipSeconds) || undefined
      const ratio = String(body.ratio || '9:16')
      const resolution = body.resolution ? String(body.resolution) : undefined
      const ttsModelId = body.ttsModelId as string | undefined
      const imageModelId = body.imageModelId as string | undefined
      const videoModelId = body.videoModelId as string | undefined
      const voice = body.voice as string | undefined
      const cloneModelId = body.cloneModelId as string | undefined
      const avatarUrl = String(body.avatarUrl || '').trim()
      const addSubtitle = Boolean(body.addSubtitle)
      const characterConsistency = Boolean(body.characterConsistency)

      // 模型校验必须在 LLM 之前：图片模型没配时，先花一次语言模型额度写完剧本
      // 再报「未配置图片模型」，白等一轮又白花钱。
      resolveModel('image', imageModelId)
      if (videoModelId) resolveModel('video', videoModelId)
      if (cloneModelId) resolveModel('voice-clone', cloneModelId)

      // 前端把策划结果带回来了就直接用（用户可能改过台词），否则现生成一份
      let sourceText = String(body.script || '').trim()
      let episodes = Array.isArray(body.episodes) ? body.episodes : undefined
      let productName = ''
      if (!sourceText || !episodes?.length) {
        const plan = await generateProductPlan({ productId, modelId, duration, sceneDesc, style })
        productName = plan.productName
        if (!sourceText) sourceText = plan.script
        if (!episodes?.length) episodes = plan.episodes
      }
      if (!sourceText.trim()) throw new ApiError(502, '策划模型没有产出可用脚本')

      const taskId = newId('task')
      startComicJob({
        sourceText,
        episodes,
        modelId,
        duration,
        style,
        clipSeconds,
        ratio,
        resolution,
        ttsModelId,
        imageModelId,
        videoModelId,
        voice,
        cloneModelId,
        avatarUrl,
        productId,
        addSubtitle,
        characterConsistency,
        taskId,
      })

      return ok({
        taskId,
        productName,
        message: '带货策划已生成，短剧任务已提交',
      })
    } catch (error) { return sendError(reply, error) }
  })

  // GET /api/comic/tasks — 查询漫剧任务列表（统一任务表，形状适配给前端）
  app.get('/api/comic/tasks', async (req, reply) => {
    try {
      const result = listTasks('comic')
      return ok({ tasks: result.list.map(taskToBusiness) })
    } catch (error) { return sendError(reply, error) }
  })

  // GET /api/comic/tasks/:id — 查询单个漫剧任务详情
  app.get('/api/comic/tasks/:id', async (req, reply) => {
    try {
      const taskId = String((req.params as { id: string }).id)
      return ok({ task: taskToBusiness(getTask(taskId)) })
    } catch (error) { return sendError(reply, error) }
  })

  // GET /api/comic/tasks/:id/status — 查询任务进度
  app.get('/api/comic/tasks/:id/status', async (req, reply) => {
    try {
      const taskId = String((req.params as { id: string }).id)
      const task = getTask(taskId)
      return ok({
        taskId,
        status: task.status,
        progress: task.progress,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      })
    } catch (error) { return sendError(reply, error) }
  })
}