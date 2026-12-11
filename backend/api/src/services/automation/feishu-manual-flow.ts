import { getSetting, setSetting } from '../../db.js'
import { newId, nowIso } from '../../ids.js'
import { ApiError } from '../../response.js'
import { runWithTenant } from '../../tenant.js'
import { listTenants, getRawUser } from '../../control.js'
import { BOT_CATEGORIES, botByIdOptional, botByAppId } from '../feishu-bots.js'
import { feishuConfig, feishuToken, sendFeishuCard } from './feishu-pipeline.js'
import { fetchFeishuJson } from './engagement.js'
import { detectClawAvailability } from '../../modules/analysis/index.js'
import { loginInfo as crawlLoginInfo, loginStartQrcode } from '../../modules/analysis/index.js'
import { webLoginInfo } from './publish-web.js'
import { healPublishFromCollect } from './login-unified.js'
import { runProductPool, countPendingProducts } from './feishu-product-pool.js'
import type { RunProductPoolResult } from './feishu-product-pool.js'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { crawlHome } from '../../modules/analysis/index.js'

const FEISHU_BASE = 'https://open.feishu.cn/open-apis'

/* ==========================================================================
 * 类型
 * ========================================================================== */

/** 飞书输入的三类来源 */
export type ManualInputKind = 'keyword' | 'image' | 'link'

export interface ManualInput {
  kind: ManualInputKind
  keyword?: string
  /** 飞书图片下载后的本地路径（相对租户目录） */
  imagePath?: string
  productUrl?: string
  /** 发起人的 open_id / 会话，用于回执与白名单 */
  openId: string
  chatId: string
  chatType: string
  messageId: string
  appId: string
  botName: string
  /** 命中的机器人记录 ID（多机器人链路路由用） */
  botId?: string
}

/**
 * 等待人工响应的统一窗口：10 分钟。
 * 覆盖登录预检、开始确认卡 —— 人没动就自动终止并回一张说明原因的卡片，
 * 避免会话永远挂在半路。
 * 注意：审批卡（看成片那张）与选人物卡是 run 级的，窗口在 feishu-run-timeout.ts：
 * 审批卡按机器人配置（默认 60 分钟，人要看片/剪片），选人物卡 10 分钟。
 */
export const MANUAL_ACTION_TTL_MS = 10 * 60 * 1000
/** 兼容旧引用：登录预检也用同一个窗口 */
export const LOGIN_GATE_TTL_MS = MANUAL_ACTION_TTL_MS

type SessionStage =
  | 'await_login'     // 预检发现未登录，等用户在登录中心选平台
  | 'await_confirm'    // 校验通过，等用户在确认卡片点「开始生成 / 取消」
  | 'running'         // 已进入商品库取货生成
  | 'await_resume'    // 风控/登录失效打断，等用户在闸门卡片选「继续 / 终止」
  | 'rejected'        // 前置校验不通过（人物/音色/商品），已终止并说明原因
  | 'done'
  | 'timeout'
  | 'aborted'

/** 一个待处理会话（每轮飞书输入建一个） */
export interface ManualSession {
  id: string
  appId: string
  botId: string
  botName: string
  userId: string
  openId: string
  chatId: string
  chatType: string
  input: ManualInput
  stage: SessionStage
  /** 预检发现的未登录平台 ID（统一 id，见 PLATFORM_CATALOG） */
  missing: string[]
  /** 登录后要继续执行的动作（如 start_pool） */
  pendingAction?: string
  /** 风控暂停闸门：原因分类（auth 登录失效 / risk 验证码风控） */
  pauseKind?: 'auth' | 'risk'
  /** 风控暂停人话原因 */
  pauseReason?: string
  /** 本轮被打断、尚未处理的待生成商品数（留库等续跑或终止） */
  remaining?: number
  createdAt: string
  updatedAt: string
  /** 等待人工响应的到期时刻（ISO）；超时自动终止 */
  expiresAt: string
  error?: string
}

/* ==========================================================================
 * 平台目录：搜索平台 + 发布平台，登录态检查与登录中心按钮共用
 * ========================================================================== */

export interface LoginPlatform {
  id: string
  label: string
  group: 'source' | 'publish'
  /** 飞书按钮 value 里带的登录方式 */
  loginKind: 'claw' | 'crawl' | 'publish'
  /** crawl / publish 侧的平台参数 */
  platform?: string
}

/**
 * 登录预检要查的全平台清单：搜索（货源）+ 发布。
 * - 1688 走 1688-claw（真正搜商品用）
 * - 采集平台走 openMediaCrawl（爆款双表链路，B 方案统一采集后仍依赖）
 * - 发布平台走 social-auto-upload 网页版
 */
export const PLATFORM_CATALOG: LoginPlatform[] = [
  { id: '1688', label: '1688', group: 'source', loginKind: 'claw' },
  { id: 'xhs', label: '小红书（采集）', group: 'source', loginKind: 'crawl', platform: 'xhs' },
  { id: 'douyin', label: '抖音（采集）', group: 'source', loginKind: 'crawl', platform: 'douyin' },
  { id: 'kuaishou', label: '快手（采集）', group: 'source', loginKind: 'crawl', platform: 'kuaishou' },
  { id: 'p-douyin', label: '抖音（发布）', group: 'publish', loginKind: 'publish', platform: 'douyin' },
  { id: 'p-xiaohongshu', label: '小红书（发布）', group: 'publish', loginKind: 'publish', platform: 'xiaohongshu' },
  { id: 'p-kuaishou', label: '快手（发布）', group: 'publish', loginKind: 'publish', platform: 'kuaishou' },
]

/* ==========================================================================
 * 飞书消息解析：文本 → 关键词 / 商品链接；图片 → 下载到本地
 * ========================================================================== */

/**
 * 解析飞书文本消息 content（飞书把文本包成 JSON：`{"text":"..."}`）。
 * 命中商品链接时 kind=link，否则整段当关键词。
 */
export function parseInboundText(rawContent: string): { kind: 'keyword' | 'link'; value: string } {
  let text = String(rawContent || '').trim()
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed.text === 'string') text = parsed.text.trim()
  } catch { /* 老格式/纯文本直接用 */ }
  // 商品链接：http(s) 且看起来像商品详情页
  const urlMatch = text.match(/https?:\/\/[^\s，,。;；]+/)
  if (urlMatch) {
    try {
      const u = new URL(urlMatch[0])
      if (/detail\.1688|item\.taobao|tmall|jd\.com|pinduoduo|yangkeduo|xiaohongshu|douyin/.test(u.hostname)) {
        return { kind: 'link', value: urlMatch[0] }
      }
    } catch { /* 不是合法链接就当关键词 */ }
  }
  const cleaned = text.replace(/@\S+/g, '').trim()
  return { kind: 'keyword', value: cleaned }
}

/** 按 App ID 反查租户（与 feishu-ws.tenantOfApp 同逻辑，这里独立一份避免循环依赖） */
function resolveAppTenant(appId: string): string {
  for (const tenant of listTenants()) {
    if (tenant.status !== 'active') continue
    if (getRawUser(tenant.user_id)?.status !== 'active') continue
    try {
      const cfg = runWithTenant(tenant.user_id, () => getSetting('feishu', {})) as Record<string, any>
      if (String(cfg?.appId || '') === appId) return tenant.user_id
    } catch { /* 不是这个租户 */ }
  }
  return ''
}

/* ==========================================================================
 * 会话存储（settings 按租户隔离）
 * ========================================================================== */

const SESSION_KEY = 'feishu_manual_sessions'
const MAX_SESSIONS = 20

function readSessions(): ManualSession[] {
  const raw = getSetting(SESSION_KEY, { items: [] }) as Record<string, any>
  return Array.isArray(raw?.items) ? (raw.items as ManualSession[]) : []
}

function writeSessions(items: ManualSession[]): void {
  setSetting(SESSION_KEY, { items: items.slice(0, MAX_SESSIONS) })
}

function saveSession(session: ManualSession): void {
  const all = readSessions()
  const idx = all.findIndex((s) => s.id === session.id)
  if (idx >= 0) all[idx] = session
  else all.unshift(session)
  writeSessions(all)
}

/**
 * 每推一次「需要人点」的卡片就重置一次截止时间。
 * 用户每有一次有效操作（选平台、刷新二维码、提交筛选、换一批）都重新计时 10 分钟，
 * 只有「连续 10 分钟完全没人动」才终止。
 */
function armDeadline(session: ManualSession): void {
  session.expiresAt = new Date(Date.now() + MANUAL_ACTION_TTL_MS).toISOString()
}

export function getSession(id: string): ManualSession | null {
  return readSessions().find((s) => s.id === id) || null
}

/** 按钮回调里没有 HTTP 上下文：逐个租户找到会话归属 */
export function resolveSessionTenant(sessionId: string): string {
  for (const tenant of listTenants()) {
    if (tenant.status !== 'active') continue
    if (getRawUser(tenant.user_id)?.status !== 'active') continue
    try {
      const found = runWithTenant(tenant.user_id, () => !!getSession(sessionId))
      if (found) return tenant.user_id
    } catch { /* 不是这个租户，继续找 */ }
  }
  return ''
}

export function listManualSessions(): ManualSession[] {
  return readSessions()
}

/** 结束态的会话不会再等飞书卡片回调，可以整批清掉；进行中的留着，否则页面上看不见还占着卡片通道 */
const FINISHED_STAGES: SessionStage[] = ['done', 'timeout', 'aborted']

/** 删一条会话（含它记的候选/筛选状态）；删不到就返回 false，让接口给出「会话不存在」 */
export function deleteManualSession(id: string): boolean {
  const all = readSessions()
  const next = all.filter((s) => s.id !== id)
  if (next.length === all.length) return false
  writeSessions(next)
  return true
}

/**
 * 清空会话。默认只清已结束的；onlyFinished=false 时要页面二次确认，
 * 因为进行中的会话被删掉后，飞书卡片再点按钮只会得到「会话不存在」。
 */
export function clearManualSessions(onlyFinished = true): number {
  const all = readSessions()
  const next = onlyFinished ? all.filter((s) => !FINISHED_STAGES.includes(s.stage)) : []
  writeSessions(next)
  return all.length - next.length
}

/* ==========================================================================
 * 登录态检查
 * ========================================================================== */

/** 查全部平台登录态，返回未登录的平台目录项 */
export async function checkAllLogins(): Promise<{ loggedIn: string[]; missing: LoginPlatform[] }> {
  const claw = detectClawAvailability()
  let crawlPlatforms: any[] = []
  let publishPlatforms: any[] = []
  try {
    const info = await crawlLoginInfo()
    crawlPlatforms = Array.isArray(info?.platforms) ? info.platforms : []
  } catch { /* 采集侧不可用视为未登录 */ }
  try {
    const info = await webLoginInfo()
    publishPlatforms = Array.isArray(info?.platforms) ? info.platforms : []
  } catch { /* 发布侧不可用视为未登录 */ }

  const isCrawlLogged = (id: string) => Boolean(crawlPlatforms.find((p) => String(p.id || p.platform) === id)?.logged_in)
  const isPublishLogged = (id: string) => Boolean(publishPlatforms.find((p) => {
    const pid = String(p.id || p.platform || '')
    return pid === id || (id === 'xiaohongshu' && pid === 'xhs')
  })?.logged_in)

  const loggedIn: string[] = []
  const missing: LoginPlatform[] = []
  for (const p of PLATFORM_CATALOG) {
    let ok = false
    if (p.loginKind === 'claw') ok = Boolean(claw.loggedIn)
    else if (p.loginKind === 'crawl') ok = isCrawlLogged(String(p.platform))
    else ok = isPublishLogged(String(p.platform))
    // 只登录过一次（采集）时发布快照可能还没导出：补一次再下结论，
    // 不然飞书会一边说「采集已登录」一边说「发布未登录」，用户被要求扫两次码
    if (!ok && p.loginKind === 'publish') ok = await healPublishFromCollect(String(p.platform))
    if (ok) loggedIn.push(p.id)
    else missing.push(p)
  }
  return { loggedIn, missing }
}

/* ==========================================================================
 * 机器人配置读取与前置校验（按机器人记录独立配置分类 / 人物 / 音色 / 平台）
 * ========================================================================== */

/** 会话归属的机器人：优先按 botId，其次按 appId 反查 */
function botOfSession(session: ManualSession): ReturnType<typeof botByIdOptional> {
  return botByIdOptional(session.botId) || botByAppId(session.appId)
}

/** 一级分类归一到标准 value（兼容存 value 或中文 label） */
function normalizeCat1Value(raw: string): string {
  const v = String(raw || '').trim().toLowerCase()
  if (!v) return ''
  const hit = BOT_CATEGORIES.find((c) => c.value === v || c.label.toLowerCase() === v)
  return hit ? hit.value : v
}

/** 机器人配置里的分类（一级 = 绑定品类，二级 = 二级分类兜底值）与本轮条数 */
function botPoolConfig(bot: NonNullable<ReturnType<typeof botByIdOptional>>): {
  cat1: string; cat2: string; limit: number;
} {
  const pool = bot.productPool || {}
  return {
    cat1: String(bot.category || '').trim(),
    cat2: String(pool.cat2Value || '').trim(),
    limit: Math.min(100, Math.max(1, Number(pool.maxCount) || 20)),
  }
}

/** 分类展示名：一级映射到中文，二级保留自由文本 */
function catLabel(cat1: string, cat2: string): string {
  const c1 = normalizeCat1Value(cat1)
  const c1Label = BOT_CATEGORIES.find((c) => c.value === c1)?.label || cat1
  const parts = [c1Label || '不限', cat2 || '不限']
  return parts.join(' / ')
}

export interface BotPreflight {
  ok: boolean
  /** 不通过原因（人话）；除登录外任一不满足即终止 */
  reasons: string[]
  /** 该分类下待生成商品数 */
  pending: number
}

/** 前置校验：人物 / 音色 / 商品数量（登录态单独在登录闸门查） */
function validateBotConfig(bot: NonNullable<ReturnType<typeof botByIdOptional>>): BotPreflight {
  const reasons: string[] = []
  const hasAvatar = String(bot.avatarId || '').trim() || String(bot.avatarUrl || '').trim()
  const hasVoice = String(bot.voiceId || '').trim() || String(bot.cloneModelId || '').trim()
  if (!hasAvatar) reasons.push('未配置人物图：请在机器人配置里选择人物形象')
  if (!hasVoice) reasons.push('未配置音色：请在机器人配置里选择音色或音色克隆模型')
  const { cat1, cat2 } = botPoolConfig(bot)
  const pending = countPendingProducts(cat1, cat2)
  if (pending <= 0) reasons.push('所选分类下没有待生成的商品（商品库该分类均已生成或无此分类商品）')
  return { ok: reasons.length === 0, reasons, pending }
}

/* ==========================================================================
 * 飞书图片：上传 PNG 拿 image_key + 发图片消息 + 下载消息里的图片
 * ========================================================================== */

/** 上传图片到飞书，返回 image_key（im/v1/images，image_type=message） */
export async function uploadFeishuImage(token: string, png: Buffer): Promise<string> {
  const form = new FormData()
  form.append('image_type', 'message')
  // Node 18+ 的 Blob 可直接作为 form-data 文件；飞书要求字段名 image
  form.append('image', new Blob([png], { type: 'image/png' }), 'qrcode.png')
  const payload = await fetchFeishuJson(`${FEISHU_BASE}/im/v1/images`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  })
  const key = String(payload?.data?.image_key || '')
  if (!key) throw new ApiError(502, `飞书上传图片失败：${String(payload?.msg || '未返回 image_key')}`)
  return key
}

/** 发一张图片到会话（优先 chat_id，与卡片同源） */
export async function sendFeishuImage(token: string, imageKey: string, chatId: string, openId: string): Promise<string> {
  const receiveId = chatId || openId
  const type = chatId ? 'chat_id' : 'open_id'
  if (!receiveId) throw new ApiError(400, '未配置接收群/人，无法推送二维码')
  const res = await fetchFeishuJson(`${FEISHU_BASE}/im/v1/messages?receive_id_type=${type}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ receive_id: receiveId, msg_type: 'image', content: JSON.stringify({ image_key: imageKey }) }),
  })
  return String(res?.data?.message_id || '')
}

/* ==========================================================================
 * 卡片构造
 * ========================================================================== */

function sessionValue(session: ManualSession, action: string, extra: Record<string, any> = {}): Record<string, any> {
  return { sessionId: session.id, action, ...extra }
}

/** 登录中心：列出未登录平台，点哪个才起那个的登录任务并推刚生成的码 */
function buildLoginCenterCard(session: ManualSession, missing: LoginPlatform[]): Record<string, any> {
  const byGroup = (g: 'source' | 'publish') => missing.filter((p) => p.group === g)
  const source = byGroup('source')
  const publish = byGroup('publish')
  const lines = [
    '**检测到以下平台未登录，任务已暂停**：',
    ...(source.length ? [`货源 / 采集：${source.map((p) => p.label).join('、')}`] : []),
    ...(publish.length ? [`发布平台：${publish.map((p) => p.label).join('、')}`] : []),
    '',
    '**点下方按钮选择要登录的平台**——选好后机器人只推那一个平台的二维码，避免提前推送导致过期。',
    `请在 **10 分钟内**完成选择，超时本轮任务自动终止。`,
  ]
  // 飞书 action 一行最多放若干按钮，超过 5 个会挤；这里按组拆行
  const rows: Record<string, any>[] = []
  const mkButtons = (items: LoginPlatform[]) => items.map((p) => ({
    tag: 'button',
    text: { tag: 'plain_text', content: `🔐 ${p.label}` },
    type: 'primary',
    value: sessionValue(session, 'login_platform', { platform: p.id }),
  }))
  if (source.length) rows.push({ tag: 'action', actions: mkButtons(source) })
  if (publish.length) rows.push({ tag: 'action', actions: mkButtons(publish) })
  rows.push({
    tag: 'action',
    actions: [
      { tag: 'button', text: { tag: 'plain_text', content: '✅ 已全部登录，继续' }, value: sessionValue(session, 'login_done') },
      { tag: 'button', text: { tag: 'plain_text', content: '⛔ 放弃本轮' }, type: 'danger', value: sessionValue(session, 'flow_abort') },
    ],
  })
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: '🔑 需要登录才能继续' } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
      ...rows,
    ],
  }
}

/** 二维码卡片：带「刷新」和「登录完成，继续」两个动作 */
function buildQrCard(session: ManualSession, platform: LoginPlatform): Record<string, any> {
  const note = '请用对应平台 App 扫码并确认。二维码会自己刷新，过期就点「刷新二维码」拿最新一张。'
  return {
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: `${platform.label} · 扫码登录` } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: note } },
      {
        tag: 'action',
        actions: [
          { tag: 'button', text: { tag: 'plain_text', content: '🔄 刷新二维码' }, value: sessionValue(session, 'qr_refresh', { platform: platform.id }) },
          { tag: 'button', text: { tag: 'plain_text', content: '✅ 登录完成，继续' }, type: 'primary', value: sessionValue(session, 'login_done') },
        ],
      },
    ],
  }
}

/** 开始前确认卡片：展示本条机器人的分类 / 数量 / 人物 / 音色 / 平台，等用户确认 */
function buildConfirmCard(
  session: ManualSession,
  bot: NonNullable<ReturnType<typeof botByIdOptional>>,
  preflight: BotPreflight,
): Record<string, any> {
  const pool = botPoolConfig(bot)
  const avatarName = String(bot.avatarName || '已配置人物形象')
  const voiceLabel = bot.cloneModelId ? '音色克隆' : String(bot.voiceId || '已配置音色')
  const platforms = Array.isArray(bot.platforms) && bot.platforms.length ? bot.platforms.join('、') : '默认平台'
  const lines = [
    `- **分类**：${catLabel(pool.cat1, pool.cat2)}`,
    `- **待生成**：${preflight.pending} 个（本轮最多 ${pool.limit} 个）`,
    `- **人物**：${avatarName}`,
    `- **音色**：${voiceLabel}`,
    `- **发布平台**：${platforms}`,
  ]
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: `🤖 ${bot.name || '机器人'}` } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: `确认按以下配置开始生成？\n\n${lines.join('\n')}` } },
      {
        tag: 'action',
        actions: [
          { tag: 'button', text: { tag: 'plain_text', content: '✅ 开始生成' }, type: 'primary', value: sessionValue(session, 'confirm_start') },
          { tag: 'button', text: { tag: 'plain_text', content: '⛔ 取消本轮' }, type: 'danger', value: sessionValue(session, 'flow_abort') },
        ],
      },
    ],
  }
}

/* ==========================================================================
 * 流程推进
 * ========================================================================== */

/** 风控暂停闸门卡片：已采集的照常生成，剩余留库；用户选「继续跑剩余」或「终止本轮」 */
function buildResumeCard(session: ManualSession, result: RunProductPoolResult): Record<string, any> {
  const isAuth = result.pauseKind === 'auth'
  const title = isAuth ? '🔐 1688 登录已失效，本轮已暂停' : '🚫 触发验证码/风控，本轮已暂停'
  const lines = [
    `- **已采集并进入生成**：${result.collected} 个（照常生成，不受影响）`,
    `- **尚未处理**：${result.remaining ?? 0} 个商品留在商品库，不会丢失`,
    `- **原因**：${result.pauseReason || '登录失效 / 风控拦截'}`,
    '',
    isAuth
      ? '**处理建议**：先到「设置 → 1688 选品登录」扫码重新登录，再点「继续跑剩余」。'
      : '**处理建议**：登录仍有效但被风控拦截，建议稍等几分钟再点「继续跑剩余」；持续出现请重新扫码登录。',
    '请在 **10 分钟内**选择，超时本轮自动终止（剩余商品仍留库，下一轮可再跑）。',
  ]
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: isAuth ? 'red' : 'orange', title: { tag: 'plain_text', content: title } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
      {
        tag: 'action',
        actions: [
          { tag: 'button', text: { tag: 'plain_text', content: '▶️ 继续跑剩余' }, type: 'primary', value: sessionValue(session, 'resume_continue') },
          { tag: 'button', text: { tag: 'plain_text', content: '⛔ 终止本轮' }, type: 'danger', value: sessionValue(session, 'resume_abort') },
        ],
      },
    ],
  }
}

function feishuCtx(): { cfg: Record<string, any>; tokenPromise: Promise<string> } {
  const { cfg, appId, appSecret } = feishuConfig()
  return { cfg, tokenPromise: feishuToken(appId, appSecret) }
}

/** 推卡片到会话；openId/chatId 取会话记录（可能来自配置回填） */
async function pushCard(session: ManualSession, card: Record<string, any>): Promise<void> {
  const { cfg, tokenPromise } = feishuCtx()
  const token = await tokenPromise
  // sendFeishuCard 用 cfg 里的 chatId/openId；会话自带的会话优先
  const merged = { ...cfg, chatId: session.chatId || cfg.chatId, openId: session.openId || cfg.openId }
  await sendFeishuCard(merged, token, card)
}

/** 推一条纯文本卡片通知 */
async function pushNotice(session: ManualSession, title: string, lines: string[], template = 'orange'): Promise<void> {
  await pushCard(session, {
    config: { wide_screen_mode: true },
    header: { template, title: { tag: 'plain_text', content: title } },
    elements: lines.map((l) => ({ tag: 'div', text: { tag: 'lark_md', content: l } })),
  })
}

/** 前置校验不通过：落 rejected 终态 + 红色原因卡片，不建表、不生成 */
function rejectSession(session: ManualSession, reason: string): string {
  session.stage = 'rejected'
  session.error = reason
  session.updatedAt = nowIso()
  saveSession(session)
  void pushNotice(session, '⛔ 本轮已终止', [
    reason,
    '未建表、未生成视频；请在页面补齐机器人配置后重新在飞书触发。',
  ], 'red')
  return reason
}

/** 会话入口：收到飞书输入后调用 */
export async function startManualFlow(input: ManualInput): Promise<ManualSession> {
  const now = Date.now()
  const owner = resolveAppTenant(input.appId)
  const bot = botByIdOptional(input.botId) || botByAppId(input.appId)
  const session: ManualSession = {
    id: newId('mflow'),
    appId: input.appId,
    botId: bot?.id || '',
    botName: bot?.name || input.botName,
    userId: owner,
    openId: input.openId,
    chatId: input.chatId,
    chatType: input.chatType,
    input,
    stage: 'await_login',
    missing: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
    expiresAt: new Date(now + MANUAL_ACTION_TTL_MS).toISOString(),
  }
  saveSession(session)
  await runWithTenant(owner, () => proceedStartPool(session))
  return session
}

/* ==========================================================================
 * 卡片动作处理（由 feishu-ws 分发进来）
 * ========================================================================== */

/** 用户点「登录 XXX」：起对应平台的登录任务，等二维码落盘后推刚生成的码 */
async function handleLoginPlatform(session: ManualSession, platformId: string): Promise<string> {
  const p = PLATFORM_CATALOG.find((x) => x.id === platformId)
  if (!p) return '未知的平台'
  // 用户已经在动了：交互一次就重新计时 10 分钟，别在他正扫码时被判超时
  armDeadline(session)
  session.updatedAt = nowIso()
  saveSession(session)
  try {
    if (p.loginKind === 'claw') {
      // 1688 登录是长任务，后台起；loginClaw 内部把二维码落到 clawQrPath
      const { loginClaw, clawQrPath } = await import('../../modules/analysis/index.js')
      void loginClaw(undefined, session.userId).catch(() => { /* 终态由 login_done 复查 */ })
      await waitForQrFile(clawQrPath(session.userId))
      const png = readFileSync(clawQrPath(session.userId))
      await pushCard(session, buildQrCard(session, p))
      await sendFeishuImage(await feishuCtx().tokenPromise, await uploadFeishuImage(await feishuCtx().tokenPromise, png), session.chatId, session.openId)
    } else if (p.loginKind === 'crawl') {
      await loginStartQrcode(String(p.platform))
      const qrPath = path.join(crawlHome(session.userId), 'cache', String(p.platform), 'qrcode.png')
      await waitForQrFile(qrPath)
      await pushCard(session, buildQrCard(session, p))
      await sendFeishuImage(await feishuCtx().tokenPromise, await uploadFeishuImage(await feishuCtx().tokenPromise, readFileSync(qrPath)), session.chatId, session.openId)
    } else {
      const { webLoginStart, webQrcodePng } = await import('./publish-web.js')
      await webLoginStart(String(p.platform))
      const png = await webQrcodePng(String(p.platform))
      await pushCard(session, buildQrCard(session, p))
      await sendFeishuImage(await feishuCtx().tokenPromise, await uploadFeishuImage(await feishuCtx().tokenPromise, png), session.chatId, session.openId)
    }
    return `已推送 ${p.label} 的登录二维码`
  } catch (error) {
    return `推二维码失败：${error instanceof Error ? error.message : '未知错误'}`
  }
}

/** 等二维码文件落盘（上游启动后 1-15 秒内出现） */
async function waitForQrFile(file: string, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      if (existsSync(file) && statSync(file).size > 0) return
    } catch { /* 文件正在写 */ }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new ApiError(504, '二维码生成超时，请点「刷新二维码」重试')
}

/** 刷新二维码：重新读落盘 PNG 再推一张（上游会自己覆盖刷新） */
async function handleQrRefresh(session: ManualSession, platformId: string): Promise<string> {
  const p = PLATFORM_CATALOG.find((x) => x.id === platformId)
  if (!p) return '未知的平台'
  armDeadline(session)
  session.updatedAt = nowIso()
  saveSession(session)
  try {
    let png: Buffer
    if (p.loginKind === 'claw') {
      const { clawQrPath, loginClaw } = await import('../../modules/analysis/index.js')
      const qrPath = clawQrPath(session.userId)
      const before = existsSync(qrPath) ? statSync(qrPath).mtimeMs : 0
      // 1688 的二维码一分钟左右失效：落盘超过 90 秒就当死码，只重读文件等于把失效的码再推一遍。
      // 这种情况下重新起一次扫码（loginClaw 默认 force；已有会话在跑时会复用，不会重复起进程）。
      const stale = !before || Date.now() - before > 90_000
      if (stale) {
        void loginClaw(undefined, session.userId).catch(() => { /* 终态由 login_done 复查 */ })
        const deadline = Date.now() + 20_000
        while (Date.now() < deadline) {
          try {
            if (existsSync(qrPath) && statSync(qrPath).mtimeMs > before) break
          } catch { /* 正在写 */ }
          await new Promise((r) => setTimeout(r, 800))
        }
      }
      await waitForQrFile(qrPath)
      png = readFileSync(qrPath)
    } else if (p.loginKind === 'crawl') {
      const qrPath = path.join(crawlHome(session.userId), 'cache', String(p.platform), 'qrcode.png')
      await waitForQrFile(qrPath)
      png = readFileSync(qrPath)
    } else {
      const { webQrcodePng } = await import('./publish-web.js')
      png = await webQrcodePng(String(p.platform))
    }
    const token = await feishuCtx().tokenPromise
    const key = await uploadFeishuImage(token, png)
    await sendFeishuImage(token, key, session.chatId, session.openId)
    return '已推送最新二维码，请扫最新一张'
  } catch (error) {
    return `刷新失败：${error instanceof Error ? error.message : '未知错误'}`
  }
}

/** 「登录完成，继续」：复查登录态，全齐才往下走 */
async function handleLoginDone(session: ManualSession): Promise<string> {
  const { missing } = await checkAllLogins()
  if (missing.length) {
    session.missing = missing.map((p) => p.id)
    armDeadline(session)
    saveSession(session)
    await pushCard(session, buildLoginCenterCard(session, missing))
    return `还有 ${missing.length} 个平台未登录，请继续`
  }
  session.stage = 'await_confirm'
  session.missing = []
  const pending = session.pendingAction
  session.pendingAction = ''
  saveSession(session)
  // 登录齐全后回到前置闸门：再过非登录校验，通过则推确认卡片
  if (pending === 'start_pool') return proceedStartPool(session)
  return '登录已齐全'
}

/** 放弃 / 超时终止 */
async function terminate(session: ManualSession, reason: string, stage: 'aborted' | 'timeout'): Promise<string> {
  session.stage = stage
  session.error = reason
  session.updatedAt = nowIso()
  saveSession(session)
  await pushNotice(session, stage === 'timeout' ? '⏰ 本轮任务已自动终止' : '已终止本轮任务', [
    reason,
    '没有建表、没有生成视频。需要重新跑就在飞书里再发一次关键词 / 商品图 / 商品链接。',
  ], stage === 'timeout' ? 'red' : 'orange')
  return stage === 'timeout' ? '等候超时，本轮已自动终止' : '已放弃本轮'
}

/** 真正从商品库取货生成：推送通知 → runProductPool（按本条机器人配置取分类 / 数量） */
async function beginProductPool(session: ManualSession): Promise<string> {
  await pushNotice(session, '🚀 开始生成', ['正在从商品库挑选待生成商品，完成后会推送审批卡片。'], 'blue')
  const bot = botOfSession(session)
  const pool = bot?.productPool
  const limit = bot ? botPoolConfig(bot).limit : undefined
  const result = await runProductPool({
    pool,
    limit,
    category1: bot?.category,
    category2: bot?.productPool?.cat2Value,
    botId: bot?.id,
  })
  // 风控 / 登录失效打断：不直接结束，挂起闸门等用户选「继续 / 终止」，剩余商品留库
  if (result.paused && result.pauseKind) {
    session.stage = 'await_resume'
    session.pauseKind = result.pauseKind
    session.pauseReason = result.pauseReason
    session.remaining = result.remaining ?? 0
    session.missing = []
    armDeadline(session)
    saveSession(session)
    await pushCard(session, buildResumeCard(session, result))
    return result.pauseKind === 'auth'
      ? '1688 登录已失效，已暂停后续商品，请选择继续或终止'
      : '触发验证码/风控，已暂停后续商品，请选择继续或终止'
  }
  return result.message || `本轮处理 ${result.collected} 个商品`
}

/**
 * 开始生成前置闸门：
 * 1) 非登录项（人物 / 音色 / 商品数量）不满足 → 直接终止 + 原因卡片；
 * 2) 登录态缺失 → 挂登录中心，扫码齐全后续跑；
 * 3) 全部通过 → 推开始确认卡片，等用户点确认。
 */
async function proceedStartPool(session: ManualSession): Promise<string> {
  const bot = botOfSession(session)
  if (!bot) return rejectSession(session, '未找到对应的机器人配置：请在页面检查机器人是否已保存完成。')
  const preflight = validateBotConfig(bot)
  if (!preflight.ok) return rejectSession(session, preflight.reasons.join('；'))
  const { missing } = await checkAllLogins()
  if (missing.length) {
    session.stage = 'await_login'
    session.missing = missing.map((p) => p.id)
    session.pendingAction = 'start_pool'
    armDeadline(session)
    saveSession(session)
    await pushCard(session, buildLoginCenterCard(session, missing))
    return `有 ${missing.length} 个平台未登录，请先扫码登录，齐全后自动继续`
  }
  session.stage = 'await_confirm'
  session.pendingAction = ''
  armDeadline(session)
  saveSession(session)
  await pushCard(session, buildConfirmCard(session, bot, preflight))
  return '校验通过，已推送开始确认卡片'
}

/** 确认卡片点「开始生成」：进入商品库取货生成 */
async function handleConfirmStart(session: ManualSession): Promise<string> {
  session.stage = 'running'
  session.updatedAt = nowIso()
  saveSession(session)
  return beginProductPool(session)
}

/** 闸门点「继续跑剩余」：先复查登录态，齐全后清暂停态续跑剩余商品（已生成的不会重复挑） */
async function handleResumeContinue(session: ManualSession): Promise<string> {
  const { missing } = await checkAllLogins()
  if (missing.length) {
    session.stage = 'await_login'
    session.missing = missing.map((p) => p.id)
    session.pendingAction = 'start_pool'
    armDeadline(session)
    saveSession(session)
    await pushCard(session, buildLoginCenterCard(session, missing))
    return `还有 ${missing.length} 个平台未登录，请先扫码登录，齐全后续跑`
  }
  session.stage = 'running'
  session.pauseKind = undefined
  session.pauseReason = undefined
  session.remaining = undefined
  session.missing = []
  session.updatedAt = nowIso()
  saveSession(session)
  return beginProductPool(session)
}

/** 闸门点「终止本轮」：剩余商品留库，本轮结束，不再续跑 */
async function handleResumeAbort(session: ManualSession): Promise<string> {
  return terminate(session, '你在风控暂停卡片点了「终止本轮」：已采集的商品照常生成，剩余商品留在商品库，下一轮可再跑。', 'aborted')
}

async function handleMenuAction(session: ManualSession, action: string): Promise<string> {
  switch (action) {
    case 'confirm_start':
      return handleConfirmStart(session)
    default:
      return `未定义的操作：${action}`
  }
}

/**
 * 卡片动作分发入口。飞书 ws 收到 value.action 属于 manual 系列时转到这里。
 * 返回给用户看的回执文案。
 */
export async function handleManualAction(
  sessionId: string, action: string, formValue: Record<string, any>, value: Record<string, any> = {},
): Promise<string> {
  const session = getSession(sessionId)
  if (!session) return '这次任务记录已失效（可能已完成或超时）'
  if (['done', 'timeout', 'aborted', 'rejected'].includes(session.stage)) return '这次任务已结束，请重新发起'
  const platformId = String(value?.platform || '')
  switch (action) {
    case 'confirm_start':
      return runWithTenant(session.userId, () => handleMenuAction(session, action))
    case 'login_platform':
      return runWithTenant(session.userId, () => handleLoginPlatform(session, platformId))
    case 'qr_refresh':
      return runWithTenant(session.userId, () => handleQrRefresh(session, platformId))
    case 'login_done':
      return runWithTenant(session.userId, () => handleLoginDone(session))
    case 'resume_continue':
      return runWithTenant(session.userId, () => handleResumeContinue(session))
    case 'resume_abort':
      return runWithTenant(session.userId, () => handleResumeAbort(session))
    case 'flow_abort':
      return runWithTenant(session.userId, () => terminate(session, '你在飞书点了「放弃」，本轮不建表也不生成视频。', 'aborted'))
    default:
      return `未定义的动作：${action}`
  }
}

/* ==========================================================================
 * 超时巡检：所有「等人工点一下」的阶段，10 分钟没有任何响应 → 自动终止 + 回卡说明原因
 * 覆盖登录中心、筛选卡、候选卡；审批卡与选人物卡在 run 层另有一套（feishu-run-timeout.ts）
 * ========================================================================== */

let sweepTimer: NodeJS.Timeout | null = null

/** 需要人响应、且有截止时间的阶段 */
const AWAIT_STAGES: SessionStage[] = ['await_login', 'await_confirm', 'await_resume']

/** 每个阶段的终止说明：告诉用户「停在哪一步、为什么停、怎么重来」 */
const TIMEOUT_REASON: Record<string, { reason: string; title: string; lines: string[] }> = {
  await_login: {
    reason: '登录预检等候超过 10 分钟，你没有选择要登录的平台，本轮已自动终止',
    title: '⏰ 本轮已自动终止：等待登录超时',
    lines: [
      '在「登录中心」等了 10 分钟，没有收到要登录哪个平台的选择。',
      '**没有取货、没有建表、没有生成视频。** 需要时重新在飞书触发即可。',
    ],
  },
  await_confirm: {
    reason: '开始确认超时（10 分钟未点确认），本轮已自动终止',
    title: '⏰ 本轮已自动终止：等待开始确认超时',
    lines: [
      '开始确认卡片推送后，10 分钟内没有点「开始生成」。',
      '**没有取货、没有生成视频。** 需要时重新在飞书触发即可。',
    ],
  },
  await_resume: {
    reason: '风控暂停后等待选择超过 10 分钟，本轮已自动终止',
    title: '⏰ 本轮已自动终止：风控暂停等待超时',
    lines: [
      '风控暂停卡片推送后，10 分钟内没有选择「继续跑剩余」或「终止本轮」。',
      '**已采集的商品照常生成；** 剩余商品仍留在商品库，下一轮可再跑。',
    ],
  },
}

/** 扫描所有租户的会话，把过期的等待阶段终止掉。由 server 启动时挂定时器调用。 */
export function sweepExpiredManualFlows(): void {
  for (const tenant of listTenants()) {
    if (tenant.status !== 'active') continue
    try {
      runWithTenant(tenant.user_id, () => {
        const sessions = readSessions()
        let changed = false
        for (const s of sessions) {
          if (!AWAIT_STAGES.includes(s.stage)) continue
          if (Date.now() < new Date(s.expiresAt).getTime()) continue
          const info = TIMEOUT_REASON[s.stage] || TIMEOUT_REASON.await_login
          s.stage = 'timeout'
          s.error = info.reason
          s.updatedAt = nowIso()
          changed = true
          void pushNotice(s, info.title, info.lines, 'red').catch(() => { /* 推送失败不影响巡检 */ })
        }
        if (changed) writeSessions(sessions)
      })
    } catch { /* 单个租户失败不影响其它 */ }
  }
}

/** 启动超时巡检（每 30 秒一次），进程内只起一次 */
export function startManualFlowSweeper(): void {
  if (sweepTimer) return
  sweepTimer = setInterval(() => {
    try { sweepExpiredManualFlows() } catch { /* 巡检失败不影响主流程 */ }
  }, 30_000)
  sweepTimer.unref?.()
}
