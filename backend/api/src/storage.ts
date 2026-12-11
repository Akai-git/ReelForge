import fs from 'node:fs'
import path from 'node:path'
import { config } from './config.js'
import { getSetting } from './db.js'
import { newId } from './ids.js'
import { currentUserId } from './tenant.js'
import { kindBase, kindBases, isStorageKind } from './storage-paths.js'
import { ApiError } from './response.js'
import { signFileUrl } from './crypto.js'

/** upload 目录白名单：只允许写到这几个已知目录，挡住路径穿越 */
type FileKind = keyof typeof config.dirs

/** 可安全 inline 预览的媒体扩展名（图片/视频/音频）；pdf 与未知类型一律下载 */
const INLINE_MEDIA_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico',
  'mp4', 'webm', 'mov', 'm4v', 'm4a', 'mp3', 'wav', 'ogg', 'opus',
])

/** 上传白名单：html/svg/js 等可执行内容一律拒收，避免同源 inline 造成存储型 XSS；zip 仅用于技能包下载，不参与 inline 预览 */
const ALLOWED_EXT = new Set([...INLINE_MEDIA_EXT, 'pdf', 'zip', 'json'])
/** 无扩展名或无法识别时落为 bin，静态服务会强制下载 */
const SAFE_EXT = /^[a-zA-Z0-9]{1,8}$/

/** 只有素材/成片目录能通过 /files 对外提供；sessions 等内部目录不暴露。 */
const SERVABLE_FILE_KINDS = new Set(['uploads', 'videos'])
/** 商品图只允许图片类型，数据库/JSON/HTML 等不能借商品 images 字段被签名。 */
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico'])
/** bin 是未知上传的强制下载兜底，仍然可以访问，但不能 inline。 */
const SERVABLE_EXT = new Set([...ALLOWED_EXT, 'bin'])

const ascii = (buf: Buffer, at: number, text: string): boolean =>
  buf.length >= at + text.length && buf.toString('ascii', at, at + text.length) === text

const bytes = (buf: Buffer, at: number, ...values: number[]): boolean =>
  values.every((value, i) => buf.length > at + i && buf[at + i] === value)

/** 文件头魔数：扩展名声称的类型必须和实际内容一致，防止把 html 改名成 png 绕过白名单 */
const MAGIC_CHECKS: Record<string, (buf: Buffer) => boolean> = {
  png: (b) => bytes(b, 0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
  jpg: (b) => bytes(b, 0, 0xff, 0xd8, 0xff),
  jpeg: (b) => bytes(b, 0, 0xff, 0xd8, 0xff),
  gif: (b) => ascii(b, 0, 'GIF8'),
  webp: (b) => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP'),
  bmp: (b) => ascii(b, 0, 'BM'),
  ico: (b) => bytes(b, 0, 0x00, 0x00, 0x01, 0x00),
  mp4: (b) => ascii(b, 4, 'ftyp'),
  m4v: (b) => ascii(b, 4, 'ftyp'),
  m4a: (b) => ascii(b, 4, 'ftyp'),
  mov: (b) => ascii(b, 4, 'ftyp') || ascii(b, 4, 'moov'),
  webm: (b) => bytes(b, 0, 0x1a, 0x45, 0xdf, 0xa3),
  mp3: (b) => ascii(b, 0, 'ID3') || bytes(b, 0, 0xff, 0xfb) || bytes(b, 0, 0xff, 0xf3) || bytes(b, 0, 0xff, 0xf2),
  wav: (b) => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE'),
  ogg: (b) => ascii(b, 0, 'OggS'),
  opus: (b) => ascii(b, 0, 'OggS') || ascii(b, 0, 'OpusHead'),
  pdf: (b) => ascii(b, 0, '%PDF'),
  // 拆解结果/配置类文件：只允许合法 JSON，避免把任意文本改名为 .json 后当下载内容。
  json: (b) => {
    try {
      const text = b.toString('utf8').trim()
      if (!text || text.length > 20 * 1024 * 1024) return false
      const value = JSON.parse(text)
      return value !== null && typeof value === 'object'
    } catch {
      return false
    }
  },
  // ZIP 本地文件头 / 空归档 / 分卷归档。剪映草稿导出与技能包下载都走 storeBuffer，
  // 缺这一项会让合法 ZIP 被误判为「文件内容与扩展名不匹配」而恒定 400。
  zip: (b) => bytes(b, 0, 0x50, 0x4b, 0x03, 0x04) || bytes(b, 0, 0x50, 0x4b, 0x05, 0x06) || bytes(b, 0, 0x50, 0x4b, 0x07, 0x08),
}

/**
 * 按文件头判定音频扩展名。
 *
 * TTS 各家的实际返回格式和请求里写的 format 常常不一致（百炼 qwen3-tts 不认 format，
 * 一律回 WAV），落盘时如果照请求写 .mp3，会被魔数校验拦成「文件内容与扩展名不匹配」。
 * 这里以字节为准，识别不出来才退回调用方给的后缀。
 */
export function audioExtOf(buffer: Buffer, fallback = 'mp3'): string {
  if (MAGIC_CHECKS.wav(buffer)) return 'wav'
  if (MAGIC_CHECKS.mp3(buffer)) return 'mp3'
  if (MAGIC_CHECKS.m4a(buffer)) return 'm4a'
  if (MAGIC_CHECKS.ogg(buffer)) return 'ogg'
  const ext = String(fallback || 'mp3').toLowerCase().replace(/^\./, '')
  return MAGIC_CHECKS[ext] ? ext : 'mp3'
}

/** 供静态服务 onSend hook 判定是否允许 inline 预览 */
export function isInlineMediaExt(ext: string): boolean {
  return INLINE_MEDIA_EXT.has(ext.toLowerCase().replace(/^\./, ''))
}

interface StoredFile {
  /** 相对路径，形如 uploads/abc.png；库里只存这个，不存绝对路径 */
  rel: string
  /** 对外 URL，形如 /files/{userId}/uploads/abc.png */
  url: string
  size: number
  ext: string
}

/**
 * 单文件写入上限。
 *
 * 与 multipart（server.ts）和 bodyLimit 共用同一个 MAX_UPLOAD_MB：
 * 过去这里写死 500MB、multipart 卡 100MB，用户在 100–500MB 之间会先被 multipart 拒掉，
 * 报错文案和「单文件上传上限」设置页数字对不上。
 */
function uploadLimitBytes(): number {
  return Math.max(1, Number(config.maxUploadMb) || 100) * 1024 * 1024
}

/** 服务端自己渲染出的成片不走上传通道，按视频上限放宽（2GB），别等渲染完才被判 413 */
export const MAX_VIDEO_STORE_SIZE = 2 * 1024 * 1024 * 1024

export function storeBuffer(kind: FileKind, buffer: Buffer, originalName: string, maxSize: number = uploadLimitBytes()): StoredFile {
  if (buffer.length > maxSize) {
    const limitMB = Math.round(maxSize / 1024 / 1024)
    throw new ApiError(413, `文件超过大小上限 ${limitMB}MB`)
  }
  const userId = currentUserId()
  const rawExt = path.extname(originalName || '').replace(/^\./, '').toLowerCase()
  let ext: string
  if (!rawExt || !SAFE_EXT.test(rawExt) || rawExt === 'bin') {
    // 无扩展名 / 非法字符 / 显式 bin：内容不可判定，落为 bin 并强制下载
    ext = 'bin'
  } else if (!ALLOWED_EXT.has(rawExt)) {
    throw new ApiError(400, '不支持的文件类型', 400)
  } else {
    // 白名单内仍要核对魔数，拒绝「HTML 改名成 png」这类伪装上传
    if (!MAGIC_CHECKS[rawExt]?.(buffer)) throw new ApiError(400, '文件内容与扩展名不匹配', 400)
    ext = rawExt
  }
  const rel = path.join(kind, `${newId()}.${ext}`)
  // 写到哪里由「设置 → 文件存储位置」决定；库里仍只存 uploads/x.mp4 这类相对路径
  const base = kindBase(userId, kind)
  const dest = path.join(base, path.basename(rel))
  fs.mkdirSync(base, { recursive: true })
  fs.writeFileSync(dest, buffer)
  return {
    rel: rel.replace(/\\/g, '/'),
    url: `/files/${userId}/${rel.replace(/\\/g, '/')}`,
    size: buffer.length,
    ext,
  }
}

/**
 * 解析存储路径：只允许当前用户读自己的文件。
 * 兼容三种传入：/files/{uid}/uploads/x、{uid}/uploads/x、uploads/x
 * mustExist = false 用于「即将写入的新文件」：只校验路径合法，不要求文件已存在。
 *
 * 目录可能被用户改到别的盘，因此读取时按 [配置目录, 默认目录] 依次查找：
 * 换目录之前的老文件仍能播，只是新文件落在新目录。
 */
function resolveStoredPath(rel: string, mustExist = true): string | null {
  const userId = currentUserId()
  // 统一剥离签名查询串：/files/.../x.mp4?s=exp.sig 的 s 参数不是文件名的一部分
  let normalized = rel.replace(/\\/g, '/').split('?')[0].split('#')[0].replace(/^\/+/, '')
  if (normalized.startsWith('files/')) normalized = normalized.slice('files/'.length)
  if (normalized.startsWith(`${userId}/`)) normalized = normalized.slice(userId.length + 1)
  const [kind, ...rest] = normalized.split('/')
  if (!isStorageKind(kind) || rest.length === 0) return null
  if (rest.some((part) => !part || part === '.' || part === '..')) return null
  const bases = mustExist ? kindBases(userId, kind) : [kindBase(userId, kind)]
  for (const base of bases) {
    const root = path.resolve(base)
    const target = path.resolve(root, ...rest)
    // 越界检查：target 必须真的落在该目录下（拦住 ../ 之类拼出来的路径）
    if (target !== root && !target.startsWith(root + path.sep)) continue
    if (!mustExist) return target
    if (fs.existsSync(target)) return target
  }
  return null
}

export function requireStoredPath(rel: string, options: { mustExist?: boolean } = {}): string {
  const mustExist = options.mustExist !== false
  const target = resolveStoredPath(rel, mustExist)
  if (!target) throw new ApiError(404, '文件不存在或无权访问')
  // 准备写入的路径：父目录可能刚被指到别的盘、还没建，顺手建好
  if (!mustExist) fs.mkdirSync(path.dirname(target), { recursive: true })
  return target
}

/** 把 /files/{uid}/x、{uid}/x、x 统一成去掉用户段的存储相对路径。 */
function normalizeStoredRel(raw: unknown): string {
  let rel = String(raw || '').replace(/\\/g, '/').split('?')[0].split('#')[0].replace(/^\/+/, '')
  if (rel.startsWith('files/')) rel = rel.slice('files/'.length)
  const parts = rel.split('/').filter(Boolean)
  // 兼容 /files/<uid>/uploads/x 和 <uid>/uploads/x 两种入参；不靠 uid 格式猜。
  if (parts.length > 1 && !SERVABLE_FILE_KINDS.has(parts[0]) && SERVABLE_FILE_KINDS.has(parts[1])) {
    parts.shift()
  }
  return parts.join('/')
}

/** 文件服务的纯路径校验：不依赖当前登录态，供 /files 路由复用。 */
export function isServableStoredRel(raw: string): boolean {
  const rel = normalizeStoredRel(raw)
  const [kind, ...rest] = rel.split('/')
  if (!SERVABLE_FILE_KINDS.has(kind) || rest.length === 0) return false
  if (rest.some((part) => !part || part === '.' || part === '..')) return false
  const ext = path.extname(rest[rest.length - 1]).replace(/^\./, '').toLowerCase()
  return SERVABLE_EXT.has(ext)
}

/** 商品图字段只允许图片扩展名，挡住「把 app.db 写成商品图再借签名下载」。 */
export function isStoredImageUrl(raw: string): boolean {
  const local = String(raw || '').split('?')[0].split('#')[0].replace(/^https?:\/\/[^/]+/i, '')
  const rel = normalizeStoredRel(local)
  const [kind, ...rest] = rel.split('/')
  if (kind !== 'uploads' || rest.length === 0) return false
  if (rest.some((part) => !part || part === '.' || part === '..')) return false
  const ext = path.extname(rest[rest.length - 1]).replace(/^\./, '').toLowerCase()
  return IMAGE_EXT.has(ext)
}

/** 删文件；返回是否真的删掉了（文件本来就不在时返回 false，调用方可据此计数） */
export function removeStored(rel: string): boolean {
  const target = resolveStoredPath(rel)
  if (!target) return false
  fs.unlinkSync(target)
  return true
}

/**
 * 把库里存的 /files 链接重新签一次名。
 * 签名里带 exp（默认 24h），而商品图、素材这些是长期数据：直接存签名链接，
 * 第二天就全变「无效的文件链接」。所以出参前统一过一遍，顺便兼容早年存的
 * 无签名 /files 地址。
 */
export function resignStoredUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return ''
  // 存量链接有三种写法：旧的绝对地址（域名/IP 可能已变）、相对 /files/...、裸存储路径
  const local = raw.split('?')[0].split('#')[0].replace(/^https?:\/\/[^/]+/i, '')
  const match = local.match(/^\/?files\/([^/]+)\/(.+)$/)
  if (!match) return raw
  let userId: string
  try {
    userId = currentUserId()
  } catch {
    return raw
  }
  if (match[1] !== userId) return raw
  try {
    return publicUrl(match[2])
  } catch {
    // 商品/素材字段里可能有旧数据或非媒体文件，不能让一条脏数据把整个列表接口打 500。
    return raw
  }
}

/**
 * 文件链接有效期：租户「设置 → 数据管理 → 视频链接有效期」优先，缺省 24 小时。
 * 只在签名时读一次，改了立即对「新签发」的链接生效（库里存的是相对路径，每次出参重签）。
 */
export function fileUrlTtlSeconds(): number {
  let hours = 24
  try {
    const app = getSetting<Record<string, any>>('app', {})
    const n = Number(app?.fileUrlTtlHours)
    if (Number.isFinite(n) && n > 0) hours = Math.min(720, Math.max(1, Math.round(n)))
  } catch {
    // 没有租户上下文（启动迁移、控制台脚本）时用默认值
  }
  return hours * 3600
}

/** 把 /files/{uid}/x、{uid}/x、x 统一成签名载荷 {uid}/x；非法类型直接拒绝。 */
function filePayload(rel: string): string {
  const route = normalizeStoredRel(rel)
  if (!isServableStoredRel(route)) throw new ApiError(400, '不允许的文件路径')
  return `${currentUserId()}/${route}`
}

export function publicUrl(rel: string): string {
  if (!rel) return ''
  if (/^https?:\/\//i.test(rel)) return rel
  const payload = filePayload(rel)
  const signed = `/files/${payload}?s=${signFileUrl(payload, fileUrlTtlSeconds())}`
  // 默认相对地址：不带域名/IP/端口，浏览器按当前站点同源请求，
  // nginx（生产）与 vite（开发）都会把 /files/ 转发给 API。
  // 这样换域名、换端口、加反向代理都不用改库里已存的链接，也便于转发给别人。
  if (config.fileUrlMode !== 'absolute') return signed
  return `${config.publicBaseUrl}${signed}`
}

/**
 * 绝对地址：只给「上游模型 / 第三方要自己来取文件」的场景用
 * （图生视频的参考图、飞书等外部系统）。页面播放、下载一律走 publicUrl 的相对地址。
 */
export function absoluteUrl(raw: string): string {
  if (!raw) return ''
  if (/^https?:\/\//i.test(raw)) return raw
  const payload = filePayload(raw)
  return `${config.publicBaseUrl}/files/${payload}?s=${signFileUrl(payload, fileUrlTtlSeconds())}`
}
