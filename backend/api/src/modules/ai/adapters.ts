import path from 'node:path'
import os from 'node:os'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import WebSocket, { type RawData } from 'ws'
import { runtime } from '../../platform-config.js'
import { ApiError } from '../../response.js'
import { assertSafeOutboundUrl, modelOutPolicy, safeFetch, safeJoinUrl } from '../../security.js'
import { resolveModel, isThreeDModel, kindsFromCaps, capsForType, threeDAsImageMessage, type ModelConfig, type ModelKind, type ModelType } from './models.js'
import { isStrictImageModel, strictImageModelError } from './image-model-policy.js'
import { resolveCloneVoice } from './voice-clone.js'
// 参考图交给上游模型自己去取，必须是它够得到的绝对地址（库里存的是相对 /files 路径）
import { absoluteUrl } from '../../storage.js'
import {
  authModeOf,
  baiduAccessToken,
  isBaiduApiKey,
  klingCredentials,
  klingJwt,
  tc3Credentials,
  tc3Headers,
  credentialParts,
  xfyunCredentials,
  xfyunSignedUrl,
  type AuthMode,
} from './modelAuth.js'

/** 音频转码（非模型能力）也走 ffmpeg，和模型调用分开 */
const execFileAsync = promisify(execFile)

/**
 * 模型服务出站策略：默认只允许公网地址。
 * 与 assertStoredModelUrl 共用 security.modelOutPolicy，私网 / 本机两个开关相互独立：
 * 公网模型用非标端口开 MODEL_ALLOW_PRIVATE_ENDPOINT；本机 Ollama 才开 MODEL_ALLOW_LOCAL_ENDPOINT。
 */
function modelOut(): { allowPrivate: boolean; allowLoopback: boolean } {
  return modelOutPolicy()
}

/** 模型接口地址拼装：统一走同一份出站策略 */
function modelUrl(base: string, path: string): string {
  return safeJoinUrl(base, path, modelOut())
}

/** 模型接口请求：逐跳校验重定向，避免上游 302 跳到内网/元数据地址 */
function modelFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return safeFetch(url, { ...init, ...modelOut() } as RequestInit, 3)
}


async function postJson(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<any> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), runtime.modelTimeoutMs)
  // 外部取消（用户删任务）要能立刻掐断请求，不能等模型自己超时
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const response = await modelFetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    const text = await response.text()
    let data: any
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      throw new ApiError(502, `模型接口返回的不是 JSON（HTTP ${response.status}）`)
    }
    if (!response.ok) {
      throw new ApiError(502, data?.error?.message || data?.message || `模型接口 HTTP ${response.status}`)
    }
    return data
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof Error && error.name === 'AbortError') {
      // 外部取消要能区分出来：任务删除/取消不是「模型超时」，别让用户去查模型配置
      if (signal?.aborted) throw new ApiError(400, '任务已取消')
      throw new ApiError(504, '模型接口调用超时')
    }
    throw new ApiError(502, error instanceof Error ? error.message : '模型接口调用失败')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function authHeaders(apiKey: string, params: Record<string, unknown>): Record<string, string> {
  const headers: Record<string, string> = {}
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const extra = params.headers
  if (extra && typeof extra === 'object') {
    for (const [k, v] of Object.entries(extra)) headers[k] = String(v)
  }
  return headers
}

/**
 * 按厂商鉴权方式生成请求头。
 *
 * 只有「Bearer 家族」走这里（开放平台 Key、可灵 JWT、百度 bce-v3 Key）；
 * 腾讯云 TC3 与讯飞 HMAC 的签名依赖请求体/请求行，由各自分支单独处理，
 * 不能塞进这个通用函数里，否则签名必然对不上。
 */
async function modelHeaders(model: ModelConfig, type?: string): Promise<Record<string, string>> {
  const params = model.params || {}
  if (authModeOf(model, type) === 'kling') {
    const { accessKey, secretKey } = klingCredentials(model.apiKey)
    return { ...authHeaders('', params), Authorization: `Bearer ${klingJwt(accessKey, secretKey)}` }
  }
  return authHeaders(model.apiKey, params)
}

/** LLM：OpenAI 兼容 /chat/completions，取 choices[0].message.content */
export async function callLlm(options: {
  type?: ModelType
  modelId?: string
  system?: string
  prompt: string
  json?: boolean
  /** 任务被删除/取消时中断请求，不再白等一次完整的模型生成 */
  signal?: AbortSignal
}): Promise<string> {
  const type = options.type || 'llm'
  const model = resolveModel(type, options.modelId)
  const params = model.params || {}
  const path = String(params.chatPath || 'chat/completions')
  const body: Record<string, unknown> = {
    model: model.modelName || undefined,
    messages: [
      ...(options.system ? [{ role: 'system', content: options.system }] : []),
      { role: 'user', content: options.prompt },
    ],
    temperature: params.temperature ?? 0.7,
    ...(options.json ? { response_format: { type: 'json_object' } } : {}),
  }
  if (params.extraBody && typeof params.extraBody === 'object') Object.assign(body, params.extraBody)

  // 腾讯云 API 3.0：SecretId/SecretKey 走 TC3 签名，请求体与返回结构都不是 OpenAI 形状
  if (authModeOf(model, type) === 'tc3') {
    return callTencentHunyuan(model, options)
  }

  const url = modelUrl(model.apiUrl, path)
  const data = await postJson(url, await modelHeaders(model, type), body, options.signal)
  const content = data?.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) {
    throw new ApiError(502, '模型没有返回文本内容')
  }
  return content.trim()
}

/**
 * 腾讯混元原生接口（腾讯云 API 3.0）。
 *
 * POST https://hunyuan.tencentcloudapi.com
 * headers：TC3-HMAC-SHA256 签名 + X-TC-Action: ChatCompletions + X-TC-Version: 2023-09-01
 * body：{ Model, Messages: [{ Role, Content }], Stream: false }
 * 返回：Response.Choices[0].Message.Content；出错时 Response.Error.Code/Message
 *
 * 只有用户填 SecretId/SecretKey 时才会走到这里；填的是「混元 API Key」时
 * 走 OpenAI 兼容的 api.hunyuan.cloud.tencent.com/v1/chat/completions（Bearer）。
 */
async function callTencentHunyuan(
  model: ModelConfig,
  options: { system?: string; prompt: string; signal?: AbortSignal },
): Promise<string> {
  const params = model.params || {}
  const { secretId, secretKey, token } = tc3Credentials(model.apiKey)
  const host = 'hunyuan.tencentcloudapi.com'
  const messages = [
    ...(options.system ? [{ Role: 'system', Content: options.system }] : []),
    { Role: 'user', Content: options.prompt },
  ]
  const payload = JSON.stringify({
    Model: model.modelName || 'hunyuan-turbos-latest',
    Messages: messages,
    Stream: false,
    ...(params.temperature === undefined ? {} : { Temperature: Number(params.temperature) }),
  })
  const headers = tc3Headers({
    secretId,
    secretKey,
    ...(token ? { token } : {}),
    host,
    service: 'hunyuan',
    action: 'ChatCompletions',
    version: '2023-09-01',
    region: String(params.region || 'ap-guangzhou'),
    payload,
  })
  const response = await modelFetch(`https://${host}`, {
    method: 'POST',
    headers,
    body: payload,
    ...(options.signal ? { signal: options.signal } : {}),
  })
  const text = await response.text()
  let data: any = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new ApiError(502, `混元接口返回的不是 JSON（HTTP ${response.status}）`)
  }
  const err = data?.Response?.Error
  if (err) {
    const code = String(err.Code || '')
    const hint = /AuthFailure|SignatureFailure|InvalidCredential/i.test(code)
      ? '（签名失败：请确认填的是「SecretId:SecretKey」，不是 API Key）'
      : ''
    throw new ApiError(502, `混元接口报错 ${code}：${String(err.Message || '')}${hint}`)
  }
  if (!response.ok) throw new ApiError(502, `混元接口 HTTP ${response.status}：${text.slice(0, 200)}`)
  const content = data?.Response?.Choices?.[0]?.Message?.Content
  if (typeof content !== 'string' || !content.trim()) throw new ApiError(502, '混元接口没有返回文本内容')
  return content.trim()
}

/**
 * 多模态 LLM：同一套 OpenAI 兼容接口，user 消息里带 image_url。
 * 纯文本模型会返回 400/不认 content 数组，调用方自己 catch 后降级，
 * 不要因为「看图」把整条商品分析弄挂。
 */
export async function callLlmVision(options: {
  imageUrls: string[]
  prompt: string
  system?: string
  json?: boolean
  modelId?: string
}): Promise<string> {
  if (!options.imageUrls.length) throw new ApiError(400, '没有可识别的图片')
  const model = resolveModel('llm', options.modelId)
  const params = model.params || {}
  const path = String(params.chatPath || 'chat/completions')
  const content = [
    { type: 'text', text: options.prompt },
    ...options.imageUrls.slice(0, 6).map((url) => ({ type: 'image_url', image_url: { url } })),
  ]
  const body: Record<string, unknown> = {
    model: model.modelName || undefined,
    messages: [
      ...(options.system ? [{ role: 'system', content: options.system }] : []),
      { role: 'user', content },
    ],
    temperature: params.temperature ?? 0.4,
    ...(options.json ? { response_format: { type: 'json_object' } } : {}),
  }
  if (params.extraBody && typeof params.extraBody === 'object') Object.assign(body, params.extraBody)
  if (authModeOf(model, 'llm') === 'tc3') {
    throw new ApiError(400, '混元原生签名模式不支持图片识别，请改用混元的 API Key（OpenAI 兼容地址）配置视觉模型')
  }
  const data = await postJson(modelUrl(model.apiUrl, path), await modelHeaders(model, 'llm'), body)
  const text = data?.choices?.[0]?.message?.content
  if (typeof text !== 'string' || !text.trim()) throw new ApiError(502, '模型没有返回图片识别结果')
  return text.trim()
}

/** 取 URL 主机名（小写，不含端口）：协议判定与参数推断都靠它 */
function hostOf(apiUrl: string): string {
  try {
    return new URL(apiUrl).host.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * DashScope 族厂商：阿里云百炼（dashscope*.aliyuncs.com / *.maas.aliyuncs.com）
 * 与千问 AI 聚合站（*.qianwenaiapi.com）共用同一套原生 /api/v1 与 OpenAI 兼容协议。
 */
function isDashscopeHost(apiUrl: string): boolean {
  return /dashscope[-\w]*\.aliyuncs\.com|\.maas\.aliyuncs\.com|qianwenaiapi\.com/i.test(hostOf(apiUrl))
}

/**
 * 各家图片生成响应信封不一致：
 * - OpenAI：data[].b64_json / data[].url
 * - 硅基流动：images[].url
 * - MiniMax：data.image_base64[]（元素直接是 base64 字符串）
 * - 百炼原生：output.results[]
 * 统一抽出首条可用的 base64 或远程地址，调用方再决定下载还是解码。
 */
function extractImagePayload(json: any): { b64?: string; url?: string } {
  if (!json || typeof json !== 'object') return {}
  const arrays: unknown[][] = [
    Array.isArray(json.data) ? json.data : null,
    Array.isArray(json.images) ? json.images : null,
    Array.isArray(json.output?.results) ? json.output.results : null,
    Array.isArray(json.image_base64) ? json.image_base64 : null,
    Array.isArray(json.data?.image_base64) ? json.data.image_base64 : null,
  ].filter(Boolean) as unknown[][]
  for (const arr of arrays) {
    for (const entry of arr) {
      if (entry == null) continue
      if (typeof entry === 'string') return { b64: entry.replace(/^data:image\/[^;]+;base64,/i, '') }
      const b64 = (entry as any)?.b64_json || (entry as any)?.image_base64 || (entry as any)?.b64
      const url = (entry as any)?.url || (entry as any)?.image_url
      if (typeof b64 === 'string' && b64) return { b64: b64.replace(/^data:image\/[^;]+;base64,/i, '') }
      if (typeof url === 'string' && url) return { url }
    }
  }
  return {}
}

/**
 * 百炼原生 API 基地址。
 *
 * 官方文档（Base URL 总览）写得很明确：DashScope 原生 API = 兼容地址把
 * `/compatible-mode/v1` 换成 `/api/v1`。用户从别处复制地址时常带着
 * `/compatible-mode/v1`，直接拼 `/services/...` 会得到 404，这里统一纠正。
 */
function dashscopeApiBase(apiUrl: string): string {
  const base = String(apiUrl || '').replace(/\/+$/, '')
  const cut = base.indexOf('/compatible-mode')
  const root = cut >= 0 ? base.slice(0, cut) : base
  const apiAt = root.indexOf('/api/v1')
  if (apiAt >= 0) return root.slice(0, apiAt + '/api/v1'.length)
  return `${root}/api/v1`
}

/**
 * 视频接口协议。各家差异不是「路径换个名字」，而是请求体结构都不同，
 * 因此收敛成明确分支，由 provider / 主机名 / params.videoProtocol 判定：
 * - dashscope：百炼万相原生异步（X-DashScope-Async + input/parameters + /tasks/{id}）
 * - ark：火山方舟内容生成任务（content 数组 + /contents/generations/tasks）
 * - kling：可灵（model_name + aspect_ratio，JWT 鉴权，/v1/videos/{text|image}2video）
 * - generic：OpenAI 风格 POST /videos/generations，兼容聚合网关
 */
type VideoProtocol = 'dashscope' | 'ark' | 'kling' | 'teleai' | 'generic'

/**
 * 天翼AI开放平台（星辰 MaaS）：
 * - 文本 /v1/chat/completions（OpenAI 兼容）
 * - 多模态理解 /aipaas/mllm/v1/telemm30b/completions（body 同 OpenAI）
 * - 图片 /aipaas/mllm/v1/aiGeneratedImage/multimodal（异步，seq_id 回查）
 * - 视频 /aipaas/mllm/v1/xingchenVideoGen/video-synthesis（异步，/v1/tasks/{id} 查询）
 * - 语音识别 /aipaas/voice/v1/asr/short
 * 这些路径都挂在站点根下，不能跟着用户填的 /v1 走。
 */
function teleaiBase(apiUrl: string): string {
  const m = String(apiUrl || '').match(/^https?:\/\/[^/]+/i)
  return (m ? m[0] : String(apiUrl || '')).replace(/\/+$/, '')
}

function isTeleaiHost(apiUrl: string): boolean {
  return /(?:^|\.)teleai\.com\.cn$/i.test(hostOf(apiUrl))
}

/** teleai 的产物是「带签名的相对路径」，必须拼星河文件代理前缀才下载得到 */
export function teleaiFileUrl(base: string, filePath: unknown): string {
  const value = String(filePath || '').trim()
  if (!value) return ''
  if (/^https?:\/\//i.test(value)) return value
  return `${base}/aipaas-file/lm${value.startsWith('/') ? '' : '/'}${value}`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** teleai 除了 Bearer，部分账号还要求 X-APP-ID（老 AppID/AppKey 方式）；配了 appId 就一起带上 */
async function teleaiHeaders(model: ModelConfig, type?: string): Promise<Record<string, string>> {
  const params = model.params || {}
  const headers = await modelHeaders(model, type)
  const appId = String(params.appId || '').trim()
  if (appId) headers['X-APP-ID'] = appId
  return headers
}

/**
 * 该图片模型能否吃参考图（一键生图 / 服装拆解都靠这条链路）。
 * 天翼AI Xing-Image2.0 官方只提供文生图：没有显式配置 referenceField 就判为不支持，
 * 前端据此在模型下拉里标注、后端在提交前给出「换模型」的可执行提示。
 */
export function supportsImageReference(model: { apiUrl?: string; params?: Record<string, unknown> }): boolean {
  const params = model.params || {}
  if (String(params.imageProtocol || '') === 'openai') return true
  if (isTeleaiHost(String(model.apiUrl || ''))) return Boolean(String(params.referenceField || '').trim())
  return true
}

/** 带出站校验的 GET JSON：查询类接口用，错误提示保留上游 message */
async function getJson(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<any> {
  const response = await modelFetch(url, {
    signal,
    headers: { Accept: 'application/json', ...headers },
  })
  const text = await response.text()
  let data: any = {}
  try { data = text ? JSON.parse(text) : {} } catch { data = {} }
  if (!response.ok) {
    throw new ApiError(502, data?.message || `查询接口 HTTP ${response.status}`)
  }
  return data
}

function videoProtocolOf(model: ModelConfig): VideoProtocol {
  const params = model.params || {}
  const explicit = String(params.videoProtocol || '')
  if (explicit === 'dashscope' || explicit === 'ark' || explicit === 'kling' || explicit === 'teleai' || explicit === 'generic') return explicit
  const host = hostOf(model.apiUrl)
  // 方舟：ark.cn-beijing.volces.com；百炼：dashscope*.aliyuncs.com 或 {WorkspaceId}.cn-beijing.maas.aliyuncs.com；千问 AI 聚合站 qianwenaiapi.com 同协议
  if (/volces\.com$/i.test(host)) return 'ark'
  if (/klingai\.com$/i.test(host)) return 'kling'
  if (/aliyuncs\.com$|qianwenaiapi\.com$/i.test(host)) return 'dashscope'
  // 天翼AI开放平台：Xing-Video2.0（提交 + /v1/tasks/{id} 查询）
  if (/teleai\.com\.cn$/i.test(host)) return 'teleai'
  if (model.provider === 'volcengine') return 'ark'
  if (model.provider === 'kling') return 'kling'
  if (model.provider === 'aliyun') return 'dashscope'
  if (model.provider === 'teleai') return 'teleai'
  return 'generic'
}

/** 时长收敛到模型能力范围：params.durationMin/Max/Options 由厂商预设写入，也可手改 */
function clampVideoDuration(requested: number, params: Record<string, unknown>): number {
  const discrete = Array.isArray(params.durationOptions)
    ? (params.durationOptions as unknown[]).map(Number).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b)
    : []
  // 只允许离散档位（如即梦仅 5/10 秒）：选最接近请求值的一档
  if (discrete.length) {
    return discrete.reduce((best, cur) => (Math.abs(cur - requested) < Math.abs(best - requested) ? cur : best), discrete[0])
  }
  const min = Number(params.durationMin)
  const max = Number(params.durationMax)
  if (Number.isFinite(min) && Number.isFinite(max) && max >= min) return Math.min(max, Math.max(min, requested))
  return requested
}

/** 视频生成：提交异步任务，返回可被轮询的任务 ID */
export async function submitVideoJob(options: {
  modelId?: string
  prompt: string
  imageUrl?: string
  duration?: number
  ratio?: string
  width?: number
  height?: number
  voiceId?: string
}): Promise<{ taskId: string; raw: unknown }> {
  const model = resolveModel('video', options.modelId)
  const params = model.params || {}
  const duration = clampVideoDuration(Number(options.duration) || 5, params)
  const protocol = videoProtocolOf(model)

  /**
   * 百炼万相：只能异步。
   * POST {base}/services/aigc/video-generation/video-synthesis
   *   X-DashScope-Async: enable（缺了会报「does not support synchronous calls」）
   *   body { model, input:{prompt, img_url}, parameters:{duration, ratio, resolution|size} }
   * 任务 ID / 状态 / 视频地址都在 output.* 里。
   */
  if (protocol === 'dashscope') {
    const input: Record<string, unknown> = { prompt: options.prompt }
    if (options.imageUrl) input.img_url = absoluteUrl(options.imageUrl)
    // wan2.7 起改用 resolution+ratio，早期模型（wan2.0~2.6 / wanx）只认 size
    const explicitResolution = String(params.resolution || '')
    const useSize = explicitResolution === 'size'
      || (!explicitResolution && /^(wan2\.[0-6]|wanx)/i.test(String(model.modelName || '')))
    const parameters: Record<string, unknown> = {
      duration,
      ratio: options.ratio || '9:16',
      ...(params.promptExtend === false ? { prompt_extend: false } : {}),
      ...(params.watermark === true ? { watermark: true } : {}),
    }
    if (useSize) {
      parameters.size = `${options.width || 720}*${options.height || 1280}`
    } else {
      parameters.resolution = explicitResolution && explicitResolution !== 'size'
        ? explicitResolution
        : (Number(options.height) >= 1080 ? '1080P' : '720P')
    }
    const url = modelUrl(dashscopeApiBase(model.apiUrl), 'services/aigc/video-generation/video-synthesis')
    const data = await postJson(
      url,
      { ...authHeaders(model.apiKey, params), 'X-DashScope-Async': 'enable' },
      { model: model.modelName || undefined, input, parameters },
    )
    const taskId = data?.output?.task_id || data?.task_id
    if (!taskId) throw new ApiError(502, '视频接口没有返回任务 ID')
    return { taskId: String(taskId), raw: data }
  }

  /**
   * 火山方舟 Seedance：异步内容生成任务。
   * POST {base}/contents/generations/tasks，图片放 content 里的 image_url（首帧 role=first_frame），
   * 分辨率/比例/时长平铺在 body；任务完成后在 content.video_url。
   */
  if (protocol === 'ark') {
    const content: Array<Record<string, unknown>> = []
    if (options.imageUrl) {
      content.push({
        type: 'image_url',
        image_url: { url: absoluteUrl(options.imageUrl) },
        role: 'first_frame',
      })
    }
    content.push({ type: 'text', text: options.prompt })
    const body: Record<string, unknown> = {
      model: model.modelName || undefined,
      content,
      duration,
      ratio: options.ratio || String(params.ratio || 'adaptive'),
      resolution: String(params.resolution || (Number(options.height) >= 1080 ? '1080p' : '720p')),
      watermark: params.watermark === true,
      ...(params.generateAudio === undefined ? {} : { generate_audio: params.generateAudio === true }),
      ...(params.extraBody && typeof params.extraBody === 'object' ? params.extraBody : {}),
    }
    const url = modelUrl(model.apiUrl, 'contents/generations/tasks')
    const data = await postJson(url, await modelHeaders(model, 'video'), body)
    const taskId = data?.id || data?.task_id
    if (!taskId) throw new ApiError(502, '视频接口没有返回任务 ID')
    return { taskId: String(taskId), raw: data }
  }

  /**
   * 可灵：文生视频 / 图生视频是两个端点，body 用 model_name + aspect_ratio + duration(字符串)。
   * 查询端点也要带同样的能力段（text2video / image2video），所以把能力段编进返回的 taskId，
   * 重启后轮询仍能拼出正确查询地址（不能只存在内存 Map 里）。
   */
  if (protocol === 'kling') {
    const kind = options.imageUrl ? 'image2video' : 'text2video'
    const body: Record<string, unknown> = {
      model_name: model.modelName || 'kling-v2-6',
      prompt: options.prompt,
      duration: String(duration),
      aspect_ratio: options.ratio || String(params.ratio || '9:16'),
      mode: String(params.mode || 'standard'),
      ...(params.cfgScale === undefined ? {} : { cfg_scale: Number(params.cfgScale) }),
      ...(params.negativePrompt ? { negative_prompt: String(params.negativePrompt) } : {}),
      ...(options.imageUrl ? { image: absoluteUrl(options.imageUrl) } : {}),
      ...(params.extraBody && typeof params.extraBody === 'object' ? params.extraBody : {}),
    }
    const data = await postJson(modelUrl(model.apiUrl, `v1/videos/${kind}`), await modelHeaders(model, 'video'), body)
    const taskId = data?.data?.task_id || data?.task_id
    if (!taskId) {
      const detail = String(data?.message || data?.data?.task_status_msg || '')
      throw new ApiError(502, `可灵没有返回任务 ID${detail ? `：${detail}` : ''}`)
    }
    return { taskId: `kling:${kind}:${String(taskId)}`, raw: data }
  }

  /**
   * 天翼AI Xing-Video2.0：body 是 { model, input:{prompt, media}, parameters }，
   * 产品名 Xing-Video2.0 但上游只认 model = Xing-Video2.1；有首帧图时不传 ratio（由模型自适应）。
   */
  if (protocol === 'teleai') {
    const request = teleaiVideoRequest({
      base: teleaiBase(model.apiUrl),
      modelName: model.modelName,
      prompt: options.prompt,
      ...(options.imageUrl ? { imageUrl: absoluteUrl(options.imageUrl) } : {}),
      duration,
      ratio: options.ratio,
      params,
    })
    const data = await postJson(request.url, await teleaiHeaders(model, 'video'), request.body)
    const taskId = data?.output?.task_id || data?.task_id || data?.id
    if (!taskId) {
      throw new ApiError(502, `天翼AI 没有返回任务 ID${data?.message ? `：${data.message}` : ''}`)
    }
    return { taskId: String(taskId), raw: data }
  }

  const path = String(params.submitPath || 'videos/generations')
  // 分辨率字段各模型不统一：多数聚合 API 认 size="1080x1920"，有的认 resolution，
  // 有的只认 ratio。默认发 size，可用 params.sizeField 改名、设 'none' 关掉，
  // 也可以用 params.sizeFormat='hxw' 反转成 1920x1080。
  const sizeField = params.sizeField === undefined ? 'size' : String(params.sizeField || '')
  const sizeValue = options.width && options.height
    ? (String(params.sizeFormat || 'wxh') === 'hxw'
      ? `${options.height}x${options.width}`
      : `${options.width}x${options.height}`)
    : ''
  const body: Record<string, unknown> = {
    model: model.modelName || undefined,
    prompt: options.prompt,
    duration,
    ratio: options.ratio || '9:16',
    ...(sizeField && sizeField !== 'none' && sizeValue ? { [sizeField]: sizeValue } : {}),
    ...(options.imageUrl
      ? (String(params.imagesField || '')
        ? { [String(params.imagesField)]: [{ url: absoluteUrl(options.imageUrl), role: 'first_frame' }] }
        // 部分厂商（智谱 image_url）参考图字段要求数组，用 imageFieldArray 打开
        : { [String(params.imageField || 'image')]: params.imageFieldArray === true
          ? [absoluteUrl(options.imageUrl)]
          : absoluteUrl(options.imageUrl) })
      : {}),
    ...(options.voiceId ? { [String(params.voiceIdField || 'voice_id')]: options.voiceId } : {}),
    ...(params.extraBody && typeof params.extraBody === 'object' ? params.extraBody : {}),
  }
  const url = modelUrl(model.apiUrl, path)
  const data = await postJson(url, await modelHeaders(model, 'video'), body)
  const taskId = data?.task_id || data?.taskId || data?.requestId || data?.id
  if (!taskId) throw new ApiError(502, '视频接口没有返回任务 ID')
  return { taskId: String(taskId), raw: data }
}

/** 天翼AI Xing-Video2.0 的提交地址与请求体（纯函数，便于断言字段形状） */
export function teleaiVideoRequest(input: {
  base: string
  modelName?: string
  prompt: string
  /** 首帧图，绝对地址 */
  imageUrl?: string
  duration: number
  ratio?: string
  params?: Record<string, unknown>
}): { url: string; body: Record<string, unknown> } {
  const params = input.params || {}
  const media = input.imageUrl ? [{ type: 'first_frame', url: input.imageUrl }] : []
  const parameters: Record<string, unknown> = {
    resolution: String(params.resolution || '720P'),
    // 比例只在纯文生视频时生效，图生视频跟着首帧图走
    ...(media.length === 0 ? { ratio: input.ratio || '9:16' } : {}),
    duration: Math.min(15, Math.max(4, Number(input.duration) || 8)),
    ...(params.promptExtend === false ? { prompt_extend: false } : {}),
    ...(params.watermark === true ? { watermark: true } : {}),
  }
  // 上游只认 Xing-Video2.1：用户按产品名填 Xing-Video2.0 时自动纠正
  const name = String(params.apiModel || input.modelName || 'Xing-Video2.1')
  return {
    url: `${input.base}/aipaas/mllm/v1/xingchenVideoGen/video-synthesis`,
    body: {
      model: /^Xing-Video2\.0$/i.test(name) ? 'Xing-Video2.1' : name,
      input: { prompt: input.prompt, ...(media.length ? { media } : {}) },
      parameters,
    },
  }
}

/** 查询视频任务状态，done 时提取视频 URL */
export async function queryVideoJob(taskId: string, modelId?: string): Promise<{
  status: 'processing' | 'done' | 'failed'
  videoUrl?: string
  progress?: number
  error?: string
}> {
  const model = resolveModel('video', modelId)
  const params = model.params || {}
  const protocol = videoProtocolOf(model)
  if (protocol === 'kling') return queryKlingJob(model, params, taskId)
  // 各家查询地址不同：百炼 /tasks/{id}、方舟 /contents/generations/tasks/{id}、天翼 /v1/tasks/{id}、通用按 params.queryPath
  const queryBase = protocol === 'dashscope'
    ? dashscopeApiBase(model.apiUrl)
    : protocol === 'teleai'
      ? teleaiBase(model.apiUrl)
      : model.apiUrl
  const pathTemplate = protocol === 'dashscope'
    ? 'tasks/{id}'
    : protocol === 'ark'
      ? 'contents/generations/tasks/{id}'
      : protocol === 'teleai'
        ? 'v1/tasks/{id}'
        : String(params.queryPath || 'videos/generations/{id}')
  // 部分厂商（硅基流动）查询是 POST：任务 ID 放 body 的指定字段（默认 requestId），
  // 而不是拼进 URL；其余仍是 GET {queryPath}/{id}
  const queryIsPost = String(params.videoQueryMethod || '').toUpperCase() === 'POST'
  const queryIdField = String(params.videoQueryIdField || 'requestId')
  const url = modelUrl(
    queryBase,
    queryIsPost ? String(params.queryPath || 'video/status') : pathTemplate.replace('{id}', encodeURIComponent(taskId)),
  )
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), runtime.modelTimeoutMs)
  try {
    const headers = { Accept: 'application/json', ...(protocol === 'teleai' ? await teleaiHeaders(model, 'video') : await modelHeaders(model, 'video')) }
    const response = queryIsPost
      ? await modelFetch(url, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ [queryIdField]: taskId }),
        })
      : await modelFetch(url, { signal: controller.signal, headers })
    const text = await response.text()
    if (!response.ok) throw new ApiError(502, `查询视频任务 HTTP ${response.status}`)
    const data = text ? JSON.parse(text) : {}
    // 百炼把状态/地址放在 output 里，方舟把视频放在 content 里，硅基在 results.videos[0]，其余按顶层字段兜底
    const statusRaw = String(
      data?.output?.task_status || data?.status || data?.state || 'processing',
    ).toLowerCase()
    const status = ['succeeded', 'success', 'completed', 'done'].includes(statusRaw)
      ? 'done'
      : ['failed', 'error', 'rejected', 'canceled', 'cancelled'].includes(statusRaw) ? 'failed' : 'processing'
    const videoUrlRaw = data?.output?.video_url || data?.content?.video_url
      || data?.video_url || data?.videoUrl || data?.url
      || data?.output?.url || data?.data?.video_url || data?.data?.url
      || data?.results?.videos?.[0]?.url
    // 天翼AI 给的是带签名的相对路径，不补前缀下游下载会 404
    const videoUrl = typeof videoUrlRaw === 'string' && videoUrlRaw
      ? (protocol === 'teleai' ? teleaiFileUrl(queryBase, videoUrlRaw) : videoUrlRaw)
      : undefined
    const progress = Number(data?.progress) || undefined
    const errorText = data?.error?.message || data?.error || data?.output?.message || data?.reason
      || (status === 'failed' ? data?.output?.code : undefined)
    return {
      status,
      ...(typeof videoUrl === 'string' && videoUrl ? { videoUrl } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(errorText ? { error: String(errorText) } : {}),
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof Error && error.name === 'AbortError') throw new ApiError(504, '查询视频任务超时')
    throw new ApiError(502, error instanceof Error ? error.message : '查询视频任务失败')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 可灵任务查询：GET {base}/v1/videos/{text2video|image2video}/{task_id}。
 * 返回 data.task_status ∈ submitted / processing / succeed / failed，
 * 成品在 data.task_result.videos[0].url（防盗链链接，30 天后清理）。
 * 能力段（text2video / image2video）由提交时编进 taskId，这里解析出来拼查询地址。
 */
async function queryKlingJob(
  model: ModelConfig,
  params: Record<string, unknown>,
  taskId: string,
): Promise<{ status: 'processing' | 'done' | 'failed'; videoUrl?: string; error?: string }> {
  const matched = taskId.match(/^kling:(text2video|image2video):(.+)$/)
  const kind = matched ? matched[1] : 'text2video'
  const realId = matched ? matched[2] : taskId
  const url = modelUrl(model.apiUrl, `v1/videos/${kind}/${encodeURIComponent(realId)}`)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), runtime.modelTimeoutMs)
  try {
    const response = await modelFetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', ...await modelHeaders(model, 'video') },
    })
    const text = await response.text()
    if (!response.ok) throw new ApiError(502, `查询可灵任务 HTTP ${response.status}：${text.slice(0, 160)}`)
    const data = text ? JSON.parse(text) : {}
    const payload = data?.data || {}
    const raw = String(payload?.task_status || data?.task_status || '').toLowerCase()
    const status = raw === 'succeed' || raw === 'succeeded'
      ? 'done'
      : raw === 'failed' ? 'failed' : 'processing'
    const videoUrl = payload?.task_result?.videos?.[0]?.url
    const errorText = payload?.task_status_msg || (Number(data?.code) ? data?.message : '')
    return {
      status,
      ...(typeof videoUrl === 'string' && videoUrl ? { videoUrl } : {}),
      ...(errorText ? { error: String(errorText) } : {}),
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof Error && error.name === 'AbortError') throw new ApiError(504, '查询可灵任务超时')
    throw new ApiError(502, error instanceof Error ? error.message : '查询可灵任务失败')
  } finally {
    clearTimeout(timer)
  }
}

/** 从 stderr 中提取最有价值的错误行：优先找 JSON 信封，其次取首行（通常是 traceback 标题） */
function extractWorkerError(stderr: string, exitCode: number): string {
  if (!stderr) return `worker 退出码 ${exitCode}`
  // 1. 尝试从任意行解析 JSON 信封（Python worker 写的是 {"ok": false, "error": "..."}）
  for (const line of stderr.split('\n').filter(Boolean)) {
    try {
      const parsed = JSON.parse(line)
      if (parsed.error) return String(parsed.error).slice(0, 500)
    } catch { /* 非 JSON 行，继续找 */ }
  }
  // 2. 都没找到，返回首行（通常是 Traceback 或警告标题，比末行更有诊断价值）
  const first = stderr.split('\n').filter(Boolean)[0]?.trim()
  return first || stderr.slice(0, 300)
}

/** 本地 Voxtral TTS：按需 spawn Python worker（stdin JSON -> stdout wav） */
function synthesizeLocalVoxtral(payload: Record<string, unknown>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const python = process.env.VOXTRAL_PYTHON || 'python3'
    const child = spawn(python, ['-m', 'voxtral.tts_engine',
      '--model-path', process.env.VOXTRAL_MODEL_PATH || '/opt/voxtral/gguf/voxtral-realtime-v2.5-v2.0.gguf',
      '--output-path', 'stdout',
      '--voice', String(payload.voice || 'zh-CN'),
      '--text', String(payload.text || ''),
    ], {
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      reject(new ApiError(504, '本地 Voxtral TTS 超时'))
    }, runtime.modelTimeoutMs)
    child.stdout.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(new ApiError(502, `本地 Voxtral TTS 启动失败：${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0 || !chunks.length) {
        const msg = extractWorkerError(stderr, code ?? 0)
        reject(new ApiError(502, msg))
        return
      }
      resolve(Buffer.concat(chunks))
    })
    child.stdin.on('error', () => { /* worker 提前退出时忽略 EPIPE */ })
    child.stdin.end(`${JSON.stringify(payload)}\n`)
  })
}

/** 下载上游产物（音频/图片）到内存：逐跳出站校验与超时都复用模型策略 */
async function downloadBinary(url: string, signal?: AbortSignal): Promise<Buffer> {
  assertSafeOutboundUrl(url, modelOut())
  const response = await modelFetch(url, { method: 'GET', ...(signal ? { signal } : {}) })
  if (!response.ok) throw new ApiError(502, `下载生成结果失败（HTTP ${response.status}）`)
  return Buffer.from(await response.arrayBuffer())
}

/**
 * 语音合成 / 识别的协议族。
 *
 * 主流厂商都不提供 OpenAI 兼容的 `/audio/speech` 与 `/audio/transcriptions`：
 * 百炼在 DashScope 原生接口、MiniMax 是 /v1/t2a_v2、讯飞是 WebSocket + HMAC 签名、
 * 百度是 tsn/vop + access_token。用 provider + 主机名判定，允许 params 显式覆盖（'openai' 可强制回兼容协议）。
 */
type VoiceProtocol = 'dashscope' | 'minimax' | 'xfyun' | 'baidu' | 'teleai' | 'openai'

function voiceProtocolOf(
  model: ModelConfig,
  params: Record<string, unknown>,
  key: 'speechProtocol' | 'asrProtocol',
): VoiceProtocol {
  const explicit = String(params[key] || '')
  if (explicit === 'dashscope' || explicit === 'minimax' || explicit === 'xfyun' || explicit === 'baidu' || explicit === 'teleai' || explicit === 'openai') {
    return explicit
  }
  const host = hostOf(model.apiUrl)
  if (/xfyun\.cn$/i.test(host)) return 'xfyun'
  if (/baidu(bce)?\.com$/i.test(host)) return 'baidu'
  if (/minimaxi?\.com$/i.test(host)) return 'minimax'
  if (/aliyuncs\.com$|qianwenaiapi\.com$/i.test(host)) return 'dashscope'
  if (/teleai\.com\.cn$/i.test(host)) return 'teleai'
  if (model.provider === 'xfyun') return 'xfyun'
  if (model.provider === 'baidu') return 'baidu'
  if (model.provider === 'minimax') return 'minimax'
  if (model.provider === 'teleai') return 'teleai'
  return 'openai'
}

/** 百炼语音合成：qwen3-tts 走多模态同步接口，cosyvoice 走 SpeechSynthesizer，产物都是音频 URL */
async function synthesizeDashscope(
  model: ModelConfig,
  options: { text: string; voice?: string },
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Buffer> {
  const path = String(params.speechPath || 'services/aigc/multimodal-generation/generation')
  // cosyvoice 的专用端点要 format/sample_rate；qwen3-tts 只认 text/voice/language_type
  const legacy = /SpeechSynthesizer/i.test(path)
  const input: Record<string, unknown> = {
    text: options.text,
    voice: options.voice || params.voice || (legacy ? 'longanyang' : 'Cherry'),
  }
  if (legacy) {
    input.format = String(params.responseFormat || params.format || 'mp3')
    input.sample_rate = Number(params.sampleRate) || 24000
  } else if (params.languageType) {
    input.language_type = String(params.languageType)
  }
  const data = await postJson(
    modelUrl(dashscopeApiBase(model.apiUrl), path),
    authHeaders(model.apiKey, params),
    { model: model.modelName || undefined, input },
    signal,
  )
  const audio = data?.output?.audio
  const b64 = typeof audio?.data === 'string' ? audio.data : ''
  if (b64) return Buffer.from(b64, 'base64')
  const remote = audio?.url || data?.output?.url || data?.output?.audio_url
  if (typeof remote !== 'string' || !remote) throw new ApiError(502, '语音合成没有返回音频地址')
  return downloadBinary(remote, signal)
}

/**
 * MiniMax 语音合成：POST {base}/v1/t2a_v2。
 * 官方协议不是 OpenAI /audio/speech：text + voice_setting.voice_id + audio_setting，
 * 非流式返回 `data.audio`（十六进制字符串），要自己转回二进制。
 */
async function synthesizeMinimax(
  model: ModelConfig,
  options: { text: string; voice?: string },
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Buffer> {
  const data = await postJson(
    modelUrl(model.apiUrl, 't2a_v2'),
    authHeaders(model.apiKey, params),
    {
      model: model.modelName || 'speech-02-hd',
      text: options.text,
      stream: false,
      voice_setting: {
        voice_id: options.voice || params.voice || 'male-qn-qingse',
        speed: Number(params.speed) || 1,
        vol: Number(params.volume) || 1,
        pitch: Number(params.pitch) || 0,
      },
      audio_setting: {
        sample_rate: Number(params.sampleRate) || 32000,
        bitrate: 128000,
        format: String(params.responseFormat || 'mp3'),
        channel: 1,
      },
    },
    signal,
  )
  const status = Number(data?.base_resp?.status_code)
  if (Number.isFinite(status) && status !== 0) {
    throw new ApiError(502, `语音合成失败：${String(data?.base_resp?.status_msg || 'MiniMax 返回错误')}`)
  }
  const hex = data?.data?.audio
  if (typeof hex === 'string' && hex) return Buffer.from(hex, 'hex')
  const remote = data?.data?.audio_url
  if (typeof remote === 'string' && remote) return downloadBinary(remote, signal)
  throw new ApiError(502, '语音合成没有返回音频')
}

/* ---------------- 语音通用工具：转码与 WebSocket 会话 ---------------- */

/**
 * 讯飞 / 百度对音频采样率有硬要求（16k、单声道），而上传的素材可能是 mp3/m4a/任意采样率。
 * 用 ffmpeg 转一道再传，临时文件进出：管道方式对某些容器格式探测不稳。
 */
async function convertAudio(
  buffer: Buffer,
  filename: string,
  target: 'pcm16k' | 'wav16k',
): Promise<Buffer> {
  const ext = (filename.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin'
  const dir = await mkdtemp(path.join(os.tmpdir(), 'asr-conv-'))
  const input = path.join(dir, `in.${ext}`)
  const output = path.join(dir, target === 'pcm16k' ? 'out.pcm' : 'out.wav')
  try {
    await writeFile(input, buffer)
    try {
      await execFileAsync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', input,
        '-vn', '-ac', '1', '-ar', '16000',
        ...(target === 'pcm16k' ? ['-f', 's16le'] : ['-acodec', 'pcm_s16le']),
        output,
      ], { timeout: 120000, maxBuffer: 8 * 1024 * 1024 })
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { stderr?: string }
      if (err.code === 'ENOENT') throw new ApiError(500, '服务端未安装 ffmpeg，无法转换语音格式')
      throw new ApiError(502, `音频转码失败：${String(err.stderr || err.message).slice(0, 200)}`)
    }
    return await readFile(output)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 讯飞全系 WebAPI 都是 WebSocket：握手时 URL 带 HMAC 签名，
 * 之后按 JSON 帧收发（音频字段为 base64）。这里收敛连接、超时与错误语义。
 */
function wsSession(input: {
  url: string
  label: string
  timeoutMs: number
  signal?: AbortSignal
  onOpen: (send: (obj: unknown) => void, finish: () => void) => void
  onMessage: (msg: any, send: (obj: unknown) => void, finish: () => void) => void
}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(input.url)
    let settled = false
    const done = (error?: ApiError) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', onAbort)
      try { socket.close(1000) } catch { /* 已关闭 */ }
      if (error) reject(error)
      else resolve()
    }
    const finish = () => done()
    const send = (obj: unknown) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(obj))
    }
    const timer = setTimeout(() => done(new ApiError(504, `${input.label}超时`)), input.timeoutMs)
    const onAbort = () => done(new ApiError(499, '任务已取消'))
    if (input.signal) {
      if (input.signal.aborted) return done(new ApiError(499, '任务已取消'))
      input.signal.addEventListener('abort', onAbort, { once: true })
    }
    socket.on('open', () => {
      try { input.onOpen(send, finish) } catch (error) {
        done(error instanceof ApiError ? error : new ApiError(502, `${input.label}发送失败`))
      }
    })
    socket.on('message', (raw: RawData) => {
      let msg: any
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        done(new ApiError(502, `${input.label}返回的不是 JSON`))
        return
      }
      if (Number(msg?.code) !== 0 && msg?.code !== undefined) {
        done(new ApiError(502, `${input.label}报错 ${msg.code}：${String(msg.message || '未知错误')}`))
        return
      }
      try { input.onMessage(msg, send, finish) } catch (error) {
        done(error instanceof ApiError ? error : new ApiError(502, `${input.label}处理返回失败`))
      }
    })
    socket.on('error', (error: Error) => {
      done(new ApiError(502, `${input.label}连接失败：${error.message}（请检查凭证签名与 IP 白名单）`))
    })
    socket.on('close', () => done())
  })
}

/**
 * 讯飞在线语音合成。
 *
 * wss://tts-api.xfyun.cn/v2/tts，鉴权在 URL query（host/date/authorization）。
 * business.aue=lame + sfl=1 直接拿流式 mp3；文本 base64、status 固定 2（一次性传完）。
 * 逐帧返回 data.audio（base64），拼起来就是成品音频，data.status=2 表示结束。
 */
async function synthesizeXfyun(
  model: ModelConfig,
  options: { text: string; voice?: string },
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Buffer> {
  const { appId, apiKey, apiSecret } = xfyunCredentials(model.apiKey)
  const url = xfyunSignedUrl('wss://tts-api.xfyun.cn/v2/tts', apiKey, apiSecret)
  const textBytes = Buffer.from(options.text, 'utf8')
  // 官方限制 base64 前 <8000 字节；超出就分段合成后拼接（同一发音人、同一格式可直接拼）
  if (textBytes.length > 7800) {
    const sentences = options.text.match(/[^。！？!?；;\n]+[。！？!?；;\n]?/g) || [options.text]
    const groups: string[] = []
    let current = ''
    for (const sentence of sentences) {
      if (Buffer.byteLength(current + sentence, 'utf8') > 7000 && current) {
        groups.push(current)
        current = sentence
      } else {
        current += sentence
      }
    }
    if (current) groups.push(current)
    const parts: Buffer[] = []
    for (const group of groups) {
      parts.push(await synthesizeXfyun(model, { ...options, text: group }, params, signal))
    }
    return Buffer.concat(parts)
  }
  const chunks: Buffer[] = []
  await wsSession({
    url,
    label: '讯飞语音合成',
    timeoutMs: 60000,
    signal,
    onOpen: (send) => {
      send({
        common: { app_id: appId },
        business: {
          aue: 'lame',
          sfl: 1,
          auf: 'audio/L16;rate=16000',
          vcn: options.voice || params.voice || 'x4_xiaoyan',
          speed: Number(params.speed) || 50,
          volume: Number(params.volume) || 50,
          pitch: Number(params.pitch) || 50,
          tte: 'UTF8',
        },
        data: { status: 2, text: textBytes.toString('base64') },
      })
    },
    onMessage: (msg, _send, finish) => {
      const audio = msg?.data?.audio
      if (typeof audio === 'string' && audio) chunks.push(Buffer.from(audio, 'base64'))
      if (Number(msg?.data?.status) === 2) finish()
    },
  })
  if (!chunks.length) throw new ApiError(502, '讯飞语音合成没有返回音频')
  return Buffer.concat(chunks)
}

/**
 * 百度短文本语音合成：POST https://tsn.baidu.com/text2audio（表单）。
 * 成功时 Content-Type 以 audio 开头直接回二进制；失败回 JSON（err_no/err_msg）。
 * 鉴权两种：access_token（API Key+Secret Key 换）或 bce-v3 API Key 直传 Bearer。
 */
async function synthesizeBaidu(
  model: ModelConfig,
  options: { text: string; voice?: string },
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Buffer> {
  const parts = credentialParts(model.apiKey)
  const apiKey = parts[0] || ''
  const secretKey = parts[1] || ''
  const useBearer = isBaiduApiKey(apiKey) || !secretKey
  const token = useBearer ? '' : await baiduAccessToken(apiKey, secretKey)
  const endpoint = model.apiUrl && /text2audio/i.test(model.apiUrl)
    ? model.apiUrl
    : 'https://tsn.baidu.com/text2audio'
  // 单次上限 1024 GBK 字节，按句切到 300 字以内逐段合成再拼（同格式 mp3 可直接拼接）
  const segments = options.text.match(/[^。！？!?；;\n]+[。！？!?；;\n]?/g) || [options.text]
  const groups: string[] = []
  let current = ''
  for (const sentence of segments) {
    if (current.length + sentence.length > 300 && current) {
      groups.push(current)
      current = sentence
    } else {
      current += sentence
    }
  }
  if (current) groups.push(current)

  const buffers: Buffer[] = []
  for (const group of groups) {
    const form = new URLSearchParams({
      tex: group,
      cuid: 'ai-video-platform',
      ctp: '1',
      lan: 'zh',
      spd: String(Number(params.speed) || 5),
      pit: String(Number(params.pitch) || 5),
      vol: String(Number(params.volume) || 5),
      per: String(options.voice || params.voice || '5003'),
      aue: '3',
      ...(token ? { tok: token } : {}),
    })
    const response = await modelFetch(endpoint, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(useBearer ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: form.toString(),
    })
    const contentType = String(response.headers.get('content-type') || '')
    if (!response.ok || !contentType.startsWith('audio')) {
      const text = await response.text()
      let detail = text.slice(0, 200)
      try {
        const json = JSON.parse(text)
        detail = `err_no=${json.err_no} ${json.err_msg || ''}`
      } catch { /* 保留原文 */ }
      throw new ApiError(502, `百度语音合成失败：${detail}`)
    }
    buffers.push(Buffer.from(await response.arrayBuffer()))
  }
  if (!buffers.length) throw new ApiError(502, '百度语音合成没有返回音频')
  return Buffer.concat(buffers)
}

/**
 * 讯飞语音听写（iat）。
 *
 * wss://iat-api.xfyun.cn/v2/iat；音频必须 16k/8k、16bit、单声道，先用 ffmpeg 转成裸 PCM。
 * 首帧带 common+business 且 status=0，中间帧 status=1，发完再补一帧 status=2 表示结束。
 * 结果按 data.result.ws[].cw[].w 依次拼接；开 wpgs 动态修正时要按 pgs/rg 替换，这里不开。
 */
async function transcribeXfyun(
  model: ModelConfig,
  options: { audio: Buffer; filename: string },
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  const { appId, apiKey, apiSecret } = xfyunCredentials(model.apiKey)
  const pcm = await convertAudio(options.audio, options.filename, 'pcm16k')
  if (!pcm.length) throw new ApiError(502, '音频为空或无法解码，无法识别')
  const url = xfyunSignedUrl('wss://iat-api.xfyun.cn/v2/iat', apiKey, apiSecret)
  const pieces: string[] = []
  const frameSize = 1280 // 40ms @16k/16bit/单声道
  const frames: Buffer[] = []
  for (let offset = 0; offset < pcm.length; offset += frameSize) {
    frames.push(pcm.subarray(offset, Math.min(offset + frameSize, pcm.length)))
  }
  await wsSession({
    url,
    label: '讯飞语音识别',
    // 官方单会话上限 60 秒；留出握手与结果返回的余量
    timeoutMs: 75000,
    signal,
    onOpen: (send) => {
      let index = 0
      const sendNext = () => {
        if (index >= frames.length) {
          send({ data: { status: 2 } })
          return
        }
        const payload: Record<string, unknown> = {
          data: {
            status: index === 0 ? 0 : 1,
            format: 'audio/L16;rate=16000',
            encoding: 'raw',
            audio: frames[index].toString('base64'),
          },
        }
        if (index === 0) {
          payload.common = { app_id: appId }
          payload.business = {
            language: String(params.language || 'zh_cn'),
            domain: String(params.domain || 'iat'),
            accent: String(params.accent || 'mandarin'),
            vad_eos: Number(params.vadEos) || 10000,
          }
        }
        send(payload)
        index += 1
        setTimeout(sendNext, 40)
      }
      sendNext()
    },
    onMessage: (msg, _send, finish) => {
      const ws = msg?.data?.result?.ws
      if (Array.isArray(ws)) {
        for (const item of ws) {
          for (const cw of item?.cw || []) {
            if (typeof cw?.w === 'string') pieces.push(cw.w)
          }
        }
      }
      if (Number(msg?.data?.status) === 2 || msg?.data?.result?.ls === true) finish()
    },
  })
  const text = pieces.join('').trim()
  if (!text) throw new ApiError(502, '讯飞语音识别没有返回文本')
  return text
}

/**
 * 百度短语音识别：POST https://vop.baidu.com/server_api。
 * 音频转成 16k/单声道 wav 后整体 base64（len 填原始字节数，不是 base64 后长度）。
 * 鉴权：access_token 放在 body.token，或 bce-v3 API Key 直接 Bearer。
 */
async function transcribeBaidu(
  model: ModelConfig,
  options: { audio: Buffer; filename: string },
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  const parts = credentialParts(model.apiKey)
  const apiKey = parts[0] || ''
  const secretKey = parts[1] || ''
  const useBearer = isBaiduApiKey(apiKey) || !secretKey
  const token = useBearer ? '' : await baiduAccessToken(apiKey, secretKey)
  const wav = await convertAudio(options.audio, options.filename, 'wav16k')
  if (!wav.length) throw new ApiError(502, '音频为空或无法解码，无法识别')
  const endpoint = model.apiUrl && /vop\.baidu\.com/i.test(model.apiUrl)
    ? model.apiUrl
    : 'https://vop.baidu.com/server_api'
  const body = {
    format: 'wav',
    rate: 16000,
    channel: 1,
    cuid: 'ai-video-platform',
    dev_pid: Number(params.devPid) || 1537,
    len: wav.length,
    speech: wav.toString('base64'),
    ...(token ? { token } : {}),
  }
  const response = await modelFetch(endpoint, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(useBearer ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let data: any = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new ApiError(502, `百度语音识别返回的不是 JSON（HTTP ${response.status}）`)
  }
  if (Number(data?.err_no) !== 0) {
    throw new ApiError(502, `百度语音识别失败 err_no=${data?.err_no}：${String(data?.err_msg || '')}`)
  }
  const result = Array.isArray(data?.result) ? data.result.join('') : ''
  if (!result.trim()) throw new ApiError(502, '百度语音识别没有返回文本')
  return result
}

/** TTS：兼容 OpenAI /audio/speech；百炼走原生接口；provider=voxtral 时改走本地 worker */
/**
 * 音色标识归一。
 *
 * 前端现在会把音色统一成 `kokoro:<id>`（Kokoro 预设）/ `material:<id>`（音色库素材）。
 * 这两个都不是云端 TTS 的 voice_id（百炼 cosyvoice 要 longxiaochun 这种、MiniMax 要
 * male-qn-qingse 这种），原样发过去必然 400，而 voice-align 会把失败句写成静音，
 * 结果是「整片没声音但任务成功」——比报错更难查。
 *
 * 所以这里做两件事：
 * 1. 配音模型本身就是 Kokoro 系（模型名/地址里带 kokoro）时，去掉前缀直接用它 ——
 *    Kokoro TTS 服务认的正好是 `zf_001` 这种 id，这样预设音色才是真能出声的；
 * 2. 其余情况返回 undefined，交给调用方用模型默认音色（params.voice / 各家默认值）。
 */
async function resolveVoiceToken(
  raw: string | undefined,
  model: ModelConfig,
  cloneModelId?: string,
): Promise<string | undefined> {
  const value = String(raw || '').trim()
  if (!value) return undefined
  const match = /^(kokoro|material|voice):(.+)$/i.exec(value)
  if (!match) {
    if (/^clone:/i.test(value)) {
      return cloneModelId ? await resolveCloneVoice(cloneModelId, value) : value.slice('clone:'.length).trim()
    }
    return value
  }
  // 配了音色克隆模型就优先走「样音上传 → 厂商 voice_id」；
  // 即使 TTS 模型本身叫 kokoro，也按用户显式选择的克隆模型来，避免两处口径不一致。
  if (cloneModelId) return await resolveCloneVoice(cloneModelId, value)
  const kokoroLike = /kokoro/i.test(`${model.modelName || ''} ${model.apiUrl || ''}`)
  if (kokoroLike) return match[2]
  console.warn(
    `[tts] 所选音色 ${value} 不是「${model.name || model.modelName || '当前配音模型'}」的音色，改用模型默认音色`,
  )
  return undefined
}

export async function synthesize(options: { modelId?: string; text: string; voice?: string; cloneModelId?: string }): Promise<Buffer> {
  const model = resolveModel('tts', options.modelId)
  const params = model.params || {}
  if (!options.text?.trim()) throw new ApiError(400, '待合成文本不能为空')
  const voice = await resolveVoiceToken(options.voice, model, options.cloneModelId)
  options = { ...options, voice }
  if (model.provider === 'voxtral') {
    return synthesizeLocalVoxtral({
      text: options.text,
      voice: options.voice || params.voice || 'zh-CN',
      rate: params.rate ?? 0,
      volume: params.volume ?? 0,
      pitch: params.pitch ?? 0,
      locale: params.locale || 'zh-CN',
    })
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), runtime.modelTimeoutMs)
  try {
    const protocol = voiceProtocolOf(model, params, 'speechProtocol')
    if (protocol === 'dashscope') {
      return await synthesizeDashscope(model, options, params, controller.signal)
    }
    if (protocol === 'minimax') {
      return await synthesizeMinimax(model, options, params, controller.signal)
    }
    if (protocol === 'xfyun') {
      return await synthesizeXfyun(model, options, params, controller.signal)
    }
    if (protocol === 'baidu') {
      return await synthesizeBaidu(model, options, params, controller.signal)
    }
    const path = String(params.speechPath || 'audio/speech')
    const url = modelUrl(model.apiUrl, path)
    const response = await modelFetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...await modelHeaders(model, 'tts') },
      body: JSON.stringify({
        model: model.modelName || undefined,
        input: options.text,
        voice: options.voice || params.voice || 'alloy',
        response_format: params.responseFormat || 'mp3',
        ...(params.extraBody && typeof params.extraBody === 'object' ? params.extraBody : {}),
      }),
    })
    if (!response.ok) {
      const t = await response.text()
      throw new ApiError(502, `语音合成失败（HTTP ${response.status}）：${t.slice(0, 200)}`)
    }
    return Buffer.from(await response.arrayBuffer())
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof Error && error.name === 'AbortError') throw new ApiError(504, '语音合成超时')
    throw new ApiError(502, error instanceof Error ? error.message : '语音合成失败')
  } finally {
    clearTimeout(timer)
  }
}

/** 百炼语音识别：音频以 data URI 塞进 messages，同步取 output.choices[0].message.content */
async function transcribeDashscope(
  model: ModelConfig,
  options: { audio: Buffer; filename: string },
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  const ext = (options.filename.split('.').pop() || 'mp3').toLowerCase()
  const mime = ext === 'wav' ? 'audio/wav'
    : ext === 'm4a' ? 'audio/mp4'
      : ext === 'mp4' ? 'audio/mp4'
        : ext === 'webm' ? 'audio/webm'
          : `audio/${ext}`
  const data = await postJson(
    modelUrl(dashscopeApiBase(model.apiUrl), 'services/aigc/multimodal-generation/generation'),
    authHeaders(model.apiKey, params),
    {
      model: model.modelName || 'qwen3-asr-flash',
      input: {
        messages: [{
          role: 'user',
          content: [{ type: 'input_audio', input_audio: { data: `data:${mime};base64,${options.audio.toString('base64')}` } }],
        }],
      },
      parameters: {
        format: ext,
        ...(params.language ? { language_hints: [String(params.language)] } : {}),
      },
    },
    signal,
  )
  // 返回形状按模型分两类：qwen3-asr 在 output.choices[0].message.content，
  // fun-asr / qwen-audio 系列多套一层（output.output.sentence.text）
  const out: any = data?.output || {}
  const content = out?.choices?.[0]?.message?.content
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((item: any) => item?.text).filter(Boolean).join('')
      : out?.output?.text || out?.output?.sentence?.text || out?.text || out?.sentence?.text || data?.text
  if (typeof text !== 'string' || !text.trim()) throw new ApiError(502, '语音识别没有返回文本')
  return text
}

/**
 * 天翼AI 短语音识别：POST /aipaas/voice/v1/asr/short
 * 音频走 base64（≤4MB、≤1 分钟），返回 result.sentences[].texts 拼接文本。
 * 超长要自己切段——上游只会回 10607/10608，本地先拦下更省事。
 */
async function transcribeTeleai(
  model: ModelConfig,
  options: { audio: Buffer; filename: string },
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  const base = teleaiBase(model.apiUrl)
  const audioData = options.audio.toString('base64')
  if (audioData.length > 4 * 1024 * 1024) {
    throw new ApiError(400, '天翼AI 短语音识别单次音频不能超过 4MB / 1 分钟，请先切分音频再识别')
  }
  const data = await postJson(
    `${base}/aipaas/voice/v1/asr/short`,
    await teleaiHeaders(model, 'asr'),
    {
      req_id: `asr_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      audio_data: audioData,
      sample_rate: Number(params.sampleRate) || 16000,
      enable_punc: params.enablePunc !== false,
      enable_itn: true,
    },
    signal,
  )
  // 业务码在 body 里：HTTP 200 也可能是 10607/10608 这类失败
  if (String(data?.code) !== '10000') {
    throw new ApiError(502, `天翼AI 语音识别失败：${data?.message || data?.code || '未知错误'}`)
  }
  const sentences = data?.result?.sentences
  const text = Array.isArray(sentences)
    ? sentences.map((item: any) => String(item?.texts || '')).join('')
    : ''
  if (!text.trim()) throw new ApiError(502, '语音识别没有返回文本')
  return text
}

/** ASR：兼容 OpenAI /audio/transcriptions；百炼走原生接口，返回转写文本 */
export async function transcribe(options: { modelId?: string; audio: Buffer; filename: string }): Promise<string> {
  const model = resolveModel('asr', options.modelId)
  const params = model.params || {}
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), runtime.modelTimeoutMs)
  try {
    const protocol = voiceProtocolOf(model, params, 'asrProtocol')
    if (protocol === 'dashscope') {
      return await transcribeDashscope(model, options, params, controller.signal)
    }
    if (protocol === 'xfyun') {
      return await transcribeXfyun(model, options, params, controller.signal)
    }
    if (protocol === 'baidu') {
      return await transcribeBaidu(model, options, params, controller.signal)
    }
    if (protocol === 'teleai') {
      return await transcribeTeleai(model, options, params, controller.signal)
    }
    const path = String(params.transcribePath || 'audio/transcriptions')
    const form = new FormData()
    form.append('file', new Blob([options.audio]), options.filename)
    form.append('model', model.modelName || 'whisper-1')
    if (params.language) form.append('language', String(params.language))
    const url = modelUrl(model.apiUrl, path)
    const response = await modelFetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: await modelHeaders(model, 'asr'),
      body: form,
    })
    const text = await response.text()
    if (!response.ok) throw new ApiError(502, `语音识别失败（HTTP ${response.status}）：${text.slice(0, 200)}`)
    const data = text ? JSON.parse(text) : {}
    // OpenAI 兼容返回 data.text；MiniMax 等部分网关把文本套在 data.data.text / transcription 里
    const result = data?.text || data?.data?.text || data?.transcription || data?.data?.transcription
    if (typeof result !== 'string') throw new ApiError(502, '语音识别没有返回文本')
    return result
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof Error && error.name === 'AbortError') throw new ApiError(504, '语音识别超时')
    throw new ApiError(502, error instanceof Error ? error.message : '语音识别失败')
  } finally {
    clearTimeout(timer)
  }
}

/** 天翼AI 支持的比例（宽:高），接口要的是 [宽, 高] 数组 */
const TELEAI_IMAGE_RATIOS: Array<[string, [number, number]]> = [
  ['1:1', [1, 1]], ['9:16', [9, 16]], ['16:9', [16, 9]], ['4:3', [4, 3]],
  ['3:4', [3, 4]], ['2:3', [2, 3]], ['3:2', [3, 2]],
]

export function teleaiRatioOf(params: Record<string, unknown>, size?: string): [number, number] {
  const want = String(params.ratio || '')
  const exact = TELEAI_IMAGE_RATIOS.find(([key]) => key === want)
  if (exact) return exact[1]
  // 没配比例就按调用方给的像素尺寸挑最接近的档位
  const m = /^(\d+)x(\d+)$/i.exec(String(size || params.size || ''))
  if (m) {
    const w = Number(m[1])
    const h = Number(m[2])
    let best: [number, number] = [9, 16]
    let bestDiff = Number.POSITIVE_INFINITY
    for (const [, [rw, rh]] of TELEAI_IMAGE_RATIOS) {
      const diff = Math.abs(rw / rh - w / h)
      if (diff < bestDiff) { bestDiff = diff; best = [rw, rh] }
    }
    return best
  }
  return [9, 16]
}

function teleaiFirstImageUrl(payload: any, base: string): string {
  const out = payload?.data?.task_result?.out_image
  if (!Array.isArray(out) || !out.length) return ''
  const first = out[0]
  const value = typeof first === 'string' ? first : (first?.url || first?.path || '')
  return teleaiFileUrl(base, value)
}

/**
 * 天翼AI Xing-Image2.0：**异步任务**，跟 OpenAI /images/generations 完全不是一回事。
 * 提交 POST /aipaas/mllm/v1/aiGeneratedImage/multimodal（return_mode=1 拉模式）
 * 回查 GET /aipaas/lm/v1/asyncResult/query?requestId=<seq_id>（code 992008 = 还没生成好）
 * 产物是带签名的相对路径，要拼 /aipaas-file/lm 才能下载。
 */
/** 天翼AI Xing-Image2.0 的提交地址与请求体（纯函数，便于断言字段形状） */
export function teleaiImageRequest(input: {
  base: string
  prompt: string
  seqId: string
  params?: Record<string, unknown>
  size?: string
  /** 参考图（仅 Subject 类模型支持）：走 params.referenceField 指定的字段名，格式为 data URI 数组 */
  refs?: Array<{ mime: string; buffer: Buffer }>
}): { url: string; body: Record<string, unknown> } {
  const params = input.params || {}
  const field = String(params.referenceField || '').trim()
  const body: Record<string, unknown> = {
    seq_id: input.seqId,
    task_id: Number(params.taskId) || 10001,
    prompt: input.prompt,
    batch_size: 1,
    resolution_ratio: teleaiRatioOf(params, input.size),
    return_mode: 1,
    extra_message: [
      { key: 'quality', value: String(params.quality || 'normal') },
      { key: 'task', value: String(params.task || 't2i') },
    ],
  }
  // 字段名不猜：只有用户在模型参数里显式写了 referenceField 才带图，
  // 没写就走上面的「不支持参考图」提示，避免把未知字段塞给上游换回一个 400
  if (field && input.refs?.length) {
    body[field] = input.refs.map((ref) => `data:${ref.mime};base64,${ref.buffer.toString('base64')}`)
  }
  return {
    url: `${input.base}/aipaas/mllm/v1/aiGeneratedImage/multimodal`,
    body,
  }
}

async function generateTeleaiImage(
  model: ModelConfig,
  params: Record<string, unknown>,
  prompt: string,
  size?: string,
  refs?: Array<{ mime: string; buffer: Buffer }>,
): Promise<Buffer> {
  const base = teleaiBase(model.apiUrl)
  const headers = await teleaiHeaders(model, 'image')
  const seqId = `aig_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`
  const request = teleaiImageRequest({ base, prompt, seqId, params, ...(size ? { size } : {}), ...(refs?.length ? { refs } : {}) })
  const submitted = await postJson(request.url, headers, request.body)
  // 业务码放在 body 里，HTTP 200 也可能是失败
  if (String(submitted?.code) !== '10000') {
    throw new ApiError(502, `天翼AI 图片提交失败：${submitted?.message || submitted?.code || '未知错误'}`)
  }
  const deadline = Date.now() + (Number(params.pollTimeoutMs) || runtime.modelTimeoutMs)
  let payload: any = submitted
  let url = teleaiFirstImageUrl(payload, base)
  while (!url) {
    if (Date.now() > deadline) {
      const hint = headers['X-APP-ID']
        ? '请稍后重试或确认该模型额度是否用尽'
        : '若账号要求 AppID，请在模型设置里补填 AppID（部分账号要 X-APP-ID）后重试'
      throw new ApiError(504, `天翼AI 图片生成超时，${hint}`)
    }
    await sleep(3000)
    payload = await getJson(
      `${base}/aipaas/lm/v1/asyncResult/query?requestId=${encodeURIComponent(seqId)}`,
      headers,
    )
    // 990003 = 任务处理中（中间态，不是错误）；992008 = 结果还没入库/已过期
    const code = String(payload?.code || '')
    if (code === '990003' || code === '992008') continue
    if (code && code !== '10000') {
      throw new ApiError(502, `天翼AI 图片生成失败：${payload?.message || code}`)
    }
    if (Number(payload?.data?.status) === 3) {
      throw new ApiError(502, `天翼AI 图片生成失败：${payload?.message || '上游返回 status=3'}`)
    }
    url = teleaiFirstImageUrl(payload, base)
  }
  assertSafeOutboundUrl(url, modelOut())
  const image = await modelFetch(url, { method: 'GET' })
  if (!image.ok) throw new ApiError(502, `天翼AI 图片下载失败（HTTP ${image.status}）`)
  return Buffer.from(await image.arrayBuffer())
}

/**
 * 图像生成：兼容 OpenAI /images/generations，返回图片二进制。
 * 优先取 b64_json，其次按返回的 url 再取一次（同样受逐跳出站校验）。
 */
export async function generateImage(options: {
  modelId?: string
  prompt: string
  size?: string
}): Promise<Buffer> {
  if (!options.prompt?.trim()) throw new ApiError(400, '图像提示词不能为空')
  const model = resolveModel('image', options.modelId)
  if (!isStrictImageModel(model)) throw new ApiError(400, strictImageModelError(model))
  const params = model.params || {}
  // 3D 模型（Seed3D）在图片类型下永远调不通，先拦掉，别等上游 404 再让用户猜
  if (isThreeDModel(model.modelName)) throw new ApiError(400, threeDAsImageMessage(model.modelName))
  if (isDashscopeNativeImage(params)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), runtime.modelTimeoutMs)
    try {
      return await requestDashscopeImage({
        apiUrl: model.apiUrl,
        apiKey: model.apiKey,
        modelName: model.modelName,
        params,
        prompt: options.prompt,
        size: options.size,
        signal: controller.signal,
      })
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (error instanceof Error && error.name === 'AbortError') throw new ApiError(504, '图像生成超时')
      throw new ApiError(502, error instanceof Error ? error.message : '图像生成失败')
    } finally {
      clearTimeout(timer)
    }
  }
  // 天翼AI Xing-Image2.0 走异步任务接口，不是 OpenAI 的 /images/generations
  if (isTeleaiHost(model.apiUrl) && String(params.imageProtocol || '') !== 'openai') {
    try {
      return await generateTeleaiImage(model, params, options.prompt, options.size)
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (error instanceof Error && error.name === 'AbortError') throw new ApiError(504, '图像生成超时')
      throw new ApiError(502, error instanceof Error ? error.message : '图像生成失败')
    }
  }
  const path = String(params.imagePath || 'images/generations')
  const url = modelUrl(model.apiUrl, path)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), runtime.modelTimeoutMs)
  try {
    const sizeField = params.sizeField === undefined ? 'size' : String(params.sizeField || '')
    const body: Record<string, unknown> = {
      model: model.modelName || undefined,
      prompt: options.prompt,
      ...(params.omitN !== true ? { n: 1 } : {}),
      ...(sizeField && sizeField !== 'none'
        ? { [sizeField]: options.size || params.size || '1024x1024' }
        : {}),
      ...(params.omitResponseFormat !== true ? { response_format: 'b64_json' } : {}),
      ...(params.extraBody && typeof params.extraBody === 'object' ? params.extraBody : {}),
    }
    const response = await modelFetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...await modelHeaders(model, 'image') },
      body: JSON.stringify(body),
    })
    const text = await response.text()
    let data: any
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      throw new ApiError(502, `图像接口返回的不是 JSON（HTTP ${response.status}）`)
    }
    if (!response.ok) {
      const detail = String(data?.error?.message || data?.message || '')
      // 404 有两种含义：路由不存在（地址/协议不对），或模型不存在/未开通（火山方舟同码）
      if (response.status === 404 && isMissingModelError(text)) {
        throw new ApiError(400, `模型「${model.modelName || '未填模型名'}」在该服务商不可用（HTTP 404）：${detail || text.slice(0, 160)}。请确认模型名称是否正确、是否已开通该模型`)
      }
      if (!detail && response.status === 404) throw new ApiError(502, imageEndpointHint(url))
      throw new ApiError(502, detail || `图像接口 HTTP ${response.status}`)
    }
    const { b64, url: remote } = extractImagePayload(data)
    if (typeof b64 === 'string' && b64) return Buffer.from(b64, 'base64')
    if (typeof remote === 'string' && remote) {
      assertSafeOutboundUrl(remote, modelOut())
      const image = await modelFetch(remote, { method: 'GET', signal: controller.signal })
      if (!image.ok) throw new ApiError(502, `图像下载失败（HTTP ${image.status}）`)
      return Buffer.from(await image.arrayBuffer())
    }
    throw new ApiError(502, '图像接口没有返回图片数据')
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof Error && error.name === 'AbortError') throw new ApiError(504, '图像生成超时')
    throw new ApiError(502, error instanceof Error ? error.message : '图像生成失败')
  } finally {
    clearTimeout(timer)
  }
}

/** 参考图编辑：兼容 OpenAI /images/edits（multipart 的 image[]） */
interface EditImageRef {
  /** 本地文件字节（上传的服装图 / 拆解结果），与 url 二选一 */
  buffer?: Buffer
  /** 原站参考图地址：只在用户主动发起时单张下载转交，不缓存、不落库 */
  url?: string
  filename?: string
}

/** 参考图 MIME 嗅探：两种协议都要用，JSON 协议把它拼成 data URI */
function imageMime(buffer: Buffer): { mime: string; ext: string } {
  const ext = buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'png'
    : buffer[0] === 0xff && buffer[1] === 0xd8 ? 'jpg'
      : buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP' ? 'webp'
        : 'png'
  return { mime: ext === 'jpg' ? 'image/jpeg' : `image/${ext}`, ext }
}

/**
 * 图像接口 404 的排查提示。
 *
 * 实践里 404 极少是 Key 写错（那是 401），绝大多数是地址缺了厂商自有的网关：
 * 阿里云公有云 dashscope.aliyuncs.com 只开放 chat/completions，
 * 图像生成必须用控制台「模型部署」给出的专属地址（*.maas.aliyuncs.com）。
 * 裸报「图像接口 HTTP 404」用户只能猜，这里直接把地址和该改哪里写出来。
 */
function imageEndpointHint(url: string): string {
  const base = `图像接口地址不存在（HTTP 404）：${url}`
  if (/dashscope\.aliyuncs\.com/i.test(url)) {
    return `${base}。阿里云百炼的公有云地址不提供 /images/generations，请改用控制台「模型部署」给出的专属服务地址（形如 https://xxx.maas.aliyuncs.com/compatible-mode/v1）`
  }
  return `${base}。请确认 API 地址与参考图协议（/images/generations 或 /images/edits）是否和该服务商一致`
}

/**
 * 「模型不存在 / 未开通」同样回 404。
 *
 * 火山方舟的错误码是 InvalidEndpointOrModel.NotFound，百炼是 InvalidParameter.Model，
 * 和「这条路由不存在」共用一个状态码。只看状态码就会把「模型没开通」报成「接口地址写错」，
 * 用户于是去改一个本来就对的地址（实测踩过：地址完全正确，模型是 3D 的）。
 */
function isMissingModelError(body: string): boolean {
  return /InvalidEndpointOrModel|InvalidParameter\.Model|model[_\s-]?not[_\s-]?found|model[^.]{0,48}(not exist|does not exist|not found|无权限)/i
    .test(body)
    || /模型[^。；\n]{0,24}(不存在|未开通|未找到|未授权|不可用)/.test(body)
}

/**
 * 阿里百炼「原生多模态出图」协议（params.editMode / imageProtocol = 'dashscope'）。
 *
 * 公有云 API Key **没有** `/images/generations`（compatible-mode 只开 chat 系列，调用必 404），
 * 唯一可用的出图通道是同步接口
 * `POST /api/v1/services/aigc/multimodal-generation/generation`：
 * 文字与参考图（data URI）一起塞进 messages，返回 OSS 上的成品图地址。
 * 与 OpenAI 兼容协议的差异只在请求体和响应结构，所以单独一条分支，不混进通用逻辑。
 */
function isDashscopeNativeImage(params: Record<string, unknown>): boolean {
  return String(params.editMode || '') === 'dashscope'
    || String(params.imageProtocol || '') === 'dashscope'
}

/** 百炼要 `1024*1536`，界面给的是 `1024x1536` */
function dashscopeImageSize(size: string | undefined, fallback = '1024x1024'): string {
  const raw = String(size || '').trim() || fallback
  const matched = raw.match(/^(\d+)\s*[x*×]\s*(\d+)$/i)
  return matched ? `${matched[1]}*${matched[2]}` : raw
}

/** 一次原生多模态出图：所有参考图走 content[].image（data URI），文字放最后 */
async function requestDashscopeImage(input: {
  apiUrl: string
  apiKey: string
  modelName: string
  params: Record<string, unknown>
  prompt: string
  size?: string
  refs?: Array<{ mime: string; buffer: Buffer }>
  signal: AbortSignal
}): Promise<Buffer> {
  const path = String(
    input.params.imagePath || input.params.editPath || 'services/aigc/multimodal-generation/generation',
  )
  const url = modelUrl(input.apiUrl, path)
  const content: Array<Record<string, string>> = (input.refs || []).map((ref) => ({
    image: `data:${ref.mime};base64,${ref.buffer.toString('base64')}`,
  }))
  content.push({ text: input.prompt.trim() })
  const response = await modelFetch(url, {
    method: 'POST',
    signal: input.signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...authHeaders(input.apiKey, input.params) },
    body: JSON.stringify({
      model: input.modelName || undefined,
      input: { messages: [{ role: 'user', content }] },
      parameters: {
        size: dashscopeImageSize(input.size, String(input.params.size || '1024x1024')),
        n: 1,
        watermark: false,
        ...(input.params.extraBody && typeof input.params.extraBody === 'object' ? input.params.extraBody : {}),
      },
    }),
  })
  const text = await response.text()
  let data: any
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new ApiError(502, `图像接口返回的不是 JSON（HTTP ${response.status}）`)
  }
  if (!response.ok) {
    const detail = String(data?.error?.message || data?.message || data?.code || '')
    if (isModerationRejection(detail)) throw new ModerationRejectedError(detail)
    if (!detail && response.status === 404) throw new ApiError(502, imageEndpointHint(url))
    throw new ApiError(502, detail ? `图像接口返回错误：${detail}` : `图像接口 HTTP ${response.status}`)
  }
  const choice = data?.output?.choices?.[0]?.message?.content
  const list: any[] = Array.isArray(choice) ? choice : []
  const raw = list.map((item) => item?.image).find((value) => typeof value === 'string' && value)
  if (typeof raw !== 'string' || !raw) throw new ApiError(502, '图像接口没有返回图片数据')
  if (raw.startsWith('data:')) {
    return Buffer.from(raw.replace(/^data:image\/[^;]+;base64,/i, ''), 'base64')
  }
  assertSafeOutboundUrl(raw, modelOut())
  const image = await modelFetch(raw, { method: 'GET', signal: input.signal })
  if (!image.ok) throw new ApiError(502, `图像下载失败（HTTP ${image.status}）`)
  return Buffer.from(await image.arrayBuffer())
}

/**
 * 上游内容安全审核拒绝（阿里云 Green net check、火山 DataInspectionFailed 等）。
 *
 * 这类拒绝发生在**生成之后**（output），是抽样性的：同一份请求重发一次多数能过，
 * 所以单独给一个错误类型，让上层自动重试一次，还失败才把可操作的提示交给用户。
 */
const MODERATION_RE = /green net check|data ?inspection|content[_\s-]?policy|sensitive|moderation|risk[_\s-]?control|违规|审核|安全策略/i

export class ModerationRejectedError extends ApiError {
  constructor(detail: string) {
    super(
      400,
      `生成结果未通过上游内容安全审核（${detail.slice(0, 120)}）。`
        + '通常是被参考图里的姿势/穿着或画面内容触发，换一张姿势或服装参考、简化补充描述后再试即可。',
    )
    this.name = 'ModerationRejectedError'
  }
}

export function isModerationRejection(message: string): boolean {
  return MODERATION_RE.test(String(message || ''))
}

/** 审核拒绝时自动重发一次：同一请求换一个采样结果，多数能通过 */
async function withModerationRetry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof ModerationRejectedError)) throw error
    await new Promise((resolve) => setTimeout(resolve, 600))
    return run()
  }
}

/** 从图像接口响应里取第一张图：兼容 b64_json / image_base64 / url 三种返回 */
async function extractGeneratedImage(response: Response, signal: AbortSignal, url: string): Promise<Buffer> {
  const text = await response.text()
  let data: any
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    // 不支持 edits 的上游常直接返回 HTML 错误页：把「打到哪个地址、HTTP 几」写进提示，
    // 否则用户只能对着「没有返回 JSON」猜是哪一步错了
    const endpoint = url.replace(/^https?:\/\/[^/]+/i, '')
    const isHtml = /<html|<!doctype/i.test(text.slice(0, 200))
    if (!response.ok) {
      throw new ApiError(
        502,
        `图像接口 ${endpoint} 返回 HTTP ${response.status}${isHtml ? ' 的 HTML 错误页' : ''}，不是 JSON。`
          + '说明这个地址没有参考图（图生图/编辑）路由：请确认所选模型是否支持参考图，'
          + '或在模型设置里核对参考图协议与接口路径。',
      )
    }
    throw new ApiError(502, `图像接口 ${endpoint} 返回的不是 JSON${isHtml ? '（HTML 页面）' : ''}，解析不出图片`)
  }
  if (!response.ok) {
    const detail = String(
      data?.error?.message || data?.message || data?.error?.code || data?.code || '',
    )
    // 审核拒绝：output 图被上游拦截，属抽样命中，交给 withModerationRetry 自动重发
    if (isModerationRejection(detail)) throw new ModerationRejectedError(detail)
    // 404 且上游明确说模型不存在/未开通：这是模型问题，不是地址问题
    if (response.status === 404 && isMissingModelError(text)) {
      throw new ApiError(400, `模型不可用（HTTP 404）：${detail || text.slice(0, 160)}。请确认模型名称是否正确、是否已开通该模型`)
    }
    // 404 且上游没给正文，基本就是「这个地址没有出图路由」，别再让用户对着状态码猜
    if (!detail && response.status === 404) throw new ApiError(502, imageEndpointHint(url))
    throw new ApiError(502, detail ? `图像接口返回错误：${detail}` : `图像接口 HTTP ${response.status}`)
  }
  const { b64: rawB64, url: remote } = extractImagePayload(data)
  if (typeof rawB64 === 'string' && rawB64) {
    return Buffer.from(rawB64, 'base64')
  }
  if (typeof remote === 'string' && remote) {
    assertSafeOutboundUrl(remote, modelOut())
    const image = await modelFetch(remote, { method: 'GET', signal })
    if (!image.ok) throw new ApiError(502, `图像下载失败（HTTP ${image.status}）`)
    return Buffer.from(await image.arrayBuffer())
  }
  throw new ApiError(502, '图像接口没有返回图片数据')
}

/** JSON 多图协议的请求体：唯一实现，便于单测与排查字段口径 */
export function buildImageEditJsonBody(input: {
  modelName?: string
  prompt: string
  size?: string
  /** 用户在界面里选的画质；auto 不写进请求体，避免不支持该字段的厂商报 400 */
  quality?: string
  refs: Array<{ mime: string; buffer: Buffer; url?: string }>
  params: Record<string, unknown>
}): Record<string, unknown> {
  const { params } = input
  const imageField = String(params.imageField || 'image') || 'image'
  const quality = String(input.quality || params.quality || '')
  const dataUri = (ref: { mime: string; buffer: Buffer }) => `data:${ref.mime};base64,${ref.buffer.toString('base64')}`
  // MiniMax image-01 主体注入：参考图走 subject_reference 数组，元素 {type, image_file}；
  // image_file 优先公网 URL，没有公网地址时回落 data URI（与官方示例一致的结构）。
  const referenceBody = String(params.referenceProtocol || '') === 'subject_reference'
    ? {
        subject_reference: input.refs.map((ref) => ({
          type: 'character',
          image_file: ref.url || dataUri(ref),
        })),
      }
    : { [imageField]: input.refs.map(dataUri) }
  const sizeField = params.sizeField === undefined ? 'size' : String(params.sizeField || '')
  const body: Record<string, unknown> = {
    model: input.modelName || undefined,
    prompt: input.prompt.trim(),
    ...(params.omitN !== true ? { n: 1 } : {}),
    ...(sizeField && sizeField !== 'none'
      ? { [sizeField]: input.size || String(params.size || '') || '1024x1536' }
      : {}),
    ...(params.omitResponseFormat !== true ? { response_format: String(params.editResponseFormat || 'b64_json') } : {}),
    ...referenceBody,
    ...(params.extraEditBody && typeof params.extraEditBody === 'object' ? params.extraEditBody : {}),
    ...(quality && quality !== 'auto' ? { quality } : {}),
  }
  return body
}

/**
 * 多图参考编辑：服装拆解、角色定妆都用这条链路。
 *
 * 两种协议（模型参数 params.editMode）：
 * - multipart（默认）：OpenAI /images/edits，multipart 的 image[] 文件字段；
 * - json：阿里千问 / 火山 Seedream / 自建网关的 /images/generations 扩展字段，
 *   JSON body 的 image 数组传 data URI，不依赖官方 edits 端点。
 * 接口路径由 params.editPath 指定，json 协议的图片字段名由 params.imageField 指定。
 */
export interface GenerateImageOptions {
  modelId?: string
  prompt: string
  images: EditImageRef[]
  size?: string
  /** auto / low / medium / high；auto 时用模型配置里的默认值 */
  quality?: string
}

export async function generateImageWithReferences(options: GenerateImageOptions): Promise<Buffer> {
  return withModerationRetry(() => generateImageOnce(options))
}

async function generateImageOnce(options: GenerateImageOptions): Promise<Buffer> {
  if (!options.prompt?.trim()) throw new ApiError(400, '图像提示词不能为空')
  if (!options.images?.length) throw new ApiError(400, '缺少参考图片')
  if (options.images.length > 8) throw new ApiError(400, '参考图片最多 8 张')
  const model = resolveModel('image', options.modelId)
  if (!isStrictImageModel(model)) throw new ApiError(400, strictImageModelError(model))
  if (isThreeDModel(model.modelName)) throw new ApiError(400, threeDAsImageMessage(model.modelName))
  const params = model.params || {}
  const jsonMode = String(params.editMode || '') === 'json'
  const path = String(params.editPath || (jsonMode ? 'images/generations' : 'images/edits'))
  const url = modelUrl(model.apiUrl, path)
  const controller = new AbortController()
  // 多图编辑比文生图慢得多：至少给到 180 秒，否则大图还没出片就被掐断
  const timer = setTimeout(() => controller.abort(), Math.max(runtime.modelTimeoutMs, 180_000))
  try {
    // 先把所有参考图解析成字节：两种协议共用下载、大小限制与 MIME 嗅探
    const refs: Array<{ buffer: Buffer; mime: string; ext: string; filename: string; url?: string }> = []
    for (const [index, ref] of options.images.entries()) {
      let buffer = ref.buffer
      if (!buffer && ref.url) {
        // 出站逐跳校验，拒绝内网 / 元数据地址；这里只下载用户主动选中的单张原图
        assertSafeOutboundUrl(ref.url, modelOut())
        const downloaded = await modelFetch(ref.url, { method: 'GET', signal: controller.signal })
        if (!downloaded.ok) throw new ApiError(502, `参考图下载失败（HTTP ${downloaded.status}）`)
        buffer = Buffer.from(await downloaded.arrayBuffer())
      }
      if (!buffer?.length) throw new ApiError(400, '参考图片内容为空')
      if (buffer.length > 25 * 1024 * 1024) throw new ApiError(413, '单张参考图不能超过 25MB')
      const { mime, ext } = imageMime(buffer)
      refs.push({ buffer, mime, ext, filename: ref.filename || `reference-${index + 1}.${ext}`, url: ref.url })
    }

    // 天翼AI：Xing-Image2.0 官方只提供文生图（没有图生图 / 参考图接口）。
    // 以前这里会按 OpenAI 协议打到 <站点根>/images/edits，上游返回 HTML 404，
    // 用户只看到「图像接口没有返回 JSON」。现在要么按配置的参考图字段传（Subject 类模型），
    // 要么直接说清楚该换哪个模型，别再让用户对着协议错误猜。
    if (isTeleaiHost(model.apiUrl) && String(params.imageProtocol || '') !== 'openai') {
      const field = String(params.referenceField || '').trim()
      if (!field) {
        throw new ApiError(
          400,
          '天翼AI Xing-Image2.0 只支持文生图，不能带参考图（官方尚未提供图生图接口）。'
            + '「一键生图」需要参考图合成，请换成严格白名单内的图片模型：阿里百炼 / 千问 AI 平台的 qwen-image-3.0 / qwen-image-2.1 / wan2.7-image，或火山方舟 doubao-seedream-5.5 / 5.0 / 4.0；'
            + '只做纯文字生图时再选 Xing-Image2.0。',
        )
      }
      return await generateTeleaiImage(model, params, options.prompt, options.size, refs.map((ref) => ({
        mime: ref.mime,
        buffer: ref.buffer,
      })))
    }

    // 百炼原生多模态：参考图走 content[].image，不区分「文生图 / 编辑」两个端点
    if (isDashscopeNativeImage(params)) {
      return await requestDashscopeImage({
        apiUrl: model.apiUrl,
        apiKey: model.apiKey,
        modelName: model.modelName,
        params,
        prompt: options.prompt,
        size: options.size,
        refs,
        signal: controller.signal,
      })
    }

    if (jsonMode) {
      // 阿里百炼 qwen-image、火山 Seedream、自建 OpenAI 兼容网关都走这条路：
      // 文生图和多图编辑共用 /images/generations，image 字段支持 URL 或 data URI。
      // 本项目的参考图大多是用户本地上传/租户私有文件，上游取不到，统一转 data URI。
      const buildBody = (quality?: string) => buildImageEditJsonBody({
        modelName: model.modelName,
        prompt: options.prompt,
        size: options.size,
        quality,
        refs,
        params,
      })
      const sendJson = async (body: Record<string, unknown>) => modelFetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...await modelHeaders(model, 'image'),
        },
        body: JSON.stringify(body),
      })
      let response = await sendJson(buildBody(options.quality))
      // 阿里百炼 / 火山方舟的图片接口没有 quality 字段：厂商若因此报 400，
      // 去掉该参数重试一次。画质是可选偏好，不该让它把整次生成打死。
      if (!response.ok && response.status === 400 && options.quality && options.quality !== 'auto') {
        response = await sendJson(buildBody('auto'))
      }
      return await extractGeneratedImage(response, controller.signal, url)
    }

    const quality = String(options.quality || params.quality || '')
    const buildForm = (sendQuality: boolean) => {
      const form = new FormData()
      form.set('model', model.modelName || '')
      form.set('prompt', options.prompt.trim())
      form.set('n', '1')
      form.set('size', options.size || params.size || '1024x1536')
      if (sendQuality && quality && quality !== 'auto') form.set('quality', quality)
      for (const ref of refs) {
        form.append('image[]', new Blob([ref.buffer], { type: ref.mime }), ref.filename)
      }
      if (params.extraEditBody && typeof params.extraEditBody === 'object') {
        for (const [key, value] of Object.entries(params.extraEditBody)) form.set(key, String(value))
      }
      return form
    }
    const sendForm = async (form: FormData) => modelFetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: await modelHeaders(model, 'image'),
      body: form,
    })
    let response = await sendForm(buildForm(true))
    // 同理：不支持 quality 的网关报 400 时去掉该字段重试一次
    if (!response.ok && response.status === 400 && quality && quality !== 'auto') {
      response = await sendForm(buildForm(false))
    }
    return await extractGeneratedImage(response, controller.signal, url)
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof Error && error.name === 'AbortError') throw new ApiError(504, '参考图编辑超时，请稍后重试')
    throw new ApiError(502, error instanceof Error ? error.message : '参考图编辑失败')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 非 chat 能力的探活目标：按官方文档给出的接口地址（图像 / 视频 / 语音）。
 * 只发空 body，用返回状态码判断「这条路由在不在」：400/422 说明在（只是缺参数），404 说明不在。
 */
function nativeProbeTargets(
  type: ModelType,
  apiUrl: string,
): Array<{ base: string; path: string; headers?: Record<string, string>; body: Record<string, unknown> }> {
  const host = hostOf(apiUrl)
  // 故意用不存在的模型名：只验证「这条路由在不在」，绝不因为体检而真的创建生成任务
  const body = { model: '__connectivity_probe__' }
  // 百炼：图像/视频/语音全在 DashScope 原生接口上，兼容地址里没有这些路由
  if (/aliyuncs\.com$/i.test(host)) {
    const base = dashscopeApiBase(apiUrl)
    if (type === 'image') return [{ base, path: 'services/aigc/multimodal-generation/generation', body }]
    if (type === 'video') {
      return [{ base, path: 'services/aigc/video-generation/video-synthesis', headers: { 'X-DashScope-Async': 'enable' }, body }]
    }
    if (type === 'tts') {
      return [
        { base, path: 'services/aigc/multimodal-generation/generation', body },
        { base, path: 'services/audio/tts/SpeechSynthesizer', body },
      ]
    }
    if (type === 'asr') return [{ base, path: 'services/aigc/multimodal-generation/generation', body }]
    return []
  }
  // 火山方舟：图像 /images/generations、视频 /contents/generations/tasks
  if (/volces\.com$/i.test(host)) {
    if (type === 'image') return [{ base: apiUrl, path: 'images/generations', body }]
    if (type === 'video') return [{ base: apiUrl, path: 'contents/generations/tasks', body }]
    return []
  }
  // 天翼AI：能力分散在 /aipaas/... 与 /v1/... 两套路径下，照 OpenAI 的 /images/generations 探必然 404
  if (/teleai\.com\.cn$/i.test(host)) {
    const base = teleaiBase(apiUrl)
    if (type === 'image') return [{ base, path: 'aipaas/mllm/v1/aiGeneratedImage/multimodal', body }]
    if (type === 'video') return [{ base, path: 'aipaas/mllm/v1/xingchenVideoGen/video-synthesis', body }]
    if (type === 'asr') return [{ base, path: 'aipaas/voice/v1/asr/short', body }]
    if (type === 'llm') {
      // Xing-VL2.0 的对话路径是 .../telemm30b/completions，没有 chat/ 前缀
      return /\/telemm30b/i.test(apiUrl)
        ? [{ base, path: 'aipaas/mllm/v1/telemm30b/completions', body }]
        : [{ base: apiUrl, path: 'chat/completions', body }]
    }
    return []
  }
  // 其他厂商 / 自建网关：按 OpenAI 风格的常见路径探一次
  if (type === 'image') {
    return [
      { base: apiUrl, path: 'images/generations', body },
      { base: apiUrl, path: 'images/edits', body },
    ]
  }
  if (type === 'video') return [{ base: apiUrl, path: 'videos/generations', body }]
  return []
}

/**
 * 签名类鉴权的体检。
 *
 * Bearer 那条通用探活打不中这些接口：腾讯云要 TC3 签名、可灵要 JWT、讯飞是 WebSocket、
 * 百度语音要 OAuth（或 bce-v3 Key）。这里按各自的鉴权流程做一次「最小可信调用」，
 * 只要能区分「签名/凭证错误」和「路由/额度问题」就够了，绝不真的创建生成任务。
 */
async function probeSignatureAuth(
  input: { type: ModelType; apiUrl: string; apiKey: string; modelName: string; provider?: string },
  mode: AuthMode,
): Promise<{ ok: boolean; message: string; latencyMs: number } | null> {
  if (mode === 'bearer') return null
  const started = Date.now()
  const elapsed = () => Date.now() - started

  if (mode === 'kling') {
    try {
      const { accessKey, secretKey } = klingCredentials(input.apiKey)
      const url = modelUrl(input.apiUrl, 'v1/videos/text2video/__connectivity_probe__')
      const response = await modelFetch(url, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${klingJwt(accessKey, secretKey)}` },
      })
      const text = await response.text()
      if (response.status === 401 || response.status === 403) {
        return { ok: false, message: `可灵签名未通过（HTTP ${response.status}），请检查「AccessKey:SecretKey」`, latencyMs: elapsed() }
      }
      if (response.status === 404) {
        return { ok: false, message: `接口地址不存在（HTTP 404）：${url}。可灵国内地址为 https://api-beijing.klingai.com`, latencyMs: elapsed() }
      }
      if (/token|jwt|签名|unauthor/i.test(text) && /1[0-9]{3}/.test(text)) {
        return { ok: false, message: `可灵鉴权失败：${text.slice(0, 160)}`, latencyMs: elapsed() }
      }
      return { ok: true, message: `可灵接口可用（JWT 签名通过，HTTP ${response.status}）`, latencyMs: elapsed() }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '可灵鉴权检查失败', latencyMs: elapsed() }
    }
  }

  if (mode === 'tc3') {
    try {
      const { secretId, secretKey, token } = tc3Credentials(input.apiKey)
      const host = 'hunyuan.tencentcloudapi.com'
      const payload = JSON.stringify({ Model: input.modelName || 'hunyuan-turbos-latest', Messages: [], Stream: false })
      const response = await modelFetch(`https://${host}`, {
        method: 'POST',
        headers: tc3Headers({
          secretId,
          secretKey,
          ...(token ? { token } : {}),
          host,
          service: 'hunyuan',
          action: 'ChatCompletions',
          version: '2023-09-01',
          region: 'ap-guangzhou',
          payload,
        }),
        body: payload,
      })
      const text = await response.text()
      let data: any = {}
      try { data = text ? JSON.parse(text) : {} } catch { /* 保留原文 */ }
      const err = data?.Response?.Error
      if (err) {
        const code = String(err.Code || '')
        if (/AuthFailure|Signature|Credential|Unauthorized/i.test(code)) {
          return {
            ok: false,
            message: `腾讯云签名失败 ${code}：请确认填的是「SecretId:SecretKey」而不是混元 API Key`,
            latencyMs: elapsed(),
          }
        }
        return { ok: true, message: `接口可用（签名通过，业务返回 ${code}）`, latencyMs: elapsed() }
      }
      return { ok: true, message: `混元接口可用（HTTP ${response.status}）`, latencyMs: elapsed() }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '腾讯云签名检查失败', latencyMs: elapsed() }
    }
  }

  if (mode === 'xfyun') {
    try {
      const { apiKey, apiSecret } = xfyunCredentials(input.apiKey)
      const target = input.type === 'tts' ? 'wss://tts-api.xfyun.cn/v2/tts' : 'wss://iat-api.xfyun.cn/v2/iat'
      const url = xfyunSignedUrl(target, apiKey, apiSecret)
      const result = await new Promise<{ ok: boolean; reason: string }>((resolve) => {
        const socket = new WebSocket(url)
        const timer = setTimeout(() => {
          try { socket.close() } catch { /* 已关闭 */ }
          resolve({ ok: false, reason: '握手超时' })
        }, 8000)
        socket.on('open', () => {
          clearTimeout(timer)
          try { socket.close(1000) } catch { /* 已关闭 */ }
          resolve({ ok: true, reason: '' })
        })
        socket.on('unexpected-response', (_req, res) => {
          clearTimeout(timer)
          let body = ''
          res.on('data', (chunk) => { body += chunk })
          res.on('end', () => resolve({ ok: false, reason: `HTTP ${res.statusCode} ${body.slice(0, 140)}` }))
        })
        socket.on('error', (error: Error) => {
          clearTimeout(timer)
          resolve({ ok: false, reason: error.message })
        })
      })
      return result.ok
        ? { ok: true, message: '讯飞签名通过（WebSocket 握手成功）', latencyMs: elapsed() }
        : { ok: false, message: `讯飞握手失败：${result.reason}。请确认凭证为「APPID:APIKey:APISecret」且控制台已开启 IP 白名单`, latencyMs: elapsed() }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '讯飞签名检查失败', latencyMs: elapsed() }
    }
  }

  // 百度语音：有 Secret Key 就换 access_token（这一步本身就是鉴权校验），否则用 bce-v3 Key 探接口
  try {
    const parts = credentialParts(input.apiKey)
    if (parts.length >= 2 && !isBaiduApiKey(parts[0])) {
      const token = await baiduAccessToken(parts[0], parts[1])
      return { ok: true, message: `百度鉴权通过（access_token ${token.slice(0, 8)}…）`, latencyMs: elapsed() }
    }
    const endpoint = input.type === 'tts' ? 'https://tsn.baidu.com/text2audio' : 'https://vop.baidu.com/server_api'
    const response = await modelFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${parts[0] || ''}` },
      body: JSON.stringify({}),
    })
    const text = await response.text()
    if (response.status === 401 || /invalid.*(token|api ?key)/i.test(text)) {
      return { ok: false, message: `百度鉴权未通过：${text.slice(0, 160)}`, latencyMs: elapsed() }
    }
    return { ok: true, message: `百度接口可用（HTTP ${response.status}）`, latencyMs: elapsed() }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '百度鉴权检查失败', latencyMs: elapsed() }
  }
}

/** 连通性检查：POST 一个最小 chat/completions（max_tokens=1），不真正生成内容 */
export async function testModel(input: {
  type: ModelType
  apiUrl: string
  apiKey: string
  modelName: string
  provider?: string
  /** 厂商协议参数（含 authMode）：签名类鉴权必须靠它判定，不能只看地址 */
  params?: Record<string, unknown>
}): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  // 本地 worker（voxtral）没有 HTTP 接口地址，跳过 apiUrl 校验
  // 改由 import 检查验证依赖可用性
  if (input.provider === 'voxtral') {
    const pythonCmd = process.env.VOXTRAL_PYTHON || 'python3'
    const importName = 'voxtral'
    const started = Date.now()
    try {
      const importCheck = await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
        const child = spawn(pythonCmd, ['-c', `import ${importName}`], {
          env: { ...process.env, PYTHONUNBUFFERED: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 10000,
        })
        let stderr = ''
        child.stderr.on('data', (d) => { stderr += d })
        child.on('error', (err) => reject(new ApiError(502, `本地 TTS 启动失败：${err.message}`)))
        child.on('close', (code) => resolve({ code: code ?? 1, stderr }))
      })
      if (importCheck.code === 0) {
        return { ok: true, message: `本地依赖 ${importName} 可用`, latencyMs: Date.now() - started }
      }
      const errLine = importCheck.stderr.trim().split('\n').filter(Boolean).pop() || ''
      return { ok: false, message: `本地依赖不可用：${errLine.slice(0, 300)}`, latencyMs: Date.now() - started }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '本地依赖检查失败', latencyMs: Date.now() - started }
    }
  }
  if (!input.apiUrl) throw new ApiError(400, '接口地址不能为空')
  // 3D 模型配成图片模型：报错来自「模型用错接口」，不是连通性问题，先说清楚
  if (input.type === 'image' && isThreeDModel(input.modelName)) {
    return { ok: false, message: threeDAsImageMessage(input.modelName), latencyMs: 0 }
  }
  const probeParams = input.params || {}
  const probeMode = authModeOf({ provider: input.provider, apiUrl: input.apiUrl, params: probeParams }, input.type)
  const authProbe = await probeSignatureAuth(input, probeMode)
  if (authProbe) return authProbe
  // 图像生成、视频任务、语音合成/识别都不是 chat 模型，用 chat/completions 探活只会拿到
  // 400「model not found」，让用户以为地址填错。改为按官方文档的接口地址直接探：
  // 故意发空 body —— 400/422 说明路由存在（只是缺参数），404 说明这个地址根本没有该能力。
  const candidates = nativeProbeTargets(input.type, input.apiUrl)
  if (candidates.length) {
    const started = Date.now()
    const elapsed = () => Date.now() - started
    let lastHint = ''
    for (const candidate of candidates) {
      let probeUrl: string
      try {
        probeUrl = modelUrl(candidate.base, candidate.path)
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : '接口地址不合法', latencyMs: elapsed() }
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 15000)
      try {
        const response = await modelFetch(probeUrl, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
            ...(candidate.headers || {}),
          },
          body: JSON.stringify(candidate.body),
        })
        const bodyText = await response.text().catch(() => '')
        if (response.status === 404) {
          // 探活发的是假模型名。方舟/百炼对「模型不存在」也回 404，
          // 这恰好证明路由在（否则应该连鉴权都不谈）——不能报成「地址不存在」。
          if (isMissingModelError(bodyText)) {
            return {
              ok: true,
              message: '接口地址可达；模型名是否正确需实际生成才能确认',
              latencyMs: elapsed(),
            }
          }
          lastHint = `接口地址不存在（HTTP 404）：${probeUrl}`
          continue
        }
        if (response.status === 405) {
          // 任意网站都可能对 POST 回 405，不能当成模型接口可用
          lastHint = '目标地址不支持该生成请求（HTTP 405），请核对接口地址'
          continue
        }
        if (response.status === 401 || response.status === 403) {
          // 403 未必是 Key 错：百炼额度耗尽也回 403（AllocationQuota.FreeTierOnly）
          const quota = /quota|freetier|balance|arrear|欠费|额度|余额/i.test(bodyText)
          return {
            ok: false,
            message: quota
              ? `接口可达，但账号额度不足（HTTP ${response.status}）：${bodyText.slice(0, 160)}`
              : `接口存在，但鉴权未通过（HTTP ${response.status}）。请检查 API Key 是否属于该服务商`,
            latencyMs: elapsed(),
          }
        }
        if (response.status >= 500) {
          return { ok: false, message: `上游返回 HTTP ${response.status}，稍后再试`, latencyMs: elapsed() }
        }
        // 探活故意发空 body / 假模型名，所以「参数不全」类的 4xx 只能证明地址可达，
        // 不代表密钥有权限、也不代表真能生成，提示里不要给用户虚假的安全感。
        return {
          ok: true,
          message: response.ok
            ? `接口地址可达（HTTP ${response.status}），密钥与生成能力需实际出片确认`
            : `接口地址可达（HTTP ${response.status}，探测请求未带参数）；是否可生成需实际出片确认`,
          latencyMs: elapsed(),
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          return { ok: false, message: '接口连通检查超时', latencyMs: elapsed() }
        }
        lastHint = error instanceof Error ? error.message : '无法连接接口'
      } finally {
        clearTimeout(timer)
      }
    }
    return {
      ok: false,
      message: lastHint || '该地址没有对应能力的接口，请核对 API 地址',
      latencyMs: elapsed(),
    }
  }
  // 用户填写的地址必须先过安全校验；已经带 chat/completions 结尾的不再重复拼接
  assertSafeOutboundUrl(input.apiUrl, modelOut())
  const url = /\/chat\/completions\/?$/i.test(input.apiUrl)
    ? input.apiUrl
    : modelUrl(input.apiUrl, 'chat/completions')
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
    if (input.apiKey) headers.Authorization = `Bearer ${input.apiKey}`
    const response = await modelFetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers,
      body: JSON.stringify({
        model: input.modelName || undefined,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
      }),
    })
    // 2xx 表示调用成功；401/403 是明确的鉴权错误，说明接口本身可达
    const connected = (response.status >= 200 && response.status < 300)
      || response.status === 401 || response.status === 403
    try { await response.arrayBuffer() } catch { /* 响应体读取失败不影响 HTTP 状态判定 */ }
    return {
      ok: connected,
      message: connected
        ? `接口连通（HTTP ${response.status}）${response.status === 401 || response.status === 403 ? '，鉴权未通过' : ''}`
        : `接口返回 HTTP ${response.status}`,
      latencyMs: Date.now() - started,
    }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error
        ? (error.name === 'AbortError' ? '接口连通检查超时' : error.message)
        : '无法连接接口',
      latencyMs: Date.now() - started,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 从服务商拉取可用模型列表（只读，不消耗生成额度）。
 *
 * 主流网关（OpenAI / DeepSeek / 通义 compatible-mode / 火山 Ark / 硅基流动 / Moonshot …）
 * 都实现 GET {base}/models；这里再兼容 Gemini（?key=）与 Ollama（/api/tags）。
 * 用户把 /chat/completions 一起粘进来也能用 —— 先剥掉接口路径再拼 /models。
 */
export interface DiscoveredModel {
  id: string
  ownedBy?: string
  /**
   * 服务商自己给的类型标签（百炼 capabilities、方舟 Domains）。
   * 有它就是权威判定（百炼 capabilities / 方舟 Domains），没有类型字段的模型不做任何猜测。
   */
  caps?: string[]
}

/** 各家返回体形状不同：OpenAI 是 data[].id，百炼是 output.models[].model + capabilities */
function pickModelIds(json: any): DiscoveredModel[] {
  const out: DiscoveredModel[] = []
  const add = (value: unknown, ownedBy?: unknown, caps?: unknown) => {
    const id = String(value ?? '').trim().replace(/^models\//, '')
    if (!id) return
    const tags = Array.isArray(caps) ? caps.map((c: unknown) => String(c)).filter(Boolean) : []
    const exist = out.find((m) => m.id === id)
    // 同一个模型可能先以纯 id 出现、后面再带能力标签，以带标签的为准
    if (exist) {
      if (!exist.caps?.length && tags.length) exist.caps = tags
      return
    }
    const rec: DiscoveredModel = { id }
    if (ownedBy) rec.ownedBy = String(ownedBy)
    if (tags.length) rec.caps = tags
    out.push(rec)
  }
  for (const item of Array.isArray(json?.data) ? json.data : []) {
    if (typeof item === 'string') add(item)
    else add(item?.id ?? item?.name ?? item?.model, item?.owned_by ?? item?.ownedBy, item?.type === 'model' ? item?.capabilities : (item?.capabilities ?? item?.capability))
  }
  for (const item of Array.isArray(json?.models) ? json.models : []) {
    if (typeof item === 'string') add(item)
    else add(item?.id ?? item?.name ?? item?.model, item?.owned_by, item?.capabilities)
  }
  // 百炼查询模型列表：{ output: { total, models: [{ model, capabilities: [...] }] } }
  for (const item of Array.isArray(json?.output?.models) ? json.output.models : []) {
    if (typeof item === 'string') add(item)
    else add(item?.model ?? item?.id ?? item?.name, item?.provider ?? item?.inference_provider, item?.capabilities)
  }
  // 火山方舟 ListFoundationModels：{ Result: { Items: [{ Name, FoundationModelTag: { Domains } }] } }
  for (const item of Array.isArray(json?.Result?.Items) ? json.Result.Items : []) {
    add(item?.Name ?? item?.name, item?.VendorName, item?.FoundationModelTag?.Domains)
  }
  for (const item of Array.isArray(json?.result) ? json.result : []) {
    if (typeof item === 'string') add(item)
    else add(item?.id ?? item?.name ?? item?.model, undefined, item?.capabilities)
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * 类型过滤只做两种：
 * - exact：服务商接口按类型返回（百炼 capabilities / 硅基流动 sub_type），或返回体每项自带类型字段
 * - none：服务商没有按类型查询的能力 —— **不过滤，全量列出**，由用户自己确认
 *
 * 刻意不再「按模型名猜类型」：猜错的代价是把真实存在的模型藏起来，
 * 而用户宁可看到一堆再自己挑，也不想「明明有却看不到」。
 */
export type ModelFilterLevel = 'exact' | 'coarse' | 'none'

export interface FilteredModels {
  models: DiscoveredModel[]
  hiddenByType: number
  hiddenThreeD: number
}

/** 供测试：按过滤级别决定要不要剔除不符合所选类型的模型（纯函数，不发请求） */
export function applyModelFilter(list: DiscoveredModel[], level: ModelFilterLevel, wantType?: ModelType): FilteredModels {
  const want = wantType ? (wantType === 'text' ? 'llm' : wantType) as ModelKind : undefined
  let models = list
  let hiddenByType = 0
  // exact：每条模型带 capabilities 才据以剔除；没带类型的（服务端已按类型筛过）保留
  if (level === 'exact' && want) {
    const kept: DiscoveredModel[] = []
    for (const m of list) {
      const kinds = m.caps?.length ? kindsFromCaps(m.caps) : []
      if (kinds.length && !kinds.includes(want)) { hiddenByType++; continue }
      kept.push(m)
    }
    models = kept
  }
  // 图片类型下的 3D 模型仍然剔除：不是类型猜测，是它走异步任务接口，
  // 出现在图片下拉里被选中就一定 404（createModel 侧也有同样的硬拦截）。
  let hiddenThreeD = 0
  if (want === 'image') {
    const kept = models.filter((m) => !isThreeDModel(m.id))
    hiddenThreeD = models.length - kept.length
    models = kept
  }
  return { models, hiddenByType, hiddenThreeD }
}

export interface ModelListCandidate {
  url: string
  headers: Record<string, string>
  /** 百炼是分页接口，需要续拉 */
  paged?: 'dashscope'
  /** 该地址的类型过滤能力：exact 精确 / coarse 只到模态 / none 不过滤 */
  filter: ModelFilterLevel
  /** 给人看的说明，进提示语（可选） */
  note?: string
}

/**
 * 列出「拉模型列表」要试的候选地址，按「过滤能力从强到弱」排序。
 *
 * 只有服务商明确提供类型过滤的接口才过滤（百炼 capabilities、硅基流动 sub_type）；
 * 其余网关只有 GET /v1/models（一堆 id，没有类型），这类一律不过滤、全量给用户看。
 * 单独导出是为了可测：地址拼装不用真连外网就能断言。
 */
/**
 * 从「粘进来的完整接口地址」回退到最近一层版本根：
 * `.../v1/images/edits` → `.../v1`，`.../api/aipaas/mllm/v1/a1GeneratedImage/multimodal` → `.../api/aipaas/mllm/v1`。
 * 已经是版本根的地址返回 null（没有可回退的层级）。
 */
export function versionRootOf(root: string): string | null {
  const m = /^(https?:\/\/[^/]+(?:\/[^/?#]+)*?\/v\d+[a-z]*)(?=\/[^/?#]+)/i.exec(root)
  return m ? m[1] : null
}

/** 把 fetch 的底层错误翻成人话：只回一句 'fetch failed'，用户只能去猜哪里错了 */
function networkReason(error: unknown): string {
  if (!(error instanceof Error)) return '无法连接接口'
  if (error.name === 'AbortError') return '请求超时'
  const code = String((error as any)?.cause?.code || (error as any)?.code || '')
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '域名解析失败——查不到这个主机名，请检查域名是否拼错'
  if (code === 'ECONNREFUSED') return '连接被拒绝，该地址没有服务在监听'
  if (code === 'ETIMEDOUT') return '连接超时，网络不通或被防火墙拦截'
  if (/CERT|SSL|TLS/i.test(code)) return 'TLS 证书校验失败，请检查接口地址协议是否为 https'
  if (/fetch failed/i.test(error.message)) return '无法连接接口（DNS 解析或网络不通）'
  return error.message
}

/** 只有本机 / 内网 / 名字带 ollama 的主机才值得试 Ollama 的 /api/tags，公网网关试它只会让提示变噪音 */
function maybeOllamaHost(siteRoot: string): boolean {
  const host = siteRoot.replace(/^https?:\/\//i, '').toLowerCase()
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?$/.test(host)) return true
  if (/^(10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) return true
  return /(?:^|\.)ollama/i.test(host)
}

export function modelListCandidates(root: string, key: string, type?: ModelType): ModelListCandidate[] {
  const candidates: ModelListCandidate[] = []
  const push = (path: string, headers: Record<string, string> = {}, note?: string) => {
    try {
      candidates.push({ url: modelUrl(root, path), headers, filter: 'none', ...(note ? { note } : {}) })
    } catch { /* 非法地址交给最终错误提示，不在这里抛 */ }
  }

  const bearer: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {}
  const isGemini = /generativelanguage\.googleapis\.com/i.test(root)
  const isAnthropic = /anthropic\.com/i.test(root)
  const hasVersion = /\/v\d+[a-z]*$/i.test(root)
  // 站点根（协议 + 域名），用来拼不在当前 base 下的路径
  const siteRoot = (root.match(/^https?:\/\/[^/]+/i) || [root])[0]
  // 百炼 / 千问 AI 聚合站：模型列表有两套 —— 带类型过滤的 /api/v1/models（capabilities）
  // 与 OpenAI 兼容的 /compatible-mode/v1/models。前者能精确分类型，优先试。
  const isDashscope = isDashscopeHost(root)
  // 硅基流动：/v1/models?sub_type=chat|embedding|text-to-image|text-to-video|speech-to-text，
  // 是 OpenAI 兼容协议里少见的「能按类型查」的网关
  const isSiliconFlow = /(?:^|\.)siliconflow\.(?:cn|com)$/i.test(siteRoot.replace(/^https?:\/\//i, ''))
  const want = type ? (type === 'text' ? 'llm' : type) as ModelKind : undefined

  if (isDashscope) {
    // 带 capabilities 的权威接口优先；某类型没有模型时会返回空，后面还有兼容网关兜底
    const q = ['page_size=100', 'page_no=1']
    const caps = type ? capsForType(type) : []
    for (const c of caps) q.push(`capabilities=${encodeURIComponent(c)}`)
    candidates.push({
      url: `${siteRoot}/api/v1/models?${q.join('&')}`,
      headers: bearer,
      paged: 'dashscope',
      filter: caps.length ? 'exact' : 'none',
    })
    const compat = /\/compatible-mode/i.test(root) ? root : `${siteRoot}/compatible-mode/v1`
    candidates.push({ url: `${compat}/models`, headers: bearer, filter: 'none' })
  } else if (isSiliconFlow) {
    // sub_type 能精确到用途；没有对应 sub_type 的（如 tts）退到 type=audio 的粗筛
    // sub_type 能精确到用途；官方没有独立的 TTS sub_type（配音与识别都归到 type=audio），
    // 所以 tts/asr 都退到 type=audio 的粗筛，不再用不存在的 text-to-speech 去查
    const sfSub: Partial<Record<ModelKind, string[]>> = {
      llm: ['chat'],
      embedding: ['embedding', 'reranker'],
      image: ['text-to-image', 'image-to-image'],
      video: ['text-to-video'],
      asr: ['speech-to-text'],
    }
    const sfModality: Partial<Record<ModelKind, string>> = {
      llm: 'text', image: 'image', video: 'video', tts: 'audio', asr: 'audio', embedding: 'text',
    }
    for (const sub of (want ? sfSub[want] || [] : [])) {
      candidates.push({ url: `${siteRoot}/v1/models?sub_type=${sub}`, headers: bearer, filter: 'exact' })
    }
    const coarse = want ? sfModality[want] : ''
    if (coarse) {
      candidates.push({
        url: `${siteRoot}/v1/models?type=${coarse}`,
        headers: bearer,
        filter: 'coarse',
        note: '硅基流动只区分到模态（audio 同时含配音与识别）',
      })
    }
    candidates.push({ url: `${siteRoot}/v1/models`, headers: bearer, filter: 'none' })
  } else if (isGemini) {
    // Gemini 的模型列表是 GET {base}/v1beta/models?key=...
    const geminiRoot = hasVersion ? root : `${root}/v1beta`
    candidates.push({ url: `${geminiRoot}/models?key=${encodeURIComponent(key)}`, headers: {}, filter: 'none' })
  } else if (isAnthropic) {
    push('models', key ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : {})
  } else {
    push('models', bearer)
    // 地址粘的是具体能力接口（.../v1/images/edits、.../v1/a1GeneratedImage/multimodal）时，
    // 这类地址一定不响应 /models，回退到版本根再试一次（排在补 /v1 之前，成功率更高）
    const versionRoot = versionRootOf(root)
    if (versionRoot) {
      try {
        candidates.push({ url: `${versionRoot}/models`, headers: bearer, filter: 'none' })
      } catch { /* 同上 */ }
    }
    // 用户只填了站点根域（https://api.openai.com）时，补一层 /v1
    if (!hasVersion) push('v1/models', bearer)
    // Ollama 的列表接口在站点根下（/api/tags），不能跟着 base 的 /v1 走；
    // 只对可能真是 Ollama 的主机试，公网网关（中转/云厂商）试它纯属噪音
    if (maybeOllamaHost(siteRoot)) {
      candidates.push({ url: `${siteRoot}/api/tags`, headers: bearer, filter: 'none' })
    }
  }
  return candidates
}

export async function discoverModels(input: {
  apiUrl: string
  apiKey: string
  provider?: string
  /**
   * 目标模型类型。过滤规则只有一条：**服务商提供按类型查询的接口才过滤**。
   * 百炼走 /api/v1/models?capabilities=，硅基流动走 /v1/models?sub_type=，两者都带类型返回；
   * 其余网关（OpenAI / Anthropic / 各类中转）没有类型信息，一律**不过滤、全量返回**，
   * 由前端提示「该服务商不支持按类型筛选，请按名字确认」。
   */
  type?: ModelType
}): Promise<{
  endpoint: string
  models: DiscoveredModel[]
  hiddenThreeD: number
  /** 因为类型明确不符被滤掉的条数（只有 exact 级过滤才可能非 0） */
  hiddenByType: number
  /** 类型过滤是否生效（false = 服务商没有类型接口，返回的是全部模型） */
  filteredByType: boolean
  /** exact = 按服务商类型接口；coarse = 只到模态级；none = 未过滤 */
  filterLevel: ModelFilterLevel
  /** 该次查询方式的一句话说明（进提示语） */
  note: string
}> {
  const raw = String(input.apiUrl || '').trim()
  if (!raw) throw new ApiError(400, '接口地址不能为空')
  const key = String(input.apiKey || '').trim()
  // 编辑已有模型时前端回显的是掩码，直接拿 '••••••••' 去鉴权只会得到 401/404，
  // 提示语要指向真正该做的事，而不是让用户以为地址填错
  if (!key || /^[•*]+$/.test(key)) {
    throw new ApiError(400, '缺少 API Key：请重新输入密钥，或保存后直接点「测试连接」（会使用已保存的密钥）')
  }
  // 允许把完整接口地址粘进来：先去掉 chat/completions、末尾斜杠
  const root = raw.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/completions$/i, '')

  const candidates = modelListCandidates(root, key, input.type)
  const isDashscope = isDashscopeHost(root)


  /** 单次拉取：返回模型列表，或中文错误原因 */
  const fetchList = async (
    url: string,
    headers: Record<string, string>,
  ): Promise<{ list: DiscoveredModel[]; json: any } | { error: string }> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12000)
    try {
      const response = await modelFetch(url, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json', ...headers },
      })
      const text = await response.text().catch(() => '')
      if (!response.ok) {
        return {
          error: response.status === 401 || response.status === 403
            ? `鉴权失败（HTTP ${response.status}），请检查 API Key 是否有列举模型的权限`
            : response.status === 404
              ? '接口返回 HTTP 404——该主机上没有这个路径，域名或地址路径可能填错'
              : `接口返回 HTTP ${response.status}`,
        }
      }
      let json: any = null
      try { json = JSON.parse(text) } catch {
        // 200 但给回一张网页：几乎都是撞上了网站首页/网关拦截页，地址根本不是 API
        return {
          error: /<html|<!doctype/i.test(text)
            ? '该地址返回的是网页而不是 JSON（多半是域名或路径填错，或请求被网关拦截）'
            : '返回的不是 JSON',
        }
      }
      return { list: pickModelIds(json), json }
    } catch (error) {
      return { error: networkReason(error) }
    } finally {
      clearTimeout(timer)
    }
  }

  /** 百炼 /api/v1/models 分页续拉（total 最多几百，封顶 6 页防失控） */
  const dashscopeAll = async (
    first: DiscoveredModel[],
    firstJson: any,
    url: string,
    headers: Record<string, string>,
  ): Promise<DiscoveredModel[]> => {
    let list = first
    const total = Number(firstJson?.output?.total || 0)
    for (let page = 2; page <= 6 && list.length < total; page++) {
      const next = await fetchList(url.replace(/page_no=\d+/, `page_no=${page}`), headers)
      if ('error' in next || !next.list.length) break
      const seen = new Set(list.map((m) => m.id))
      list = list.concat(next.list.filter((m) => !seen.has(m.id)))
    }
    return list
  }

  let lastError = '服务商没有返回模型列表'
  const tried: string[] = []
  for (const candidate of candidates) {
    tried.push(candidate.url)
    const got = await fetchList(candidate.url, candidate.headers)
    if ('error' in got) { lastError = got.error; continue }
    let list = got.list
    if (candidate.paged === 'dashscope' && list.length) {
      list = await dashscopeAll(list, got.json, candidate.url, candidate.headers)
    }
    if (!list.length) { lastError = '返回里没有可用的模型名'; continue }

    const f = applyModelFilter(list, candidate.filter, input.type)
    // 图片类型且只拿到 3D 生成模型：换下一个候选地址再试
    if (input.type === 'image' && !f.models.length && f.hiddenThreeD) {
      lastError = '只拿到 3D 生成模型（Seed3D），图片类型无法使用'
      continue
    }
    const level = input.type ? candidate.filter : 'none'
    return {
      endpoint: candidate.url,
      models: f.models,
      hiddenThreeD: f.hiddenThreeD,
      hiddenByType: f.hiddenByType,
      filteredByType: level === 'exact' || level === 'coarse',
      filterLevel: level,
      note: level === 'none'
        ? '该服务商没有按类型查询模型的接口，已列出全部模型，请按名字确认'
        : (candidate.note || (level === 'exact' ? '服务商接口按类型返回' : '服务商接口只区分到模态级')),
    }
  }
  // 地址填成了具体接口（带 /xxx 尾巴）时，直接告诉他该改回哪个根地址，
  // 比让他自己对着「HTTP 404」猜有用得多
  const versionRoot = versionRootOf(root)
  const hint = isDashscope
    ? '百炼可用的模型列表在 /api/v1/models 或 /compatible-mode/v1/models，也可以直接手填模型名'
    : versionRoot
      ? `模型列表要的是根地址，请把 API 地址改成 ${versionRoot}（不要带 /images/edits、/chat/completions 这类具体接口），或直接手填模型名`
      : '请确认填的是 OpenAI 兼容的根地址（到 /v1 为止），或直接手填模型名'
  throw new ApiError(
    502,
    `没能拿到模型列表：${lastError}。已尝试 ${tried.slice(0, 3).map((u) => u.split('?')[0]).join('、')}；${hint}`,
  )
}
