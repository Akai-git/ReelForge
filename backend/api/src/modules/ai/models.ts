import { db, parseJson } from '../../db.js'
import { decrypt, encrypt } from '../../crypto.js'
import { ApiError } from '../../response.js'
import { assertStoredModelUrl } from '../../security.js'
import { newId, nowIso } from '../../ids.js'
import { currentUserId } from '../../tenant.js'
import { isStrictImageModel, strictImageModelError } from './image-model-policy.js'

export type ModelType = 'video' | 'image' | 'llm' | 'text' | 'tts' | 'asr' | 'embedding' | 'voice-clone'

export interface ModelConfig {
  id: string
  type: ModelType
  name: string
  provider: string
  apiUrl: string
  apiKey: string
  modelName: string
  isDefault: boolean
  isEnabled: boolean
  params?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

interface ModelRow {
  id: string
  type: string
  name: string
  provider: string
  api_url: string
  api_key_enc: string
  model_name: string
  is_default: number
  is_enabled: number
  params: string
  created_at: string
  updated_at: string
}

const MODEL_TYPES = new Set<ModelType>(['video', 'image', 'llm', 'text', 'tts', 'asr', 'embedding', 'voice-clone'])

/** 报错文案用中文类型名：直接抛「未配置默认 llm 模型」用户不知道 llm 是什么 */
const TYPE_LABEL: Record<ModelType, string> = {
  llm: '文本',
  text: '文本',
  image: '图片',
  video: '视频',
  tts: '配音',
  asr: '语音识别',
  embedding: '向量',
  'voice-clone': '音色克隆',
}

function toPublic(row: ModelRow): ModelConfig {
  return {
    id: row.id,
    type: row.type as ModelType,
    name: row.name,
    provider: row.provider,
    apiUrl: row.api_url,
    // 列表接口只回一个占位，明文永远不进响应
    apiKey: row.api_key_enc ? '••••••••' : '',
    modelName: row.model_name,
    isDefault: !!row.is_default,
    isEnabled: !!row.is_enabled,
    params: parseJson(row.params, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * 解密密钥短缓存。
 *
 * 视频任务轮询（3–8s 一次 × 镜头数）会反复走 resolveModel，每次都重新 AES 解密一遍密钥；
 * 只缓存解密结果、元数据仍按行实时读，既不丢实时性也省掉重复解密。
 * key 必须带租户前缀：模型 id 允许调用方自填，跨租户撞 id 时绝不能让 B 拿到 A 的 key。
 */
const API_KEY_CACHE_TTL_MS = 60_000
const apiKeyCache = new Map<string, { at: number; apiKey: string }>()

function apiKeyCacheKey(id: string): string {
  try { return `${currentUserId()}:${id}` } catch { return `:${id}` }
}

function invalidateApiKeyCache(id?: string): void {
  if (!id) { apiKeyCache.clear(); return }
  for (const key of apiKeyCache.keys()) {
    if (key.slice(key.lastIndexOf(':') + 1) === id) apiKeyCache.delete(key)
  }
}

function decryptApiKey(id: string, enc: string): string {
  if (!enc) return ''
  const key = apiKeyCacheKey(id)
  const hit = apiKeyCache.get(key)
  if (hit && Date.now() - hit.at < API_KEY_CACHE_TTL_MS) return hit.apiKey
  const apiKey = decrypt(enc)
  apiKeyCache.set(key, { at: Date.now(), apiKey })
  return apiKey
}

/** 内部使用：拿到解密后的真实密钥，绝不对外暴露 */
function getModelDecrypted(id: string): ModelConfig & { apiKey: string } {
  const row = db.prepare('SELECT * FROM models WHERE id = ?').get(id) as ModelRow | undefined
  if (!row) throw new ApiError(404, '模型配置不存在')
  let apiKey = ''
  try {
    apiKey = decryptApiKey(id, row.api_key_enc || '')
  } catch {
    // 密文损坏（换过密钥/被篡改）时给出可操作的中文提示，而不是裸抛 500
    throw new ApiError(500, '模型密钥密文无法解密（可能更换过加密密钥），请重新保存该模型的 API Key')
  }
  return { ...toPublic(row), apiKey }
}

/**
 * 设置页「获取模型 / 测试连接」用：编辑已有模型时前端只回显掩码，
 * 带上 modelId 就能复用已保存的密钥，不必让用户为了点一下测试再重新粘贴 Key。
 * 找不到模型就返回空串，让调用方按「没填密钥」处理。
 */
export function storedModelApiKey(id?: string): string {
  if (!id) return ''
  const row = db.prepare('SELECT api_key_enc FROM models WHERE id = ?').get(id) as { api_key_enc: string } | undefined
  if (!row?.api_key_enc) return ''
  try {
    return decryptApiKey(id, row.api_key_enc)
  } catch {
    return ''
  }
}

export function listModels(): ModelConfig[] {
  const rows = db.prepare('SELECT * FROM models ORDER BY created_at DESC').all() as ModelRow[]
  return rows.map(toPublic)
}

function getModel(id: string): ModelConfig {
  const row = db.prepare('SELECT * FROM models WHERE id = ?').get(id) as ModelRow | undefined
  if (!row) throw new ApiError(404, '模型配置不存在')
  return toPublic(row)
}

/**
 * 按官方文档补协议参数。
 *
 * 各家差异不只是地址：百炼的兼容地址只覆盖文本类（图像/视频/语音都在原生接口），
 * 火山方舟视频是「内容生成任务」，可灵是 JWT + text2video/image2video，
 * 讯飞是 WebSocket + HMAC 签名，百度语音要 OAuth 换 access_token。
 * 用户手工加模型时不可能知道这些差异，这里按主机名自动补协议与鉴权方式，
 * 避免「加完模型 → 调用 404/401 → 回来猜地址」这个循环。
 */
function normalizeModelParams(
  type: ModelType,
  apiUrl: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const dashscope = /dashscope[-\w]*\.aliyuncs\.com|\.maas\.aliyuncs\.com|qianwenaiapi\.com/i.test(apiUrl)
  const ark = /volces\.com/i.test(apiUrl)
  const kling = /klingai\.com/i.test(apiUrl)
  const xfyun = /xfyun\.cn/i.test(apiUrl)
  const baidu = /baidu(bce)?\.com/i.test(apiUrl)
  // 腾讯云 API 3.0 原生接口必须走 TC3 签名；OpenAI 兼容域名（api.hunyuan.cloud.tencent.com）是 Bearer
  const tencentTc3 = /hunyuan\.tencentcloudapi\.com/i.test(apiUrl)

  if (type === 'image') {
    if (!dashscope || params.editMode || params.imageProtocol) return params
    return {
      ...params,
      editMode: 'dashscope',
      imageProtocol: 'dashscope',
      imagePath: 'services/aigc/multimodal-generation/generation',
      editPath: 'services/aigc/multimodal-generation/generation',
    }
  }

  if (type === 'video') {
    // 视频只有百炼/方舟/可灵需要显式协议；其余厂商走 params.submitPath/queryPath（预设已带）
    if (params.videoProtocol) return params
    if (dashscope) return { ...params, videoProtocol: 'dashscope' }
    if (ark) return { ...params, videoProtocol: 'ark' }
    if (kling) return { ...params, videoProtocol: 'kling', authMode: 'kling' }
    return params
  }

  if (type === 'tts') {
    if (params.speechProtocol) return params
    if (xfyun) return { ...params, speechProtocol: 'xfyun', authMode: 'xfyun' }
    if (baidu) return { ...params, speechProtocol: 'baidu', authMode: 'baidu' }
    if (!dashscope) return params
    // qwen3-tts 在多模态同步接口上；cosyvoice 要 SpeechSynthesizer（预设会覆盖 speechPath）
    return {
      ...params,
      speechProtocol: 'dashscope',
      speechPath: String(params.speechPath || 'services/aigc/multimodal-generation/generation'),
    }
  }

  if (type === 'asr') {
    if (params.asrProtocol) return params
    if (xfyun) return { ...params, asrProtocol: 'xfyun', authMode: 'xfyun' }
    if (baidu) return { ...params, asrProtocol: 'baidu', authMode: 'baidu' }
    if (!dashscope) return params
    return {
      ...params,
      asrProtocol: 'dashscope',
      transcribePath: String(params.transcribePath || 'services/aigc/multimodal-generation/generation'),
    }
  }

  if (type === 'voice-clone') {
    // 音色克隆不是合成接口：三家端点结构不同。已显式指定协议/自建网关则完全尊重 params。
    if (params.voiceCloneProtocol) return params
    // 阿里云百炼：一个 customization 端点靠 action 区分 create/list
    if (/maas\.aliyuncs\.com|dashscope\.aliyuncs\.com/i.test(apiUrl)) {
      return {
        ...params,
        voiceCloneProtocol: 'dashscope',
        voiceClonePath: 'api/v1/services/audio/tts/customization',
      }
    }
    // 火山豆包：注册 + 查询两个端点（查询只支持按 speaker_id）
    if (/volces\.com|volcengine/i.test(apiUrl)) {
      return {
        ...params,
        voiceCloneProtocol: 'volcengine',
        voiceClonePath: 'api/v3/tts/voice_clone',
        voiceListPath: 'api/v3/tts/get_voice',
      }
    }
    // MiniMax 官方地址补默认路径，自建网关可在 params 覆盖
    if (!/minimax/i.test(apiUrl)) return params
    return {
      ...params,
      voiceCloneProtocol: 'minimax',
      voiceListPath: 'v1/get_voice',
      voiceUploadPath: 'v1/files/upload',
      voiceClonePath: 'v1/voice_clone',
    }
  }

  if (type === 'llm' || type === 'text') {
    if (tencentTc3 && !params.authMode) return { ...params, authMode: 'tc3' }
    return params
  }

  return params
}

/**
 * 3D 生成模型：火山方舟把 Seed3D 与影眸 Hyper3D 都放在 3D 生成里，
 * 它们只有异步任务接口（产出 glb/obj），配成图片模型后调 /images/generations 必 404，
 * 而 404 又会被误读成「地址填错」，用户会去改一个本来就对的地址。
 *
 * 名字认得越全越好：厂商上架新模型时命名基本都带 3d / hyper3d / hunyuan3d 这类标记。
 */
const THREE_D_MODEL_RE = /seed3d|seed-3d|seed_3d|hyper3d|hyper-3d|doubao-3d|hunyuan3d|hunyuan-3d|tripo|rodin|meshy|(?:^|[-_\s])3d(?:[-_\s]|$)/i

export function isThreeDModel(modelName: unknown): boolean {
  return THREE_D_MODEL_RE.test(String(modelName ?? ''))
}

/** 我方模型类型（与服务商无关的内部枚举；来源是服务商能力字段，不靠名字猜） */
export type ModelKind = '3d' | 'embedding' | 'asr' | 'tts' | 'video' | 'image' | 'llm'

/**
 * 百炼 /api/v1/models 返回的 capabilities → 我方类型。
 * 一个模型可能同时具备多种能力（qwen-omni 既 TG 又 VU），所以这里返回数组而不是单值。
 */
const CAPABILITY_KINDS: Record<string, ModelKind> = {
  TG: 'llm',
  Reasoning: 'llm',
  VU: 'llm',
  'Realtime-Chatting': 'llm',
  IG: 'image',
  VG: 'video',
  TTS: 'tts',
  'Realtime-Text-to-Speech': 'tts',
  ASR: 'asr',
  'Realtime-ASR': 'asr',
  'Realtime-Audio-Translate': 'asr',
  TR: 'embedding',
  ME: 'embedding',
  '3D-generation': '3d',
}

/**
 * 按类型查百炼模型列表时先粗筛的 capabilities。
 * 只用来少拉点数据，最终归属仍按每条模型自己的 capabilities 判定。
 */
const CAPS_FOR_TYPE: Record<ModelKind, string[]> = {
  llm: ['TG', 'Reasoning', 'VU', 'Realtime-Chatting'],
  image: ['IG'],
  video: ['VG'],
  tts: ['TTS', 'Realtime-Text-to-Speech'],
  asr: ['ASR', 'Realtime-ASR', 'Realtime-Audio-Translate'],
  embedding: ['TR', 'ME'],
  '3d': ['3D-generation'],
}

/** 我方类型对应的查询 capability 列表（未知类型返回空数组，调用方不要加过滤参数） */
export function capsForType(type: ModelType): string[] {
  const kind = (type === 'text' ? 'llm' : type) as ModelKind
  return CAPS_FOR_TYPE[kind] || []
}

/** 服务的 capabilities 字段（名字/数组都可能）→ 我方类型集合；没有可用信息返回空数组 */
export function kindsFromCaps(caps: unknown): ModelKind[] {
  const list = Array.isArray(caps) ? caps : (caps ? String(caps).split(/[\s,]+/) : [])
  const out: ModelKind[] = []
  for (const raw of list) {
    const kind = CAPABILITY_KINDS[String(raw || '').trim()]
    if (kind && !out.includes(kind)) out.push(kind)
  }
  return out
}

/** 3D 模型被当成图片模型时的统一报错文案 */
export function threeDAsImageMessage(modelName: unknown): string {
  const name = String(modelName ?? '') || '该模型'
  return `${name} 是 3D 生成模型，只提供异步任务接口（产出 glb/obj 等 3D 文件），`
    + '不能配成图片生成模型——图片出图接口对它只会返回 404。'
    + '图片生成请选该厂商的图片模型（火山方舟为 doubao-seedream-* 系列）。'
}

export function createModel(input: Partial<ModelConfig>): ModelConfig {
  const type = String(input.type || '') as ModelType
  if (!MODEL_TYPES.has(type)) throw new ApiError(400, '模型类型不合法')
  if (!input.name?.trim()) throw new ApiError(400, '模型名称不能为空')
  const apiUrl = String(input.apiUrl || '')
  assertStoredModelUrl(apiUrl)
  if (type === 'image' && isThreeDModel(input.modelName)) {
    throw new ApiError(400, threeDAsImageMessage(input.modelName))
  }
  if (type === 'image' && !isStrictImageModel({ apiUrl, modelName: input.modelName })) {
    throw new ApiError(400, strictImageModelError({ apiUrl, modelName: input.modelName }))
  }
  const id = input.id || newId('model')
  const now = nowIso()
  // 该类型第一个模型自动设默认：用户的真实诉求是「加完就能用」，
  // 漏点「设为默认」就会在创作时收到一条让人看不懂的报错
  const hasSameType = Boolean(db.prepare('SELECT 1 FROM models WHERE type = ? LIMIT 1').get(type))
  const wantDefault = input.isDefault === true || (!hasSameType && input.isDefault !== false)
  if (wantDefault) {
    db.prepare('UPDATE models SET is_default = 0 WHERE type = ?').run(type)
  }
  db.prepare(`
    INSERT INTO models(id, type, name, provider, api_url, api_key_enc, model_name,
      is_default, is_enabled, params, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, type, input.name, input.provider || '', apiUrl,
    input.apiKey && input.apiKey !== '••••••••' ? encrypt(input.apiKey) : '',
    input.modelName || '', wantDefault ? 1 : 0, input.isEnabled === false ? 0 : 1,
    JSON.stringify(normalizeModelParams(type, apiUrl, input.params || {})), now, now,
  )
  invalidateApiKeyCache(id)
  return getModel(id)
}

export function updateModel(id: string, input: Partial<ModelConfig>): ModelConfig {
  const current = db.prepare('SELECT * FROM models WHERE id = ?').get(id) as ModelRow | undefined
  if (!current) throw new ApiError(404, '模型配置不存在')
  const type = (input.type || current.type) as ModelType
  if (!MODEL_TYPES.has(type)) throw new ApiError(400, '模型类型不合法')
  const nextModelName = input.modelName ?? current.model_name
  if (type === 'image' && isThreeDModel(nextModelName)) {
    throw new ApiError(400, threeDAsImageMessage(nextModelName))
  }
  const apiUrl = input.apiUrl === undefined ? current.api_url : String(input.apiUrl || '')
  assertStoredModelUrl(apiUrl)
  const identityChanged = (input.type !== undefined && input.type !== current.type)
    || input.apiUrl !== undefined
    || input.modelName !== undefined
  if (identityChanged && type === 'image' && !isStrictImageModel({ apiUrl, modelName: nextModelName })) {
    throw new ApiError(400, strictImageModelError({ apiUrl, modelName: nextModelName }))
  }
  if (input.isDefault) db.prepare('UPDATE models SET is_default = 0 WHERE type = ?').run(type)
  // 前端回显的是掩码，保存时保留原密钥，避免把 '••••••••' 当作真 Key 写库
  const keyEnc = input.apiKey === undefined || input.apiKey === '••••••••'
    ? current.api_key_enc
    : input.apiKey === '' ? '' : encrypt(input.apiKey)

  db.prepare(`
    UPDATE models SET type=?, name=?, provider=?, api_url=?, api_key_enc=?, model_name=?,
      is_default=?, is_enabled=?, params=?, updated_at=? WHERE id=?
  `).run(
    type, input.name ?? current.name, input.provider ?? current.provider,
    apiUrl, keyEnc,
    input.modelName ?? current.model_name,
    input.isDefault === undefined ? current.is_default : input.isDefault ? 1 : 0,
    input.isEnabled === undefined ? current.is_enabled : input.isEnabled ? 1 : 0,
    JSON.stringify(normalizeModelParams(type, apiUrl, input.params ?? parseJson(current.params, {}))),
    nowIso(), id,
  )
  invalidateApiKeyCache(id)
  return getModel(id)
}

export function deleteModel(id: string): void {
  const result = db.prepare('DELETE FROM models WHERE id = ?').run(id)
  if (result.changes === 0) throw new ApiError(404, '模型配置不存在')
  invalidateApiKeyCache(id)
}

/**
 * 取某类型的默认启用模型。
 *
 * 用户经常只添加模型、忘了打开「设为默认」，过去的实现直接抛 400 整条创作流程失败。
 * 现在按「默认 → 该类型最早的可用模型」兜底：只要填了地址和启用，就能用；
 * 一个可用模型都没有时才报错，并且文案说人话（「文本模型」而不是 llm）。
 */
function requireDefaultModel(type: ModelType): ModelConfig & { apiKey: string } {
  const label = TYPE_LABEL[type] || type
  let row = db.prepare(
    'SELECT * FROM models WHERE type = ? AND is_default = 1 AND is_enabled = 1 LIMIT 1',
  ).get(type) as ModelRow | undefined
  if (!row) {
    row = db.prepare(
      'SELECT * FROM models WHERE type = ? AND is_enabled = 1 ORDER BY created_at ASC LIMIT 1',
    ).get(type) as ModelRow | undefined
    if (row) {
      console.warn(`[models] ${type} 没有设为默认的模型，暂时使用「${row.name || row.model_name}」`)
    }
  }
  // 「文本模型」和「语言模型」是同一类东西：历史数据里可能只配了 text，
  // 不能让创作流程因为类型名不同就报「未配置文本模型」
  if (!row && type === 'llm') {
    row = db.prepare(
      'SELECT * FROM models WHERE type = ? AND is_enabled = 1 ORDER BY created_at ASC LIMIT 1',
    ).get('text') as ModelRow | undefined
  }
  if (!row) throw new ApiError(400, `未配置${label}模型，请到「设置 → 模型配置」添加一个并启用`)
  if (!row.api_url) throw new ApiError(400, `「${row.name || row.model_name}」未填写接口地址，请到「设置 → 模型配置」补上`)
  return { ...toPublic(row), apiKey: decryptApiKey(row.id, row.api_key_enc || '') }
}

/**
 * 图片模型的默认解析：只在白名单里找，顺序为「默认 → 最早启用的严格模型」。
 * 这样历史库里即使还留着 OpenAI / 硅基 / 智谱等旧模型，也不会被默认兜底选中。
 */
function requireStrictImageModel(): ModelConfig & { apiKey: string } {
  const rows = db.prepare(
    'SELECT * FROM models WHERE type = ? AND is_enabled = 1 AND COALESCE(api_url, \'\') <> \'\' '
      + 'ORDER BY is_default DESC, created_at ASC',
  ).all('image') as ModelRow[]
  const row = rows.find((item) => isStrictImageModel({ apiUrl: item.api_url, modelName: item.model_name }))
  if (!row) throw new ApiError(400, strictImageModelError())
  if (row.is_default !== 1) {
    console.warn(`[models] 图片模型没有严格白名单内的默认项，暂时使用「${row.name || row.model_name}」`)
  }
  return { ...toPublic(row), apiKey: decryptApiKey(row.id, row.api_key_enc || '') }
}

/**
 * 某类型是否已就绪（有默认、启用、填了接口地址）。
 *
 * 给「可选增强」用：像商品链接补全卖点这种事，配了模型可以更聪明，没配也必须能用。
 * 这类地方先问一句再决定要不要调，而不是直接调然后抛 400 让整条流程失败。
 */
export function hasDefaultModel(type: ModelType): boolean {
  // 与 requireDefaultModel 同口径：有默认用默认，没默认也算「可用」，
  // 否则用户漏设默认时这类可选增强会静默不生效，排查起来毫无线索
  const row = db.prepare(
    "SELECT 1 FROM models WHERE type = ? AND is_enabled = 1 AND COALESCE(api_url, '') <> '' LIMIT 1",
  ).get(type)
  if (row) return true
  // 文本模型与语言模型互通
  if (type === 'llm') {
    return Boolean(db.prepare(
      "SELECT 1 FROM models WHERE type = 'text' AND is_enabled = 1 AND COALESCE(api_url, '') <> '' LIMIT 1",
    ).get())
  }
  return false
}

/**
 * 按前端传来的模型 ID 取；ID 为空时回退到默认模型。
 *
 * 前端现在允许各功能页手动选模型（同类可能配了多个平台），所以显式 ID 必须在这里
 * 校验类型：把 TTS 的 id 传给视频接口，过去会直接拿错模型去请求上游，报错信息
 * 还停留在「HTTP 404」，排查成本极高。类型不符/已停用/没地址都在这里说清楚。
 */
export function resolveModel(type: ModelType, id?: string): ModelConfig & { apiKey: string } {
  if (!id) {
    if (type === 'image') return requireStrictImageModel()
    return requireDefaultModel(type)
  }
  const row = db.prepare('SELECT * FROM models WHERE id = ?').get(id) as ModelRow | undefined
  if (!row) throw new ApiError(404, '所选模型不存在或已删除，请重新选择')
  const rowType = row.type as ModelType
  // 语言模型与旧「文本模型」互通，其余必须严格同类型
  const compatible = rowType === type || (type === 'llm' && rowType === 'text')
  if (!compatible) {
    throw new ApiError(400, `所选模型是「${TYPE_LABEL[rowType] || rowType}」类型，不能当${TYPE_LABEL[type] || type}使用，请重新选择`)
  }
  if (!row.is_enabled) {
    throw new ApiError(400, `所选${TYPE_LABEL[type] || type}「${row.name || row.model_name}」已停用，请到「设置 → 模型配置」启用或换一个`)
  }
  if (!String(row.api_url || '').trim()) {
    throw new ApiError(400, `「${row.name || row.model_name}」未填写接口地址，请到「设置 → 模型配置」补上`)
  }
  const model = getModelDecrypted(id)
  if (type === 'image' && !isStrictImageModel(model)) {
    throw new ApiError(400, strictImageModelError(model))
  }
  return model
}

