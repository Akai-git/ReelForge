import { safeFetch } from '../../security.js'
import { ApiError } from '../../response.js'
import { analyzeContent } from './pipeline.js'

/** 复刻支持的视频来源平台（枚举与前端 productUrl.ts 保持一致） */
export type VideoLinkPlatform = 'douyin' | 'kuaishou' | 'xiaohongshu' | 'bilibili' | 'other'

const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

/** 按 host 识别视频平台；识别不到归 other，不猜内容 */
export function detectVideoLinkPlatform(rawUrl: string): VideoLinkPlatform {
  const u = String(rawUrl || '').toLowerCase()
  if (!u) return 'other'
  if (u.includes('douyin.com') || u.includes('iesdouyin.com')) return 'douyin'
  if (u.includes('kuaishou.com') || u.includes('chenzhongtech.com')) return 'kuaishou'
  if (u.includes('xiaohongshu.com') || u.includes('xhslink.com')) return 'xiaohongshu'
  if (u.includes('bilibili.com') || u.includes('b23.tv')) return 'bilibili'
  return 'other'
}

/** 该链接是否属于复刻支持的视频来源站点（与商品商城域区分开） */
export function isVideoLink(rawUrl: string): boolean {
  return detectVideoLinkPlatform(rawUrl) !== 'other'
}

function cleanText(input: string): string {
  return String(input || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 取 meta 的 content，name / property 两种写法都认 */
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

/** 去脚本 / 样式 / 标签后的可见正文，用于判断页面是否为空壳 */
function visibleText(html: string): string {
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
  return cleanText(stripped)
}

/** 风控 / 登录墙 / 验证码页：标题命中这些词就不能当作有效素材 */
function looksLikeBlockedPage(title: string): boolean {
  const s = String(title || '').trim()
  if (!s) return true
  return /captcha|验证码|安全验证|人机验证|滑块|访问受限|拒绝访问|请登录|登录后|访问异常|页面不存在|forbidden|access denied|punish/i.test(s)
}

async function grabHtml(rawUrl: string): Promise<string> {
  let html = ''
  try {
    const res = await safeFetch(rawUrl, {
      headers: { 'User-Agent': DESKTOP_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    }, 3)
    if (res.ok) html = await res.text()
  } catch { /* 桌面端失败再试移动端 */ }
  if (html.length < 200) {
    try {
      const res = await safeFetch(rawUrl, {
        headers: { 'User-Agent': MOBILE_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      }, 3)
      if (res.ok) html = await res.text()
    } catch { /* 移动端也拿不到就沿用空结果 */ }
  }
  return html
}

/** 抽页面公开标题（og:title → twitter:title → <title>） */
function extractTitle(html: string): string {
  return (
    metaContent(html, ['og:title', 'twitter:title']) ||
    cleanText(html.match(/<title[^>]*>([\s\S]{1,300}?)<\/title>/i)?.[1] || '')
  )
}

/**
 * 解析一条视频链接：抓页面公开文本 → 交给 LLM 拆解钩子 / 卖点 / 分镜。
 * 抓不到真实文本时返回空分析与 warning，不抛商品登录闸门、不伪造内容。
 */
export async function analyzeVideoLink(params: {
  url: string
  platform?: string
  modelId?: string
}): Promise<Record<string, any>> {
  const url = String(params.url || '').trim()
  if (!url) throw new ApiError(400, '请提供视频链接')
  const platform = (params.platform || detectVideoLinkPlatform(url)) as VideoLinkPlatform

  const empty = (title: string, warning: string): Record<string, any> => ({
    title: title || '未命名视频',
    duration: 0,
    hooks: [],
    script: '',
    sellingPoints: [],
    targetAudience: [],
    painPoints: [],
    scenes: [],
    warning,
    sourceUrl: url,
    sourcePlatform: platform,
  })

  const html = await grabHtml(url)
  if (!html) {
    return empty('', '未能打开该视频页面：可能需要登录或被风控拦截。可手动粘贴台词，或上传视频切片转写后再复刻。')
  }

  const title = extractTitle(html)
  if (looksLikeBlockedPage(title)) {
    return empty('', '页面被风控 / 登录墙拦截，未获取到原片公开信息。可手动粘贴台词，或上传视频切片转写后再复刻。')
  }

  const description = metaContent(html, ['og:description', 'description', 'twitter:description'])
  const bodyText = visibleText(html).slice(0, 1500)
  const content = [title, description, bodyText].filter(Boolean).join('\n').slice(0, 1500)

  if (!content || content.replace(/\s/g, '').length < 10) {
    return empty(title, '该页面为脚本渲染，未获取到公开文案；可手动粘贴台词，或上传视频切片转写后再复刻。')
  }

  // 有真实页面文本才走 LLM 拆解；分析失败由路由统一抛错，前端可见原因
  const analysis = await analyzeContent({
    kind: 'video',
    content,
    modelId: params.modelId ? String(params.modelId) : undefined,
  })

  return {
    ...analysis,
    title: title || String(analysis.title || '未命名视频'),
    duration: 0,
    sourceUrl: url,
    sourcePlatform: platform,
  }
}
