
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ApiError, ok, sendError } from '../response.js'
import { storeBuffer } from '../storage.js'
import { assertSafeOutboundUrl } from '../security.js'
import { getTask, listTasks, cancelTask, deleteTask } from '../modules/jobs/index.js'
import { startDecompose, decomposeSummaryOf, detectReaVideoAvailability } from '../modules/workflows/index.js'

/** 拆解入参：JSON 与 multipart 共用，视频文件走 multipart 的 video 字段 */
async function readDecomposeInput(req: FastifyRequest): Promise<Record<string, any>> {
  const contentType = String(req.headers['content-type'] || '')
  if (!/^multipart\/form-data/i.test(contentType)) return (req.body || {}) as Record<string, any>

  const body: Record<string, any> = {}
  // 视频必须**在循环里**读成 buffer：先攒 part 再 toBuffer 会被 busboy 背压卡死
  // （请求永远不结束，前端一直转圈，最终 ECONNRESET）。只关心 video 字段，其它文件丢掉内容。
  for await (const part of req.parts()) {
    if (part.type !== 'file') {
      body[part.fieldname] = String(part.value ?? '')
      continue
    }
    const buffer = await part.toBuffer()
    if (part.fieldname !== 'video') continue
    // 视频本体落当前租户的 uploads 目录，媒体服务访问不到本服务时靠它走上传通道
    const stored = storeBuffer('uploads', buffer, part.filename)
    body.relPath = stored.rel
    body.sourceName = part.filename
  }
  // FormData 里布尔值是字符串，"false" 直接透传会被当成 true
  if (typeof body.vlm === 'string' && (body.vlm === 'true' || body.vlm === 'false')) body.vlm = body.vlm === 'true'
  if (typeof body.autoScript === 'string' && (body.autoScript === 'true' || body.autoScript === 'false')) body.autoScript = body.autoScript === 'true'
  return body
}

export async function decomposeRoutes(app: FastifyInstance): Promise<void> {
  // 能力探测：拆解页据此提示「未安装 / 缺 ffmpeg / 未配视觉模型」，
  // 而不是提交任务后才失败。路径避开 /:id，防止被参数路由吃掉。
  app.get('/api/rea-video/health', async (_req, reply) => {
    try { return ok(detectReaVideoAvailability()) } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/video/decompose', async (req, reply) => {
    try {
      const body = await readDecomposeInput(req)
      const videoUrl = body.videoUrl ? String(body.videoUrl) : ''
      const relPath = body.relPath ? String(body.relPath) : ''
      if (!videoUrl && !relPath) throw new ApiError(400, '请上传视频文件，或提供视频地址')
      // 视频地址只允许公网 http/https：这条入参进的是服务端出站请求，
      // 本机/内网地址在这里就挡掉，别等 worker 里才发现（message 也更说人话）
      if (videoUrl) {
        if (!/^https?:\/\//i.test(videoUrl)) throw new ApiError(400, '视频地址只支持 http / https')
        try { assertSafeOutboundUrl(videoUrl) } catch {
          throw new ApiError(400, '视频地址必须是公网可访问的地址（不支持内网 / 本机地址）')
        }
      }

      const task = startDecompose({
        ...(videoUrl ? { videoUrl } : { relPath }),
        lang: body.lang ? String(body.lang) : undefined,
        ...(body.vlm === undefined ? {} : { vlm: Boolean(body.vlm) }),
        autoScript: Boolean(body.autoScript),
        category: body.category ? String(body.category) : undefined,
        style: body.style ? String(body.style) : undefined,
        durationSec: body.duration ? Number(body.duration) : undefined,
        modelId: body.modelId ? String(body.modelId) : undefined,
        productId: body.productId ? String(body.productId) : undefined,
      })
      return ok({ id: task.id, status: task.status })
    } catch (error) { return sendError(reply, error) }
  })

  // 任务列表：拆解记录与其它任务同表，按 kind 过滤
  app.get('/api/video/decompose', async (req, reply) => {
    try {
      const query = req.query as Record<string, string>
      const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20))
      const page = Math.max(1, Number(query.page) || 1)
      const { list, total } = listTasks('decompose', undefined, pageSize, (page - 1) * pageSize)
      return ok({
        list: list.map((task) => ({
          id: task.id,
          status: task.status,
          progress: task.progress,
          title: task.data?.title || task.data?.sourceUrl || '视频拆解',
          stage: task.data?.stage || '',
          errorMessage: task.error || task.data?.errorMessage || '',
          shotCount: task.data?.shotCount || 0,
          duration: task.data?.duration || 0,
          methods: task.data?.methods || {},
          sourceUrl: task.data?.sourceUrl || '',
          createdAt: task.createdAt,
        })),
        total,
        page,
        pageSize,
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/video/decompose/:id', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      const task = getTask(id)
      if (task.kind !== 'decompose') throw new ApiError(404, '拆解任务不存在')
      return ok({
        id: task.id,
        status: task.status,
        progress: task.progress,
        stage: task.data?.stage || '',
        errorMessage: task.error || task.data?.errorMessage || '',
        title: task.data?.title || '',
        sourceUrl: task.data?.sourceUrl || '',
        script: task.data?.script || null,
        result: decomposeSummaryOf(task),
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/video/decompose/:id/cancel', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      const task = getTask(id)
      if (task.kind !== 'decompose') throw new ApiError(404, '拆解任务不存在')
      cancelTask(id)
      return ok({ id, canceled: true })
    } catch (error) { return sendError(reply, error) }
  })

  app.delete('/api/video/decompose/:id', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      const task = getTask(id)
      if (task.kind !== 'decompose') throw new ApiError(404, '拆解任务不存在')
      deleteTask(id)
      return ok({ id, deleted: true })
    } catch (error) { return sendError(reply, error) }
  })
}
