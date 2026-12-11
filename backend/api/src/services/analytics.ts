import { db, parseJson } from '../db.js'
import { decrypt } from '../crypto.js'
import { newId, nowIso } from '../ids.js'
import { ApiError } from '../response.js'
import { assertSafeOutboundUrl, safeFetch } from '../security.js'
import { currentUserId, runWithTenant } from '../tenant.js'
import { insertEntity, listEntities, updateEntity } from '../modules/data/index.js'
import { createTask, updateTask, type TaskRecord } from '../modules/jobs/index.js'
import type { Credential } from '../modules/jobs/index.js'
import { num, rowsOf } from './automation/engagement.js'

/**
 * 数据回收：只从已连接账号配置的平台数据接口取真实指标。
 * 没有凭证 / 接口不可达一律记 failed 并留日志，绝不生成占位数字。
 */

interface AnalyticsOverview {
  totals: { views: number; likes: number; comments: number; gmv: number }
  series: Array<{ date: string; views: number; likes: number; comments: number; gmv: number }>
  videoCount: number
  platformBreakdown: Array<{ platform: string; views: number; gmv: number }>
}

interface AccountCollectResult {
  accountId: string
  platform: string
  status: 'ok' | 'failed'
  snapshots: number
  error?: string
}

interface CollectResult {
  accounts: number
  collected: number
  failed: number
  snapshots: number
  errors: string[]
  details: AccountCollectResult[]
}

async function fetchJson(url: string, headers: Record<string, string>): Promise<any> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const res = await safeFetch(url, { signal: controller.signal, headers: { Accept: 'application/json', ...headers } })
    if (!res.ok) throw new ApiError(502, `平台数据接口 HTTP ${res.status}`)
    return await res.json()
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof Error && error.name === 'AbortError') throw new ApiError(504, '平台数据接口超时')
    throw new ApiError(502, error instanceof Error ? error.message : '平台数据接口不可用')
  } finally {
    clearTimeout(timer)
  }
}

/** 凭证可能是密文（growth 路由用 crypto.encrypt 写入），取不到就明确失败 */
function readCredential(account: Record<string, any>): Credential {
  const raw = account.data?.credential ?? account.credential
  if (!raw) return {}
  if (typeof raw === 'string') {
    try {
      return parseJson<Credential>(decrypt(raw), {})
    } catch {
      throw new ApiError(400, '账号凭证解密失败，请重新连接账号')
    }
  }
  if (typeof raw === 'object') return raw as Credential
  return {}
}

/** 回收单个账号：接口地址与令牌都来自账号自身配置，缺一就失败 */
async function collectAccount(account: Record<string, any>): Promise<AccountCollectResult> {
  const accountId = String(account.id)
  const platform = String(account.platform || '')
  const fail = (error: string): AccountCollectResult => {
    console.warn(`[analytics] 账号 ${accountId}(${platform}) 数据采集失败：${error}`)
    return { accountId, platform, status: 'failed', snapshots: 0, error }
  }
  try {
    const credential = readCredential(account)
    const apiUrl = String(credential.dataApiUrl || credential.apiBaseUrl || account.data?.dataApiUrl || '')
    const token = String(credential.accessToken || credential.token || account.data?.accessToken || '')
    if (!apiUrl || !token) return fail('账号未配置平台数据接口地址或访问令牌')
    // 与模型/OAuth 出站请求一致：拒绝内网、环回、云元数据与非标端口（SSRF）
    assertSafeOutboundUrl(apiUrl)

    const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
    if (credential.openId) headers['X-Open-Id'] = String(credential.openId)
    const payload = await fetchJson(apiUrl, headers)
    const rows = rowsOf(payload)
    if (rows.length === 0) return fail('平台数据接口没有返回任何记录')

    const capturedAt = nowIso()
    let inserted = 0
    for (const row of rows) {
      const videoId = String(row.videoId ?? row.video_id ?? row.itemId ?? row.item_id ?? row.aweme_id ?? '')
      const item = {
        id: String(row.id ?? newId('snap')),
        videoId,
        platform,
        views: num(row.views ?? row.playCount ?? row.play_count),
        likes: num(row.likes ?? row.diggCount ?? row.digg_count),
        comments: num(row.comments ?? row.commentCount ?? row.comment_count),
        shares: num(row.shares ?? row.shareCount ?? row.share_count),
        gmv: num(row.gmv ?? row.gmvAmount ?? row.amount),
        capturedAt: String(row.capturedAt ?? row.captured_at ?? capturedAt),
        accountId,
        raw: row,
      }
      try {
        insertEntity('analytics_snapshots', item, item.id)
      } catch (error) {
        // 同一条快照重复回收时更新已有记录，不重复计数
        if (error instanceof ApiError && error.code === 409) {
          const { id: _id, ...patch } = item
          void _id
          updateEntity('analytics_snapshots', item.id, patch)
        } else throw error
      }
      inserted += 1
    }
    return { accountId, platform, status: 'ok', snapshots: inserted }
  } catch (error) {
    return fail(error instanceof Error ? error.message : '数据采集失败')
  }
}

/** 全部已连接账号的采集入口；调度器与手动 collect 共用 */
export async function collectAll(): Promise<CollectResult> {
  const accounts = listEntities('publish_accounts', {
    where: 'connected = ?', params: [1],
    page: 1,
    pageSize: 100,
  }).list
  const details: AccountCollectResult[] = []
  for (const account of accounts) {
    details.push(await collectAccount(account))
  }
  const failed = details.filter((d) => d.status === 'failed')
  return {
    accounts: accounts.length,
    collected: details.length - failed.length,
    failed: failed.length,
    snapshots: details.reduce((sum, d) => sum + d.snapshots, 0),
    errors: failed.map((d) => `${d.accountId}(${d.platform}): ${d.error || '未知错误'}`),
    details,
  }
}

/** 手动触发回收：使用 tasks 已支持的 analytics kind，purpose/stage 仅作阶段标记 */
export function startCollectTask(): TaskRecord {
  const userId = currentUserId()
  const task = createTask({ kind: 'analytics', data: { purpose: 'analytics', stage: 'queued' } })
  setTimeout(() => {
    void (async () => {
      try {
        await runWithTenant(userId, async () => {
          updateTask(task.id, { status: 'running', progress: 10, data: { purpose: 'analytics', stage: 'collecting' } })
          try {
            const result = await collectAll()
            const noDataAtAll = result.snapshots === 0 && (result.failed > 0 || result.accounts === 0)
            updateTask(task.id, {
              status: noDataAtAll ? 'failed' : 'completed',
              progress: 100,
              error: noDataAtAll
                ? `没有回收到任何真实数据（账号 ${result.accounts} 个，失败 ${result.failed} 个）：${result.errors.join('；') || '没有可采集的已连接账号'}`
                : undefined,
              data: { purpose: 'analytics', stage: 'done', result },
            })
          } catch (error) {
            updateTask(task.id, {
              status: 'failed',
              progress: 100,
              error: error instanceof Error ? error.message : '数据回收失败',
              data: { purpose: 'analytics', stage: 'done' },
            })
          }
        })
      } catch (error) {
        console.error('[analytics] 回收任务执行失败', error)
      }
    })()
  }, 0)
  return task
}

function sumRow(row: any): { views: number; likes: number; comments: number; gmv: number } {
  return {
    views: num(row?.views),
    likes: num(row?.likes),
    comments: num(row?.comments),
    gmv: num(row?.gmv),
  }
}

/** 从快照表聚合真实指标，没有数据的日期记 0，不补造浏览量/GMV */
export function getOverview(days: number): AnalyticsOverview {
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString()
  const totalsRow = db.prepare(`
    SELECT SUM(views) AS views, SUM(likes) AS likes, SUM(comments) AS comments, SUM(gmv) AS gmv
    FROM analytics_snapshots WHERE captured_at >= ?
  `).get(cutoff) as any
  const seriesRows = db.prepare(`
    SELECT substr(captured_at, 1, 10) AS date,
           SUM(views) AS views, SUM(likes) AS likes, SUM(comments) AS comments, SUM(gmv) AS gmv
    FROM analytics_snapshots WHERE captured_at >= ?
    GROUP BY substr(captured_at, 1, 10) ORDER BY date ASC
  `).all(cutoff) as any[]
  const videoCount = Number((db.prepare(
    "SELECT COUNT(DISTINCT video_id) AS n FROM analytics_snapshots WHERE captured_at >= ? AND video_id <> ''",
  ).get(cutoff) as any).n) || 0
  const platformRows = db.prepare(`
    SELECT platform, SUM(views) AS views, SUM(gmv) AS gmv
    FROM analytics_snapshots WHERE captured_at >= ?
    GROUP BY platform ORDER BY views DESC
  `).all(cutoff) as any[]

  const byDate = new Map(seriesRows.map((r) => [String(r.date), r]))
  const series: AnalyticsOverview['series'] = []
  const today = new Date()
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = new Date(today)
    day.setUTCDate(day.getUTCDate() - i)
    const date = day.toISOString().slice(0, 10)
    series.push({ date, ...sumRow(byDate.get(date)) })
  }

  return {
    totals: sumRow(totalsRow),
    series,
    videoCount,
    platformBreakdown: platformRows.map((r) => ({
      platform: String(r.platform || ''),
      views: num(r.views),
      gmv: num(r.gmv),
    })),
  }
}

export function listRecords(options: { platform?: string; page: number; pageSize: number }) {
  return listEntities('analytics_snapshots', {
    where: options.platform ? 'platform = ?' : undefined,
    params: options.platform ? [options.platform] : [],
    order: 'captured_at DESC',
    page: options.page,
    pageSize: options.pageSize,
  })
}

export function listVideoMetrics(videoId: string, page = 1, pageSize = 100) {
  return listEntities('analytics_snapshots', {
    where: 'video_id = ?',
    params: [videoId],
    order: 'captured_at ASC',
    page,
    pageSize,
  })
}

/** 调度器按 variant.videoId 汇总真实快照，没有快照就不写 metrics */
export function sumByVideoId(videoId: string): { count: number; views: number; likes: number; comments: number; shares: number; gmv: number; orders: number } {
  const row = db.prepare(`
    SELECT COUNT(*) AS n, SUM(views) AS views, SUM(likes) AS likes,
           SUM(comments) AS comments, SUM(shares) AS shares, SUM(gmv) AS gmv
    FROM analytics_snapshots WHERE video_id = ?
  `).get(videoId) as any
  const dataRows = db.prepare('SELECT data FROM analytics_snapshots WHERE video_id = ?').all(videoId) as Array<{ data: string }>
  const orders = dataRows.reduce((sum, r) => sum + num(parseJson<Record<string, any>>(r.data, {}).orders), 0)
  return {
    count: Number(row?.n) || 0,
    views: num(row?.views),
    likes: num(row?.likes),
    comments: num(row?.comments),
    shares: num(row?.shares),
    gmv: num(row?.gmv),
    orders,
  }
}
