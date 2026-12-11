import { ApiError } from '../../response.js'
import { listEntities } from '../data/index.js'
import { productDedupeKey } from './product-import.js'
import { collectProductByUrl, offerIdFromUrl } from './product-link-service.js'

export type LinkDataSource = 'library' | 'page'

export interface LinkProductContext {
  source: LinkDataSource
  sourceLabel: string
  /** 给 LLM 的真实素材文本 */
  content: string
  /** 命中的商品库记录，或页面抓取归一化后的真实字段；交给 product-profile 继续抽取 */
  product: Record<string, any> | null
  warning: string
}

/** 428 = 需要用户先完成一步（登录/导入）才能继续；前端按这个状态码弹跳转确认 */
export const LOGIN_REQUIRED_CODE = 428
export const LOGIN_REQUIRED_MESSAGE = '没有拿到这条链接的真实商品信息。为避免生成假数据，请先到「设置 → 1688 选品登录」扫码登录，或在商品库导入该商品后重试。'

const SOURCE_LABEL: Record<LinkDataSource, string> = {
  library: '商品库',
  page: '商品页面',
}

/** 商品库字段 → 分析素材文本；只挑与卖点有关的，别把整个 JSON dump 给模型 */
function productToText(product: Record<string, any>): string {
  const pick = (value: unknown): string => {
    if (Array.isArray(value)) return value.map((v) => String(v ?? '')).filter(Boolean).join('、')
    if (value && typeof value === 'object') return JSON.stringify(value)
    return String(value ?? '')
  }
  const fields: Array<[string, string]> = [
    ['商品名称', 'name'], ['商品标题', 'title'], ['价格', 'price'], ['规格', 'spec'],
    ['店铺', 'shop'], ['一级分类', 'category'], ['二级分类', 'subCategory'],
    ['卖点', 'sellingPoints'], ['适用人群', 'targetAudience'], ['痛点', 'painPoints'],
    ['钩子', 'hooks'], ['标签', 'tags'],
  ]
  const lines = fields
    .map(([label, key]) => [label, pick(product[key])] as const)
    .filter(([, value]) => !!value)
    .map(([label, value]) => `${label}：${value}`)
  return lines.join('\n')
}

/** 归一化后按 productDedupeKey 比对，和导入去重规则保持一致 */
function findProductByUrl(url: string): Record<string, any> | null {
  const urlKey = productDedupeKey({ productId: '', sourceUrl: url })
  const offerId = offerIdFromUrl(url)
  const idKey = offerId ? `id:${offerId}` : ''
  const keys = new Set([urlKey, idKey].filter(Boolean))
  if (!keys.size) return null
  const maxPages = 20 // 商品库上限 2000 条；再多就该按商品 ID 精确查，不让链接分析拖垮请求
  for (let page = 1; page <= maxPages; page += 1) {
    const result = listEntities('products', { page, pageSize: 100 })
    const hit = result.list.find((p) => {
      // 商品库记录可能同时有 productId 与 sourceUrl：两种去重键都要认，
      // 否则「按链接找已导入商品」在有商品 ID 时永远匹配不上，又被误判成未登录。
      const storedUrlKey = productDedupeKey({ productId: '', sourceUrl: String(p.sourceUrl || '') })
      const storedIdKey = productDedupeKey({ productId: String(p.productId || ''), sourceUrl: '' })
      return keys.has(storedUrlKey) || (!!storedIdKey && keys.has(storedIdKey))
    })
    if (hit) return hit
    if (page * result.pageSize >= result.total) break
  }
  return null
}

/** 深采可能卡在风控/验证码，给它一个上限，别把分析页永久挂在 20% */
async function fetchWithTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`商品页面抓取超时（${ms / 1000} 秒）`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function resolveLinkProductContext(url: string, platform: string): Promise<LinkProductContext> {
  const libraryProduct = findProductByUrl(url)
  if (libraryProduct) {
    return {
      source: 'library',
      sourceLabel: SOURCE_LABEL.library,
      content: productToText(libraryProduct),
      product: libraryProduct,
      warning: '',
    }
  }

  try {
    const collected = await fetchWithTimeout(collectProductByUrl(url), 15000)
    // 页面抓取也只交出真实字段：没图/没价就是空，下游会按「资料不完整」拦住，不补假值
    const pageProduct: Record<string, any> = {
      name: collected.title,
      title: collected.title,
      // 页面抓取也把平台商品 ID 带出来：同一 offer 的不同分享链接才能命中同一条分析缓存
      productId: collected.id,
      price: collected.price || '',
      images: collected.image ? [collected.image] : [],
      shopName: collected.shop,
      platform: collected.platform || platform,
      sourceUrl: collected.url || url,
    }
    return {
      source: 'page',
      sourceLabel: SOURCE_LABEL.page,
      content: [
        `商品名称：${collected.title}`,
        collected.price ? `价格：${collected.price}` : '',
        collected.image ? `主图：${collected.image}` : '',
        `平台：${collected.platform || platform}`,
      ].filter(Boolean).join('\n'),
      product: pageProduct,
      warning: '',
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error || '')
    // 绝不退回 LLM 推演：用户要的是能下单的真实商品档案，不是看起来像真的段落。
    // 原因只写服务端日志，不回传客户端（可能含页面内部路径/风控细节）。
    console.warn('[link-context] 真实商品数据获取失败：', reason.slice(0, 200))
    throw new ApiError(LOGIN_REQUIRED_CODE, LOGIN_REQUIRED_MESSAGE)
  }
}
