import { ApiError } from '../../response.js'
import { safeFetch } from '../../security.js'
import { readFile } from 'node:fs/promises'
import { isStoredImageUrl, requireStoredPath } from '../../storage.js'
import { callLlm, callLlmVision } from '../ai/index.js'
import { hasDefaultModel } from '../ai/index.js'
import { extractProductFromHtml, looksLikeProductPage } from './product-scrape.js'

export type ProfileImageKind = '主图' | '细节图' | '场景图' | '尺寸图' | '资质图' | '其他'

export interface ProfileImage {
  url: string
  kind: ProfileImageKind
  /** 是否推荐用于生成视频（构图/信息量合适） */
  suitable: boolean
  reason: string
  /** 图片地址是否可访问（防盗链/失效图先排除） */
  reachable: boolean
}

export interface ProductProfile {
  verified: boolean
  source: 'library' | 'page' | 'upload'
  sourceLabel: string
  name: string
  price: string
  spec: string
  shop: string
  category: string
  tags: string[]
  images: ProfileImage[]
  sellingPoints: string[]
  targetAudience: string[]
  /** 人群年龄，例如「25-40 岁女性」；拿不到就留空，不猜 */
  audienceAge: string
  painPoints: string[]
  hooks: string[]
  platform: string
  sourceUrl: string
  /** 商品链接当前是否可访问；用商品库数据时即使链接被风控也能继续 */
  sourceReachable: boolean
  /** 让前端提示的注意事项（图片不可达、模型未抽取到等） */
  warning: string
}

const IMAGE_KINDS: ProfileImageKind[] = ['主图', '细节图', '场景图', '尺寸图', '资质图', '其他']

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v ?? '').trim()).filter(Boolean)
  if (typeof value === 'string' && value.trim()) return value.split(/[、,，;；|]/).map((s) => s.trim()).filter(Boolean)
  return []
}

function uniq(list: string[], limit = 8): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    const key = item.trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(key)
    if (out.length >= limit) break
  }
  return out
}

/** 按 URL 特征 + 顺序给图片一个初判；模型能看图时再覆盖 */
function classifyImage(url: string, index: number): { kind: ProfileImageKind; suitable: boolean; reason: string } {
  const lower = url.toLowerCase()
  if (/logo|icon|sprite|qrcode|二维码|avatar/.test(lower)) {
    return { kind: '其他', suitable: false, reason: 'logo/图标类图片，不适合作为商品画面' }
  }
  if (/size|尺码|规格|cert|资质|report|检测|证书/.test(lower)) {
    return { kind: /cert|资质|report|检测|证书/.test(lower) ? '资质图' : '尺寸图', suitable: false, reason: '信息图/尺寸图，适合做背书花字素材，不适合做主画面' }
  }
  if (/detail|desc|细节|纹理|面料/.test(lower)) {
    return { kind: '细节图', suitable: true, reason: '细节图，适合卖点证明镜头（特写/对比）' }
  }
  if (/scene|model|模特|场景|lookbook/.test(lower)) {
    return { kind: '场景图', suitable: true, reason: '场景/模特图，适合使用场景与人群代入镜头' }
  }
  if (index === 0) return { kind: '主图', suitable: true, reason: '商品主图，适合开场钩子与封面' }
  return { kind: '其他', suitable: true, reason: '商品图，可作为分镜补充素材' }
}

/** HEAD 一下图片地址：外链图床有防盗链/失效，先排掉再交给脚本 */
async function checkReachable(url: string): Promise<boolean> {
  // 本站文件由服务端自己读，不能拿出去做 HEAD（模型/浏览器也不一定访问得到）。
  if (isStoredImageUrl(url)) return true
  if (!/^https?:\/\//i.test(url)) return false
  try {
    const res = await safeFetch(url, { method: 'HEAD' }, 2)
    if (!res.ok) return false
    const type = String(res.headers.get('content-type') || '')
    // 部分图床不返回 content-type，只要 2xx 就先当可达
    return !type || type.startsWith('image/')
  } catch {
    return false
  }
}

/**
 * 本站图片转成视觉模型可读的 data URI。
 * 外网模型访问不到 127.0.0.1/局域网，直接把 /files 链接发过去会稳定失败；
 * 本机读文件再 base64 是唯一不依赖公网入口的方案。
 */
async function visionUrlOf(url: string, maxBytes = 4 * 1024 * 1024): Promise<string> {
  if (!isStoredImageUrl(url)) return /^https?:\/\//i.test(url) ? url : ''
  try {
    const file = requireStoredPath(url)
    const buffer = await readFile(file)
    if (!buffer.length || buffer.length > maxBytes) return ''
    const ext = (file.split('.').pop() || 'jpeg').toLowerCase()
    const mime = ext === 'png' ? 'image/png'
      : ext === 'webp' ? 'image/webp'
        : ext === 'gif' ? 'image/gif'
          : ext === 'bmp' ? 'image/bmp'
            : 'image/jpeg'
    return `data:${mime};base64,${buffer.toString('base64')}`
  } catch {
    return ''
  }
}

/**
 * 商品页可达性探测：拉首个分片并判断是不是真商品页。
 * 1688 未登录/被风控常见结果是 200 + 验证码页，只看状态码会误判成「可访问」，
 * 所以这里复用详情页解析：解析不出商品名/图就按不可达处理。
 * 商品库数据即使链接被风控也仍然可用，只是要在界面上说清楚数据来自导入时间点。
 */
async function checkSourceReachable(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) return true
  try {
    const res = await safeFetch(url, {
      headers: {
        Range: 'bytes=0-400000',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: AbortSignal.timeout(8000),
    }, 2)
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return false
    }
    const html = (await res.text()).slice(0, 500000)
    return looksLikeProductPage(extractProductFromHtml(html, new URL(url)))
  } catch {
    return false
  }
}

/** 容忍 ```json 代码块、前后解释文字，抠出第一个完整 JSON 对象 */
export function extractJsonObject(text: string): Record<string, any> | null {
  const cleaned = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  try {
    const data = JSON.parse(cleaned)
    return data && typeof data === 'object' ? data : null
  } catch { /* 继续尝试截取 */ }
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    const data = JSON.parse(cleaned.slice(start, end + 1))
    return data && typeof data === 'object' ? data : null
  } catch {
    return null
  }
}

const PROFILE_FIELDS = 'sellingPoints(string[]), targetAudience(string[]), audienceAge(string), painPoints(string[]), hooks(string[])'

/**
 * 商品资料抽取提示词：链接创作全靠这一步拿到「可拍、可证、可念」的事实。
 * 关键约束是三件事——不许编造数字、卖点必须能被画面证明、钩子必须是能直接念的短句。
 */
function profileSystem(withImages: boolean): string {
  return [
    '你是电商短视频选品与编导助手。只输出一个 JSON 对象：不要 markdown 代码块、不要解释文字、不要多余字段。',
    `字段：${PROFILE_FIELDS}${withImages ? ', images([{index(int), kind("主图"|"细节图"|"场景图"|"尺寸图"|"资质图"|"其他"), suitable(boolean), reason(string)}])' : ''}。`,
    '事实约束：只能用输入里给出的商品字段与图片内容；价格、销量、评分、认证、参数、优惠、赠品一律不得编造、换算或推测，缺失就留空，宁可少写也不要写一个看起来合理的数字。',
    '卖点 sellingPoints：3-6 条，每条 ≤20 字，必须是「能在画面里被证明」的具体差异（材质、结构、容量、工艺、配件、使用方式、场景收益）；不要写「品质好」「性价比高」「颜值高」这类空话。',
    '适用人群 targetAudience：2-4 条，写到「角色 + 场景」（如「租房女生」「带娃上班族」「送长辈的人」），不要用「所有人」「年轻人」这种泛称。',
    '人群年龄 audienceAge：用区间表达（如「25-40 岁女性」）；只有能从标题、卖点或图片推断时才写，否则留空字符串。',
    '人群痛点 painPoints：3-5 条，每条只说一个具体麻烦，写成「谁在什么场景下被什么卡住」，要能直接拍成画面，不要抽象名词。',
    '钩子 hooks：3-5 条，每条 ≤18 字，是口播能直接念出来的中文句子；类型要分散（痛点提问 / 反差 / 结果先行 / 数字 / 场景代入 / 错误示范）；不要出现价格数字，不要用绝对化说法。',
    '表达要求：全部中文，不用 emoji，不用「最 / 第一 / 顶级 / 国家级 / 100% / 根治 / 永久」这类无法证明的词，不点名贬低竞品。',
    withImages
      ? '图片判定必须做：images 的 index 必须等于下方「商品图片」列表里的编号；kind 从给定枚举里选；suitable 表示这张图能否直接出现在视频画面里——主图、真人或模特使用场景 → true；材质 / 接口 / 配件 / 做工特写 → true（用于证明卖点）；尺寸图、资质证书、纯文字海报、多角度拼版长图 → false（只能做花字或背书）；模糊、水印遮挡、角度重复 → false。reason ≤20 字，写清「能拍什么」或「为什么不能用」。'
      : '没有图片信息时不要臆测画面，images 返回空数组。',
  ].join('\n')
}

function profilePrompt(profile: Omit<ProductProfile, 'sellingPoints' | 'targetAudience' | 'audienceAge' | 'painPoints' | 'hooks' | 'warning'>): string {
  const lines = [
    `商品名称：${profile.name || '未知'}`,
    profile.price ? `价格：${profile.price}` : '',
    profile.spec ? `规格：${profile.spec}` : '',
    profile.shop ? `店铺：${profile.shop}` : '',
    profile.category ? `分类：${profile.category}` : '',
    profile.tags.length ? `标签：${profile.tags.join('、')}` : '',
  ].filter(Boolean)
  // 只把可访问的图按顺序编号给模型：编号要与实际发过去的图片一一对应（从 0 开始）
  const usable = profile.images.filter((img) => img.reachable !== false)
  const images = usable.map((img, i) => `${i}. ${img.kind} ${img.suitable ? '可用' : '不建议'} ${img.url}（${img.reason}）`)
  return [
    lines.join('\n'),
    images.length
      ? `商品图片（编号从 0 开始，与 images[].index 一一对应）：\n${images.join('\n')}`
      : '没有可用图片。',
    '请完成三件事：① 从上面字段与图片里提炼卖点、适用人群、人群年龄、痛点；② 给 3-5 条能直接念的钩子；③ 有图片时逐张给出用途判定（index 用上面的编号）。',
    '卖点优先写图片里看得见的细节（材质、做工、配件、使用场景），写不出就少写一条，不要补空话。',
  ].join('\n\n')
}

/**
 * 构建待确认的商品资料。
 * raw 为商品库记录（完整字段），fallback 为页面抓取到的兜底字段。
 */
export async function buildProductProfile(input: {
  raw?: Record<string, any> | null
  fallback?: { title?: string; price?: number | string; images?: string[]; shop?: string; platform?: string; url?: string }
  source: ProductProfile['source']
  sourceLabel: string
  sourceUrl: string
  platform?: string
  /** 本站上传的图片（不是外链图床）：跳过可达性探测，避免被出站策略拦成「不可达」 */
  trustImages?: boolean
  /** 用户在本页显式选的语言模型；不传则走默认模型 */
  modelId?: string
}): Promise<ProductProfile> {
  const raw = input.raw || {}
  const fallback = input.fallback || {}
  const imageUrls = uniq(
    (Array.isArray(raw.images) ? raw.images.map(String) : [])
      .concat(asList(raw.images))
      .concat(Array.isArray(fallback.images) ? fallback.images.map(String) : [])
      .filter((u) => /^https?:\/\//i.test(u) || isStoredImageUrl(u)),
    8,
  )

  const images: ProfileImage[] = imageUrls.map((url, i) => {
    const base = classifyImage(url, i)
    return { url, ...base, reachable: true }
  })

  // 可达性并发检查：商品链接与图片都先探一次，避免拿失效资源生成
  const sourceCheck = input.source === 'upload'
    ? Promise.resolve(true)
    : checkSourceReachable(input.sourceUrl)
  if (!input.trustImages) {
    await Promise.all([
      sourceCheck,
      ...images.map(async (img) => {
        img.reachable = await checkReachable(img.url)
        if (!img.reachable) {
          img.suitable = false
          img.reason = `${img.reason}；图片地址无法访问（可能防盗链或已失效）`
        }
      }),
    ])
  }
  const sourceReachable = await sourceCheck

  const name = String(raw.name || raw.title || fallback.title || '').trim()
  const price = String(raw.price ?? fallback.price ?? '').trim()
  const base: Omit<ProductProfile, 'sellingPoints' | 'targetAudience' | 'audienceAge' | 'painPoints' | 'hooks' | 'warning'> = {
    // 只有图片的上传场景没有商品名，允许先出资料让用户补名字
    verified: Boolean(images.length || (name && price)),
    source: input.source,
    sourceLabel: input.sourceLabel,
    name,
    price,
    spec: String(raw.spec || '').trim(),
    shop: String(raw.shopName || raw.shop || fallback.shop || '').trim(),
    category: String(raw.subCategory || raw.category || '').trim(),
    tags: uniq(asList(raw.tags).concat(asList(raw.serviceTags)), 8),
    images,
    platform: String(input.platform || raw.platform || fallback.platform || '').trim(),
    sourceUrl: input.sourceUrl,
    sourceReachable,
  }

  if (!base.verified) {
    throw new ApiError(422, '没有拿到可用的商品名称/价格/图片，无法生成脚本。请确认链接可访问，或到商品库补全商品后再试。')
  }

  const soft = {
    sellingPoints: [] as string[],
    targetAudience: [] as string[],
    audienceAge: '',
    painPoints: [] as string[],
    hooks: [] as string[],
  }
  let warning = ''
  if (!sourceReachable) {
    warning = '商品链接当前打不开（1688 登录态失效或被风控）；本次用的是商品库里导入时的真实数据，图片仍可用，需要重新采集请先扫码登录。'
  }
  const reachableImages = images.filter((img) => img.reachable)
  if (images.length && !reachableImages.length) {
    warning = '商品图片地址都访问不到（可能防盗链或已失效），脚本不会引用这些图片；建议重新导入商品或换图后重试。'
  }
  // 部分图不可达时也提示，让用户知道哪些图会被跳过
  const brokenCount = images.length - reachableImages.length
  if (brokenCount > 0 && !warning) warning = `有 ${brokenCount} 张商品图无法访问，已从可用素材中排除。`

  if (!hasDefaultModel('llm')) {
    return {
      ...base,
      ...soft,
      warning: warning || '未配置语言模型：只完成了商品数据核验，卖点/人群/脚本需要先到「设置 → 模型配置」添加语言模型。',
    }
  }

  const prompt = profilePrompt(base)
  let data: Record<string, any> | null = null
  let usedVision = false
  // 本站图片转 data URI，外链图片保持 URL；逐张限制 2MB、总量限制 8MB，
  // 避免 6 张 4MB 原图把多模态请求体撑爆（不同厂商网关的上限差异很大）。
  const MAX_VISION_DATA_BYTES = 8 * 1024 * 1024
  const visionUrls: string[] = []
  let visionBytes = 0
  for (const img of reachableImages.slice(0, 6)) {
    const url = await visionUrlOf(img.url, 2 * 1024 * 1024)
    if (!url) continue
    const bytes = url.startsWith('data:') ? Math.ceil((url.length - url.indexOf(',')) * 0.75) : 0
    if (bytes && visionBytes + bytes > MAX_VISION_DATA_BYTES) continue
    visionUrls.push(url)
    visionBytes += bytes
  }
  if (visionUrls.length) {
    try {
      const text = await callLlmVision({
        modelId: input.modelId,
        system: profileSystem(true),
        prompt,
        imageUrls: visionUrls,
        json: true,
      })
      data = extractJsonObject(text)
      usedVision = Boolean(data)
    } catch (error) {
      // 模型不支持看图（纯文本模型很常见）就退回文字抽取，不影响主链路
      console.warn('[product-profile] 图片识别不可用，改走文字抽取：', error instanceof Error ? error.message.slice(0, 120) : error)
    }
  }
  if (!data) {
    try {
      const text = await callLlm({ type: 'llm', modelId: input.modelId, system: profileSystem(false), prompt, json: true })
      data = extractJsonObject(text)
    } catch (error) {
      warning = warning || `商品资料抽取失败（${error instanceof Error ? error.message.slice(0, 100) : '模型调用异常'}），可手动补充卖点与人群后再生成脚本。`
    }
  }
  if (input.source === 'upload' && !usedVision && reachableImages.length) {
    // 本机上传的图外网模型访问不到，只能按顺序/文件名初判；说清楚让用户自己勾
    warning = warning || '上传图片未完成看图判定（图片无法转成模型输入），图片用途是按顺序初判的，请按需勾选。'
  }
  if (!data) return { ...base, ...soft, warning }

  // 模型给了图片判定就覆盖初判：index 对应上面可达图列表的顺序
  if (usedVision && Array.isArray(data.images)) {
    const byIndex = new Map<number, Record<string, any>>()
    for (const item of data.images) {
      const idx = Number(item?.index)
      if (Number.isInteger(idx) && idx >= 0) byIndex.set(idx, item)
    }
    reachableImages.forEach((img, i) => {
      const judged = byIndex.get(i)
      if (!judged) return
      const kind = String(judged.kind || '')
      if (IMAGE_KINDS.includes(kind as ProfileImageKind)) img.kind = kind as ProfileImageKind
      if (typeof judged.suitable === 'boolean') img.suitable = judged.suitable
      if (judged.reason) img.reason = String(judged.reason).slice(0, 80)
    })
  }

  return {
    ...base,
    sellingPoints: uniq(asList(data.sellingPoints), 6),
    targetAudience: uniq(asList(data.targetAudience), 4),
    audienceAge: String(data.audienceAge || '').trim(),
    painPoints: uniq(asList(data.painPoints), 5),
    hooks: uniq(asList(data.hooks), 5),
    warning,
  }
}

/** 分析接口统一响应：保留旧字段名，前端老逻辑也能读 */
export function profileToAnalysis(profile: ProductProfile): Record<string, any> {
  return {
    ...profile,
    dataSource: profile.source,
    dataSourceLabel: profile.sourceLabel,
    productSnapshot: {
      name: profile.name,
      price: profile.price,
      spec: profile.spec,
      shop: profile.shop,
      images: profile.images.map((img) => img.url),
    },
    needProfileConfirm: true,
  }
}
