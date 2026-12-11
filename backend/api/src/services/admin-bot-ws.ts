import {
  subscribeBot,
  unsubscribeBot,
  refreshBotConnections,
  botStateOf,
} from './bot-hub.js'
import type { BotStateSnapshot } from './bot-hub.js'
import { runtime } from '../platform-config.js'
import { listBotContacts } from './bot-contacts.js'
import type { BotContact } from './bot-contacts.js'

/** 连接由 bot-hub 统一持有：同一 App 只建一条，客户端配置成同一个机器人时共用 */
const SUB_ID = 'admin-bot'

/** 上一次打印过的订阅状态：用于给 60s 定时同步的日志去重 */
let lastLoggedLine = ''

export const adminBotStatus = {
  connected: false,
  /** SDK 连接生命周期：idle / connecting / connected / reconnecting / failed */
  state: 'idle' as 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed',
  appId: '',
  lastError: '',
  lastEventAt: '',
  /** 当前这轮重连已尝试次数（来自 SDK） */
  attempts: 0,
  /** 客户端配了同一个机器人应用 → 共用这条连接 */
  shared: false,
}

/** 成员落库与查询已统一到 bot-contacts.ts（bot-hub 收到事件时落库，两端读同一张表），
 *  这里只做转发，保持既有调用方（upstream-notify / admin 路由）不用改。 */
export {
  recordBotContact,
  listBotContacts,
  latestBotOpenId,
  clearBotContacts,
  receiveIdAppOwnership,
  isOpenId,
  currentAppId,
} from './bot-contacts.js'
export type { BotContact } from './bot-contacts.js'


/** 消息事件：用户给机器人发消息就记下 open_id（open_id 是「应用内」标识，必须带 appId 存） */
function handleMessage(appId: string) {
  return (data: any): void => {
    adminBotStatus.lastEventAt = new Date().toISOString()
    const body = data?.event || data || {}
    const sender = body?.sender || {}
    const openId = String(sender?.sender_id?.open_id || '')
    // 落库已统一在 bot-hub（收到事件就记，与管理端/客户端是否订阅无关），这里只打日志
    if (openId) {
      console.log(`[admin-bot] 收到消息 open_id=${openId.slice(0, 8)}…（app=${appId.slice(0, 10)}，已由 bot-hub 落库）`)
    }
  }
}

/**
 * 卡片回调兜底。管理端没有业务按钮，这里只记录操作人并回执「未定义」；
 * 因为订阅优先级排在客户端之后，客户端认识的按钮（runId/action）已经在那边处理掉了。
 */
function handleCardAction(appId: string) {
  return (data: any): Record<string, any> => {
    adminBotStatus.lastEventAt = new Date().toISOString()
    // 操作人 open_id 同样由 bot-hub 统一落库，这里不重复写
    const openId = String(data?.operator?.open_id || '')
    if (openId) console.log(`[admin-bot] 卡片操作人 open_id=${openId.slice(0, 8)}…（app=${appId.slice(0, 10)}）`)
    // 与 feishu-ws 同一套回执格式：新版回调要求 i18n.zh_cn 是字符串
    return {
      toast: {
        type: 'info',
        content: '该按钮未定义处理动作',
        i18n: { zh_cn: '该按钮未定义处理动作', en_us: 'No handler for this action' },
      },
    }
  }
}

function applyState(s: BotStateSnapshot): void {
  adminBotStatus.connected = s.connected
  adminBotStatus.state = s.state
  adminBotStatus.attempts = s.attempts
  adminBotStatus.shared = s.shared
  if (s.appId) adminBotStatus.appId = s.appId
  adminBotStatus.lastError = s.lastError
  if (s.lastEventAt) adminBotStatus.lastEventAt = s.lastEventAt
}

/** 用 SDK 连接状态校准页面显示（重连中 / 重试耗尽只能从这里读到） */
function refreshState(): void {
  refreshBotConnections()
}

/**
 * 启动/重建管理端长连接。配置未填时退订，避免清空配置后仍在收事件。
 * @param force 配置刚保存时强制重建，不等指纹比较
 */
export function syncAdminBot(force = false): void {
  const appId = runtime.upstreamFeishuAppId.trim()
  const appSecret = runtime.upstreamFeishuAppSecret.trim()
  if (!appId || !appSecret) {
    unsubscribeBot(SUB_ID)
    adminBotStatus.connected = false
    adminBotStatus.state = 'idle'
    adminBotStatus.appId = ''
    adminBotStatus.lastError = ''
    adminBotStatus.attempts = 0
    adminBotStatus.shared = false
    return
  }
  adminBotStatus.appId = appId
  const snap = subscribeBot({
    id: SUB_ID,
    appId,
    appSecret,
    force,
    priority: 100,
    handlers: {
      onMessage: handleMessage(appId),
      onCardAction: handleCardAction(appId),
    },
    onState: applyState,
  })
  if (snap) {
    applyState(snap)
    // 只在连接状态真的变了才打日志：定时同步每 60s 一次，
    // 每次都打一行「订阅长连接」会让人误以为在反复向飞书发起连接
    const line = `${appId}|${snap.state}|${snap.subscribers.join(' / ')}`
    if (line !== lastLoggedLine) {
      lastLoggedLine = line
      console.log(`[admin-bot] 订阅长连接：${appId}（状态 ${snap.state}，共用者 ${snap.subscribers.join(' / ')}）`)
    }
  }
}

/** 定时同步：页面保存 App ID/Secret 后 60s 内自动建连，无需重启服务 */
export function startAdminBotSync(): NodeJS.Timeout {
  const tick = () => {
    try { syncAdminBot() } catch (error) {
      adminBotStatus.lastError = error instanceof Error ? error.message : '同步失败'
    }
  }
  tick()
  return setInterval(tick, 60_000)
}

/** 页面展示用：连接状态 + 已发现的成员 */
export function getAdminBotSnapshot(): {
  connected: boolean
  state: string
  attempts: number
  appId: string
  lastError: string
  lastEventAt: string
  shared: boolean
  contacts: BotContact[]
} {
  refreshState()
  // 连接状态以 bot-hub 为准（客户端可能也挂在同一条连接上）
  const live = botStateOf(runtime.upstreamFeishuAppId.trim(), runtime.upstreamFeishuAppSecret.trim())
  if (live) applyState(live)
  return {
    connected: adminBotStatus.connected,
    state: adminBotStatus.state,
    attempts: adminBotStatus.attempts,
    appId: adminBotStatus.appId,
    lastError: adminBotStatus.lastError,
    lastEventAt: adminBotStatus.lastEventAt,
    shared: adminBotStatus.shared,
    // 只返回当前应用捕获的：旧机器人的 open_id 对新机器人无效，展示出来只会误导
    contacts: listBotContacts(),
  }
}

/**
 * 长连接诊断：直接请求飞书的「长连接接入点」接口，看平台是否允许这个应用建连。
 * SDK 的报错只有一句 socket/超时，分不清是「平台拒绝」还是「服务器出网被拦」，
 * 这里把飞书返回的 code/msg 原文摊出来，便于对症处理。
 */
export async function diagnoseAdminBot(): Promise<Record<string, any>> {
  const appId = runtime.upstreamFeishuAppId.trim()
  const appSecret = runtime.upstreamFeishuAppSecret.trim()
  refreshState()
  const base = {
    state: adminBotStatus.state,
    connected: adminBotStatus.connected,
    attempts: adminBotStatus.attempts,
    lastError: adminBotStatus.lastError,
  }
  if (!appId || !appSecret) {
    return { ...base, endpointOk: false, endpointMessage: '还没有保存 App ID / App Secret', hint: '先填写并保存应用凭证，再点诊断' }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const res = await fetch('https://open.feishu.cn/callback/ws/endpoint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', locale: 'zh' },
      body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
      signal: controller.signal,
    })
    const text = await res.text()
    let payload: any = {}
    try { payload = JSON.parse(text) } catch { /* 非 JSON 响应，下面按原文返回 */ }
    const code = Number(payload?.code ?? -1)
    const msg = String(payload?.msg || payload?.message || text.slice(0, 200))
    const hasUrl = Boolean(payload?.data?.URL)
    if (code === 0 && hasUrl) {
      return {
        ...base,
        endpointOk: true,
        endpointCode: 0,
        endpointMessage: '飞书已下发长连接接入点（平台侧允许该应用使用长连接）',
        hint: adminBotStatus.connected
          ? '平台与本地连接都正常，可以给机器人发消息试试'
          : '平台允许建连，但本机还没连上：多半是这台服务器访问 wss 被拦（出网代理/防火墙），或刚改完事件订阅还没生效，点「重新连接」再试',
      }
    }
    return {
      ...base,
      endpointOk: false,
      endpointCode: Number.isFinite(code) ? code : undefined,
      endpointMessage: `飞书拒绝下发接入点：code=${Number.isFinite(code) ? code : '?'} ${msg}`,
      hint: '平台直接拒绝说明是应用配置问题：① 事件与回调 → 订阅方式必须是「使用长连接接收事件」；② 已添加事件 im.message.receive_v1；③ 应用需为「企业自建应用」且已启用、发布版本；④ 该 App 不能是商店应用/豆包账号应用',
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return {
      ...base,
      endpointOk: false,
      endpointMessage: `请求飞书接入点失败：${msg}`,
      hint: '本机访问不到 open.feishu.cn（DNS/防火墙/代理），长连接自然建不起来；请确认服务器能访问外网 443',
    }
  } finally {
    clearTimeout(timer)
  }
}
