import { ApiError } from '../../response.js'

/** 商品库导入认识的字段 */
export type ImportField =
  | 'name' | 'productId' | 'price' | 'originalPrice' | 'image' | 'sourceUrl'
  | 'category' | 'platform' | 'tags' | 'serviceTags'
  | 'shopName' | 'shopUrl' | 'shopIdentity' | 'location' | 'repeatRate' | 'shopAge'
  | 'stock' | 'commission'

/**
 * 表头别名。**顺序即优先级**：同一份表里既有一列叫「主图」又有一列叫「主图链接」时，
 * 取后面的（有真实 URL 的那列），前面那列浮图列读出来是空字符串。
 */
const ALIASES: Record<ImportField, string[]> = {
  // 名称类
  name: ['商品名称', '标题', '宝贝标题', '商品标题', 'name', 'title'],
  productId: ['商品id', '商品编号', '宝贝id', 'offerid', 'offer_id', 'productid', 'id'],
  price: ['价格', '售价', '单价', '拿货价', 'price'],
  originalPrice: ['原价', '划线价', '市场价', 'originalprice'],
  image: ['主图', '主图链接', '图片', '图片链接', '商品图', 'image', 'picurl', 'imgurl'],
  sourceUrl: ['商品链接', '详情链接', '商品地址', '链接', 'url', 'sourceurl'],
  category: ['分类', '类目', '商品分类', 'category'],
  platform: ['平台', '渠道', 'platform'],
  tags: ['商品标签', '标签', 'tags'],
  serviceTags: ['服务标签', '服务', 'servicetags'],
  shopName: ['店铺名称', '店铺', '店铺名', 'shopname', 'seller'],
  shopUrl: ['店铺链接', '店铺地址', 'shopurl'],
  shopIdentity: ['店铺身份', '店铺类型', 'shopidentify'],
  location: ['所在地', '发货地', '地区', 'location'],
  repeatRate: ['回头率', '复购率', 'repeatrate'],
  shopAge: ['开店时长', '经营年限', 'shopage'],
  stock: ['库存', 'stock'],
  commission: ['佣金率', '佣金', '佣金比例', 'commission'],
}

/** 表头归一：去空白、去全角空格、转小写、去尾部冒号 */
export function normalizeHeader(raw: string): string {
  return String(raw ?? '')
    .replace(/[\s\u3000]/g, '')
    .replace(/[：:]+$/, '')
    .toLowerCase()
}

/** 按别名表建「字段 → 列下标」；后面的列覆盖前面的（见 ALIASES 注释） */
export function buildFieldIndex(header: string[]): Partial<Record<ImportField, number>> {
  const normalized = header.map(normalizeHeader)
  const index: Partial<Record<ImportField, number>> = {}
  for (const [field, aliases] of Object.entries(ALIASES) as Array<[ImportField, string[]]>) {
    for (const alias of aliases) {
      const at = normalized.indexOf(alias)
      if (at !== -1) index[field] = at
    }
  }
  return index
}

/** 这条表头是否像「商品表」：至少要有名称列，否则导进去全是空行 */
export function assertProductHeader(header: string[]): Partial<Record<ImportField, number>> {
  const index = buildFieldIndex(header)
  if (index.name === undefined) {
    const seen = header.map((h) => String(h || '').trim()).filter(Boolean).slice(0, 8).join('、')
    throw new ApiError(
      422,
      `没找到「标题 / 商品名称」列，无法导入。识别到的表头：${seen || '（空）'}`,
    )
  }
  return index
}

const MULTI_SEPARATORS = /[、,，;；\n]+/

/** 「商品标签」这类多值列用顿号/逗号分隔，拆成数组 */
export function splitMulti(value: string): string[] {
  return String(value ?? '')
    .split(MULTI_SEPARATORS)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 价格可能带 ¥ / 元 / 千分位，取其中的数字；取不到返回 0 */
export function parseMoney(value: string): number {
  const cleaned = String(value ?? '').replace(/[^\d.-]/g, '')
  const n = Number.parseFloat(cleaned)
  return Number.isFinite(n) ? n : 0
}

/** 「45%」→ 45；纯数字也接受；取不到返回 undefined（不是 0，避免显示「回头率 0%」） */
export function parsePercent(value: string): number | undefined {
  const cleaned = String(value ?? '').replace(/[^\d.-]/g, '')
  if (!cleaned) return undefined
  const n = Number.parseFloat(cleaned)
  return Number.isFinite(n) ? n : undefined
}

/** 按域名判定平台，与前端 ProductLibrary.detectPlatformByUrl 保持一致 */
export function detectPlatformByUrl(raw: string): '1688' | 'kuaishou' | 'douyin' | 'other' {
  let host = ''
  try {
    host = new URL(String(raw ?? '').trim()).hostname.toLowerCase()
  } catch {
    return 'other'
  }
  if (host === '1688.com' || host.endsWith('.1688.com') || host.endsWith('.alicdn.com')) return '1688'
  if (/(^|\.)(kuaishou\.com|kwaixiaodian\.com|kuaishou\.cn)$/.test(host)) return 'kuaishou'
  if (/(^|\.)(douyin\.com|jinritemai\.com|haohuo\.jinritemai\.com|buyin\.jinritemai\.com)$/.test(host)) return 'douyin'
  return 'other'
}

const PLATFORM_NAMES: Record<string, '1688' | 'kuaishou' | 'douyin' | 'other'> = {
  '1688': '1688',
  阿里巴巴: '1688',
  快手: 'kuaishou',
  快分销: 'kuaishou',
  抖音: 'douyin',
  精选联盟: 'douyin',
  其他: 'other',
}

export interface ProductDraft {
  name: string
  platform: '1688' | 'kuaishou' | 'douyin' | 'other'
  price: number
  originalPrice?: number
  images: string[]
  category: string
  stock?: number
  commission?: number
  status: 'active'
  tags: string[]
  /** 平台侧的商品 ID（1688 offerId 等），用于重复导入时去重 */
  productId: string
  sourceUrl: string
  serviceTags: string[]
  shopName: string
  shopUrl: string
  shopIdentity: string
  location: string
  repeatRate?: number
  shopAge: string
}

export interface SkippedRow {
  /** Excel 里的行号（表头是第 1 行） */
  line: number
  reason: string
}

export interface ParseRowsResult {
  drafts: ProductDraft[]
  skipped: SkippedRow[]
}

function cellAt(row: string[], index: Partial<Record<ImportField, number>>, field: ImportField): string {
  const at = index[field]
  if (at === undefined) return ''
  return String(row[at] ?? '').trim()
}

/**
 * 把数据行转成商品草稿。缺名称的行、以及既没 ID 也没链接的孤儿行会被跳过并记原因
 * （孤儿行没法去重也没法回链，导进去只是垃圾）。
 */
export function parseProductRows(
  rows: string[][],
  index: Partial<Record<ImportField, number>>,
  opts: { startLine?: number } = {},
): ParseRowsResult {
  const drafts: ProductDraft[] = []
  const skipped: SkippedRow[] = []
  const startLine = opts.startLine ?? 2

  rows.forEach((row, i) => {
    const line = startLine + i
    const name = cellAt(row, index, 'name')
    if (!name) {
      skipped.push({ line, reason: '没有商品标题' })
      return
    }

    const sourceUrl = cellAt(row, index, 'sourceUrl')
    const productId = cellAt(row, index, 'productId')
    if (!sourceUrl && !productId) {
      skipped.push({ line, reason: '既没有商品链接也没有商品 ID' })
      return
    }

    const imageRaw = cellAt(row, index, 'image')
    // 图片只认 http(s)；Excel 里可能填了本地路径或空
    const images = /^https?:\/\//i.test(imageRaw) ? [imageRaw] : []

    const platformRaw = cellAt(row, index, 'platform')
    const platform = PLATFORM_NAMES[platformRaw.toLowerCase()] || detectPlatformByUrl(sourceUrl || imageRaw)

    const repeatRate = parsePercent(cellAt(row, index, 'repeatRate'))
    const stockRaw = parseInt(cellAt(row, index, 'stock'), 10)
    const commission = parsePercent(cellAt(row, index, 'commission'))

    drafts.push({
      name,
      platform,
      price: parseMoney(cellAt(row, index, 'price')),
      ...(parseMoney(cellAt(row, index, 'originalPrice')) ? { originalPrice: parseMoney(cellAt(row, index, 'originalPrice')) } : {}),
      images,
      category: cellAt(row, index, 'category'),
      ...(Number.isFinite(stockRaw) ? { stock: stockRaw } : {}),
      ...(commission !== undefined ? { commission } : {}),
      status: 'active',
      tags: splitMulti(cellAt(row, index, 'tags')),
      productId,
      sourceUrl,
      serviceTags: splitMulti(cellAt(row, index, 'serviceTags')),
      shopName: cellAt(row, index, 'shopName'),
      shopUrl: cellAt(row, index, 'shopUrl'),
      shopIdentity: cellAt(row, index, 'shopIdentity'),
      location: cellAt(row, index, 'location'),
      ...(repeatRate !== undefined ? { repeatRate } : {}),
      shopAge: cellAt(row, index, 'shopAge'),
    })
  })

  return { drafts, skipped }
}

/** 去重键：优先用平台商品 ID，没有就退到链接（去掉 query，同一商品的分享链接带一堆参数） */
export function productDedupeKey(draft: Pick<ProductDraft, 'productId' | 'sourceUrl'>): string {
  if (draft.productId) return `id:${draft.productId.trim()}`
  const url = String(draft.sourceUrl || '').trim()
  if (!url) return ''
  try {
    const u = new URL(url)
    return `url:${u.hostname}${u.pathname}`
  } catch {
    return `url:${url}`
  }
}
