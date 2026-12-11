
export type ProductLinkPlatform = '1688' | 'kuaishou' | 'douyin' | 'other'

/** 商品链接 → 平台（视频创作接口用的枚举） */
export function detectProductPlatform(url: string): ProductLinkPlatform {
  const u = String(url || '').toLowerCase()
  if (!u) return 'other'
  if (u.includes('1688.com')) return '1688'
  if (u.includes('kuaishou.com')) return 'kuaishou'
  if (u.includes('douyin.com') || u.includes('jinritemai.com') || u.includes('haohuo.jinritemai')) return 'douyin'
  return 'other'
}

export type VideoSourcePlatform = 'douyin' | 'kuaishou' | 'xiaohongshu' | 'bilibili' | 'other'

/** 视频链接 → 平台（视频复刻接口用的枚举） */
export function detectVideoPlatform(url: string): VideoSourcePlatform {
  const u = String(url || '').toLowerCase()
  if (!u) return 'other'
  if (u.includes('douyin.com') || u.includes('iesdouyin.com')) return 'douyin'
  if (u.includes('kuaishou.com') || u.includes('chenzhongtech.com')) return 'kuaishou'
  if (u.includes('xiaohongshu.com') || u.includes('xhslink.com')) return 'xiaohongshu'
  if (u.includes('bilibili.com') || u.includes('b23.tv')) return 'bilibili'
  return 'other'
}

/** 视频复刻可解析/可复刻的平台：页面提示用 */
export const VIDEO_CLONE_PLATFORM_HINT =
  '支持抖音 / 快手 / 小红书 / B站；粘贴后自动识别，其他平台可尝试解析。'
