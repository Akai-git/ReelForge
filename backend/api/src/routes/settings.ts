import type { FastifyInstance } from 'fastify'
import path from 'node:path'
import fs from 'node:fs'
import { ok, sendError } from '../response.js'
import { getSetting, setSetting, deleteSetting } from '../db.js'
import { listModels, createModel, updateModel, deleteModel, storedModelApiKey, type ModelConfig, type ModelType } from '../modules/ai/index.js'
import { testModel, discoverModels, supportsImageReference } from '../modules/ai/index.js'
import { isStrictImageModel } from '../modules/ai/index.js'
import { probeCloneModel, fetchCloneVoices, listCloneVoices, createCloneVoice } from '../modules/ai/index.js'
import { ApiError } from '../response.js'
import { cryptoStatus } from '../crypto.js'
import { requireAdminSettings } from '../middleware.js'
import { currentUserId, tenantDirNameOf } from '../tenant.js'
import { invalidateStorageRoots, kindBase, isAllowedStorageDir } from '../storage-paths.js'
import { sendFeishuNotify } from '../services/notify-feishu.js'

/**
 * 系统目录：不可能是放素材的地方，而且 Node 的 recursive mkdir 在 /proc 这类
 * 虚拟文件系统上会**卡死整个事件循环**（实测），必须在 mkdir 之前就拦掉。
 */
const FORBIDDEN_DIRS = [
  '/proc', '/sys', '/dev', '/etc', '/boot', '/bin', '/sbin', '/lib', '/lib64',
  '/usr', '/run', '/var/run', '/snap', '/System', '/private/var', '/Windows',
]

function isForbiddenDir(dir: string): boolean {
  // 盘根（/ 或 C:\）本身也不允许：往里写会跟系统抢目录
  if (dir === path.parse(dir).root) return true
  return FORBIDDEN_DIRS.some((p) => dir === p || dir.startsWith(p + path.sep))
}

/**
 * 校验「文件存储位置」：只接受绝对路径，保存前当场建目录并试写一个探针文件。
 * 空值表示用默认位置（租户目录下），不做任何检查。
 * 支持 {tenant} 占位：多账号部署时可以共用一个父目录而不互相覆盖。
 */
async function normalizeStorageDir(raw: unknown, label: string): Promise<string> {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  if (text.length > 512) {
    throw new ApiError(400, `${label}路径太长，请填一个不超过 512 字符的目录`)
  }
  if (!path.isAbsolute(text)) {
    throw new ApiError(400, `${label}要填绝对路径，例如 /data/av/uploads；留空则用默认位置`)
  }
  const dir = path.resolve(text.replace(/\{tenant\}/g, tenantDirNameOf(currentUserId())))
  if (isForbiddenDir(dir)) {
    throw new ApiError(400, `${label}不能放在系统目录 ${dir}，请另选一个存放数据的目录，例如 /data/av`)
  }
  if (!isAllowedStorageDir(dir)) {
    throw new ApiError(400, `${label}必须位于数据目录内；外部磁盘请让管理员配置 STORAGE_ALLOWED_ROOTS 后再使用`)
  }
  try {
    // 用异步版本：即使目录落在奇怪的文件系统上卡住，也只卡这一个请求，不会拖死整个服务
    await fs.promises.mkdir(dir, { recursive: true })
    const probe = path.join(dir, `.av-write-test-${process.pid}`)
    await fs.promises.writeFile(probe, '')
    await fs.promises.unlink(probe)
  } catch {
    throw new ApiError(400, `${label}不可写：${dir}。请确认该目录存在、且服务进程有写权限`)
  }
  // 存用户原文（保留 {tenant} 占位），解析在读取时按当前账号做
  return text
}

/**
 * 编辑已有模型时前端只回显掩码（'••••••••'），直接把掩码当密钥发出去只会拿到 401/404。
 * 带 modelId 时优先用库里已保存的密钥；用户重新输入了明文就仍以明文为准。
 */
function resolveProbeKey(apiKey: unknown, modelId: unknown): string {
  const raw = String(apiKey ?? '').trim()
  if (raw && !/^[•*]+$/.test(raw)) return raw
  return storedModelApiKey(String(modelId ?? '').trim() || undefined)
}

const DEFAULT_SETTINGS: Record<string, any> = {
  models: [],
  // 不出「默认人物形象 / 默认音色」：默认值会让用户以为可以不选，实际出片用错人或没声音，
  // 现在所有链路都要求显式选人、选音色（人物/音色库自己的 isDefault 只做排序标记）。
  videoOutputPath: '',
  materialStoragePath: '',
  // 上一个非空目录（不对外展示，只在读取时做回退候选，避免换目录后旧文件立刻失联）
  videoOutputPathPrev: '',
  materialStoragePathPrev: '',
  maxConcurrentTasks: 3,
  autoSave: true,
  /** 爆款库保留天数：用户自己的数据自己定，默认 7 天，最长 30 天（不做「永久」，避免库无限膨胀） */
  trendRetentionDays: 7,
  /** 成片保留天数：默认 30 天，超期由后台清理任务删掉文件与记录（0/非法回落 30） */
  videoRetentionDays: 30,
  /** 视频/文件链接有效期（小时）：默认 24 小时，只影响访问，不影响文件本身 */
  fileUrlTtlHours: 24,
  /** 飞书通知：webhook = 群自定义机器人；app = 复用「飞书机器人」页的应用凭证 */
  notifyChannel: 'webhook',
  notifyFeishuWebhook: '',
  notifyFeishuSecret: '',
  /** app 通道：机器人记录 id（留空 = 当前生效机器人）与接收人覆盖 */
  notifyBotId: '',
  notifyReceiveId: '',
  notifyReceiveType: 'open_id',
  /** 任务失败默认提醒；任务完成默认不提醒，避免每条都刷屏 */
  notifyOnTaskFailed: true,
  notifyOnTaskCompleted: false,
}

/** 保留天数收敛到 1~30：非法值回落默认 7，超上限按 30 处理 */
function clampRetentionDays(value: unknown): number {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n) || n <= 0) return 7
  return Math.min(30, Math.max(1, n))
}

/** 成片保留天数 1~365：非法值回落 30，超上限按 365 处理（一年够长，再长不如改备份策略） */
function clampVideoRetentionDays(value: unknown): number {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n) || n <= 0) return 30
  return Math.min(365, Math.max(1, n))
}

/** 链接有效期 1~720 小时：非法值回落 24，超上限按 30 天处理 */
function clampFileUrlTtlHours(value: unknown): number {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n) || n <= 0) return 24
  return Math.min(720, Math.max(1, n))
}


export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  // 模型配置：apiKey 永不回传明文
  app.get('/api/settings/models', async (_req, reply) => {
    try {
      // 图片模型额外带一个能力标记：一键生图 / 服装拆解必须吃参考图，
      // 让调用方在选模型时就能看出「这个只做文生图」，而不是提交后才报错
      return ok(listModels().map((model) => (
        model.type === 'image'
          ? {
              ...model,
              supportsReference: supportsImageReference(model),
              // 硬性白名单：前端图片模型选择器只展示 strictImageModel=true 的模型
              strictImageModel: isStrictImageModel(model),
            }
          : model
      )))
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/settings/models', async (req, reply) => {
    try {
      return ok(createModel((req.body || {}) as Partial<ModelConfig>))
    } catch (error) { return sendError(reply, error) }
  })

  app.patch('/api/settings/models/:id', async (req, reply) => {
    try {
      return ok(updateModel((req.params as { id: string }).id, (req.body || {}) as Partial<ModelConfig>))
    } catch (error) { return sendError(reply, error) }
  })

  app.delete('/api/settings/models/:id', async (req, reply) => {
    try {
      deleteModel((req.params as { id: string }).id)
      return ok(null)
    } catch (error) { return sendError(reply, error) }
  })

  // 连通性检查：只探活，不消耗额度；出站探测能力仅管理员可用
  app.post('/api/settings/models/test', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可测试模型连通性或检测本地服务')
      const body = (req.body || {}) as Record<string, any>
      if (String(body.type || '') === 'voice-clone') {
        return ok(await probeCloneModel({
          apiUrl: String(body.apiUrl || ''),
          apiKey: resolveProbeKey(body.apiKey, body.modelId),
          modelName: String(body.modelName || ''),
          params: body.params && typeof body.params === 'object' ? body.params : {},
        }))
      }
      return ok(await testModel({
        type: body.type || 'llm',
        provider: String(body.provider || ''),
        apiUrl: String(body.apiUrl || ''),
        apiKey: resolveProbeKey(body.apiKey, body.modelId),
        modelName: String(body.modelName || ''),
        // 鉴权方式在 params.authMode 里：签名类厂商必须带上才能走对探活流程
        params: body.params && typeof body.params === 'object' ? body.params : {},
      }))
    } catch (error) { return sendError(reply, error) }
  })

  // 用 API 地址 + 密钥拉服务商的可用模型列表（只列举，不消耗生成额度）
  app.post('/api/settings/models/discover', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可用 API 地址与密钥拉取模型列表')
      const body = (req.body || {}) as Record<string, any>
      if (String(body.type || '') === 'voice-clone') {
        const voices = await fetchCloneVoices({
          apiUrl: String(body.apiUrl || ''),
          apiKey: resolveProbeKey(body.apiKey, body.modelId),
          params: body.params && typeof body.params === 'object' ? body.params : {},
        })
        return ok({
          endpoint: 'voice-clone/get_voice',
          models: voices.map((v) => ({ id: v.id, ownedBy: v.source === 'system' ? '系统音色' : '克隆/手动上传' })),
          hiddenThreeD: 0,
          hiddenByType: 0,
          filteredByType: true,
          filterLevel: 'exact',
          note: '该账号下的全部音色',
        })
      }
      return ok(await discoverModels({
        apiUrl: String(body.apiUrl || ''),
        apiKey: resolveProbeKey(body.apiKey, body.modelId),
        provider: String(body.provider || ''),
        type: body.type ? String(body.type) as ModelType : undefined,
      }))
    } catch (error) { return sendError(reply, error) }
  })

  /** 音色克隆模型下的全部音色（含厂商控制台手动上传的克隆音色） */
  app.get('/api/settings/voice-clone/voices', async (req, reply) => {
    try {
      const modelId = String((req.query as any)?.modelId || '').trim() || undefined
      return ok({ voices: await listCloneVoices(modelId) })
    } catch (error) { return sendError(reply, error) }
  })

  /** 把 Kokoro 样音 / 音色库素材上传到克隆模型，返回可直接合成的 voice_id */
  app.post('/api/settings/voice-clone/clone', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const voice = String(body.voice || '').trim()
      if (!voice) throw new ApiError(400, '请先选择一个 Kokoro 或音色库音色')
      const modelId = String(body.modelId || '').trim() || undefined
      return ok(await createCloneVoice(modelId, voice))
    } catch (error) { return sendError(reply, error) }
  })

  // 应用设置
  app.get('/api/settings/app', async (_req, reply) => {
    try {
      const merged: Record<string, any> = { ...DEFAULT_SETTINGS, ...(getSetting('app', {}) as Record<string, any>) }
      // 历史值可能是管理端的 0（永久）或 3650，统一按客户端口径收敛成 1~30
      return ok({
        ...merged,
        trendRetentionDays: clampRetentionDays(merged.trendRetentionDays),
        videoRetentionDays: clampVideoRetentionDays(merged.videoRetentionDays),
        fileUrlTtlHours: clampFileUrlTtlHours(merged.fileUrlTtlHours),
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.patch('/api/settings/app', async (req, reply) => {
    try {
      const current: Record<string, any> = { ...DEFAULT_SETTINGS, ...getSetting<Record<string, any>>('app', {}) }
      // 白名单：只允许更新已知字段，防止 mass assignment。
      // 目录的「上一个位置」只由服务端在保存时写入，不接受前端提交（否则成了任意路径注入）。
      const ALLOWED_KEYS = new Set(
        Object.keys(DEFAULT_SETTINGS).filter((k) => k !== 'materialStoragePathPrev' && k !== 'videoOutputPathPrev'),
      )
      const body = (req.body || {}) as Record<string, any>
      // 只有真的改动存储目录才要管理员：普通用户保存设置时前端会回传整个表单，
      // 若把空目录也当成修改，会把「保存偏好」误伤成 403。
      const storageChanged = ['materialStoragePath', 'videoOutputPath'].some((key) =>
        key in body && String(body[key] ?? '').trim() !== String(current[key] ?? '').trim(),
      )
      if (storageChanged) {
        await requireAdminSettings(req as any, '仅管理员可修改文件存储位置')
      }
      const merged: Record<string, any> = { ...current }
      for (const key of Object.keys(body)) {
        if (ALLOWED_KEYS.has(key)) merged[key] = body[key]
      }
      merged.trendRetentionDays = clampRetentionDays(merged.trendRetentionDays)
      merged.videoRetentionDays = clampVideoRetentionDays(merged.videoRetentionDays)
      merged.fileUrlTtlHours = clampFileUrlTtlHours(merged.fileUrlTtlHours)
      // 存储目录：只校验这次真的提交了的字段，避免改别的设置时把已配好的目录重置掉
      if ('materialStoragePath' in body) {
        const next = String(body.materialStoragePath ?? '').trim()
        if (next === String(current.materialStoragePath ?? '').trim()) {
          merged.materialStoragePath = current.materialStoragePath || ''
        } else {
          merged.materialStoragePath = await normalizeStorageDir(next, '素材存储目录')
          // 记下上一处非空目录：改回默认（或换盘）后，旧文件仍按旧目录读取，不会一改就 404
          if (current.materialStoragePath && current.materialStoragePath !== merged.materialStoragePath) {
            merged.materialStoragePathPrev = current.materialStoragePath
          }
        }
      }
      if ('videoOutputPath' in body) {
        const next = String(body.videoOutputPath ?? '').trim()
        if (next === String(current.videoOutputPath ?? '').trim()) {
          merged.videoOutputPath = current.videoOutputPath || ''
        } else {
          merged.videoOutputPath = await normalizeStorageDir(next, '视频输出目录')
          if (current.videoOutputPath && current.videoOutputPath !== merged.videoOutputPath) {
            merged.videoOutputPathPrev = current.videoOutputPath
          }
        }
      }
      setSetting('app', merged)
      // 目录配置有缓存，保存后立即失效，下一次写入就用新目录
      invalidateStorageRoots()
      return ok(merged)
    } catch (error) { return sendError(reply, error) }
  })

  // 飞书通知测试：允许带上还没保存的 webhook/secret，先验证再落库
  app.post('/api/settings/notify/test', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const saved = getSetting<Record<string, any>>('app', {})
      const rawChannel = body.channel ?? saved.notifyChannel
      const channel = rawChannel === 'app' ? 'app' : rawChannel === 'both' ? 'both' : 'webhook'
      const webhook = String(body.webhook ?? saved.notifyFeishuWebhook ?? '').trim()
      const secret = String(body.secret ?? saved.notifyFeishuSecret ?? '').trim()
      const botId = String(body.botId ?? saved.notifyBotId ?? '').trim()
      const receiveId = String(body.receiveId ?? saved.notifyReceiveId ?? '').trim()
      const receiveType = (body.receiveType ?? saved.notifyReceiveType) === 'chat_id' ? 'chat_id' : 'open_id'
      const result = await sendFeishuNotify(
        `✅ ReelForge 通知测试\n时间：${new Date().toLocaleString('zh-CN', { hour12: false })}\n通道：${channel === 'app' ? '应用机器人' : channel === 'both' ? '两个都发' : '群机器人 Webhook'}\n如果你在飞书里看到这条消息，说明通知配置正确。`,
        { channel, webhook, secret, botId, receiveId, receiveType },
      )
      if (!result.ok) throw new ApiError(400, result.message)
      return ok({ ok: true }, '测试消息已发送，请查看飞书群')
    } catch (error) { return sendError(reply, error) }
  })

  // 文件存储位置：设置页只给两个输入框（素材 / 视频），这里回当前生效值与默认位置。
  // 不把 data/tenants/... 一串服务端绝对路径铺给客户看——那是部署细节，客户只需要知道自己填了什么。
  app.get('/api/settings/storage', async (_req, reply) => {
    try {
      const app = { ...DEFAULT_SETTINGS, ...getSetting<Record<string, any>>('app', {}) }
      const userId = currentUserId()
      const tenantName = tenantDirNameOf(userId)
      return ok({
        materialCustom: String(app.materialStoragePath || ''),
        videoCustom: String(app.videoOutputPath || ''),
        // 当前实际生效的目录（诊断用：填错路径时能看出到底解析到哪）
        materialPath: kindBase(userId, 'uploads'),
        videoPath: kindBase(userId, 'videos'),
        // 默认位置的相对描述，给输入框当 placeholder，比绝对路径好读
        materialDefault: `data/tenants/${tenantName}/uploads`,
        videoDefault: `data/tenants/${tenantName}/videos`,
      })
    } catch (error) { return sendError(reply, error) }
  })

  // 服务端状态：运维信息仅管理员可见，且只回安全字段，不暴露 dbPath / dataDir 等绝对路径
  app.get('/api/settings/server-info', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可查看服务端状态')
      return ok({
        version: process.env.APP_VERSION || '1.0.0',
        platform: process.platform,
        uptime: Math.floor(process.uptime()),
        crypto: cryptoStatus(),
        modes: { localWorker: false, cloudAdapters: true },
      })
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 恢复默认设置。
   *
   * 存储目录不属于「可重置项」：把 materialStoragePath / videoOutputPath 连同它们的 Prev 一起清掉，
   * 已经落在自定义盘上的素材与成片会立刻 404（文件还在，但既不在配置目录、也没有回退候选），
   * 用户会认为数据被删了。所以这里只重置业务开关，目录原样保留。
   */
  app.delete('/api/settings/app', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可恢复默认设置')
      const current = getSetting<Record<string, any>>('app', {})
      const kept: Record<string, any> = {
        materialStoragePath: current.materialStoragePath || '',
        materialStoragePathPrev: current.materialStoragePathPrev || '',
        videoOutputPath: current.videoOutputPath || '',
        videoOutputPathPrev: current.videoOutputPathPrev || '',
      }
      deleteSetting('app')
      setSetting('app', kept)
      invalidateStorageRoots()
      return ok(kept)
    } catch (error) { return sendError(reply, error) }
  })
}
