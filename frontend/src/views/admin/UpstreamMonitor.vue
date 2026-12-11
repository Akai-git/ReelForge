<script setup lang="ts">
/** 管理端：已集成开源项目的上游更新监控（GitHub 默认分支新 commit） */
import { computed, h, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { adminApi, videoApi, type UpstreamSnapshot, type AdminBotSnapshot, type ReaVideoHealth, type CrawlHealth } from '@/utils/api'
import { checkFeishuAppId } from '@/constants/feishu'
import { copyText } from '@/utils/clipboard'
import PageHeader from '@/components/common/PageHeader.vue'

const loading = ref(false)
const checking = ref(false)
const acknowledging = ref('')
const filter = ref<'all' | 'update' | 'error'>('all')
/**
 * rea-video 运行时就绪状态。
 * 上游监控只回答「上游有没有新版」，回答不了「这台机器现在能不能跑」——
 * 缺 .venv 或缺 ffmpeg 时两者结论完全相反，所以单独探测一次，显示在它的卡片里。
 */
const reaHealth = ref<ReaVideoHealth | null>(null)

/**
 * 采集内核搜索就绪：榜单采集已下线，「搜爆款」只剩 OpenMediaCrawl 这一条通道，
 * 而一个平台都没登录时搜索会直接返回空。上游监控只答「有没有新版」，
 * 答不了「现在能不能搜到东西」，所以单独探测一次，显示在它的卡片里。
 */
const crawlHealth = ref<CrawlHealth | null>(null)
const crawlLogged = computed(() => (crawlHealth.value?.platforms || []).filter((p) => p.logged_in))

async function loadCrawlHealth(): Promise<void> {
  try {
    crawlHealth.value = await adminApi.crawlHealth()
  } catch {
    crawlHealth.value = null
  }
}
const snapshot = ref<UpstreamSnapshot>({ projects: [], unmonitored: [], events: [], summary: { total: 0, updates: 0, errors: 0, pendingEvents: 0, lastCheckedAt: '', githubTokenConfigured: false, checkIntervalMinutes: 360, autoEnabled: true, nextCheckAt: '', feishuPushEnabled: false, feishuMode: 'app', feishuAppIdConfigured: false, feishuAppSecretConfigured: false, feishuAppConfigured: false, feishuWebhookConfigured: false, feishuMsgType: 'interactive', githubTokenMasked: '', feishuAppId: '', feishuAppSecretMasked: '', feishuReceiveId: '', feishuReceiveType: 'chat_id', feishuWebhookMasked: '', feishuSignSecretMasked: '', feishuReceiveAppId: '', feishuReceiveStale: false } })
const tokenInput = ref('')
const savingToken = ref(false)
const savingSchedule = ref(false)
/* 自动采集开关：关掉后后端定时任务不再向上游发请求（已采集的数据保留） */
const savingAuto = ref(false)
const autoEnabled = computed(() => snapshot.value.summary.autoEnabled !== false)

async function toggleAuto(next: string | number | boolean): Promise<void> {
  const on = !!next
  savingAuto.value = true
  try {
    await adminApi.updatePlatformConfig({ upstreamEnabled: on })
    await load()
    ElMessage.success(on ? '已开启自动采集' : '已关闭自动采集，定时任务不会再请求上游')
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '切换失败')
  } finally {
    savingAuto.value = false
  }
}

function formatTime(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString('zh-CN', { hour12: false })
}
const intervalMinutes = ref(360)
const feishuPush = ref(false)
const pushMode = ref<'app' | 'webhook'>('app')
const appIdInput = ref('')
const appSecretInput = ref('')
/* App Secret 聚焦时才明文，失焦显示「前 4 位 + ••••••••」，避免整框全是点看不出填没填 */
const appSecretFocused = ref(false)
const appSecretDisplay = computed({
  get: () => {
    const v = appSecretInput.value
    if (!v) return ''
    if (appSecretFocused.value || isMasked(v)) return v
    return `${v.slice(0, 4)}${'•'.repeat(Math.min(Math.max(v.length - 4, 4), 24))}`
  },
  set: (v: string) => { appSecretInput.value = v },
})
const receiveIdInput = ref('')
const receiveType = ref<'chat_id' | 'open_id' | 'user_id'>('chat_id')
const msgType = ref<'interactive' | 'text'>('interactive')
const webhookInput = ref('')
const signSecretInput = ref('')
const testingPush = ref(false)
const diagnosing = ref(false)
/* 管理端应用机器人长连接：用于「自动获取 open_id」（用户给机器人发消息即被记录） */
const botStatus = ref<AdminBotSnapshot>({ connected: false, state: 'idle', attempts: 0, appId: '', lastError: '', lastEventAt: '', shared: false, contacts: [] })
const resolvingId = ref(false)
const reconnecting = ref(false)
const diagnosingWs = ref(false)
/* 权限明细默认折叠：只需要复制 JSON 去飞书批量导入，不用逐条读 */
const permsOpen = ref(false)
let statusTimer: number | null = null

/** 连接状态的中文文案：把 connecting/reconnecting 也显示出来，避免「明明在连却写未连接」 */
const botStateText = computed(() => {
  const s = botStatus.value.state
  // 客户端配了同一个应用时，两边共用一条连接：写明白，出问题才知道是同一处配置
  const shared = botStatus.value.shared ? '（与客户端共用）' : ''
  if (botStatus.value.connected || s === 'connected') return `已连接${shared}`
  if (s === 'connecting') return `连接中${botStatus.value.attempts ? `（已重试 ${botStatus.value.attempts} 次）` : ''}`
  if (s === 'reconnecting') return `重连中${botStatus.value.attempts ? `（第 ${botStatus.value.attempts} 次）` : ''}`
  if (s === 'failed') return '已断开'
  return '未连接'
})

/** 管理端推送所需权限：只列实际用到的，粘到「批量导入」即可 */
const ADMIN_SCOPES = [
  { id: 'im:message:send_as_bot', label: '以应用身份发消息', why: '推送更新卡片，必需' },
  { id: 'im:message.p2p_msg:readonly', label: '获取用户发给机器人的单聊消息', why: '自动获取 open_id，必需（配合长连接事件）' },
  { id: 'contact:user.id:readonly', label: '通过手机号获取用户 ID', why: '填手机号时换成 open_id，可选' },
  { id: 'im:chat:readonly', label: '获取群组信息', why: '接收人留空时自动找群，可选' },
]
const ADMIN_SCOPE_JSON = JSON.stringify({ scopes: { tenant: ADMIN_SCOPES.map((s) => s.id) } }, null, 2)
/** 飞书群自定义机器人 Webhook 固定前缀（后端 webhookUrl() 用的是同一条规则） */
const WEBHOOK_PATTERN = /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\//
const intervalOptions = [
  { value: 5, label: '每 5 分钟' },
  { value: 15, label: '每 15 分钟' },
  { value: 30, label: '每 30 分钟' },
  { value: 60, label: '每 1 小时' },
  { value: 180, label: '每 3 小时' },
  { value: 360, label: '每 6 小时' },
  { value: 720, label: '每 12 小时' },
  { value: 1440, label: '每 24 小时' },
]

const visibleProjects = computed(() => {
  if (filter.value === 'update') return snapshot.value.projects.filter((p) => p.hasUpdate)
  if (filter.value === 'error') return snapshot.value.projects.filter((p) => p.status === 'error')
  return snapshot.value.projects
})

function formatDate(value: string): string {
  if (!value) return '—'
  const ts = Date.parse(value)
  if (!Number.isFinite(ts)) return value
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

function statusLabel(status: string): string {
  return { ok: '已同步', update: '有更新', error: '检测失败', unknown: '未检测' }[status] || status
}

function formatInterval(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '每 6 小时'
  if (minutes < 60) return `每 ${minutes} 分钟`
  return minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`
}

async function load(): Promise<void> {
  loading.value = true
  try {
    snapshot.value = await adminApi.getUpstream()
    const s = snapshot.value.summary
    intervalMinutes.value = s.checkIntervalMinutes || 360
    feishuPush.value = s.feishuPushEnabled || false
    pushMode.value = s.feishuMode || 'app'
    msgType.value = s.feishuMsgType || 'interactive'
    // 回显已保存的配置：App ID 明文，其余密钥只显示「前几位 + ****」，避免误以为没填
    tokenInput.value = s.githubTokenMasked || ''
    appIdInput.value = s.feishuAppId || ''
    appSecretInput.value = s.feishuAppSecretMasked || ''
    receiveIdInput.value = s.feishuReceiveId || ''
    // 形态优先：ou_ 前缀直接反映到类型，避免保存后类型显示回「群聊」
    const rid = receiveIdInput.value
    receiveType.value = rid.startsWith('ou_')
      ? 'open_id'
      : ((s.feishuReceiveType as 'chat_id' | 'open_id' | 'user_id') || 'chat_id')
    webhookInput.value = s.feishuWebhookMasked || ''
    signSecretInput.value = s.feishuSignSecretMasked || ''
    // 顺带刷新长连接状态，页面能直接看到「自动获取 open_id」是否可用
    void refreshBotStatus()
  } finally {
    loading.value = false
  }
}

/** 掩码值（含 ****）只用于回显，绝不能被当成新配置提交 */
function isMasked(value: string): boolean {
  return value.includes('****')
}

/**
 * 输入框的 type：
 * Element Plus 的 show-password 会**覆盖** :type —— 只要 show-password 为真，
 * 输入框恒为 password（除非用户点了眼睛）。所以「回显掩码」时不能挂 show-password，
 * 否则 ghp_xxx**** 会整串变成圆点，看不出存的是哪个 Token。
 * 掩码用 text 明文显示（只是前缀+****，不含真实密钥），用户真填新值时才用 password。
 */
function secretInputType(value: string): 'text' | 'password' {
  return isMasked(value) ? 'text' : 'password'
}

/** 是否挂 show-password：只有正在输入真值时才需要眼睛图标 */
function secretShowPassword(value: string): boolean {
  return !isMasked(value) && value.length > 0
}

/** 聚焦到掩码输入框时全选，用户直接输入即可覆盖，不会把 **** 拼进密钥 */
function onSecretFocus(event: FocusEvent): void {
  appSecretFocused.value = true
  // 切明文后全选，直接粘贴就覆盖，不会把 •••• 拼进密钥
  const el = event.target as HTMLInputElement | null
  requestAnimationFrame(() => el?.select?.())
}

function onSecretBlur(): void {
  appSecretFocused.value = false
}

function selectMaskedValue(event: FocusEvent): void {
  const el = event.target as HTMLInputElement | null
  if (el && typeof el.select === 'function' && isMasked(el.value)) el.select()
}

/** 输入框里有待保存的真值（掩码不算，掩码只是回显） */
function hasPendingInput(value: string): boolean {
  const v = value.trim()
  return Boolean(v) && !isMasked(v)
}

/**
 * 配置状态三态：
 *   on      = 后端已存好，可以推送
 *   pending = 只填在输入框里、还没保存（以前这里返回 false，导致「填了还提示未填写」，
 *             保存按钮被自己的校验拦住，永远存不进去）
 *   off     = 没填
 */
function feishuConfigState(): 'on' | 'pending' | 'off' {
  const s = snapshot.value.summary
  if (pushMode.value === 'app') {
    if (s.feishuAppConfigured) return 'on'
    const hasId = s.feishuAppIdConfigured || hasPendingInput(appIdInput.value)
    const hasSecret = s.feishuAppSecretConfigured || hasPendingInput(appSecretInput.value)
    return hasId && hasSecret ? 'pending' : 'off'
  }
  if (s.feishuWebhookConfigured) return 'on'
  return hasPendingInput(webhookInput.value) ? 'pending' : 'off'
}

/** 填了（含未保存）就算配置可用，用于放行保存与提示 */
function currentFeishuConfigured(): boolean {
  return feishuConfigState() !== 'off'
}

async function saveSchedule(): Promise<void> {
  if (feishuPush.value && pushMode.value === 'app') {
    // 接收 ID 可留空（自动发现），但 App ID/Secret 必须有；分开提示，避免「明明填了还报没填」
    const hasId = snapshot.value.summary.feishuAppIdConfigured || !!appIdInput.value.trim()
    const hasSecret = snapshot.value.summary.feishuAppSecretConfigured || !!appSecretInput.value.trim()
    if (!hasId) {
      ElMessage.warning('请填写飞书应用的 App ID（cli_ 开头）')
      return
    }
    if (!hasSecret) {
      ElMessage.warning('请填写飞书应用的 App Secret')
      return
    }
    // App ID 固定以 cli_ 开头且总长 20（cli_ + 16 位）；多粘一个字符不报格式错，
    // 但换 token 会得到「10003 invalid param」，用户只会看到「未填接收人…」这种鬼话，先拦一次
    const appIdNow = appIdInput.value.trim()
    if (appIdNow && !isMasked(appIdNow)) {
      const idError = checkFeishuAppId(appIdNow)
      if (idError) {
        ElMessage.warning(idError)
        return
      }
    }
    if (receiveIdInput.value.includes('@')) {
      ElMessage.warning('不再用邮箱接收：请填 open_id（ou_ 开头）或手机号，点「自动获取 open_id」最省事')
      return
    }
  }
  if (pushMode.value === 'webhook') {
    if (feishuPush.value && !currentFeishuConfigured()) {
      ElMessage.warning('开启推送前请先填写机器人 Webhook 地址')
      return
    }
    const typed = webhookInput.value.trim()
    // 前端先拦一次格式：填成文档链接/半截地址时，后端只会报「未配置 Webhook」，很难看出是格式问题
    if (typed && !isMasked(typed) && !WEBHOOK_PATTERN.test(typed)) {
      ElMessage.warning('Webhook 地址格式不对：应形如 https://open.feishu.cn/open-apis/bot/v2/hook/xxxxxxxx（飞书群 → 设置 → 群机器人 → 添加自定义机器人，复制完整地址）')
      return
    }
  }
  savingSchedule.value = true
  try {
    const values: Record<string, unknown> = {
      upstreamCheckMinutes: Number(intervalMinutes.value),
      upstreamFeishuPush: feishuPush.value,
      upstreamFeishuMode: pushMode.value,
      upstreamFeishuMsgType: msgType.value,
    }
    if (pushMode.value === 'app') {
      // 只有输入了新值才写，避免把密钥占位符（****）当成真值存回去
      if (appIdInput.value.trim()) values.upstreamFeishuAppId = appIdInput.value.trim()
      if (appSecretInput.value.trim() && !isMasked(appSecretInput.value)) values.upstreamFeishuAppSecret = appSecretInput.value.trim()
      // 接收群是普通字段（回显的就是真值）：清空输入框表示改回「自动发现第一个群」。
      // 非 secret 字段不走 __CLEAR__ 哨兵，直接提交空串即可
      if (receiveIdInput.value.trim()) values.upstreamFeishuReceiveId = receiveIdInput.value.trim()
      else if (snapshot.value.summary.feishuReceiveId) values.upstreamFeishuReceiveId = ''
      // 按形态落库接收类型：直接粘贴 ou_ 时不必再手动改下拉
      const rid = receiveIdInput.value.trim()
      values.upstreamFeishuReceiveType = rid.startsWith('ou_') ? 'open_id' : receiveType.value
    } else {
      if (webhookInput.value.trim() && !isMasked(webhookInput.value)) values.upstreamFeishuWebhook = webhookInput.value.trim()
      if (signSecretInput.value.trim() && !isMasked(signSecretInput.value)) values.upstreamFeishuSignSecret = signSecretInput.value.trim()
    }
    const effect = await adminApi.updatePlatformConfig(values)
    await load()
    // 换机器人后旧 open_id 已被作废：明确告诉用户去重新获取，别让它带着旧值继续用
    if (effect?.receiveIdCleared) {
      ElMessage.warning('已更换机器人 App ID，原 open_id 属于旧机器人已自动清空。请给新机器人发一条消息后点「自动获取 open_id」，再点一次「保存配置」')
      return
    }
    ElMessage.success('定时与推送设置已保存，立即生效')
  } finally {
    savingSchedule.value = false
  }
}

/** 连接自检：把「凭证 / 租户令牌 / 群列表」三步结果摊开，区分 21001 到底是 Secret 错、租户被限还是缺权限 */
async function diagnose(): Promise<void> {
  diagnosing.value = true
  try {
    const result = await adminApi.diagnoseUpstreamFeishu()
    const rows = result.steps.map((step) => h('div', { style: 'margin:6px 0; line-height:1.7' }, [
      h('span', { style: `color:${step.ok ? 'var(--el-color-success)' : 'var(--el-color-danger)'}; font-weight:500` }, step.ok ? '通过 ' : '失败 '),
      h('span', { style: 'font-weight:600' }, step.name),
      h('div', { style: 'color:var(--el-text-color-regular); white-space:pre-line; margin-left:20px' }, step.detail),
    ]))
    void ElMessageBox.alert(
      h('div', { style: 'max-height:60vh; overflow:auto' }, [
        ...rows,
        h('div', { style: 'margin-top:12px; padding-top:10px; border-top:1px solid var(--el-border-color-lighter); font-weight:600; line-height:1.7' }, result.verdict),
      ]),
      result.ok ? '连接自检：全部通过' : '连接自检：发现问题',
      { type: result.ok ? 'success' : 'warning', confirmButtonText: '知道了' },
    )
  } catch (error) {
    showFeishuError('连接自检失败', error)
  } finally {
    diagnosing.value = false
  }
}

async function clearWebhook(): Promise<void> {
  const isApp = pushMode.value === 'app'
  try {
    await ElMessageBox.confirm(
      isApp ? '确认清除飞书应用机器人的 App ID / App Secret / 接收 ID？清除后将无法推送更新。' : '确认清除飞书群机器人 Webhook 和签名密钥？清除后将无法推送更新。',
      '清除飞书机器人配置', { type: 'warning' },
    )
  } catch {
    return
  }
  savingSchedule.value = true
  try {
    const values: Record<string, unknown> = { upstreamFeishuPush: false }
    if (isApp) {
      values.upstreamFeishuAppId = '__CLEAR__'
      values.upstreamFeishuAppSecret = '__CLEAR__'
      values.upstreamFeishuReceiveId = '__CLEAR__'
    } else {
      values.upstreamFeishuWebhook = '__CLEAR__'
      values.upstreamFeishuSignSecret = '__CLEAR__'
    }
    await adminApi.updatePlatformConfig(values)
    await load()
    ElMessage.success('飞书机器人配置已清除')
  } finally {
    savingSchedule.value = false
  }
}

/** 飞书的排查提示是多行的，用弹窗完整展示；toast 只显示一行会被截断 */
function showFeishuError(title: string, error: unknown): void {
  const e = error as { response?: { data?: { message?: string } }; message?: string }
  const text = String(e?.response?.data?.message || e?.message || '未知错误')
  void ElMessageBox.alert(
    h('div', { style: 'white-space: pre-line; line-height: 1.8; max-height: 60vh; overflow: auto' }, text),
    title,
    { type: 'error', confirmButtonText: '知道了' },
  )
}

/** 刷新长连接状态：只读接口，不重建连接 */
async function refreshBotStatus(): Promise<void> {
  if (pushMode.value !== 'app') return
  try {
    botStatus.value = await adminApi.getUpstreamFeishuContacts()
  } catch (error) {
    // 接口 404 / 500 时不能静默停在「未连接」——否则完全看不出是后端没更新
    const e = error as { response?: { status?: number; data?: { message?: string } }; message?: string }
    const status = e?.response?.status
    botStatus.value = {
      ...botStatus.value,
      connected: false,
      state: 'failed',
      lastError: `读取长连接状态失败${status ? `（HTTP ${status}）` : ''}：${e?.response?.data?.message || e?.message || '未知错误'}。若刚升级代码，请重新构建并重启后端（长连接接口是新增的）。`,
    }
  }
}

/** 重建长连接：握手是异步的，重建后轮询几次状态，避免刚点完就显示「未连接」 */
async function reconnectBot(): Promise<void> {
  reconnecting.value = true
  try {
    botStatus.value = await adminApi.syncUpstreamFeishuWs()
    for (let i = 0; i < 5 && !botStatus.value.connected; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1200))
      botStatus.value = await adminApi.getUpstreamFeishuContacts()
    }
    if (botStatus.value.connected) {
      ElMessage.success('长连接已连接')
    } else {
      ElMessage.warning(`仍未连接（${botStateText.value}）：${botStatus.value.lastError || '可以点「长连接诊断」看飞书是否允许建连'}`)
    }
  } catch (error) {
    showFeishuError('重建长连接失败', error)
  } finally {
    reconnecting.value = false
  }
}

/** 长连接诊断：飞书是否给这个应用下发接入点 + 本地连接状态 */
async function diagnoseWs(): Promise<void> {
  diagnosingWs.value = true
  try {
    const r = await adminApi.diagnoseUpstreamFeishuWs()
    const lines = [
      `本机连接状态：${r.state || 'unknown'}${r.connected ? '（已连接）' : ''}${r.attempts ? `，已重试 ${r.attempts} 次` : ''}`,
      `本机错误：${r.lastError || '无'}`,
      `飞书接入点：${r.endpointOk ? '可达' : '不可达'}，${r.endpointMessage}`,
      '',
      `处理建议：${r.hint}`,
    ]
    void ElMessageBox.alert(
      h('div', { style: 'white-space: pre-line; line-height: 1.8; max-height: 60vh; overflow: auto' }, lines.join('\n')),
      '长连接诊断',
      { type: r.connected ? 'success' : 'warning', confirmButtonText: '知道了' },
    )
  } catch (error) {
    showFeishuError('长连接诊断失败', error)
  } finally {
    diagnosingWs.value = false
  }
}

/**
 * 自动获取 open_id：先重建长连接，再读已捕获的成员。
 * 一条都没捕获到时：输入框里是手机号就调通讯录接口换 open_id，否则给出可执行提示。
 */
async function autoGetOpenId(): Promise<void> {
  // 没有应用凭证时不可能建长连接，先拦一次，避免弹出「长连接未建立」的无效提示
  const hasId = snapshot.value.summary.feishuAppIdConfigured || !!appIdInput.value.trim()
  const hasSecret = snapshot.value.summary.feishuAppSecretConfigured || !!appSecretInput.value.trim()
  if (!hasId || !hasSecret) {
    ElMessage.warning('请先填写 App ID 与 App Secret 并点「保存配置」，再自动获取 open_id')
    return
  }
  resolvingId.value = true
  try {
    // 先读现有状态：连接正常时不要重建（重建会打断正在收事件的长连接）
    botStatus.value = await adminApi.getUpstreamFeishuContacts()
    if (!botStatus.value.connected && (botStatus.value.state === 'idle' || botStatus.value.state === 'failed')) {
      botStatus.value = await adminApi.syncUpstreamFeishuWs()
    }
    // 只取当前机器人捕获的成员：open_id 是「应用内」标识，旧机器人的 open_id 对新机器人无效
    const candidates = botStatus.value.contacts.filter((c) => c.openId && c.openId.startsWith('ou_'))
    const first = candidates[0]
    if (first) {
      receiveIdInput.value = first.openId
      receiveType.value = 'open_id'
      ElMessage.success(`已获取 open_id：${first.openId.slice(0, 12)}…，记得点「保存配置」`)
      return
    }
    const typed = receiveIdInput.value.trim()
    if (/^\+?\d{6,15}$/.test(typed)) {
      const res = await adminApi.resolveUpstreamFeishu(typed)
      receiveIdInput.value = res.openId
      receiveType.value = 'open_id'
      ElMessage.success('已把手机号解析成 open_id，记得点「保存配置」')
      return
    }
    // 当前机器人还没捕获到任何成员：给出换机器人后最容易踩的坑说明
    const text = botStatus.value.connected
      ? '长连接已连接，但当前机器人还没有收到你发的消息。\n\n① 打开飞书，搜索这个应用机器人（应用名，注意别选成旧机器人）；② 给它随便发一句「你好」；③ 5 秒后回到本页再点一次「自动获取 open_id」。\n\n若你刚换了机器人（新的 App ID / Secret），请确认在飞书里发消息的是新机器人——旧机器人的 open_id 在新机器人上无效。'
      : botStatus.value.state === 'connecting' || botStatus.value.state === 'reconnecting'
        ? `长连接还在${botStateText.value}：飞书握手成功后，给它发一句「你好」再点本按钮即可。\n\n若 10 秒后仍是这个状态，点「长连接诊断」——它会显示飞书是否允许这个应用建连（订阅方式、事件、应用发布状态）。\n也可以把上面「接收人」直接填成你的 open_id（ou_ 开头），不依赖长连接。`
        : `长连接未建立（${botStateText.value}）：${botStatus.value.lastError || '请在开放平台「事件与回调 → 事件配置」把订阅方式改成「使用长连接接收事件」，并添加事件 im.message.receive_v1'}\n\n改完点「重新连接」；也可以直接在接收人里填 open_id，或填手机号（需开通 contact:user.id:readonly）。`
    void ElMessageBox.alert(
      h('div', { style: 'white-space: pre-line; line-height: 1.8' }, text),
      '自动获取 open_id',
      { type: 'info', confirmButtonText: '知道了' },
    )
  } catch (error) {
    showFeishuError('自动获取 open_id 失败', error)
  } finally {
    resolvingId.value = false
  }
}

/** 一键复制权限 JSON：开放平台「权限管理 → 批量导入/导出权限」可直接粘贴 */
async function copyScopes(): Promise<void> {
  if (await copyText(ADMIN_SCOPE_JSON)) {
    ElMessage.success('权限 JSON 已复制，去「权限管理 → 批量导入/导出权限」粘贴')
    return
  }
  // 两条路都失败时，弹窗里给可编辑的 textarea 并自动全选，Ctrl+C 即可
  void ElMessageBox.alert(
    h('div', {}, [
      h('p', { style: 'margin: 0 0 8px; font-size: 12px; color: var(--el-text-color-secondary)' },
        '浏览器不允许本页直接写剪贴板（http 页面限制）。下面内容已自动全选，按 Ctrl+C（macOS 为 ⌘+C）复制即可。'),
      h('textarea', {
        value: ADMIN_SCOPE_JSON,
        readonly: true,
        rows: 9,
        spellcheck: false,
        style: 'width: 100%; box-sizing: border-box; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.6; padding: 8px; border-radius: 6px; border: 1px solid var(--el-border-color); background: var(--el-fill-color-light); color: var(--el-text-color-primary); resize: vertical',
        onVnodeMounted: (vnode: any) => {
          const el = vnode.el as HTMLTextAreaElement | null
          if (!el) return
          el.focus()
          el.select()
        },
      }),
    ]),
    '已自动全选，按 Ctrl+C 复制',
    { confirmButtonText: '关闭' },
  )
}

async function testPush(): Promise<void> {
  testingPush.value = true
  try {
    await adminApi.testUpstreamPush()
    ElMessage.success('测试卡片已发送，请查看飞书')
  } catch (error) {
    showFeishuError('推送失败', error)
  } finally {
    testingPush.value = false
  }
}

async function check(): Promise<void> {
  checking.value = true
  try {
    const result = await adminApi.checkUpstream()
    snapshot.value = result
    ElMessage.success(result.summary.updates > 0
      ? `检查完成，发现 ${result.summary.updates} 个项目有更新`
      : '检查完成，暂无新更新')
  } finally {
    checking.value = false
  }
}

async function acknowledge(id: string, name: string): Promise<void> {
  try {
    await ElMessageBox.confirm(`确认已处理 ${name} 的更新？确认后会把当前上游版本记为新基线。`, '标记已同步', { type: 'warning' })
  } catch {
    return
  }
  acknowledging.value = id
  try {
    snapshot.value = await adminApi.acknowledgeUpstream(id)
    ElMessage.success('已标记为同步')
  } finally {
    acknowledging.value = ''
  }
}

async function saveToken(): Promise<void> {
  const value = tokenInput.value.trim()
  if (!value) {
    ElMessage.warning('请先粘贴 GitHub Token')
    return
  }
  if (isMasked(value)) {
    ElMessage.info('当前显示的是已保存 Token 的掩码（前几位 + ****），不需要重复保存；要更换请全选后粘贴新 Token')
    return
  }
  // GitHub API 只认 Personal Access Token，不认浏览器 Cookie。
  // Cookie 通常是分号/空格分隔的键值对（含 =），PAT 则是 ghp_/github_pat_ 开头且不含这些字符。
  const looksLikeCookie = /[;\s]/.test(value) || /(?:^|;)\s*[\w-]+=/.test(value)
  const hasKnownPrefix = /^(ghp_|github_pat_|gho_|ghu_|ghs_|ghr_)/.test(value) || /^[a-f0-9]{40}$/.test(value)
  if (looksLikeCookie || !hasKnownPrefix) {
    try {
      await ElMessageBox.confirm(
        hasKnownPrefix
          ? '这看起来是浏览器 Cookie,不是 GitHub Personal Access Token。GitHub API 只接受 Token（ghp_ 或 github_pat_ 开头）,Cookie 会导致「无效或已过期」。仍要保存吗？'
          : 'Token 通常以 ghp_ 或 github_pat_ 开头。如果不是 GitHub Personal Access Token（例如浏览器 Cookie）,API 会返回「无效或已过期」。仍要保存吗？',
        '请确认 Token 格式',
        { type: 'warning', confirmButtonText: '仍要保存', cancelButtonText: '返回修改' },
      )
    } catch {
      return
    }
  }
  savingToken.value = true
  try {
    await adminApi.updatePlatformConfig({ GITHUB_TOKEN: value })
    tokenInput.value = ''
    await load()
    ElMessage.success('GitHub Token 已保存，立即生效')
  } finally {
    savingToken.value = false
  }
}

async function clearToken(): Promise<void> {
  try {
    await ElMessageBox.confirm('确认清除 GitHub Token？清除后会恢复匿名 60 次/小时额度。', '清除 GitHub Token', { type: 'warning' })
  } catch {
    return
  }
  savingToken.value = true
  try {
    await adminApi.updatePlatformConfig({ GITHUB_TOKEN: '__CLEAR__' })
    await load()
    ElMessage.success('已清除 GitHub Token')
  } finally {
    savingToken.value = false
  }
}

/** 探测 rea-video 是否真的能跑；失败静默，卡片里显示「未知」，不影响上游监控本身 */
async function loadReaHealth(): Promise<void> {
  try {
    const data = await videoApi.reaVideoHealth() as unknown as ReaVideoHealth
    reaHealth.value = data
  } catch {
    reaHealth.value = null
  }
}

/**
 * 15 秒一次的状态对齐只在页面可见时跑：
 * 浏览器会把后台标签页的定时器降频，留着一个"看起来在轮询"的定时器没意义，
 * 回来时立刻对齐一次即可。
 */
function startStatusTimer() {
  if (statusTimer) return
  statusTimer = window.setInterval(() => { void refreshBotStatus() }, 15_000)
}

function stopStatusTimer() {
  if (!statusTimer) return
  window.clearInterval(statusTimer)
  statusTimer = null
}

function onVisibilityChange() {
  if (document.visibilityState === 'visible') {
    void refreshBotStatus()
    startStatusTimer()
  } else {
    stopStatusTimer()
  }
}

onMounted(() => {
  void load()
  void loadReaHealth()
  void loadCrawlHealth()
  // 长连接是异步建立的（握手 + 自动重连），页面开着时定时对齐真实状态，
  // 避免「后台已连上、页面还写着未连接」
  startStatusTimer()
  document.addEventListener('visibilitychange', onVisibilityChange)
})

onBeforeUnmount(() => {
  stopStatusTimer()
  document.removeEventListener('visibilitychange', onVisibilityChange)
})
</script>

<template>
  <div class="upstream-monitor">
    <PageHeader
      title="开源项目更新"
      subtitle="监控已集成开源项目的上游仓库；有新提交会提示，点「标记已同步」后以当前版本为基线。"
      :badge="snapshot.summary.updates > 0 ? `${snapshot.summary.updates} 项待同步` : undefined"
      :badge-tone="snapshot.summary.updates > 0 ? 'warn' : 'ok'"
    >
      <template #actions>
        <el-button :loading="loading" @click="load">重新加载</el-button>
        <el-button type="primary" :loading="checking" @click="check">立即检查</el-button>
      </template>
    </PageHeader>

    <el-alert
      class="tip"
      type="info"
      :closable="false"
      show-icon
      title="监控口径"
      description="首次只建基线，之后对比上游默认分支最新提交。"
    />

    <div class="token-card">
      <div class="token-info">
        <div class="token-title">
          GitHub Token
          <span class="token-status" :class="snapshot.summary.githubTokenConfigured ? 'on' : 'off'">
            {{ snapshot.summary.githubTokenConfigured ? '已配置' : '未配置' }}
          </span>
        </div>
        <div class="token-desc">用于提升 GitHub API 额度；需 PAT（ghp_/github_pat_ 开头），不能填 Cookie。</div>
      </div>
      <div class="token-actions">
        <el-input
          v-model="tokenInput"
          :type="secretInputType(tokenInput)"
          :show-password="secretShowPassword(tokenInput)"
          placeholder="粘贴 Token，保存后立即生效"
          @focus="selectMaskedValue"
          @keyup.enter="saveToken"
        />
        <el-button type="primary" :loading="savingToken" @click="saveToken">保存 Token</el-button>
        <el-button v-if="snapshot.summary.githubTokenConfigured" :loading="savingToken" @click="clearToken">清除</el-button>
      </div>
    </div>

    <div class="token-card schedule-card">
      <div class="token-info">
        <div class="token-title">
          定时检查
          <span class="token-status" :class="autoEnabled ? 'on' : 'off'">
            {{ autoEnabled ? '自动采集中' : '已关闭' }}
          </span>
        </div>
        <div class="token-desc">
          <template v-if="autoEnabled">
            {{ formatInterval(snapshot.summary.checkIntervalMinutes) }}检查一次上游默认分支；改动立即生效。
          </template>
          <template v-else>
            自动采集已关闭：不再请求上游，已采集数据保留。
          </template>
          <span v-if="autoEnabled && snapshot.summary.nextCheckAt" class="schedule-next">
            下次检查：{{ formatTime(snapshot.summary.nextCheckAt) }}
          </span>
        </div>
      </div>
      <div class="token-actions schedule-actions">
        <el-switch
          :model-value="autoEnabled"
          inline-prompt
          active-text="开"
          inactive-text="关"
          :loading="savingAuto"
          @change="toggleAuto"
        />
        <el-select v-model="intervalMinutes" placeholder="检查间隔" size="default" :disabled="!autoEnabled">
          <el-option v-for="opt in intervalOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
        </el-select>
        <el-button type="primary" :loading="savingSchedule" :disabled="!autoEnabled" @click="saveSchedule">
          保存间隔
        </el-button>
      </div>
    </div>

    <div class="token-card webhook-card">
      <div class="token-info">
        <div class="token-title">
          飞书机器人推送
          <span class="token-status" :class="feishuConfigState()">
            {{ feishuConfigState() === 'on' ? '已配置' : feishuConfigState() === 'pending' ? '待保存' : '未配置' }}
          </span>
          <span v-if="feishuPush" class="token-status on">推送已开</span>
        </div>
        <div class="token-desc">
          管理端独立配置。
          <template v-if="pushMode === 'app'">
            自建应用需启用机器人、导入权限 JSON、添加
            <code>im.message.receive_v1</code> 长连接事件并发布版本；接收人填 open_id 或手机号。
          </template>
          <template v-else>
            群机器人 → 自定义机器人 → 复制 Webhook 地址；开启签名校验时填密钥。
          </template>
        </div>
      </div>
      <div class="webhook-actions">
        <el-radio-group v-model="pushMode" size="small" class="push-mode">
          <el-radio-button value="app">开放平台应用机器人</el-radio-button>
          <el-radio-button value="webhook">群自定义机器人 Webhook</el-radio-button>
        </el-radio-group>
        <template v-if="pushMode === 'app'">
          <div class="webhook-grid">
            <el-input v-model="appIdInput" placeholder="App ID（cli_ 开头）" @focus="selectMaskedValue" />
            <el-input
              v-model="appSecretDisplay"
              type="text"
              placeholder="App Secret（已保存时显示前 4 位 + ••••）"
              @focus="onSecretFocus"
              @blur="onSecretBlur"
            />
            <el-input v-model="receiveIdInput" placeholder="接收人 open_id（ou_ 开头）或手机号" />
            <el-select v-model="msgType" placeholder="消息类型">
              <el-option value="interactive" label="消息卡片（带按钮）" />
              <el-option value="text" label="纯文本" />
            </el-select>
          </div>
          <div class="receive-actions">
            <el-button size="small" :loading="resolvingId" @click="autoGetOpenId">自动获取 open_id</el-button>
            <el-button size="small" :loading="reconnecting" @click="reconnectBot">重新连接</el-button>
            <el-button size="small" :loading="diagnosingWs" @click="diagnoseWs">长连接诊断</el-button>
            <el-button size="small" link type="primary" :loading="diagnosing" @click="diagnose">连接自检</el-button>
            <span class="bot-status" :class="botStatus.connected ? 'on' : 'off'">
              长连接{{ botStateText }}
            </span>
          </div>
          <div class="receive-tip">
            <div v-if="snapshot.summary.feishuReceiveStale" class="bot-error">
              当前 open_id 属于旧机器人，请给新机器人发消息后重新获取。
            </div>
            <div v-if="botStatus.contacts.length">
              已捕获 open_id：<code v-for="c in botStatus.contacts.slice(0, 3)" :key="c.openId" class="contact-id">{{ c.openId }}</code>
            </div>
            <div v-else>
              给机器人发一句话，再点「自动获取 open_id」。
            </div>
            <div v-if="!botStatus.connected && botStatus.lastError" class="bot-error">{{ botStatus.lastError }}</div>
            <div v-if="botStatus.connected">
              最近收到事件：{{ botStatus.lastEventAt ? formatDate(botStatus.lastEventAt) : '还没收到过' }}
              <template v-if="!botStatus.lastEventAt">
                ——一直收不到事件，请检查
                <code>im.message.receive_v1</code> 与消息读取权限是否已添加并发布。
              </template>
            </div>
            <div>接收人留空时优先用已捕获的 open_id，其次用机器人所在群。</div>
          </div>
        </template>
        <template v-else>
          <div class="webhook-grid">
            <el-input v-model="webhookInput" :type="secretInputType(webhookInput)" :show-password="secretShowPassword(webhookInput)" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/...（已保存时显示掩码）" @focus="selectMaskedValue" />
            <el-input v-model="signSecretInput" :type="secretInputType(signSecretInput)" :show-password="secretShowPassword(signSecretInput)" placeholder="签名密钥（可选，已保存时显示掩码）" @focus="selectMaskedValue" />
          </div>
          <div v-if="hasPendingInput(webhookInput)" class="receive-tip">
            已填写 {{ webhookInput.trim().length }} 个字符（未保存）；保存后会显示掩码。
          </div>
        </template>
        <div class="webhook-buttons">
          <el-switch v-model="feishuPush" active-text="启用推送" />
          <el-button type="primary" :loading="savingSchedule" @click="saveSchedule">保存配置</el-button>
          <el-button
            :loading="testingPush"
            :disabled="feishuConfigState() !== 'on'"
            :title="feishuConfigState() === 'on' ? '' : '先点「保存配置」再测试：测试用的是已保存的配置'"
            @click="testPush"
          >测试推送</el-button>
          <el-button v-if="feishuConfigState() === 'on'" :loading="savingSchedule" @click="clearWebhook">清除</el-button>
        </div>
      </div>
    </div>

    <div v-if="pushMode === 'app'" class="token-card perm-card">
      <div class="token-info">
        <div class="token-title">
          所需权限（一键复制）
          <button class="perm-toggle" @click="permsOpen = !permsOpen">{{ permsOpen ? '收起明细' : '明细' }}</button>
        </div>
        <div class="token-desc">
          开放平台「权限管理 → <strong>批量导入/导出权限</strong>」粘贴 JSON → 下一步 → 申请开通 → 发布版本后生效。
        </div>
        <div v-show="permsOpen" class="perm-list">
          <div v-for="s in ADMIN_SCOPES" :key="s.id" class="perm-row">
            <code class="perm-code">{{ s.id }}</code>
            <span class="perm-label">{{ s.label }}</span>
            <span class="perm-why">{{ s.why }}</span>
          </div>
        </div>
        <div v-show="permsOpen" class="token-desc">
          事件订阅另加：<code>im.message.receive_v1</code>（接收消息 → 自动获取 open_id）、<code>card.action.trigger</code>（卡片按钮回传）。
        </div>
      </div>
      <div class="perm-actions">
        <el-button type="primary" @click="copyScopes">一键复制权限 JSON</el-button>
      </div>
    </div>

    <div class="stats">
      <div class="stat-card">
        <div class="stat-label">监控项目</div>
        <div class="stat-value">{{ snapshot.summary.total }}</div>
      </div>
      <div class="stat-card" :class="{ warn: snapshot.summary.updates > 0 }">
        <div class="stat-label">有更新</div>
        <div class="stat-value">{{ snapshot.summary.updates }}</div>
      </div>
      <div class="stat-card" :class="{ danger: snapshot.summary.errors > 0 }">
        <div class="stat-label">检测失败</div>
        <div class="stat-value">{{ snapshot.summary.errors }}</div>
      </div>
      <div class="stat-card wide">
        <div class="stat-label">最近检查</div>
        <div class="stat-time">{{ formatDate(snapshot.summary.lastCheckedAt) }}</div>
      </div>
    </div>

    <div v-loading="loading" class="section">
      <div class="section-head">
        <h2>项目清单</h2>
        <el-radio-group v-model="filter" size="small">
          <el-radio-button value="all">全部 {{ snapshot.projects.length }}</el-radio-button>
          <el-radio-button value="update">有更新 {{ snapshot.summary.updates }}</el-radio-button>
          <el-radio-button value="error">检测失败 {{ snapshot.summary.errors }}</el-radio-button>
        </el-radio-group>
      </div>

      <div v-if="visibleProjects.length === 0 && !loading" class="empty">
        当前筛选下没有项目
      </div>

      <div class="project-grid">
        <div
          v-for="project in visibleProjects"
          :key="project.id"
          class="project-card"
          :class="project.status"
        >
          <div class="project-head">
            <div class="project-name">
              <a :href="project.repoUrl" target="_blank" rel="noopener noreferrer">{{ project.name }}</a>
              <span class="category">{{ project.category }}</span>
            </div>
            <span class="status" :class="project.status">{{ statusLabel(project.status) }}</span>
          </div>
          <div class="project-meta">
            <span>{{ project.repo }}</span>
            <span class="dot">·</span>
            <span>{{ project.license }}</span>
          </div>
          <div v-if="project.purpose" class="project-purpose">{{ project.purpose }}</div>
          <div class="versions">
            <div class="version-row">
              <span class="version-label">本地基线</span>
              <span class="version-value">{{ project.baselineSha || '未建立' }}</span>
              <span class="version-date">{{ formatDate(project.baselineDate) }}</span>
            </div>
            <div class="version-row">
              <span class="version-label">上游最新</span>
              <a v-if="project.commitUrl" class="version-value link" :href="project.commitUrl" target="_blank" rel="noopener noreferrer">{{ project.latestSha }}</a>
              <span v-else class="version-value">未检测</span>
              <span class="version-date">{{ formatDate(project.latestDate) }}</span>
            </div>
          </div>
          <div v-if="project.id === 'rea-video'" class="runtime-row">
            <span class="version-label">运行时就绪</span>
            <span v-if="!reaHealth" class="runtime-unknown">未探测</span>
            <span v-else-if="reaHealth.available" class="runtime-ok">
              已就绪{{ reaHealth.vlm ? '（视觉模型已配置）' : '（未配视觉模型，拿不到每镜画面描述）' }}
            </span>
            <span v-else class="runtime-bad" :title="reaHealth.hint">{{ reaHealth.message }}</span>
          </div>
          <div
            v-if="project.id === 'openmediacrawl'"
            class="runtime-row clickable"
            title="点一下重新探测（登录完平台后刷新看结果）"
            @click="loadCrawlHealth()"
          >
            <span class="version-label">搜索就绪</span>
            <span v-if="!crawlHealth" class="runtime-unknown">未探测</span>
            <span v-else-if="!crawlHealth.available" class="runtime-bad" :title="crawlHealth.hint">
              {{ crawlHealth.message }}
            </span>
            <span v-else-if="crawlLogged.length" class="runtime-ok">
              已登录 {{ crawlLogged.map((p) => p.label).join(' / ') }}，可搜爆款
            </span>
            <span
              v-else
              class="runtime-bad"
              title="关键词搜索依赖平台登录态，一个都没登录时平台会直接返回空"
            >内核已就绪，但没有平台登录（搜爆款会返回空）→ 到「设置 → 账号登录」登录一次</span>
          </div>
          <div v-if="project.note" class="project-note">{{ project.note }}</div>
          <div v-if="project.latestMessage" class="commit-message">{{ project.latestMessage }}</div>
          <div v-if="project.lastError" class="error-message">{{ project.lastError }}</div>
          <div class="project-foot">
            <span class="local-path">{{ project.localPath }}</span>
            <el-button
              v-if="project.hasUpdate"
              size="small"
              type="primary"
              plain
              :loading="acknowledging === project.id"
              @click="acknowledge(project.id, project.name)"
            >标记已同步</el-button>
          </div>
        </div>
      </div>

      <div v-if="snapshot.unmonitored.length" class="unmonitored">
        <div class="unmonitored-head">
          未纳入监控（{{ snapshot.unmonitored.length }}）：已集成但拉不到上游仓库，不会收到更新提醒，改动需自行跟进
        </div>
        <div v-for="item in snapshot.unmonitored" :key="item.name" class="unmonitored-row">
          <span class="unmonitored-name">{{ item.name }}</span>
          <span class="unmonitored-purpose">{{ item.purpose }}</span>
          <span class="unmonitored-reason">{{ item.reason }}</span>
        </div>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <h2>更新记录</h2>
        <span class="section-note">最近 60 条</span>
      </div>
      <div v-if="snapshot.events.length === 0" class="empty">暂无更新记录</div>
      <div v-for="event in snapshot.events" :key="event.id" class="event-row">
        <div class="event-main">
          <span class="event-project">{{ event.projectName }}</span>
          <a :href="event.url" target="_blank" rel="noopener noreferrer" class="event-sha">{{ event.sha }}</a>
          <span class="event-message">{{ event.message }}</span>
        </div>
        <div class="event-foot">
          <span>{{ formatDate(event.date) }}</span>
          <span class="event-ack" :class="{ done: event.acknowledged }">{{ event.acknowledged ? '已同步' : '待同步' }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.upstream-monitor {
  padding: 24px;
}
.tip {
  margin-bottom: 18px;
  border-radius: 12px;
}
.token-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  margin-bottom: 18px;
  padding: 14px 18px;
  border: 1px solid var(--app-border);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.03);
  flex-wrap: wrap;
}
.token-title {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 14px;
  font-weight: 600;
  color: var(--app-text-primary);
}
.token-status {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 6px;
  &.on { color: #2f9e6f; background: rgba(47, 158, 111, 0.14); }
  &.off { color: #e08b1b; background: rgba(224, 139, 27, 0.14); }
  /* 已填写但还没保存：和「未配置」区分开，避免误以为没填进去 */
  &.pending { color: #3f7fd6; background: rgba(63, 127, 214, 0.14); }
}
.token-desc {
  margin-top: 6px;
  font-size: 11px;
  color: var(--app-text-secondary);
  line-height: 1.6;
  a { color: var(--app-primary); text-decoration: none; &:hover { text-decoration: underline; } }
  strong { color: #e05252; font-weight: 600; }
}
.token-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 340px;
  flex: 1;
  :deep(.el-input) { max-width: 420px; }
}
.schedule-card { border-color: rgba(47, 158, 111, 0.22); }
.webhook-card { border-color: var(--app-border); align-items: flex-start; }
.schedule-actions {
  :deep(.el-select) { width: 140px; }
  :deep(.el-switch) { white-space: nowrap; }
}
.webhook-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 380px;
  flex: 1;
}
.push-mode { align-self: flex-start; }
.webhook-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.receive-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  :deep(.el-select) { flex: 1 1 120px; }
}
.bot-status {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  &.on { color: var(--el-color-success); background: rgba(52, 168, 83, 0.12); }
  &.off { color: var(--el-text-color-secondary); background: var(--el-fill-color); }
}
.receive-tip {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  font-size: 12px;
  line-height: 1.7;

  .contact-id {
    margin-right: 6px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
  }
  .bot-error {
    color: var(--el-color-warning);
    word-break: break-all;
  }
}
.perm-card {
  align-items: flex-start;
}
/* 权限明细折叠开关：只留「一键复制 JSON」，明细按需展开 */
.perm-toggle {
  padding: 1px 6px;
  font-size: 10px;
  font-weight: 400;
  color: var(--app-text-secondary);
  background: transparent;
  border: 1px solid var(--app-border);
  border-radius: 5px;
  cursor: pointer;

  &:hover { color: var(--app-text-primary); }
}
.perm-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 10px;
}
.perm-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12px;
}
.perm-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--el-fill-color);
}
.perm-label { color: var(--el-text-color-primary); }
.perm-why { color: var(--el-text-color-secondary); font-size: 11px; }
.perm-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.webhook-buttons {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  :deep(.el-switch) { white-space: nowrap; margin-right: 4px; }
}
.stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  margin-bottom: 22px;
}
.stat-card {
  border: 1px solid var(--app-border);
  border-radius: 12px;
  padding: 14px 18px;
  background: rgba(255, 255, 255, 0.03);
  &.wide { grid-column: span 1; }
  &.warn { border-color: rgba(245, 158, 11, 0.5); }
  &.danger { border-color: rgba(239, 68, 68, 0.5); }
}
.stat-label {
  font-size: 12px;
  color: var(--app-text-secondary);
}
.stat-value {
  margin-top: 6px;
  font-size: 26px;
  font-weight: 600;
  color: var(--app-text-primary);
}
.stat-time {
  margin-top: 8px;
  font-size: 13px;
  color: var(--app-text-primary);
}
.section {
  margin-bottom: 26px;
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
  h2 {
    margin: 0;
    font-size: 16px;
    color: var(--app-text-primary);
  }
}
.section-note {
  font-size: 12px;
  color: var(--app-text-secondary);
}
.project-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
  gap: 14px;
}
.project-card {
  border: 1px solid var(--app-border);
  border-radius: 12px;
  padding: 16px;
  background: rgba(255, 255, 255, 0.03);
  &.update { border-color: rgba(245, 158, 11, 0.5); }
  &.error { border-color: rgba(239, 68, 68, 0.45); }
}
.project-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.project-name {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  a {
    font-size: 14px;
    font-weight: 600;
    color: var(--app-text-primary);
    text-decoration: none;
    &:hover { color: var(--app-primary); }
  }
}
.category {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(79, 140, 255, 0.14);
  color: var(--app-primary);
}
.status {
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 6px;
  white-space: nowrap;
  color: var(--app-text-secondary);
  background: rgba(255, 255, 255, 0.06);
  &.ok { color: #2f9e6f; background: rgba(47, 158, 111, 0.14); }
  &.update { color: #e08b1b; background: rgba(224, 139, 27, 0.14); }
  &.error { color: #e05252; background: rgba(224, 82, 82, 0.14); }
}
.project-meta {
  margin-top: 8px;
  font-size: 11px;
  color: var(--app-text-secondary);
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.project-purpose {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--app-text-primary);
  opacity: 0.82;
}
.versions {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.version-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.version-label {
  width: 58px;
  color: var(--app-text-secondary);
}
.version-value {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--app-text-primary);
  &.link { color: var(--app-primary); text-decoration: none; }
}
.version-date {
  margin-left: auto;
  font-size: 11px;
  color: var(--app-text-secondary);
}
.project-note {
  margin-top: 10px;
  font-size: 11px;
  line-height: 1.5;
  color: #e08b1b;
}
/* 运行时状态：上游版本与本地能否跑是两件事，单独一行避免混淆 */
.runtime-row.clickable {
  cursor: pointer;
}
.runtime-row.clickable:hover .version-label {
  color: var(--el-color-primary);
}
.runtime-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.5;
}
.runtime-ok { color: var(--el-color-success); }
.runtime-bad { color: var(--el-color-danger); }
.runtime-unknown { color: var(--el-text-color-secondary); }
.commit-message {
  margin-top: 10px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--app-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.error-message {
  margin-top: 10px;
  font-size: 11px;
  line-height: 1.5;
  color: #e05252;
}
.project-foot {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--app-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.local-path {
  font-size: 11px;
  color: var(--app-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.empty {
  padding: 22px;
  text-align: center;
  font-size: 12px;
  color: var(--app-text-secondary);
  border: 1px dashed var(--app-border);
  border-radius: 12px;
  margin-bottom: 12px;
}
/* 未纳入监控：只列清单与用途，不给版本区，避免被误读成「检测失败」 */
.unmonitored {
  margin-top: 14px;
  padding: 12px 16px;
  border: 1px dashed var(--app-border);
  border-radius: 12px;
}
.unmonitored-head {
  font-size: 12px;
  color: var(--app-text-secondary);
  margin-bottom: 8px;
}
.unmonitored-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  padding: 5px 0;
  font-size: 12px;
  line-height: 1.5;
}
.unmonitored-name {
  font-weight: 600;
  color: var(--app-text-primary);
  min-width: 140px;
}
.unmonitored-purpose { color: var(--app-text-primary); opacity: 0.82; }
.unmonitored-reason { margin-left: auto; font-size: 11px; color: var(--app-text-secondary); }
.event-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--app-border);
}
.event-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  font-size: 12px;
}
.event-project {
  font-weight: 600;
  color: var(--app-text-primary);
  white-space: nowrap;
}
.event-sha {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--app-primary);
  text-decoration: none;
}
.event-message {
  color: var(--app-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.event-foot {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 11px;
  color: var(--app-text-secondary);
  white-space: nowrap;
}
.event-ack {
  color: #e08b1b;
  &.done { color: #2f9e6f; }
}
@media (max-width: 900px) {
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
