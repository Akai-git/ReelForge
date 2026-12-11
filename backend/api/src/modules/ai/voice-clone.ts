import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { db, getSetting, setSetting } from '../../db.js'
import { ApiError } from '../../response.js'
import { safeFetch, safeJoinUrl } from '../../security.js'
import { requireStoredPath } from '../../storage.js'
import { resolveModel, type ModelConfig } from './models.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// modules/ai 向上 5 层是项目根（src/dist 两种布局都成立）
const PROJECT_ROOT = path.resolve(HERE, '../../../../..')
const KOKORO_AUDIO_DIR = path.join(PROJECT_ROOT, 'frontend', 'public', 'kokoro', 'audio')
const execFileAsync = promisify(execFile)
const MAP_KEY = 'voiceCloneMap'

export interface CloneVoiceOption {
  id: string
  name: string
  /** system=厂商预置；cloning=接口创建；generation=音色设计；local=本平台刚上传、厂商列表尚未返回 */
  source: 'system' | 'cloning' | 'generation' | 'local'
}

type CloneModelLike = Pick<ModelConfig, 'apiUrl' | 'apiKey'> & {
  id?: string
  name?: string
  modelName?: string
  provider?: string
  params?: Record<string, unknown>
}

interface CloneMapEntry {
  id: string
  name: string
  at: string
}
type CloneMap = Record<string, CloneMapEntry>

/** 支持三家：MiniMax、阿里云百炼、火山引擎豆包 */
type CloneProtocol = 'minimax' | 'dashscope' | 'volcengine'

function cloneProtocol(model: CloneModelLike): CloneProtocol {
  const explicit = String(model.params?.voiceCloneProtocol || '').toLowerCase()
  if (explicit === 'dashscope' || explicit === 'volcengine' || explicit === 'minimax') return explicit
  // 没显式指定时按主机名兜底，兼容早期手填的模型
  const apiUrl = String(model.apiUrl || '').toLowerCase()
  if (/volces\.com|volcengine/.test(apiUrl)) return 'volcengine'
  if (/aliyuncs\.com|dashscope/.test(apiUrl)) return 'dashscope'
  if (/minimax/.test(apiUrl)) return 'minimax'
  throw new ApiError(400, '当前音色克隆模型没有可识别的协议；请选对应厂商预设，或在参数里设置 voiceCloneProtocol')
}

function cloneMapKey(modelId: string, voice: string): string {
  return `${modelId}::${voice}`
}

/** 把所有克隆映射读出来；只删单条时需要整表回写 */
function readCloneMap(): CloneMap {
  return getSetting<CloneMap>(MAP_KEY, {}) || {}
}

/**
 * 模型地址统一收敛到站点根，再按 params 里的路径拼。
 * MiniMax 预设给的是 https://api.minimaxi.com/v1，需剥掉 /v1；阿里/火山预设给的是
 * /api/v1、/api/v3 —— 这些是接口路径的一部分，不能剥，交给调用方决定是否裁剪。
 */
function cloneBase(apiUrl: string, protocol: CloneProtocol): string {
  let url = String(apiUrl || '').trim().replace(/\/+$/, '')
  // 预设的 apiUrl 已经带版本前缀时剥掉，避免和 voiceClonePath 里的前缀重复：
  //   MiniMax https://api.minimaxi.com/v1        + v1/get_voice
  //   百炼    https://dashscope.aliyuncs.com/api/v1 + api/v1/services/...
  // 火山预设给的是站点根（https://voice.cn-beijing.volces.com），无需裁剪。
  if (protocol === 'minimax') url = url.replace(/\/v\d+$/i, '')
  if (protocol === 'dashscope') url = url.replace(/\/api\/v\d+$/i, '')
  if (protocol === 'volcengine') url = url.replace(/\/api\/v\d+$/i, '')
  return url
}

interface CloneEndpoints {
  list: string
  create: string
  /** 只有 MiniMax 需要先上传文件；阿里/火山走 Base64，upload 为空 */
  upload?: string
  /** 火山 get_voice 只能按 id 查，没有列表能力 */
  listSupported: boolean
}

function cloneEndpoints(model: CloneModelLike): CloneEndpoints {
  const params = model.params || {}
  const protocol = cloneProtocol(model)
  const base = cloneBase(model.apiUrl, protocol)
  if (!base) throw new ApiError(400, '音色克隆模型未填写接口地址，请到「设置 → 模型配置」补上')
  if (protocol === 'minimax') {
    return {
      list: safeJoinUrl(base, String(params.voiceListPath || 'v1/get_voice')),
      upload: safeJoinUrl(base, String(params.voiceUploadPath || 'v1/files/upload')),
      create: safeJoinUrl(base, String(params.voiceClonePath || 'v1/voice_clone')),
      listSupported: true,
    }
  }
  if (protocol === 'dashscope') {
    // 百炼声音复刻：同一个 customization 端点靠 input.action 区分 create/list
    const path = String(params.voiceClonePath || 'api/v1/services/audio/tts/customization')
    const endpoint = safeJoinUrl(base, path)
    return { list: endpoint, create: endpoint, listSupported: true }
  }
  // 火山豆包：注册与查询两个端点，查询只支持按 speaker_id 查单个
  return {
    list: safeJoinUrl(base, String(params.voiceListPath || 'api/v3/tts/get_voice')),
    create: safeJoinUrl(base, String(params.voiceClonePath || 'api/v3/tts/voice_clone')),
    listSupported: false,
  }
}

function authHeader(model: CloneModelLike, apiKey: string): Record<string, string> {
  if (!apiKey) return {}
  if (cloneProtocol(model) === 'volcengine') {
    // 火山豆包：X-Api-Key 鉴权 + 每次请求唯一 UUID
    return { 'X-Api-Key': apiKey, 'X-Api-Request-Id': randomUUID() }
  }
  return { Authorization: `Bearer ${apiKey}` }
}

/**
 * 三家错误格式不同：
 *   MiniMax  HTTP 200 + base_resp.status_code != 0
 *   百炼     HTTP 200 + code != 空 / 失败在 message，或 HTTP 4xx
 *   火山     HTTP 200 + code != 0（成功时通常无 code 字段）
 */
async function postJson(model: CloneModelLike, url: string, body: unknown): Promise<any> {
  const protocol = cloneProtocol(model)
  const response = await safeFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...authHeader(model, model.apiKey),
    },
    body: JSON.stringify(body),
  })
  const text = await response.text().catch(() => '')
  if (response.status === 401 || response.status === 403) {
    throw new ApiError(401, `音色克隆接口鉴权失败（HTTP ${response.status}），请检查 API Key 是否开通声音复刻权限`)
  }
  if (!response.ok) throw new ApiError(502, `音色克隆接口返回 HTTP ${response.status}：${text.slice(0, 200)}`)
  let data: any = null
  try { data = text ? JSON.parse(text) : {} } catch { throw new ApiError(502, '音色克隆接口返回的不是 JSON') }
  if (protocol === 'minimax') {
    const status = Number(data?.base_resp?.status_code)
    if (Number.isFinite(status) && status !== 0) {
      const msg = String(data?.base_resp?.status_msg || '')
      // 2038=未实名/未开通；2039=voice_id 已存在（映射丢失时也按复用成功处理，外面会接住）
      const hint = status === 2038 ? '（MiniMax 声音克隆需先完成实名认证并开通音色复刻）' : ''
      throw new ApiError(502, `音色克隆接口失败（${status}）：${msg}${hint}`)
    }
    return data
  }
  // 百炼/火山：HTTP 200 但 code 非 0 表示业务失败；火山成功时无 code
  const code = data?.code
  if (code !== undefined && code !== null && Number(code) !== 0) {
    throw new ApiError(502, `音色克隆接口失败（${code}）：${String(data?.message || '')}`)
  }
  return data
}

function flattenMiniMaxVoices(data: any): CloneVoiceOption[] {
  const groups: Array<[string, CloneVoiceOption['source']]> = [
    ['system_voice', 'system'],
    ['voice_cloning', 'cloning'],
    ['voice_generation', 'generation'],
  ]
  const root = data?.data && typeof data.data === 'object' ? data.data : data
  const out: CloneVoiceOption[] = []
  for (const [field, source] of groups) {
    const rows = Array.isArray(root?.[field]) ? root[field] : []
    for (const row of rows) {
      const id = String(row?.voice_id || '').trim()
      if (!id) continue
      out.push({ id, name: String(row?.voice_name || id).trim(), source })
    }
  }
  return out
}

function flattenDashscopeVoices(data: any): CloneVoiceOption[] {
  // 百炼 list_voice 返回 output.voice_list[]：voice_id / target_model / status
  const rows = data?.output?.voice_list
  if (!Array.isArray(rows)) return []
  return rows
    .map((row: any) => {
      const id = String(row?.voice_id || '').trim()
      if (!id) return null
      const status = String(row?.status || 'OK')
      // 审核中/未通过的音色不能用，过滤掉避免选了合成失败
      if (status !== 'OK') return null
      return { id, name: String(row?.target_model ? `${row.target_model} · ${id.slice(-8)}` : id), source: 'cloning' as const }
    })
    .filter(Boolean) as CloneVoiceOption[]
}

/** 从厂商拉取该 Key 下的音色；系统预置 + 手动上传/接口克隆的都包含 */
export async function fetchCloneVoices(config: CloneModelLike): Promise<CloneVoiceOption[]> {
  const endpoints = cloneEndpoints(config)
  const protocol = cloneProtocol(config)
  if (protocol === 'minimax') {
    const data = await postJson(config, endpoints.list, { voice_type: 'all' })
    return flattenMiniMaxVoices(data)
  }
  if (protocol === 'dashscope') {
    const data = await postJson(config, endpoints.list, {
      model: 'voice-enrollment',
      input: { action: 'list_voice', page_size: 100, page_index: 0 },
    })
    return flattenDashscopeVoices(data)
  }
  // 火山 V3 的 get_voice 只能按 speaker_id 查，没有列表接口 —— 这里返回空，
  // 由 listCloneVoices 用本地映射缓存兜底（克隆过的音色都进缓存）。
  return []
}

/** 设置页「测试连接」用：不落库，直接拿表单里的地址+Key 试一次 */
export async function probeCloneModel(config: CloneModelLike): Promise<{ ok: boolean; message: string }> {
  try {
    // 火山没有列表接口：用一个不存在的 speaker_id 查一次，能拿到规范响应即说明鉴权/路由通
    if (cloneProtocol(config) === 'volcengine') {
      const endpoints = cloneEndpoints(config)
      await postJson(config, endpoints.list, { speaker_id: '__probe_not_exist__' })
      return { ok: true, message: '接口可用：火山豆包声音复刻鉴权与路由正常（该接口不支持列出全部音色）' }
    }
    const voices = await fetchCloneVoices(config)
    const cloned = voices.filter((v) => v.source !== 'system').length
    return {
      ok: true,
      message: `接口可用：已获取 ${voices.length} 个音色（系统 ${voices.length - cloned} · 克隆/手动上传 ${cloned}）`,
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '音色克隆接口检测失败' }
  }
}

/**
 * 业务侧拉音色：厂商接口优先；网络失败时退回本地缓存，
 * 否则厂商短暂抖动会让正在写的脚本/机器人配置丢掉已克隆音色。
 */
export async function listCloneVoices(modelId?: string): Promise<CloneVoiceOption[]> {
  const model = resolveModel('voice-clone', modelId)
  const map = readCloneMap()
  const prefix = `${model.id}::`
  const local: CloneVoiceOption[] = Object.entries(map)
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, value]) => ({
      id: value.id,
      name: value.name || key.slice(prefix.length),
      source: 'local' as const,
    }))
  let remote: CloneVoiceOption[] = []
  try {
    remote = await fetchCloneVoices(model)
  } catch (error) {
    console.warn(`[voice-clone] 拉取厂商音色失败，暂用本地缓存：${error instanceof Error ? error.message : String(error)}`)
  }
  const merged = new Map<string, CloneVoiceOption>()
  for (const item of local) merged.set(item.id, item)
  for (const item of remote) merged.set(item.id, item)
  return [...merged.values()]
}

function providerVoiceId(kind: string, id: string, modelId: string): string {
  // MiniMax 限制：8-256 位，首字母英文，只能字母数字下划线中划线，末尾不能是 - / _。
  const suffix = createHash('sha256').update(`${modelId}:${kind}:${id}`).digest('hex').slice(0, 10)
  const clean = String(id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40).replace(/[-_]+$/, '')
  const head = kind === 'kokoro' ? 'Kk' : 'Mm'
  return `${head}_${clean || 'voice'}_${suffix}`
}

/** 取样音文件：Kokoro 样音在前端静态目录，音色库素材走租户存储 */
function sampleSource(kind: string, id: string): { file: string; name: string } {
  if (kind === 'kokoro') {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new ApiError(400, 'Kokoro 音色 id 不合法')
    const file = path.join(KOKORO_AUDIO_DIR, `${id}.mp3`)
    if (!file.startsWith(KOKORO_AUDIO_DIR + path.sep)) throw new ApiError(400, '样音路径不合法')
    return { file, name: `Kokoro ${id}` }
  }
  const row = db.prepare("SELECT id, name, url FROM materials WHERE id = ? AND type = 'voice'").get(id) as
    { id: string; name: string; url: string } | undefined
  if (!row) throw new ApiError(404, '音色库素材不存在或已删除，请重新上传参考音频')
  const rel = String(row.url || '').split('?')[0]
  if (!rel) throw new ApiError(400, '该音色素材没有可读取的音频文件')
  return { file: requireStoredPath(rel), name: row.name || '音色库素材' }
}

async function audioDuration(file: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file,
    ], { timeout: 20000 })
    return Number.parseFloat(String(stdout).trim()) || 0
  } catch {
    return 0
  }
}

/**
 * 三家声音复刻共同支持的参考音频格式。
 * 各家文档的并集更大（火山还有 ogg/aac/pcm），但那些格式另两家不认，
 * 所以入库只收这三种，克隆时按文件真实格式声明，不再一律当成 mp3。
 */
type SampleFormat = 'mp3' | 'wav' | 'm4a'

interface SampleFormatMeta {
  /** HTTP Content-Type 与 Data URI 前缀 */
  mime: string
  /** ffmpeg 输出编码参数（需要转码/裁剪时用） */
  codec: string[]
}

const SAMPLE_FORMATS: Record<SampleFormat, SampleFormatMeta> = {
  mp3: { mime: 'audio/mpeg', codec: ['-c:a', 'libmp3lame', '-q:a', '5'] },
  wav: { mime: 'audio/wav', codec: ['-c:a', 'pcm_s16le'] },
  m4a: { mime: 'audio/mp4', codec: ['-c:a', 'aac', '-b:a', '96k'] },
}

/** 入库白名单：只认三家共同支持的扩展名 */
const VOICE_SAMPLE_FORMATS: readonly SampleFormat[] = ['mp3', 'wav', 'm4a']

/**
 * 从文件名识别格式。不在白名单里的（历史数据里的 ogg/flac/aac）返回 null，
 * 由调用方回落转码成 mp3，避免出现「声明 mp3、内容 ogg」的错配。
 */
function sampleFormatOf(file: string): SampleFormat | null {
  const ext = path.extname(file).replace('.', '').toLowerCase()
  return (VOICE_SAMPLE_FORMATS as readonly string[]).includes(ext) ? (ext as SampleFormat) : null
}

interface PreparedSample {
  buffer: Buffer
  filename: string
  format: SampleFormat
  mime: string
  cleanup?: () => Promise<void>
}

/**
 * 准备参考音频，原则是「按实际格式走」而不是硬编码 mp3：
 * - 时长 10–60 秒且格式本身合规 → 原样透传，不动编码，避免无谓的有损转码；
 * - 需要处理（短于 10 秒循环拼到 12 秒 / 超过 60 秒截前 60 秒 / 格式不在白名单）
 *   → 重采样到 24kHz 单声道，容器尽量保持原格式，格式不认识才回落成 mp3。
 * 返回值带真实 format 与 mime，三家分支各按自己的字段声明，不再写死 'mp3'。
 */
async function prepareSample(file: string): Promise<PreparedSample> {
  const duration = await audioDuration(file)
  const native = sampleFormatOf(file)
  if (native && duration >= 10 && duration <= 60) {
    const buf = await readFile(file)
    return {
      buffer: buf,
      filename: path.basename(file),
      format: native,
      mime: SAMPLE_FORMATS[native].mime,
    }
  }
  if (duration > 300) throw new ApiError(400, '参考音频超过 5 分钟，声音复刻不接受')
  const format: SampleFormat = native ?? 'mp3'
  const dir = await mkdtemp(path.join(os.tmpdir(), 'voice-clone-'))
  const target = path.join(dir, `clone-sample.${format}`)
  // 短于 10 秒循环拼到 12 秒；超过 60 秒截前 60 秒
  const short = duration > 0 && duration < 10
  await execFileAsync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    ...(short ? ['-stream_loop', '2'] : []),
    '-i', file, '-t', short ? '12' : '60',
    '-vn', '-ac', '1', '-ar', '24000', ...SAMPLE_FORMATS[format].codec, target,
  ], { timeout: 60000 })
  const buffer = await readFile(target)
  return {
    buffer,
    filename: path.basename(target),
    format,
    mime: SAMPLE_FORMATS[format].mime,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

/** MiniMax 专用：multipart 上传样音拿 file_id（按真实格式填 Content-Type 和文件名） */
async function uploadSample(model: CloneModelLike, buffer: Buffer, filename: string, mime: string): Promise<string> {
  const endpoints = cloneEndpoints(model)
  const form = new FormData()
  form.append('purpose', 'voice_clone')
  form.append('file', new Blob([buffer], { type: mime }), filename)
  const response = await safeFetch(endpoints.upload!, {
    method: 'POST',
    headers: authHeader(model, model.apiKey),
    body: form,
  })
  const text = await response.text().catch(() => '')
  if (!response.ok) throw new ApiError(502, `样音上传失败（HTTP ${response.status}）：${text.slice(0, 200)}`)
  let data: any = null
  try { data = text ? JSON.parse(text) : {} } catch { throw new ApiError(502, '样音上传返回的不是 JSON') }
  const status = Number(data?.base_resp?.status_code)
  if (Number.isFinite(status) && status !== 0) {
    throw new ApiError(502, `样音上传失败（${status}）：${String(data?.base_resp?.status_msg || '')}`)
  }
  const fileId = data?.file?.file_id ?? data?.file_id
  if (!fileId) throw new ApiError(502, '样音上传没有拿到 file_id')
  return String(fileId)
}

/** 阿里云用 Base64 Data URI 直接带样音，不需要公网地址或预上传；前缀取真实 mime */
function audioDataUri(sample: PreparedSample): string {
  return `data:${sample.mime};base64,${sample.buffer.toString('base64')}`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 火山音色状态：只有 2 训练成功、4 已激活可以调用合成 */
const VOLC_STATUS: Record<number, string> = {
  0: '未找到', 1: '训练中', 2: '训练成功', 3: '训练失败', 4: '已激活',
}

/**
 * 火山复刻是异步任务：voice_clone 只负责提交，必须轮询 get_voice 到 status 2/4。
 * 之前只判断 status===0，导致训练中(1)、训练失败(3)都被当成成功，
 * 把不可用的 speaker_id 交给 TTS，合成阶段才失败。
 */
async function waitVolcClone(model: CloneModelLike, speakerId: string): Promise<void> {
  const endpoints = cloneEndpoints(model)
  const timeout = Number(model.params?.voiceCloneTimeoutMs ?? 180_000)
  const interval = Number(model.params?.voiceClonePollIntervalMs ?? 3_000)
  const deadline = Date.now() + timeout
  for (;;) {
    const data = await postJson(model, endpoints.list, { speaker_id: speakerId })
    const status = Number(data?.status)
    if (status === 2 || status === 4) return
    if (status === 0 || status === 3) {
      throw new ApiError(502, `火山声音复刻未成功：status=${status}（${VOLC_STATUS[status]}）`)
    }
    if (Date.now() > deadline) {
      throw new ApiError(
        504,
        `火山声音复刻超时（${Math.round(timeout / 1000)}s）：${VOLC_STATUS[status] || '未知状态'}，请稍后重试`,
      )
    }
    await sleep(interval)
  }
}

/**
 * 百炼音色部署是异步：create_voice 拿到 voice_id 后仍可能是 DEPLOYING，
 * 必须 query_voice 到 OK 才算可用；其它状态一律视为失败。
 */
async function waitDashscopeVoice(model: CloneModelLike, voiceId: string): Promise<void> {
  const endpoints = cloneEndpoints(model)
  const timeout = Number(model.params?.voiceCloneTimeoutMs ?? 120_000)
  const interval = Number(model.params?.voiceClonePollIntervalMs ?? 1_500)
  const deadline = Date.now() + timeout
  for (;;) {
    const data = await postJson(model, endpoints.list, {
      model: 'voice-enrollment',
      input: { action: 'query_voice', voice_id: voiceId },
    })
    const status = String(data?.output?.status || '')
    if (status === 'OK') return
    if (status !== 'DEPLOYING') {
      throw new ApiError(502, `百炼音色不可用：status=${status || '空'}（非 OK/DEPLOYING）`)
    }
    if (Date.now() > deadline) {
      throw new ApiError(504, `百炼音色部署超时（${Math.round(timeout / 1000)}s）：仍为 DEPLOYING`)
    }
    await sleep(interval)
  }
}

/** 上传样音 + 建克隆音色；返回厂商可直接用于合成的 voice_id */
export async function createCloneVoice(modelId: string | undefined, voice: string): Promise<CloneVoiceOption> {
  const raw = String(voice || '').trim()
  // voice: 是机器人配置里的历史写法，等价于 material:
  const match = /^(kokoro|material|voice):(.+)$/i.exec(raw)
  if (!match) throw new ApiError(400, '只有 Kokoro 预设或音色库素材需要上传样音克隆；已克隆音色可直接选用')
  const model = resolveModel('voice-clone', modelId)
  const key = cloneMapKey(model.id, raw)
  const cached = readCloneMap()[key]
  if (cached) return { id: cached.id, name: cached.name, source: 'local' }

  const [, kind, id] = match
  const sample = sampleSource(kind.toLowerCase(), id)
  const prepared = await prepareSample(sample.file)
  const protocol = cloneProtocol(model)
  try {
    const endpoints = cloneEndpoints(model)
    let voiceId: string

    if (protocol === 'minimax') {
      const fileId = await uploadSample(model, prepared.buffer, prepared.filename, prepared.mime)
      voiceId = providerVoiceId(kind.toLowerCase(), id, model.id)
      try {
        const data = await postJson(model, endpoints.create, {
          file_id: /^\d+$/.test(fileId) ? Number(fileId) : fileId,
          voice_id: voiceId,
          ...(model.modelName ? { model: model.modelName } : {}),
        })
        // 快速复刻是同步完成的，但音频命中风控时返回的 voice_id 不可用，
        // 必须在落映射之前拦掉，否则会一路带到合成阶段才报错。
        if (data?.input_sensitive === true) {
          throw new ApiError(
            422,
            `MiniMax 复刻音频命中风控（input_sensitive_type=${data?.input_sensitive_type ?? ''}），该音色不可用于合成`,
          )
        }
      } catch (error) {
        // 映射丢失但厂商侧已经有同 id 音色时直接复用，不要让用户反复上传扣额度
        if (!(error instanceof ApiError && /2039|already exists|已存在/i.test(error.message))) throw error
      }
    } else if (protocol === 'dashscope') {
      // 百炼：voice-enrollment/create_voice，audio 用 Base64 Data URI（无需公网地址）
      // target_model 必须是后续合成用的 TTS 模型名，否则合成会失败
      const targetModel = String(
        model.params?.voiceCloneTargetModel || model.modelName || 'cosyvoice-v3-flash',
      )
      const prefix = createHash('sha256').update(`${kind}:${id}`).digest('hex').slice(0, 10)
      const data = await postJson(model, endpoints.create, {
        model: 'voice-enrollment',
        input: {
          action: 'create_voice',
          target_model: targetModel,
          prefix,
          audio: audioDataUri(prepared),
        },
      })
      voiceId = String(data?.output?.voice_id || '').trim()
      if (!voiceId) throw new ApiError(502, '百炼声音复刻没有返回 voice_id')
      // 音色可能仍在部署，必须等 status=OK 才允许写入映射
      await waitDashscopeVoice(model, voiceId)
    } else {
      // 火山豆包：voice_clone 注册，speaker_id 用确定性 ID 便于映射丢失时复用；
      // audio.data 是 Base64（不带 data: 前缀），format 用样音的真实格式（pcm/m4a 必须传）
      const speakerId = providerVoiceId(kind.toLowerCase(), id, model.id)
      await postJson(model, endpoints.create, {
        speaker_id: speakerId,
        audio: { data: prepared.buffer.toString('base64'), format: prepared.format },
        language: Number(model.params?.voiceCloneLanguage ?? 0),
      })
      voiceId = speakerId
      // 提交只代表任务已受理，必须轮询到训练成功/已激活才能用于合成
      await waitVolcClone(model, speakerId)
    }

    const entry: CloneMapEntry = { id: voiceId, name: sample.name, at: new Date().toISOString() }
    const map = readCloneMap()
    map[key] = entry
    setSetting(MAP_KEY, map)
    return { id: voiceId, name: sample.name, source: 'local' }
  } finally {
    await prepared.cleanup?.()
  }
}

const pending = new Map<string, Promise<string>>()

/**
 * TTS 合成前的音色解析。
 * - clone:<voiceId>        → 已在厂商侧创建，直接用；
 * - kokoro:/material:      → 查缓存，没有就上传样音克隆（同一音色并发只传一次）；
 * - 其它                    → 原样透传，兼容厂商预置音色名。
 */
export async function resolveCloneVoice(modelId: string | undefined, raw: string | undefined): Promise<string | undefined> {
  const value = String(raw || '').trim()
  if (!value) return undefined
  if (value.startsWith('clone:')) return value.slice('clone:'.length).trim() || undefined
  if (!/^(kokoro|material|voice):/i.test(value)) return value

  const model = resolveModel('voice-clone', modelId)
  const key = cloneMapKey(model.id, value)
  const cached = readCloneMap()[key]
  if (cached?.id) return cached.id
  let job = pending.get(key)
  if (!job) {
    job = createCloneVoice(model.id, value).then((v) => v.id).finally(() => pending.delete(key))
    pending.set(key, job)
  }
  return await job
}
