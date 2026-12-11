import type { ReferenceAnalysis, VideoScene } from '@/types'
import { detectVideoPlatform } from '@/utils/productUrl'

/** 把各分析接口返回的 scenes 统一成参考拆解/创作页使用的镜头结构 */
export function normalizeReferenceScenes(rawScenes: unknown): VideoScene[] {
  if (!Array.isArray(rawScenes)) return []
  return rawScenes.map((raw: any, index: number) => {
    const startTime = Number(raw?.startTime ?? raw?.start ?? 0)
    const endTime = Number(raw?.endTime ?? raw?.end ?? startTime)
    return {
      ...raw,
      id: String(raw?.id || `ref_scene_${index + 1}`),
      startTime,
      endTime,
      description: String(raw?.description || ''),
      visualPrompt: String(raw?.visualPrompt || raw?.description || ''),
      narration: String(raw?.narration || ''),
      duration: Number(raw?.duration ?? Math.max(0, endTime - startTime)),
    }
  }) as VideoScene[]
}

/** 没有任何钩子/脚本/卖点/分镜时不能作为参考拆解，避免空记录污染选择器 */
export function hasReferenceContent(info: {
  hooks?: string[]
  script?: string
  sellingPoints?: string[]
  scenes?: unknown[]
}): boolean {
  return Boolean(
    (Array.isArray(info.hooks) && info.hooks.length)
    || String(info.script || '').trim()
    || (Array.isArray(info.sellingPoints) && info.sellingPoints.length)
    || (Array.isArray(info.scenes) && info.scenes.length),
  )
}

/**
 * 分析接口返回 → 公共参考拆解草稿。
 *
 * 这里不落库，只做结构归一；调用方决定存到 localStorage 还是以后换成后端表。
 */
export function buildReferenceAnalysis(
  res: any,
  opts: {
    title: string
    sourceUrl: string
    origin: ReferenceAnalysis['origin']
    platform?: string
    trendId?: string
  },
): Omit<ReferenceAnalysis, 'id' | 'createdAt'> | null {
  const scenes = normalizeReferenceScenes(res?.scenes)
  const info = {
    hooks: Array.isArray(res?.hooks) ? res.hooks.map(String).filter(Boolean) : [],
    script: String(res?.script || '').trim(),
    sellingPoints: Array.isArray(res?.sellingPoints) ? res.sellingPoints.map(String).filter(Boolean) : [],
    targetAudience: Array.isArray(res?.targetAudience) ? res.targetAudience.map(String).filter(Boolean) : [],
    painPoints: Array.isArray(res?.painPoints) ? res.painPoints.map(String).filter(Boolean) : [],
    scenes,
  }
  if (!hasReferenceContent(info)) return null
  return {
    title: opts.title || '未命名参考拆解',
    sourceUrl: opts.sourceUrl,
    platform: opts.platform || detectVideoPlatform(opts.sourceUrl),
    transcript: String(res?.transcript || ''),
    ...info,
    origin: opts.origin,
    trendId: opts.trendId || '',
    warning: String(res?.warning || ''),
  }
}

/** 从爆款条目构建来源信息；两个字段可能只有其一 */
export function trendAnalysisSource(trend: { id?: string; title?: string; sourceUrl?: string; platform?: string }): {
  title: string
  sourceUrl: string
  trendId: string
  platform: string
} {
  return {
    title: String(trend.title || '未命名参考拆解'),
    sourceUrl: String(trend.sourceUrl || ''),
    trendId: String(trend.id || ''),
    platform: String(trend.platform || detectVideoPlatform(String(trend.sourceUrl || ''))),
  }
}

