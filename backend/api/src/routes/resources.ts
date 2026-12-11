import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { FastifyInstance } from 'fastify'
import { ApiError, ok, sendError } from '../response.js'
import { getEntity, insertEntity, listEntities, updateEntity, deleteEntity } from '../modules/data/index.js'
import { storeBuffer, publicUrl, requireStoredPath, removeStored, resignStoredUrl, isStoredImageUrl } from '../storage.js'
import { newId } from '../ids.js'
import { enqueue } from '../modules/jobs/index.js'
import { callLlm } from '../modules/ai/index.js'
import { hasDefaultModel } from '../modules/ai/index.js'
import { detectProductPlatform, extractProductFromHtml, mirrorImages, looksLikeProductPage } from '../modules/analysis/index.js'
import {
  detectClawAvailability,
  verifyClawSession,
  search1688ByKeyword,
  search1688ByImage,
  search1688Similar,
  collect1688Offers,
  readClawHistory,
  listCollectedRuns,
  readCollectedRun,
  deleteCollectedRun,
  clawHome,
  loginClaw,
  clawQrPath,
} from '../modules/analysis/index.js'
import { safeFetch } from '../security.js'
import { productLinkHint } from '../modules/analysis/index.js'
import { readXlsx } from '../services/xlsx-reader.js'

/** 商品图只接受外部 http(s) 或本站 uploads 下的真实图片；其余字段一律不落库。 */
function cleanProductImages(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => String(item || '').trim())
    .filter((item) => !!item && (/^https?:\/\//i.test(item) || isStoredImageUrl(item)))
    .slice(0, 20)
}
import { assertProductHeader, parseProductRows, productDedupeKey } from '../modules/analysis/index.js'
import {
  deleteProductAnalysesForProduct,
  findProductAnalysis,
  resolveProductIdentity,
} from '../modules/analysis/index.js'


const execFileAsync = promisify(execFile)

/**
 * 音色参考音频必须同时满足三家声音复刻的规格，入库即三家通用：
 * - 时长 10–60 秒：下限来自 MiniMax（明确「不低于 10 秒」），上限来自阿里（「最长不超过 60 秒」），
 *   火山 V3 文档未写明确时长范围，按 10MB 约束；
 * - 体积 ≤10MB：火山与阿里都是 10MB 上限，MiniMax 20MB 更宽；
 * - 格式 mp3 / wav / m4a：火山（wav/mp3/ogg/m4a/aac/pcm）、阿里（wav/mp3/m4a）、
 *   MiniMax（mp3/m4a/wav）的交集，收 ogg/aac/flac 等于绑死某一家；
 * - 采样率 ≥16kHz：阿里硬性要求，Kokoro 样音都是 24kHz。
 */
const VOICE_MIN_DURATION_SEC = 10
const VOICE_MAX_DURATION_SEC = 60
const VOICE_MIN_SAMPLE_RATE = 16000
const VOICE_MAX_BYTES = 10 * 1024 * 1024
const VOICE_SAMPLE_FORMAT_EXTS = ['mp3', 'wav', 'm4a']

interface AudioProbe {
  /** 秒；0 表示没读到 */
  duration: number
  /** Hz；0 表示没读到 */
  sampleRate: number
  /** 声道数；0 表示没读到 */
  channels: number
  /** ffprobe 的真实容器名，可能是逗号分隔的多个别名（如 mov,mp4,m4a,...） */
  formatName: string
}

/**
 * 一次 ffprobe 读出时长、采样率、声道与真实容器。
 * 返回 null 表示完全无法探测（文件损坏 / ffprobe 不可用）——
 * 由调用方退回扩展名判断，不因为探测失败就把用户挡在门外。
 */
async function probeAudioInfo(file: string): Promise<AudioProbe | null> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=sample_rate,channels',
      '-show_entries', 'format=duration,format_name',
      '-of', 'default=nw=1',
      file,
    ], { timeout: 20000 })
    const map: Record<string, string> = {}
    for (const line of String(stdout).split('\n')) {
      const i = line.indexOf('=')
      if (i > 0) map[line.slice(0, i).trim()] = line.slice(i + 1).trim()
    }
    if (!map.format_name && !map.duration) return null
    return {
      duration: Number.parseFloat(map.duration) || 0,
      sampleRate: Number.parseInt(map.sample_rate, 10) || 0,
      channels: Number.parseInt(map.channels, 10) || 0,
      formatName: String(map.format_name || ''),
    }
  } catch {
    return null
  }
}

/**
 * 把 ffprobe 的 format_name 映射回三家认可的扩展名。
 * 用真实容器而不是扩展名：把 aac 改名成 .mp3 骗不过这里。
 * m4a 的 format_name 是 mov,mp4,m4a,3gp,3g2,mj2 这种多别名串，含 mp4/m4a/mov 即认定为 m4a。
 */
function realAudioFormat(formatName: string): 'mp3' | 'wav' | 'm4a' | '' {
  const names = formatName.split(',').map((s) => s.trim().toLowerCase())
  if (names.includes('mp3')) return 'mp3'
  if (names.includes('wav')) return 'wav'
  if (names.some((n) => n === 'm4a' || n === 'mp4' || n === 'mov')) return 'm4a'
  return ''
}


/**
 * 收 multipart 的字段与文件。
 *
 * **文件必须在循环里就读完（toBuffer），不能先攒着**：busboy 的文件流有背压，
 * 不消费它就不会吐出下一个 part、也不会结束 —— 请求会一直挂着，前端看到 upload 99%
 * 后再无响应，120s 超时后 axios abort，服务端日志里只有一行 `aborted / ECONNRESET`。
 * 实测 191KB 的 xlsx 就会卡死（1KB 以内的小文件因为整块进了缓冲区，反而「正常」）。
 *
 * 返回的对象仍带 `toBuffer()`（返回缓冲区副本），调用方原来的写法无需改动。
 */
async function collectParts(parts: AsyncIterable<any>): Promise<{ files: any[]; fields: Record<string, string> }> {
  const files: any[] = []
  const fields: Record<string, string> = {}
  for await (const part of parts) {
    if (part.type === 'file') {
      const buffer: Buffer = await part.toBuffer()
      files.push({
        fieldname: part.fieldname,
        filename: part.filename,
        mimetype: part.mimetype,
        encoding: part.encoding,
        buffer,
        toBuffer: async () => buffer,
      })
    } else {
      fields[part.fieldname] = String(part.value ?? '')
    }
  }
  return { files, fields }
}

export async function resourceRoutes(app: FastifyInstance): Promise<void> {
  // ============ 素材库 ============
  app.post('/api/materials', async (req, reply) => {
    try {
      const { files, fields } = await collectParts(req.parts())
      if (!files.length) throw new ApiError(400, '没有收到文件')
      const type = fields.type || 'avatar'
      let tags: string[] = []
      try { tags = JSON.parse(fields.tags || '[]') } catch { tags = [] }
      const stored = storeBuffer('uploads', await files[0].toBuffer(), files[0].filename)
      // 音色要拿去声音复刻，必须同时满足三家规格才能入库（入库即三家通用）。
      // 前端选文件时已拦一次，这里是硬校验：即使绕过前端、或浏览器解不了某种编码，
      // 也不会把不合规的样音放进音色库，等到克隆阶段才失败。
      if (type === 'voice') {
        const reject = (msg: string): never => {
          removeStored(stored.rel)
          throw new ApiError(400, msg)
        }
        const probe = await probeAudioInfo(requireStoredPath(stored.rel))
        if (!probe) {
          // 探测不到就只按扩展名把关，其余项放行给克隆阶段的 prepareSample 兜底
          const ext = String(stored.ext || '').toLowerCase()
          if (!VOICE_SAMPLE_FORMAT_EXTS.includes(ext)) {
            reject(`不支持的音频格式（.${ext || '未知'}）。三家声音复刻只共同支持 MP3 / WAV / M4A，`
              + '其他格式在其中一到两家不可用，请先转成 MP3 再上传。')
          }
        } else {
          // 体积：火山与阿里都是 10MB 上限
          if (stored.size > VOICE_MAX_BYTES) {
            reject(`音频文件 ${(stored.size / 1048576).toFixed(1)}MB，超过 ${VOICE_MAX_BYTES / 1048576}MB 上限。`
              + '火山豆包与阿里百炼都只收 10MB 以内的参考音频，请压缩或剪短后再上传。')
          }
          // 真实容器：不认改扩展名的伪装
          const realFormat = realAudioFormat(probe.formatName)
          if (!realFormat) {
            reject(`不支持的音频格式（检测为 ${probe.formatName || '未知'}）。`
              + '三家声音复刻只共同支持 MP3 / WAV / M4A，请先转成 MP3 再上传。')
          }
          // 采样率：阿里要求 ≥16kHz
          if (probe.sampleRate > 0 && probe.sampleRate < VOICE_MIN_SAMPLE_RATE) {
            reject(`音频采样率只有 ${(probe.sampleRate / 1000).toFixed(1)}kHz，低于 ${VOICE_MIN_SAMPLE_RATE / 1000}kHz 下限。`
              + '阿里百炼要求参考音频采样率不低于 16kHz，请用手机或录音笔重新录一段，不要用电话录音或低码率压缩文件。')
          }
          // 时长下限：MiniMax 明确「不低于 10 秒」
          if (probe.duration > 0 && probe.duration + 0.05 < VOICE_MIN_DURATION_SEC) {
            reject(`参考音频只有 ${probe.duration.toFixed(1)} 秒，短于 ${VOICE_MIN_DURATION_SEC} 秒，不能作为音色。`
              + `三家声音复刻都要求不短于 ${VOICE_MIN_DURATION_SEC} 秒，请换一段 ${VOICE_MIN_DURATION_SEC} 秒以上的清晰人声。`)
          }
          // 时长上限：阿里明确「最长不超过 60 秒」
          if (probe.duration > VOICE_MAX_DURATION_SEC + 0.05) {
            reject(`参考音频 ${probe.duration.toFixed(1)} 秒，超过 ${VOICE_MAX_DURATION_SEC} 秒上限。`
              + `阿里百炼要求参考音频不超过 ${VOICE_MAX_DURATION_SEC} 秒，请剪到 ${VOICE_MAX_DURATION_SEC} 秒以内再上传。`)
          }
        }
      }
      const material = insertEntity('materials', {
        type,
        name: fields.name || files[0].filename || stored.rel,
        url: publicUrl(stored.url),
        preview: publicUrl(stored.url),
        rel: stored.rel,
        size: stored.size,
        format: stored.ext,
        tags,
        isDefault: false,
      })
      return ok(material)
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/materials', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      const parseTags = (value: string) => String(value || '')
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean)
        .slice(0, 10)
      const includeTags = parseTags(q.includeTags)
      const excludeTags = parseTags(q.excludeTags)
      const result = listEntities('materials', {
        where: q.type ? 'type = ?' : undefined,
        params: q.type ? [q.type] : [],
        includeTags,
        excludeTags,
        page: Number(q.page) || 1,
        pageSize: Number(q.pageSize) || 50,
      })
      // 素材 URL 在入库时签了一次名（24h 失效），服务连续运行一天后缩略图/人物图会全变白。
      // 出参统一重签，让长期数据自愈。
      return ok({
        ...result,
        list: result.list.map((m: any) => ({
          ...m,
          url: resignStoredUrl(m.url),
          preview: resignStoredUrl(m.preview),
        })),
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/materials/:id', async (req, reply) => {
    try {
      const material = getEntity('materials', (req.params as { id: string }).id) as Record<string, any> | null
      if (!material) return ok(material)
      return ok({
        ...material,
        url: resignStoredUrl(material.url),
        preview: resignStoredUrl(material.preview),
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.patch('/api/materials/:id', async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      const body = (req.body || {}) as Record<string, any>
      const patch: Record<string, any> = {}
      if (body.name !== undefined) patch.name = String(body.name)
      if (body.tags !== undefined) patch.tags = Array.isArray(body.tags) ? body.tags : []
      return ok(updateEntity('materials', id, patch))
    } catch (error) { return sendError(reply, error) }
  })

  app.delete('/api/materials/:id', async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      const material = getEntity('materials', id) as Record<string, any>
      deleteEntity('materials', id)
      if (typeof material.rel === 'string') removeStored(material.rel)
      return ok(null)
    } catch (error) { return sendError(reply, error) }
  })

  // ============ 1688 商品采集（1688-claw 内嵌） ============
  // 不用开放平台接口、不需要企业资质：用浏览器访问 1688 页面采集。
  // 配置只有两个输入 —— BB1688_HOME（动态解析，默认按租户分目录）和 --profile。
  // 登录态只写在 BB1688_HOME 里，不落数据库、不进仓库；换租户即换目录，互不可见。
  app.get('/api/products/1688/status', async (req, reply) => {
    try {
      const availability = detectClawAvailability()
      // state.json 只记「哪天扫过码」，cookie 过期它照样说登录了。
      // 这里真问一次 1688（约 0.7s，有采集在跑则跳过），把「已就绪」变成可信的结论；
      // 失效时 detectClawAvailability 会返回「登录已失效，请重新扫码」而不是「就绪」。
      if (availability.available) await verifyClawSession()
      return ok(detectClawAvailability())
    } catch (error) { return sendError(reply, error) }
  })

  // 关键词搜索：真浏览器采集 + 逐商品深采，慢（单商品 10-15s），max 默认 5
  app.post('/api/products/1688/search', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      return ok(await search1688ByKeyword({
        keyword: String(body.keyword || ''),
        max: body.max,
        sort: body.sort,
        priceMin: body.priceMin,
        priceMax: body.priceMax,
        skuMax: body.skuMax,
        profile: body.profile ? String(body.profile) : undefined,
        fallbackProfile: body.fallbackProfile ? String(body.fallbackProfile) : undefined,
        headed: Boolean(body.headed),
      }))
    } catch (error) { return sendError(reply, error) }
  })

  // 以图搜：imageUrl（上游会下载，限 20MB）或 imagePath（服务器本地绝对路径）
  app.post('/api/products/1688/search-by-image', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      return ok(await search1688ByImage({
        imageUrl: body.imageUrl ? String(body.imageUrl) : undefined,
        imagePath: body.imagePath ? String(body.imagePath) : undefined,
        imageBase64: body.imageBase64 ? String(body.imageBase64) : undefined,
        max: body.max,
        profile: body.profile ? String(body.profile) : undefined,
        fallbackProfile: body.fallbackProfile ? String(body.fallbackProfile) : undefined,
        headed: Boolean(body.headed),
      }))
    } catch (error) { return sendError(reply, error) }
  })

  // 官方相似款：给种子 offerId，找同款/相似款再深采
  app.post('/api/products/1688/similar', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      return ok(await search1688Similar({
        offerId: String(body.offerId || body.id || ''),
        max: body.max,
        profile: body.profile ? String(body.profile) : undefined,
        fallbackProfile: body.fallbackProfile ? String(body.fallbackProfile) : undefined,
        headed: Boolean(body.headed),
      }))
    } catch (error) { return sendError(reply, error) }
  })

  // 采集历史（读上游 events.jsonl）：排查「昨天为什么没采到」用
  app.get('/api/products/1688/history', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      const limit = Math.min(200, Math.max(1, Number(q.limit) || 20))
      const failedOnly = q.failed === '1' || q.failed === 'true'
      return ok({ events: readClawHistory(clawHome(), limit, failedOnly) })
    } catch (error) { return sendError(reply, error) }
  })

  // 本地保存的采集批次（数据 + 主图都落在 <tenantsDir>/<uid>/1688-collected/）
  // 和上面 events 的区别：events 是「跑没跑成功」的运行日志，这里是「采到了什么」的内容快照。
  app.get('/api/products/1688/collected', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      const limit = Math.min(60, Math.max(1, Number(q.limit) || 20))
      return ok({ runs: listCollectedRuns(undefined, limit) })
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/products/1688/collected/:runId', async (req, reply) => {
    try {
      const { runId } = req.params as { runId: string }
      const run = readCollectedRun(runId)
      if (!run) throw new ApiError(404, '这批采集结果不存在或已被清理')
      return ok(run)
    } catch (error) { return sendError(reply, error) }
  })

  app.delete('/api/products/1688/collected/:runId', async (req, reply) => {
    try {
      const { runId } = req.params as { runId: string }
      if (!deleteCollectedRun(runId)) throw new ApiError(400, '删除失败：批次 ID 不合法')
      return ok({ deleted: runId })
    } catch (error) { return sendError(reply, error) }
  })

  // 粘贴商品链接 / ID 深采（省掉搜索那一步）
  app.post('/api/products/1688/collect', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const raw = Array.isArray(body.offerIds) ? body.offerIds : String(body.urls || body.offerIds || '')
      const ids = (Array.isArray(raw) ? raw : String(raw).split(/[\s,，]+/))
        .map((v: unknown) => String(v).replace(/\D/g, ''))
        .filter(Boolean)
      return ok(await collect1688Offers(ids, {
        profile: body.profile ? String(body.profile) : undefined,
        fallbackProfile: body.fallbackProfile ? String(body.fallbackProfile) : undefined,
        headed: Boolean(body.headed),
      }))
    } catch (error) { return sendError(reply, error) }
  })

  // 扫码登录：等用户扫码是长任务（最长 300s），必须走后台队列，不能堵请求
  app.post('/api/products/1688/login', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const profile = body.profile ? String(body.profile) : undefined
      // 默认强制重新登录：state.json 里昵称还在但 cookie 已过期时，不带 --force 上游会
      // 直接回 alreadyLoggedIn、不生成新码，前端就只能显示上次那张早已失效的二维码。
      const force = body.force !== false
      // refresh：用户点「刷新二维码」。旧会话（页面的码已失效、只会一直等）要先杀掉再重起。
      const refresh = body.refresh === true
      const task = enqueue({
        id: newId(),
        kind: 'product_1688',
        data: { profile: profile || 'default', force, refresh },
        execute: async ({ progress }) => {
          progress(5)
          const result = await loginClaw(profile, undefined, { force, refresh })
          progress(100)
          return result
        },
      })
      return ok(task)
    } catch (error) { return sendError(reply, error) }
  })

  // 二维码图片：上游 headless 登录会把码画到终端并落盘，这里直接把文件回给前端
  app.get('/api/products/1688/login/qr', async (req, reply) => {
    try {
      const buf = await readFile(clawQrPath())
      reply.header('Cache-Control', 'no-store')
      return reply.type('image/png').send(buf)
    } catch {
      return reply.code(404).send({ code: 404, message: '还没有二维码，请先发起登录' })
    }
  })

  // ============ 商品库 ============
  app.get('/api/products', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      const whereParts: string[] = []
      const params: any[] = []
      if (q.platform) { whereParts.push('platform = ?'); params.push(q.platform) }
      if (q.status) { whereParts.push('status = ?'); params.push(q.status) }
      const page = listEntities('products', {
        where: whereParts.length ? whereParts.join(' AND ') : undefined,
        params,
        page: Number(q.page) || 1,
        pageSize: Number(q.pageSize) || 50,
      })
      // 商品图可能是本站 /files 链接（比如 1688 采集入库的），出参前重签，避免签名过期后破图
      return ok({
        ...page,
        list: page.list.map((product: Record<string, any>) => ({
          ...product,
          images: Array.isArray(product.images) ? product.images.map(resignStoredUrl) : product.images,
        })),
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/products', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      if (!body.name?.trim()) throw new ApiError(400, '商品名称不能为空')
      if ('images' in body) body.images = cleanProductImages(body.images)
      return ok(insertEntity('products', body))
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 从 Excel 批量导入商品。
   *
   * 商品库现在不支持采集，选品来源是电商后台导出的 xlsx（一行一个商品）。
   * 这里只做「读表 → 映射字段 → 去重插入」，不抓详情、不下载主图：
   * 60 行的文件要是一行一行去深采，导入得跑十几分钟，用户等不了。
   */
  app.post('/api/products/import-xlsx', async (req, reply) => {
    try {
      const contentType = String(req.headers['content-type'] || '')
      if (!contentType.toLowerCase().includes('multipart/form-data')) {
        throw new ApiError(415, '请使用 multipart/form-data 上传 Excel 文件')
      }
      const { files, fields } = await collectParts(req.parts())
      if (!files.length) throw new ApiError(400, '没有收到 Excel 文件')
      const buffer: Buffer = await files[0].toBuffer()
      if (buffer.length > 20 * 1024 * 1024) throw new ApiError(413, 'Excel 文件不能超过 20MB')

      // 一级 / 二级分类由人在导入弹窗里选/填，覆盖文件里可能存在的「分类」列：
      // 流程二生成脚本、写台账「一级分类 / 二级分类」用的就是这两个值，缺了商品就跑不出可用的台账行。
      const category = String(fields.category || '').trim()
      const subCategory = String(fields.subCategory || '').trim()

      const [sheet] = readXlsx(buffer, { firstOnly: true })
      const index = assertProductHeader(sheet.rows[0] || [])
      const { drafts, skipped } = parseProductRows(sheet.rows.slice(1), index)
      if (!drafts.length) {
        throw new ApiError(
          422,
          `表里没有可导入的商品${skipped.length ? `：${skipped[0].reason}` : '（除表头外没有数据行）'}`,
        )
      }

      // 现有商品按「商品 ID / 商品链接」去重：重复导入同一份导出不该堆出 60 条重复商品。
      // 同时记住商品实体本身：重复的那条只补「空着的分类」，让用户重导一遍就能给存量商品带上分类
      // （商品库里已有的分类不覆盖，避免把人工改过的值冲掉）。
      const existing = new Map<string, Record<string, any>>()
      for (let page = 1; page <= 50; page += 1) {
        const list = listEntities('products', { page, pageSize: 100 })
        for (const p of list.list) {
          const key = productDedupeKey({ productId: String(p.productId || ''), sourceUrl: String(p.sourceUrl || '') })
          if (key) existing.set(key, p)
        }
        if (page * 100 >= list.total) break
      }

      let created = 0
      let duplicated = 0
      let categorized = 0
      for (const draft of drafts) {
        const key = productDedupeKey(draft)
        const hit = key ? existing.get(key) : undefined
        if (hit) {
          const patch: Record<string, any> = {}
          if (category && !String(hit.category || '').trim()) patch.category = category
          if (subCategory && !String(hit.subCategory || '').trim()) patch.subCategory = subCategory
          if (Object.keys(patch).length) {
            updateEntity('products', String(hit.id), patch)
            categorized += 1
          }
          duplicated += 1
          continue
        }
        const saved = insertEntity('products', {
          ...draft,
          ...(category ? { category } : {}),
          ...(subCategory ? { subCategory } : {}),
        })
        // 同一份文件里出现两条同 ID 时，第二条会命中刚插入的这条：分类已有值 → 不会重复写
        if (key) existing.set(key, saved as Record<string, any>)
        created += 1
      }

      return ok({
        sheet: sheet.name,
        total: drafts.length + skipped.length,
        created,
        duplicated,
        /** 已存在、这次只补了分类的条数（重导一遍给存量商品补分类时用） */
        categorized,
        skipped: skipped.length,
        skippedRows: skipped.slice(0, 8),
        /** 这次认出来的字段，页面用来告诉用户「哪些列没认出来」 */
        mapped: Object.keys(index),
      })
    } catch (error) { return sendError(reply, error) }
  })

  // 从平台商品链接拉取信息：确定性解析（标题 / 价格 / 图片 / 分类），不需要模型。
  // 平台由链接域名自动识别；配了默认语言模型时再顺手补全卖点/人群/钩子，没配就跳过。
  // 只手动点击「拉取」时调用，不做任何自动生成。
  app.post('/api/products/fetch-url', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const url = String(body.url || '').trim()
      if (!url) throw new ApiError(400, '请提供商品链接')
      let pageUrl: URL
      try {
        pageUrl = new URL(url)
      } catch {
        throw new ApiError(400, '商品链接格式不正确，请粘贴完整地址（含 https://）')
      }
      if (!/^https?:$/.test(pageUrl.protocol)) throw new ApiError(400, '只支持 http / https 链接')

      const platform = detectProductPlatform(url)
      const mobileUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
      const desktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

      // 先按桌面 UA 取；很多站会按 UA 返回不同模板，正文太短就换移动端再来一次
      const grab = async (ua: string) => {
        let res: Response
        try {
          res = await safeFetch(url, { headers: { 'User-Agent': ua, 'Accept-Language': 'zh-CN,zh;q=0.9' } }, 3)
        } catch (error) {
          if (error instanceof ApiError) throw error
          throw new ApiError(502, '页面拉取失败（网络超时或被目标站拒绝），请确认链接可访问后重试')
        }
        if (!res.ok) throw new ApiError(502, `页面拉取失败（HTTP ${res.status}），部分平台需登录后才能访问`)
        const html = await res.text()
        if (html.length > 3 * 1024 * 1024) throw new ApiError(502, '商品页面过大，暂不支持拉取')
        return html
      }

      let html = await grab(desktopUa)
      let scraped = extractProductFromHtml(html, pageUrl)
      // 桌面 UA 拿到的不是商品页（反爬首页、登录墙）就换移动端再试一次：
      // 同一个链接在移动端模板里常常能看到完整信息，值得多一次请求
      if (!looksLikeProductPage(scraped)) {
        try {
          const mobileHtml = await grab(mobileUa)
          const mobileScraped = extractProductFromHtml(mobileHtml, pageUrl)
          if (looksLikeProductPage(mobileScraped)) {
            html = mobileHtml
            scraped = mobileScraped
          }
        } catch {
          // 移动端也拿不到就沿用手里的结果，由下面的判定统一给出提示
        }
      }

      if (!looksLikeProductPage(scraped)) {
        throw new ApiError(
          422,
          `没能从该页面读到商品信息（${pageUrl.hostname}）。${productLinkHint(platform)}`,
        )
      }

      // 图片转存到本站：外链图床有防盗链，直接存外链在页面里就是碎图
      const images = await mirrorImages(scraped.images, pageUrl.origin, 3)

      // 可选增强：只补「规则拿不到」的软信息，且失败一律忽略
      let extra: Record<string, any> = {}
      const canUseLlm = Boolean(body.modelId) || hasDefaultModel('llm')
      if (canUseLlm) {
        const text = html
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .slice(0, 6000)
        const system = [
          '你是电商商品信息提取助手。只输出 JSON：{sellingPoints:string[], targetAudience:string[], painPoints:string[], hooks:string[], tags:string[]}。',
          '要求：只从给定文本提取可证明的信息；每项 3-6 条，口语化，单条不超过 12 字；提取不到就给空数组。',
        ].join('\n')
        try {
          const raw = await callLlm({ type: 'llm', modelId: body.modelId, system, prompt: `商品页面文本：\n${text}`, json: true })
          // callLlm 返回的是字符串，必须自己解析；解析失败就当没配模型
          const parsed = JSON.parse(String(raw).replace(/^```(?:json)?\s*|\s*```$/g, '').trim())
          if (parsed && typeof parsed === 'object') extra = parsed
        } catch (error) {
          console.warn('[products] 模型补全跳过：', error instanceof Error ? error.message : error)
        }
      }

      const asList = (value: unknown): string[] =>
        Array.isArray(value) ? value.map((v) => String(v)).filter(Boolean).slice(0, 8) : []

      return ok({
        name: scraped.name,
        price: scraped.price,
        originalPrice: scraped.originalPrice,
        category: scraped.category,
        images,
        sellingPoints: asList(extra.sellingPoints),
        targetAudience: asList(extra.targetAudience),
        painPoints: asList(extra.painPoints),
        hooks: asList(extra.hooks),
        tags: asList(extra.tags),
        platform,
        sourceUrl: url,
        /** llm = 软信息由模型补全；rule = 只用页面规则，字段可能为空 */
        enrichedBy: Object.keys(extra).length ? 'llm' : 'rule',
      })
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 查这个商品有没有分析过：视频复刻 / 视频创作共用。
   * 前端选商品时先来这里取，有就直接回填，没有再去 /video/analyze/url 现场分析并落库。
   */
  app.get('/api/products/analysis/lookup', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      const identity = resolveProductIdentity({
        productId: q.productId,
        platformProductId: q.platformProductId,
        sourceUrl: q.url || q.sourceUrl,
        platform: q.platform,
      })
      return ok(findProductAnalysis(identity))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/products/:id', async (req, reply) => {
    try {
      const product = getEntity('products', (req.params as { id: string }).id)
      return ok({
        ...product,
        images: Array.isArray(product.images) ? product.images.map(resignStoredUrl) : product.images,
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.patch('/api/products/:id', async (req, reply) => {
    try {
      const patch = { ...(req.body || {}) } as Record<string, any>
      if ('images' in patch) patch.images = cleanProductImages(patch.images)
      return ok(updateEntity('products', (req.params as { id: string }).id, patch))
    } catch (error) { return sendError(reply, error) }
  })

  app.delete('/api/products/:id', async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      const product = getEntity('products', id) as Record<string, any>
      deleteEntity('products', id)
      // 商品都删了，缓存的商品分析也不该留着给后来同名/同链接的商品误用
      deleteProductAnalysesForProduct({
        id,
        productId: String(product.productId || ''),
        sourceUrl: String(product.sourceUrl || ''),
      })
      // 商品图片若为本地文件，随记录一起清理；外部 URL 不动
      for (const key of ['rel', 'imageRel', 'avatarRel']) {
        if (typeof product[key] === 'string' && product[key]) removeStored(product[key])
      }
      return ok(null)
    } catch (error) { return sendError(reply, error) }
  })
}
