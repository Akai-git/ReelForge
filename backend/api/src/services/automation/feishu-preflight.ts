import { listEntities } from '../../modules/data/index.js'
import { normalizeTrendPlatform, trendLoginState } from './engagement.js'
import { WEB_PUBLISH_PLATFORMS, webLoginStatus } from './publish-web.js'
import { healPublishFromCollect } from './login-unified.js'

export interface PreflightItem {
  /** 检查项：hotspot / publish / feishu */
  kind: 'hotspot' | 'publish' | 'feishu'
  platform: string
  label: string
  ok: boolean
  /** 一句话结论：连上了 / 为什么连不上 */
  reason: string
  /** 修复建议：告诉用户去哪儿开什么，避免只看到一句英文报错 */
  fix?: string
  /** 需要用户动手的动作：login=去扫码登录（前端渲染成可点的链接） */
  action?: 'login'
}

/** 平台显示名：只保留在用的 3 个平台（TikTok / 视频号已下线） */
export const PLATFORM_LABEL: Record<string, string> = {
  douyin: '抖音',
  xiaohongshu: '小红书',
  kuaishou: '快手',
}

export function platformLabel(platform: string): string {
  return PLATFORM_LABEL[platform] || platform
}

/** 采集内核支持关键词搜索的平台（榜单采集已下线，只有这三个平台有数据通道） */
const SEARCH_PLATFORMS = new Set(['douyin', 'xiaohongshu', 'kuaishou'])

const LOGIN_FIX = (label: string) => `到「设置 → 采集账号登录」扫码登录${label}，登录后才能按关键词搜爆款`

/**
 * 单个采集平台连通性。
 *
 * 榜单采集已下线，只剩「关键词搜爆款」一条通道（走内嵌的 OpenMediaCrawl），
 * 所以判定标准就是：这个平台有没有搜索通道 + 采集内核在该平台是否已登录。
 */
export async function checkHotspotPlatform(rawPlatform: string): Promise<PreflightItem> {
  const platform = normalizeTrendPlatform(rawPlatform)
  const label = platformLabel(platform)
  const base = { kind: 'hotspot' as const, platform, label }

  if (!SEARCH_PLATFORMS.has(platform)) {
    return {
      ...base,
      ok: false,
      reason: `「${label}」没有关键词搜索通道（榜单采集已下线，微博/知乎/B站/头条/百度都拿不到数据）`,
      fix: '把机器人勾选的采集平台改成 抖音 / 小红书 / 快手',
    }
  }

  const login = await trendLoginState(platform)
  if (!login.logged) {
    return {
      ...base,
      ok: false,
      action: 'login',
      reason: `采集内核未登录${label}，搜索会直接返回空`,
      fix: LOGIN_FIX(label),
    }
  }
  return {
    ...base,
    ok: true,
    reason: `采集内核已登录${login.who ? `（${login.who}）` : ''}，可按关键词搜爆款`,
  }
}

/**
 * 单个发布平台连通性。
 * 判定标准就是「能不能真的发出去」的前置条件：网页版登录态有效 + 有可用发布账号。
 * 登录态检查会真调一次 Python worker 的 login-check，比只读本地 cookie 文件可靠。
 */
export async function checkPublishPlatform(rawPlatform: string): Promise<PreflightItem> {
  const platform = normalizeTrendPlatform(rawPlatform)
  const label = platformLabel(platform)
  const base = { kind: 'publish' as const, platform, label }

  if (!WEB_PUBLISH_PLATFORMS.includes(platform)) {
    return { ...base, ok: false, reason: '该平台暂不支持浏览器自动发布', fix: `发布平台只支持 ${WEB_PUBLISH_PLATFORMS.map(platformLabel).join(' / ')}` }
  }

  let accounts: Array<Record<string, any>> = []
  try {
    accounts = listEntities('publish_accounts', { where: 'platform = ?', params: [platform], page: 1, pageSize: 5 }).list
  } catch {
    accounts = []
  }

  try {
    const status: any = await webLoginStatus(platform)
    let loggedIn = !!status?.logged_in
    if (!loggedIn) {
      // 登录一次两用：发布快照缺失但采集侧已登录时，先自动导一次再下结论，
      // 否则会出现「设置页显示已登录、开跑前检查说没登录」的自相矛盾。
      const synced = await healPublishFromCollect(platform)
      loggedIn = synced
    }
    if (!loggedIn) {
      return {
        ...base,
        ok: false,
        reason: '账号未登录（或登录态已过期）',
        fix: '到「设置 → 账号登录」登录该平台；一次登录同时服务采集与发布',
      }
    }
    return {
      ...base,
      ok: true,
      reason: accounts.length ? `登录态有效（${accounts.length} 个发布账号）` : '登录态有效（发布走网页版登录态，不需要额外账号记录）',
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '发布服务不可用'
    return {
      ...base,
      ok: false,
      reason: `发布服务检查失败：${message}`,
      fix: '确认本地发布 worker（social-auto-upload / Playwright）已启动，再重新测试',
    }
  }
}

export interface PreflightResult {
  ok: boolean
  items: PreflightItem[]
  /** 只有失败项，报警卡片直接读这份 */
  problems: PreflightItem[]
  checkedAt: string
}

/**
 * 整套流程前检查。
 * includeFeishu 只在流程门禁里开：页面上的「测试连通性」按钮不该顺带检查飞书凭证，
 * 那部分在「编辑配置 → 连接自检」里已经有更细的分步结果。
 */
export async function runPreflight(input: {
  hotspotPlatforms?: string[]
  publishPlatforms?: string[]
}): Promise<PreflightResult> {
  const hotspot = (input.hotspotPlatforms || []).filter(Boolean)
  const publish = (input.publishPlatforms || []).filter(Boolean)
  const items = await Promise.all([
    ...hotspot.map((p) => checkHotspotPlatform(p)),
    ...publish.map((p) => checkPublishPlatform(p)),
  ])
  const problems = items.filter((i) => !i.ok)
  return { ok: problems.length === 0, items, problems, checkedAt: new Date().toISOString() }
}

/** 平台标签有序输出，报警卡片里一行一个平台，方便用户直接指出「就是它连不上」 */
export function summarizeProblems(problems: PreflightItem[]): string[] {
  return problems.map((p) => {
    const head = `${p.kind === 'hotspot' ? '采集' : '发布'} · ${p.label}：${p.reason}`
    // 修复建议要带进报警卡片：只写「连不上」，收卡片的人不知道下一步该干嘛
    return p.fix ? `${head}。${p.fix}` : head
  })
}
