import { config } from './config.js'

const SESSION_COOKIE = 'auth_token'

/** 从 Cookie 请求头里取会话 token；不对值做签名校验（token 本身是高熵随机串） */
function tokenFromCookie(header: string | undefined): string {
  if (!header) return ''
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    const name = part.slice(0, idx).trim()
    if (name !== SESSION_COOKIE) continue
    try {
      return decodeURIComponent(part.slice(idx + 1).trim())
    } catch {
      return ''
    }
  }
  return ''
}

function bearer(header: string | undefined): string {
  const match = String(header || '').match(/^Bearer\s+(.+)$/i)
  return match ? match[1].trim() : ''
}

/**
 * 从 WebSocket 子协议头读取令牌：支持 `bearer.<token>` 或裸 token。
 * 用子协议而非 ?token= 查询串，避免令牌进入反向代理 access log / 浏览器历史。
 * 浏览器客户端走 httpOnly Cookie，无需子协议；非浏览器客户端可用 Authorization 头或子协议。
 */
export function tokenFromProtocol(protocolHeader: string | string[] | undefined): string {
  const raw = Array.isArray(protocolHeader) ? protocolHeader[0] : protocolHeader
  if (!raw) return ''
  for (const part of String(raw).split(',')) {
    const value = part.trim()
    if (!value) continue
    if (value.toLowerCase().startsWith('bearer.')) return value.slice('bearer.'.length).trim()
    if (/^[A-Za-z0-9_-]{20,}$/.test(value)) return value
  }
  return ''
}

/** 统一解析：Cookie 优先，其次 Authorization Bearer（不再接受 ?token= 查询串，防令牌泄露到日志/历史） */
export function resolveToken(headers: {
  cookie?: string | string[] | undefined
  authorization?: string | string[] | undefined
}): string {
  const cookieHeader = Array.isArray(headers.cookie) ? headers.cookie[0] : headers.cookie
  const authHeader = Array.isArray(headers.authorization) ? headers.authorization[0] : headers.authorization
  return tokenFromCookie(cookieHeader) || bearer(authHeader)
}

/** 序列化 Set-Cookie；生产 HTTPS 时自动带 Secure，跨域部署用 COOKIE_SAME_SITE=none */
export function sessionCookie(token: string, maxAgeSeconds: number): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${config.auth.cookieSameSite}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ]
  if (config.auth.cookieSecure) parts.push('Secure')
  return parts.join('; ')
}

/** 退出登录时让浏览器立刻丢弃 Cookie */
export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=${config.auth.cookieSameSite}; Max-Age=0${
    config.auth.cookieSecure ? '; Secure' : ''
  }`
}
