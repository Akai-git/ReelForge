import { runWithTenant } from '../tenant.js'
import { listTenants } from '../control.js'

let timer: NodeJS.Timeout | null = null

async function tickTenant(): Promise<void> {
  // 卡片里选了「定时发送」的那批：到点就发，与机器人何时开始跑无关
  try {
    const { publishDueScheduledRuns } = await import('./automation/feishu-pipeline.js')
    const sent = await publishDueScheduledRuns()
    if (sent) console.log(`[bot-scheduler] 定时发布 ${sent} 条`)
  } catch (error) {
    console.warn('[bot-scheduler] 定时发布失败：', error instanceof Error ? error.message : error)
  }
}

/** 启动：30 秒一轮，跨租户扫；单租户失败不影响其它租户 */
export function startBotScheduler(): NodeJS.Timeout {
  if (timer) return timer
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      for (const tenant of listTenants()) {
        if (tenant.status !== 'active') continue
        try {
          await runWithTenant(tenant.user_id, () => tickTenant())
        } catch (error) {
          console.warn('[bot-scheduler] 租户执行失败：', error instanceof Error ? error.message : error)
        }
      }
    } finally {
      busy = false
    }
  }
  void tick()
  timer = setInterval(() => void tick(), 30_000)
  return timer
}
