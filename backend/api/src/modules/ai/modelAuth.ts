import crypto from 'node:crypto'
import { ApiError } from '../../response.js'
import { safeFetch } from '../../security.js'

export type AuthMode = 'bearer' | 'tc3' | 'kling' | 'baidu' | 'xfyun'

/** 拼在 apiKey 里的多段凭证：允许 `:` 或 `|` 分隔，顺序由 authMode 决定 */
export function credentialParts(apiKey: string): string[] {
  return String(apiKey || '')
    .split(/[:|]/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function hostOf(apiUrl: string): string {
  try {
    return new URL(apiUrl).host.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * 判定鉴权方式：显式 params.authMode 优先，其次按主机名推断。
 * 百度要区分能力——千帆 v2 的 chat 是 Bearer，语音（vop/tsn）才是 OAuth。
 */
export function authModeOf(
  model: { provider?: string; apiUrl: string; params?: Record<string, unknown> },
  type?: string,
): AuthMode {
  const explicit = String(model.params?.authMode || '')
  if (explicit === 'bearer' || explicit === 'tc3' || explicit === 'kling' || explicit === 'baidu' || explicit === 'xfyun') {
    return explicit
  }
  const host = hostOf(model.apiUrl)
  if (/klingai\.com$/i.test(host)) return 'kling'
  if (/xfyun\.cn$/i.test(host)) return 'xfyun'
  if (/hunyuan\.tencentcloudapi\.com$/i.test(host)) return 'tc3'
  if (/baidu(bce)?\.com$/i.test(host)) {
    return type === 'tts' || type === 'asr' ? 'baidu' : 'bearer'
  }
  return 'bearer'
}

/** 每种鉴权方式要求的凭证格式：报错与前端提示共用一份文案 */
export const AUTH_CREDENTIAL_HINT: Record<AuthMode, { label: string; example: string }> = {
  bearer: { label: 'API Key', example: 'sk-...' },
  tc3: { label: 'SecretId:SecretKey', example: 'AKIDxxx:xxxxxxxx（腾讯云访问密钥，可选第 3 段填临时 Token）' },
  kling: { label: 'AccessKey:SecretKey', example: '可灵开放平台 AK:SK，后端签 JWT' },
  baidu: { label: 'API Key:Secret Key', example: '百度语音应用 API Key:Secret Key（后端换 access_token）' },
  xfyun: { label: 'APPID:APIKey:APISecret', example: '讯飞控制台应用的三段凭证，顺序不能错' },
}

export function credentialError(mode: AuthMode, got: number): ApiError {
  const hint = AUTH_CREDENTIAL_HINT[mode]
  return new ApiError(
    400,
    `该模型使用${mode === 'bearer' ? ' API Key' : '签名鉴权'}，凭证格式应为「${hint.label}」，当前解析出 ${got} 段。`
    + `请到「设置 → 模型配置」按 ${hint.example} 重新填写`,
  )
}

/* ---------------- 可灵：AK/SK 签 JWT（HS256） ---------------- */

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * 可灵要求每次请求带一枚短效 JWT：
 * header {alg:HS256,typ:JWT}，payload {iss: AccessKey, exp, nbf}，用 SecretKey 做 HS256 签名。
 * 官方有效期 30 分钟，这里取 25 分钟避免边界。
 */
export function klingJwt(accessKey: string, secretKey: string): string {
  const now = Math.floor(Date.now() / 1000)
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payload = base64url(JSON.stringify({ iss: accessKey, exp: now + 1500, nbf: now - 5 }))
  const signature = base64url(
    crypto.createHmac('sha256', secretKey).update(`${header}.${payload}`).digest(),
  )
  return `${header}.${payload}.${signature}`
}

export function klingCredentials(apiKey: string): { accessKey: string; secretKey: string } {
  const parts = credentialParts(apiKey)
  if (parts.length < 2) throw credentialError('kling', parts.length)
  return { accessKey: parts[0], secretKey: parts[1] }
}

/* ---------------- 腾讯云 API 3.0：TC3-HMAC-SHA256 ---------------- */

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex')
}

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest()
}

/**
 * 腾讯云 API 3.0 签名。
 * 签名串 = 请求方法 + 规范 URI + 规范查询串 + 规范头 + 签名头 + 哈希后的请求体，
 * 再按 `TC3+SecretKey → date → service → tc3_request` 逐层派生密钥后 HMAC。
 */
export function tc3Headers(input: {
  secretId: string
  secretKey: string
  token?: string
  host: string
  service: string
  action: string
  version: string
  region: string
  payload: string
}): Record<string, string> {
  const timestamp = Math.floor(Date.now() / 1000)
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
  const contentType = 'application/json; charset=utf-8'
  const canonicalHeaders = `content-type:${contentType}\nhost:${input.host}\nx-tc-action:${input.action.toLowerCase()}\n`
  const signedHeaders = 'content-type;host;x-tc-action'
  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    sha256Hex(input.payload),
  ].join('\n')
  const scope = `${date}/${input.service}/tc3_request`
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), scope, sha256Hex(canonicalRequest)].join('\n')
  const secretDate = hmac(`TC3${input.secretKey}`, date)
  const secretService = hmac(secretDate, input.service)
  const secretSigning = hmac(secretService, 'tc3_request')
  const signature = crypto.createHmac('sha256', secretSigning).update(stringToSign).digest('hex')
  const headers: Record<string, string> = {
    Authorization: `TC3-HMAC-SHA256 Credential=${input.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'Content-Type': contentType,
    Host: input.host,
    'X-TC-Action': input.action,
    'X-TC-Timestamp': String(timestamp),
    'X-TC-Version': input.version,
    'X-TC-Region': input.region,
  }
  if (input.token) headers['X-TC-Token'] = input.token
  return headers
}

export function tc3Credentials(apiKey: string): { secretId: string; secretKey: string; token?: string } {
  const parts = credentialParts(apiKey)
  if (parts.length < 2) throw credentialError('tc3', parts.length)
  return { secretId: parts[0], secretKey: parts[1], ...(parts[2] ? { token: parts[2] } : {}) }
}

/* ---------------- 讯飞：host date request-line 的 HMAC 签名 ---------------- */

/**
 * 讯飞 WebAPI 的签名不走请求头，而是把三段参数拼到 URL 上：
 * authorization = base64(`api_key="..",algorithm="hmac-sha256",headers="host date request-line",signature=".."`)
 * 其中 signature = base64(hmac-sha256(`host: $host\ndate: $date\nGET /path HTTP/1.1`, APISecret))。
 * date 必须是 RFC1123 的 GMT 时间，服务端允许 ±300 秒偏差。
 */
export function xfyunSignedUrl(
  baseUrl: string,
  apiKey: string,
  apiSecret: string,
  date = new Date().toUTCString(),
): string {
  const url = new URL(baseUrl)
  const requestLine = `GET ${url.pathname}${url.search} HTTP/1.1`
  const origin = `host: ${url.host}\ndate: ${date}\n${requestLine}`
  const signature = crypto.createHmac('sha256', apiSecret).update(origin).digest('base64')
  const authorizationOrigin = `api_key="${apiKey}",algorithm="hmac-sha256",headers="host date request-line",signature="${signature}"`
  url.searchParams.set('host', url.host)
  url.searchParams.set('date', date)
  url.searchParams.set('authorization', Buffer.from(authorizationOrigin).toString('base64'))
  return url.toString()
}

export function xfyunCredentials(apiKey: string): { appId: string; apiKey: string; apiSecret: string } {
  const parts = credentialParts(apiKey)
  if (parts.length < 3) throw credentialError('xfyun', parts.length)
  return { appId: parts[0], apiKey: parts[1], apiSecret: parts[2] }
}

/* ---------------- 百度语音：OAuth 换 access_token ---------------- */

interface BaiduTokenEntry {
  token: string
  expiresAt: number
}

const baiduTokenCache = new Map<string, BaiduTokenEntry>()

/**
 * 百度语音的 access_token 有效期 30 天，但有效期从签发算起，
 * 每次调用都换新会拖慢合成/识别；按 client_id 缓存到过期前 5 分钟。
 */
export async function baiduAccessToken(apiKey: string, secretKey: string): Promise<string> {
  const cached = baiduTokenCache.get(apiKey)
  if (cached && cached.expiresAt > Date.now()) return cached.token
  const url = new URL('https://aip.baidubce.com/oauth/2.0/token')
  url.searchParams.set('grant_type', 'client_credentials')
  url.searchParams.set('client_id', apiKey)
  url.searchParams.set('client_secret', secretKey)
  const response = await safeFetch(url.toString(), { method: 'POST', headers: { Accept: 'application/json' } }, 2)
  const text = await response.text()
  let data: any = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new ApiError(502, `百度鉴权返回的不是 JSON（HTTP ${response.status}）`)
  }
  const token = String(data?.access_token || '')
  if (!response.ok || !token) {
    const detail = String(data?.error_description || data?.error || text.slice(0, 160))
    throw new ApiError(502, `百度语音鉴权失败（HTTP ${response.status}）：${detail}。请检查 API Key / Secret Key 是否同一应用`)
  }
  const expiresIn = Number(data?.expires_in) || 2592000
  baiduTokenCache.set(apiKey, { token, expiresAt: Date.now() + Math.max(60, expiresIn - 300) * 1000 })
  return token
}

/** 新版 bce-v3 API Key 可直接当 Bearer 用，不必换 token */
export function isBaiduApiKey(apiKey: string): boolean {
  return /^bce-v3\//i.test(String(apiKey || '').trim())
}
