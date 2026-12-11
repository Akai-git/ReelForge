
export interface VideoSizePreset {
  width: number
  height: number
  /** 完整标签，用于下拉框 */
  label: string
}

/** 画幅基准尺寸（1080p）。分辨率档位只缩放短边，不改变比例。 */
export const VIDEO_SIZE_PRESETS: Record<string, VideoSizePreset> = {
  '9:16': { width: 1080, height: 1920, label: '竖屏 9:16' },
  '16:9': { width: 1920, height: 1080, label: '横屏 16:9' },
  '1:1': { width: 1080, height: 1080, label: '方屏 1:1' },
  '3:4': { width: 1080, height: 1440, label: '竖屏 3:4' },
}

/**
 * 生成页「画面比例」选项的唯一真源。
 *
 * 依据三个平台的官方推荐规格（2026 现行）：
 * - 9:16 / 1080×1920 —— 抖音、快手、小红书三平台通用的满屏竖屏，首选；
 * - 3:4  / 1080×1440 —— 小红书信息流主推比例，占屏比 9:16 更大，封面更吃香；
 * - 1:1  / 1080×1080 —— 通用方屏，适合封面与多平台信息流，不是这三个平台的主推画幅。
 *
 * 16:9 不放进生成页：它是 B 站 / 西瓜的画幅，发抖音会被上下补黑边。
 * 以前各页面各写一份（有的只有 9:16、有的 9:16+1:1），结果创作页选不到小红书要的 3:4。
 */
export const VIDEO_RATIO_CHOICES: Array<{
  value: string
  label: string
  note: string
  size: string
}> = [
  { value: '9:16', label: '9:16 竖屏', note: '抖音 / 快手 / 小红书', size: '1080×1920' },
  { value: '3:4', label: '3:4 竖屏', note: '小红书主推', size: '1080×1440' },
  { value: '1:1', label: '1:1 方形', note: '通用封面', size: '1080×1080' },
]

/**
 * 分辨率档位：默认 720p（用户口径）。比例决定形状，分辨率决定像素规模。
 * 不写 resolution 的旧任务仍按 1080p 显示，避免历史成片尺寸解释被改变。
 */
export const VIDEO_RESOLUTION_PRESETS: Record<string, { label: string; scale: number }> = {
  '480p': { label: '480p（省流量）', scale: 480 / 1080 },
  '720p': { label: '720p（推荐，默认）', scale: 720 / 1080 },
  '1080p': { label: '1080p（高清）', scale: 1 },
}

export const DEFAULT_VIDEO_RESOLUTION = '720p'

export interface VideoSpecInput {
  duration?: number | string | null
  ratio?: string | null
  /** 分辨率档位；历史任务缺省时按 1080p 解释 */
  resolution?: string | null
  width?: number | string | null
  height?: number | string | null
  /** 文件字节数，可选；只在需要展示成片大小时传入 */
  size?: number | string | null
}

function toNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 画幅 + 分辨率 → 目标像素。
 * 不传 resolution 时沿用 1080p（历史任务口径）；创作页默认传 720p。
 * 宽高取整到偶数，避免部分视频编码器拒绝奇数尺寸。
 */
export function videoSizeOfRatio(ratio: string, resolution?: string | null): VideoSizePreset {
  const base = VIDEO_SIZE_PRESETS[String(ratio || '')] || VIDEO_SIZE_PRESETS['9:16']
  const scale = VIDEO_RESOLUTION_PRESETS[String(resolution || '')]?.scale ?? 1
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  const width = even(base.width * scale)
  const height = even(base.height * scale)
  return { ...base, width, height }
}

/**
 * 成片分辨率：优先后端实测值；旧任务没写 resolution 时用目标像素兜底。
 * 不能因为后端一个空串就让页面显示「尺寸未知」。
 */
export function videoResolution(spec: VideoSpecInput): string {
  const stored = String(spec.resolution || '').trim()
  if (/^\d+\s*[x×]\s*\d+$/i.test(stored)) return stored.replace(/\s+/g, '')
  const width = toNumber(spec.width)
  const height = toNumber(spec.height)
  if (width && height) return `${width}×${height}`
  if (spec.ratio) {
    const size = videoSizeOfRatio(String(spec.ratio), spec.resolution)
    return `${size.width}×${size.height}`
  }
  return stored
}

export function videoDurationText(spec: VideoSpecInput): string {
  const sec = toNumber(spec.duration)
  return sec ? `${sec} 秒` : ''
}

/** 一行规格文案，例如「30 秒 · 9:16 · 1080×1920」 */
export function videoSpecText(spec: VideoSpecInput): string {
  const parts: string[] = []
  const duration = videoDurationText(spec)
  if (duration) parts.push(duration)
  if (spec.ratio) parts.push(String(spec.ratio))
  const resolution = videoResolution(spec)
  if (resolution) parts.push(resolution)
  return parts.join(' · ')
}
