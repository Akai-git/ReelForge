
import { storeBuffer } from '../../storage.js'
import { safeFetch } from '../../security.js'

/** 带货选品平台：只有 1688 / 快分销（快手） / 精选联盟（抖音），其他归 other */
export type ProductPlatform = '1688' | 'kuaishou' | 'douyin' | 'other'

export interface ScrapedProduct {
  name: string
  price: number
  originalPrice: number
  category: string
  /** 已转存到本地的图片地址（取不到时才回落到原始外链） */
  images: string[]
}

/** 平台识别：只认域名，认不出就是 other */
export function detectProductPlatform(rawUrl: string): ProductPlatform {
  let host = ''
  try {
    host = new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return 'other'
  }
  if (host.endsWith('1688.com') || host === '1688.com') return '1688'
  if (/(^|\.)(kuaishou\.com|kwaixiaodian\.com|kuaishou\.cn)$/.test(host)) return 'kuaishou'
  if (/(^|\.)(douyin\.com|jinritemai\.com|haohuo\.jinritemai\.com|buyin\.jinritemai\.com)$/.test(host)) return 'douyin'
  return 'other'
}

/** 各平台页面里的噪声词，标题末尾经常带，去掉更好读 */
const TITLE_NOISE = /[\s\-_|—–]*(淘宝网|天猫|tmall|1688\.com|阿里巴巴|阿里|京东|京东商城|jd\.com|拼多多|抖音商城|抖音电商|抖音|苏宁易购|官方旗舰店)$/i

const IMAGE_NOISE = /logo|icon|avatar|sprite|blank|loading|placeholder|qrcode|erweima|share|favicon|\.svg/i

/** 图片地址是否像个商品图：有扩展名、不是纯占位路径 */
function looksLikeImage(src: string): boolean {
  if (IMAGE_NOISE.test(src)) return false
  const path = src.split('?')[0]
  // 京东的反爬占位图长这样：https://jcm.jd.com/pre
  if (/\/pre$/i.test(path)) return false
  const last = path.slice(path.lastIndexOf('/') + 1)
  return /\.[a-z0-9]{2,5}$/i.test(last)
}


/** HTML 实体还原：标题里 &amp; &#39; 很常见，不还原会存进库里 */
function decodeEntities(input: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    middot: '·', hellip: '…', mdash: '—', ndash: '–', times: '×',
  }
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (whole, name) => named[String(name).toLowerCase()] ?? whole)
}

function cleanText(value: string, maxLength = 160): string {
  return decodeEntities(String(value || ''))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
}

/** 取 meta 的 content，name/property 两种写法都认 */
function metaContent(html: string, keys: string[]): string {
  for (const key of keys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const patterns = [
      new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]*content=["']([^"']*)["']`, 'i'),
      new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${escaped}["']`, 'i'),
    ]
    for (const re of patterns) {
      const found = html.match(re)?.[1]
      if (found && cleanText(found)) return cleanText(found)
    }
  }
  return ''
}

/** JSON-LD：详情页里最干净的结构化数据，优先于正则 */
function jsonLdBlocks(html: string): any[] {
  const out: any[] = []
  for (const match of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(match[1].trim().replace(/^\/\*[\s\S]*?\*\/$/, ''))
      if (Array.isArray(parsed)) out.push(...parsed)
      else if (parsed && typeof parsed === 'object') out.push(parsed)
    } catch {
      // 页面里的 ld+json 经常带尾逗号或注释，解不出就跳过，别影响主流程
    }
  }
  return out
}

function productNode(blocks: any[]): any {
  const flat: any[] = []
  for (const block of blocks) {
    flat.push(block)
    if (Array.isArray(block?.['@graph'])) flat.push(...block['@graph'])
  }
  return flat.find((n) => {
    const type = String(n?.['@type'] || '').toLowerCase()
    return type.includes('product')
  }) || null
}

function toPrice(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  const text = String(value ?? '').replace(/[^\d.]/g, '')
  if (!text) return 0
  const n = Number.parseFloat(text)
  return Number.isFinite(n) ? n : 0
}

/** 价格合法区间：0.01 ~ 千万，超出基本是抓到了别的数字（如月销、库存） */
function sanePrice(value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value > 10_000_000) return 0
  return Math.round(value * 100) / 100
}

const PRICE_KEYS = [
  'salePrice', 'sale_price', 'discountPrice', 'currentPrice', 'current_price',
  'promotionPrice', 'promoPrice', 'priceText', 'price', 'lowPrice', 'minPrice',
]
const ORIGIN_KEYS = ['originalPrice', 'original_price', 'linePrice', 'line_price', 'reservePrice', 'oldPrice', 'marketPrice']

function priceFromHtml(html: string, keys: string[]): number {
  for (const key of keys) {
    const re = new RegExp(`["']${key}["']\\s*:\\s*["']?([0-9]+(?:\\.[0-9]{1,2})?)`, 'i')
    const found = sanePrice(Number(html.match(re)?.[1] || 0))
    if (found) return found
  }
  return 0
}

function imagesFromHtml(html: string, pageUrl: URL): string[] {
  const raw: string[] = []
  const push = (value?: string) => {
    if (!value) return
    let src = decodeEntities(value.trim())
    if (!src || src.startsWith('data:')) return
    if (src.startsWith('//')) src = `${pageUrl.protocol}${src}`
    else if (/^https?:\/\//i.test(src)) { /* 原样保留 */ }
    else {
      try {
        src = new URL(src, pageUrl.origin).href
      } catch {
        return
      }
    }
    if (!/^https?:\/\//i.test(src)) return
    if (!looksLikeImage(src)) return
    raw.push(src)
  }

  // og:image 最可靠；1688/淘宝的列表图常走懒加载，data-src 才是真地址
  for (const match of html.matchAll(/<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url|:url)?|twitter:image)["'][^>]*content=["']([^"']+)["']/gi)) {
    push(match[1])
  }
  for (const match of html.matchAll(/<img[^>]+(?:src|data-src|data-lazy-src|data-original|data-ks-lazyload)=["']([^"']+)["']/gi)) {
    push(match[1])
  }
  // srcset 取第一个地址
  for (const match of html.matchAll(/<img[^>]+srcset=["']([^"'\s,]+)/gi)) {
    push(match[1])
  }
  // 页面内 JS 变量里的主图数组（1688 的 imageList、京东的 imageUrl）
  for (const match of html.matchAll(/["'](?:imageList|images|imageUrls|mainImages)["']\s*:\s*\[([^\]]{0,2000})\]/gi)) {
    for (const item of match[1].matchAll(/["'](https?:\/\/[^"']+)["']/g)) push(item[1])
  }

  const seen = new Set<string>()
  const out: string[] = []
  for (const src of raw) {
    const key = src.replace(/_[0-9]+x[0-9]+\.(jpg|jpeg|png|webp)/i, '.$1').split('?')[0]
    if (seen.has(key)) continue
    seen.add(key)
    out.push(src)
    if (out.length >= 6) break
  }
  return out
}

/**
 * 从 HTML 里提取商品信息。全部是确定性规则，没有任何网络/模型调用。
 * 提取不到就返回空字符串/0，由调用方决定怎么提示，绝不编造。
 */
export function extractProductFromHtml(html: string, pageUrl: URL): ScrapedProduct {
  const blocks = jsonLdBlocks(html)
  const node = productNode(blocks)

  // ---- 名称 ----
  let name = ''
  if (node?.name) name = cleanText(node.name, 200)
  if (!name) name = metaContent(html, ['og:title', 'twitter:title'])
  if (!name) name = cleanText(html.match(/<h1[^>]*>([\s\S]{1,200}?)<\/h1>/i)?.[1] || '', 200)
  if (!name) name = cleanText(html.match(/<title[^>]*>([\s\S]{1,300}?)<\/title>/i)?.[1] || '', 200)
  name = name.replace(TITLE_NOISE, '').trim()

  // ---- 价格 ----
  let price = 0
  let originalPrice = 0
  const offers = node?.offers
  if (offers) {
    const offer = Array.isArray(offers) ? offers[0] : offers
    price = sanePrice(toPrice(offer?.price ?? offer?.lowPrice))
    originalPrice = sanePrice(toPrice(offer?.highPrice))
  }
  if (!price) price = sanePrice(toPrice(metaContent(html, ['product:price:amount', 'og:price:amount'])))
  if (!price) price = priceFromHtml(html, PRICE_KEYS)
  if (!originalPrice) originalPrice = priceFromHtml(html, ORIGIN_KEYS)
  // 原价低于现价说明抓错了字段，宁可不显示
  if (originalPrice && originalPrice <= price) originalPrice = 0

  // ---- 分类 ----
  let category = ''
  const rawCategory = node?.category
  if (typeof rawCategory === 'string') category = cleanText(rawCategory, 40)
  if (!category) {
    const crumb = blocks.find((b) => String(b?.['@type'] || '').toLowerCase().includes('breadcrumblist'))
    const names = (crumb?.itemListElement || [])
      .map((el: any) => (typeof el?.item === 'string' ? el.item : el?.item?.name || el?.name))
      .filter(Boolean)
    // 面包屑最后一项通常就是商品本身，取倒数第二项当类目
    const candidate = names.length >= 2 ? names[names.length - 2] : names[0]
    if (candidate) category = cleanText(String(candidate), 40)
  }
  if (!category) {
    const keywords = metaContent(html, ['keywords'])
    const first = keywords.split(/[,，;；|]/)[0]?.trim()
    // 关键词常是一串同类词，不像分类就别硬塞
    if (first && first.length <= 12) category = cleanText(first, 40)
  }

  // ---- 图片 ----
  const images = imagesFromHtml(html, pageUrl)
  if (!images.length && node?.image) {
    const list = Array.isArray(node.image) ? node.image : [node.image]
    for (const item of list) {
      const src = typeof item === 'string' ? item : item?.url
      if (typeof src === 'string' && /^https?:\/\//i.test(src)) images.push(src)
    }
  }

  return { name, price, originalPrice, category, images }
}

/**
 * 把外部图片转存到本地。
 *
 * 为什么必须转：1688/淘宝/京东的图床都做防盗链，浏览器里带 Referer 才给图，
 * 直接存外链大概率是一排碎图。转存后是本站地址，预览和生图都稳定。
 * 单张失败不报错——只是少一张图，不该让整个「拉取」失败。
 */
export async function mirrorImages(
  images: string[],
  referer: string,
  limit = 3,
  maxBytes = 5 * 1024 * 1024,
): Promise<string[]> {
  const picked = images.slice(0, limit)
  // Promise.all 的返回数组保持入参顺序，不能再用“完成顺序”去映射原数组。
  const out = await Promise.all(picked.map((src) => mirrorOne(src, referer, maxBytes)))
  // 下载失败时保留原图地址，主图仍然是 picks[0]。
  return out.map((value, index) => value || picked[index])
}

async function mirrorOne(src: string, referer: string, maxBytes: number): Promise<string> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    let res: Response
    try {
      res = await safeFetch(src, {
        method: 'GET',
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: referer },
      } as any)
    } finally {
      clearTimeout(timer)
    }
    if (!res.ok) return ''
    if (Number(res.headers.get('content-length') || 0) > maxBytes) return ''
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > maxBytes) return ''
    const ext = buf[0] === 0x89 && buf[1] === 0x50 ? 'png'
      : buf[0] === 0xff && buf[1] === 0xd8 ? 'jpg'
        : buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' ? 'webp'
          : ''
    if (!ext) return ''
    return storeBuffer('uploads', buf, `product.${ext}`).url
  } catch {
    return ''
  }
}

/**
 * 判断抓到的到底是不是一个商品页。
 *
 * 必须做这一步：京东/淘宝的详情页在无登录态、或命中反爬时，会 200 返回首页，
 * 于是能"成功"提取出一个漂亮的标题（「京东(JD.COM)-正品低价、品质保障…」）
 * 和一张占位图。如果直接填进表单，用户会得到一个名称错误的商品记录，
 * 比报错难查得多——宁可判定为失败，让他手工录入。
 */
const SITE_SLOGAN = /正品低价|品质保障|轻松购物|网上购物|一站式|登录|注册|首页|商城首页|官方商城|为您提供/i

export function looksLikeProductPage(product: ScrapedProduct): boolean {
  if (!product.name) return false
  if (SITE_SLOGAN.test(product.name)) return false
  // 商品页必然有标价或至少一张像样的商品图，两者都没有基本可以断定不是详情页
  return product.price > 0 || product.images.length > 0
}
