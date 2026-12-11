import * as lark from '@larksuiteoapi/node-sdk'
import { createHash } from 'node:crypto'
import { recordBotContact } from './bot-contacts.js'

export type BotConnState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed'

export interface BotStateSnapshot {
  state: BotConnState
  connected: boolean
  appId: string
  attempts: number
  lastError: string
  lastEventAt: string
  /** 最近一次 SDK 内部报的连接错误（已连上时也留着，能解释刚才为什么抖动） */
  lastWsLog?: string
  /** 这条连接上还挂着别的订阅者（客户端复用了管理端机器人的连接时为 true） */
  shared: boolean
  subscribers: string[]
}

export interface BotHandlers {
  /** 收到 im.message.receive_v1；异常只记日志，不影响其它订阅者 */
  onMessage?: (data: any) => void | Promise<void>
  /** 卡片按钮回调；返回空对象/undefined 表示「我不处理」，交给下一位订阅者 */
  onCardAction?: (data: any) => Record<string, any> | void | Promise<Record<string, any> | void>
}

export interface SubscribeOptions {
  /** 订阅者标识（同一标识重复订阅 = 更新回调，不会重复建连） */
  id: string
  appId: string
  appSecret: string
  handlers: BotHandlers
  onState?: (snapshot: BotStateSnapshot) => void
  /** 卡片回调优先级，数值小的先处理；默认 100 */
  priority?: number
  /** 配置刚保存时强制重建连接（SDK 自愈失败后 client 对象还在，不重建会一直卡住） */
  force?: boolean
}

interface Subscriber {
  id: string
  priority: number
  handlers: BotHandlers
  onState?: (snapshot: BotStateSnapshot) => void
}

interface BotConn {
  key: string
  appId: string
  client: lark.WSClient | null
  state: BotConnState
  attempts: number
  lastError: string
  lastEventAt: string
  /** SDK 内部重连时打的 [ws] 日志：只留最后一条，用于解释「为什么刚才连不上」 */
  lastWsLog?: string
  subs: Map<string, Subscriber>
}

const conns = new Map<string, BotConn>()
/** 订阅者 → 它当前挂在哪条连接上，用于换 App 时先摘掉旧连接 */
const subIndex = new Map<string, string>()

/** App ID + Secret 指纹：Secret 被重置后指纹变化，连接需要重建 */
export function appKeyOf(appId: string, appSecret: string): string {
  const id = String(appId || '').trim()
  const secret = String(appSecret || '').trim()
  if (!id || !secret) return ''
  return `${id}:${createHash('sha1').update(secret).digest('hex').slice(0, 8)}`
}

function snapshot(conn: BotConn): BotStateSnapshot {
  return {
    state: conn.state,
    connected: conn.state === 'connected',
    appId: conn.appId,
    attempts: conn.attempts,
    lastError: conn.lastError,
    lastEventAt: conn.lastEventAt,
    lastWsLog: conn.lastWsLog || '',
    shared: conn.subs.size > 1,
    subscribers: [...conn.subs.keys()],
  }
}

function notify(conn: BotConn): void {
  const snap = snapshot(conn)
  for (const sub of conn.subs.values()) {
    try {
      sub.onState?.(snap)
    } catch (error) {
      console.warn('[bot-hub] 状态回调异常', sub.id, error)
    }
  }
}

/**
 * 用 SDK 自己的连接状态校准：onReady 只在首次握手成功时触发，
 * 断线重连（reconnecting）和重试耗尽（failed）只能通过 getConnectionStatus 读到。
 */
export function refreshBotConnections(): void {
  for (const conn of conns.values()) {
    const s = (conn.client as any)?.getConnectionStatus?.()
    if (!s || typeof s.state !== 'string') continue
    const next = s.state as BotConnState
    const attempts = Number(s.reconnectAttempts || 0)
    if (next === conn.state && attempts === conn.attempts) continue
    conn.state = next
    conn.attempts = attempts
    if (next === 'connected') conn.lastError = ''
    if (next === 'failed' && !conn.lastError) {
      conn.lastError = '长连接已终止（自动重连次数用尽），点「重新连接」立即重试'
    }
    notify(conn)
  }
}

/**
 * 消息事件里的发送者落库（open_id / chat_id）。
 * 显式传 conn.appId：open_id 是「应用内」标识，同一用户换一个机器人就是另一个 open_id，
 * 存错归属下次会被当成别的机器人的人，推送必然失败。
 */
function rememberSender(conn: BotConn, data: any): void {
  const body = data?.event || data || {}
  const sender = body?.sender || {}
  const message = body?.message || {}
  const openId = String(sender?.sender_id?.open_id || '')
  if (!openId) return
  recordBotContact({
    openId,
    chatId: String(message?.chat_id || ''),
    chatType: String(message?.chat_type || ''),
    source: 'message',
    appId: conn.appId,
  })
}

function buildDispatcher(conn: BotConn): lark.EventDispatcher {
  const dispatcher = new lark.EventDispatcher({})
  dispatcher.register({
    'im.message.receive_v1': async (data: any) => {
      conn.lastEventAt = new Date().toISOString()
      // 落库在这里做，而不是各订阅者的 handler 里：管理端和客户端可能只有一个订阅者
      // （甚至都没有 —— 只建了连接），但 open_id 只有一份，必须「收到就记」。
      // 以前只有管理端 handler 记录，客户端自己收消息时不落库，页面就读不到候选。
      rememberSender(conn, data)
      for (const sub of conn.subs.values()) {
        try {
          await sub.handlers.onMessage?.(data)
        } catch (error) {
          console.warn('[bot-hub] 消息事件处理失败', sub.id, error)
        }
      }
      return {}
    },
    'card.action.trigger': async (data: any) => {
      conn.lastEventAt = new Date().toISOString()
      // 点按钮的人同样是一个真实接收人：记下来，「自动获取 open_id」多一条可用来源
      const operatorOpenId = String(data?.operator?.open_id || '')
      if (operatorOpenId) {
        recordBotContact({
          openId: operatorOpenId,
          chatId: String(data?.context?.open_chat_id || ''),
          source: 'card',
          appId: conn.appId,
        })
      }
      const subs = [...conn.subs.values()].sort((a, b) => a.priority - b.priority)
      for (const sub of subs) {
        if (!sub.handlers.onCardAction) continue
        try {
          const res = await sub.handlers.onCardAction(data)
          // 空响应 = 不认识这个动作，交给下一优先级（管理端兜底会回「未定义」）
          if (res && typeof res === 'object' && Object.keys(res).length) return res
        } catch (error) {
          console.warn('[bot-hub] 卡片回调处理失败', sub.id, error)
        }
      }
      return {}
    },
  })
  return dispatcher
}

/** 排查长连接时可以置 FEISHU_WS_DEBUG=1 让 SDK 的 [ws] 原始日志重新打出来 */
const WS_DEBUG = process.env.FEISHU_WS_DEBUG === '1'

/** 把 getaddrinfo/ETIMEDOUT 这类底层报错翻成人能看懂的一句话 */
function wsErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error || '')
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)) return 'DNS 解析失败（网络或容器 DNS 还没就绪），稍后自动重试'
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED/i.test(raw)) return '网络连不上 open.feishu.cn（超时/被重置），稍后自动重试'
  if (/10003|app_id|app secret/i.test(raw)) return `应用凭证无效：${raw}`
  return raw || '长连接失败（原因未知）'
}

/**
 * 给 SDK 用的 logger：只吞掉 [ws] 连接类日志（连接抖动时会刷屏），其余照常输出。
 * 顺带把最后一条记在 conn.lastWsLog 上，重连成功后能说清「刚才为什么没连上」。
 */
function sdkLogger(conn: BotConn) {
  const pass = (orig: (...args: any[]) => void) => (...args: any[]) => {
    const first = args[0]
    const isWs = first === '[ws]' || (typeof first === 'string' && first.startsWith('[ws]'))
    if (!isWs) {
      orig(...args)
      return
    }
    conn.lastWsLog = args.slice(1).map((v) => (v instanceof Error ? v.message : String(v))).join(' ')
    if (WS_DEBUG) orig(...args)
  }
  return { error: pass(console.error), warn: pass(console.warn), info: pass(console.info), debug: pass(console.debug), trace: pass(console.trace) }
}

/** key → 退避重试定时器（每个 App 连接一个） */
const retryTimers = new Map<string, NodeJS.Timeout>()

function clearRetry(conn: BotConn): void {
  const timer = retryTimers.get(conn.key)
  if (!timer) return
  clearTimeout(timer)
  retryTimers.delete(conn.key)
}

/**
 * SDK 自愈放弃后的兜底重试：15s → 30s → 60s → 120s → 300s 封顶。
 * 启动瞬间的 DNS 抖动、容器网络刚起来都会撞到这里，没必要让人手工点「重新连接」。
 */
function scheduleRetry(conn: BotConn, appSecret: string): void {
  if (retryTimers.has(conn.key) || conn.subs.size === 0) return
  conn.attempts += 1
  const delay = Math.min(300_000, 15_000 * 2 ** Math.min(4, conn.attempts - 1))
  const reason = conn.lastWsLog || conn.lastError || '原因未知'
  console.warn(`[bot-hub] ${conn.appId} ${Math.round(delay / 1000)}s 后自动重试（第 ${conn.attempts} 次）：${reason}`)
  const timer = setTimeout(() => {
    retryTimers.delete(conn.key)
    if (conn.state === 'connected' || conn.subs.size === 0) return
    // 重连必须换一个新的 client：SDK 终止后旧对象的内部状态可能已经卡死
    closeConnection(conn)
    openConnection(conn, appSecret)
  }, delay)
  timer.unref?.()
  retryTimers.set(conn.key, timer)
}

function openConnection(conn: BotConn, appSecret: string): void {
  clearRetry(conn)
  // 上一次连接的错误原因：重连成功后要能说清「刚才为什么没连上」
  const prevWsLog = conn.lastWsLog || ''
  conn.state = 'connecting'
  conn.attempts = 0
  conn.lastError = ''
  conn.lastWsLog = ''
  const dispatcher = buildDispatcher(conn)
  try {
    conn.client = new lark.WSClient({
      appId: conn.appId,
      appSecret,
      autoReconnect: true,
      loggerLevel: lark.LoggerLevel.error,
      // 用自定义 logger 而不是改 console：SDK 内部走的是 console.log（默认 logger），
      // 以前包 console.error 的写法根本拦不住，日志里就会漏出 [ws] 刷屏。
      logger: sdkLogger(conn),
      onReady: () => {
        const recovered = conn.state !== 'connecting' || conn.attempts > 0 || !!conn.lastWsLog || !!prevWsLog
        const reason = conn.lastWsLog || prevWsLog
        conn.state = 'connected'
        conn.attempts = 0
        clearRetry(conn)
        if (conn.lastError) conn.lastError = ''
        notify(conn)
        const tail = recovered && reason ? `（重连成功，首次失败原因：${reason}）` : ''
        conn.lastWsLog = ''
        console.log(`[bot-hub] 长连接已建立：${conn.appId}（订阅者：${[...conn.subs.keys()].join(' / ')}）${tail}`)
      },
      onError: (err: Error) => {
        conn.state = 'failed'
        conn.lastError = wsErrorText(err)
        notify(conn)
        console.warn('[bot-hub] 长连接错误：', conn.lastError)
        // SDK 自愈放弃后不再自己重试：这里按退避补上，否则一次 DNS 抖动就要等人工点「重新连接」
        scheduleRetry(conn, appSecret)
      },
      onReconnecting: () => {
        conn.state = 'reconnecting'
        notify(conn)
      },
      onReconnected: () => {
        conn.state = 'connected'
        conn.attempts = 0
        conn.lastError = ''
        notify(conn)
      },
    })
    void conn.client.start({ eventDispatcher: dispatcher })
      .catch((error: unknown) => {
        conn.state = 'failed'
        conn.lastError = wsErrorText(error)
        notify(conn)
        console.warn('[bot-hub] 长连接启动失败：', conn.lastError)
        scheduleRetry(conn, appSecret)
      })
  } catch (error) {
    conn.state = 'failed'
    conn.lastError = error instanceof Error ? error.message : '初始化失败'
    console.warn('[bot-hub] 初始化失败：', conn.lastError)
  }
  notify(conn)
}

function closeConnection(conn: BotConn): void {
  // 先撤掉待重试的定时器：已退订/已换 App 的连接不能被旧定时器复活
  clearRetry(conn)
  if (conn.client) {
    try { conn.client.close({}) } catch { /* 忽略关闭异常 */ }
    conn.client = null
  }
  conn.state = 'idle'
  conn.attempts = 0
  notify(conn)
}

/**
 * 订阅某个 App 的事件：连接不存在就建，已存在就挂上去（**不会再抢事件**）。
 * 凭证为空时等同于退订，调用方据此把状态置为未连接。
 */
export function subscribeBot(options: SubscribeOptions): BotStateSnapshot | null {
  const appId = String(options.appId || '').trim()
  const appSecret = String(options.appSecret || '').trim()
  const key = appKeyOf(appId, appSecret)
  const prevKey = subIndex.get(options.id)
  if (!key) {
    unsubscribeBot(options.id)
    return null
  }
  // 同一个订阅者换了机器人：先摘掉旧连接上的订阅，旧连接没别人了会被关掉
  if (prevKey && prevKey !== key) unsubscribeBot(options.id)

  let conn = conns.get(key)
  if (!conn) {
    conn = {
      key,
      appId,
      client: null,
      state: 'idle',
      attempts: 0,
      lastError: '',
      lastEventAt: '',
      subs: new Map(),
    }
    conns.set(key, conn)
  }
  conn.subs.set(options.id, {
    id: options.id,
    priority: options.priority ?? 100,
    handlers: options.handlers,
    onState: options.onState,
  })
  subIndex.set(options.id, key)

  if (!conn.client) openConnection(conn, appSecret)
  else if (options.force && conn.state !== 'connected') {
    // 只在「没连上 / 卡在重连」时才真的重建：连接健康时强拆会连带影响共用它的另一侧
    //（客户端点「自动获取」会把管理端的连接一起打断，没必要）
    closeConnection(conn)
    openConnection(conn, appSecret)
  } else {
    // 已经连着：把当前状态立刻回给新订阅者，不必等下一次状态变化
    notify(conn)
  }
  return snapshot(conn)
}

/** 退订；最后一个订阅者退出时关闭连接 */
export function unsubscribeBot(id: string): void {
  const key = subIndex.get(id)
  if (!key) return
  subIndex.delete(id)
  const conn = conns.get(key)
  if (!conn) return
  conn.subs.delete(id)
  if (conn.subs.size) {
    notify(conn)
    return
  }
  closeConnection(conn)
  conns.delete(key)
}

/** 查询某条连接的状态（没有则返回 null），供页面展示用 */
export function botStateOf(appId: string, appSecret: string): BotStateSnapshot | null {
  const key = appKeyOf(appId, appSecret)
  const conn = key ? conns.get(key) : undefined
  return conn ? snapshot(conn) : null
}
