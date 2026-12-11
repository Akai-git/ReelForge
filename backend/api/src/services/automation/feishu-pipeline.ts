import { getSetting, setSetting, parseJson } from '../../db.js'
import { decrypt } from '../../crypto.js'
import { newId, nowIso } from '../../ids.js'
import { ApiError } from '../../response.js'
import { assertSafeOutboundUrl } from '../../security.js'
import { getEntity, insertEntity, listEntities, updateEntity } from '../../modules/data/index.js'
import { startVideoJob, generateScript } from '../../modules/workflows/index.js'
import { listCloneVoices } from '../../modules/ai/index.js'
import { hasDefaultModel } from '../../modules/ai/index.js'
import { onTaskEvent } from '../../modules/jobs/index.js'
import { runWithTenant } from '../../tenant.js'
// 写进飞书表格的图片要绝对地址（飞书服务端按地址取图），页面播放用相对 /files
import { absoluteUrl, requireStoredPath } from '../../storage.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runFfmpeg } from '../../modules/media/index.js'
import { fetchJson, fetchFeishuJson, num } from './engagement.js'
import { feishuFailure } from './feishu-errors.js'
import { logFeishuEvent as logFeishu } from '../feishu-log.js'
import { platformLabel } from './feishu-preflight.js'
import type { Credential } from '../../modules/jobs/index.js'
import { publishRecord } from './publish-records.js'
import { ledgerDocName, ledgerTableNameAt } from '../schedule-time.js'
import { listBots, getBot, botToFeishuConfig, normalizeReviewTtl, normalizeApprovalTimeoutAction, normalizeVideoDuration, normalizeVideoRatio, platformsForRatio, videoRatioSize } from '../feishu-bots.js'


type FeishuConfig = Record<string, any>

const FEISHU_BASE = 'https://open.feishu.cn/open-apis'

function readCredential(account: Record<string, any>): Credential {
  const raw = account.data?.credential ?? account.credential
  if (!raw) return {}
  if (typeof raw === 'string') {
    try { return parseJson<Credential>(decrypt(raw), {}) } catch { throw new ApiError(400, '账号凭证解密失败，请重新连接账号') }
  }
  return typeof raw === 'object' ? (raw as Credential) : {}
}

function findAccount(platform: string): Record<string, any> | null {
  const rows = listEntities('publish_accounts', { where: 'platform = ? AND connected = ?', params: [platform, 1], page: 1, pageSize: 5 }).list
  return rows[0] || null
}

/**
 * 给飞书侧的成片地址：相对 /files/... 补成 PUBLIC_BASE_URL 开头的绝对地址。
 * 飞书客户端与飞书服务端都不认相对路径（点开等于站内跳转），历史 run 里存的也是相对地址，
 * 所以推卡/回填表格前统一走这里。没有租户上下文时原样返回，不因为补地址失败而中断推卡。
 */
function feishuFileUrl(raw: unknown): string {
  const text = String(raw || '')
  if (!text) return ''
  try {
    return absoluteUrl(text)
  } catch {
    return text
  }
}

let feishuListenerReady = false
/** 飞书 run 挂靠的视频任务完成时：run 进 review 并推送审批卡片（失败则推失败通知） */
function ensureFeishuListener(): void {
  if (feishuListenerReady) return
  feishuListenerReady = true
  onTaskEvent((task, userId) => {
    if (!userId || !['completed', 'failed'].includes(task.status)) return
    try {
      runWithTenant(userId, () => {
        // feishu_runs 没有 taskId 索引，遍历当前租户全部 run 找挂靠任务（量小，可接受）
        let run: Record<string, any> | null = null
        try {
          for (let p = 1; p <= 50; p++) {
            const rows = listEntities('feishu_runs', { page: p, pageSize: 100 }).list
            if (!rows.length) break
            run = rows.find((r) => String(r.taskId || '') === String(task.id || '')) || null
            if (run) break
          }
        } catch { run = null }
        if (!run) return
        if (task.status === 'completed') {
          if (run.status === 'generating' || run.status === 'queued') {
            // 存相对地址：平台内审批中心的播放器要同源才能播（换域名/端口都不用改库）。
            // 推给飞书的地方（审批卡、多维表格、产品池）再各自补成绝对地址。
            const videoUrl = String((task as Record<string, any>).url || task.data?.url || '')
            // 审批窗口按机器人配置走：视频生成完 → 推卡 → 等人工看片/确认。
            // 时长写到 run 上，之后改机器人配置不会回头影响已经在等的这条任务。
            const cfg = getSetting('feishu', {}) as Record<string, any>
            // 生成耗时：从开工到出片。老 run 没记 generateStartedAt 就用 createdAt 兜底，
            // 卡片上写出来是为了让人判断「这是刚生成的新片，还是几小时前搁着的」
            const startedAt = String(run.generateStartedAt || run.createdAt || '')
            const startedMs = new Date(startedAt).getTime()
            const generateElapsedMs = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0
            updateEntity('feishu_runs', run.id, {
              status: 'review', videoUrl,
              // 审批卡推送时刻：超时巡检据此判断「等了多少分钟」（两条流程共用）
              pendingKind: 'approval', pendingAt: nowIso(),
              reviewTtlMinutes: normalizeReviewTtl(cfg.reviewTtlMinutes),
              approvalTimeoutAction: normalizeApprovalTimeoutAction(cfg.approvalTimeoutAction),
              generateElapsedMs,
            })
            // 产出也回到商品那一行：用户不用在两个系统之间对账
            // 表格是飞书侧的消费者，链接必须是绝对地址，否则表格里点开是无效的相对路径
            void syncLedgerRow(run, { 状态: '待确认', 视频链接: feishuFileUrl(videoUrl) })
            // 流程二产品池：视频真出来了才把「视频链接」和「是否生成视频」补回表格那一行
            const poolRow = run.poolRow
            if (poolRow) {
              void import('./feishu-product-pool.js')
                .then(({ writePoolRow }) => writePoolRow(poolRow, { generated: '是', videoUrl: feishuFileUrl(videoUrl), note: '' }))
                .catch((error) => console.warn('[feishu] 回写产品池失败：', error instanceof Error ? error.message : error))
            }
            logFeishu(run.id, 'system', '视频生成完成，进入待确认')
            // 2026-12-07：两个流程都不再自动发布。带货视频要挂小黄车，
            // 必须人工在平台后台上传，所以这里统一推「存草稿」卡，人工确认后只落草稿。
            void pushFeishuApprovalCard(run)
          }
        } else if (run.status === 'generating' || run.status === 'queued') {
          const reason = String(task.error || '视频生成失败')
          updateEntity('feishu_runs', run.id, { status: 'failed', errorMessage: reason })
          void syncLedgerRow(run, { 状态: '失败', 失败原因: reason })
          // 产品池：失败写备注、并把「是否生成视频」退回「否」，下一轮才会重试这一行
          const poolRow = run.poolRow
          if (poolRow) {
            void import('./feishu-product-pool.js')
              .then(({ writePoolRow }) => writePoolRow(poolRow, { generated: '否', note: `生成失败：${reason}` }))
              .catch((error) => console.warn('[feishu] 回写产品池失败：', error instanceof Error ? error.message : error))
          }
          logFeishu(run.id, 'adapter', `视频生成失败：${task.error || '未知错误'}`)
        }
      })
    } catch (error) {
      console.warn(`[automation] 飞书 run ${task.id} 状态刷新失败`, error)
    }
  })
}

/**
 * 取一套飞书凭证。默认仍是全局 settings('feishu') —— 手动运行、长连接等只在
 * 「当前生效机器人」上跑，不能随便换来源。
 *
 * 配置弹窗里的辅助操作（读取机器人名 / 自检 / 校验文件夹 / 读取群成员）必须传 scope：
 * - botId：读这台机器人自己的凭证。非生效机器人不会同步到全局配置，
 *   只读全局会得到「飞书配置不完整」，明明弹窗里显示「已配置」。
 * - appId + appSecret：新增弹窗里表单还没落库，用临时凭证验一次，绝不写库。
 * 显式凭证优先级高于 botId，避免编辑旧机器人时误用旧凭证。
 */
export interface FeishuCredScope {
  botId?: string
  appId?: string
  appSecret?: string
}

export function feishuConfig(scope: FeishuCredScope = {}): { cfg: FeishuConfig; appId: string; appSecret: string; ephemeral: boolean } {
  const globalCfg = getSetting<FeishuConfig>('feishu', {})
  const explicitId = String(scope.appId || '').trim()
  const explicitSecret = String(scope.appSecret || '').trim()
  if (explicitId && explicitSecret) {
    return { cfg: globalCfg, appId: explicitId, appSecret: explicitSecret, ephemeral: true }
  }
  if (scope.botId) {
    const bot = getBot(scope.botId)
    if (bot.setupComplete === false) {
      throw new ApiError(400, '机器人配置还没保存完成：先点「创建并继续配置 / 保存」，再用自动获取 / 自检')
    }
    if (!bot.appId || !bot.appSecretEnc) throw new ApiError(400, '这个机器人还没填 App ID / App Secret')
    let appSecret: string
    try { appSecret = decrypt(bot.appSecretEnc) } catch { throw new ApiError(400, '飞书 App Secret 解密失败，请重新填写') }
    // 机器人自己的表格/发布参数要一起带过去，否则自检只测凭证、测的不是这台机器人配的表
    return { cfg: botToFeishuConfig(bot, globalCfg), appId: bot.appId, appSecret, ephemeral: true }
  }

  const cfg = globalCfg
  const appId = String(cfg.appId || '')
  const secretEnc = String(cfg.appSecretEnc || '')
  if (!appId || !secretEnc) throw new ApiError(400, '飞书配置不完整，请先填写 App ID 与 App Secret')
  let appSecret: string
  try { appSecret = decrypt(secretEnc) } catch { throw new ApiError(400, '飞书 App Secret 解密失败，请重新填写') }
  // 存量配置可能只有一个链接字段是最新的：建表漏写 bitableUrl、接管漏写 tableUrl。
  // 以 app_token + table_id 为准自愈一次，避免「打开旧表 / 写回旧表」继续发生。
  const appToken = String(cfg.bitableAppToken || '')
  const tableId = String(cfg.bitableTableId || '')
  if (appToken && tableId) {
    const matches = (raw: unknown) => typeof raw === 'string' && raw.includes(appToken) && raw.includes(tableId)
    if (!matches(cfg.bitableUrl) || !matches(cfg.tableUrl)) {
      const url = `https://feishu.cn/base/${appToken}?table=${tableId}`
      const repaired = { ...cfg, bitableUrl: url, tableUrl: url }
      setSetting('feishu', repaired)
      return { cfg: repaired, appId, appSecret, ephemeral: false }
    }
  }
  return { cfg, appId, appSecret, ephemeral: false }
}

export async function feishuToken(appId: string, appSecret: string): Promise<string> {
  const url = `${FEISHU_BASE}/auth/v3/tenant_access_token/internal`
  const payload = await fetchFeishuJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  })
  const token = String(payload?.tenant_access_token || '')
  if (!token) {
    const code = Number(payload?.code ?? -1)
    const msg = String(payload?.msg || payload?.message || '飞书没有返回 tenant_access_token')
    // 飞书只会回一个 code，不说具体哪个字段错。这里把它们翻成人话：
    // 10003 基本都是「App ID 多粘了一个字符」或「ID 与 Secret 不是同一个应用」；
    // 10014 是 Secret 本身无效（换过 Secret 没更新）；10012/10013 是 App ID 不存在。
    if (code === 10003) {
      throw new ApiError(400, `App ID 或 App Secret 无效（飞书 10003）：检查 App ID 是否多粘了字符（应为 cli_ + 16 位）、以及两者是否属于同一个应用`)
    }
    if (code === 10014) {
      throw new ApiError(400, 'App Secret 无效（飞书 10014）：到开放平台「凭证与基础信息」重新复制 App Secret，注意别把 App ID 粘进来')
    }
    if (code === 10012 || code === 10013) {
      throw new ApiError(400, `App ID 不存在（飞书 ${code}）：确认复制的是「凭证与基础信息」里的 App ID，且应用没被删除`)
    }
    // 10217：应用已被删除/停用。这条最容易被误当成「服务 502」—— 之前它落到下面的兜底分支，
    // 前端又只显示 axios 的英文 message，用户完全看不出是应用本身没了。
    if (code === 10217) {
      throw new ApiError(400, '这个应用已被删除或停用（飞书 10217）：到开放平台确认 App ID 对应应用是否还存在；已删除的只能重新创建应用，再更新 App ID 与 App Secret')
    }
    throw new ApiError(502, `飞书返回 ${code}：${msg}`)
  }
  return token
}

/**
 * 机器人自身信息（应用名 / 头像 / open_id）。
 * 多应用环境里「给机器人发一条消息」很容易发给错的机器人（比如发了旧的），
 * 页面拿到名字后直接告诉用户「去飞书里找『XXX』」，比让他猜准得多。
 */
export async function getFeishuBotInfo(scope: FeishuCredScope = {}): Promise<{ name: string; avatarUrl: string; openId: string }> {
  const { appId, appSecret } = feishuConfig(scope)
  const token = await feishuToken(appId, appSecret)
  const payload = await fetchFeishuJson(`${FEISHU_BASE}/bot/v3/info`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  })
  const bot = payload?.bot || {}
  return {
    name: String(bot.app_name || bot.name || ''),
    avatarUrl: String(bot.avatar_url || ''),
    openId: String(bot.open_id || ''),
  }
}

/**
 * 平台白名单：飞书卡片只提供这 5 个平台，配置里就算残留了别的平台也不往卡片/目标里带，
 * 否则卡片会显示一个选了也发不出去的平台，或者直接发布 400。
 *
 * 传了 ratio 还要再过一层「画幅是否支持这个平台」：3:4 的片子发抖音会被补边，
 * 与其让人选了再报错，不如一开始就不列出来。
 */
function onlyCardPlatforms(list: unknown, ratio?: unknown): string[] {
  const allowed = CARD_PLATFORM_CHOICES.map((c) => c.value)
  const byRatio = ratio ? platformsForRatio(ratio) : allowed
  const src = Array.isArray(list) ? list : []
  const out: string[] = []
  for (const item of src) {
    const platform = String(item || '').trim()
    if (!platform || !allowed.includes(platform) || !byRatio.includes(platform) || out.includes(platform)) continue
    out.push(platform)
  }
  return out
}

/**
 * 生成参数（时长 / 画幅）取值：run 上的快照优先，其次平台配置。
 *
 * run 上存了值就说明这条任务开工时已经定过，重新生成、选完人物继续生成都必须用同一份 ——
 * 否则「第 1 版 30 秒、第 2 版变成平台刚改的 15 秒」，同一个商品的两个版本没法对比。
 */
function specOf(run?: Record<string, any> | null): { duration: number; ratio: string; width: number; height: number } {
  const cfg = getSetting('feishu', {}) as Record<string, any>
  const ratio = normalizeVideoRatio(run?.videoRatio ?? cfg.videoRatio)
  const size = videoRatioSize(ratio)
  return {
    duration: normalizeVideoDuration(run?.videoDuration ?? cfg.videoDuration),
    ratio,
    width: size.width,
    height: size.height,
  }
}

async function updateBitableRecord(cfg: FeishuConfig, token: string, recordId: string, fields: Record<string, any>): Promise<void> {
  const appToken = String(cfg.bitableAppToken || '')
  const tableId = String(cfg.bitableTableId || '')
  if (!appToken || !tableId || !recordId) return
  const url = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`
  await fetchFeishuJson(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ fields }),
  })
}


/**
 * ============================================================================
 * 新创作流程（商品驱动，不再采集爆款视频）
 *
 * 顺序：建基础表 → 按选品关键词搜商品 → 选人物/音色 → 模型生成脚本
 *       （钩子/分镜/痛点/卖点）→ 回填表格 → 每条创作视频 → 推飞书卡片
 *       （平台多选 + 定时/立即）。
 *
 * 与老读表链路的关系：原先从台账表拉行、读表内现成脚本的流程已废弃；
 * 现行定时与手动运行统一走商品库 + 本流程（LLM 生成脚本）。
 * ============================================================================
 */
export interface CreationFlowOptions {
  startAt?: string | Date
  /** 验证模式：跳过视频创作（仍生成脚本、回填表格、推卡片） */
  verify?: boolean
  /** 触发来源：manual（飞书流程一）/ schedule / api */
  source?: string
  /**
   * 飞书流程一手动输入：候选商品已由上游采集并确认，这里直接消费，不再走关键词搜商品。
   */
  input?: {
    kind: 'keyword' | 'image' | 'link'
    keyword?: string
    candidates: Array<Record<string, any>>
  }
  /** 自定义台账表名前缀（流程二用产品池里配的前缀）；不传用默认「带货台账」 */
  tableNamePrefix?: string
  /** 命中的机器人记录 ID：按本条机器人配置取人物 / 音色 / 模型 / 平台 */
  botId?: string
}
export interface CreationFlowResult {
  ok: boolean
  table?: { name: string; url: string }
  stats: { products: number; scripts: number; videos: number; notes: string[] }
  runIds: string[]
  errors: string[]
}

/** 主链路候选商品（来自上游已确认候选 / 商品库），字段对齐台账行 */
interface FlowHit {
  id: string
  name: string
  url: string
  image: string
  price: number
  shop: string
  platform: string
  via: string
  cat1?: string
  cat2?: string
}

export async function runCreationFlow(opts: CreationFlowOptions = {}): Promise<CreationFlowResult> {
  ensureFeishuListener()
  const startAt = opts.startAt ? new Date(opts.startAt) : new Date()
  const verify = opts.verify === true
  const errors: string[] = []
  const notes: string[] = []

  // 00) 新流程的脚本生成依赖模型：没配默认 LLM 直接给出可操作的提示，不偷偷降级
  if (!hasDefaultModel('llm')) {
    return {
      ok: false,
      stats: { products: 0, scripts: 0, videos: 0, notes },
      runIds: [],
      errors: ['未配置文本模型：请先在「设置 → 模型配置」添加一个文本模型（llm），再运行创作流程（脚本/钩子/分镜都需要模型生成）'],
    }
  }

  // 01) 建基础表格（创作台账；单表就够，不再需要爆款视频表）
  const flowScope = opts.botId ? { botId: opts.botId } : {}
  let cfg = feishuConfig(flowScope).cfg
  let table: { name: string; url: string } | undefined
  try {
    // 一天一张：当天已经建过就复用（同一份文档里追加行），跨天新建；
    // 绝不拿产品池表当台账 —— 那是输入，不是输出。
    const created = await ensureDailyLedgerTable({ at: startAt, tableNamePrefix: opts.tableNamePrefix })
    table = { name: String(created.name || ''), url: String(created.url || '') }
    cfg = feishuConfig(flowScope).cfg
  } catch (error) {
    const msg = error instanceof Error ? error.message : '未知错误'
    return { ok: false, stats: { products: 0, scripts: 0, videos: 0, notes }, runIds: [], errors: [`建表失败：${msg}`] }
  }

  // 02) 商品来源：飞书流程一已经有「候选确认」闸门，商品是采集好、人确认过的，
  //     直接消费 opts.input.candidates，不再重复搜一遍（否则白烧一次 1688 深采）。
  //     没有手动输入时（验证按钮 / API）才走原来的关键词搜索。
  const manualInput = opts.input
  const hits: FlowHit[] = []
  const seen = new Set<string>()
  let keywords: string[] = []

  if (manualInput?.candidates?.length) {
    keywords = manualInput.keyword ? [manualInput.keyword] : []
    for (const c of manualInput.candidates) {
      const id = String(c.id || c.sku || c.skuId || '')
      const name = String(c.title || c.name || id)
      const key = `1688:${id || name}`
      if (!id && !name) continue
      if (seen.has(key)) continue
      seen.add(key)
      hits.push({
        id: id || name,
        name,
        url: String(c.url || c.detailUrl || ''),
        image: String(c.image || ''),
        price: Number(c.priceMin ?? c.price ?? c.priceMax ?? 0) || 0,
        shop: String(c.shop || ''),
        platform: String(c.platform || '1688'),
        via: manualInput.kind === 'image' ? '1688-image' : '1688-keyword',
        // 流程二产品池带来的分类：一路带到台账，别的入口没有就留空
        cat1: String(c.cat1 || ''),
        cat2: String(c.cat2 || ''),
      })
    }
    notes.push(`飞书${manualInput.kind === 'image' ? '以图搜' : manualInput.kind === 'link' ? '商品链接' : '关键词'}候选 ${hits.length} 个（已人工确认）`)
  }

  // 人物/音色只在页面机器人配置里选择，飞书侧不再推送人物/音色选择卡片；
  // 前置校验已拦截未配置人物/音色的机器人，走到这里直接按配置开工。
  const avatarUrl = String(cfg.avatarUrl || '')
  const voiceId = String(cfg.voiceId || '')
  const needProfileCard = false
  const statusField = String(cfg.statusField || '状态')

  const { appId, appSecret } = feishuConfig()
  const token = await feishuToken(appId, appSecret)
  const runIds: string[] = []
  let scripts = 0
  let videos = 0

  // 生成参数（时长 / 画幅）必须在「写钩子、生成分镜」之前就定下来：
  // 分镜模板是按 duration 选的（15s / 30s / 60s 三套，≥50 取 60、≥25 取 30），
  // 构图提示是按 ratio 写的。这两步先跑的话，后面再改参数只能重写脚本，
  // 而且会出现「脚本按 15 秒写、成片按 30 秒生成」这种节奏错位。
  // 值在这里算一次、快照到每条 run 上，之后改配置不影响已经开工的这条。
  const videoDuration = normalizeVideoDuration(cfg.videoDuration)
  const videoRatio = normalizeVideoRatio(cfg.videoRatio)
  // 画幅要落成具体像素一起下发：只给 ratio 时，部分模型会按自己的默认分辨率出片，
  // 回来一测不是 1080×1920，发布端还要转码
  const videoSize = videoRatioSize(videoRatio)

  // 03~06) 每条商品：模型生成脚本 → 回填表格 → 创作视频 → 记录 run
  for (const hit of hits.slice(0, 20)) {
    const productTitle = hit.name || hit.id
    let script: Record<string, any> = {}
    try {
      script = await generateScript({
        type: 'image',
        // 机器人级模型：同类多平台并存时，每个机器人各用各的，不互相串
        modelId: cfg.llmModelId || undefined,
        analysisResult: {
          title: productTitle, price: hit.price, shop: hit.shop,
          platform: hit.platform, image: hit.image, url: hit.url,
        },
        category: String(cfg.category || ''),
        style: String(cfg.style || ''),
        // 时长决定分镜模板，画幅决定构图提示 —— 两个都要在生成脚本时就传进去
        duration: videoDuration,
        ratio: videoRatio,
      })
      scripts += 1
    } catch (error) {
      errors.push(`商品「${productTitle}」生成脚本失败：${error instanceof Error ? error.message : '未知错误'}`)
    }

    const hooks: string[] = Array.isArray(script.hooks) ? script.hooks.map((h: any) => String(h)) : []
    const sellingPoints: string[] = Array.isArray(script.sellingPoints) ? script.sellingPoints.map((s: any) => String(s)) : []
    const painPoints: string[] = Array.isArray(script.painPoints) ? script.painPoints.map((p: any) => String(p)) : []
    // 底层模型会生成 targetAudience，但这一层以前漏了解构，导致「适用人群」永远进不了表格
    const rawAudience = script.targetAudience ?? script.audience ?? script.target_audience
    const targetAudience: string[] = Array.isArray(rawAudience)
      ? rawAudience.map((a: any) => String(a))
      : typeof rawAudience === 'string' && rawAudience.trim() ? [rawAudience.trim()] : []
    const scenes: string = Array.isArray(script.scenes) ? JSON.stringify(script.scenes) : ''
    const scriptText = String(script.script || '')

    // 先把商品 + 生成的脚本一起写进表格（回填）
    const ledgerRow: Record<string, any> = {
        商品标题: productTitle,
        商品链接: hit.url,
        商品图片: hit.image,
        商品SKU: hit.id,
        价格: hit.price,
        店铺: hit.shop,
        商品平台: hit.platform,
        搜索方式: hit.via === '1688-keyword' ? '1688/淘宝关键词搜' : '标题关键词本地匹配',
        热点关键词: keywords.join('、'),
        热点平台: hit.platform,
        钩子: hooks[0] || '',
        卖点: sellingPoints.join(' · '),
        痛点: painPoints.join(' · '),
        适用人群: targetAudience.join(' · '),
        分镜脚本: scenes,
        脚本: scriptText,
        封面: hit.image,
        状态: needProfileCard ? '待选人物' : (verify ? '已验证' : String(cfg.triggerStatus || '待生成')),
        备注: notes[notes.length - 1] || '',
    }
    // 分类列只在有值时写：老台账表没有这两列，写空串会让整行 batch_create 失败
    if ((hit as any).cat1) ledgerRow.一级分类 = String((hit as any).cat1)
    if ((hit as any).cat2) ledgerRow.二级分类 = String((hit as any).cat2)
    let written: Array<{ recordId: string; fields: Record<string, any> }> = []
    try {
      written = await writeLedgerRows(cfg, [ledgerRow])
    } catch (error) {
      errors.push(`商品「${productTitle}」回填表格失败：${error instanceof Error ? error.message : '未知错误'}`)
    }
    const recordId = written[0]?.recordId || ''

    // 建 run：卡片里可改发布平台（多选）+ 定时/立即
    // 默认平台要同时满足两个条件：在卡片白名单里、且这个画幅发得出去。
    // 收窄后可能一个不剩（比如选了 3:4、默认只配了抖音），那就退回该画幅的首个可用平台，
    // 否则卡片打开时一个都没勾，人以为坏了。
    const ratioDefaults = onlyCardPlatforms(Array.isArray(cfg.platforms) ? cfg.platforms : [], videoRatio)
    const defaultPlatforms = ratioDefaults.length ? ratioDefaults : platformsForRatio(videoRatio).slice(0, 1)
    const run = {
      id: newId('frun'),
      recordId,
      bitableAppToken: String(cfg.bitableAppToken || ''),
      bitableTableId: String(cfg.bitableTableId || ''),
      trendKeyword: keywords.join('、'),
      trendPlatform: hit.platform,
      trendHeat: 0,
      product: { sku: hit.id, title: productTitle, price: hit.price, image: hit.image,
        url: hit.url, shop: hit.shop, source: hit.via },
      hook: hooks[0] || '',
      hooks,
      sellingPoints,
      painPoints,
      targetAudience,
      script: scriptText,
      storyboard: scenes,
      coverUrl: hit.image,
      publishPlatforms: defaultPlatforms,
      publishTiming: String(cfg.publishTiming || 'now') === 'scheduled' ? 'scheduled' : 'now',
      publishAt: /^\d{2}:\d{2}$/.test(String(cfg.publishAt || '')) ? String(cfg.publishAt) : '20:00',
      chooseInCard: cfg.publishChooseInCard !== false,
      // 生成参数快照：审批卡上要显示「时长 30 秒 · 竖屏 9:16」，
      // 重新生成时也照这份参数再来一遍，不会因为中途改配置变成另一个长度
      videoDuration,
      videoRatio,
      status: verify ? 'verify' : 'queued',
      progress: 0, version: 0, attempts: 0,
      createdAt: nowIso(), updatedAt: nowIso(),
    }
    const created = insertEntity('feishu_runs', run, run.id)
    runIds.push(run.id)
    logFeishu(run.id, 'system', `创作流程：商品「${productTitle}」脚本已生成并回填表格${verify ? '（验证模式，跳过视频创作）' : ''}`)

    // 创作视频：验证模式跳过；页面没配人物/音色则推配置卡片等待选择
    if (!verify) {
      if (needProfileCard) {
        updateEntity('feishu_runs', run.id, {
          status: 'awaiting_profile',
          pendingKind: 'profile', pendingAt: nowIso(),
        })
        void syncLedgerRow(created, { [statusField]: '待选人物' })
        void pushProfileCard(created)
      } else {
        try {
          const task = startVideoJob({
            kind: 'create', prompt: scriptText || `围绕商品「${productTitle}」生成带货短视频`,
            sourceUrl: hit.url || undefined, imageUrl: avatarUrl || undefined, voiceId: voiceId || undefined,
            duration: videoDuration, ratio: videoRatio,
            width: videoSize.width, height: videoSize.height,
            modelId: cfg.videoModelId || undefined,
            cloneModelId: cfg.cloneModelId ? String(cfg.cloneModelId) : undefined,
          })
          // 记开工时刻：审批卡要显示「生成耗时」，超时巡检也能看出这条卡了多久
          updateEntity('feishu_runs', run.id, { status: 'generating', taskId: task.id, generateStartedAt: nowIso() })
          videos += 1
        } catch (error) {
          const message = error instanceof Error ? error.message : '未知错误'
          errors.push(`商品「${productTitle}」创作视频失败：${message}`)
          // 必须落成 failed：以前只往返回值里塞一条 error，run 还停在 queued，
          // 审批中心看不到这条、也没法重试，等于静默失败
          try {
            updateEntity('feishu_runs', run.id, { status: 'failed', errorMessage: `创作视频失败：${message}` })
            logFeishu(run.id, 'adapter', `创作视频失败：${message}`)
            void syncLedgerRow(run, { 状态: '失败', 失败原因: message })
          } catch { /* 落库失败不影响本轮其它记录 */ }
        }
      }
    }
  }

  // 07) 验证模式推「创作流程验证」卡片（平台多选 + 定时/立即）。
  // 正常模式这里不推卡片：审批卡 = 看成片的那张卡，必须等视频生成完成后再推
  // （完成事件里 pushFeishuApprovalCard），否则会先发一张没有成片、点确认却发空视频的卡。
  if (verify && runIds.length) {
    try {
      const { cfg: currentCfg } = feishuConfig()
      for (const id of runIds) {
        const run = getEntity('feishu_runs', id)
        // 验证卡片：复用审批卡片的平台多选/定时表单，但标明未创作视频
        const card = buildApprovalCard(run)
        card.header = { title: { tag: 'plain_text', content: '✅ 创作流程验证（未创作视频）' }, template: 'green' }
        await sendFeishuCard(currentCfg, token, card)
      }
      logFeishu(runIds[0], 'card', `创作流程验证卡片已推送 ${runIds.length} 张`)
    } catch (error) {
      errors.push(`推飞书卡片失败：${error instanceof Error ? error.message : '未知错误'}`)
    }
  }

  return {
    ok: errors.length === 0,
    table,
    stats: { products: hits.length, scripts, videos, notes },
    runIds,
    errors,
  }
}


/** 用应用 token 列出机器人所在的群（飞书该接口不含单聊），用于自动发现接收方 */
async function listChatsWithToken(token: string): Promise<Array<{ chatId: string; name: string }>> {
  const res = await fetchFeishuJson(`${FEISHU_BASE}/im/v1/chats?page_size=50&sort_type=ByActiveTimeDesc`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  })
  const items = Array.isArray(res?.data?.items) ? res.data.items : []
  return items
    .map((it: Record<string, any>) => ({ chatId: String(it.chat_id || ''), name: String(it.name || '') }))
    .filter((c: { chatId: string }) => c.chatId)
}

/** 客户端配置页「自动获取群」：用当前租户的 App ID/Secret 列出机器人所在群 */
export async function listFeishuChats(scope: FeishuCredScope = {}): Promise<Array<{ chatId: string; name: string }>> {
  const { appId, appSecret } = feishuConfig(scope)
  const token = await feishuToken(appId, appSecret)
  return listChatsWithToken(token)
}

/**
 * 群成员列表：长连接收不到消息时的兜底取 open_id 的办法。
 * 只返回 ou_ 开头的 open_id（member_id_type 已指定 open_id）。
 * 需要应用开通 im:chat:readonly（或 im:chat.members:read）并发布版本。
 */
export async function listFeishuChatMembers(chatId: string, scope: FeishuCredScope = {}): Promise<Array<{ openId: string; name: string }>> {
  const { appId, appSecret } = feishuConfig(scope)
  const token = await feishuToken(appId, appSecret)
  const res = await fetchFeishuJson(
    `${FEISHU_BASE}/im/v1/chats/${encodeURIComponent(chatId)}/members?member_id_type=open_id&page_size=100`,
    { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
  )
  const code = Number(res?.code || 0)
  if (code !== 0) {
    // 232011 / 99991672 之类基本都是「没开权限」或「机器人不在该群」
    throw new ApiError(502, `读取群成员失败（${code}）：${String(res?.msg || '')}。请确认应用已开通 im:chat:readonly 并发布版本，且机器人已在该群`)
  }
  const items: any[] = Array.isArray(res?.data?.items) ? res.data.items : []
  return items
    .map((it: Record<string, any>) => ({ openId: String(it.member_id || ''), name: String(it.name || '') }))
    .filter((m) => m.openId.startsWith('ou_'))
}

/** 接收方解析：优先 chat_id（群），其次 open_id（个人）；都没配时自动取机器人所在第一个群 */
async function resolveReceiveId(cfg: FeishuConfig, token: string): Promise<{ receiveId: string; type: 'chat_id' | 'open_id' }> {
  let chatId = String(cfg.chatId || '')
  const openId = String(cfg.openId || '')
  if (!chatId && !openId) {
    // 飞书发送接口的 receive_id 必填，这里用机器人所在群兜底，省掉手填 chat_id
    const chats = await listChatsWithToken(token)
    if (!chats.length) {
      throw new ApiError(400, '未配置接收群/人，且机器人不在任何群：请把机器人拉进一个飞书群，或在飞书设置里填写 chat_id / open_id')
    }
    chatId = chats[0].chatId
  }
  return chatId ? { receiveId: chatId, type: 'chat_id' } : { receiveId: openId, type: 'open_id' }
}

/** 发送交互卡片到飞书：优先 chat_id（群），其次 open_id（个人）；都没配时自动取机器人所在第一个群 */
export async function sendFeishuCard(cfg: FeishuConfig, token: string, card: Record<string, any>): Promise<string> {
  const { receiveId, type } = await resolveReceiveId(cfg, token)
  const res = await fetchFeishuJson(`${FEISHU_BASE}/im/v1/messages?receive_id_type=${type}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ receive_id: receiveId, msg_type: 'interactive', content: JSON.stringify(card) }),
  })
  const messageId = String(res?.data?.message_id || '')
  if (!messageId) throw new ApiError(502, String(res?.msg || '飞书没有返回 message_id'))
  return messageId
}

/* ==========================================================================
 * 成片视频：上传飞书素材库 + 发视频消息
 *
 * 为什么不给链接：卡片里的 /files/... 是在「收消息那台设备」上打开的。服务端只有
 * 内网地址时（没有公网 IP / 没做隧道），手机 4G、客户电脑都路由不到，怎么配
 * PUBLIC_BASE_URL 都是死链。把 mp4 传进飞书素材库后视频存在飞书云端，客户端里
 * 点开就播，与服务器有没有公网入口彻底无关。
 * ========================================================================== */

/** im/v1/files 单文件上限 30MB，超过先压一版 720p 再传 */
const FEISHU_VIDEO_LIMIT = 30 * 1024 * 1024

/**
 * 超限时压一版低码率 720p。
 * crf 30 + maxrate 1200k：带货短视频 720p 通常压到 5~10MB，卖点文案与字幕仍看得清。
 * 只压不裁：竖屏 1080×1920 会按比例缩到 405×720，不改变画幅。
 */
async function shrinkForFeishu(src: string): Promise<Buffer> {
  const out = path.join(os.tmpdir(), `feishu-shrink-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`)
  try {
    await runFfmpeg([
      '-y', '-i', src,
      // 逗号要转义，否则被 filtergraph 当分隔符；只缩不放，源比 720 矮就保持原样
      '-vf', 'scale=-2:min(720\\,ih)',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
      '-maxrate', '1200k', '-bufsize', '2400k',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
      '-movflags', '+faststart',
      out,
    ], { timeout: 300000 })
    return fs.readFileSync(out)
  } finally {
    fs.rm(out, { force: true }, () => { /* 临时文件删不掉不影响主流程 */ })
  }
}

/** 上传 mp4 到飞书素材库，返回 file_key（im/v1/files，file_type=mp4） */
async function uploadFeishuVideo(token: string, filePath: string, fileName: string): Promise<string> {
  const size = fs.statSync(filePath).size
  let buf: Buffer = fs.readFileSync(filePath)
  if (size > FEISHU_VIDEO_LIMIT) {
    buf = await shrinkForFeishu(filePath)
    if (buf.length > FEISHU_VIDEO_LIMIT) {
      throw new ApiError(413, `成片 ${(size / 1024 / 1024).toFixed(1)}MB，压缩后 ${(buf.length / 1024 / 1024).toFixed(1)}MB，仍超过飞书素材 30MB 上限`)
    }
  }
  const form = new FormData()
  form.append('file_type', 'mp4')
  form.append('file_name', fileName)
  form.append('file', new Blob([buf], { type: 'video/mp4' }), fileName)
  const payload = await fetchFeishuJson(`${FEISHU_BASE}/im/v1/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  }, 180000) // 默认 15s 传不完几十 MB：素材上传单独放宽到 3 分钟
  const key = String(payload?.data?.file_key || '')
  if (!key) throw new ApiError(502, `飞书上传视频失败：${String(payload?.msg || '未返回 file_key')}`)
  return key
}

/** 发一条视频消息（msg_type=media），飞书客户端内可直接播放 */
async function sendFeishuVideo(token: string, fileKey: string, cfg: FeishuConfig): Promise<string> {
  const { receiveId, type } = await resolveReceiveId(cfg, token)
  const res = await fetchFeishuJson(`${FEISHU_BASE}/im/v1/messages?receive_id_type=${type}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ receive_id: receiveId, msg_type: 'media', content: JSON.stringify({ file_key: fileKey }) }),
  })
  return String(res?.data?.message_id || '')
}

/**
 * 把成片推进飞书：上传素材 → 发视频消息。
 * 失败只记账不抛：审批卡本身要照常发出，否则人连商品信息都看不到。
 * 重推审批时复用上次的 file_key，同一部片子不重复上传。
 */
async function attachVideoToFeishu(
  run: Record<string, any>, token: string, cfg: FeishuConfig,
): Promise<{ ok: boolean; error?: string }> {
  if (!String(run?.videoUrl || '')) return { ok: false, error: '没有成片地址' }
  const id = String(run?.id || '')
  try {
    let fileKey = String(run.videoFileKey || '')
    if (!fileKey) {
      const local = requireStoredPath(String(run.videoUrl))
      const title = String(run.product?.title || '成片').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 40) || '成片'
      fileKey = await uploadFeishuVideo(token, local, `${title}.mp4`)
      if (id) {
        try { updateEntity('feishu_runs', id, { videoFileKey: fileKey }) } catch { /* 记账失败不影响已上传 */ }
      }
      logFeishu(run.id, 'card', `成片已上传飞书素材库：${fileKey}`)
    }
    const messageId = await sendFeishuVideo(token, fileKey, cfg)
    if (id) {
      try { updateEntity('feishu_runs', id, { videoMessageId: messageId, videoError: '' }) } catch { /* 同上 */ }
    }
    logFeishu(run.id, 'card', `成片视频消息已发送：${messageId}`)
    return { ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误'
    if (id) {
      try { updateEntity('feishu_runs', id, { videoError: message }) } catch { /* 同上 */ }
    }
    logFeishu(run.id, 'card', `成片发送失败（已降级为卡片链接）：${message}`)
    return { ok: false, error: message }
  }
}

/** 审批卡片：商品档案 + 确认/驳回按钮，按钮带 runId/version 做乐观锁 */
function buildApprovalCard(run: Record<string, any>): Record<string, any> {
  const product = run.product || {}
  const ttlMinutes = normalizeReviewTtl(run.reviewTtlMinutes)
  const timeoutAction = normalizeApprovalTimeoutAction(run.approvalTimeoutAction)
  // 规格与耗时：审核的人需要知道「这条是 30 秒竖屏、刚花了 6 分钟生成的」，
  // 否则不满意的原因说不清（是内容不行，还是画面被裁了）
  const specDuration = normalizeVideoDuration(run.videoDuration)
  const specRatio = normalizeVideoRatio(run.videoRatio)
  const specSize = videoRatioSize(specRatio)
  const elapsedMs = num(run.generateElapsedMs)
  const elapsedText = elapsedMs <= 0
    ? ''
    : elapsedMs < 60000
      ? `${Math.max(1, Math.round(elapsedMs / 1000))} 秒`
      : `${Math.floor(elapsedMs / 60000)} 分 ${Math.round((elapsedMs % 60000) / 1000)} 秒`
  const lines = [
    `**商品**：${product.title || '未命名'}`,
    // 视频已直接发进群时不必再给链接：链接要靠服务器公网可达，内网部署点了也打不开
    run.videoUrl
      ? run.videoAttached
        ? `**成片**：已发到本群（上方视频消息，点开即可播放） 不满意可点下方「重新生成」`
        : `**成片**：[点此查看](${feishuFileUrl(run.videoUrl)})（需与服务端同一网络才能打开） 不满意可点下方「重新生成」`
      : '',
    `**规格**：${specDuration} 秒 · ${specRatio} ${specSize.width}×${specSize.height}${elapsedText ? ` · 生成耗时 ${elapsedText}` : ''}`,
    run.hook ? `**钩子**：${run.hook}` : '',
    Array.isArray(run.sellingPoints) && run.sellingPoints.length ? `**卖点**：${run.sellingPoints.join(' · ')}` : '',
    Array.isArray(run.targetAudience) && run.targetAudience.length ? `**适用人群**：${run.targetAudience.join(' · ')}` : '',
    run.script ? `**脚本**：${String(run.script).slice(0, 120)}…` : '',
    run.trendKeyword ? `**线索**：${run.trendKeyword}${run.trendHeat ? `（热度 ${run.trendHeat}）` : ''}` : '',
    // 超时处理方式必须如实写在卡上：机器人配了「超时自动存草稿」时，
    // 一律写「超时只挂起」会让审批人误判「反正会挂起，明天再看也行」
    `**审批时限**：${ttlMinutes} 分钟内处理；${timeoutAction === 'publish'
      ? '超时自动保存为草稿（不会自动上传，仍需人工到平台后台传片）'
      : '超时只挂起、不发布'}，可在审批中心重新推送审批卡，视频会保留`,
    '**发布方式**：不再自动上传（要挂小黄车必须人工传片）。点「保存为草稿」后到抖音/快手等平台后台上传即可。',
  ].filter(Boolean)

  const version = num(run.version)

  // 2026-12-07：卡片上不再选发布平台/时机 —— 视频不再自动上传。
  // 点「保存为草稿」只把这条记录落成草稿，人工到平台后台传片、挂小黄车。
  const publishBlock: Record<string, any> = {
    tag: 'action',
    actions: [{
      tag: 'button',
      text: { tag: 'plain_text', content: '💾 保存为草稿' },
      type: 'primary',
      value: { runId: String(run.id), version, action: 'approve' },
    }],
  }

  return {
    config: { update_multi: true, wide_screen_mode: true },
    header: {
      // 多台机器人共用一个群时，卡片抬头要能看出是哪台机器人发的
      title: { tag: 'plain_text', content: `${activeBotName() ? `${activeBotName()}｜` : ''}🎬 带货视频待确认` },
      template: 'blue',
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
      { tag: 'hr' },
      publishBlock,
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '🔁 重新生成' },
            value: { runId: String(run.id), version, action: 'regenerate' },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '❌ 驳回' },
            type: 'danger',
            value: { runId: String(run.id), version, action: 'reject' },
          },
        ],
      },
    ],
  }
}

/**
 * 克隆前的人物/音色候选：素材库里选（avatar / voice 两类），没有素材时用一组常用 kokoro 预设兜底。
 * 卡片是 select_static，选项必须提前枚举，不能让人随便输入。
 */
export async function profileChoices(): Promise<{ avatars: Array<{ value: string; label: string }>; voices: Array<{ value: string; label: string }> }> {
  const materials = listEntities('materials', { page: 1, pageSize: 100 }).list
  const avatars = materials
    .filter((m) => String(m.type || '') === 'avatar')
    .map((m) => ({ value: String(m.id || ''), label: String(m.name || '未命名人物') }))
    .filter((x) => x.value)
  const voices = materials
    .filter((m) => String(m.type || '') === 'voice')
    .map((m) => ({ value: `material:${String(m.id || '')}`, label: String(m.name || '未命名音色') }))
    .filter((x) => x.value)
  // 素材库没配音色时用常用预设，保证卡片永远有选项
  if (!voices.length) {
    const presets: Array<[string, string]> = [
      ['zf_001', '女声 001（温柔）'],
      ['zf_039', '女声 039（活泼）'],
      ['zm_009', '男声 009（沉稳）'],
      ['zm_041', '男声 041（磁性）'],
    ]
    presets.forEach(([id, label]) => voices.push({ value: `kokoro:${id}`, label }))
  }
  // 机器人配了音色克隆模型时，把它名下的音色（含手动上传的）也放进卡片
  const { cfg } = feishuConfig()
  if (cfg.cloneModelId) {
    try {
      const cloned = await listCloneVoices(String(cfg.cloneModelId))
      for (const v of cloned) {
        const value = `clone:${v.id}`
        if (!voices.some((item) => item.value === value)) voices.push({ value, label: `${v.name}（音色克隆）` })
      }
    } catch { /* 克隆服务暂时不可用时仍保留本地素材/预设选项 */ }
  }
  return { avatars, voices }
}

/**
 * 克隆前配置卡片：页面没配人物/音色时推这张，让人选完再开始克隆。
 * 卡片回调 applyProfileChoice 收到选择后触发 startVideoJob。
 */
export async function pushProfileCard(run: Record<string, any>): Promise<void> {
  try {
    const choices = await profileChoices()
    const version = num(run.version)
    const elements: Record<string, any>[] = [
      { tag: 'div', text: { tag: 'lark_md', content: `**待克隆**：${String(run.product?.title || run.script || '带货视频').slice(0, 80)}\n请先选择人物与音色，选完立即开始克隆。` } },
      { tag: 'hr' },
    ]
    if (choices.avatars.length) {
      elements.push(
        { tag: 'markdown', content: '**人物形象**' },
        { tag: 'select_static', name: 'avatarId', placeholder: { tag: 'plain_text', content: '选择人物' },
          options: choices.avatars.slice(0, 25).map((c) => ({ text: { tag: 'plain_text', content: c.label }, value: c.value })) },
      )
    }
    elements.push(
      { tag: 'markdown', content: '**音色**' },
      { tag: 'select_static', name: 'voiceId', placeholder: { tag: 'plain_text', content: '选择音色' },
        options: choices.voices.slice(0, 25).map((c) => ({ text: { tag: 'plain_text', content: c.label }, value: c.value })) },
      { tag: 'action', actions: [{
        tag: 'button', name: 'submit', action_type: 'form_submit',
        text: { tag: 'plain_text', content: '▶️ 开始克隆' }, type: 'primary',
        value: { runId: String(run.id), version, action: 'profile_form' },
      }] },
    )
    const card = {
      config: { update_multi: true, wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: '🎭 克隆前配置' }, template: 'purple' },
      elements,
    }
    const { cfg, appId, appSecret } = feishuConfig()
    const token = await feishuToken(appId, appSecret)
    const messageId = await sendFeishuCard(cfg, token, card)
    logFeishu(run.id, 'card', `克隆前配置卡片已推送：${messageId}`)
  } catch (error) {
    logFeishu(run.id, 'card', `配置卡片推送失败：${error instanceof Error ? error.message : '未知错误'}`)
  }
}

/**
 * 卡片选完人物/音色：写回 run 并启动克隆。
 * 人物值可能是素材 id（要取 url）或空；音色值形如 kokoro:xxx。
 */
export async function applyProfileChoice(id: string, form: Record<string, any>): Promise<Record<string, any>> {
  const run = requireRun(id)
  assertNotExpired(run)
  // 视频模型取当前生效机器人的配置：卡片选完人物就该用同一条机器人配置出片
  const { cfg } = feishuConfig()
  const rawAvatar = String(form?.avatarId || '').trim()
  const rawVoice = String(form?.voiceId || '').trim()
  // 人物值可能是素材库 id（能取到 url），也可能是卡片里没素材时的占位；取不到就当没配，不要 404
  let avatar: Record<string, any> | null = null
  if (rawAvatar) {
    try { avatar = getEntity('materials', rawAvatar) } catch { avatar = null }
  }
  const avatarUrl = avatar ? String(avatar.url || avatar.preview || '') : ''
  const patch: Record<string, any> = {
    avatarId: rawAvatar,
    avatarName: avatar ? String(avatar.name || '') : '',
    avatarUrl,
    voiceId: rawVoice,
    version: num(run.version) + 1,
  }
  const updated = updateEntity('feishu_runs', id, patch)
  const product = updated.product || {}
  const prompt = String(updated.script || '').trim()
    || `围绕商品「${product.title || '未命名'}」生成带货短视频${updated.hook ? `，开头使用钩子：${updated.hook}` : ''}`
  const spec = specOf(updated)
  const task = startVideoJob({
    kind: 'create', prompt,
    sourceUrl: product.url || undefined,
    imageUrl: avatarUrl || undefined,
    voiceId: rawVoice || undefined,
    duration: spec.duration, ratio: spec.ratio,
    width: spec.width, height: spec.height,
    modelId: cfg.videoModelId || undefined,
    cloneModelId: cfg.cloneModelId ? String(cfg.cloneModelId) : undefined,
  })
  updateEntity('feishu_runs', id, { status: 'generating', taskId: task.id, generateStartedAt: nowIso() })
  logFeishu(id, 'human', `卡片选择人物「${patch.avatarName || '默认'}」音色「${rawVoice || '默认'}」，已开始克隆 ${task.id}`)
  return updateEntity('feishu_runs', id, {})
}

/** 给一条 run 推送审批卡片；接收人未配置或发送失败只记日志，不阻断主流程 */
/**
 * 当前生效机器人的显示名（用户可在「编辑配置 → 基本信息 → 名称」改）。
 * 卡片标题带上它，多台机器人的提醒混在一个群里时才分得清是谁发的。
 */
export function activeBotName(appIdRaw?: string): string {
  try {
    const appId = String(appIdRaw || feishuConfig().appId || '')
    if (!appId) return ''
    return String(listBots().find((b) => String(b.appId || '') === appId)?.name || '').trim()
  } catch {
    // 标题前缀只是锦上添花：配置还没填全时不要因为取名字把卡片整条发不出去
    return ''
  }
}

/**
 * 发一条纯文本卡片（报警用）。
 * 典型场景：流程开始前发现某个发布平台没连上、或建表失败，先通知到人再中止，
 * 而不是让任务静默失败 —— 用户只会在几小时后发现「今天一条都没出」。
 */
export async function sendFeishuNotice(input: {
  title: string
  lines: string[]
  template?: string
  /** 标题前缀：默认取当前机器人的名称 */
  titlePrefix?: string
}): Promise<void> {
  const { cfg, appId, appSecret } = feishuConfig()
  const token = await feishuToken(appId, appSecret)
  // 标题 = 「机器人名｜原标题」；名字可改（编辑配置 → 名称），不再写死在代码里
  const name = input.titlePrefix ?? activeBotName(appId)
  const title = name && !input.title.startsWith(name) ? `${name}｜${input.title}` : input.title
  const card = {
    config: { wide_screen_mode: true },
    header: {
      template: input.template || 'orange',
      title: { tag: 'plain_text', content: title },
    },
    elements: input.lines.map((line) => ({
      tag: 'div',
      text: { tag: 'lark_md', content: line },
    })),
  }
  await sendFeishuCard(cfg, token, card as Record<string, any>)
}

/**
 * 推审批卡片，并把「发没发出去」写回 run。
 *
 * 以前这里把异常整个吞掉只记日志：卡片因为接口报错没发出去时，页面停在「待确认」，
 * 人却从来没收到过卡片 —— 看着像在等审批，其实是发失败了，搁到超时才发现。
 * 现在把 messageId / 失败原因落到 run.cardMessageId / run.cardError 上，
 * 审批中心能据此提示「卡片没发出去」并给一个「再次发送」。
 */
export async function pushFeishuApprovalCard(
  run: Record<string, any>,
): Promise<{ ok: boolean; messageId?: string; error?: string }> {
  const id = String(run?.id || '')
  try {
    const { cfg, appId, appSecret } = feishuConfig()
    // 接收方未配置时不跳过：sendFeishuCard 会自动用机器人所在第一个群
    const token = await feishuToken(appId, appSecret)
    // 先把成片推进群，再发审批卡：卡片文案要按「视频到底发出去没有」来写，
    // 不能先承诺「已发到本群」结果上传失败。attach 失败不阻断卡片。
    const attach = await attachVideoToFeishu(run, token, cfg)
    const messageId = await sendFeishuCard(cfg, token, buildApprovalCard({ ...run, videoAttached: attach.ok }))
    if (id) {
      try {
        updateEntity('feishu_runs', id, { cardMessageId: messageId, cardError: '' })
      } catch { /* 记账失败不影响卡片已发出的事实 */ }
    }
    logFeishu(run.id, 'card', `审批卡片已推送：${messageId}`)
    return { ok: true, messageId }
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误'
    if (id) {
      try {
        updateEntity('feishu_runs', id, { cardError: message })
      } catch { /* 同上 */ }
    }
    logFeishu(run.id, 'card', `卡片推送失败：${message}`)
    return { ok: false, error: message }
  }
}

function requireRun(id: string): Record<string, any> {
  const bodyId = String(id || '').trim()
  if (!bodyId) throw new ApiError(400, '缺少 runId')
  return getEntity('feishu_runs', bodyId)
}

/** 尽力把状态回写飞书表格；失败写入日志，本地状态流转照常完成 */
async function tryWriteFeishuStatus(run: Record<string, any>, status: string): Promise<void> {
  try {
    const { cfg, appId, appSecret } = feishuConfig()
    if (!cfg.bitableAppToken || !cfg.bitableTableId || !run.recordId) return
    const token = await feishuToken(appId, appSecret)
    await updateBitableRecord(cfg, token, String(run.recordId), { [String(cfg.statusField || '状态')]: status })
  } catch (error) {
    logFeishu(run.id, 'adapter', `回写飞书表格状态失败：${error instanceof Error ? error.message : '未知错误'}`)
  }
}

/**
 * 超时挂起的任务不允许再靠旧卡片「复活」。
 * 旧卡片上的按钮一律失效，恢复只能走审批中心的「重新推送审批」或「重新生成」——
 * 否则台账写着「超时待审」、人却从一张几小时前的卡片点了发布，两边对不上。
 */
function assertNotExpired(run: Record<string, any>): void {
  if (String(run.status) === 'expired') {
    throw new ApiError(409, '这条任务的审批卡已超时挂起（视频已保留、未发布），请在管理端「审批中心」点「重新推送审批」或「重新生成」')
  }
}

/** 审批动作只接受待审批状态：卡片可能在重新生成/发布之后还很旧 */
function assertReviewing(run: Record<string, any>): void {
  if (String(run.status) !== 'review') {
    throw new ApiError(409, `当前状态不是待审批（${String(run.status || '未知')}），可能已重新生成或已处理，请刷新后再操作`)
  }
}

export async function approveFeishuRun(id: string, expectedVersion?: number): Promise<Record<string, any>> {
  const run = requireRun(id)
  assertNotExpired(run)
  assertReviewing(run)
  // 卡片按钮带 version 做乐观锁，避免重复审批覆盖后来的状态变更
  if (expectedVersion !== undefined && expectedVersion !== null && Number.isFinite(Number(expectedVersion))) {
    if (num(run.version) !== Number(expectedVersion)) throw new ApiError(409, '记录已被更新，请刷新后重试')
  }
  await tryWriteFeishuStatus(run, '草稿')
  // 回写是 HTTP 往返，期间可能已被驳回/再次审批：更新前重读版本再校验一次
  const fresh = getEntity('feishu_runs', id)
  if (expectedVersion !== undefined && expectedVersion !== null && Number.isFinite(Number(expectedVersion))) {
    if (num(fresh.version) !== num(run.version)) throw new ApiError(409, '记录已被更新，请刷新后重试')
  }
  // 2026-12-07：确认后只存草稿，不再调发布执行器。
  // 带货视频要挂小黄车，平台侧必须人工上传，自动发布反而会产出一条没挂车的作品。
  const updated = updateEntity('feishu_runs', id, {
    status: 'draft',
    version: num(fresh.version) + 1,
    approvedAt: nowIso(),
    errorMessage: '',
  })
  logFeishu(id, 'human', '人工确认：视频已存为草稿，请在平台后台上传并挂小黄车')
  void syncLedgerRow(updated, { 状态: '草稿' })
  return updated
}

export async function rejectFeishuRun(id: string, expectedVersion?: number): Promise<Record<string, any>> {
  const run = requireRun(id)
  if (expectedVersion !== undefined && expectedVersion !== null && Number.isFinite(Number(expectedVersion))) {
    if (num(run.version) !== Number(expectedVersion)) throw new ApiError(409, '记录已被更新，请刷新后重试')
  }
  await tryWriteFeishuStatus(run, '已驳回')
  const fresh = getEntity('feishu_runs', id)
  if (expectedVersion !== undefined && expectedVersion !== null && Number.isFinite(Number(expectedVersion))) {
    if (num(fresh.version) !== num(run.version)) throw new ApiError(409, '记录已被更新，请刷新后重试')
  }
  const updated = updateEntity('feishu_runs', id, {
    status: 'rejected',
    version: num(fresh.version) + 1,
    rejectedAt: nowIso(),
  })
  logFeishu(id, 'human', '人工驳回')
  return updated
}

/**
 * 卡片「重新生成」按钮 / 审批中心「重新生成」：按原脚本/卖点再排一次视频任务。
 * 已进入发布流程的记录不允许重来，避免平台侧出现两条内容；
 * 重新生成后清掉旧成片与待审批标记，等新任务完成再推一张新卡。
 */
export async function regenerateFeishuRun(id: string, expectedVersion?: number): Promise<Record<string, any>> {
  const run = requireRun(id)
  // 卡片按钮带 version：几小时前的旧卡片不能把已经重生成/重推审批的记录再打回生成中
  if (expectedVersion !== undefined && expectedVersion !== null && Number.isFinite(Number(expectedVersion))) {
    if (num(run.version) !== Number(expectedVersion)) throw new ApiError(409, '记录已被更新（可能已重新生成或重新推送审批），请用最新那张卡片操作')
  }
  const status = String(run.status || '')
  if (['generating', 'queued'].includes(status)) {
    throw new ApiError(409, '这条任务正在生成中，等这一版出来再决定要不要重生成')
  }
  if (['publishing', 'published', 'scheduled', 'monitoring', 'done'].includes(status)) {
    throw new ApiError(400, '该记录已进入发布流程，不能重新生成')
  }
  const product = run.product || {}
  const prompt = String(run.script || '').trim()
    || `围绕商品「${product.title || '未命名'}」生成带货短视频${run.hook ? `，开头使用钩子：${run.hook}` : ''}`
  const spec = specOf(run)
  const task = startVideoJob({
    kind: 'create',
    prompt,
    sourceUrl: product.url || undefined,
    // 重新生成沿用同一条机器人配置的模型，避免两版成片来自不同平台难对比
    modelId: (feishuConfig().cfg as any).videoModelId || undefined,
    cloneModelId: (feishuConfig().cfg as any).cloneModelId || undefined,
    // 人物/音色沿用这条记录原来的选择，重新生成不换人（要换人可在页面重新指定后再生成）
    imageUrl: String(run.avatarUrl || '') || undefined,
    voiceId: String(run.voiceId || '') || undefined,
    // 时长/画幅也沿用原快照：重生成是「同规格再来一版」，不是「换个规格试试」
    duration: spec.duration, ratio: spec.ratio,
    width: spec.width, height: spec.height,
  })
  const updated = updateEntity('feishu_runs', id, {
    status: 'generating',
    taskId: task.id,
    version: num(run.version) + 1,
    errorMessage: '',
    // 旧成片作废：避免新一版生成期间，页面/旧卡片还挂着上一版链接
    videoUrl: '',
    // 飞书素材 key 也一起清：不清的话新一版出片会复用旧 file_key，群里发的还是上一版
    videoFileKey: '',
    videoMessageId: '',
    videoError: '',
    pendingKind: '',
    pendingAt: '',
    terminatedAt: '',
    approvedAt: '',
    // 重新计时：上一版的耗时不能带到这一版
    generateStartedAt: nowIso(),
    generateElapsedMs: 0,
  })
  logFeishu(id, 'human', `重新生成视频，任务 ${task.id}`)
  // 台账与产品池同步「生成中」：人一眼能看出这一行在重跑，不是在等审批
  void syncLedgerRow(run, { 状态: '生成中', 视频链接: '' })
  const poolRow = run.poolRow
  if (poolRow) {
    void import('./feishu-product-pool.js')
      .then(({ writePoolRow }) => writePoolRow(poolRow, {
        generated: '是',
        videoUrl: '',
        // 重新生成算新一次生成：日期刷成今天，发布平台清空（旧平台是上一版的，别留在表里误导）
        generatedAt: Date.now(),
        platforms: [],
        note: `已重新生成（第 ${num(run.version) + 1} 版），完成后自动回写视频链接`,
      }))
      .catch((error) => console.warn('[feishu] 回写产品池失败：', error instanceof Error ? error.message : error))
  }
  return updated
}

/**
 * 审批超时后「重新推送审批卡」：成片还在，不重新生成，只是重新开一个审批窗口。
 * 用于人看到超时提醒时视频已经做好了，只差点一下确认的场景。
 */
/**
 * 「再次发送」：重新开一个审批窗口并把卡片再推一次（成片保留，不重新生成）。
 *
 * 覆盖三种「人没收到 / 没处理」的情况，这是审批中心里唯一需要人点一下就能救回来的动作：
 * - expired：审批超时挂起，成片还在
 * - review：卡片推了但没人点；或卡片本身没发出去（run.cardError 有值）
 * - failed：视频已经生成、之后才失败的（推卡接口报错、发布接口报错），成片仍在
 */
export async function reopenFeishuApproval(id: string): Promise<Record<string, any>> {
  const run = requireRun(id)
  const status = String(run.status || '')
  if (!['expired', 'review', 'failed'].includes(status)) {
    throw new ApiError(400, '只有「待审批 / 审批超时 / 生成后失败」且成片仍在的任务可以再次发送审批卡；视频没出来的请用「重新生成」')
  }
  if (!String(run.videoUrl || '')) {
    throw new ApiError(400, '这条任务没有成片（视频未生成或已被重新生成取代），请用「重新生成」')
  }
  const { cfg } = feishuConfig()
  const ttlMinutes = normalizeReviewTtl(cfg.reviewTtlMinutes)
  const updated = updateEntity('feishu_runs', id, {
    status: 'review',
    pendingKind: 'approval',
    pendingAt: nowIso(),
    reviewTtlMinutes: ttlMinutes,
    approvalTimeoutAction: normalizeApprovalTimeoutAction(cfg.approvalTimeoutAction),
    version: num(run.version) + 1,
    errorMessage: '',
    // 上一轮「卡片没发出去」的失败原因要清掉，否则页面一直挂着一条已经解决的报错
    cardError: '',
    terminatedAt: '',
  })
  logFeishu(id, 'human', `再次发送审批卡（${ttlMinutes} 分钟窗口）`)
  void syncLedgerRow(updated, { 状态: '待确认', 视频链接: feishuFileUrl(updated.videoUrl) })
  const poolRow = updated.poolRow
  if (poolRow) {
    void import('./feishu-product-pool.js')
      .then(({ writePoolRow }) => writePoolRow(poolRow, { note: '已再次发送审批卡，等待人工确认' }))
      .catch((error) => console.warn('[feishu] 回写产品池失败：', error instanceof Error ? error.message : error))
  }
  const pushed = await pushFeishuApprovalCard(updated)
  if (!pushed.ok) {
    // 卡片还是发不出去：状态留在 review（人能在页面直接确认发布），但要把原因抛给调用方
    throw new ApiError(502, `审批状态已重置，但卡片推送失败：${pushed.error || '未知错误'}`)
  }
  return getEntity('feishu_runs', id)
}

/** 按 run.targets 调真实发布执行器，成功后回填平台链接 */
/**
 * 把已发出去的平台回写到产品池「发布平台」列（多选）。
 * 只写真正发成功的（有 url / state=live）：发布失败的不写，避免表里写着发了、实际没发。
 */
function syncPoolPlatforms(run: Record<string, any> | null | undefined): void {
  const poolRow = run?.poolRow
  if (!poolRow) return
  const targets: Array<Record<string, any>> = Array.isArray(run?.targets) ? run.targets : []
  const live = targets
    .filter((t) => String(t.state || '') === 'live' || !!t.url)
    .map((t) => platformLabel(String(t.platform || '')))
    .filter(Boolean)
  if (!live.length) return
  void import('./feishu-product-pool.js')
    .then(({ writePoolRow }) => writePoolRow(poolRow, { platforms: [...new Set(live)] }))
    .catch((error) => console.warn('[feishu] 回写产品池发布平台失败：', error instanceof Error ? error.message : error))
}

export async function publishFeishuRun(id: string): Promise<Record<string, any>> {
  const run = requireRun(id)
  const targets: Array<Record<string, any>> = Array.isArray(run.targets) ? [...run.targets] : []
  if (!targets.length) throw new ApiError(400, '该记录没有配置发布平台目标')
  const errors: string[] = []
  for (const target of targets) {
    const platform = String(target.platform || '')
    const account = findAccount(platform)
    if (!account) {
      errors.push(`${platform}: 没有已连接的发布账号`)
      continue
    }
    try {
      const record = insertEntity('publish_records', {
        videoId: String(run.videoId || run.taskId || ''),
        videoTitle: String(run.hook || run.product?.title || ''),
        platform,
        accountId: account.id,
        videoUrl: String(run.videoUrl || ''),
        status: 'queued',
      })
      const published = await publishRecord(record.id)
      target.url = String(published.url || '')
      target.publishedAt = published.publishedAt
      target.state = 'live'
      logFeishu(run.id, 'card', `${platform} 发布成功：${target.url || published.platformPostId || '已发布'}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : '发布失败'
      errors.push(`${platform}: ${message}`)
      logFeishu(run.id, 'adapter', `${platform} 发布失败：${message}`)
    }
  }
  const updated = updateEntity('feishu_runs', run.id, {
    targets,
    status: errors.length ? (errors.length === targets.length ? 'failed' : 'published') : 'published',
    version: num(run.version) + 1,
    ...(errors.length ? { errorMessage: errors.join('；') } : { errorMessage: '' }),
  })
  // 产品池「发布平台」：部分成功也照实写已发出去的那几个
  syncPoolPlatforms(updated)
  if (errors.length === targets.length) throw new ApiError(502, errors.join('；'))
  return updated
}

/** 回写真实平台指标到 run.targets.stats，并写入 analytics_snapshots */
export async function backfillFeishuRun(id: string): Promise<Record<string, any>> {
  const run = requireRun(id)
  const targets: Array<Record<string, any>> = Array.isArray(run.targets) ? [...run.targets] : []
  if (!targets.length) throw new ApiError(400, '该记录没有可回填的平台目标')
  const errors: string[] = []
  let checked = 0
  for (const target of targets) {
    const platform = String(target.platform || '')
    const account = findAccount(platform)
    if (!account) {
      errors.push(`${platform}: 没有已连接的发布账号`)
      continue
    }
    let credential: Credential
    try { credential = readCredential(account) } catch (error) { errors.push(`${platform}: ${error instanceof Error ? error.message : '凭证读取失败'}`); continue }
    const apiUrl = String(credential.dataApiUrl || credential.apiBaseUrl || account.data?.dataApiUrl || '')
    const token = String(credential.accessToken || credential.token || account.data?.accessToken || '')
    if (!apiUrl || !token) { errors.push(`${platform}: 未配置平台数据接口或访问令牌`); continue }
    try {
      assertSafeOutboundUrl(apiUrl)
      // 这条打的是各平台自己的数据接口，不是飞书，别套飞书的错误翻译
      const payload = await fetchJson(apiUrl, { method: 'GET', headers: { Authorization: `Bearer ${token}` } })
      const row = Array.isArray(payload) ? payload[0] : (payload?.data?.items?.[0] || payload?.data?.list?.[0] || payload?.data || payload)
      const metrics = {
        views: num(row?.views ?? row?.play_count),
        likes: num(row?.likes ?? row?.digg_count),
        comments: num(row?.comments ?? row?.comment_count),
        gmv: num(row?.gmv ?? row?.amount),
        checkedAt: nowIso(),
      }
      target.stats = metrics
      target.backfill = 'session'
      target.state = 'live'
      checked += 1
      insertEntity('analytics_snapshots', {
        id: newId('snap'),
        videoId: String(run.videoId || run.taskId || ''),
        platform,
        ...metrics,
        capturedAt: metrics.checkedAt,
        source: 'feishu-backfill',
      })
      logFeishu(run.id, 'adapter', `${platform} 数据回填成功：浏览 ${metrics.views}，GMV ${metrics.gmv}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : '数据回填失败'
      errors.push(`${platform}: ${message}`)
      logFeishu(run.id, 'adapter', `${platform} 数据回填失败：${message}`)
    }
  }
  const updated = updateEntity('feishu_runs', run.id, {
    targets,
    status: checked ? (checked === targets.length ? 'done' : 'monitoring') : 'failed',
    version: num(run.version) + 1,
    ...(errors.length ? { errorMessage: errors.join('；') } : { errorMessage: '' }),
  })
  if (!checked) throw new ApiError(502, errors.join('；') || '没有回填到任何真实数据')
  return updated
}

/**
 * 人工回填发布链接：前端把平台回执交给服务端落库，服务端按平台更新对应目标，
 * 只有全部目标都有链接时才把 run 标记为 published。
 */
export function recordFeishuPublish(
  id: string,
  platform: string,
  url: string,
  source = 'manual',
): Record<string, any> {
  const run = requireRun(id)
  if (!/^https?:\/\//i.test(url)) throw new ApiError(400, '发布链接必须是 http(s) 地址')
  const targets: Array<Record<string, any>> = Array.isArray(run.targets) ? [...run.targets] : []
  const target = targets.find((item) => String(item.platform || '') === platform)
  if (!target) throw new ApiError(400, '该记录没有这个发布平台目标')
  target.url = url
  target.publishedAt = nowIso()
  target.state = 'live'
  target.backfill = source === 'session' ? 'session' : 'manual'
  const allLive = targets.length > 0 && targets.every((item) => !!item.url)
  const updated = updateEntity('feishu_runs', id, {
    targets,
    version: num(run.version) + 1,
    ...(allLive ? { status: 'published', errorMessage: '' } : {}),
  })
  logFeishu(id, 'human', `人工回填发布链接（${platform}）：${url}`)
  // 发布结果也回写到表：发布平台/链接/状态，一行看全
  const liveUrls = targets.map((t) => String(t.url || '')).filter(Boolean)
  const livePlatforms = targets.filter((t) => !!t.url).map((t) => platformLabel(String(t.platform || '')))
  void syncLedgerRow(updated, {
    ...(allLive ? { 状态: '已发布' } : {}),
    发布平台: livePlatforms.join('、'),
    发布链接: liveUrls.join(' '),
  })
  // 人工补链接也算发布完成，产品池「发布平台」同步写上
  syncPoolPlatforms(updated)
  return { ...updated, stats: target.stats || null }
}

/** 重新校验单个平台的发布回执：数据必须来自平台接口，不能由前端伪造 */
export async function recheckFeishuRun(id: string, platform: string): Promise<Record<string, any>> {
  await backfillFeishuRun(id)
  const run = getEntity('feishu_runs', id)
  const targets: Array<Record<string, any>> = Array.isArray(run.targets) ? run.targets : []
  const target = targets.find((item) => String(item.platform || '') === platform)
  return { stats: target?.stats || null, run }
}

/**
 * 文件夹 token 归一化：用户在浏览器里点「复制链接」拿到的是整条 URL，
 * 形如 https://xxx.feishu.cn/drive/folder/fldcnAbCdEf123456 ，直接粘进来必然报错。
 * 这里统一从 URL / 带参数的串里抠出 fld 开头的那一段。
 */
export function normalizeFolderToken(raw: unknown): string {
  const text = String(raw || '').trim()
  if (!text) return ''
  // 优先认 URL 路径里的 /folder/<token>
  const byPath = text.match(/\/folder\/([A-Za-z0-9_-]+)/)
  if (byPath) return byPath[1]
  // 其次认 fld 开头的裸 token（fldcn… / fld…）
  const byToken = text.match(/\b(fld[A-Za-z0-9_-]{6,})/)
  if (byToken) return byToken[1]
  return text
}

/**
 * 校验「归属文件夹」是否真的可写。
 * 用列举子项来判断：应用对该文件夹没有协作者权限时，这个请求会直接 403/99991672；
 * 有权限则正常返回（哪怕是空列表），比等到建表那一步才报错好定位。
 */
export async function checkFeishuFolder(rawToken: string, scope: FeishuCredScope = {}): Promise<Record<string, any>> {
  const { appId, appSecret } = feishuConfig(scope)
  const folderToken = normalizeFolderToken(rawToken)
  if (!folderToken) throw new ApiError(400, '请填写文件夹 token')
  const token = await feishuToken(appId, appSecret)
  const payload = await fetchFeishuJson(
    `${FEISHU_BASE}/drive/v1/files?folder_token=${encodeURIComponent(folderToken)}&page_size=20`,
    { headers: { Authorization: `Bearer ${token}` } },
  )
  if (payload?.code) throw feishuFailure(payload, '读取文件夹失败')
  const files: any[] = Array.isArray(payload?.data?.files) ? payload.data.files : []
  return {
    ok: true,
    token: folderToken,
    count: files.length,
    // 列几个名字出来，用户一眼能认出「就是它」
    names: files.slice(0, 5).map((f) => String(f?.name || '')),
    hint: folderToken === String(rawToken || '').trim() ? '' : `已从链接中提取 token：${folderToken}`,
  }
}

/**
 * 台账字段清单（固定 schema）。
 *
 * 这是整条流水线唯一的数据契约：左边是「读什么」（商品/线索/脚本 → 生成视频），
 * 右边是「写什么」（状态/视频链接/发布链接 → 回写同一行）。
 * 一条记录 = 一个商品的一轮带货，程序要什么就按这列名取，不依赖用户自己加字段。
 *
 * 建新表和「接管已有表」共用这一份 —— 两边各写一遍必然漂移，
 * 漂移的后果是写记录时字段不存在（飞书报 1254001 / 字段校验失败）。
 */
// 兼容旧调用方：老流程只建一张「任务台账」，字段清单保持原样
export const FEISHU_LEDGER_FIELDS: Array<{ field_name: string; type: number }> = [
  // —— 输入：这轮要带什么货 ——
  '商品标题', '商品链接', '商品图片', '商品SKU', '价格', '店铺', '商品平台',
  // —— 过程：模型产出的口播与素材 ——
  '脚本', '钩子', '卖点', '痛点', '适用人群', '分镜脚本', '封面',
  // —— 上下文：为什么选它 ——
  '热点关键词', '热点平台', '热度',
  // —— 分类：一级来自机器人绑定品类、二级页面手填（流程二产品池） ——
  '一级分类', '二级分类',
  // —— 输出：跑到哪一步、发到哪 ——
  '状态', '视频链接', '发布平台', '发布链接', '失败原因', '备注',
  // —— 绑定：指回采集的视频（新老流程共用） ——
  '关联视频ID', '商品ID', '搜索方式',
].map((field_name) => ({ field_name, type: 1 }))

/**
 * 保证某张表具备固定 schema：缺什么补什么，已有的原样不动。
 * 幂等、只读判断后写，所以可以在每轮执行前安全调用。
 * 返回本次补上的字段名（空数组 = 本来就齐全）。
 */
/**
 * 刚建出来的多维表格会有一段「数据未就绪」的抖动：立刻建表/加字段会报
 * `Data not ready, please try again later`。这不是权限问题，等几百毫秒重试就好。
 * 以前没这道重试，补字段只能串行慢慢来（每列一次请求，30-60s），页面就一直转圈。
 */
async function feishuRetryReady<T>(fn: () => Promise<T>, attempts = 6): Promise<T> {
  let last: unknown
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn()
    } catch (error) {
      last = error
      const msg = error instanceof Error ? error.message : String(error)
      if (!/not ready|try again later|数据未就?绪|internal error/i.test(msg)) throw error
      await new Promise((resolve) => setTimeout(resolve, 350 * (i + 1)))
    }
  }
  throw last
}

export async function ensureLedgerFields(
  appTokenRaw: string,
  tableIdRaw: string,
  scope: FeishuCredScope = {},
): Promise<string[]> {
  const appToken = String(appTokenRaw || '')
  const tableId = String(tableIdRaw || '')
  if (!appToken || !tableId) throw new ApiError(400, '缺少 appToken / tableId，无法校验字段')
  const { appId, appSecret } = feishuConfig(scope)
  const token = await feishuToken(appId, appSecret)
  const base = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}`
  const fieldList = await fetchFeishuJson(`${base}/fields?page_size=200`, { headers: { Authorization: `Bearer ${token}` } })
  const exists = new Set(
    (Array.isArray(fieldList?.data?.items) ? fieldList.data.items : []).map((f: any) => String(f?.field_name || '')),
  )
  const missing = FEISHU_LEDGER_FIELDS.filter((f) => !exists.has(f.field_name))
  // 逐列串行在飞书那边非常慢（20 多列能跑 30s+，页面看着像卡死）。
  // 按 6 列一批并发：既快又不会撞飞书的数据表接口频率限制。
  const addOne = (field: { field_name: string; type: number }) =>
    feishuRetryReady(() =>
      fetchFeishuJson(`${base}/fields`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(field),
      }),
    )
  for (let i = 0; i < missing.length; i += 6) {
    await Promise.all(missing.slice(i, i + 6).map(addOne))
  }
  return missing.map((f) => f.field_name)
}

/**
 * 把结果回写到这一轮对应的那一行（按 recordId）。
 *
 * 表就是唯一台账：视频出没出来、发没发出去、失败原因，都写回商品那一行，
 * 用户不用在两个系统之间对账。回写失败只告警，不能影响主流程。
 */
export async function syncLedgerRow(
  run: Record<string, any>,
  fields: Record<string, any>,
): Promise<boolean> {
  const appToken = String(run.bitableAppToken || '')
  const tableId = String(run.bitableTableId || '')
  const recordId = String(run.recordId || '')
  if (!appToken || !tableId || !recordId) return false
  try {
    const { appId, appSecret } = feishuConfig()
    const token = await feishuToken(appId, appSecret)
    await fetchFeishuJson(
      `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields }),
      },
    )
    return true
  } catch (error) {
    console.warn('[feishu] 回写台账行失败：', error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * 把飞书新文档自带的默认表改成「台账」的样子。
 *
 * 默认表是「文本（主字段）/ 单选 / 日期 / 附件」——直接在上面补字段，文档里会留着一排
 * 永远是空的模板列，用户看到的就是「字段不对」。这里只对**刚建的空表**做：
 * 主字段改名成「商品标题」、删掉模板列、表名改成「任务台账」。
 * 任何一步失败都只是告警：后面 ensureLedgerFields 仍会把台账列补齐。
 */
async function normalizeNewLedgerTable(appToken: string, tableId: string, token: string): Promise<void> {
  const base = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}`
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  try {
    const list = await fetchFeishuJson(`${base}/fields?page_size=100`, { headers: { Authorization: `Bearer ${token}` } })
    const items: any[] = Array.isArray(list?.data?.items) ? list.data.items : []
    const primaryName = String(FEISHU_LEDGER_FIELDS[0]?.field_name || '商品标题')
    const primary = items.find((f) => f?.is_primary)
    if (primary && String(primary.field_name || '') !== primaryName) {
      await fetchFeishuJson(`${base}/fields/${encodeURIComponent(String(primary.field_id || ''))}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ field_name: primaryName, type: 1 }),
      })
    }
    // 这张表是刚建的空表：除了台账需要的列，其余（单选/日期/附件…，按语言不同名字会变）
    // 一律删掉，避免文档里留一排永远空着的模板列
    const ledgerNames = new Set(FEISHU_LEDGER_FIELDS.map((f) => f.field_name))
    for (const f of items) {
      if (f?.is_primary) continue
      if (ledgerNames.has(String(f?.field_name || ''))) continue
      await fetchFeishuJson(`${base}/fields/${encodeURIComponent(String(f.field_id || ''))}`, { method: 'DELETE', headers })
    }
    await fetchFeishuJson(base, { method: 'PATCH', headers, body: JSON.stringify({ name: '任务台账' }) })
  } catch (error) {
    console.warn('[feishu] 默认表改成台账样式失败（不影响补字段）：', error instanceof Error ? error.message : error)
  }
}

export interface CreateLedgerTableOptions {
  name?: string
  /**
   * 用哪份凭证建表。默认走全局配置（定时/运行链路）；
   * 「编辑配置」里给还没生效的机器人建台账时必须传它自己的凭证。
   */
  creds?: { appId?: string; appSecret?: string }
  /** 建到哪个文件夹。默认取配置里的 tableFolderToken */
  folderToken?: string
  /**
   * 建完是否写回全局 settings('feishu')。默认写（运行时能直接读到新表）；
   * 给单台机器人建表时传 false —— 否则一台没生效的机器人会把全局台账换掉。
   */
  persist?: boolean
}

/** 由机器人用 tenant_access_token 创建飞书多维表格，并写回当前租户的飞书配置 */
export async function createFeishuTable(opts: CreateLedgerTableOptions = {}): Promise<Record<string, any>> {
  const scoped = opts.creds?.appId && opts.creds?.appSecret
    ? feishuConfig({ appId: opts.creds.appId, appSecret: opts.creds.appSecret })
    : feishuConfig()
  const { cfg, appId, appSecret } = scoped
  // 表名必须跟着「这一轮流程的开始时刻」走。以前这里会 fallback 到 cfg.tableName，
  // 而 cfg.tableName 是上一轮写回的表名 —— 结果点两次「立即建表」拿到同名表，页面上看着像没生效。
  const name = String(opts.name || ledgerTableNameAt(new Date()))
  const token = await feishuToken(appId, appSecret)
  const appPayload = await fetchFeishuJson(`${FEISHU_BASE}/bitable/v1/apps`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      name,
      // 界面上填的 tableFolderToken 优先：folderToken 是早期字段，留着只为兼容存量配置
      ...(normalizeFolderToken(opts.folderToken ?? cfg.tableFolderToken ?? cfg.folderToken)
        ? { folder_token: normalizeFolderToken(opts.folderToken ?? cfg.tableFolderToken ?? cfg.folderToken) }
        : {}),
    }),
  })
  const appToken = String(appPayload?.data?.app?.app_token || '')
  // 飞书业务错误是 HTTP 200 + code：99991672 缺 bitable:app、别人的 folder_token 也会报这个。
  // 统一交给 feishuFailure 翻成「去开哪个权限」，不然前端只看到一句英文文档链接。
  if (!appToken) throw feishuFailure(appPayload, '飞书没有返回 app_token')
  // 字段清单与台账行读取字段一一对应；SKU/价格/店铺/热度/热点平台/封面此前漏建（列名保留历史契约），
  // 读取时拿到空值（数据缺失但不报错）
  const tableFields = FEISHU_LEDGER_FIELDS
  // 建表工具：飞书要求参数包在 table 里；响应是 data.table_id（平铺），老版本也返回过嵌套结构。
  const createTable = async (tableName: string, fields: Array<{ field_name: string; type: number }>) => {
    const payload = await fetchFeishuJson(
      `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ table: { name: tableName, default_view_name: tableName, fields } }),
      },
    )
    const id = String(payload?.data?.table_id || payload?.data?.table?.table_id || '')
    if (!id) throw feishuFailure(payload, `飞书没有返回数据表「${tableName}」的 table_id`)
    return id
  }

  // 飞书新建多维表格时会自带一张默认数据表，列是「文本 / 单选 / 日期 / 附件」。
  // 以前直接拿它当台账、只补字段，结果文档里留着一堆空列（单选/日期/附件），
  // 用户看到的就是「字段不对」。这里先把它改成台账的样子：表名、主字段、删掉多余列。
  let tableId = ''
  const listed = await fetchFeishuJson(
    `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables?page_size=100`,
    { headers: { Authorization: `Bearer ${token}` } },
  )
  const existing: any[] = Array.isArray(listed?.data?.items) ? listed.data.items : []
  const defaultTableId = existing.length ? String(existing[0]?.table_id || '') : ''
  if (defaultTableId) {
    // 刚建出来的文档里只有飞书自带的默认表（文本/单选/日期/附件）。
    // 旧做法是「留着默认表逐列补 23 列」—— 每列一次飞书请求，串行下来 30-60s，保存按钮一直转圈。
    // 现在：一次请求建出 27 列齐全的「任务台账」，再把默认表删掉。
    // 注意飞书不允许删「最后一张表」，所以必须先建后删（先删会报 The last table cannot be deleted）。
    try {
      tableId = await feishuRetryReady(() => createTable('任务台账', tableFields))
      try {
        await fetchFeishuJson(
          `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(defaultTableId)}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
        )
      } catch (error) {
        // 删不掉只是文档里多一张空表：把它的列改成台账样式，别让用户看到「单选/日期/附件」
        await normalizeNewLedgerTable(appToken, defaultTableId, token)
        console.warn('[feishu] 默认表删不掉，已原地改造：', error instanceof Error ? error.message : error)
      }
    } catch (error) {
      // 连第二张表都建不出来：退回「改默认表 + 逐列补齐」
      tableId = defaultTableId
      await normalizeNewLedgerTable(appToken, defaultTableId, token)
      console.warn('[feishu] 新建任务台账失败，改为改造默认表：', error instanceof Error ? error.message : error)
    }
  } else {
    tableId = await feishuRetryReady(() => createTable('任务台账', tableFields))
  }
  // 字段必须补齐：缺列会让「写台账」整条失败，还会把商品再生成一遍。
  // 以前这里 catch 住只打日志 —— 用户的文档就停在默认 4 列，页面也不报错。
  try {
    // 凭证作用域要跟着建表走：给未生效机器人建表时用的是它自己的 app_token，
    // 用全局凭证补字段会 403，然后被静默吞掉。
    await ensureLedgerFields(appToken, tableId, { appId, appSecret })
  } catch (error) {
    const msg = error instanceof Error ? error.message : '未知错误'
    throw new ApiError(500, `台账文档「${name}」已建好，但字段没补齐（${msg}）：到「编辑配置 → 写入台账」点「校验字段」重试`)
  }

  // 爆款视频表：新流程不再采集爆款，新建文档里不再造这张空表；接管的老文档如果有就沿用
  const videoExisting = existing.find((t) => String(t?.name || '') === '爆款视频')
  const videoTableId = videoExisting ? String(videoExisting.table_id || '') : ''

  // 页面「打开」读 bitableUrl，流水线解析读 tableUrl。以前这里只写 tableUrl，
  // 结果表名变成了新表、链接还停在上一轮（已删除）的表，点开看到「该文档已被删除」。
  const bitableUrl = `https://feishu.cn/base/${appToken}?table=${tableId}`
  const next = {
    ...cfg,
    tableName: name,
    bitableAppToken: appToken,
    bitableTableId: tableId,
    // 双表：爆款视频表 id；老流程只有单表时这里为空
    bitableVideoTableId: videoTableId,
    tableUrl: bitableUrl,
    bitableUrl,
  }
  if (opts.persist !== false) {
    setSetting('feishu', next)
    // 机器人记录是页面「当前表」的数据源，不同步的话建完表页面还显示旧名字
    try {
      const { syncActiveBotFromConfig } = await import('../feishu-bots.js')
      syncActiveBotFromConfig(next)
    } catch (error) {
      console.warn('[feishu] 建表后同步机器人台账信息失败：', error instanceof Error ? error.message : error)
    }
  }
  return { name, url: bitableUrl, appToken, tableId, videoTableId, config: next }
}

export interface DailyLedgerOptions {
  /** 用哪一天命名（不传取当前时刻） */
  at?: Date | string
  /** 直接指定完整表名；不传则按 `YYYY-MM-DD HH:mm <前缀>` 生成 */
  name?: string
  /** 流程二产品池里配的表名前缀（默认「带货台账」） */
  tableNamePrefix?: string
  creds?: { appId?: string; appSecret?: string }
  folderToken?: string
  persist?: boolean
}

/**
 * 「当天的台账」：一天一张、当天复用、跨天新建。
 *
 * 为什么要有这层：
 * 1. 调度器同一天可能触发多轮，每轮都新建文档 → 文件夹里一天冒出好几份，
 *    用户以为是「重复生成」；
 * 2. 之前的名字带 `HH:mm`，同一张表在两轮之间对不上，回写也容易打到旧文档；
 * 3. 机器人记录里可能存着**产品池表**（用户把产品池链接粘到台账那一栏过），
 *    不做校验就会把商品写进输入表 —— 这里明确排除。
 */
export async function ensureDailyLedgerTable(opts: DailyLedgerOptions = {}): Promise<Record<string, any>> {
  const at = opts.at ? new Date(opts.at) : new Date()
  const { appId } = opts.creds?.appId && opts.creds?.appSecret
    ? feishuConfig({ appId: opts.creds.appId, appSecret: opts.creds.appSecret })
    : feishuConfig()
  // 表名前缀优先用调用方传的；没传就取这台机器人产品池里配的。
  const bot = listBots().find((b) => appId && String(b.appId || '') === appId)
  const prefix = String(opts.tableNamePrefix || bot?.productPool?.tablePrefix || '').trim()
  const name = String(opts.name || '').trim() || ledgerDocName(at, prefix)

  // 每次会话一张新表：表名带当天日期 + 时分，直接在配置文件夹下新建，
  // 不复用当天早些时候建过的旧表；产品池表是输入，不会被当成台账（createFeishuTable 单独建表）。
  return createFeishuTable({ name, creds: opts.creds, folderToken: opts.folderToken, persist: opts.persist })
}

/**
 * 列出一个文件夹（不传 = 应用根目录）里的多维表格。
 * 用途：用户自己先在飞书里建好了表，希望程序直接用它，而不是再建一张。
 */
export async function listFeishuBitables(folderToken?: string, scope: FeishuCredScope = {}): Promise<Array<Record<string, any>>> {
  const { appId, appSecret } = feishuConfig(scope)
  const token = await feishuToken(appId, appSecret)
  const fld = normalizeFolderToken(folderToken || '')
  const url = `${FEISHU_BASE}/drive/v1/files?page_size=100${fld ? `&folder_token=${encodeURIComponent(fld)}` : ''}`
  const payload = await fetchFeishuJson(url, { headers: { Authorization: `Bearer ${token}` } })
  const files: any[] = Array.isArray(payload?.data?.files) ? payload.data.files : []
  return files
    .filter((f) => String(f?.type || '') === 'bitable')
    .map((f) => ({
      name: String(f?.name || '未命名多维表格'),
      token: String(f?.token || ''),
      url: String(f?.url || ''),
      // 飞书这里给的是秒级字符串时间戳
      createdAt: f?.created_time ? new Date(Number(f.created_time) * 1000).toISOString() : '',
    }))
}

/**
 * 接管一张已存在的多维表格：选数据表 → 补齐台账字段 → 写回配置。
 *
 * 为什么不复用 createFeishuTable：那张表是用户自己建的，字段可能一个都没有，
 * 直接接管会让后续写记录全部失败。这里缺什么补什么，已有的字段原样不动。
 */
/**
 * 列出某个多维表格里的数据表。
 *
 * 一个多维表格文件里通常有多张数据表，之前接管时后端自己挑（优先叫「任务台账」的，否则第一张），
 * 用户选的「文件」和最终落库的「表」对不上，页面就表现成「选了没生效」。
 * 现在把这一步交回前端：选文件 → 列出表 → 用户点哪张就是哪张。
 */
export async function listFeishuBitableSheets(
  appTokenRaw: string,
  scope: FeishuCredScope = {},
): Promise<Array<{ tableId: string; name: string }>> {
  const appToken = String(appTokenRaw || '').trim()
  if (!appToken) throw new ApiError(400, '缺少多维表格 app_token')
  const { appId, appSecret } = feishuConfig(scope)
  const token = await feishuToken(appId, appSecret)
  const payload = await fetchFeishuJson(
    `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables?page_size=100`,
    { headers: { Authorization: `Bearer ${token}` } },
  )
  const items: any[] = Array.isArray(payload?.data?.items) ? payload.data.items : []
  return items
    .map((t) => ({ tableId: String(t?.table_id || ''), name: String(t?.name || '数据表') }))
    .filter((t) => t.tableId)
}

export async function adoptFeishuBitable(
  appTokenRaw: string,
  tableIdRaw?: string,
  scope: FeishuCredScope = {},
  opts: { persist?: boolean } = {},
): Promise<Record<string, any>> {
  const { cfg, appId, appSecret } = feishuConfig(scope)
  const appToken = String(appTokenRaw || '').trim()
  if (!appToken) throw new ApiError(400, '请先选择要接管的多维表格')
  const token = await feishuToken(appId, appSecret)
  const auth = { headers: { Authorization: `Bearer ${token}` } }
  const base = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}`

  const tableList = await fetchFeishuJson(`${base}/tables?page_size=100`, auth)
  const tables: any[] = Array.isArray(tableList?.data?.items) ? tableList.data.items : []
  if (!tables.length) throw new ApiError(400, '这个多维表格里还没有数据表，先在飞书里建一个数据表再来接管')
  // 显式传了 table_id 就用它（用户在下拉里点的那张）；没传才退化成旧逻辑
  const wanted = String(tableIdRaw || '').trim()
  const picked = wanted
    ? tables.find((t) => String(t?.table_id || '') === wanted)
    : tables.find((t) => String(t?.name || '') === '任务台账') || tables[0]
  if (!picked) throw new ApiError(400, '选中的数据表已不存在，请刷新后重新选择')
  const tableId = String(picked?.table_id || '')
  if (!tableId) throw new ApiError(502, '飞书没有返回 table_id')
  const tableName = String(picked?.name || '数据表')

  // 固定 schema：缺什么补什么（幂等），这样「数据表」和「任务台账」接管后完全等价
  const added = await ensureLedgerFields(appToken, tableId, scope)

  const url = `https://feishu.cn/base/${appToken}?table=${tableId}`
  const next = {
    ...cfg,
    bitableAppToken: appToken,
    bitableTableId: tableId,
    bitableUrl: url,
    // 与页面「打开」用同一个地址；漏了 tableUrl 会让流水线仍按旧表读写
    tableUrl: url,
    // 接管后以实际数据表名为准（用户自己起的名字），别再显示上一张表的名字
    tableName,
    tableCreatedAt: String(cfg.tableCreatedAt || nowIso()),
  }
  if (opts.persist !== false) {
    setSetting('feishu', next)
    // 机器人管理页读的是另一份清单：接管完同步过去，否则列表/配置页还显示旧表，
    // 用户会以为「选了没生效」
    try {
      const { syncActiveBotFromConfig } = await import('../feishu-bots.js')
      syncActiveBotFromConfig(next)
    } catch (error) {
      console.warn('[feishu] 接管后同步机器人记录失败：', error instanceof Error ? error.message : error)
    }
  }
  return {
    appToken,
    tableId,
    url,
    tableName,
    addedFields: added,
    keptFields: FEISHU_LEDGER_FIELDS.map((f) => f.field_name).filter((n) => !added.includes(n)),
    config: next,
  }
}

/* ==========================================================================
 * 每次执行一张台账表：命名、行生成、写行
 * ========================================================================== */

/**
 * 台账表名：`YYYY-MM-DD <前缀>`，一天一张、当天复用。
 * 时间取运行时刻，飞书云文档里一眼能看出「这张表是哪一轮的产物」，同一轮也不会重复建表。
 */
export function ledgerTableName(startAt: Date = new Date()): string {
  // 表名按流程开始时刻（上海时间），例如「2026-12-05 带货台账」
  return ledgerTableNameAt(startAt)
}

/**
 * 「立即建表」（测试用）的台账表名：按当前日期命名，一天一张。
 */
export function plannedLedgerTableName(): string {
  return ledgerTableNameAt(new Date())
}


/**
 * 批量写入台账（飞书 batch_create 上限 500 条，一轮最多 20 条，一次就够）。
 * 返回落库后的记录（含 record_id），让调用方在「列表暂时读不到」时也能接着跑。
 */
export async function writeLedgerRows(
  cfg: FeishuConfig,
  rows: Array<Record<string, any>>,
): Promise<Array<{ recordId: string; fields: Record<string, any> }>> {
  const appToken = String(cfg.bitableAppToken || '')
  const tableId = String(cfg.bitableTableId || '')
  if (!appToken || !tableId) throw new ApiError(400, '还没有台账表，无法写入')
  if (!rows.length) return []
  const { appId, appSecret } = feishuConfig()
  const token = await feishuToken(appId, appSecret)
  const payload = await fetchFeishuJson(
    `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/batch_create`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ records: rows.map((fields) => ({ fields })) }),
    },
  )
  const created: any[] = Array.isArray(payload?.data?.records) ? payload.data.records : []
  return created
    .map((r, i) => ({
      recordId: String(r?.record_id || r?.recordId || ''),
      fields: (r?.fields && typeof r.fields === 'object' ? r.fields : rows[i] || {}) as Record<string, any>,
    }))
    .filter((r) => r.recordId)
}


/* ==========================================================================
 * 卡片内选发布平台 / 时机
 * ========================================================================== */

/** 卡片里可选的发布平台（与前端 ACTIVE_PLATFORMS 一致；TikTok / 视频号已下线） */
export const CARD_PLATFORM_CHOICES: Array<{ value: string; label: string }> = [
  { value: 'douyin', label: '抖音' },
  { value: 'xiaohongshu', label: '小红书' },
  { value: 'kuaishou', label: '快手' },
]

/** HH:mm → 下一个该时刻的 ISO（按 Asia/Shanghai 算，过点则顺延到明天） */
export function nextPublishIso(hhmm: string): string {
  const shNow = new Date(Date.now() + 8 * 3600_000)
  const [h, m] = String(hhmm || '20:00').split(':').map(Number)
  const target = new Date(Date.UTC(
    shNow.getUTCFullYear(), shNow.getUTCMonth(), shNow.getUTCDate(),
    Number.isFinite(h) ? h : 20, Number.isFinite(m) ? m : 0, 0,
  ))
  if (target.getTime() <= shNow.getTime()) target.setUTCDate(target.getUTCDate() + 1)
  return new Date(target.getTime() - 8 * 3600_000).toISOString()
}

/**
 * 卡片表单提交：以人在卡片上勾的平台和时机为准。
 * - 立即发送 → 直接进发布执行器；
 * - 定时发送 → 落 scheduled + publishAtIso，由调度器到点发。
 */
export async function applyPublishChoice(id: string, form: Record<string, any>): Promise<Record<string, any>> {
  const run = requireRun(id)
  assertNotExpired(run)
  assertReviewing(run)
  const raw = form?.platforms
  const rawList = Array.isArray(raw) ? raw : raw ? [raw] : []
  const allowed = CARD_PLATFORM_CHOICES.map((c) => c.value)
  const labels = CARD_PLATFORM_CHOICES.map((c) => c.label).join('/')
  // 画幅维度：成片是 3:4 就只能发小红书。
  // 卡片已经只列这些平台了，这一层是防伪造回调和历史数据（改画幅前选过的平台）。
  const ratio = normalizeVideoRatio(run.videoRatio)
  const ratioAllowed = platformsForRatio(ratio)

  // 只认白名单里的值：卡片上没有输入框，正常提交不会带别的；
  // 万一有人伪造回调塞了别的平台，这里直接拒掉，而不是静默忽略。
  const picked: string[] = []
  const rejected: string[] = []
  const ratioRejected: string[] = []
  for (const item of rawList) {
    const value = String(
      (item && typeof item === 'object' ? (item as any).value ?? (item as any).text : item) ?? '',
    ).trim()
    if (!value) continue
    if (!allowed.includes(value)) { rejected.push(value); continue }
    if (!ratioAllowed.includes(value)) { ratioRejected.push(value); continue }
    if (!picked.includes(value)) picked.push(value)
  }
  if (rejected.length) {
    throw new ApiError(400, `发布平台只能选 ${labels}，不支持「${rejected.join('、')}」`)
  }
  if (ratioRejected.length) {
    throw new ApiError(400, `当前成片是 ${ratio}，只能发布到 ${ratioAllowed.map(platformLabel).join('、')}，不能选「${ratioRejected.map(platformLabel).join('、')}」。要发这些平台请先「重新生成」并改用 9:16`)
  }
  if (!picked.length) {
    throw new ApiError(400, `请至少选择一个发布平台（${labels}），支持单选或多选`)
  }
  if (picked.length > allowed.length) {
    throw new ApiError(400, `发布平台最多 ${allowed.length} 个`)
  }

  const timing = String(form?.timing || 'now') === 'scheduled' ? 'scheduled' : 'now'
  const at = String(form?.publishAt || '').trim()
  if (timing === 'scheduled' && !/^\d{1,2}:\d{2}$/.test(at)) {
    throw new ApiError(400, '定时发送需要填写 HH:mm 格式的发布时间，例如 20:00')
  }
  const hhmm = at.length === 4 ? `0${at}` : at

  const targets = picked.map((platform: string) => ({ platform, state: 'pending', stats: {} }))
  const base = {
    targets,
    publishTiming: timing,
    publishAt: timing === 'scheduled' ? hhmm : String(run.publishAt || ''),
    publishPlatforms: picked,
    version: num(run.version) + 1,
    errorMessage: '',
  }

  const updated = updateEntity('feishu_runs', id, {
    ...base,
    status: timing === 'scheduled' ? 'scheduled' : 'publishing',
    ...(timing === 'scheduled' ? { publishAtIso: nextPublishIso(hhmm) } : {}),
    approvedAt: nowIso(),
  })

  if (timing === 'scheduled') {
    // 定时：到点由调度器 publishDueScheduledRuns 调 publishFeishuRun 上传，不在此处发
    logFeishu(id, 'human', `已选定时发布（平台：${picked.map(platformLabel).join('、')}，计划 ${hhmm}），到点自动上传`)
    void syncLedgerRow(updated, { 状态: '待定时发布' })
    return updated
  }

  // 立即：直接走浏览器上传发布（publishFeishuRun 内部按平台建发布记录并上传）
  try {
    const published = await publishFeishuRun(id)
    void syncLedgerRow(published, { 状态: '已发布' })
    return published
  } catch (error) {
    const message = error instanceof Error ? error.message : '发布失败'
    logFeishu(id, 'adapter', `立即发布失败：${message}`)
    void syncLedgerRow(updated, { 状态: '发布失败', 失败原因: message })
    throw error
  }
}

/**
 * 到点的定时「发布」：调度器轮询到点后，调 publishFeishuRun 走浏览器自动上传。
 * 上传失败落 failed，由审批中心/重新生成兜底；不再只落草稿。
 */
export async function publishDueScheduledRuns(): Promise<number> {
  const due: Array<Record<string, any>> = []
  try {
    for (let p = 1; p <= 5; p++) {
      const page = listEntities('feishu_runs', { where: 'status = ?', params: ['scheduled'], page: p, pageSize: 100 }).list
      if (!page.length) break
      due.push(...page)
      if (page.length < 100) break
    }
  } catch {
    return 0
  }
  let sent = 0
  for (const run of due) {
    const at = Date.parse(String(run.publishAtIso || ''))
    if (!Number.isFinite(at) || at > Date.now()) continue
    try {
      await publishFeishuRun(run.id)
      logFeishu(run.id, 'system', '定时到点：已自动上传发布')
      sent += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : '定时发布失败'
      updateEntity('feishu_runs', run.id, { status: 'failed', errorMessage: message })
      logFeishu(run.id, 'adapter', `定时发布失败：${message}`)
    }
  }
  return sent
}
