import type { PublishPlatformId } from '@/types'

/**
 * 平台名称统一映射：所有页面（看板、卡片、监控表、发布面板）统一取这里。
 * 单一数据源，避免 types / constants / store 三处定义漂移。
 *
 * 已下线：TikTok 与视频号（2026-12）。两个平台各缺一条链路，按需求整块移除。
 */
export const PLATFORM_NAMES: Record<PublishPlatformId, string> = {
  douyin: '抖音',
  xiaohongshu: '小红书',
  kuaishou: '快手',
}

/** 本项目实际使用的发布平台（3 个），所有平台选择器都从这里取 */
export const ACTIVE_PLATFORMS: PublishPlatformId[] = ['douyin', 'xiaohongshu', 'kuaishou']
