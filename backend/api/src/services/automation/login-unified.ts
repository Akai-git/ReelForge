import { ApiError } from '../../response.js'
import {
  loginInfo as collectLoginInfo,
  loginLogout as collectLoginLogout,
} from '../../modules/analysis/index.js'
import { webLoginInfo, webLoginImport, webLoginLogout } from './publish-web.js'
import { trendLoginState } from './engagement.js'
import { currentUserId } from '../../tenant.js'

export interface UnifiedCardMeta {
  /** 卡片 id，前端 LOGIN_CARDS 与之一致 */
  id: string
  label: string
  /** 采集侧平台名（OpenMediaCrawl，缩写：xhs / douyin / kuaishou） */
  collectId: string
  /** 发布侧平台名（social-auto-upload，全称：xiaohongshu / douyin / kuaishou） */
  publishId: string
}

/** 采集 + 发布两条链路都通的平台；1688 只有选品登录，不在这里 */
export const UNIFIED_CARDS: UnifiedCardMeta[] = [
  { id: 'douyin', label: '抖音', collectId: 'douyin', publishId: 'douyin' },
  { id: 'xiaohongshu', label: '小红书', collectId: 'xhs', publishId: 'xiaohongshu' },
  { id: 'kuaishou', label: '快手', collectId: 'kuaishou', publishId: 'kuaishou' },
]

export function unifiedCard(id: string): UnifiedCardMeta {
  const card = UNIFIED_CARDS.find((c) => c.id === id)
  if (!card) throw new ApiError(400, `不支持的平台：${id}，目前支持：${UNIFIED_CARDS.map((c) => c.id).join(' / ')}`)
  return card
}

interface SyncResult {
  at: number
  ok: boolean
  cookies: number
  error: string
}

/** 导出结果缓存：成功 60s、失败 5min，轮询不至于反复拉起 python */
const SYNC_OK_TTL = 60_000
const SYNC_FAIL_TTL = 5 * 60_000
/**
 * key 必须带租户：这是模块级 Map，进程内所有租户共用。
 * 只按卡片 id 缓存会出现「A 租户导出成功 → 60 秒内 B 租户读到 A 的缓存、跳过自己的导出」，
 * B 的卡片显示已登录但发布侧没快照；失败的缓存还会跨租户压住重试 5 分钟。
 */
const syncState = new Map<string, SyncResult>()

function syncKey(cardId: string): string {
  // 后台/启动期没有租户上下文时退回全局 key（那时也不该有登录态操作）
  let userId = ''
  try { userId = currentUserId() } catch { userId = '__no_tenant__' }
  return `${userId}:${cardId}`
}

function errorText(error: any): string {
  return String(error?.message || error || '')
}

/**
 * 把采集登录态导出成发布侧 cookie 快照。force=true 时无视缓存（用户手动点「立即同步」用）。
 * 失败不抛异常：调用方多在状态轮询里，抛出去会把「采集正常」一起打成报错。
 */
export async function syncPublish(
  id: string,
  opts: { force?: boolean } = {},
): Promise<{ ok: boolean; cookies: number; error: string; cached: boolean }> {
  const card = unifiedCard(id)
  const key = syncKey(card.id)
  const last = syncState.get(key)
  if (last && !opts.force) {
    const ttl = last.ok ? SYNC_OK_TTL : SYNC_FAIL_TTL
    if (Date.now() - last.at < ttl) return { ...last, cached: true }
  }
  let result: SyncResult
  try {
    const res: any = await webLoginImport(card.publishId)
    result = { at: Date.now(), ok: true, cookies: Number(res?.cookies || 0), error: '' }
  } catch (error) {
    // worker 依赖没装、登录态是旧 schema 都会走到这里；采集那边仍然是能用的
    result = { at: Date.now(), ok: false, cookies: 0, error: errorText(error) || '导出发布登录态失败' }
  }
  syncState.set(key, result)
  return { ...result, cached: false }
}

/**
 * 统一登录态：一张卡一条状态。
 * 采集已登录但发布侧没快照时，顺手在后台补一次导出（不阻塞本次响应）。
 */
export async function unifiedLoginInfo(): Promise<any> {
  const [collectRes, publishRes] = await Promise.allSettled([collectLoginInfo(), webLoginInfo()])

  const collect: Record<string, any> = {}
  const publish: Record<string, any> = {}
  if (collectRes.status === 'fulfilled') {
    for (const p of ((collectRes.value as any)?.platforms || [])) collect[String(p?.id || '')] = p
  }
  if (publishRes.status === 'fulfilled') {
    for (const p of ((publishRes.value as any)?.platforms || [])) publish[String(p?.id || '')] = p
  }

  const cards = UNIFIED_CARDS.map((c) => {
    const col = collect[c.collectId] || null
    const pub = publish[c.publishId] || null
    const loggedIn = Boolean(col?.logged_in)
    // 采集登录有效但发布快照缺失 → 后台补齐，前端不用再点「复用」
    if (loggedIn && !pub?.logged_in) void syncPublish(c.id).catch(() => {})
    const sync = syncState.get(syncKey(c.id))
    return {
      id: c.id,
      label: c.label,
      logged_in: loggedIn,
      user: col?.user || null,
      methods: Array.isArray(col?.methods) ? col.methods : [],
      /** 发布侧 cookie 快照是否就绪：仅作提示，不参与登录/未登录判定 */
      publish_ready: Boolean(pub?.logged_in),
      publish_expires_at: pub?.expires_at || '',
      publish_hint: pub?.hint || '',
      /** 最近一次导出失败的原因（原样给用户看，比「同步失败」有用得多） */
      publish_sync_error: sync && !sync.ok ? sync.error : '',
    }
  })

  return {
    cards,
    home: (collectRes.status === 'fulfilled' ? (collectRes.value as any)?.home : '') || '',
    collectError: collectRes.status === 'rejected' ? errorText(collectRes.reason) || '采集内核暂不可用' : '',
    publishError: publishRes.status === 'rejected' ? errorText(publishRes.reason) || '网页版发布服务暂不可用' : '',
  }
}

/**
 * 发布侧登录态自愈：发布快照缺失但采集已登录时，从采集登录态导出一份。
 * 统一登录之后两边本就是同一批 cookie，这里只是把「还没导出」补上，
 * 避免检查 / 定时任务在用户「只登了一次」的情况下误报未登录。
 *
 * 入参用发布侧平台名（douyin / xiaohongshu / kuaishou），飞书预检与手动流程都按这套命名。
 */
export async function healPublishFromCollect(platform: string): Promise<boolean> {
  const card = UNIFIED_CARDS.find((c) => c.publishId === platform)
  if (!card) return false
  try {
    // 先看采集侧是否真的登录了：没登录就没必要拉起 worker 白试一次
    const col = await trendLoginState(platform)
    if (!col.logged) return false
    const res = await syncPublish(card.id, { force: true })
    return res.ok
  } catch {
    return false
  }
}

/** 退出登录：采集与发布一起清（同一份 cookie，留着任何一半都会让状态自相矛盾） */
export async function unifiedLogout(id: string): Promise<any> {
  const card = unifiedCard(id)
  const errors: string[] = []
  let collectError = ''
  try {
    await collectLoginLogout(card.collectId)
  } catch (error) {
    collectError = errorText(error)
    errors.push(`采集：${collectError}`)
  }
  try {
    await webLoginLogout(card.publishId)
  } catch (error) {
    errors.push(`发布：${errorText(error)}`)
  }
  syncState.delete(syncKey(card.id))
  // 采集侧是权威口径：它没退掉就还是「已登录」，必须如实报错，别让前端弹「已退出」
  if (collectError) throw new ApiError(502, `退出登录失败：${collectError}`)
  // 发布侧失败可容忍：下次登录会整份覆盖，且发布时会重新导出
  return { ok: true, partial: errors }
}
