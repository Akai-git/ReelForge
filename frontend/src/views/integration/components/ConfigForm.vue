<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { Document, Warning, CopyDocument } from '@element-plus/icons-vue'
import {
  FEISHU_SCOPE_JSON,
  FEISHU_SCOPE_GROUPS,
  FEISHU_TENANT_SCOPES,
  FEISHU_EVENTS,
  checkFeishuAppId,
  VIDEO_RATIO_OPTIONS,
  platformsForRatio,
} from '@/constants/feishu'
import { FEISHU_PLATFORM_NAMES } from '@/constants/feishu'
import { feishuApi, type FeishuCredScope } from '@/utils/api'
import { copyWithFeedback } from '@/utils/clipboard'
import SelfTestSteps from './SelfTestSteps.vue'
import ModelSelect from '@/components/common/ModelSelect.vue'
import type { FeishuBotConfig } from '@/types'

/**
 * 画幅候选统一取 constants/feishu 的 VIDEO_RATIO_OPTIONS（与 BotDetail / RunBoard 同源），
 * 不再在页面里另写一份 —— 以前两份副本，平台下线后只改一处，另一处就成了「五个发布平台」的过期文案。
 * 说明文案也由平台矩阵派生，写清「这个画幅能发哪几个平台」。
 */
const RATIO_OPTIONS = VIDEO_RATIO_OPTIONS
/** 当前画幅能直发的平台（用来拼提示语，避免硬编码平台数量） */
const ratioPlatformsText = (ratio: string): string =>
  platformsForRatio(ratio).map((p) => FEISHU_PLATFORM_NAMES[p]).join(' / ')

const props = defineProps<{
  config: FeishuBotConfig
  testing: boolean
  /** 嵌在弹窗里时用：去掉卡片外壳和标题（弹窗自己已经有标题），避免一层套一层 */
  embedded?: boolean
  /** 外层（机器人配置弹窗）自带保存条时隐藏这里的按钮，避免两个保存按钮 */
  hideActions?: boolean
  /** 正在编辑的机器人：辅助操作按它自己的凭证取，不读全局配置 */
  botId?: string
  /** 当前生效机器人的 App ID：一致时才允许用长连接实时等待 open_id */
  activeAppId?: string
}>()

const emit = defineEmits<{
  (e: 'save', payload: FeishuBotConfig): void
  (e: 'save-config', payload: Partial<FeishuBotConfig>): void
  (e: 'test', payload: FeishuBotConfig): void
  (e: 'test-connection'): void
  (e: 'open-settings'): void
}>()

/* 表单草稿：配置由服务端保管，浏览器只持有编辑中的副本 */
const configDraft = ref<FeishuBotConfig>({ ...props.config })

/* 保存前校验：应用凭证为必填，缺失时高亮字段并提示 */
const configErrors = ref<{ appId?: string; appSecret?: string }>({})

function validateConfig(): boolean {
  const errors: { appId?: string; appSecret?: string } = {}
  const idError = checkFeishuAppId(str(configDraft.value.appId))
  if (idError) errors.appId = idError
  if (!str(configDraft.value.appSecret)) errors.appSecret = '请填写 App Secret'
  configErrors.value = errors
  if (errors.appId || errors.appSecret) {
    ElMessage.warning(errors.appId && str(configDraft.value.appId)
      ? `App ID 有问题：${errors.appId}`
      : '请先填写应用凭证（App ID 与 App Secret）')
    return false
  }
  return true
}

function handleSave() {
  if (!validateConfig()) return
  emit('save', { ...configDraft.value })
}

/**
 * 辅助操作的凭证作用域：优先用正在编辑的机器人 id（后端解密它自己的密钥），
 * 新增弹窗则把表单里的临时凭证带上，只在本次请求里用，不创建机器人、不写全局配置。
 * 掩码 secret 绝不能当新密钥发过去（编辑态后端会按 botId 取真密钥）。
 */
function credScope(): FeishuCredScope {
  const secret = str(configDraft.value.appSecret)
  return {
    botId: props.botId || '',
    appId: str(configDraft.value.appId),
    appSecret: isSecretPlaceholder(secret) ? '' : secret,
  }
}

/* 自动获取 open_id：先强制重建长连接，再等消息事件把发送者 open_id 带回来，不需要邮箱 */
const autoReceiving = ref(false)
const wsConnected = ref(false)
const wsState = ref('')
const wsShared = ref(false)
const wsError = ref('')
const wsLastEvent = ref('')

interface WsContact {
  openId: string
  name?: string
  chatType?: string
  lastSeenAt?: string
}

interface WsStatusPayload {
  connected?: boolean
  state?: string
  shared?: boolean
  lastError?: string
  lastOpenId?: string
  lastChatId?: string
  lastChatType?: string
  lastEventAt?: string
  lastAction?: string
  /** 本应用最近捕获到的 open_id（与管理端共用同一个机器人时，事件可能由管理端那条连接收走） */
  contacts?: WsContact[]
}

/* 最近给这个机器人发过消息的人：长连接抢不到事件时的兜底候选 */
const recentContacts = ref<WsContact[]>([])

/**
 * 读已落库的 open_id 候选。这是「自动获取」最可靠的一条路：
 * 数据由 bot-hub 在收到事件时统一写入（管理端/客户端共用一张表），
 * 所以不管事件推给了哪条连接、连接当前断没断，这里都能读到。
 *
 * 传 appId 就按「表单里这一套凭证」查（open_id 是按应用存的），
 * 于是凭证还没保存也能查到 —— 新机器人不用先保存一次。
 */
async function readContacts(appId?: string): Promise<WsContact[]> {
  try {
    const res = (await feishuApi.contacts(appId)) as unknown as { contacts?: WsContact[] }
    const list = (res?.contacts || []).filter((c) => !!c?.openId)
    if (list.length) recentContacts.value = list
    return list
  } catch {
    // 没有候选不算错误（新机器人本来就没有记录），交给后续长连接实时等待
    return []
  }
}

/* 机器人名：多应用环境里「给机器人发消息」很容易发成旧机器人，页面直接告诉用户该找哪个 */
const botName = ref('')
const botInfoError = ref('')

async function loadBotInfo(): Promise<void> {
  const scope = credScope()
  if (!scope.botId && (!scope.appId || !scope.appSecret)) return
  try {
    const res = await feishuApi.botInfo(scope)
    botName.value = String(res?.name || '')
    botInfoError.value = ''
  } catch (e) {
    botName.value = ''
    botInfoError.value = e instanceof Error ? e.message : '读取机器人信息失败'
  }
}

function takeWsState(res: WsStatusPayload): void {
  wsConnected.value = !!res?.connected
  wsState.value = String(res?.state || '')
  wsShared.value = !!res?.shared
  wsError.value = String(res?.lastError || '')
  wsLastEvent.value = String(res?.lastEventAt || '')
  if (Array.isArray(res?.contacts)) {
    recentContacts.value = res.contacts.filter((c) => !!c?.openId)
  }
}

/* 状态文案：区分「建立中 / 重连中 / 已连接」，共用连接时说明白，避免以为客户端没生效 */
const wsStateText = computed(() => {
  if (wsConnected.value) return wsShared.value ? '长连接已连接（与管理端机器人共用）' : '长连接已连接'
  if (wsState.value === 'connecting') return '长连接建立中'
  if (wsState.value === 'reconnecting') return '长连接重连中'
  if (wsError.value) return '长连接未连接'
  return '长连接待建立'
})

const wsStateClass = computed(() => (wsConnected.value ? 'on' : (wsError.value ? 'off' : 'idle')))

function fillOpenId(openId: string): void {
  configDraft.value.openId = openId
  ElMessage.success('已填入接收人 open_id，记得点「保存配置」')
}

/** 给外层弹窗用：拿到当前草稿（含掩码形式的 secret，后端会跳过） */
function getPayload(): FeishuBotConfig {
  return { ...configDraft.value }
}

async function autoReceive(): Promise<void> {
  const draftAppId = str(configDraft.value.appId)
  if (!draftAppId) {
    ElMessage.warning('请先填写 App ID 与 App Secret（填完直接点这里即可，不用先保存）')
    return
  }
  if (autoReceiving.value) return
  autoReceiving.value = true
  try {
    // 第一步：按「表单里这套凭证」读已落库的候选。open_id 是按应用存的，
    // 所以凭证还没保存也能查 —— 查到一个就直接填，完全不碰保存。
    let candidates = await readContacts(draftAppId)
    if (candidates.length === 1) {
      fillOpenId(candidates[0].openId)
      return
    }
    if (candidates.length > 1) {
      ElMessage.info('这个机器人最近有多人用过：请在下方「最近联系人」里选你自己，或直接发一条消息')
      return
    }

    // 没有历史候选时才需要长连接实时等消息。长连接只认「当前生效」的凭证，
    // 所以绝不为了取 open_id 去写全局配置 —— 那会让还没保存的机器人占用连接、
    // 甚至把飞书连接占用掉（用户报的就是这个 bug）。
    const wsReady = !!props.activeAppId
      && props.activeAppId === draftAppId
      && credentialState.value === 'on'
    if (!wsReady) {
      ElMessage.warning(
        props.botId
          ? '这台机器人还没捕获到消息：先在飞书里给它发一句话，几秒后再点「自动获取」。要实时等消息，先在列表把它设为生效。'
          : '机器人还没创建：先在飞书里给这个机器人发一句话，再点「自动获取」即可；或点底部「创建并继续配置」保存后重试。',
      )
      return
    }
    const loading = ElMessage({ message: '正在查询已捕获的 open_id…', type: 'info', duration: 0 })
    try {
      // 取机器人名只用于提示「去飞书里找哪个机器人」+ 顺带验凭证；
      // 它失败**不能中断**流程 —— 与管理端共用连接时事件可能由管理端收到，
      // open_id 早就落库了，凭证一时读不到也不影响填入。
      await loadBotInfo()
      // 保存后长连接可能已经收到过消息，再查一次落库候选，免得白等 15 秒
      candidates = await readContacts(draftAppId)
      if (candidates.length === 1) {
        loading.close()
        fillOpenId(candidates[0].openId)
        return
      }
      if (candidates.length > 1) {
        loading.close()
        ElMessage.info('这个机器人最近有多人用过：请在下方「最近联系人」里选你自己，或直接发一条消息')
        return
      }
      // 没有任何历史记录时才去建/重建长连接，等一条实时消息
      loading.close()
      const connecting = ElMessage({ message: '正在建立飞书长连接…', type: 'info', duration: 0 })
      const res = (await feishuApi.syncWs()) as unknown as WsStatusPayload
      connecting.close()
      takeWsState(res)
      if (res?.lastOpenId) {
        // 群聊消息顺手带上 chat_id；单聊的 chat_id 是 p2p，填进去会改变推送目标，不能要
        if (res.lastChatType === 'group' && res.lastChatId && !configDraft.value.chatId) {
          configDraft.value.chatId = res.lastChatId
        }
        fillOpenId(String(res.lastOpenId))
        return
      }
      // 同步接口也会带回候选（服务端刚捕获的），再判一次
      candidates = (res?.contacts || []).filter((c) => !!c?.openId)
      if (candidates.length === 1) {
        fillOpenId(candidates[0].openId)
        return
      }
      if (candidates.length > 1) {
        ElMessage.info('这个机器人最近有多人用过：请在下方「最近联系人」里选你自己，或直接发一条消息')
        return
      }
      // 到这里确认没有任何候选：凭证错误才是真正的原因，这时候报出来才有意义
      if (botInfoError.value) {
        ElMessage.error(`应用凭证有问题：${botInfoError.value}`)
        return
      }
      if (!res?.connected) {
        ElMessage.error(
          `长连接没连上：${res?.lastError || '未知原因'}。请在开放平台「事件与回调 → 事件配置」把订阅方式改成「使用长连接接收事件」，并确认应用已发布版本`,
        )
        return
      }
      // 已连上但还没收到过消息：给 15 秒窗口，用户发一句话就能带回来
      const target = botName.value ? `机器人「${botName.value}」` : '机器人'
      const tip = ElMessage({
        message: `长连接已就绪：现在去飞书里找到${target}，发一条消息就会自动填入`,
        type: 'info',
        duration: 15000,
      })
      const deadline = Date.now() + 15000
      let got = ''
      while (!got && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500))
        const s = (await feishuApi.wsStatus()) as unknown as WsStatusPayload
        got = String(s?.lastOpenId || '')
        takeWsState(s)
      }
      tip.close()
      if (got) {
        fillOpenId(got)
        return
      }
      ElMessage.warning(
        `15 秒内没收到消息事件。请确认：① 你发消息的是${target}（不是别的机器人，多个应用时最容易发错）；② 事件订阅里已添加 im.message.receive_v1；③ 已开通「读取用户发给机器人的单聊消息」并发布版本；④ 是私聊机器人而不是在群里 @ 它`,
      )
    } catch (e) {
      ElMessage.error(e instanceof Error ? e.message : '自动获取失败')
    }
  } finally {
    autoReceiving.value = false
  }
}

/* 连接自检：机器人会话 与 多维表格 是两套独立权限，分开测，结论才对得上要用的功能 */
type SelfTestStep = { key: string; label: string; status: 'ok' | 'fail' | 'skip'; detail: string }
type SelfTestScope = 'bot' | 'table'
type SelfTestState = { ok: boolean; summary: string; steps: SelfTestStep[] }

const selfTesting = ref<Record<SelfTestScope, boolean>>({ bot: false, table: false })
const selfResults = ref<Record<SelfTestScope, SelfTestState | null>>({ bot: null, table: null })
/* 结果弹窗：一定要 append-to-body。配置弹窗内部有层叠上下文，
   不加会被遮罩盖住而弹窗不可见 —— 表现为整页点不动，之前踩过。 */
const resultOpen = ref(false)
const resultScope = ref<SelfTestScope>('bot')
const resultRunning = computed(() => selfTesting.value[resultScope.value])
const resultData = computed(() => selfResults.value[resultScope.value])

const SCOPE_TEXT: Record<SelfTestScope, { name: string; ok: string }> = {
  bot: { name: '机器人会话', ok: '会话正常：凭证有效，机器人能发消息' },
  table: { name: '多维表格', ok: '表格正常：能读能写' },
}

async function runSelfTest(scope: SelfTestScope): Promise<void> {
  if (selfTesting.value[scope]) return
  if (!str(configDraft.value.appId)) {
    ElMessage.warning('请先填写 App ID / App Secret')
    return
  }
  // 先把「正在检测」渲染出来：按钮转圈之外，结果区立刻有反馈，不会让人以为点了没反应
  selfTesting.value = { ...selfTesting.value, [scope]: true }
  selfResults.value = { ...selfResults.value, [scope]: null }
  // 立刻弹出结果窗并显示「正在检测…」：请求要 1~3 秒，干等着容易以为按钮坏了
  resultScope.value = scope
  resultOpen.value = true
  try {
    const res = await feishuApi.selfTest(scope, credScope())
    // 后端还没重启时只认「整包自检」，会把两条链路的步骤混在一起返回
    // （会话里夹着表格的 99991672）。这种情况直接说清是版本没生效，别让人当成结论去改配置。
    if (res && (res.scope as string) !== scope) {
      selfResults.value = {
        ...selfResults.value,
        [scope]: {
          ok: false,
          summary: `后端还是旧版本（返回 scope=${res.scope}），重启一次 start.sh 后再测`,
          steps: [],
        },
      }
      return
    }
    const steps = res?.steps || []
    const failed = steps.filter((s) => s.status === 'fail').length
    const skipped = steps.filter((s) => s.status === 'skip').length
    selfResults.value = {
      ...selfResults.value,
      [scope]: {
        ok: !!res?.ok,
        summary: res?.ok
          ? `${SCOPE_TEXT[scope].ok}${scope === 'bot' && res?.botName ? `（机器人「${res.botName}」）` : ''}${skipped ? `；${skipped} 项跳过` : ''}`
          : `${SCOPE_TEXT[scope].name}有 ${failed} 项未通过，按下面每步的提示逐条修`,
        steps,
      },
    }
  } catch (e) {
    // 超时 / 断网也要落成一条结论，不能只剩一个停住的按钮
    const msg = e instanceof Error ? e.message : '检测失败'
    selfResults.value = {
      ...selfResults.value,
      [scope]: { ok: false, summary: `${SCOPE_TEXT[scope].name}检测中断：${msg}`, steps: [] },
    }
  } finally {
    selfTesting.value = { ...selfTesting.value, [scope]: false }
  }
}

/* 归属文件夹：用户手里基本都是一整条分享链接，这里自动抠出 fld… 并当场验权限 */
const folderChecking = ref(false)
const folderMsg = ref('')
const folderOk = ref(false)

/** 与后端 normalizeFolderToken 同规则，粘贴链接即可，不用手动找 token */
function extractFolderToken(raw: string): string {
  const text = String(raw || '').trim()
  const byPath = text.match(/\/folder\/([A-Za-z0-9_-]+)/)
  if (byPath) return byPath[1]
  const byToken = text.match(/\b(fld[A-Za-z0-9_-]{6,})/)
  return byToken ? byToken[1] : text
}

function onFolderBlur(): void {
  const raw = configDraft.value.tableFolderToken || ''
  const token = extractFolderToken(raw)
  if (token !== raw.trim()) configDraft.value.tableFolderToken = token
  folderMsg.value = ''
}

async function checkFolder(): Promise<void> {
  const raw = (configDraft.value.tableFolderToken || '').trim()
  if (!raw) {
    ElMessage.warning('先粘贴文件夹链接或 token')
    return
  }
  folderChecking.value = true
  folderMsg.value = ''
  try {
    const res = await feishuApi.folderCheck(raw, credScope())
    if (res?.token) configDraft.value.tableFolderToken = res.token
    folderOk.value = true
    const names = (res?.names || []).filter(Boolean)
    folderMsg.value = res?.count
      ? `可以写入，目录里现有 ${res.count} 项：${names.join('、')}${res.count > names.length ? ' 等' : ''}`
      : '可以写入，目录当前是空的，新表会建在这里'
  } catch (e) {
    folderOk.value = false
    folderMsg.value = e instanceof Error ? e.message : '校验失败'
  } finally {
    folderChecking.value = false
  }
}

/* 兜底：长连接怎么都收不到时，直接从机器人所在的群里列出成员选人 */
const members = ref<Array<{ openId: string; name: string }>>([])
const loadingMembers = ref(false)

/* 机器人所在群聊列表：主动选择推送目标群，替代只靠事件回填 chat_id */
const chats = ref<Array<{ chatId: string; name: string }>>([])
const loadingChats = ref(false)

async function loadChats(): Promise<void> {
  loadingChats.value = true
  try {
    const res = await feishuApi.listChats(props.botId)
    chats.value = res.chats || []
    if (!chats.value.length) ElMessage.info('还没有可选择的群聊：把机器人拉进群后再选')
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '读取群聊失败')
  } finally {
    loadingChats.value = false
  }
}

async function loadMembers(): Promise<void> {
  const chatId = (configDraft.value.chatId || props.config.chatId || '').trim()
  if (!chatId) {
    ElMessage.warning('先点「自动获取群」填上 chat_id，或手动填写后再从群里选人')
    return
  }
  loadingMembers.value = true
  try {
    const res = await feishuApi.chatMembers(chatId, props.botId)
    members.value = res.members || []
    if (!members.value.length) {
      ElMessage.warning('这个群里没读到成员：确认机器人已在群内，且应用开通 im:chat:readonly 并发布版本')
    }
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '读取群成员失败')
  } finally {
    loadingMembers.value = false
  }
}

/* 权限清单默认折叠：绝大多数人只需要「复制 JSON → 粘贴到飞书」，不需要逐条读 */
const permsOpen = ref(false)

/* 打开面板就先读一次连接状态：用户可以立刻看到「连没连上」，而不是点了按钮才知道 */
onMounted(async () => {
  void loadBotInfo()
  try {
    const s = (await feishuApi.wsStatus()) as unknown as WsStatusPayload
    takeWsState(s)
  } catch {
    /* 打开页面时读状态失败不打扰用户 */
  }
})

// 保存 / 建表后端会回写配置，同步进草稿避免表单显示旧值
watch(
  () => props.config,
  (next) => {
    configDraft.value = { ...next }
  },
  { deep: true },
)

/** 复制：安全上下文用 clipboard，http 页面退回 execCommand，都失败就弹可选中文本 */
function onCopy(text: string, tip: string): void {
  void copyWithFeedback(text, tip)
}

/** 回显占位符：abcd****（新格式）或 ••••••••（旧数据）都表示「已保存，别当新值提交」 */
function isSecretPlaceholder(value: unknown): boolean {
  // 机器人记录里可能没有 appSecret 这个键（老数据 / 列表接口不下发），
  // 直接 value.includes 会在渲染时抛 `undefined is not an object`，整页白屏
  const text = String(value ?? '')
  return text.includes('****') || text.includes('••')
}

/** 所有配置字段都按字符串取：接口可能少字段，别让 undefined.trim() 把页面打崩 */
const str = (value: unknown): string => String(value ?? '').trim()

/**
 * 凭证三态：
 *   on      = 后端已存好 App ID + 加密 Secret
 *   pending = 改了但还没保存
 *   off     = 没填
 * 与管理端同一套语义，避免「填了却提示没填」把自己拦住。
 */
const credentialState = computed<'on' | 'pending' | 'off'>(() => {
  const savedId = str(props.config.appId)
  const savedSecret = isSecretPlaceholder(props.config.appSecret)
  const draftId = str(configDraft.value.appId)
  const draftSecret = str(configDraft.value.appSecret)
  if (savedId && savedSecret) {
    const dirty = draftId !== savedId || (!!draftSecret && !isSecretPlaceholder(draftSecret))
    return dirty ? 'pending' : 'on'
  }
  return draftId || draftSecret ? 'pending' : 'off'
})

/** App ID 失焦即校验：多粘一个字符不会报格式错，但换 token 会得到 10003，提前挡住 */
function checkAppIdField(): void {
  const err = checkFeishuAppId(configDraft.value.appId)
  configErrors.value = { ...configErrors.value, appId: err || undefined }
}

/** 聚焦掩码时全选：直接粘贴就覆盖，不会把 **** 拼进密钥 */
function onSecretFocus(event: FocusEvent): void {
  const el = event.target as HTMLInputElement | null
  if (!el || !isSecretPlaceholder(el.value)) return
  requestAnimationFrame(() => el.select())
}

/** 权限按能力分组展示，用户能直接对上「我要它能干什么」 */
function scopesIn(group: string) {
  return FEISHU_TENANT_SCOPES.filter((s) => s.group === group)
}

const EVENT_GROUPS = [
  { kind: 'event' as const, title: '事件订阅 · 事件与回调 → 事件配置', hint: '订阅方式选「使用长连接接收事件」，不需要公网地址' },
  { kind: 'callback' as const, title: '回调订阅 · 事件与回调 → 回调配置', hint: '用户点卡片按钮后，飞书把按钮里的数据回传到平台' },
]

function eventsIn(kind: 'event' | 'callback') {
  return FEISHU_EVENTS.filter((e) => e.kind === kind)
}

// 机器人配置弹窗要在自己的底部保存条里一并提交：既拿草稿，也复用同一套必填校验
defineExpose({ getPayload, validateConfig })
</script>

<template>
  <section class="panel config-form-panel" :class="{ embedded: props.embedded }">
    <div v-if="!props.embedded" class="section-head">
      <div>
        <div class="section-title"><el-icon><Document /></el-icon>连接配置</div>
        <p class="section-sub">应用凭证、表格与通知接收人</p>
      </div>
    </div>

    <div class="cfg-body">
      <div class="cfg-tip">
        <el-icon><Warning /></el-icon>
        <span>密钥仅保存在服务端</span>
      </div>

      <div class="cfg-group">
        <div class="cfg-title">
          应用凭证
          <span class="cred-status" :class="credentialState">
            {{ credentialState === 'on' ? '已配置' : credentialState === 'pending' ? '待保存' : '未配置' }}
          </span>
        </div>
        <div class="field">
          <label>App ID</label>
          <el-input
            v-model="configDraft.appId"
            placeholder="cli_xxxxxxxxxxxxxxxx"
            :class="{ 'cfg-error': configErrors.appId }"
            @blur="checkAppIdField"
          />
          <span v-if="configErrors.appId" class="field-error">{{ configErrors.appId }}</span>
        </div>
        <div class="field">
          <label>App Secret</label>
          <el-input
            v-model="configDraft.appSecret"
            :type="isSecretPlaceholder(configDraft.appSecret) ? 'text' : 'password'"
            :show-password="!isSecretPlaceholder(configDraft.appSecret)"
            :placeholder="isSecretPlaceholder(configDraft.appSecret) ? '已保存（前 4 位 + ****），要换就点一下全选后粘贴' : '应用密钥'"
            :class="{ 'cfg-error': configErrors.appSecret }"
            @focus="onSecretFocus"
          />
          <span v-if="configErrors.appSecret" class="field-error">{{ configErrors.appSecret }}</span>
          <span v-else-if="isSecretPlaceholder(configDraft.appSecret)" class="field-hint">
            显示「前 4 位 + ****」表示已保存；聚焦后粘贴可覆盖。
          </span>
        </div>
        <!-- 接收人也放在凭证里：它跟「用哪个机器人」强绑定，分开放容易配错应用 -->
        <div class="field">
          <label>接收人 open_id</label>
          <div class="field-inline">
            <el-input v-model="configDraft.openId" placeholder="ou_xxxxxxxx（点右侧按钮自动获取）" />
            <el-button :loading="autoReceiving" @click="autoReceive">自动获取</el-button>
          </div>
          <el-select
            v-model="configDraft.chatId"
            class="member-select"
            filterable
            clearable
            :loading="loadingChats"
            placeholder="选择推送目标群聊（可选，群消息推送用）"
            @visible-change="(v: boolean) => v && loadChats()"
          >
            <el-option v-for="c in chats" :key="c.chatId" :label="c.name || c.chatId" :value="c.chatId" />
          </el-select>
          <div class="field-hint-row">
            <span class="field-hint">给机器人发条消息即可获取 open_id</span>
            <button class="link-btn" :disabled="loadingMembers" @click="loadMembers">
              {{ loadingMembers ? '读取中…' : '从群成员选' }}
            </button>
          </div>
          <span v-if="botName" class="field-hint">
            自动获取时请给「<strong>{{ botName }}</strong>」发消息
          </span>
          <span v-else-if="botInfoError" class="field-error">
            读取机器人信息失败：{{ botInfoError }}
          </span>
          <el-select
            v-if="recentContacts.length > 1"
            v-model="configDraft.openId"
            class="member-select"
            filterable
            placeholder="最近给机器人发过消息的人，选中即填入"
          >
            <el-option
              v-for="c in recentContacts"
              :key="c.openId"
              :label="c.name || c.openId"
              :value="c.openId"
            >
              <span>{{ c.name || '最近联系人' }}</span>
              <span class="member-id">{{ c.openId.slice(0, 12) }}…</span>
            </el-option>
          </el-select>
          <el-select
            v-if="members.length"
            v-model="configDraft.openId"
            class="member-select"
            filterable
            placeholder="选择群成员，选中即填入"
          >
            <el-option
              v-for="m in members"
              :key="m.openId"
              :label="m.name || m.openId"
              :value="m.openId"
            >
              <span>{{ m.name || '未命名成员' }}</span>
              <span class="member-id">{{ m.openId.slice(0, 12) }}…</span>
            </el-option>
          </el-select>
        </div>
        <!-- 权限清单并进「应用凭证」组：填完 App ID / Secret 的下一步就是去开放平台导这份 JSON，
             两件事在同一条线上，拆成独立分组会被下面的表格/账号字段顶到屏幕外。
             明细默认折叠，折叠时只留一句摘要 + 复制按钮。 -->
        <div class="perm-sub">
          <div class="perm-sub-head">
            <span class="perm-sub-title">机器人所需权限</span>
            <button
              class="perm-copy-all"
              @click="onCopy(FEISHU_SCOPE_JSON, '权限 JSON 已复制，可粘贴到「批量导入」')"
            >
              <el-icon><CopyDocument /></el-icon>复制全部权限 JSON
            </button>
            <button class="perm-toggle" @click="permsOpen = !permsOpen">
              {{ permsOpen ? '收起明细' : '明细' }}
            </button>
          </div>
          <p class="perm-intro">
            流程一 / 二共用这份权限，复制后到开放平台「权限管理 → 批量导入」粘贴即可。
          </p>
          <div v-show="permsOpen" class="perm-body">
            <p class="perm-intro sub">
              只想让机器人看表、不许改表时，把 <code>bitable:app</code> 换成 <code>bitable:app:readonly</code>。
            </p>
            <div class="perm-table">
              <template v-for="group in FEISHU_SCOPE_GROUPS" :key="group">
                <div class="perm-group-head">{{ group }}</div>
                <div v-for="sc in scopesIn(group)" :key="sc.id" class="perm-row">
                  <div class="perm-main">
                    <div class="perm-name">
                      {{ sc.label }}
                      <span v-if="sc.optional" class="perm-optional">可选</span>
                    </div>
                    <div class="perm-why">{{ sc.why }}</div>
                  </div>
                  <code class="perm-code">{{ sc.id }}</code>
                </div>
              </template>
            </div>
            <div v-for="g in EVENT_GROUPS" :key="g.kind" class="perm-event-group">
              <div class="perm-event-title">{{ g.title }}</div>
              <div class="perm-event-hint">{{ g.hint }}</div>
              <div class="perm-event-list">
                <span v-for="ev in eventsIn(g.kind)" :key="ev.id" class="perm-event" :title="ev.why">
                  {{ ev.label }} <code>{{ ev.id }}</code>
                </span>
              </div>
            </div>
            <p class="perm-foot">
              发送前需启用机器人、发布版本，并把应用加入可用范围。
            </p>
            <p class="perm-foot warn">JSON 不含事件/回调订阅，需按上方两组手动添加。</p>
          </div>
          <p v-show="!permsOpen" class="perm-foot">
            需多维表格读写、发消息、读单聊消息，并添加
            <code>im.message.receive_v1</code> 与 <code>card.action.trigger</code>
          </p>
        </div>
      </div>

      <!-- 产品池要等凭证填好才能解析表格，所以它插在凭证之后（不能再排到凭证前面，否则先粘链接必然报错） -->
      <slot name="after-credentials" />

      <!-- 通知接收：最常用的两块，紧跟凭证，避免被权限清单挤到屏幕外 -->
      <div class="cfg-group">
        <div class="cfg-title">
          机器人会话
          <span
            class="ws-state"
            :class="wsStateClass"
            :title="wsLastEvent ? `最近事件：${new Date(wsLastEvent).toLocaleString('zh-CN')}` : ''"
          >
            {{ wsStateText }}
          </span>
          <el-button
            class="title-act"
            size="small"
            :loading="selfTesting.bot"
            @click="runSelfTest('bot')"
          >
            检测会话
          </el-button>
        </div>
        <p v-if="wsError" class="cfg-note warn">长连接错误：{{ wsError }}</p>
        <p v-if="wsConnected && wsShared" class="cfg-note">
          与管理端共用同一条长连接，open_id 也复用。
        </p>
      </div>

      <div class="cfg-group">
        <div class="cfg-title">
          多维表格
          <el-button
            class="title-act"
            size="small"
            :loading="selfTesting.table"
            @click="runSelfTest('table')"
          >
            检测表格
          </el-button>
        </div>

        <div class="field">
          <label>归属文件夹（可选）</label>
          <div class="cfg-inline">
            <el-input
              v-model="configDraft.tableFolderToken"
              placeholder="粘贴文件夹链接，或文件夹 token"
              @blur="onFolderBlur"
            />
            <el-button :loading="folderChecking" @click="checkFolder">校验</el-button>
          </div>
          <span class="field-hint">粘贴飞书云空间文件夹链接即可。</span>
          <span class="field-hint">应用需有编辑权限；留空建在应用根目录。</span>
          <p v-if="folderMsg" class="cfg-note" :class="{ warn: !folderOk }">{{ folderMsg }}</p>
        </div>
        <p class="cfg-note">表名按日期自动生成，建表与回写全自动。</p>

        <div class="field">
          <label>触发状态字段值</label>
          <el-input v-model="configDraft.triggerStatus" placeholder="待生成" />
          <span class="field-hint">状态变为该值才触发。</span>
        </div>
      </div>

      <div class="cfg-group">
        <div class="cfg-title">发布账号与回填</div>
        <div class="cfg-account-link">
          <div>
            <div class="cfg-row-label">账号登录态</div>
            <div class="cfg-row-desc">发布平台登录态，在设置页维护。</div>
          </div>
          <el-button size="small" @click="emit('open-settings')">去设置</el-button>
        </div>
        <div class="cfg-row">
          <div>
            <div class="cfg-row-label">发布后自动回填链接</div>
            <div class="cfg-row-desc">自动抓链接，失败转人工</div>
          </div>
          <el-switch v-model="configDraft.autoBackfill" />
        </div>
        <div class="cfg-note">需在发布账号里配置开放接口与令牌。</div>
        <div class="cfg-note warn">令牌过期后点「续期」或重新授权。</div>
      </div>

      <div class="cfg-group">
        <div class="cfg-title">运行参数</div>
        <div class="cfg-row">
          <div>
            <div class="cfg-row-label">自动生成视频</div>
            <div class="cfg-row-desc">关闭后只写表格，需手动生成</div>
          </div>
          <el-switch v-model="configDraft.autoGenerate" />
        </div>
        <div class="cfg-row">
          <div>
            <div class="cfg-row-label">发布前需要人工确认</div>
            <div class="cfg-row-desc">建议开启，平台发布权限有限制</div>
          </div>
          <el-switch v-model="configDraft.requireApproval" />
        </div>
        <div class="cfg-row">
          <div>
            <div class="cfg-row-label">审批等待时长</div>
            <div class="cfg-row-desc">推卡后开始计时；要看片、剪片就调长</div>
          </div>
          <el-input-number
            v-model="configDraft.reviewTtlMinutes"
            :min="5"
            :max="1440"
            :step="5"
            size="small"
            controls-position="right"
            class="cfg-mini-num"
          />
        </div>
        <div class="cfg-row">
          <div>
            <div class="cfg-row-label">审批超时后</div>
            <div class="cfg-row-desc">挂起保留成片不发布；自动发布不可撤回</div>
          </div>
          <el-select v-model="configDraft.approvalTimeoutAction" size="small" class="cfg-mini-select">
            <el-option label="挂起待处理（不发布）" value="hold" />
            <el-option label="按默认平台自动发布" value="publish" />
          </el-select>
        </div>
        <div class="cfg-row">
          <div>
            <div class="cfg-row-label">视频时长</div>
            <div class="cfg-row-desc">决定分镜结构；全自动流程只认这里</div>
          </div>
          <el-select v-model="configDraft.videoDuration" size="small" class="cfg-mini-select">
            <el-option label="15 秒（低成本试跑）" :value="15" />
            <el-option label="30 秒（推荐）" :value="30" />
            <el-option label="60 秒（需演示的大件）" :value="60" />
          </el-select>
        </div>
        <div class="cfg-row">
          <div>
            <div class="cfg-row-label">画面比例</div>
            <div class="cfg-row-desc">{{ ratioPlatformsText(configDraft.videoRatio || '9:16') }} 支持直接发布；其它平台会置灰</div>
          </div>
          <el-select v-model="configDraft.videoRatio" size="small" class="cfg-mini-select">
            <el-option
              v-for="r in RATIO_OPTIONS"
              :key="r.value"
              :label="r.label"
              :value="r.value"
            />
          </el-select>
        </div>
        <!-- 机器人级模型：同类配了多个平台时每个机器人各自指定，避免默认模型被改后静默换平台 -->
        <div class="cfg-row">
          <div>
            <div class="cfg-row-label">语言模型</div>
            <div class="cfg-row-desc">写脚本用；留空跟随平台默认</div>
          </div>
          <div class="cfg-model">
            <ModelSelect v-model="configDraft.llmModelId" type="llm" :show-hint="false" placeholder="跟随平台默认" clearable />
          </div>
        </div>
        <div class="cfg-row">
          <div>
            <div class="cfg-row-label">视频模型</div>
            <div class="cfg-row-desc">出片用；多平台时建议指定</div>
          </div>
          <div class="cfg-model">
            <ModelSelect v-model="configDraft.videoModelId" type="video" :show-hint="false" placeholder="跟随平台默认" clearable />
          </div>
        </div>
        <div class="cfg-row">
          <div>
            <div class="cfg-row-label">音色克隆模型</div>
            <div class="cfg-row-desc">样音上传到该模型换取 voice_id；留空跟随机器人配置</div>
          </div>
          <div class="cfg-model">
            <ModelSelect v-model="configDraft.cloneModelId" type="voice-clone" :show-hint="false" placeholder="跟随平台默认" clearable />
          </div>
        </div>
      </div>
    </div>

    <div v-if="!hideActions" class="drawer-foot">
      <el-button :loading="testing" @click="emit('test-connection')">测试连接</el-button>
      <el-button @click="emit('test', { ...configDraft })">配置完整性检查</el-button>
      <el-button type="primary" @click="handleSave">保存配置</el-button>
    </div>

    <!-- 检测结果弹窗：配置弹窗内容区会滚动，结果容易被裁在下方看不见，这里再明确弹一次 -->
    <el-dialog
      v-model="resultOpen"
      :title="`${SCOPE_TEXT[resultScope].name}检测结果`"
      width="600px"
      append-to-body
      class="selftest-dialog"
    >
      <SelfTestSteps :running="resultRunning" :result="resultData" />
      <p class="cfg-note">
        会发一条测试消息并临时建表，单步超时 8 秒。
      </p>
      <template #footer>
        <el-button :loading="resultRunning" @click="runSelfTest(resultScope)">重新检测</el-button>
        <el-button type="primary" @click="resultOpen = false">知道了</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

/* ============ 配置表单 ============ */
.config-form-panel {
  padding-bottom: 18px;

  /* 弹窗内嵌形态：不画卡片框，标题由弹窗负责 */
  &.embedded {
    padding: 0;
    background: none;
    border: none;
    border-radius: 0;
    backdrop-filter: none;
    overflow: visible;
  }
}

.cfg-body {
  display: flex;
  flex-direction: column;
  gap: $spacing-lg;
}

.cfg-tip {
  display: flex;
  gap: 8px;
  padding: 10px 12px;
  border-radius: $radius-md;
  background: rgba(var(--app-warning-rgb), 0.08);
  border: 1px solid rgba(var(--app-warning-rgb), 0.2);
  font-size: $font-size-xs;
  line-height: 1.6;
  color: $text-secondary;

  .el-icon {
    color: $warning-color;
    margin-top: 2px;
    flex-shrink: 0;
  }
}

.cfg-group {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.cfg-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: $font-size-xs;
  font-weight: 500;
  letter-spacing: 0;
  color: $text-secondary;
  padding-bottom: 6px;
  border-bottom: 1px solid $border-color;
}

/* 凭证三态：已配置 / 待保存 / 未配置 —— 和状态色与管理端保持一致 */
.cred-status {
  margin-left: auto;
  padding: 1px 7px;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0;
  text-transform: none;

  &.on { color: #2f9e6f; background: rgba(47, 158, 111, 0.14); }
  &.pending { color: #3f7fd6; background: rgba(63, 127, 214, 0.14); }
  &.off { color: #e08b1b; background: rgba(224, 139, 27, 0.14); }
}

.cfg-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.cfg-row-label {
  font-size: $font-size-sm;
  color: $text-primary;
}

.cfg-row-desc {
  font-size: 11px;
  color: $text-secondary;
  margin-top: 2px;
}

.cfg-mini-num {
  width: 110px;
  flex-shrink: 0;
}

.cfg-mini-select {
  width: 180px;
  flex-shrink: 0;
}

/* 模型选择：给个宽度让出标签区，避免压扁左侧说明 */
.cfg-model {
  width: 200px;
  flex-shrink: 0;
}

.field-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  :deep(.el-input) { flex: 1; }
}

/* 输入框 + 右侧操作按钮（文件夹校验 / 自动获取等） */
.cfg-inline {
  display: flex;
  gap: 8px;

  .el-input {
    flex: 1;
    min-width: 0;
  }

  .el-button {
    flex: 0 0 auto;
  }
}

.field-hint {
  font-size: 11px;
  color: $text-disabled;
  margin-top: 2px;
}

.field-error {
  display: block;
  margin-top: 4px;
  font-size: 11px;
  color: $danger-color;
  line-height: 1.4;
}

:deep(.el-input.cfg-error) {
  .el-input__wrapper {
    box-shadow: 0 0 0 1px $danger-color inset;
  }
}

.cfg-note {
  padding: 9px 11px;
  font-size: 11px;
  line-height: 1.6;
  color: $text-secondary;
  border-radius: $radius-md;
  background: rgba(var(--app-primary-rgb), 0.06);
  border-left: 2px solid rgba(var(--app-primary-rgb), 0.4);

  & + .cfg-note {
    margin-top: 8px;
  }

  &.warn {
    background: rgba(var(--app-warning-rgb, 245, 158, 11), 0.06);
    border-left-color: rgba(var(--app-warning-rgb, 245, 158, 11), 0.5);
    color: $text-secondary;
  }
}

/* 分组标题右侧的动作按钮：检测类操作就地放在对应能力旁边，比塞到底部一排按钮更清楚 */
.title-act {
  margin-left: 8px;
  text-transform: none;
  letter-spacing: 0;
  font-weight: 400;
}

.cfg-account-link {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $spacing-md;
  padding: 9px 11px;
  border-radius: $radius-md;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid $border-color;
}

/* 配置表单现在放在弹窗里：操作条吸在可视区底部，长表单不用滚到最后才够得着保存 */
.drawer-foot {
  position: sticky;
  bottom: 0;
  z-index: 2;
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: $spacing-lg;
  padding: 10px 0 2px;
  background: $bg-card;
  backdrop-filter: blur(8px);
  border-top: 1px solid $border-color;
}

/* ---------- 权限清单 ---------- */
/* 权限是「应用凭证」组里的一节：虚线分隔，层级比 cfg-title 轻一层，不再单开分组 */
.perm-sub {
  display: flex;
  flex-direction: column;
  margin-top: 2px;
  padding-top: 10px;
  border-top: 1px dashed $border-color;
}

.perm-sub-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.perm-sub-title {
  font-size: $font-size-sm;
  font-weight: 500;
  color: $text-primary;
}

.perm-copy-all {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  padding: 3px 8px;
  font-size: 11px;
  font-weight: 400;
  color: $primary-light;
  background: rgba(var(--app-primary-rgb), 0.1);
  border: 1px solid rgba(var(--app-primary-rgb), 0.26);
  border-radius: 5px;
  cursor: pointer;

  &:hover {
    background: rgba(var(--app-primary-rgb), 0.2);
  }
}

.perm-intro {
  margin: 0 0 8px;
  font-size: 11px;
  line-height: 1.6;
  color: $text-secondary;

  &.sub {
    margin: 0 0 8px;
    color: $text-disabled;
  }
}

/* 长连接状态：和凭证三态同一套色，一眼看出连没连上 */
.ws-state {
  margin-left: auto;
  padding: 1px 7px;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0;
  text-transform: none;
  cursor: default;

  &.on { color: #2f9e6f; background: rgba(47, 158, 111, 0.14); }
  &.off { color: #d9534f; background: rgba(217, 83, 79, 0.14); }
  &.idle { color: $text-disabled; background: rgba(255, 255, 255, 0.06); }
}

/* 权限明细折叠开关：文案轻一点，不跟「复制 JSON」抢注意力 */
.perm-toggle {
  padding: 1px 6px;
  font-size: 10px;
  font-weight: 400;
  color: $text-disabled;
  background: transparent;
  border: 1px solid $border-color;
  border-radius: 5px;
  cursor: pointer;

  &:hover { color: $text-secondary; border-color: $border-strong; }
}

.perm-body {
  display: flex;
  flex-direction: column;
}

.field-hint-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.link-btn {
  padding: 0;
  font-size: 11px;
  color: $primary-light;
  background: none;
  border: none;
  cursor: pointer;
  white-space: nowrap;

  &:disabled { color: $text-disabled; cursor: default; }
  &:not(:disabled):hover { text-decoration: underline; }
}

.member-select {
  margin-top: 6px;
  width: 100%;
}

.member-id {
  margin-left: 8px;
  font-family: $font-mono;
  font-size: 10px;
  color: $text-disabled;
}

.perm-table {
  display: flex;
  flex-direction: column;
  border: 1px solid $border-color;
  border-radius: $radius-md;
  overflow: hidden;
}

/* 权限按能力分组：表格 / 消息与卡片 / 资源与成员 */
.perm-group-head {
  padding: 5px 10px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0;
  color: $text-disabled;
  background: rgba(255, 255, 255, 0.03);
  border-bottom: 1px solid $border-color;
}

.perm-optional {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 9px;
  color: $text-disabled;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid $border-color;
}

.perm-event-group {
  margin-top: 10px;
  padding: 9px 11px;
  border-radius: $radius-md;
  border: 1px solid $border-color;
  background: rgba(var(--app-primary-rgb), 0.04);
}

.perm-event-title {
  font-size: 11px;
  font-weight: 600;
  color: $text-primary;
}

.perm-event-hint {
  margin-top: 2px;
  font-size: 10px;
  line-height: 1.5;
  color: $text-disabled;
}

.perm-event-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 6px;
}

.perm-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-bottom: 1px solid $border-color;

  &:last-child {
    border-bottom: none;
  }
}

.perm-main {
  flex: 1;
  min-width: 0;
}

.perm-name {
  font-size: 12px;
  color: $text-primary;
}

.perm-why {
  margin-top: 2px;
  font-size: 10px;
  color: $text-disabled;
  line-height: 1.45;
}

.perm-code {
  flex-shrink: 0;
  padding: 2px 6px;
  border-radius: 4px;
  font-family: $font-mono;
  font-size: 10px;
  color: $cyan-color;
  background: rgba(var(--app-cyan-rgb), 0.08);
  border: 1px solid rgba(var(--app-cyan-rgb), 0.18);
}

.perm-foot {
  margin: 8px 0 0;
  font-size: 11px;
  line-height: 1.7;
  color: $text-secondary;

  &.warn {
    color: $text-secondary;
    padding: 7px 9px;
    border-radius: 6px;
    background: rgba(var(--app-warning-rgb), 0.07);
    border: 1px solid rgba(var(--app-warning-rgb), 0.3);
  }
}

.perm-event {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-right: 8px;

  code {
    font-family: $font-mono;
    font-size: 10px;
    color: $text-disabled;
  }
}
</style>
