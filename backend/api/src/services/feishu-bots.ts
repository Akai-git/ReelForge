import { getSetting, setSetting } from '../db.js'
import { decrypt, encrypt } from '../crypto.js'
import { newId, nowIso } from '../ids.js'
import { ApiError } from '../response.js'
import { ledgerDocName } from './schedule-time.js'
import { normalizeTrendFilter } from './automation/engagement.js'

/** 线索采集参数：定时任务按这份配置去搜爆款 */
export interface BotHotspot {
  platforms: string[]
  keywords: string
  /** 采集数量：每个平台 × 每个关键词各抓多少条（默认 20） */
  limit: number
  /** 排序：最热 / 最新 / 综合 */
  sort: 'popular' | 'latest' | 'general'
  /** 时间窗：一天内 / 一周内 / 半年内 / 不限 */
  time: 'day' | 'week' | 'half_year' | 'all'
  /** 内容类型：视频 / 图文 / 全部 */
  type: 'video' | 'image' | 'all'
}

/**
 * 流程二（商品库手动）的产品池配置：一行 = 一个待生成视频的商品。
 * 机器人手动触发时从商品库读「未生成」的行，按商品链接抓详情，再新建当天台账跑完整流程，
 * 最后把视频链接回写到产品池。列名可改，适配用户自己建的表。
 */
export interface BotProductPool {
  /**
   * 商品来源：
   *  - library（默认）= 平台「商品库」，待生成 = 商品库中还没出片的商品；
   *  - feishu = 飞书「产品池」多维表格，一行一个待生成商品（含 appToken/tableId 才算配好）。
   * 两种来源都回写各自那一处：商品库写生成状态/视频链接，飞书写「是否生成视频」等列。
   */
  source: 'feishu' | 'library'
  /** 产品池所在多维表格 app_token；为空 = 没启用产品池，走原来的关键词选品 */
  appToken: string
  /** 产品池数据表 table_id */
  tableId: string
  /** 表格链接，仅页面展示用 */
  url: string
  /** 列名映射：商品链接 / 是否生成视频 / 视频链接 / 一级分类 / 二级分类 */
  linkField: string
  generatedField: string
  videoLinkField: string
  cat1Field: string
  cat2Field: string
  /** 备注列：失败原因写这里，方便回飞书看哪一行卡住了 */
  noteField: string
  /** 生成日期列：提交生成时写当天日期（飞书日期列），让人一眼看出这行是哪天做的 */
  generatedAtField: string
  /** 发布平台列：发布成功后写实际发出去的平台（多选列，未发布为空） */
  platformField: string
  /** 二级分类的值（手动输入）。一级分类不用填：直接取机器人的「绑定品类」，
   * 两个字段在页面上是同一个值，改哪边都同步。两个值只会写进台账，不参与筛选。
   */
  cat2Value: string
  /** 每天新建台账的表名前缀，默认「带货任务」 */
  tablePrefix: string
  /** 本轮最多处理多少个商品（1~100，默认 20）；所选分类商品不足时按实际数量全量处理 */
  maxCount: number
}

/** 流程类型：manual = 流程一（飞书发关键词触发）；auto = 流程二（商品库手动） */
export type BotFlowType = 'manual' | 'auto'

/** 审批卡默认等待时长（分钟）：视频生成完到人工点确认之间，留足看片/改片的时间 */
export const REVIEW_TTL_DEFAULT_MINUTES = 60
/** 审批超时后的处理：hold = 挂起等人（默认，不替人做发布决定）；publish = 按机器人默认平台自动发 */
export type ApprovalTimeoutAction = 'hold' | 'publish'

/** 审批等待时长归一化：5 分钟~24 小时，缺省 60 分钟；非法值一律回落默认 */
export function normalizeReviewTtl(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return REVIEW_TTL_DEFAULT_MINUTES
  return Math.min(1440, Math.max(5, Math.round(n)))
}

export function normalizeApprovalTimeoutAction(raw: unknown): ApprovalTimeoutAction {
  return String(raw) === 'publish' ? 'publish' : 'hold'
}

/**
 * 视频时长只有三档：15 / 30 / 60 秒。
 *
 * 不是随便定三个数：scripts/storyboard.ts 里正好只有 15s / 30s / 60s 三套分镜模板，
 * 而且取模板的阈值是 >=50 → 60s、>=25 → 30s、否则 15s。
 * 一旦允许填 20 或 45，脚本会按邻近模板写（20 秒按 15 秒模板、45 秒按 30 秒模板），
 * 生成出来却是另一个长度，旁白讲完了画面还在空转 —— 所以这里做白名单，不收任意值。
 */
export const VIDEO_DURATION_PRESETS = [15, 30, 60] as const
export type VideoDuration = (typeof VIDEO_DURATION_PRESETS)[number]
export const VIDEO_DURATION_DEFAULT: VideoDuration = 30

export function normalizeVideoDuration(raw: unknown, fallback: VideoDuration = VIDEO_DURATION_DEFAULT): VideoDuration {
  const n = Number(raw)
  return (VIDEO_DURATION_PRESETS as readonly number[]).includes(n) ? (n as VideoDuration) : fallback
}

/**
 * 视频画幅：取值来自项目实际发布的 3 个平台（抖音/快手/小红书）的官方规格。
 *
 * - 9:16 1080×1920：三个平台全部原生支持，抖音官方推荐「720p 及以上的竖版视频」，
 *   其余平台信息流都是竖屏卡片 —— 默认且唯一能「一次生成、全平台直发」的画幅。
 * - 3:4 1080×1440：小红书瀑布流卡片原生比例，点开不被裁；抖音/快手会按竖屏
 *   上下补边，所以只适合单发小红书。
 * 16:9 横屏已随视频号一起下线——那条画幅在本项目里唯一的用途就是发视频号。
 * 两者都在各平台时长上限内（最短的小红书 App 端 5 分钟），所以时长分档不需要按平台再收敛。
 */
export interface VideoRatioPreset {
  value: string
  label: string
  width: number
  height: number
  /** 选它时要在配置页提示的代价，空串表示无副作用 */
  note: string
}

export const VIDEO_RATIO_PRESETS: VideoRatioPreset[] = [
  { value: '9:16', label: '9:16 竖屏 1080×1920（全平台通用）', width: 1080, height: 1920, note: '' },
  { value: '3:4', label: '3:4 竖屏 1080×1440（小红书原生）', width: 1080, height: 1440, note: '抖音/快手会上下补边，建议只发小红书' },
]
export const VIDEO_RATIO_DEFAULT = '9:16'

export function normalizeVideoRatio(raw: unknown, fallback: string = VIDEO_RATIO_DEFAULT): string {
  const v = String(raw || '').trim()
  return VIDEO_RATIO_PRESETS.some((p) => p.value === v) ? v : fallback
}

/** 画幅对应像素，写进任务 data 供 QC / 前端展示 */
export function videoRatioSize(ratio: string): { width: number; height: number } {
  const hit = VIDEO_RATIO_PRESETS.find((p) => p.value === normalizeVideoRatio(ratio))
  return { width: hit?.width || 1080, height: hit?.height || 1920 }
}

/**
 * 画幅 → 允许发布的平台。
 *
 * 尺寸决定成片形状，形状不对的平台发上去就是废片：3:4 的片子发抖音会被上下补边、
 * 主体缩成中间一条。所以不是「建议」而是硬约束 ——
 * 卡片上不列、接口里拒收、定时发布前再过滤一遍，三层都挡住。
 *
 * 依据（2026-12 各平台官方规格）：
 * - 9:16 1080×1920：三个发布平台全部原生支持，唯一的「一次生成、全平台直发」。
 * - 3:4  1080×1440：小红书瀑布流原生比例，其余平台都要补边 → 只留小红书。
 *
 * 要发多个平台就只能选 9:16。这不是限制设计，而是发布链路的物理约束。
 */
export const RATIO_PLATFORM_MATRIX: Record<string, string[]> = {
  '9:16': ['douyin', 'kuaishou', 'xiaohongshu'],
  '3:4': ['xiaohongshu'],
}

/** 该画幅允许发布的平台（非法画幅按默认 9:16 处理，避免把任务锁死） */
export function platformsForRatio(raw: unknown): string[] {
  return RATIO_PLATFORM_MATRIX[normalizeVideoRatio(raw)] || RATIO_PLATFORM_MATRIX[VIDEO_RATIO_DEFAULT]
}

export interface FeishuBotRecord {
  id: string
  /** 用户可改的显示名，例如「美妆·小美」 */
  name: string
  /** 绑定的商品品类：apparel/shoes_bags/beauty/accessories/digital/appliance/home/food/daily/other */
  category: string
  appId: string
  appSecretEnc: string
  openId: string
  enabled: boolean
  /**
   * 是否点过最终保存。新增弹窗里的辅助操作（自动获取 open_id / 自检 / 表格校验）
   * 不会落机器人记录，因此草稿记录一律不占用飞书连接、不进定时调度。
   */
  setupComplete: boolean
  /** 最终保存时刻：不补跑这个时刻之前已经过去的计划时间 */
  setupCompletedAt: string
  autoGenerate: boolean
  requireApproval: boolean
  publishMode: string
  triggerStatus: string
  tableFolderToken: string
  bitableAppToken: string
  bitableTableId: string
  bitableUrl: string
  tableName: string
  /* ---- 内容生成：每个品类用自己的人物形象与音色 ---- */
  avatarId: string
  avatarUrl: string
  avatarName: string
  voiceId: string
  voiceName: string
  /* ---- 发布：这个机器人要发到哪些平台 ---- */
  platforms: string[]
  /** 发布时机：now 立即 / scheduled 到点 / 都经飞书卡片确认 */
  publishTiming: string
  /** scheduled 时的发布时刻 HH:mm */
  publishAt: string
  /**
   * 发布平台与时机改由飞书卡片选择（默认开）。
   * 打开后这里的 platforms / publishTiming 只作为卡片里的「默认勾选」，
   * 真正发到哪几个平台以人在卡片上的选择为准。
   */
  publishChooseInCard: boolean
  /**
   * 流程开始前先做连通性自检（默认开）：搜不到爆款、发布登不上就先发报警卡片，
   * 由人点「继续」或「中断」，不让任务静默跑空。
   */
  preflightCheck: boolean
  /* 流程类型：流程一飞书手动触发 / 流程二商品库手动 */
  flowType: BotFlowType
  /** 审批卡等待人工处理的时长（分钟），两条流程共用；超时按 approvalTimeoutAction 处理 */
  reviewTtlMinutes: number
  /** 审批超时处理：hold 挂起不发布（默认）/ publish 按默认平台与时机自动发布 */
  approvalTimeoutAction: ApprovalTimeoutAction
  /**
   * 视频时长（秒）。只有「手动」流程读这里；
   * 全自动流程（无人值守）强制用平台级配置，避免每个机器人各跑一个长度导致台账/成本失控。
   */
  videoDuration?: VideoDuration
  /** 视频画幅。同上，仅手动流程生效 */
  videoRatio?: string
  /** 转化风格 key：空=不设置；完整提示词由 stylePrompt() 翻译 */
  style?: string
  /**
   * 本机器人使用的模型：同类可能配了多个平台，机器人也要能各自指定。
   * 留空 = 跟随平台默认；显式设置后即便平台默认模型改了，机器人行为不变。
   */
  llmModelId?: string
  videoModelId?: string
  /** 音色克隆模型：机器人选 Kokoro / 上传音色时把样音上传到它换取 voice_id */
  cloneModelId?: string
  /* 流程二产品池（飞书多维表格） */
  productPool: BotProductPool
  /* 流程前两步的参数 */
  hotspot: BotHotspot
  createdAt: string
  updatedAt: string
  lastCheckAt?: string
  lastCheckOk?: boolean
  lastCheckMsg?: string
}

/** 与 scripts/categories.ts 的枚举保持一致，别各写一份 */
export const BOT_CATEGORIES = [
  { value: 'apparel', label: '服饰' },
  { value: 'shoes_bags', label: '鞋包' },
  { value: 'beauty', label: '美妆' },
  { value: 'accessories', label: '饰品' },
  { value: 'digital', label: '数码' },
  { value: 'appliance', label: '家电' },
  { value: 'home', label: '家居' },
  { value: 'food', label: '食品' },
  { value: 'daily', label: '日用品' },
  { value: 'other', label: '其他' },
] as const

const KEY = 'feishu_bots'
const MAX_BOTS = 20

/** 老记录没有这几个字段（加字段前创建的），读出来时统一补默认，避免前端 .includes 崩 */
const DEFAULT_HOTSPOT: BotHotspot = {
  platforms: ['douyin'], keywords: '', limit: 20,
  sort: 'popular', time: 'week', type: 'video',
}
/** 产品池默认列名：与用户描述的「商品链接 / 是否生成视频 / 视频链接 / 一级分类 / 二级分类」对齐 */
const DEFAULT_PRODUCT_POOL: BotProductPool = {
  // 新建机器人默认走平台商品库：商品库已经在用（Excel 导入），不必先建一张飞书表。
  // 老记录没有这个字段时按「配了表格就是 feishu、没配就是 library」补，见 readAll()。
  source: 'library',
  appToken: '', tableId: '', url: '',
  linkField: '商品链接',
  generatedField: '是否生成视频',
  videoLinkField: '视频链接',
  cat1Field: '产品一级分类',
  cat2Field: '产品二级分类',
  noteField: '备注',
  // 老产品池表多半没这两列：默认留空 = 不写，避免整条回写因为「字段不存在」失败；
  // 解析/改造表之后会填成实际识别到的列名
  generatedAtField: '',
  platformField: '',
  cat2Value: '',
  tablePrefix: '带货任务',
  maxCount: 20,
}
/**
 * 商品来源：2026-12-07 起所有机器人运行都只从平台商品库取商品，不再读飞书产品池/台账表。
 * flowType 仅用于区分「飞书会话手动确认」与「商品库手动」的展示与配置下发，
 * 手动运行统一走 runProductPool（商品库 → runCreationFlow，LLM 写脚本）。
 */

/**
 * 采集平台白名单：只有这 3 个平台在采集内核里有 `item search` 通道。
 * B站/微博/视频号等既搜不到爆款，也不做带货投放，一律不留在配置里；
 * TikTok 已于 2026-12 下线，老配置里的值同样会被这里剔掉。
 */
const HOTSPOT_PLATFORM_VALUES = ['douyin', 'xiaohongshu', 'kuaishou']

/** 老记录里可能存着 bilibili/weibo：读出来直接剔掉，别让它每轮自检都报错 */
function cleanHotspotPlatforms(raw: unknown, fallback: string[]): string[] {
  if (!Array.isArray(raw)) return fallback
  const out = raw
    .map((p: any) => String(p || '').trim())
    .filter((p: string) => HOTSPOT_PLATFORM_VALUES.includes(p))
  return out.length ? Array.from(new Set(out)) : fallback
}

function readAll(): FeishuBotRecord[] {
  const raw = getSetting(KEY, { items: [] }) as Record<string, any>
  const items = Array.isArray(raw?.items) ? raw.items : []
  return items
    .filter((b: any) => b && typeof b.id === 'string')
    .map((b: any) => ({
      ...b,
      // 老记录没有这两个字段：它们本来就已经在跑，按「配置完成」处理，
      // 否则一升级全变草稿、机器人集体停摆。新记录由 emptyBot() 显式写成 false。
      setupComplete: b.setupComplete !== false,
      setupCompletedAt: String(b.setupCompletedAt || b.updatedAt || ''),
      hotspot: {
        ...DEFAULT_HOTSPOT,
        ...(b.hotspot || {}),
        platforms: cleanHotspotPlatforms(b.hotspot?.platforms, DEFAULT_HOTSPOT.platforms),
        // limit 缺省回落默认 20
        limit: Math.min(100, Math.max(1, Number(b.hotspot?.limit) || DEFAULT_HOTSPOT.limit)),
        // 旧记录没有筛选字段：回落「最热 · 一周内 · 视频」
        sort: normalizeTrendFilter('sort', b.hotspot?.sort) as BotHotspot['sort'],
        time: normalizeTrendFilter('time', b.hotspot?.time) as BotHotspot['time'],
        type: normalizeTrendFilter('type', b.hotspot?.type) as BotHotspot['type'],
      },
      // 老记录没有流程类型/产品池：默认走原来的关键词选品（flowType=auto 但无产品池），
      // 这样存量机器人升级后行为不变；只有显式选了 manual 才走飞书手动流程。
      flowType: b.flowType === 'manual' ? 'manual' : 'auto',
      // 审批等待时长与超时处理：老记录没有这两个字段，默认 60 分钟 + 挂起不发布
      reviewTtlMinutes: normalizeReviewTtl(b.reviewTtlMinutes),
      approvalTimeoutAction: normalizeApprovalTimeoutAction(b.approvalTimeoutAction),
      // 视频时长/画幅：老记录没存，留空表示「跟随平台配置」，这里不写死默认值，
      // 否则机器人一升级就把平台后来改过的参数覆盖成 30s/9:16
      ...(b.videoDuration ? { videoDuration: normalizeVideoDuration(b.videoDuration) } : {}),
      ...(b.videoRatio ? { videoRatio: normalizeVideoRatio(b.videoRatio) } : {}),
      ...(b.style ? { style: String(b.style) } : {}),
      ...(b.llmModelId ? { llmModelId: String(b.llmModelId) } : {}),
      ...(b.videoModelId ? { videoModelId: String(b.videoModelId) } : {}),
      ...(b.cloneModelId ? { cloneModelId: String(b.cloneModelId) } : {}),
      // 商品来源是后加的字段：老记录里配了飞书表格的必须继续走表格，
      // 不能因为缺字段就默认成商品库 —— 那会让存量机器人「表还在、却一条也不读」。
      productPool: {
        ...DEFAULT_PRODUCT_POOL,
        ...(b.productPool || {}),
        source: (b.productPool?.source === 'library' || b.productPool?.source === 'feishu')
          ? b.productPool.source
          : (b.productPool?.appToken && b.productPool?.tableId ? 'feishu' : 'library'),
        // 本轮数量：1~100，缺省 20
        maxCount: Math.min(100, Math.max(1, Number(b.productPool?.maxCount) || DEFAULT_PRODUCT_POOL.maxCount)),
      },
      platforms: Array.isArray(b.platforms) ? b.platforms : [],
      // 老记录没有这两个开关：默认都开（卡片选平台 + 流程前自检）
      publishChooseInCard: b.publishChooseInCard !== false,
      preflightCheck: b.preflightCheck !== false,
    })) as FeishuBotRecord[]
}

function writeAll(items: FeishuBotRecord[]): void {
  setSetting(KEY, { items })
}

/** 回显用：解密后只给前 4 位，和 growth.ts 的 maskedSecret 同一口径 */
function maskSecret(enc: unknown): string {
  const cipher = String(enc || '')
  if (!cipher) return ''
  try {
    const plain = decrypt(cipher)
    if (!plain) return '••••••••'
    return plain.length <= 6 ? `${plain.slice(0, 1)}****` : `${plain.slice(0, 4)}****`
  } catch {
    return '••••••••'
  }
}

/** 掩码是回显占位符，绝不能当新密钥写回去 */
function isMask(value: string): boolean {
  return value.includes('****') || value.includes('••')
}

function emptyBot(): FeishuBotRecord {
  const now = nowIso()
  return {
    id: newId('bot'),
    name: '新机器人',
    category: 'other',
    appId: '',
    appSecretEnc: '',
    openId: '',
    enabled: false,
    setupComplete: false,
    setupCompletedAt: '',
    autoGenerate: true,
    requireApproval: true,
    publishMode: 'manual',
    triggerStatus: '待生成',
    tableFolderToken: '',
    bitableAppToken: '',
    bitableTableId: '',
    bitableUrl: '',
    tableName: '',
    avatarId: '',
    avatarUrl: '',
    avatarName: '',
    voiceId: '',
    voiceName: '',
    platforms: [],
    publishTiming: 'now',
    publishAt: '20:00',
    publishChooseInCard: true,
    preflightCheck: true,
    flowType: 'auto',
    reviewTtlMinutes: REVIEW_TTL_DEFAULT_MINUTES,
    approvalTimeoutAction: 'hold',
    videoDuration: VIDEO_DURATION_DEFAULT,
    videoRatio: VIDEO_RATIO_DEFAULT,
    productPool: { ...DEFAULT_PRODUCT_POOL },
    hotspot: { ...DEFAULT_HOTSPOT },
    createdAt: now,
    updatedAt: now,
  }
}

/** 下发给页面：去掉密文，换成掩码 */
export function botPublic(bot: FeishuBotRecord): Record<string, any> {
  const { appSecretEnc, ...rest } = bot
  return {
    ...rest,
    appSecret: maskSecret(appSecretEnc),
    // 一天一张：名字里只带日期 + 产品池里配的前缀（默认「带货台账」）
    nextTableName: ledgerDocName(new Date(), bot.productPool?.tablePrefix),
  }
}

export function listBots(): FeishuBotRecord[] {
  return readAll()
}

/**
 * 迁移标记：单例配置 → 第一个机器人，只做一次。
 * 不做标记的话，用户把机器人全删了、一刷新页面，seedBotFromConfig 又读到
 * settings('feishu') 里那份遗留的 appId，就凭空「复活」一个默认机器人 —— 删不掉、越删越多。
 */
const SEED_KEY = 'feishu_bots_seeded'

function markSeeded(): void {
  setSetting(SEED_KEY, { done: true, at: nowIso() })
}

/**
 * 首次打开机器人管理页时，把现有的单例配置迁成第一个机器人。
 * 不做迁移的话页面会是空的，用户会以为「我配好的机器人丢了」。
 */
export function seedBotFromConfig(cfg: Record<string, any>): FeishuBotRecord | null {
  // 已经迁过（或用户主动建过/删光过机器人）：不再从旧配置里造记录
  if ((getSetting(SEED_KEY, {}) as Record<string, any>)?.done) return null
  if (readAll().length) {
    markSeeded()
    return null
  }
  if (!cfg?.appId) return null
  const bot = merge(emptyBot(), {
    name: '默认机器人',
    category: 'other',
    // 从旧单例配置迁过来的机器人本来就在跑：直接算配置完成，不要降级成草稿
    setupComplete: true,
    setupCompletedAt: nowIso(),
    appId: cfg.appId,
    openId: cfg.openId || '',
    tableFolderToken: cfg.tableFolderToken || '',
    bitableAppToken: cfg.bitableAppToken || '',
    bitableTableId: cfg.bitableTableId || '',
    bitableUrl: cfg.bitableUrl || '',
    tableName: cfg.tableName || '',
    triggerStatus: cfg.triggerStatus || '待生成',
    autoGenerate: cfg.autoGenerate !== false,
    requireApproval: cfg.requireApproval !== false,
    publishMode: cfg.publishMode === 'auto' ? 'auto' : 'manual',
  })
  // 密文直接搬过来，避免解密再加密（换过密钥的老数据也能原样保留）
  bot.appSecretEnc = String(cfg.appSecretEnc || '')
  bot.enabled = true
  writeAll([bot])
  markSeeded()
  return bot
}

export function getBot(id: string): FeishuBotRecord {
  const bot = readAll().find((b) => b.id === id)
  if (!bot) throw new ApiError(404, '机器人不存在')
  return bot
}

/** 按 App ID 找机器人（事件路由用）；找不到返回 null，不抛错 */
export function botByAppId(appId: string): FeishuBotRecord | null {
  const aid = String(appId || '').trim()
  if (!aid) return null
  return readAll().find((b) => String(b.appId || '') === aid) || null
}

/** 按 ID 找机器人；找不到返回 null，不抛错 */
export function botByIdOptional(id?: string): FeishuBotRecord | null {
  const bid = String(id || '').trim()
  if (!bid) return null
  return readAll().find((b) => b.id === bid) || null
}

/** 把外部传入的字段并进机器人记录：密钥走加密，掩码原样跳过 */
function merge(bot: FeishuBotRecord, body: Record<string, any>): FeishuBotRecord {
  const next: FeishuBotRecord = { ...bot }
  const text = (key: keyof FeishuBotRecord) => {
    if (body[key] === undefined) return
    ;(next as any)[key] = String(body[key] ?? '')
  }

  if (body.name !== undefined) {
    const name = String(body.name || '').trim()
    if (!name) throw new ApiError(400, '机器人名称不能为空')
    next.name = name.slice(0, 24)
  }
  if (body.category !== undefined) {
    const cat = String(body.category || 'other')
    if (!BOT_CATEGORIES.some((c) => c.value === cat)) throw new ApiError(400, `未知品类：${cat}`)
    next.category = cat
  }
  if (body.style !== undefined) {
    const style = String(body.style || '').trim()
    if (style) next.style = style.slice(0, 40)
    else delete next.style
  }
  if (body.appId !== undefined) {
    const appId = String(body.appId || '').trim()
    if (appId && !/^cli_[A-Za-z0-9]{16}$/.test(appId)) {
      throw new ApiError(400, `App ID 格式不对：应为 cli_ + 16 位字母数字（共 20 个字符），当前 ${appId.length} 个字符`)
    }
    next.appId = appId
  }
  if (body.appSecret !== undefined) {
    const secret = String(body.appSecret || '')
    if (secret && !isMask(secret)) next.appSecretEnc = encrypt(secret)
  }
  text('openId')
  text('tableFolderToken')
  text('bitableAppToken')
  text('bitableTableId')
  text('bitableUrl')
  text('tableName')
  text('avatarId')
  text('avatarUrl')
  text('avatarName')
  text('voiceId')
  text('voiceName')
  if (body.platforms !== undefined) {
    const list = Array.isArray(body.platforms) ? body.platforms : []
    next.platforms = list.map((p: any) => String(p || '').trim()).filter(Boolean).slice(0, 12)
  }
  if (body.hotspot !== undefined && body.hotspot && typeof body.hotspot === 'object') {
    const h = body.hotspot
    next.hotspot = {
      // 只认 4 个有搜索通道的平台：B站/微博没有关键词搜索，留在配置里只会每轮报错
      platforms: Array.isArray(h.platforms)
        ? Array.from(new Set(h.platforms.map((p: any) => String(p || '').trim()).filter((p: string) => HOTSPOT_PLATFORM_VALUES.includes(p))))
        : next.hotspot.platforms,
      keywords: String(h.keywords ?? next.hotspot.keywords).slice(0, 200),
      // 采集数量：每个平台 × 每个关键词各抓多少条，1~100，默认 20
      limit: Math.min(100, Math.max(1, Number(h.limit) || Number(next.hotspot.limit) || 20)),
      sort: normalizeTrendFilter('sort', h.sort ?? next.hotspot.sort) as BotHotspot['sort'],
      time: normalizeTrendFilter('time', h.time ?? next.hotspot.time) as BotHotspot['time'],
      type: normalizeTrendFilter('type', h.type ?? next.hotspot.type) as BotHotspot['type'],
    }
  }
  if (body.flowType !== undefined) {
    next.flowType = String(body.flowType) === 'manual' ? 'manual' : 'auto'
  }
  if (body.reviewTtlMinutes !== undefined) {
    next.reviewTtlMinutes = normalizeReviewTtl(body.reviewTtlMinutes)
  }
  if (body.approvalTimeoutAction !== undefined) {
    next.approvalTimeoutAction = normalizeApprovalTimeoutAction(body.approvalTimeoutAction)
  }
  // 视频时长/画幅：只接受白名单值；传空串/0 表示「跟随平台配置」（清掉机器人级覆盖）
  if (body.videoDuration !== undefined) {
    if (String(body.videoDuration) === '' || String(body.videoDuration) === '0' || body.videoDuration === null) {
      delete next.videoDuration
    } else {
      next.videoDuration = normalizeVideoDuration(body.videoDuration)
    }
  }
  if (body.videoRatio !== undefined) {
    if (!String(body.videoRatio || '').trim()) delete next.videoRatio
    else next.videoRatio = normalizeVideoRatio(body.videoRatio)
  }
  // 转化风格：空串表示不设置，显式选择则固定用这一套
  if (body.style !== undefined) {
    const style = String(body.style || '').trim()
    if (style) next.style = style.slice(0, 40)
    else delete next.style
  }
  // 模型选择：空串表示「跟随平台默认」，显式选择则固定用这一个
  if (body.llmModelId !== undefined) {
    const id = String(body.llmModelId || '').trim()
    if (id) next.llmModelId = id.slice(0, 80)
    else delete next.llmModelId
  }
  if (body.videoModelId !== undefined) {
    const id = String(body.videoModelId || '').trim()
    if (id) next.videoModelId = id.slice(0, 80)
    else delete next.videoModelId
  }
  if (body.cloneModelId !== undefined) {
    const id = String(body.cloneModelId || '').trim()
    if (id) next.cloneModelId = id.slice(0, 80)
    else delete next.cloneModelId
  }
  if (body.productPool !== undefined && body.productPool && typeof body.productPool === 'object') {
    const p = body.productPool
    next.productPool = {
      ...next.productPool,
      source: p.source === 'library' || p.source === 'feishu' ? p.source : next.productPool.source,
      appToken: String(p.appToken ?? next.productPool.appToken),
      tableId: String(p.tableId ?? next.productPool.tableId),
      url: String(p.url ?? next.productPool.url),
      linkField: String(p.linkField ?? next.productPool.linkField).trim() || next.productPool.linkField,
      generatedField: String(p.generatedField ?? next.productPool.generatedField).trim() || next.productPool.generatedField,
      videoLinkField: String(p.videoLinkField ?? next.productPool.videoLinkField).trim() || next.productPool.videoLinkField,
      cat1Field: String(p.cat1Field ?? next.productPool.cat1Field).trim() || next.productPool.cat1Field,
      cat2Field: String(p.cat2Field ?? next.productPool.cat2Field).trim() || next.productPool.cat2Field,
      noteField: String(p.noteField ?? next.productPool.noteField).trim(),
      generatedAtField: String(p.generatedAtField ?? next.productPool.generatedAtField).trim(),
      platformField: String(p.platformField ?? next.productPool.platformField).trim(),
      cat2Value: String(p.cat2Value ?? next.productPool.cat2Value ?? '').trim(),
      tablePrefix: String(p.tablePrefix ?? next.productPool.tablePrefix).trim() || next.productPool.tablePrefix,
      maxCount: Math.min(100, Math.max(1, Number(p.maxCount) || Number(next.productPool.maxCount) || 20)),
    }
  }
  text('triggerStatus')
  if (body.publishMode !== undefined) {
    next.publishMode = String(body.publishMode) === 'auto' ? 'auto' : 'manual'
  }
  if (body.publishTiming !== undefined) {
    next.publishTiming = String(body.publishTiming) === 'scheduled' ? 'scheduled' : 'now'
  }
  if (body.publishAt !== undefined) {
    const at = String(body.publishAt || '')
    next.publishAt = /^\d{2}:\d{2}$/.test(at) ? at : next.publishAt
  }
  if (body.autoGenerate !== undefined) next.autoGenerate = !!body.autoGenerate
  if (body.requireApproval !== undefined) next.requireApproval = !!body.requireApproval
  if (body.enabled !== undefined) next.enabled = !!body.enabled
  // 「配置完成」只能由最终保存点亮：辅助操作写草稿时不带这个字段，
  // 所以凭证刚填进去也不会让机器人进入调度。时间戳只在首次完成时落一次。
  if (body.setupComplete !== undefined) {
    const complete = body.setupComplete === true
    if (complete && !next.setupComplete) next.setupCompletedAt = nowIso()
    if (!complete) next.setupCompletedAt = ''
    next.setupComplete = complete
  }
  if (body.publishChooseInCard !== undefined) next.publishChooseInCard = !!body.publishChooseInCard
  if (body.preflightCheck !== undefined) next.preflightCheck = !!body.preflightCheck
  if (body.lastCheckAt !== undefined) next.lastCheckAt = String(body.lastCheckAt)
  if (body.lastCheckOk !== undefined) next.lastCheckOk = !!body.lastCheckOk
  if (body.lastCheckMsg !== undefined) next.lastCheckMsg = String(body.lastCheckMsg)
  next.updatedAt = nowIso()

  /**
   * 其余字段原样透传：编辑弹窗复用了「连接配置」那张完整表单（发布账号、监控间隔、
   * 回填开关等十几个字段），这里不逐个枚举，避免以后表单加字段又忘了同步。
   * 只挡掉不该被客户端改的三个。
   */
  const RESERVED = new Set(['id', 'createdAt', 'updatedAt', 'appSecretEnc', 'appSecret'])
  for (const [key, value] of Object.entries(body)) {
    if (RESERVED.has(key)) continue
    if (key in next) continue
    if (value === undefined) continue
    ;(next as any)[key] = value
  }
  return next
}

export function createBot(body: Record<string, any> = {}): FeishuBotRecord {
  const items = readAll()
  if (items.length >= MAX_BOTS) throw new ApiError(400, `最多 ${MAX_BOTS} 个机器人`)
  // 新建时沿用已启用的那个机器人的流程参数，省得每个都重配一遍
  const active = items.find((b) => b.enabled)
  const draft = emptyBot()
  const bot = merge(
    active
      ? { ...draft, autoGenerate: active.autoGenerate, requireApproval: active.requireApproval, publishMode: active.publishMode, triggerStatus: active.triggerStatus }
      : draft,
    body,
  )
  writeAll([...items, bot])
  // 用户主动建过机器人：单例配置的自动迁移到此为止（删了之后也不该再自动冒出来）
  markSeeded()
  return bot
}

export function updateBot(id: string, body: Record<string, any> = {}): FeishuBotRecord {
  const items = readAll()
  const idx = items.findIndex((b) => b.id === id)
  if (idx < 0) throw new ApiError(404, '机器人不存在')
  const next = merge(items[idx], body)
  items[idx] = next
  writeAll(items)
  return next
}

/**
 * 删除机器人，返回被删的那条记录。
 *
 * 返回记录是为了让路由判断「删的是不是当前生效的那个」：机器人记录只是一份配置，
 * 真正在跑的是 settings('feishu') 里那份 —— 只删记录不清配置，页面会空着，
 * 飞书里的机器人却照样应答消息（长连接还挂在那个 appId 上）。
 */
export function deleteBot(id: string): FeishuBotRecord {
  const items = readAll()
  const removed = items.find((b) => b.id === id)
  if (!removed) throw new ApiError(404, '机器人不存在')
  writeAll(items.filter((b) => b.id !== id))
  // 删空了也不能让刷新页面再从旧单例配置里「复活」一个默认机器人：
  // 删除这个动作本身就说明这张表已经交给人管了，迁移标记直接补上
  markSeeded()
  return removed
}

/**
 * 复制一个机器人：整份配置（凭证、接收人、台账、流程、人物、音色、发布平台、定时、产品池）照抄，
 * 只换 id / 名字 / 时间戳，并强制「未启用」——复制出来的一般要改几处再用，
 * 直接生效会跟原机器人抢同一个飞书长连接。
 */
export function copyBot(id: string): FeishuBotRecord {
  const items = readAll()
  if (items.length >= MAX_BOTS) throw new ApiError(400, `最多 ${MAX_BOTS} 个机器人`)
  const src = items.find((b) => b.id === id)
  if (!src) throw new ApiError(404, '机器人不存在')
  // 名字去重：「美妆·小美 副本」「美妆·小美 副本 2」…，超过 24 字截断
  const base = `${src.name.slice(0, 20)} 副本`
  const used = new Set(items.map((b) => b.name))
  let name = base
  for (let i = 2; used.has(name); i += 1) name = `${base} ${i}`
  const now = nowIso()
  const copy: FeishuBotRecord = {
    ...src,
    id: newId('bot'),
    name: name.slice(0, 24),
    enabled: false,
    // 副本要重新走一遍配置完成：否则一份凭证会被两个机器人同时调度
    setupComplete: false,
    setupCompletedAt: '',
    createdAt: now,
    updatedAt: now,
    lastCheckAt: undefined,
    lastCheckOk: undefined,
    lastCheckMsg: undefined,
    productPool: { ...src.productPool },
    hotspot: { ...src.hotspot, platforms: [...src.hotspot.platforms] },
    platforms: [...src.platforms],
  }
  writeAll([...items, copy])
  return copy
}

/**
 * 启用某个机器人：把它的配置写回 settings('feishu')，现有链路全部按这份配置跑。
 * 一台机器同一时间只有一个「生效」机器人 —— 飞书长连接按 appId 唯一，
 * 多开只会互相抢事件，这点在 bot-hub 里已经踩过。
 */
export function botToFeishuConfig(bot: FeishuBotRecord, current: Record<string, any>): Record<string, any> {
  // 先把机器人自己的额外字段（发布账号、监控间隔这类表单字段）铺开，再用关键字段覆盖，
  // 这样编辑弹窗里配的东西能原样带到全局配置里
  const {
    id: _id, name: _name, category: _category, createdAt: _c, updatedAt: _u,
    setupComplete: _sc, setupCompletedAt: _sca,
    lastCheckAt: _a, lastCheckOk: _o, lastCheckMsg: _m,
    hotspot: _h,
    flowType: _ft, productPool: _pp,
    videoDuration: _vd, videoRatio: _vr,
    avatarId: _ai, avatarUrl: _au, avatarName: _an,
    voiceId: _vi, voiceName: _vn,
    platforms: _pl, publishTiming: _pt, publishAt: _pa,
    enabled: _en,
    ...rest
  } = bot as any
  return {
    ...current,
    ...rest,
    // 品类要下发：流程二把「绑定品类」当产品一级分类写进台账（页面不再单独填一级分类）
    category: bot.category,
    appId: bot.appId,
    appSecretEnc: bot.appSecretEnc,
    openId: bot.openId,
    autoGenerate: bot.autoGenerate,
    requireApproval: bot.requireApproval,
    publishMode: bot.publishMode,
    triggerStatus: bot.triggerStatus,
    tableFolderToken: bot.tableFolderToken,
    bitableAppToken: bot.bitableAppToken,
    bitableTableId: bot.bitableTableId,
    bitableUrl: bot.bitableUrl,
    // 流水线按 tableUrl 解析台账地址：切换生效机器人时同步成同一张表，
    // 否则页面「打开」是 A 表、运行写回 B 表
    tableUrl: bot.bitableUrl,
    tableName: bot.tableName,
    // 采集配置写进全局配置：旧关键词兜底链路读的是 settings('feishu')。
    // 流程二的商品入口只有产品池，不再需要采集登录态：把采集平台清空，
    // 开跑前的自检就只测发布平台，不会因为它没搜爆款而误报「流程前自检未通过」。
    hotspot: bot.flowType === 'manual'
      ? bot.hotspot
      : { ...bot.hotspot, platforms: [] },
    // 流程类型与产品池：流程二的执行器从 settings('feishu') 读这两份配置
    flowType: bot.flowType,
    // 视频时长/画幅：手动流程允许机器人级覆盖（不同品类账号各跑一个长度）；
    // 全自动流程只认平台配置 —— current 里已经是平台值，这里不覆盖即可
    ...(bot.flowType === 'manual'
      ? {
        videoDuration: normalizeVideoDuration(bot.videoDuration, normalizeVideoDuration(current.videoDuration)),
        videoRatio: normalizeVideoRatio(bot.videoRatio, normalizeVideoRatio(current.videoRatio)),
      }
      : {
        videoDuration: normalizeVideoDuration(current.videoDuration),
        videoRatio: normalizeVideoRatio(current.videoRatio),
      }),
    // 审批窗口：run 进入待审批时按这份配置算截止时间；超时处理也按机器人配置
    reviewTtlMinutes: normalizeReviewTtl(bot.reviewTtlMinutes),
    approvalTimeoutAction: normalizeApprovalTimeoutAction(bot.approvalTimeoutAction),
    productPool: bot.productPool,
    // 机器人级模型：显式覆盖（含空串），避免切换生效机器人后沿用上一台的模型 ID
    llmModelId: bot.llmModelId || '',
    videoModelId: bot.videoModelId || '',
    cloneModelId: bot.cloneModelId || '',
    // 机器人级转化风格：空串=跟随平台默认；显式选择才覆盖，切换机器人不会串味
    style: bot.style || '',
    enabled: true,
  }
}

/** 把「当前生效配置」回写进它对应的机器人记录（建表后同步台账等场景） */
export function syncActiveBotFromConfig(cfg: Record<string, any>): void {
  const appId = String(cfg.appId || '')
  if (!appId) return
  const items = readAll()
  const idx = items.findIndex((b) => b.appId === appId)
  if (idx < 0) return
  const appToken = String(cfg.bitableAppToken || items[idx].bitableAppToken || '')
  const tableId = String(cfg.bitableTableId || items[idx].bitableTableId || '')
  const storedUrl = String(cfg.bitableUrl || items[idx].bitableUrl || '')
  // 存量数据里「立即建表」只更新了 tableUrl，bitableUrl 还指向上一张表；
  // 每次同步时顺手修正，老数据不用手工清库
  const bitableUrl = appToken && tableId && !storedUrl.includes(tableId)
    ? `https://feishu.cn/base/${appToken}?table=${tableId}`
    : storedUrl
  items[idx] = {
    ...items[idx],
    openId: String(cfg.openId || items[idx].openId || ''),
    bitableAppToken: appToken,
    bitableTableId: tableId,
    bitableUrl,
    tableName: String(cfg.tableName || ''),
    tableFolderToken: String(cfg.tableFolderToken || ''),
    updatedAt: nowIso(),
  }
  writeAll(items)
}
