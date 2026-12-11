import net from 'node:net'
import dns from 'node:dns/promises'
import { ApiError } from './response.js'
import { runtime } from './platform-config.js'

/**
 * 出站请求安全校验。
 * 凡是由用户配置驱动的模型接口 / 第三方 OAuth 接口，在真正 fetch 之前都必须过这里，
 * 防止 SSRF 打到环回地址、内网、链路本地或云元数据服务。
 *
 * 注意：本校验针对字面量 IP 与主机名形态；Node 的同步 API 无法做 DNS 预解析，
 * 因此域名解析结果变更（DNS rebinding）需在部署层用网络策略兜底。
 */
const badUrl = (): ApiError => new ApiError(400, '接口地址不合法')

/** new URL 会把 0x7f000001 / 2130706433 等写法归一化为点分十进制，这里再统一校验 */
function blockedIpv4(ip: string, allowPrivate: boolean, allowLoopback = false): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true
  const [a, b] = parts
  // 永远拒绝：未指定地址、链路本地（含云元数据 169.254.169.254）
  if (a === 0) return true
  if (a === 169 && b === 254) return true
  // 环回默认拒绝；只有「本机自带服务」（如本地 TTS/ASR）的场景才显式放行
  if (a === 127) return !allowLoopback
  if (allowPrivate) return false
  // 默认拒绝全部私网段
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

function blockedIpv6(ip: string, allowPrivate: boolean, allowLoopback = false): boolean {
  const addr = ip.toLowerCase().split('%')[0]
  if (addr === '::' || /^0(:0){7}$/.test(addr)) return true
  if (addr === '::1') return !allowLoopback
  if (/^fe[89ab]/.test(addr)) return true // fe80::/10 链路本地，永远拒绝
  if (!allowPrivate && /^f[cd]/.test(addr)) return true // fc00::/7 唯一本地地址
  // IPv4-mapped 形式：::ffff:127.0.0.1 / ::ffff:7f00:1
  const dotted = addr.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (dotted) return blockedIpv4(dotted[1], false, allowLoopback)
  const hex = addr.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (hex) {
    const hi = parseInt(hex[1], 16)
    const lo = parseInt(hex[2], 16)
    return blockedIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`, false, allowLoopback)
  }
  return false
}

/**
 * 校验一个将用于出站请求的 URL。
 * 默认仅允许 http/https 的标准端口（80/443）与公网主机；
 * allowPrivate 只放宽端口与其他私网段；
 * allowLoopback 额外放行 127.0.0.1 / ::1，仅供「本机自带服务」（本地 TTS/ASR）使用。
 * 云元数据 169.254.169.254 在任何模式下都拒绝。
 */
export function assertSafeOutboundUrl(raw: string, opts?: { allowPrivate?: boolean; allowLoopback?: boolean }): void {
  if (typeof raw !== 'string' || !raw.trim()) throw badUrl()
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw badUrl()
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw badUrl()
  // userinfo 会混淆 host 判定（http://public@127.0.0.1/），一律拒绝
  if (url.username || url.password) throw badUrl()

  const host = url.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  if (!host) throw badUrl()
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.localdomain') {
    if (!opts?.allowLoopback) throw badUrl()
  }

  const version = net.isIP(host)
  if (version === 4 && blockedIpv4(host, !!opts?.allowPrivate, !!opts?.allowLoopback)) throw badUrl()
  if (version === 6 && blockedIpv6(host, !!opts?.allowPrivate, !!opts?.allowLoopback)) throw badUrl()

  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw badUrl()
  if (!opts?.allowPrivate && !opts?.allowLoopback && port !== 80 && port !== 443) throw badUrl()
}

/**
 * DNS 解析后校验：assertSafeOutboundUrl 只校验字面量 IP，
 * 像 127.0.0.1.nip.io、sslip.io 这类域名静态解析到私网即可绕过。
 * 这里对主机名做 A/AAAA 解析，逐一过同一套黑名单。
 *
 * 注意：这是「解析时校验」，无法根治 DNS rebinding（校验后被换成私网 IP），
 * 后者需要固定 IP 的连接层方案或部署层出口防火墙兜底。
 */
async function assertResolvedDnsSafe(raw: string, opts?: { allowPrivate?: boolean; allowLoopback?: boolean }): Promise<void> {
  let host: string
  try {
    host = new URL(raw).hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  } catch {
    throw badUrl()
  }
  if (!host || net.isIP(host)) return // 字面量 IP 已由 assertSafeOutboundUrl 校验
  // 这些是字面量 hosts，已在 assertSafeOutboundUrl 按 allowLoopback 处理
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.localdomain') return

  let addresses: Array<{ address: string; family: number }>
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true })
  } catch {
    // 解析失败：让后续 fetch 自行抛出网络错误（这里不误判为 SSRF）
    return
  }
  if (!addresses.length) return
  for (const { address } of addresses) {
    const version = net.isIP(address)
    if (version === 4 && blockedIpv4(address, !!opts?.allowPrivate, !!opts?.allowLoopback)) throw badUrl()
    if (version === 6 && blockedIpv6(address, !!opts?.allowPrivate, !!opts?.allowLoopback)) throw badUrl()
  }
}

/**
 * 模型接口出站策略（adapters.modelOut 与 assertStoredModelUrl 共用同一份判定）。
 *
 * 两个开关互相独立：
 * - modelAllowPrivateEndpoint：只放行私网段与非标端口（公网模型网关用非 80/443 端口的场景），
 *   不打开 127.0.0.1；
 * - modelAllowLocalEndpoint：最高权限，额外放行本机环回地址，且兼容旧行为隐含放行私网。
 * 云元数据 169.254.169.254 在 blockedIpv4 里无条件拒绝，任何开关都无法放行。
 */
export function modelOutPolicy(): { allowPrivate: boolean; allowLoopback: boolean } {
  const allowLoopback = runtime.modelAllowLocalEndpoint
  const allowPrivate = runtime.modelAllowPrivateEndpoint || allowLoopback
  return { allowPrivate, allowLoopback }
}

/**
 * 模型接口地址校验。
 *
 * 多租户场景下 apiUrl 由租户自己填，默认**不允许**内网/环回地址——否则任一租户都能让
 * 服务端去打 127.0.0.1 或云元数据地址（169.254.169.254），等于把 SSRF 送出去。
 * 自建本地推理（Ollama / vLLM / Voxtral）需要显式设 MODEL_ALLOW_LOCAL_ENDPOINT=1。
 */
export function assertStoredModelUrl(url: string): void {
  const value = String(url || '').trim()
  if (!value) return
  assertSafeOutboundUrl(value, modelOutPolicy())
}

/** 相对路径白名单：允许路径段与查询串，禁止协议相对 / 路径穿越 / 控制字符 */
const RELATIVE_PATH = /^[A-Za-z0-9._~/{}-]+(?:\?[A-Za-z0-9._~/{}=&%-]*)?$/

/**
 * 拼接接口地址。绝对 URL 必须过 assertSafeOutboundUrl；
 * 相对 path 走严格白名单，且拼接后的最终地址同样要校验，
 * 堵住「二次 SSRF」（params.chatPath 被改成绝对内网 URL）。
 */
export function safeJoinUrl(
  base: string,
  p: string,
  opts?: { allowPrivate?: boolean; allowLoopback?: boolean },
): string {
  const path = String(p || '')
  if (/^https?:\/\//i.test(path)) {
    assertSafeOutboundUrl(path, opts)
    return path
  }
  if (!RELATIVE_PATH.test(path) || path.startsWith('//') || path.split('/').includes('..')) throw badUrl()
  const joined = `${String(base || '').replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
  assertSafeOutboundUrl(joined, opts)
  return joined
}

/**
 * 带逐级校验的出站 fetch：fetch 默认跟随重定向，重定向目标不再过 assertSafeOutboundUrl，
 * 攻击者可用 302 跳到 169.254.169.254/127.0.0.1 绕过字面量校验。这里手动跟随并逐跳校验。
 */
export async function safeFetch(url: string, init: RequestInit = {}, maxRedirects = 5): Promise<Response> {
  // allowPrivate：运维 .env 配置的可信出站地址（如本地内网接口）
  // allowLoopback：本机自带服务（本地 TTS/ASR），仅模型适配器使用
  const allowPrivate = (init as any).allowPrivate === true
  const allowLoopback = (init as any).allowLoopback === true
  let current = String(url || '')
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    assertSafeOutboundUrl(current, { allowPrivate, allowLoopback })
    // DNS 解析后二次校验：拦截 127.0.0.1.nip.io / sslip.io 等静态解析到内网的域名
    await assertResolvedDnsSafe(current, { allowPrivate, allowLoopback })
    const res = await fetch(current, { ...init, redirect: 'manual' })
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = String(res.headers.get('location') || '')
      if (!location) throw new ApiError(502, '上游接口重定向缺少 Location')
      current = new URL(location, current).href // 相对跳转同样基于已校验地址拼接
      continue
    }
    return res
  }
  throw new ApiError(502, '上游接口重定向次数过多')
}
