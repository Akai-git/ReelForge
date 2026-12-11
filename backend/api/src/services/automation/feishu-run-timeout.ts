import { listTenants, getRawUser } from '../../control.js'
import { runWithTenant } from '../../tenant.js'
import { getSetting } from '../../db.js'
import { listEntities, updateEntity } from '../../modules/data/index.js'
import { normalizeReviewTtl, normalizeApprovalTimeoutAction, platformsForRatio } from '../feishu-bots.js'
import { syncLedgerRow, sendFeishuNotice, applyPublishChoice, CARD_PLATFORM_CHOICES } from './feishu-pipeline.js'
import { logFeishuEvent } from '../feishu-log.js'
import { writePoolRow } from './feishu-product-pool.js'

/** 选人物卡等待窗口：10 分钟 */
export const PROFILE_ACTION_TTL_MS = 10 * 60 * 1000
/** 兼容旧引用（历史上这个常量同时代表两张卡） */
export const RUN_ACTION_TTL_MS = PROFILE_ACTION_TTL_MS

/** 每轮巡检最多处理多少条，避免历史积压把一次巡检拖太久 */
const MAX_PER_SWEEP = 50

let sweepTimer: NodeJS.Timeout | null = null

interface ExpiredRun {
  id: string
  title: string
  kind: 'approval' | 'profile'
  ttlMinutes: number
  videoUrl: string
}

interface AutoPublishedRun {
  id: string
  title: string
  platforms: string[]
  timing: 'now' | 'scheduled'
  publishAt: string
  videoUrl: string
}

/** 当前租户下所有 run（分页读，量小） */
function readAllRuns(): Array<Record<string, any>> {
  const out: Array<Record<string, any>> = []
  for (let page = 1; page <= 50; page++) {
    const rows = listEntities('feishu_runs', { page, pageSize: 100 }).list
    if (!rows.length) break
    out.push(...rows)
  }
  return out
}

/** 终止一条 run：改状态、回写台账、回写产品池 */
async function expireRun(
  run: Record<string, any>,
  kind: 'approval' | 'profile',
  ttlMinutes: number,
): Promise<ExpiredRun> {
  const reason = kind === 'approval'
    ? `审批等待超时（${ttlMinutes} 分钟无人处理），视频已保留但未发布；可在审批中心「重新推送审批」或「重新生成」`
    : '选人物卡片超过 10 分钟无人处理，已自动终止（视频未生成）'

  updateEntity('feishu_runs', String(run.id), {
    // expired = 这一轮等待结束了，不是任务作废：成片仍在，可重推审批或重新生成
    status: 'expired',
    pendingKind: '',
    errorMessage: reason,
    terminatedAt: new Date().toISOString(),
  })

  // 台账：状态列如实写终止原因，人不至于在两个系统之间对不上账
  void syncLedgerRow(run, {
    状态: kind === 'approval' ? '待审批·超时' : '已终止·待选人物超时',
    失败原因: reason,
  })

  // 产品池：审批超时保留「是」（视频已产出，不该重跑）；
  // 选人物超时退回「否」（视频没产出，下一轮该重试）
  const poolRow = run.poolRow
  if (poolRow) {
    try {
      if (kind === 'approval') {
        await writePoolRow(poolRow, {
          note: `审批超时（${ttlMinutes} 分钟无人处理），成片已保留未发布；可在审批中心重新推送审批卡或重新生成`,
        })
      } else {
        await writePoolRow(poolRow, { generated: '否', note: '选人物超时（10 分钟无人处理），下一轮自动重试' })
      }
    } catch { /* 产品池回写失败不影响终止判定 */ }
  }

  return {
    id: String(run.id),
    title: String(run?.product?.title || run?.trendKeyword || run.id),
    kind,
    ttlMinutes,
    videoUrl: String(run.videoUrl || ''),
  }
}

/** 一条汇总卡说明本轮终止了哪些、为什么停、怎么恢复 */
async function notifyExpired(
  items: ExpiredRun[],
  published: AutoPublishedRun[],
): Promise<void> {
  if (!items.length && !published.length) return
  const approvals = items.filter((i) => i.kind === 'approval')
  const profiles = items.filter((i) => i.kind === 'profile')
  const lines: string[] = []

  if (published.length) {
    lines.push(`**超时按配置自动发布 ${published.length} 条**：已走浏览器上传；若某平台未上线，请到发布记录重试。`)
    for (const p of published.slice(0, 5)) {
      lines.push(`· ${p.title} → ${p.platforms.join('、')}${p.timing === 'scheduled' ? `（计划 ${p.publishAt}）` : ''}${p.videoUrl ? `（成片：[点此查看](${p.videoUrl})）` : ''}`)
    }
  }

  if (approvals.length) {
    const ttlSet = Array.from(new Set(approvals.map((a) => a.ttlMinutes))).sort((a, b) => a - b)
    const ttlText = ttlSet.length === 1 ? `${ttlSet[0]} 分钟` : `${ttlSet.join(' / ')} 分钟`
    lines.push(`**审批超时 ${approvals.length} 条**：视频已生成但 ${ttlText} 内没人审批，已**挂起等待（没有发布）**。`)
    for (const a of approvals.slice(0, 5)) {
      lines.push(`· ${a.title}${a.videoUrl ? `（成片：[点此查看](${a.videoUrl})）` : ''}`)
    }
    lines.push('恢复办法：到「审批中心」对这条点「重新推送审批」；对成片不满意就点「重新生成」。成片和产品池里的视频链接都保留着。')
  }
  if (profiles.length) {
    lines.push(`**选人物超时 ${profiles.length} 条**：没选人物形象 / 音色，**视频没有生成**。`)
    for (const p of profiles.slice(0, 5)) lines.push(`· ${p.title}`)
    lines.push('恢复办法：在产品池把该行「是否生成视频」保持「否」，下一轮会自动重试（建议先把人物/音色配好，就不会再卡这一步）。')
  }
  if (items.length + published.length > 10) lines.push(`（本次共 ${items.length + published.length} 条，只列出前几条）`)

  const title = published.length && !items.length
    ? `⏰ 审批超时 ${published.length} 条，已按配置自动发布`
    : items.length
      ? `⏰ 审批/选人物等待超时：挂起 ${items.length} 条${published.length ? `，自动发布 ${published.length} 条` : ''}`
      : `⏰ 等待人工处理超时`
  try {
    await sendFeishuNotice({
      title,
      template: published.length ? 'orange' : 'red',
      lines,
    })
  } catch { /* 提醒发不出去也不能让巡检崩 */ }
}

/** 仍在进行中 / 等待人工处理的状态：这批还没走完，不参与终批汇总 */
const ACTIVE_BATCH_STATUSES = new Set([
  'queued', 'generating', 'review', 'awaiting_profile', 'publishing', 'scheduled',
])
/** 验证模式 / 验证完成：不进发布汇总 */
const SKIP_BATCH_STATUSES = new Set(['verify', 'verify_done'])
/** 已汇总过的台账表 ID，避免每轮巡检重复推送 */
const summarizedBatches = new Set<string>()

function runTitle(run: Record<string, any>): string {
  return String(run?.product?.title || run?.trendKeyword || run.id)
}

function runHasLiveTarget(run: Record<string, any>): boolean {
  return Array.isArray(run.targets) && run.targets.some((t) => String(t?.url || '').trim())
}

/**
 * 整批未发布汇总：按台账表分组，组内没有进行中 run 后，列出未发布（没有任何目标上线）的商品，
 * 回写台账 / 商品库并推送一张汇总卡。每个台账表只汇总一次（进程内去重）。
 */
export async function summarizeFinishedBatches(): Promise<void> {
  const runs = readAllRuns()
  const byTable = new Map<string, Array<Record<string, any>>>()
  for (const run of runs) {
    const status = String(run.status || '')
    if (SKIP_BATCH_STATUSES.has(status)) continue
    const key = String(run.bitableTableId || '') || String(run.id)
    const list = byTable.get(key) || []
    list.push(run)
    byTable.set(key, list)
  }

  for (const [tableId, list] of byTable) {
    if (summarizedBatches.has(tableId)) continue
    if (list.some((r) => ACTIVE_BATCH_STATUSES.has(String(r.status || '')))) continue

    const unpublished = list.filter((r) => !runHasLiveTarget(r))
    summarizedBatches.add(tableId)
    if (!unpublished.length) continue

    // 回写：台账标未发布；商品库备注说明成片保留但未发布
    for (const run of unpublished) {
      try {
        void syncLedgerRow(run, { 状态: '未发布', 失败原因: '本轮审批/发布未成功，成片保留在商品库与台账' })
      } catch { /* 台账回写失败不影响汇总 */ }
      const poolRow = run.poolRow
      if (poolRow) {
        try {
          await writePoolRow(poolRow, { note: '本轮未发布：审批/发布未成功，成片保留在商品库与台账，可在审批中心重新推送' })
        } catch { /* 商品库回写失败不影响汇总 */ }
      }
    }

    const lines: string[] = [
      `**本轮共 ${list.length} 条，未发布 ${unpublished.length} 条**：以下商品成片已生成，但没有成功上传到任何平台。`,
    ]
    for (const run of unpublished.slice(0, 10)) {
      const videoUrl = String(run.videoUrl || '')
      lines.push(`· ${runTitle(run)}${videoUrl ? `（成片：[点此查看](${videoUrl})）` : ''}`)
    }
    if (unpublished.length > 10) lines.push(`（其余 ${unpublished.length - 10} 条见台账表）`)
    lines.push('处理：到「审批中心」重新推送审批；发布失败的可在发布记录里重试。')

    try {
      await sendFeishuNotice({ title: `📋 整批未发布汇总：${unpublished.length} 条未上传`, template: 'orange', lines })
    } catch { /* 通知发不出不影响汇总落库 */ }
  }
}

/** 扫一遍所有租户，把超时的 run 按配置挂起或自动发布 */
export async function sweepExpiredFeishuRuns(): Promise<void> {
  for (const tenant of listTenants()) {
    if (tenant.status !== 'active') continue
    if (getRawUser(tenant.user_id)?.status !== 'active') continue
    try {
      await runWithTenant(tenant.user_id, async () => {
        const now = Date.now()
        const expired: ExpiredRun[] = []
        const published: AutoPublishedRun[] = []
        const runs = readAllRuns()
        // 机器人配置：审批窗口默认值 + 超时处理方式（hold 挂起 / publish 自动发）
        const cfg = getSetting('feishu', {}) as Record<string, any>
        const autoPublish = normalizeApprovalTimeoutAction(cfg.approvalTimeoutAction) === 'publish'
        const cfgPlatforms = (Array.isArray(cfg.platforms) ? cfg.platforms : [])
          .map((p: unknown) => String(p || ''))
          .filter((p: string) => CARD_PLATFORM_CHOICES.some((c) => c.value === p))

        for (const run of runs) {
          if (expired.length + published.length >= MAX_PER_SWEEP) break
          const status = String(run.status || '')
          const kind: 'approval' | 'profile' | '' =
            status === 'review' ? 'approval'
              : status === 'awaiting_profile' ? 'profile'
                : ''
          if (!kind) continue

          // 审批窗口按 run 上记录的时长（进 review 时写入），缺省回落机器人配置
          const ttlMinutes = kind === 'approval'
            ? normalizeReviewTtl(run.reviewTtlMinutes ?? cfg.reviewTtlMinutes)
            : PROFILE_ACTION_TTL_MS / 60_000
          const ttlMs = ttlMinutes * 60_000

          // pendingAt 缺失（历史数据）时退回用 updatedAt 兜底，避免老 run 永远不被清理
          const since = String(run.pendingAt || run.updatedAt || run.createdAt || '')
          const at = new Date(since).getTime()
          if (!Number.isFinite(at) || now - at < ttlMs) continue

          // 超时按配置自动发布：只有审批卡、且机器人配了「publish」、且有可用平台时才走。
          // applyPublishChoice 会真实上传（立即直接发，定时落 scheduled 到点再发）；
          // 失败就退回「挂起」，绝不能因为发布失败把这条当成已处理而丢成片。
          if (kind === 'approval' && autoPublish) {
            // 平台还要过画幅这一关：3:4 的成片配了「自动发抖音」也发不出去，
            // 过滤后为空就干脆不自动发，落到下面的 expireRun 挂起，人还能重新处理
            const ratioAllowed = platformsForRatio(run.videoRatio)
            const rawPlatforms = Array.isArray(run.publishPlatforms) && run.publishPlatforms.length
              ? run.publishPlatforms
              : cfgPlatforms
            const platforms = rawPlatforms
              .map((p: unknown) => String(p || ''))
              .filter((p: string) => ratioAllowed.includes(p))
            if (platforms.length) {
              try {
                const timing = String(run.publishTiming || cfg.publishTiming || 'now') === 'scheduled' ? 'scheduled' : 'now'
                const publishAt = String(run.publishAt || cfg.publishAt || '20:00')
                await applyPublishChoice(run.id, { platforms, timing, publishAt })
                published.push({
                  id: String(run.id),
                  title: String(run?.product?.title || run?.trendKeyword || run.id),
                  platforms: platforms.map((p: string) => String(p)),
                  timing,
                  publishAt,
                  videoUrl: String(run.videoUrl || ''),
                })
                logFeishuEvent(run.id, 'system', `审批超时（${ttlMinutes} 分钟），已按机器人配置存为草稿（未上传）`)
                continue
              } catch (error) {
                console.warn('[feishu] 审批超时存草稿失败，退回挂起：', error instanceof Error ? error.message : error)
                try { logFeishuEvent(run.id, 'adapter', `审批超时存草稿失败：${error instanceof Error ? error.message : '未知错误'}`) } catch { /* 日志失败不影响 */ }
              }
            }
          }

          try {
            expired.push(await expireRun(run, kind, ttlMinutes))
          } catch { /* 单条失败继续下一条 */ }
        }

        if (expired.length || published.length) await notifyExpired(expired, published)
        await summarizeFinishedBatches()
      })
    } catch { /* 单个租户失败不影响其它 */ }
  }
}

/** 启动巡检（每 30 秒一次），进程内只起一次 */
export function startFeishuRunTimeoutSweeper(): void {
  if (sweepTimer) return
  sweepTimer = setInterval(() => {
    void sweepExpiredFeishuRuns().catch(() => { /* 巡检失败不影响主流程 */ })
  }, 30_000)
  sweepTimer.unref?.()
}
