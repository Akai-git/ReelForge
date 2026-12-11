import { createHmac } from 'node:crypto'
import { controlDb } from '../control/db.js'
import { runtime } from '../platform-config.js'
import { fetchJson } from './automation/engagement.js'
import { latestBotOpenId, recordBotContact } from './admin-bot-ws.js'

/**
 * 开源项目更新的飞书推送。配置全部来自管理端全局库，不共用客户端租户库里的飞书 App，
 * 也不需要租户上下文。支持两种模式：
 *   app     - 飞书开放平台应用机器人：App ID/Secret → tenant_access_token → im/v1/messages 发交互卡片
 *   webhook - 群自定义机器人：Webhook 地址 + 可选签名校验
 * 推送失败只记控制台、不阻断监控主流程；notified 只在成功后置位，避免漏报。
 */

const MAX_PER_RUN = 20
const FEISHU_BASE = 'https://open.feishu.cn/open-apis'

interface PendingEvent {
  id: string
  project_id: string
  sha: string
  message: string
  date: string
  url: string
  project_name: string
  local_path: string
}

function pendingEvents(): PendingEvent[] {
  return controlDb.prepare(`
    SELECT e.id, e.project_id, e.sha, e.message, e.date, e.url,
           p.name AS project_name, p.local_path AS local_path
    FROM upstream_events e
    LEFT JOIN upstream_projects p ON p.id = e.project_id
    WHERE e.notified = 0
    ORDER BY e.created_at ASC
    LIMIT ?
  `).all(MAX_PER_RUN) as PendingEvent[]
}

function buildCard(events: PendingEvent[]): Record<string, any> {
  const lines = events.map((e) => {
    const meta = [e.date ? `时间：${new Date(e.date).toLocaleString('zh-CN', { hour12: false })}` : '', e.local_path ? `位置：${e.local_path}` : ''].filter(Boolean).join(' · ')
    return [
      `**${e.project_name || e.project_id}** · ${e.sha.slice(0, 7)}`,
      e.message ? ` ${e.message}` : '',
      meta ? ` ${meta}` : '',
    ].filter(Boolean).join('\n')
  }).join('\n\n')

  const elements: any[] = [
    { tag: 'div', text: { tag: 'lark_md', content: `检测到 ${events.length} 个开源项目有新的上游提交：\n\n${lines}` } },
  ]
  if (events.length === 1) {
    elements.push({
      tag: 'action',
      actions: [
        { tag: 'button', text: { tag: 'plain_text', content: '查看提交' }, type: 'primary', url: events[0].url },
      ],
    })
  }
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: '🔔 开源项目有更新' }, template: 'orange' },
    elements,
  }
}

function feishuError(code: number, msg: string): string {
  const hints: Record<number, string> = {
    19001: 'App ID 或 App Secret 错误',
    19002: 'App ID 或 App Secret 错误',
    99991661: 'tenant_access_token 无效，请检查 App ID/Secret',
    99991663: 'tenant_access_token 已过期，请检查 App ID/Secret',
    99991400: '应用未开通机器人能力或 im:message:send_as_bot 权限',
    230001: '请求参数有误：接收 ID 与类型不匹配（ou_ 开头是个人 open_id，oc_ 开头是群 chat_id）',
    230002: '接收人不存在，或不在应用「可用范围」内：点页面「自动获取 open_id」重新取一次，或确认该成员在应用可用范围内',
    230020: '机器人不在接收群内，请先把应用机器人拉进群',
    99991672: '应用缺少所需权限：在开放平台「权限管理 → 批量导入」粘贴页面提供的权限 JSON，发布版本后生效',
    21001: '应用凭证被飞书平台策略拒绝（个人版租户 / 应用未启用或未发布 / 被管理员停用）',
  }
  return hints[code] ? `${hints[code]}（code=${code}）` : `飞书接口返回 ${code}：${msg || '未知错误'}`
}

async function feishuRequest(url: string, init: RequestInit, token?: string): Promise<any> {
  const payload = await fetchJson(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...((init.headers as Record<string, string> | undefined) || {}),
    },
  })
  // 飞书开放平台即使报错也常返回 HTTP 200 + code，必须手动判断
  const code = Number(payload?.code ?? 0)
  if (code !== 0) throw new Error(feishuError(code, String(payload?.msg || '')))
  return payload
}

async function feishuPost(url: string, body: Record<string, any>, token?: string): Promise<any> {
  return feishuRequest(url, { method: 'POST', body: JSON.stringify(body) }, token)
}

type ReceiveType = 'chat_id' | 'open_id' | 'user_id'

interface AppBotConfig {
  appId: string
  appSecret: string
  receiveId: string
  receiveType: ReceiveType
}

export interface BotChat {
  chatId: string
  name: string
}

/** 飞书有时用 HTTP 200 + code，有时用 HTTP 4xx + msg，两种都要能认出「平台策略拒绝」 */
function isPolicyDenied(message: string): boolean {
  return message.includes('21001') || message.includes('Access denied due to platform policy')
}

async function tenantAccessToken(appId: string, appSecret: string): Promise<string> {
  let payload: any
  try {
    payload = await feishuPost(`${FEISHU_BASE}/auth/v3/tenant_access_token/internal`, {
      app_id: appId,
      app_secret: appSecret,
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    // 21001 出现在「取 token」这一步，说明被拦的是应用/租户本身，不是权限或接收方问题，
    // 直接给出可执行的排查顺序，避免用户反复在接收群上折腾。
    if (isPolicyDenied(msg)) {
      throw new Error([
        '飞书拒绝了应用凭证（21001 平台策略拦截），请按顺序核对：',
        '① 开放平台显示「@豆包账号」/当年是用豆包账号登录创建的应用：飞书自 2026-10 起已限制这类应用取 tenant_access_token，只能换账号重建（本条命中率最高）；',
        '② 应用要建在「企业/团队」租户下：飞书个人版租户同样会被平台拒绝 21001；',
        '③ 开放平台 → 应用详情：应用状态需为「已启用」，且「版本管理与发布」里有审核通过并发布的版本；',
        '④ 重新复制 App ID / App Secret（Secret 重置后旧值立即失效；粘贴时不要带空格或换行）；',
        '⑤ 企业管理员需在「安全设置 → 应用权限管控」中放行该应用。',
      ].join('\n'))
    }
    throw new Error(`获取 tenant_access_token 失败：${msg}`)
  }
  const token = String(payload?.tenant_access_token || '')
  if (!token) throw new Error('飞书没有返回 tenant_access_token')
  return token
}

/**
 * 用应用凭证列出机器人所在的群（飞书该接口不含单聊 p2p）。
 * 用于「只填 App ID/Secret」时自动发现接收方，也供页面下拉选择。
 */
export async function listBotChats(): Promise<BotChat[]> {
  const appId = runtime.upstreamFeishuAppId.trim()
  const appSecret = runtime.upstreamFeishuAppSecret.trim()
  if (!appId || !appSecret) throw new Error('请先填写并保存 App ID 和 App Secret')
  const token = await tenantAccessToken(appId, appSecret)
  const payload = await feishuRequest(`${FEISHU_BASE}/im/v1/chats?page_size=50&sort_type=ByActiveTimeDesc`, { method: 'GET' }, token)
  const items = Array.isArray(payload?.data?.items) ? payload.data.items : []
  return items
    .map((it: Record<string, any>) => ({ chatId: String(it.chat_id || ''), name: String(it.name || '') }))
    .filter((c: BotChat) => c.chatId)
}

export interface FeishuCheckStep {
  name: string
  ok: boolean
  detail: string
}

export interface FeishuCheckResult {
  ok: boolean
  steps: FeishuCheckStep[]
  verdict: string
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 连接自检：「凭证校验 → 换租户令牌 → 读群列表」三步分别打点。
 * 这三种失败在页面上都只表现为一句 21001/99991672，用户无法判断是 Secret 错、
 * 租户被平台限制、还是单纯缺 im:chat:readonly，所以拆开逐步报告。
 */
export async function diagnoseFeishu(): Promise<FeishuCheckResult> {
  const appId = runtime.upstreamFeishuAppId.trim()
  const appSecret = runtime.upstreamFeishuAppSecret.trim()
  const steps: FeishuCheckStep[] = []
  if (!appId || !appSecret) {
    return {
      ok: false,
      steps: [{ name: '① 应用凭证', ok: false, detail: '未填写 App ID / App Secret' }],
      verdict: '请先在页面填写并保存 App ID 与 App Secret',
    }
  }

  let credentialOk = false
  let credentialDetail = ''
  try {
    const payload = await feishuPost(`${FEISHU_BASE}/auth/v3/app_access_token/internal`, { app_id: appId, app_secret: appSecret })
    credentialOk = Boolean(payload?.app_access_token)
    credentialDetail = credentialOk ? '凭证有效（app_access_token 获取成功）' : '飞书没有返回 app_access_token'
  } catch (error) {
    credentialDetail = errText(error)
  }
  steps.push({ name: '① 校验 App ID / App Secret', ok: credentialOk, detail: credentialDetail })

  let token = ''
  try {
    token = await tenantAccessToken(appId, appSecret)
    steps.push({ name: '② 换取 tenant_access_token', ok: true, detail: '成功，应用已启用且可代表租户调用接口' })
  } catch (error) {
    const detail = errText(error)
    // tenantAccessToken 抛的是多行排查清单，自检里只需要一句话，详细结论由 verdict 给
    steps.push({
      name: '② 换取 tenant_access_token',
      ok: false,
      detail: isPolicyDenied(detail) ? '被平台策略拒绝（21001）：该应用/租户无法换取 tenant_access_token' : detail,
    })
  }

  if (token) {
    try {
      await feishuRequest(`${FEISHU_BASE}/im/v1/chats?page_size=1`, { method: 'GET' }, token)
      steps.push({ name: '③ 读取机器人所在群（im:chat:readonly）', ok: true, detail: '接口可访问；是否有群只影响「自动发现」，不影响单聊推送' })
    } catch (error) {
      steps.push({ name: '③ 读取机器人所在群（im:chat:readonly）', ok: false, detail: errText(error) })
    }
  }

  const failed = steps.filter((s) => !s.ok)
  let verdict: string
  if (!failed.length) {
    verdict = '凭证、租户令牌、权限全部正常，可以直接推送（群或单聊都行）。'
  } else if (!credentialOk && isPolicyDenied(credentialDetail)) {
    verdict = '连 app_access_token 都被平台策略拒绝，说明是应用/账号本身被限制，与接收群无关。最常见：应用页显示「@豆包账号」（豆包账号创建的应用自 2026-10 起被飞书限制取 token），其次是个人版租户、应用被停用、企业安全策略拦截。解决：用手机号登录飞书创建「企业/团队」后重新建自建应用；或改用「群自定义机器人 Webhook」。'
  } else if (!credentialOk) {
    verdict = 'App ID / App Secret 校验未通过：请到开放平台「凭证与基础信息」重新复制（不要带空格或换行；Secret 重置后旧值立即失效）。'
  } else if (steps[1] && !steps[1].ok) {
    verdict = '凭证本身有效，但当前租户换不到 tenant_access_token：最常见是应用建在飞书「个人版」租户（个人版会被平台策略拒绝 21001）。请在企业/团队租户下重建应用并发布版本。'
  } else {
    verdict = '凭证与令牌正常，只是「自动发现群」不可用（缺 im:chat:readonly，或机器人不在任何群）。可以直接填接收人 open_id / 手机号走单聊，不需要建群；也可以让机器人给你发条消息后在页面点「自动获取 open_id」。'
  }
  return { ok: !failed.length, steps, verdict }
}

async function appBotConfig(): Promise<AppBotConfig> {
  const appId = runtime.upstreamFeishuAppId.trim()
  const appSecret = runtime.upstreamFeishuAppSecret.trim()
  if (!appId || !appSecret) throw new Error('未配置飞书应用机器人：请在「开源项目更新」页填写 App ID 和 App Secret')

  let receiveId = runtime.upstreamFeishuReceiveId.trim()
  let receiveType: ReceiveType = runtime.upstreamFeishuReceiveType
  if (!receiveId) {
    // 飞书发送接口的 receive_id 必填，没有「不指定接收方」的用法。
    // 优先用长连接自动记下的 open_id（用户在飞书里给机器人发过任意一条消息即可），
    // 这样个人账号、无企业邮箱、也没建群时同样能推；其次才回落到机器人所在的第一个群。
    const autoOpenId = latestBotOpenId()
    if (autoOpenId) return { appId, appSecret, receiveId: autoOpenId, receiveType: 'open_id' }
    let chats: BotChat[]
    try {
      chats = await listBotChats()
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(`未填接收人，且自动获取群失败：请点页面「自动获取 open_id」（先在飞书里给机器人发一条消息），或直接填 open_id / 手机号。${msg}`)
    }
    if (!chats.length) {
      throw new Error('未填接收人：请在飞书里给机器人发一条消息后点「自动获取 open_id」，或直接填 ou_ 开头的 open_id / 手机号（不需要建群）')
    }
    receiveId = chats[0].chatId
    receiveType = 'chat_id'
  }
  return { appId, appSecret, receiveId, receiveType: resolveReceiveType(receiveId, receiveType) }
}

/** 接收 ID 的形态优先于用户选择：选错类型时按形态纠正，避免无意义的飞书 230001 */
function resolveReceiveType(receiveId: string, fallback: ReceiveType): ReceiveType {
  if (receiveId.startsWith('ou_')) return 'open_id'
  if (receiveId.startsWith('oc_')) return 'chat_id'
  return fallback
}

function eventsText(events: PendingEvent[]): string {
  const lines = events.map((e) => {
    const meta = [e.sha.slice(0, 7), e.message].filter(Boolean).join(' · ')
    return `· ${e.project_name || e.project_id} ${meta}${e.url ? `\n  ${e.url}` : ''}`
  })
  return `🔔 开源项目有更新（${events.length} 项）\n\n${lines.join('\n')}`
}

/** 手机号形态（+8613800138000 / 13800138000）。飞书发送接口没有手机号类型，需先换 open_id */
function looksLikePhone(value: string): boolean {
  return /^\+?\d{6,15}$/.test(value)
}

/**
 * 手机号 → open_id（contact/v3/users/batch_get_id）。
 * 只用手机号：个人账号可能没有企业邮箱，邮箱路径既不可靠也没必要。
 * 需要应用开通「获取用户 user ID」（contact:user.id:readonly）且数据权限包含目标成员；
 * 没开通时接口报 99991672，原样抛给页面，比笼统的「发送失败」好定位。
 */
async function resolveOpenIdByContact(token: string, mobile: string): Promise<string> {
  const payload = await feishuPost(`${FEISHU_BASE}/contact/v3/users/batch_get_id?user_id_type=open_id`, { mobiles: [mobile] }, token)
  const list = Array.isArray(payload?.data?.user_list) ? payload.data.user_list : []
  const hit = list.find((u: Record<string, any>) => String(u?.user_id || ''))
  if (!hit) {
    throw new Error(`没有查到「${mobile}」对应的飞书用户：确认这是本人飞书账号绑定的手机号，并且应用「数据权限」范围包含该成员；也可以改用「自动获取 open_id」`)
  }
  return String(hit.user_id)
}

/**
 * 把页面上填的内容解析成可直接发送的接收方：
 * - ou_ 开头 → open_id；oc_ 开头 → 群 chat_id；纯数字 → 手机号换 open_id
 * 供「自动获取 open_id」按钮做一次显式校验，避免保存后才在推送时才发现填错。
 */
export async function resolveAdminReceive(value: string): Promise<{ openId: string; type: ReceiveType }> {
  const input = value.trim()
  if (!input) throw new Error('请填写 open_id（ou_ 开头）、群 chat_id（oc_ 开头）或手机号')
  if (input.startsWith('ou_')) return { openId: input, type: 'open_id' }
  if (input.startsWith('oc_')) return { openId: input, type: 'chat_id' }
  if (!looksLikePhone(input)) {
    throw new Error('格式无法识别：请填 ou_ 开头的 open_id、oc_ 开头的群 chat_id，或 11 位手机号')
  }
  const appId = runtime.upstreamFeishuAppId.trim()
  const appSecret = runtime.upstreamFeishuAppSecret.trim()
  if (!appId || !appSecret) throw new Error('请先填写并保存 App ID 与 App Secret，再解析手机号')
  const token = await tenantAccessToken(appId, appSecret)
  const openId = await resolveOpenIdByContact(token, input)
  // 显式带上 appId：这个 open_id 是用当前应用的 token 换出来的，只对当前应用有效
  recordBotContact({ openId, source: 'mobile', appId })
  return { openId, type: 'open_id' }
}

/** 自建应用机器人发消息：默认 interactive 卡片，也可按配置改用 text 纯文本 */
async function sendAppMessage(card: Record<string, any>, text: string): Promise<string> {
  const { appId, appSecret, receiveId, receiveType } = await appBotConfig()
  const token = await tenantAccessToken(appId, appSecret)
  const content = runtime.upstreamFeishuMsgType === 'text'
    ? { msg_type: 'text', content: JSON.stringify({ text }) }
    : { msg_type: 'interactive', content: JSON.stringify(card) }
  const sendTo = async (rid: string, type: ReceiveType): Promise<string> => {
    const payload = await feishuPost(`${FEISHU_BASE}/im/v1/messages?receive_id_type=${type}`, { receive_id: rid, ...content }, token)
    const messageId = String(payload?.data?.message_id || '')
    if (!messageId) throw new Error('飞书没有返回 message_id')
    // 发送成功说明这个 open_id 有效：记下来，下次接收人留空也能直接推
    // 显式带上 appId：发送用的是当前应用的凭证，这个 open_id 只对当前应用有效
    if (type === 'open_id') recordBotContact({ openId: rid, source: 'send', appId })
    return messageId
  }
  // 手机号：飞书发送接口没有手机号类型，先换成 open_id（个人账号没有邮箱时最省事的用法）
  if (looksLikePhone(receiveId)) {
    const openId = await resolveOpenIdByContact(token, receiveId)
    return sendTo(openId, 'open_id')
  }
  return sendTo(receiveId, receiveType)
}

/** 飞书自定义机器人：开启签名校验时，用 timestamp + secret 生成 HMAC-SHA256 签名 */
function signPayload(body: Record<string, any>, secret: string): void {
  if (!secret) return
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const hmac = createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64')
  body.timestamp = timestamp
  body.sign = hmac
}

function webhookUrl(): string {
  const url = runtime.upstreamFeishuWebhook.trim()
  if (!/^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\//.test(url)) {
    throw new Error('未配置飞书机器人 Webhook：请在「开源项目更新」页把推送方式切到「群自定义机器人」并粘贴 Webhook 地址')
  }
  return url
}

async function sendWebhookMessage(card: Record<string, any>, text: string): Promise<void> {
  const body: Record<string, any> = runtime.upstreamFeishuMsgType === 'text'
    ? { msg_type: 'text', content: { text } }
    : { msg_type: 'interactive', card }
  signPayload(body, runtime.upstreamFeishuSignSecret)
  const res = await fetchJson(webhookUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const code = Number(res?.StatusCode ?? res?.code ?? 0)
  if (code !== 0) throw new Error(`飞书群机器人返回错误：${String(res?.StatusMessage || res?.msg || '未知错误')}`)
}

async function sendMessage(card: Record<string, any>, text: string): Promise<void> {
  if (runtime.upstreamFeishuMode === 'webhook') {
    await sendWebhookMessage(card, text)
    return
  }
  await sendAppMessage(card, text)
}

function markNotified(ids: string[]): void {
  if (!ids.length) return
  const placeholders = ids.map(() => '?').join(',')
  controlDb.prepare(`UPDATE upstream_events SET notified = 1 WHERE id IN (${placeholders})`).run(...ids)
}

/**
 * 把未推送的更新事件发飞书卡片。未开启推送时静默跳过；失败只记控制台。
 * @returns 本次推送条数（0 表示跳过或失败）
 */
export async function pushUpstreamUpdates(): Promise<number> {
  if (!runtime.upstreamFeishuPush) return 0
  const events = pendingEvents()
  if (!events.length) return 0
  try {
    await sendMessage(buildCard(events), eventsText(events))
    markNotified(events.map((e) => e.id))
    console.log(`[upstream-notify] 已推送 ${events.length} 项更新到飞书（${runtime.upstreamFeishuMode === 'app' ? '应用机器人' : '群 Webhook'}）`)
    return events.length
  } catch (error) {
    console.warn('[upstream-notify] 推送失败', error)
    return 0
  }
}

/** 管理端「测试推送」：按当前模式与消息类型发一条测试消息，配置缺失时抛出可供页面展示的错误 */
export async function testUpstreamPush(): Promise<void> {
  await sendMessage({
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: '🔔 开源项目更新推送测试' }, template: 'blue' },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: '飞书机器人已连通。上游有新提交时会在这里收到更新卡片。' } }],
  }, '🔔 开源项目更新推送测试\n\n飞书机器人已连通。上游有新提交时会在这里收到更新通知。')
}
