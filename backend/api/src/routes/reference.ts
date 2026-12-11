import type { FastifyInstance } from 'fastify'
import { ApiError, ok, sendError } from '../response.js'
import { currentUserId } from '../tenant.js'
import { getEntity } from '../modules/data/index.js'
import {
  cancelReferenceJob,
  createReferenceJob,
  getReferenceJob,
} from '../modules/workflows/index.js'
import {
  deleteReferenceAnalysis,
  listReferenceAnalyses,
  saveReferenceAnalysis,
} from '../modules/analysis/index.js'
import {
  decomposeCostume,
  composeCharacter,
  fetchImageSource,
  listPortraitReferences,
  listPoseReferences,
  type AccessoryMode,
} from '../modules/workflows/index.js'

export async function referenceRoutes(app: FastifyInstance): Promise<void> {
  /** 参考拆解库：跨设备/清缓存后可恢复的公共列表 */
  app.get('/api/reference/analyses', async (_req, reply) => {
    try { return ok(listReferenceAnalyses()) } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/reference/analyses', async (req, reply) => {
    try { return ok(saveReferenceAnalysis(req.body)) } catch (error) { return sendError(reply, error) }
  })

  app.delete('/api/reference/analyses/:id', async (req, reply) => {
    try {
      deleteReferenceAnalysis(String((req.params as Record<string, string>)?.id || ''))
      return ok({ deleted: true })
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 人物参考列表（角色参考库 ▸ 人物参考）。
   *
   * 平台侧的人物图片选择器要能直接选参考素材，而子应用里那 1499 条只存在于它自己的
   * catalog.json：浏览器拿整份目录太重、也拿不到分页与搜索，所以这里给一个只读分页接口。
   */
  app.get('/api/reference/portraits', async (req, reply) => {
    try {
      const q = (req.query || {}) as Record<string, string>
      return ok(listPortraitReferences({
        query: q.query,
        category: q.category,
        page: Number(q.page) || 1,
        pageSize: Number(q.pageSize) || 24,
      }))
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 姿势参考列表（角色参考库 ▸ 姿势参考）。
   * 视频创作页要在站内选一个动作合成人物上身图，不能直接读子应用的整份 catalog；
   * 返回正面缩略图/原图，点选后把原图 URL 传给 /api/reference/compose。
   */
  app.get('/api/reference/poses', async (req, reply) => {
    try {
      const q = (req.query || {}) as Record<string, string>
      return ok(listPoseReferences({
        query: q.query,
        category: q.category,
        page: Number(q.page) || 1,
        pageSize: Number(q.pageSize) || 24,
      }))
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 上传服装图 或 选商品库商品图，拆解成白底平铺参考图。
   * 商品图由服务端按 productId 读取，前端不用处理跨域/CDN 鉴权；
   * 拆解结果自动写入图片素材库（type=costume）。
   */
  app.post('/api/reference/decompose', async (req, reply) => {
    try {
      const contentType = String(req.headers['content-type'] || '')
      if (!/^multipart\/form-data/i.test(contentType)) throw new ApiError(415, '请以表单方式上传图片')
      let image: Buffer | null = null
      let filename = 'costume-upload.png'
      let modelId = ''
      let accessories: AccessoryMode = 'keep'
      let productId = ''
      let productImageIndex = 0
      let imageUrl = ''
      let name = ''
      // multipart 必须在循环内把 part 读成 buffer，先攒 part 再读会被背压卡死
      for await (const part of req.parts()) {
        if (part.type !== 'file') {
          const value = String(part.value ?? '')
          if (part.fieldname === 'modelId') modelId = value
          if (part.fieldname === 'name') name = value
          if (part.fieldname === 'productId') productId = value
          if (part.fieldname === 'productImageIndex') productImageIndex = Number(value) || 0
          if (part.fieldname === 'imageUrl') imageUrl = value
          if (part.fieldname === 'accessories') accessories = value === 'remove' ? 'remove' : 'keep'
          continue
        }
        const buffer = await part.toBuffer()
        // 兼容项目统一的 file 字段名与本接口原先约定的 image 字段
        if (part.fieldname !== 'image' && part.fieldname !== 'file') continue
        if (buffer.length > 25 * 1024 * 1024) throw new ApiError(413, '单张图片不能超过 25MB')
        image = buffer
        filename = part.filename || filename
      }
      // 没上传文件时退回商品库：只认当前租户 products 表里登记过的图
      if (!image?.length && productId) {
        const product = getEntity('products', productId) as Record<string, any> | null
        if (!product) throw new ApiError(404, '商品不存在')
        const images = Array.isArray(product.images) ? product.images : []
        const source = String(images[productImageIndex] || images[0] || '')
        if (!source) throw new ApiError(400, '这个商品没有可用的商品图，请手动上传')
        image = await fetchImageSource(source)
        filename = `product-${productId}.png`
        if (!name) name = String(product.name || '') || '商品服装拆解'
      }
      // 视频创作页传的是核验后的商品图 URL：服务端下载，前端不用处理跨域
      if (!image?.length && imageUrl) {
        image = await fetchImageSource(imageUrl)
        if (!name) name = '商品服装拆解'
      }
      if (!image?.length) throw new ApiError(400, '请选择要拆解的服装图片')
      const result = await decomposeCostume({
        buffer: image,
        filename,
        modelId: modelId || undefined,
        accessories,
        name,
      })
      return ok(result)
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 内嵌参考库（整站嵌入的原应用）走这条：浏览器把选中的本地参考图直接传上来。
   * 优点是不用信任前端传来的 URL，也不用让后端读第三方静态目录；文件按字段序号对应 kinds。
   */
  app.post('/api/reference/compose-files', async (req, reply) => {
    try {
      const parsed = await readComposePayload(req)
      const result = await composeCharacter(parsed)
      return ok(result)
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 平台内合成人物上身图：参考图已经在素材库/静态目录里，传 URL 即可。
   * 顺序固定：姿势参考 → 服饰参考 → 人物参考，和角色参考库一键生图共用同一套提示词。
   */
  app.post('/api/reference/compose', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const references = Array.isArray(body.references) ? body.references : []
      if (!references.length) throw new ApiError(400, '请提供参考图')
      if (references.length > 8) throw new ApiError(400, '参考图最多 8 张')
      const allowed = new Set(['pose', 'costume', 'character'])
      const parsed = references.map((item: any) => {
        const kind = String(item?.kind || '')
        const url = String(item?.url || '').trim()
        if (!allowed.has(kind)) throw new ApiError(400, '参考图类型只能是 pose / costume / character')
        if (!url) throw new ApiError(400, '参考图缺少 URL')
        return { kind: kind as 'pose' | 'costume' | 'character', url }
      })
      const result = await composeCharacter({
        references: parsed,
        modelId: body.modelId ? String(body.modelId) : undefined,
        extraPrompt: body.extraPrompt ? String(body.extraPrompt).slice(0, 2000) : undefined,
        size: body.size ? String(body.size) : undefined,
        quality: ['auto', 'low', 'medium', 'high'].includes(String(body.quality)) ? String(body.quality) : undefined,
      })
      return ok(result)
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 同上，但不等出图：立刻返回任务 id，前端轮询状态。
   * 用于「一键生图」——用户切页面/关页面都不会打断生成，结果照样进素材库。
   */
  app.post('/api/reference/jobs', async (req, reply) => {
    try {
      const parsed = await readComposePayload(req)
      return ok(createReferenceJob(parsed, currentUserId()))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/reference/jobs/:id', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      return ok(getReferenceJob(id, currentUserId()))
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/reference/jobs/:id/cancel', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      return ok(cancelReferenceJob(id, currentUserId()))
    } catch (error) { return sendError(reply, error) }
  })

  async function readComposePayload(req: any): Promise<{
    references: Array<{ kind: 'pose' | 'costume' | 'character'; buffer: Buffer; filename: string }>
    modelId?: string
    extraPrompt?: string
    size?: string
    quality?: string
  }> {
    {
      const contentType = String(req.headers['content-type'] || '')
      if (!/^multipart\/form-data/i.test(contentType)) throw new ApiError(415, '请以表单方式上传图片')
      const files: Array<{ index: number; buffer: Buffer; filename: string }> = []
      let kinds: string[] = []
      let modelId = ''
      let extraPrompt = ''
      let size = ''
      let quality = ''
      // multipart 必须在循环内 await part.toBuffer()，先攒 part 再读会被背压卡死
      for await (const part of req.parts()) {
        if (part.type !== 'file') {
          const value = String(part.value ?? '')
          if (part.fieldname === 'kinds') {
            try { kinds = JSON.parse(value) } catch { throw new ApiError(400, '参考类型格式不合法') }
          }
          if (part.fieldname === 'modelId') modelId = value
          if (part.fieldname === 'extraPrompt') extraPrompt = value
          if (part.fieldname === 'size') size = value
          // 画质只接受四个明确档位，避免把任意字符串透给上游
          if (part.fieldname === 'quality' && ['auto', 'low', 'medium', 'high'].includes(value)) quality = value
          continue
        }
        const match = part.fieldname.match(/^file(\d+)$/)
        if (!match) continue
        const buffer = await part.toBuffer()
        if (!buffer.length) continue
        if (buffer.length > 25 * 1024 * 1024) throw new ApiError(413, '单张参考图不能超过 25MB')
        files.push({ index: Number(match[1]), buffer, filename: part.filename || `reference-${match[1]}.png` })
      }
      if (!files.length) throw new ApiError(400, '请至少上传一张参考图')
      if (files.length > 8) throw new ApiError(400, '参考图最多 8 张')
      files.sort((a, b) => a.index - b.index)
      if (!Array.isArray(kinds) || kinds.length !== files.length) throw new ApiError(400, '参考图类型数量不匹配')
      const references = files.map((file, i) => {
        const kind = String(kinds[i] || '')
        if (!['pose', 'costume', 'character'].includes(kind)) throw new ApiError(400, '不支持的参考类型')
        return { kind: kind as 'pose' | 'costume' | 'character', buffer: file.buffer, filename: file.filename }
      })
      return {
        references,
        modelId: modelId || undefined,
        extraPrompt: extraPrompt || undefined,
        size: size || undefined,
        quality: quality || undefined,
      }
    }
  }

}
