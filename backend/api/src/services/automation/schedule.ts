import { db } from '../../db.js'
import { nowIso } from '../../ids.js'
import { listTenants, getRawUser } from '../../control.js'
import { runWithTenant } from '../../tenant.js'
import { collectAll } from '../analytics.js'
import { purgeOldTrends } from './engagement.js'
import { purgeOldVideos, purgeRenderTemp } from '../video-retention.js'

/**
 * 后台调度器：只剩数据回收（30min）与过期素材/爆款清理（6h）。
 *
 * 曾经的「批量生产」「定时计划」与「榜单定时采集（2h）」都已从产品中下线（页面与接口一并删除），
 * 这里的定时轮询也一起去掉——留着的风险不是多几行代码，而是库里已有的
 * 旧计划行仍会被扫到并自动出片：用户既看不到、也停不掉。
 * 旧表（schedules / batch_jobs / market_cache）运行期已不再读写，存量数据可手动清理。
 */

interface SchedulerState {
  running: boolean
  lastTickAt: string | null
  lastAnalyticsAt: string | null
  lastRetentionAt: string | null
}

const state: SchedulerState = {
  running: false,
  lastTickAt: null,
  lastAnalyticsAt: null,
  lastRetentionAt: null,
}
const timers: Array<ReturnType<typeof setInterval>> = []

function activeTenantIds(): string[] {
  // 调度器只看真正可用的账号：管理员停用后不得再跑该用户的后台任务
  return listTenants().filter((tenant) => {
    if (tenant.status !== 'active') return false
    return getRawUser(tenant.user_id)?.status === 'active'
  }).map((tenant) => tenant.user_id)
}

/**
 * 正在回收中的租户。
 *
 * 上一版是 fire-and-forget：每 30 分钟无脑对每个租户起一次 collectAll()，
 * 大账号一轮回收可能超过 30 分钟，于是同一租户会有两条采集链并行 ——
 * 重复写 analytics_snapshots、触发平台限流、互相覆盖统计。
 * bot-scheduler 早就有同样的 busy 锁，这里对齐。
 */
const inflight = new Set<string>()

function tickAnalytics(): void {
  state.lastTickAt = nowIso()
  for (const userId of activeTenantIds()) {
    if (inflight.has(userId)) {
      console.warn(`[automation] 用户 ${userId} 上一轮数据回收还没结束，跳过本轮`)
      continue
    }
    inflight.add(userId)
    try {
      void runWithTenant(userId, () => collectAll())
        .then((result) => {
          if (result.failed) console.warn(`[automation] 用户 ${userId} 数据回收失败 ${result.failed} 项：${result.errors.join('；')}`)
          state.lastAnalyticsAt = nowIso()
        })
        .catch((error) => console.warn(`[automation] 用户 ${userId} 数据回收异常`, error))
        .finally(() => inflight.delete(userId))
    } catch (error) {
      // runWithTenant 在进入任务体前抛错（租户停用/库打不开）时也要解锁，否则该租户永久跳过
      inflight.delete(userId)
      console.warn(`[automation] 用户 ${userId} 数据回收启动失败`, error)
    }
  }
}

/**
 * 保留清理：爆款库记录 + 成片文件（按「成片保留天数」，默认 30 天）+ 渲染临时文件。
 * 6h 跑一次足够（保留单位是天），启动 1 分钟后补跑一次，避免重启后长时间不清理。
 *
 * 临时文件清理是异步的（目录可能有上万个分镜，同步遍历会卡事件循环），所以本函数是 async。
 */
async function tickRetention(): Promise<void> {
  for (const userId of activeTenantIds()) {
    try {
      const removed = runWithTenant(userId, () => purgeOldTrends())
      if (removed > 0) console.log(`[automation] 用户 ${userId} 清理过期爆款 ${removed} 条`)
    } catch (error) {
      console.warn(`[automation] 用户 ${userId} 爆款清理失败`, error)
    }
    try {
      // 成片清理也逐租户跑：库按租户隔离，文件也落在各自目录下
      const videos = runWithTenant(userId, () => purgeOldVideos())
      if (videos.removed > 0) {
        console.log(`[automation] 用户 ${userId} 清理过期成片 ${videos.removed} 条（文件 ${videos.files} 个）`)
      }
    } catch (error) {
      console.warn(`[automation] 用户 ${userId} 成片清理失败`, error)
    }
  }
  // 渲染临时目录是全局的（进程级 tmp），不在租户上下文里，跑一次即可
  try {
    const tmp = await purgeRenderTemp()
    if (tmp > 0) console.log(`[automation] 清理渲染临时文件 ${tmp} 个`)
  } catch (error) {
    console.warn('[automation] 渲染临时文件清理失败', error)
  }
  state.lastRetentionAt = nowIso()
}

/** 幂等启动：30min 回收一次数据 + 6h 清理一次过期爆款 */
export function startAutomationScheduler(): void {
  if (state.running) return
  state.running = true
  timers.push(setInterval(tickAnalytics, 30 * 60_000))
  // tickRetention 是 async：定时器不会等它，异常必须自己兜住（内部已有 try/catch，
  // 这里再兜一层，防止未来加的逻辑漏了 try 变成 unhandled rejection 打崩进程）
  timers.push(setInterval(() => { void tickRetention().catch((e) => console.warn('[automation] 保留清理异常', e)) }, 6 * 60 * 60_000))
  for (const timer of timers) timer.unref()
  const boot = setTimeout(() => { void tickRetention().catch((e) => console.warn('[automation] 保留清理异常', e)) }, 60_000)
  boot.unref()
}

export function stopAutomationScheduler(): void {
  for (const timer of timers) clearInterval(timer)
  timers.length = 0
  state.running = false
}

export function getAutomationStatus(): {
  schedulerRunning: boolean
  lastTickAt: string | null
  workers: { analytics: string | null }
  queueDepth: number
} {
  const queueDepth = Number((db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'queued'").get() as any).n) || 0
  return {
    schedulerRunning: state.running,
    lastTickAt: state.lastTickAt,
    workers: {
      analytics: state.lastAnalyticsAt,
    },
    queueDepth,
  }
}
