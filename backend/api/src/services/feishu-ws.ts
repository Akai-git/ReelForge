import { getSetting, setSetting } from '../db.js'
import { decrypt } from '../crypto.js'
import { listTenants, getRawUser, listUsers } from '../control.js'
import { runWithTenant } from '../tenant.js'
import { getEntity } from '../modules/data/index.js'
import { botByAppId, listBots } from './feishu-bots.js'
import { approveFeishuRun, rejectFeishuRun, regenerateFeishuRun, applyPublishChoice, applyProfileChoice } from './automation.js'
import {
  startManualFlow, handleManualAction, resolveSessionTenant,
  parseInboundText, type ManualInput,
} from './automation.js'
import { subscribeBot, unsubscribeBot, refreshBotConnections } from './bot-hub.js'
import type { BotStateSnapshot } from './bot-hub.js'

/** bot-hub 里的订阅标识：同一进程只有一个客户端机器人连接，用固定 id 更新而不是重复订阅 */
const SUB_ID = 'client-bot'

let currentAppId = ''
export const wsStatus = {
  connected: false,
  state: 'idle' as 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed',
  appId: '',
  lastError: '',
  lastEventAt: '',
  /** 与管理端机器人共用同一条连接（App ID 相同）时为 true */
  shared: false,
  /** 最近一次收到的消息/按钮来自谁：页面「自动获取」直接读这里 */
  lastContactOpenId: '',
  lastContactChatId: '',
  lastContactChatType: '',
  lastAction: '',
}

/** 在所有租户库中找 run（feishu_runs 按租户隔离，回调不在 HTTP 上下文里） */
function resolveRun(runId: string): { userId: string } | null {
  for (const tenant of listTenants()) {
    if (tenant.status !== 'active') continue
    if (getRawUser(tenant.user_id)?.status !== 'active') continue
    try {
      runWithTenant(tenant.user_id, () => {
        getEntity('feishu_runs', runId)
      })
      return { userId: tenant.user_id }
    } catch {
      // 不在这个租户，继续找
    }
  }
  return null
}

/** 按钮动作表：value.action → 处理函数，返回给用户看的回执文案（未知动作不会 500） */const CARD_ACTIONS: Record<string, (runId: string, version?: number) => Promise<string>> = {
  approve: async (id, version) => {
    await approveFeishuRun(id, version)
    return '已确认，进入待发布'
  },
  reject: async (id, version) => {
    await rejectFeishuRun(id, version)
    return '已驳回'
  },
  regenerate: async (id, version) => {
    await regenerateFeishuRun(id, version)
    return '已重新排队生成，完成后会再推一张卡片'
  },
}

/**
 * 卡片回调回执。飞书新版回调（card.action.trigger）的格式是
 * `{ toast: { type, content, i18n: { zh_cn, en_us } } }`，i18n 里是字符串而不是对象，
 * 写成 `i18n.zh_cn.content` 会导致客户端不弹提示。
 */
function toast(content: string, type: 'success' | 'error' | 'info' = 'success'): Record<string, any> {
  return { toast: { type, content, i18n: { zh_cn: content, en_us: content } } }
}

/**
 * 卡片回调：按 value.action 分发。
 * 返回空（undefined）表示「这张卡片不是客户端发的」—— 交给订阅优先级更低的管理端兜底回执，
 * 不能直接回「参数无效」，否则管理端的卡片会收到误导性提示。
 */
async function handleCardAction(data: any): Promise<Record<string, any> | void> {
  const value = data?.action?.value || {}
  /** 表单提交（发布平台多选 + 时机）时，飞书把表单值放在 form_value，按钮自身的 value 仍是静态的 */
  const formValue = (data?.action?.form_value || {}) as Record<string, any>
  const runId = String(value.runId || '')
  const action = String(value.action || '')
  if (!action) return

  // 点按钮的人一定就是这个应用的可见用户：顺手记下 open_id，页面「自动获取」也能拿到
  const operatorOpenId = String(data?.operator?.open_id || '')
  if (operatorOpenId) {
    wsStatus.lastContactOpenId = operatorOpenId
    autoFillReceiver(operatorOpenId, '', '')
  }

  // 流程一（飞书手动触发）的卡片动作：按 sessionId 找租户，转给 manual-flow 处理
  const sessionId = String(value.sessionId || '')
  if (sessionId && (
    action === 'login_platform' || action === 'qr_refresh' || action === 'login_done'
    || action === 'flow_abort' || action === 'confirm_start'
    || action === 'resume_continue' || action === 'resume_abort'
  )) {
    const owner = resolveSessionTenant(sessionId)
    if (!owner) return toast('这次任务记录已失效（可能已完成或超时）', 'error')
    wsStatus.lastEventAt = new Date().toISOString()
    wsStatus.lastAction = `${action} · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`
    try {
      const msg = await handleManualAction(sessionId, action, formValue, value)
      return toast(msg)
    } catch (error) {
      return toast(error instanceof Error ? error.message : '操作失败', 'error')
    }
  }

  if (!runId) return
  wsStatus.lastEventAt = new Date().toISOString()
  const rawVersion = value.version
  const version = rawVersion === undefined || rawVersion === null || rawVersion === '' ? undefined : Number(rawVersion)
  wsStatus.lastAction = `${action} · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`

  // 卡片表单：克隆前的人物/音色选择
  if (action === 'profile_form') {
    const owner = resolveRun(runId)
    if (!owner) return toast('任务不存在或已被删除', 'error')
    try {
      await runWithTenant(owner.userId, () => applyProfileChoice(runId, formValue))
      return toast('已选择人物与音色，开始克隆')
    } catch (error) {
      return toast(error instanceof Error ? error.message : '提交失败', 'error')
    }
  }

  // 卡片表单：发布平台（多选）+ 立即/定时
  if (action === 'publish_form') {
    const owner = resolveRun(runId)
    if (!owner) return toast('任务不存在或已被删除', 'error')
    try {
      const updated = await runWithTenant(owner.userId, () => applyPublishChoice(runId, formValue))
      const count = Array.isArray(updated?.targets) ? updated.targets.length : 0
      return toast(updated?.status === 'scheduled'
        ? `已排程：${count} 个平台，${String(updated?.publishAt || '')} 发送`
        : `已提交发布：${count} 个平台`)
    } catch (error) {
      return toast(error instanceof Error ? error.message : '发布失败', 'error')
    }
  }

  const handler = CARD_ACTIONS[action]
  if (!handler) return toast(`未定义的按钮动作：${action}`, 'info')
  const owner = resolveRun(runId)
  if (!owner) return toast('任务不存在或已被删除', 'error')
  try {
    const message = await runWithTenant(owner.userId, () => handler(runId, version))
    return toast(message)
  } catch (error) {
    return toast(error instanceof Error ? error.message : '操作失败', 'error')
  }
}

/** 事件回调里没有 HTTP 上下文，只能按 App ID 反查是哪个租户配的机器人 */
function tenantOfApp(appId: string): string {
  for (const tenant of listTenants()) {
    if (tenant.status !== 'active') continue
    if (getRawUser(tenant.user_id)?.status !== 'active') continue
    try {
      const cfg = runWithTenant(tenant.user_id, () => getSetting('feishu', {})) as Record<string, any>
      if (String(cfg?.appId || '') === appId) return tenant.user_id
    } catch {
      // 读不到配置说明不是这个租户，继续找
    }
  }
  return ''
}

/**
 * 自动写入接收人：用户给机器人发过消息（或点过卡片按钮）就把 open_id 记进租户配置。
 * 只在配置为空时写，用户手填的接收人优先级更高，不会被后续消息覆盖。
 * 群 chat_id 同理，只在群聊消息且未配置时写入。
 */
function autoFillReceiver(openId: string, chatId: string, chatType: string): void {
  if (!openId && !chatId) return
  const appId = currentAppId || wsStatus.appId
  if (!appId) return
  const owner = tenantOfApp(appId)
  if (!owner) return
  try {
    runWithTenant(owner, () => {
      const cfg = (getSetting('feishu', {}) as Record<string, any>) || {}
      const patch: Record<string, any> = {}
      if (openId && !String(cfg.openId || '')) patch.openId = openId
      if (chatType === 'group' && chatId && !String(cfg.chatId || '')) patch.chatId = chatId
      if (Object.keys(patch).length) setSetting('feishu', { ...cfg, ...patch })
    })
  } catch (error) {
    console.warn('[feishu-ws] 自动写入接收人失败', error)
  }
}

/** 收到用户消息：记录发送者 open_id / chat_id，并驱动商品库流程。botId 由订阅闭包按机器人注入 */
function handleMessage(data: any, botIdArg?: string): void {
  wsStatus.lastEventAt = new Date().toISOString()
  const body = data?.event || data || {}
  const sender = body?.sender || {}
  const message = body?.message || {}
  const openId = String(sender?.sender_id?.open_id || '')
  const chatId = String(message?.chat_id || '')
  const chatType = String(message?.chat_type || '')
  const messageId = String(message?.message_id || '')
  const messageType = String(message?.message_type || '')
  if (openId) wsStatus.lastContactOpenId = openId
  if (chatId) {
    wsStatus.lastContactChatId = chatId
    wsStatus.lastContactChatType = chatType
  }
  autoFillReceiver(openId, chatId, chatType)
  console.log(`[feishu-ws] 收到消息 ${messageId}（${messageType}）open_id=${openId.slice(0, 8)}…`)

  // 只响应私聊与群聊里的文本/图片；不处理机器人自己发的消息（sender 是 bot）
  const appId = currentAppId || wsStatus.appId
  if (!appId || !openId || !messageId) return
  if (messageType !== 'text' && messageType !== 'image') return

  // 多机器人路由：按 App ID 命中对应机器人记录，把 botId 带进流程
  const bot = botByAppId(appId)
  const botId = botIdArg || bot?.id || ''
  const botName = bot?.name || ''

  // 群聊必须 @ 本机器人才响应；单聊（p2p）任意字符直接响应
  if (chatType === 'group') {
    const mentions: any[] = Array.isArray(message?.mentions) ? message.mentions : []
    const botOpenId = String(bot?.openId || '')
    const mentioned = botOpenId
      ? mentions.some((m) => String(m?.id?.open_id || '') === botOpenId)
      : mentions.length > 0 // 兜底：openId 尚未回填时，有 @ 即放行
    if (!mentioned) return
  }

  void (async () => {
    try {
      // 新流程只从商品库取货，图片/链接都不再现场采集；消息仅作为触发信号。
      // 文本里的 @ 机器人前缀由 parseInboundText 剥掉；图片消息给一个空关键词占位。
      const parsed = messageType === 'image'
        ? { kind: 'keyword' as const, value: '' }
        : parseInboundText(String(message?.content || ''))
      const input: ManualInput = {
        kind: parsed.kind,
        ...(parsed.kind === 'link' ? { productUrl: parsed.value } : { keyword: parsed.value }),
        openId, chatId, chatType, messageId, appId, botName, botId,
      }
      const owner = resolveSessionTenantByApp(appId)
      if (!owner) return
      await runWithTenant(owner, () => startManualFlow(input))
    } catch (error) {
      console.warn('[feishu-ws] 流程触发失败：', error instanceof Error ? error.message : error)
    }
  })()
}

/** 按 App ID 找租户（与 tenantOfApp 同义，独立命名便于阅读） */
function resolveSessionTenantByApp(appId: string): string {
  return tenantOfApp(appId)
}

function applyState(s: BotStateSnapshot): void {
  wsStatus.connected = s.connected
  wsStatus.state = s.state
  wsStatus.shared = s.shared
  if (s.appId) wsStatus.appId = s.appId
  // 只有明确的错误才覆盖：连接成功后 onState 里 lastError 是空串，不能把之前的提示抹掉又不清
  if (s.lastError) wsStatus.lastError = s.lastError
  else if (s.connected) wsStatus.lastError = ''
}

/**
 * 启动/重建长连接：配置里 appId 或 secret 变化就重建；未配置则退订。
 * force=true 时无条件重连 —— 页面「自动获取 open_id」走这条路：
 * SDK 自己重连失败后 client 对象还在，如果不强制重建就会一直卡在断开状态。
 *
 * 连接由 bot-hub 按 App 唯一持有：客户端如果配的是管理端同一个机器人，
 * 这里不会再建第二条连接抢事件，而是挂到同一条上（wsStatus.shared = true）。
 */
export function syncFeishuWs(force = false): void {
  const cfg = (getSetting('feishu', {}) || {}) as Record<string, any>
  const appId = String(cfg.appId || '')
  const secretEnc = String(cfg.appSecretEnc || '')
  // wsPaused：用户点了「停止机器人」。这是个持久标记 —— 否则 60s 定时同步一跑就把连接重新建起来，
  // 页面显示已停止、飞书里机器人却照旧应答（与「删了机器人还在应答」同一类问题）
  const paused = cfg.wsPaused === true
  if (!appId || !secretEnc || paused) {
    unsubscribeBot(SUB_ID)
    for (const b of listBots()) unsubscribeBot(`bot:${b.id}`)
    currentAppId = ''
    wsStatus.connected = false
    wsStatus.state = 'idle'
    wsStatus.appId = ''
    wsStatus.shared = false
    if (paused) wsStatus.lastError = '机器人已停止，保存配置或切换机器人后恢复'
    return
  }
  let appSecret: string
  try { appSecret = decrypt(secretEnc) } catch {
    for (const b of listBots()) unsubscribeBot(`bot:${b.id}`)
    wsStatus.lastError = 'App Secret 解密失败，请重新保存配置'
    wsStatus.connected = false
    return
  }
  currentAppId = appId
  const snap = subscribeBot({
    id: SUB_ID,
    appId,
    appSecret,
    force,
    // 卡片回调由订阅者统一处理；消息通道下面按机器人逐个订阅，避免同一 App 重复触发
    priority: 10,
    handlers: { onCardAction: handleCardAction },
    onState: applyState,
  })
  if (snap) applyState(snap)

  // 多机器人：为每条启用的链路各挂一个消息订阅，闭包把 botId 注入流程
  for (const bot of listBots()) {
    const subId = `bot:${bot.id}`
    if (!bot.enabled || !bot.setupComplete || !bot.appId || !bot.appSecretEnc) {
      unsubscribeBot(subId)
      continue
    }
    let botSecret = ''
    try { botSecret = decrypt(bot.appSecretEnc) } catch { continue }
    subscribeBot({
      id: subId,
      appId: bot.appId,
      appSecret: botSecret,
      force,
      priority: 10,
      handlers: {
        onMessage: (data) => handleMessage(data, bot.id),
        onCardAction: handleCardAction,
      },
    })
  }
}

/** 定时同步要读租户库里的 setting：优先选真正配了飞书机器人的租户，而不是「第一个可用用户」 */
function feishuOwnerTenant(): string {
  for (const tenant of listTenants()) {
    if (tenant.status !== 'active') continue
    if (getRawUser(tenant.user_id)?.status !== 'active') continue
    try {
      const cfg = runWithTenant(tenant.user_id, () => getSetting('feishu', {})) as Record<string, any>
      if (String(cfg?.appId || '') && String(cfg?.appSecretEnc || '')) return tenant.user_id
    } catch {
      // 读不到就试下一个
    }
  }
  return ''
}

/** 定时同步：配置保存后最多 60s 内生效（无需重启服务） */
export function startFeishuWsSync(): NodeJS.Timeout {
  const tick = () => {
    try {
      // 定时器没有 HTTP 上下文，currentTenant() 会抛错 → 必须显式选一个租户再读 setting
      const owner = feishuOwnerTenant() || listUsers().find((u) => u.status === 'active')?.id || ''
      if (owner) runWithTenant(owner, () => syncFeishuWs())
      else console.warn('[feishu-ws] 暂无可用用户，飞书长连接本次跳过')
    } catch (error) {
      console.warn('[feishu-ws] 定时同步失败：', error instanceof Error ? error.message : error)
    }
    try { refreshBotConnections() } catch { /* 连接状态校准失败不影响长连接 */ }
  }
  tick()
  return setInterval(tick, 60_000)
}

/** 停止飞书 WebSocket 长连接（关闭客户端，不再接受新的自动任务） */
export function stopFeishuWs(): void {
  unsubscribeBot(SUB_ID)
  currentAppId = ''
  wsStatus.connected = false
  wsStatus.state = 'idle'
  wsStatus.shared = false
  console.log('[feishu-ws] 长连接已关闭')
}
