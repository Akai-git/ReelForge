import { getEntity, updateEntity, listEntities } from '../../modules/data/index.js'
import { absoluteUrl } from '../../storage.js'
import { fetchFeishuJson } from './engagement.js'
import { feishuConfig, feishuToken, runCreationFlow, sendFeishuNotice } from './feishu-pipeline.js'
import { collectProductByUrl } from '../../modules/analysis/index.js'
import { BOT_CATEGORIES } from '../feishu-bots.js'
import type { BotProductPool } from '../feishu-bots.js'
import { checkPublishPlatform, summarizeProblems, platformLabel, type PreflightItem } from './feishu-preflight.js'
import { detectClawAvailability } from '../../modules/analysis/index.js'
import { ApiError } from '../../response.js'

const FEISHU_BASE = 'https://open.feishu.cn/open-apis'

/** 飞书单元格可能是文本 / 富文本 / 链接数组，统一摊平成字符串 */
function cellText(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    return value.map(cellText).filter(Boolean).join(' ').trim()
  }
  if (typeof value === 'object') {
    const v = value as Record<string, any>
    // 链接列：{ link: 'https://…' } 或 [{ link, text }]
    if (v.link) return String(v.link)
    if (v.text) return String(v.text)
    if (v.value !== undefined) return cellText(v.value)
  }
  return ''
}

/** 「已生成」的判定：空 / 否 / 未生成 都算待办；是 / 已生成 / 完成 算已办（test seam，供回归测试直接覆盖） */
export function poolRowGenerated(value: unknown): boolean {
  const s = cellText(value).trim().toLowerCase()
  if (!s || ['否', '未生成', '待生成', 'no', 'false', '0'].includes(s)) return false
  return ['是', '已生成', '完成', 'yes', 'true', '1'].includes(s) || !!s
}

/**
 * 商品处理间隔：逐个商品（尤其是缺图深采 1688）之间留停顿，避免连续请求触发验证码/风控。
 * 用环境变量 BOT_POOL_PRODUCT_DELAY_MS 覆盖（毫秒），默认 1500ms，范围 0~30000。
 */
const PRODUCT_DELAY_MS = clampInt(process.env.BOT_POOL_PRODUCT_DELAY_MS, 1500, 0, 30000)
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(raw))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** 1688 验证码 / 风控 / 登录失效的关键词匹配 */
const RISK_KEYWORDS = /验证码|风控|拦截|安全验证|人机验证|登录已失效|登录失效|captcha|risk control|punish/i

/** 把深采错误分成：登录失效(auth)、验证码/风控(risk)、其它(other) */
function classifyClawError(e: unknown): { kind: 'auth' | 'risk' | 'other'; message: string } {
  if (e instanceof ApiError) {
    if (e.code === 401) return { kind: 'auth', message: e.message }
    if (e.code === 422 || RISK_KEYWORDS.test(e.message)) return { kind: 'risk', message: e.message }
  }
  return { kind: 'other', message: e instanceof Error ? e.message : '未知错误' }
}

/**
 * 回写指针：run.poolRow 要么指飞书产品池的一行（**历史 run**，流程二已不再产生），
 * 要么指商品库的一个商品。老 run 上的 poolRow 是纯飞书结构（没有 kind），
 * 靠有没有 appToken 判断，不需要迁移数据。
 */
export interface FeishuPoolRowRef {
  kind?: 'feishu'
  appToken: string
  tableId: string
  recordId: string
  generatedField: string
  videoLinkField: string
  noteField: string
  /** 生成日期列（日期类型）；表里没这列就为空，跳过写入 */
  generatedAtField: string
  /** 发布平台列（多选）；表里没这列就为空，跳过写入 */
  platformField: string
}

export interface ProductRowRef {
  kind: 'product'
  /** 商品库 products 表的实体 id */
  productId: string
}

export type PoolRowRef = FeishuPoolRowRef | ProductRowRef

/** 是否指商品库（老结构没有 kind：有 productId 且没有 appToken 就是商品） */
export function isProductRowRef(ref: unknown): ref is ProductRowRef {
  if (!ref || typeof ref !== 'object') return false
  const r = ref as Record<string, any>
  if (r.kind === 'product') return true
  return !!r.productId && !r.appToken && !r.recordId
}

/**
 * 回写商品库里的一个商品（纯函数，便于单测）。
 * 语义与飞书那几列对齐：
 *  - generated=「是」+ 没有视频地址 → generating（已提交，防止下一轮重复生成）
 *  - generated=「是」+ 有视频地址   → generated
 *  - generated=「否」              → failed（下一轮自动重试）
 *  - 只有 videoUrl 有值（任务完成回调）→ generated
 */
export function productWritebackFields(patch: {
  generated?: string
  videoUrl?: string
  note?: string
  generatedAt?: number | string
  platforms?: string[]
}): Record<string, any> {
  const fields: Record<string, any> = {}
  const hasVideo = patch.videoUrl !== undefined && String(patch.videoUrl).trim() !== ''
  if (patch.generated !== undefined) {
    // 失败就写 failed；成功没有成片（刚提交/重新生成中）先占位 generating
    fields.generationStatus = patch.generated === '是' ? (hasVideo ? 'generated' : 'generating') : 'failed'
  }
  if (patch.videoUrl !== undefined) {
    fields.generatedVideoUrl = String(patch.videoUrl)
    if (hasVideo) fields.generationStatus = 'generated'
  }
  if (patch.note !== undefined) fields.generationNote = String(patch.note)
  if (patch.generatedAt !== undefined) {
    const ms = Number(patch.generatedAt)
    fields.generatedAt = Number.isFinite(ms) ? new Date(ms).toISOString() : String(patch.generatedAt)
  }
  if (patch.platforms !== undefined) {
    fields.publishedPlatforms = Array.from(new Set(patch.platforms.map((p) => String(p)).filter(Boolean)))
  }
  if (!Object.keys(fields).length) return fields
  fields.generationUpdatedAt = new Date().toISOString()
  return fields
}

/** 商品库里这一条算不算「待生成」 */
export function productPending(product: Record<string, any> | null | undefined): boolean {
  if (!product || !String(product.id || '').trim()) return false
  // 没名字（或只有空格）的行生成不出有意义的东西，跳过，别占这一轮的名额
  if (!String(product.name || '').trim()) return false
  if (String(product.status || '') === 'archived') return false
  const state = String(product.generationStatus || '').trim()
  if (state === 'generated') return false
  if (state === 'generating') {
    // 进程重启 / 任务丢失会留下一条永远 generating 的商品：
    // 超过 6 小时没有更新就放回待生成，否则它一辈子轮不到（飞书那边靠人改「否」救回来）
    const at = Date.parse(String(product.generationUpdatedAt || product.generatedAt || ''))
    return !Number.isFinite(at) || Date.now() - at > 6 * 3600_000
  }
  return true
}

/** 把一级分类输入（value 或中文 label）归一到标准 value；识别不了返回去空格小写原值 */
function normalizeCat1(raw: string): string {
  const v = String(raw || '').trim().toLowerCase()
  if (!v) return ''
  const hit = BOT_CATEGORIES.find((c) => c.value === v || c.label === v)
  return hit ? hit.value : v
}

/** 商品一级分类是否匹配过滤条件（兼容存的是 value 或 label） */
function matchCat1(product: Record<string, any>, filter: string): boolean {
  if (!filter) return true
  const want = normalizeCat1(filter)
  const got = String(product.category || '').trim().toLowerCase()
  if (!got) return false
  const gotLabel = BOT_CATEGORIES.find((c) => c.value === got)?.label?.toLowerCase() || ''
  return got === want || gotLabel === want
}

/** 二级分类自由文本：包含匹配（去空格、忽略大小写） */
function matchCat2(product: Record<string, any>, filter: string): boolean {
  if (!filter) return true
  const want = filter.trim().toLowerCase()
  const got = String(product.subCategory || '').trim().toLowerCase()
  return got.includes(want)
}

/**
 * 开跑前预检：发布平台登录态 + 1688 选品可用性。
 * 任一关键项失效就不启动创作，飞书通知列出失败项与修复建议，避免拿不到商品信息或发不出去。
 */
async function runStartPreflight(publishPlatforms: string[]): Promise<{ ok: boolean; problems: PreflightItem[] }> {
  const problems: PreflightItem[] = []
  for (const p of publishPlatforms) {
    const item = await checkPublishPlatform(p)
    if (!item.ok) problems.push(item)
  }
  try {
    const claw = detectClawAvailability()
    if (!claw.available) {
      problems.push({
        kind: 'hotspot', platform: '1688', label: '1688 选品',
        ok: false, reason: String(claw.message || '1688 采集不可用'),
        fix: String(claw.hint || '检查 1688 采集环境'),
      })
    }
  } catch (error) {
    problems.push({
      kind: 'hotspot', platform: '1688', label: '1688 选品', ok: false,
      reason: error instanceof Error ? error.message : '1688 检查失败',
      fix: '检查 1688 采集服务是否启动',
    })
  }
  return { ok: problems.length === 0, problems }
}

/** 商品库全量（分页拉，避免只看见前 100 条） */
function listAllProducts(): Array<Record<string, any>> {
  const out: Array<Record<string, any>> = []
  for (let page = 1; page <= 50; page += 1) {
    const res = listEntities('products', { page, pageSize: 100 })
    out.push(...res.list)
    if (page * 100 >= res.total) break
  }
  return out
}

/** 按一级/二级分类统计待生成商品数量（前置校验用）；空分类 = 不限 */
export function countPendingProducts(cat1: string, cat2: string): number {
  return listAllProducts().filter(
    (p) => productPending(p) && matchCat1(p, cat1) && matchCat2(p, cat2),
  ).length
}

/**
 * 商品库一条记录 → 创作流程的候选商品。
 * id 用商品实体 id：它唯一且稳定，run.product.sku 就是它，回写配对不会串行。
 *
 * 分类以**商品自己的** category（一级）/ subCategory（二级）为准 —— 这两个值在导入
 * 或编辑商品时由人选定/填写，台账「一级分类 / 二级分类」写的就是它们。
 * 商品没填时才退回机器人配置（绑定品类 / 产品池二级分类），只为兼容存量商品不报错。
 */
export function productToCandidate(
  product: Record<string, any>,
  fallbackCat1: string,
  fallbackCat2: string,
): Record<string, any> {
  const images = Array.isArray(product.images) ? product.images : []
  // 这张图要写进飞书（表格/卡片），飞书服务端会按绝对地址取图，
  // 所以这里必须用绝对地址，不能用页面播放那套相对 /files 链接
  const image = images.length ? absoluteUrl(String(images[0])) : ''
  const url = String(product.sourceUrl || '')
  return {
    id: String(product.id || ''),
    title: String(product.name || ''),
    url,
    detailUrl: url,
    image: String(image || ''),
    price: Number(product.price) || 0,
    shop: String(product.shopName || ''),
    platform: String(product.platform || 'other'),
    cat1: String(product.category || '').trim() || fallbackCat1,
    cat2: String(product.subCategory || '').trim() || fallbackCat2,
  }
}

/** 回写商品库一行（同步落库，失败抛给调用方决定是否记 error） */
async function writeProductRow(ref: ProductRowRef, patch: Parameters<typeof productWritebackFields>[0]): Promise<void> {
  const fields = productWritebackFields(patch)
  if (!Object.keys(fields).length) return
  if (!getEntity('products', ref.productId)) return // 商品被删了：静默跳过，别让回调炸掉
  updateEntity('products', ref.productId, fields)
}

/** 回写飞书产品池一行：是否生成视频 / 视频链接 / 生成日期 / 发布平台 / 备注，传什么写什么 */
async function writeFeishuPoolRow(
  ref: FeishuPoolRowRef,
  patch: { generated?: string; videoUrl?: string; note?: string; generatedAt?: number; platforms?: string[] },
  tokenOverride?: string,
): Promise<void> {
  if (!ref?.recordId || !ref.appToken || !ref.tableId) return
  const fields: Record<string, any> = {}
  if (ref.generatedField && patch.generated !== undefined) fields[ref.generatedField] = patch.generated
  if (ref.videoLinkField && patch.videoUrl !== undefined) fields[ref.videoLinkField] = patch.videoUrl
  if (ref.noteField && patch.note !== undefined) fields[ref.noteField] = patch.note
  // 日期列收毫秒时间戳；多选列收字符串数组（飞书按选项名匹配），传空数组即清空
  if (ref.generatedAtField && patch.generatedAt !== undefined) fields[ref.generatedAtField] = patch.generatedAt
  if (ref.platformField && patch.platforms !== undefined) fields[ref.platformField] = patch.platforms
  if (!Object.keys(fields).length) return
  let token = tokenOverride
  if (!token) {
    const { appId, appSecret } = feishuConfig()
    token = await feishuToken(appId, appSecret)
  }
  const url = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(ref.appToken)}/tables/${encodeURIComponent(ref.tableId)}/records/${encodeURIComponent(ref.recordId)}`
  const send = (payload: Record<string, any>) => fetchFeishuJson(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ fields: payload }),
  })
  try {
    await send(fields)
  } catch (error) {
    // 生成日期/发布平台是后加的可选列：老表里没有这两列时，整条 PATCH 会失败，
    // 连带「是否生成视频」也写不进去 —— 那下一轮会把同一个商品再生成一遍。
    // 去掉可选列重试一次，宁可少写两列，也不能让主状态丢失。
    const fallback = { ...fields }
    let removed = 0
    for (const key of [ref.generatedAtField, ref.platformField]) {
      if (key && key in fallback) { delete fallback[key]; removed += 1 }
    }
    if (!removed || !Object.keys(fallback).length) throw error
    await send(fallback)
  }
}

/** 统一回写入口：按 ref 的形状决定写商品库还是写飞书产品池（所有回调都走这里） */
export async function writePoolRow(
  ref: PoolRowRef | null | undefined,
  patch: { generated?: string; videoUrl?: string; note?: string; generatedAt?: number; platforms?: string[] },
  tokenOverride?: string,
): Promise<void> {
  if (!ref) return
  if (isProductRowRef(ref)) return writeProductRow(ref, patch)
  return writeFeishuPoolRow(ref as FeishuPoolRowRef, patch, tokenOverride)
}

export interface RunProductPoolOptions {
  /** 流程开始时刻，用于台账命名（不传取当前时刻） */
  startAt?: string | Date
  /** 最多处理多少个商品，防止一轮跑太久；缺省取配置 maxCount（默认 20） */
  limit?: number
  /** 覆盖机器人配置（不传则从 settings('feishu') 读）：只用它的二级分类兜底与台账前缀 */
  pool?: BotProductPool
  /** 命中的机器人记录 ID：把本条机器人配置贯通到创作流程 */
  botId?: string
  /** 一级分类覆盖（value 或 label）；不传则用机器人绑定品类 */
  category1?: string
  /** 二级分类覆盖；不传则用机器人二级分类兜底值 */
  category2?: string
}

export interface RunProductPoolResult {
  ok: boolean
  /** 待生成的数量（商品库待生成商品数） */
  pending: number
  /** 本轮实际进入创作的商品数 */
  collected: number
  /** 创作流程建出的台账 */
  table?: { name: string; url: string }
  /** 回写成功的数量 */
  writtenBack: number
  /** 台账里写进的行数 / 提交生成的条数（前端用它判断这轮到底干了什么） */
  written?: number
  created?: number
  /** 没有待办：本轮提前终止（没建台账、没生成） */
  skipped: boolean
  /** 是否被风控/登录失效打断（暂停闸门）：true 时本轮剩余商品留库，等用户在卡片上选继续或终止 */
  paused: boolean
  /** 暂停原因分类：auth 登录失效 / risk 验证码风控 */
  pauseKind?: 'auth' | 'risk'
  /** 暂停人话原因 */
  pauseReason?: string
  /** 本轮被打断、尚未处理的待生成商品数（留库等下一轮或续跑） */
  remaining?: number
  /** 终止/跳过的人话说明，页面直接显示 */
  message?: string
  errors: string[]
}

/**
 * 跑一轮流程二。
 * 商品只来自平台商品库（2026-12-07 起不再读飞书产品池表）。
 * 注意：runCreationFlow 会新建台账表并推卡片，这里不重复建表。
 */
export async function runProductPool(opts: RunProductPoolOptions = {}): Promise<RunProductPoolResult> {
  const cfg = feishuConfig().cfg
  const pool: BotProductPool | undefined = opts.pool || (cfg.productPool as BotProductPool | undefined)
  // 分类过滤：飞书消息覆盖 > 机器人基本信息的绑定品类（一级）/ 二级分类兜底值；空 = 不限。
  // 一级分类统一取机器人「绑定品类」（category），二级分类取 productPool.cat2Value，
  // 商品库配置里不再单独维护一套过滤分类，避免两个口径对不上。
  const cat1Filter = String(opts.category1 || cfg.category || '').trim()
  const cat2Filter = String(opts.category2 || pool?.cat2Value || '').trim()
  // 本轮数量：消息覆盖 > 配置 maxCount，1~100，缺省 20；分类商品不足时按实际全量处理
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || Number(pool?.maxCount) || 20))
  // 分类兜底：商品自己填了 category / subCategory 就用商品的（见 productToCandidate）；
  // 没填时退回机器人「绑定品类」与配置里的二级分类，只为存量商品不报错。
  const cat1Label = BOT_CATEGORIES.find((c) => c.value === String(cfg.category || ''))?.label || ''
  const cat2Value = String(pool?.cat2Value || '').trim()

  const errors: string[] = []
  const candidates: Array<Record<string, any>> = []
  /** 候选商品 id → 回写指针（视频出来后靠它补视频链接） */
  const refByCandidate = new Map<string, PoolRowRef>()
  const placeLabel = '平台商品库'

  // 开跑前预检：发布平台登录态 + 1688 选品可用性。任一失效就不启动创作，避免拿不到商品或发不出去。
  const publishPlatforms = (Array.isArray(cfg.platforms) ? cfg.platforms : [])
    .map((p: unknown) => String(p || '').trim())
    .filter(Boolean)
  const preflight = await runStartPreflight(publishPlatforms)
  if (!preflight.ok) {
    const lines = summarizeProblems(preflight.problems)
    try {
      await sendFeishuNotice({
        title: '⛔ 开跑前预检未通过，本轮已终止',
        template: 'red',
        lines: [
          `**检查范围**：发布平台 ${publishPlatforms.length ? publishPlatforms.map(platformLabel).join('、') : '未配置'}；1688 选品`,
          ...lines,
          '**处理**：按上面提示重新登录 / 修复后，再手动触发或等下一轮定时。',
        ],
      })
    } catch (e) {
      errors.push(`预检提醒发送失败：${e instanceof Error ? e.message : '未知错误'}`)
    }
    return {
      ok: false,
      pending: 0,
      collected: 0,
      writtenBack: 0,
      skipped: true,
      paused: false,
      message: `预检未通过：${lines.join('；')}`,
      errors,
    }
  }

  // 全量拉出来在内存里判「待生成」+ 分类过滤。商品数在几百量级，比给 products 表
  // 加一列索引再迁移简单，也不会影响已有的筛选/排序接口。
  const all = listAllProducts()
  const pending = all.filter(
    (p) => productPending(p) && matchCat1(p, cat1Filter) && matchCat2(p, cat2Filter),
  )
  const pendingCount = pending.length

  if (!pendingCount) {
    const catDesc = [cat1Filter, cat2Filter].filter(Boolean).join(' / ')
    const scope = catDesc ? `分类「${catDesc}」下` : '商品库'
    const message = all.length
      ? `${scope}没有待生成的商品（库内共 ${all.length} 个，都已生成过视频，或不属于所选分类）。`
        + '要重跑某个商品，在商品库点「生成视频」直接新建任务，或删掉这条商品的生成状态。'
      : '商品库是空的：先在「商品库」导入 Excel 或手动新增商品。'
    try {
      await sendFeishuNotice({
        title: '⏸ 流程二：没有待生成的商品，本轮已终止',
        template: 'grey',
        lines: [
          '**商品来源**：平台商品库',
          ...(catDesc ? [`**筛选分类**：${catDesc}`] : []),
          `**检查结果**：共 ${all.length} 个商品，所选范围内没有「未生成」的商品`,
          '**要补商品**：在「商品库」导入电商后台导出的 Excel，下一轮会自动挑未生成的跑',
        ],
      })
    } catch (e) {
      errors.push(`飞书提醒发送失败：${e instanceof Error ? e.message : '未知错误'}`)
    }
    return { ok: true, pending: 0, collected: 0, writtenBack: 0, skipped: true, paused: false, message, errors }
  }

  let riskStop: { kind: 'auth' | 'risk' | 'other'; message: string } | null = null
  for (const product of pending.slice(0, limit)) {
    const candidate = productToCandidate(product, cat1Label, cat2Value)
    if (!candidate.id) continue
    // 没有一级分类就不进流程：脚本风格、台账「一级分类」都靠它，硬跑只会产出一行
    // 分不清品类的台账。商品库已不再让人填分类（2026-12-07），所以这里基本只会在
    // 机器人没绑品类时命中 —— 兜底值来自机器人「绑定品类」。
    if (!candidate.cat1) {
      errors.push(
        `「${String(product.name || product.id).slice(0, 24)}」缺一级分类：`
        + '到机器人「编辑配置 → 基本信息 → 绑定品类」选一个',
      )
      continue
    }
    // 商品图缺失（Excel 没带主图列）时才去拉一次详情补图；拉不到就算了，不阻断
    if (!candidate.image && /^https?:\/\//.test(candidate.url)) {
      if (PRODUCT_DELAY_MS > 0) await sleep(PRODUCT_DELAY_MS)
      try {
        const detail = await collectProductByUrl(candidate.url)
        candidate.image = String(detail.image || '')
        candidate.price = candidate.price || Number(detail.price) || 0
        if (!candidate.shop) candidate.shop = String(detail.shop || '')
      } catch (e) {
        const c = classifyClawError(e)
        // 登录失效 / 验证码风控：不再继续采集后续商品，避免连续请求把风控拉满；
        // 已采集的候选照常生成，未采集的留在商品库，下一轮定时再跑（断点保留）。
        if (c.kind === 'auth' || c.kind === 'risk') {
          riskStop = c
          errors.push(`1688 ${c.kind === 'auth' ? '登录已失效' : '验证码/风控拦截'}：${c.message}`)
          break
        }
      }
    }
    candidates.push(candidate)
    refByCandidate.set(candidate.id, { kind: 'product', productId: String(product.id) })
    if (PRODUCT_DELAY_MS > 0) await sleep(PRODUCT_DELAY_MS)
  }

  if (riskStop) {
    // 风控/登录失效打断：不在这里直接推通知卡片，暂停原因与剩余数量经 result 带回，
    // 由 manual-flow 的「继续 / 终止」闸门卡片统一引导，避免红通知和闸门卡重复推送。
    errors.push(
      riskStop.kind === 'auth'
        ? `1688 登录已失效：${riskStop.message}`
        : `1688 验证码/风控拦截：${riskStop.message}`,
    )
  }

  const result: RunProductPoolResult = {
    ok: errors.length === 0,
    pending: pendingCount,
    collected: candidates.length,
    writtenBack: 0,
    skipped: false,
    paused: Boolean(riskStop),
    pauseKind: riskStop?.kind === 'auth' ? 'auth' : riskStop?.kind === 'risk' ? 'risk' : undefined,
    pauseReason: riskStop?.message,
    remaining: Math.max(0, pendingCount - candidates.length),
    errors,
  }

  if (!candidates.length) {
    if (pendingCount) {
      // 待生成却一个都进不了创作：把真实原因写进 message，别只回「没有可生成的商品」
      const first = errors[0] || ''
      result.message = `商品库待生成 ${pendingCount} 个商品，全部无法生成${first ? `：${first}` : ''}`
      errors.push('有商品待生成，但没有一个能进创作流程：检查商品链接是否完整、商品图是否可访问')
      try {
        await sendFeishuNotice({
          title: '⚠️ 流程二：有待生成商品，但一条都没跑起来，本轮已终止',
          template: 'red',
          lines: [
            `**商品来源**：${placeLabel}`,
            `**待生成**：${pendingCount}；**成功**：0`,
            ...errors.filter((e) => e.includes('失败') || e.includes('没读到')).slice(0, 5).map((e) => `· ${e}`),
            '**下一步**：到「商品库」补全商品链接 / 商品图，下一轮会自动重试',
          ],
        })
      } catch (e) {
        errors.push(`飞书提醒发送失败：${e instanceof Error ? e.message : '未知错误'}`)
      }
    }
    result.ok = false
    return result
  }

  // 走创作流程：它自己按 startAt 新建台账、写行、生成脚本/视频、推审批卡片
  const flow = await runCreationFlow({
    startAt: opts.startAt ? new Date(opts.startAt) : new Date(),
    source: 'flow2',
    input: { kind: 'link', candidates },
    tableNamePrefix: pool?.tablePrefix,
    botId: opts.botId,
  })
  result.table = flow.table
  result.created = flow.runIds.length
  result.written = flow.stats?.products ?? flow.runIds.length
  result.errors.push(...flow.errors)
  result.ok = flow.ok && errors.length === 0
  if (result.ok && !result.created && candidates.length) {
    // 道具齐了却没写进台账：说清楚是「写了但没读到」还是「根本没写」
    result.message = `抓到 ${candidates.length} 个商品，但台账里没写进任何一行：${flow.errors[0] || '检查触发状态与表字段'}`
  }

  // 回写：先把「已提交生成」标记上（防止下一轮重复生成），视频链接由任务完成事件补写
  // （feishu-pipeline 的 ensureFeishuListener / 发布回写 / 超时巡检都调 writePoolRow）。
  const runs = flow.runIds
    .map((id) => getEntity('feishu_runs', id) as Record<string, any> | null)
    .filter(Boolean) as Array<Record<string, any>>

  for (const candidate of candidates) {
    const ref = refByCandidate.get(String(candidate.id || ''))
    if (!ref) continue
    const run = runs.find((r) => {
      const sku = String(r?.product?.sku || '')
      if (sku && sku === String(candidate.id || '')) return true
      const url = String(r?.product?.url || r?.sourceUrl || '')
      return !!candidate.url && url === String(candidate.url)
    })
    if (run) {
      // 指针挂在 run 上：完成/失败事件回来时靠它找到商品库这条
      updateEntity('feishu_runs', String(run.id), { poolRow: ref })
    }
    try {
      // 已经有视频地址（同步完成/复跑）就一次写全；否则只标记「已提交生成」
      const videoUrl = String(run?.videoUrl || '')
      await writePoolRow(
        ref,
        videoUrl
          ? { generated: '是', videoUrl, generatedAt: Date.now(), note: '' }
          : { generated: '是', generatedAt: Date.now(), note: '已提交生成，待视频完成后自动补视频链接' },
      )
      result.writtenBack += 1
    } catch (e) {
      errors.push(`回写生成状态失败（${String(candidate.title || candidate.id).slice(0, 30)}）：${e instanceof Error ? e.message : '未知错误'}`)
    }
  }
  result.ok = flow.ok && result.errors.length === 0
  return result
}
