import crypto from 'node:crypto'
import { getSetting } from '../db.js'
import { decrypt } from '../crypto.js'
import { getBot } from './feishu-bots.js'
import type { TaskRecord } from '../modules/jobs/index.js'

/**
 * 飞书任务通知，支持两种通道：
 * 1) 群自定义机器人 webhook：只填地址（可选签名密钥），不依赖任何应用凭证；
 * 2) 应用机器人：复用「飞书机器人」页已保存的 App ID/Secret 换 token 后发消息，
 *    适合机器人已经在群里、但没有单独建 webhook 的场景。
 *
 * 两种都由服务端发出，部署在虚拟机或反向代理后也能用，不依赖浏览器。
 * webhook 只允许飞书官方域名，避免把配置当成任意 URL 请求（SSRF）。
 */
const ALLOWED_HOSTS = new Set(['open.feishu.cn', 'open.larksuite.com'])

export type NotifyChannel = 'webhook' | 'app' | 'both'
export type NotifyReceiveType = 'open_id' | 'chat_id'

export interface NotifyConfig {
  /** webhook = 群自定义机器人；app = 用「飞书机器人」页配置的应用凭证发消息 */
  channel: NotifyChannel
  webhook: string
  secret: string
  /** app 通道使用的机器人记录 id；留空则用当前生效机器人（settings('feishu')） */
  botId: string
  /** 接收人：ou_ 开头 open_id / oc_ 开头群 chat_id；留空用机器人默认接收人 */
  receiveId: string
  receiveType: NotifyReceiveType
  onTaskFailed: boolean
  onTaskCompleted: boolean
}

export function notifyConfigOf(): NotifyConfig {
  const app = getSetting<Record<string, any>>('app', {})
  return {
    channel: app.notifyChannel === 'app' ? 'app' : app.notifyChannel === 'both' ? 'both' : 'webhook',
    webhook: String(app.notifyFeishuWebhook || '').trim(),
    secret: String(app.notifyFeishuSecret || '').trim(),
    botId: String(app.notifyBotId || '').trim(),
    receiveId: String(app.notifyReceiveId || '').trim(),
    receiveType: app.notifyReceiveType === 'chat_id' ? 'chat_id' : 'open_id',
    onTaskFailed: app.notifyOnTaskFailed !== false,
    onTaskCompleted: app.notifyOnTaskCompleted === true,
  }
}

function sign(secret: string, timestamp: string): string {
  // 飞书自定义机器人签名：以 `${timestamp}\n${secret}` 为密钥，对空串做 HmacSHA256
  const stringToSign = `${timestamp}\n${secret}`
  return crypto.createHmac('sha256', stringToSign).update('').digest('base64')
}

export interface SendResult {
  ok: boolean
  message: string
}

const FEISHU_API = 'https://open.feishu.cn/open-apis'

/** 常见飞书错误码 → 可操作的中文原因（与机器人页的提示口径保持一致） */
function feishuHint(code: number, msg: string): string {
  const hints: Record<number, string> = {
    10003: 'App ID 或 App Secret 无效：确认两者属于同一个应用、没有多粘字符',
    10012: 'App ID 不存在',
    10013: 'App ID 不存在',
    10014: 'App Secret 无效，请重新复制（重置后旧值立即失效）',
    10217: '这个应用已被删除或停用',
    19001: 'App ID 或 App Secret 错误',
    19002: 'App ID 或 App Secret 错误',
    99991661: 'tenant_access_token 无效，请检查 App ID / Secret',
    99991663: 'tenant_access_token 已过期，请检查 App ID / Secret',
    99991400: '应用未开通机器人能力，或缺少 im:message:send_as_bot 权限',
    230001: '接收 ID 与类型不匹配：ou_ 开头是个人 open_id，oc_ 开头是群 chat_id',
    230002: '接收人不存在，或不在应用「可用范围」内',
    230020: '机器人不在接收群内，请先把应用机器人拉进群',
    99991672: '应用缺少发送消息所需权限，请在开放平台开通并发布版本',
    21001: '应用凭证被飞书平台策略拒绝（个人版租户 / 应用未启用或未发布）',
  }
  return hints[code] ? `${hints[code]}（code=${code}）` : `飞书接口返回 ${code}：${msg || '未知错误'}`
}

async function feishuJson(url: string, init: RequestInit, token?: string): Promise<Record<string, any>> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...((init.headers as Record<string, string> | undefined) || {}),
    },
    signal: AbortSignal.timeout(8000),
  })
  const data = await res.json().catch(() => ({})) as Record<string, any>
  const code = Number(data?.code ?? 0)
  if (code !== 0) throw new Error(feishuHint(code, String(data?.msg || '')))
  return data
}

// tenant_access_token 有效期 2 小时；缓存到过期前 5 分钟，避免每条通知都换一次 token
const tokenCache = new Map<string, { token: string; expiresAt: number }>()

async function tenantToken(appId: string, appSecret: string): Promise<string> {
  const cacheKey = `${appId}:${crypto.createHash('sha256').update(appSecret).digest('hex').slice(0, 12)}`
  const hit = tokenCache.get(cacheKey)
  if (hit && hit.expiresAt > Date.now()) return hit.token

  const data = await feishuJson(`${FEISHU_API}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  })
  const token = String(data?.tenant_access_token || '')
  if (!token) throw new Error('飞书没有返回 tenant_access_token')
  const ttl = Math.max(300, Number(data?.expire) || 7200) - 300
  tokenCache.set(cacheKey, { token, expiresAt: Date.now() + ttl * 1000 })
  return token
}

interface AppCredential {
  appId: string
  appSecret: string
  /** 机器人记录/全局配置里的默认接收人（优先群，其次个人 open_id） */
  defaultReceiveId: string
  defaultReceiveType: NotifyReceiveType
}

function appCredentialOf(botId: string): AppCredential {
  if (botId) {
    const bot = getBot(botId)
    if (!bot.appId || !bot.appSecretEnc) throw new Error('这个机器人还没填 App ID / App Secret，请先到「飞书机器人」页补全')
    let secret: string
    try { secret = decrypt(bot.appSecretEnc) } catch { throw new Error('机器人 App Secret 解密失败，请重新填写') }
    return {
      appId: bot.appId,
      appSecret: secret,
      defaultReceiveId: String(bot.openId || ''),
      defaultReceiveType: 'open_id',
    }
  }
  // 没选机器人 = 用「当前生效机器人」的全局配置
  const cfg = getSetting<Record<string, any>>('feishu', {})
  const appId = String(cfg.appId || '').trim()
  const secretEnc = String(cfg.appSecretEnc || '').trim()
  if (!appId || !secretEnc) throw new Error('还没有可用的应用机器人：请先在「飞书机器人」页创建并保存一个机器人')
  let secret: string
  try { secret = decrypt(secretEnc) } catch { throw new Error('飞书 App Secret 解密失败，请到「飞书机器人」页重新填写') }
  return {
    appId,
    appSecret: secret,
    defaultReceiveId: String(cfg.chatId || cfg.openId || ''),
    defaultReceiveType: cfg.chatId ? 'chat_id' : 'open_id',
  }
}

/** 群机器人 webhook 通道 */
async function sendViaWebhook(cfg: NotifyConfig, text: string): Promise<SendResult> {
  if (!cfg.webhook) return { ok: false, message: '还没有配置飞书通知 webhook' }
  let parsed: URL
  try {
    parsed = new URL(cfg.webhook)
  } catch {
    return { ok: false, message: 'webhook 地址格式不正确' }
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname)) {
    return { ok: false, message: '只支持飞书官方 webhook（open.feishu.cn / open.larksuite.com）' }
  }

  const body: Record<string, any> = {
    msg_type: 'text',
    content: { text: text.slice(0, 1800) },
  }
  if (cfg.secret) {
    const timestamp = String(Math.floor(Date.now() / 1000))
    body.timestamp = timestamp
    body.sign = sign(cfg.secret, timestamp)
  }

  try {
    const res = await fetch(cfg.webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    })
    const data = await res.json().catch(() => ({})) as Record<string, any>
    // 飞书成功返回 { code: 0 } 或旧版 { StatusCode: 0 }
    const code = data.code ?? data.StatusCode
    if (code === 0) return { ok: true, message: '已发送' }
    return { ok: false, message: String(data.msg || data.StatusMessage || `飞书返回 ${code ?? res.status}`) }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '发送失败' }
  }
}

/** 应用机器人通道：用 App ID/Secret 换 token，再发到群或个人 */
async function sendViaApp(cfg: NotifyConfig, text: string): Promise<SendResult> {
  try {
    const cred = appCredentialOf(cfg.botId)
    const token = await tenantToken(cred.appId, cred.appSecret)

    let receiveId = cfg.receiveId || cred.defaultReceiveId
    let receiveType: NotifyReceiveType = cfg.receiveType || cred.defaultReceiveType
    // 形态优先：用户选错类型时按前缀纠正，避免无意义的 230001
    if (receiveId.startsWith('ou_')) receiveType = 'open_id'
    else if (receiveId.startsWith('oc_')) receiveType = 'chat_id'
    if (!receiveId) {
      // 没填接收人也没记录 open_id：回落到机器人所在的第一个群
      const chats = await feishuJson(`${FEISHU_API}/im/v1/chats?page_size=20`, { method: 'GET' }, token)
      const first = Array.isArray(chats?.data?.items) ? chats.data.items[0] : null
      if (!first?.chat_id) {
        throw new Error('没有接收人：请填 ou_ 开头的 open_id 或 oc_ 开头的群 chat_id，或先把机器人拉进一个群')
      }
      receiveId = String(first.chat_id)
      receiveType = 'chat_id'
    }

    await feishuJson(
      `${FEISHU_API}/im/v1/messages?receive_id_type=${receiveType}`,
      {
        method: 'POST',
        body: JSON.stringify({
          receive_id: receiveId,
          msg_type: 'text',
          content: JSON.stringify({ text: text.slice(0, 1800) }),
        }),
      },
      token,
    )
    return { ok: true, message: '已发送' }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '发送失败' }
  }
}

/** 发送一条文本消息；通道未配置时返回明确原因，不抛异常 */
export async function sendFeishuNotify(text: string, override?: Partial<NotifyConfig>): Promise<SendResult> {
  const cfg = { ...notifyConfigOf(), ...(override || {}) }
  if (cfg.channel === 'app') return sendViaApp(cfg, text)
  if (cfg.channel === 'both') {
    const [byWebhook, byApp] = await Promise.all([sendViaWebhook(cfg, text), sendViaApp(cfg, text)])
    if (byWebhook.ok || byApp.ok) {
      return { ok: true, message: `Webhook：${byWebhook.message}；应用机器人：${byApp.message}` }
    }
    return { ok: false, message: `Webhook：${byWebhook.message}；应用机器人：${byApp.message}` }
  }
  return sendViaWebhook(cfg, text)
}

const KIND_LABEL: Record<string, string> = {
  clone: '视频复刻',
  create: '视频创作',
  comic: '漫剧带货',
  local_video: '本地视频',
  publish: '发布',
  decompose: '逐镜拆解',
  product_1688: '1688 采集',
  analytics: '数据分析',
  trends: '爆款采集',
  batch: '批量任务',
  feishu: '飞书流程',
  schedule: '定时任务',
}

/** 任务终态 → 飞书消息；由 server 启动时注册到任务事件总线 */
export function taskNotifyText(task: TaskRecord): string {
  const label = KIND_LABEL[task.kind] || task.kind
  const name = String(task.data?.name || task.data?.title || '').slice(0, 60)
  const head = task.status === 'failed' ? '❌ 任务失败' : '✅ 任务完成'
  const lines = [`${head}｜${label}${name ? `｜${name}` : ''}`]
  if (task.status === 'failed') lines.push(`原因：${String(task.error || '未知错误').slice(0, 300)}`)
  lines.push(`时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`)
  lines.push(`任务 ID：${task.id}`)
  return lines.join('\n')
}

/**
 * 注册任务事件 → 飞书通知。返回解绑函数。
 * 只在任务进入终态且用户在设置里开启对应开关时发送，避免刷屏。
 */
export function startFeishuNotifyBridge(onTaskEvent: (fn: (task: TaskRecord) => void) => () => void): () => void {
  return onTaskEvent((task) => {
    if (task.status !== 'failed' && task.status !== 'completed') return
    const cfg = notifyConfigOf()
    if (task.status === 'failed' && !cfg.onTaskFailed) return
    if (task.status === 'completed' && !cfg.onTaskCompleted) return
    // webhook 通道没填地址就不发；app 通道允许留空 botId（回落到当前生效机器人）
    if (cfg.channel === 'webhook' && !cfg.webhook) return
    void sendFeishuNotify(taskNotifyText(task)).catch((error) => {
      console.warn('[notify] 飞书通知发送失败：', error instanceof Error ? error.message : error)
    })
  })
}
