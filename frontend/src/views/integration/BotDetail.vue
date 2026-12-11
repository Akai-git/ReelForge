<script setup lang="ts">
/**
 * 单个机器人的「自动化配置」页。
 *
 * 页面严格按代码里真实执行的单流程排布：
 * 商品库 → 写入台账 → 人物 → 音色 → 脚本/成片 → 审批发布。
 * （2026-12-07 起商品只来自平台商品库，飞书产品池表不再是输入）
 * 「爆款线索采集 / 选品匹配」不在这条执行链路里，已从本页移除；
 * 线索类操作在「爆款视频」页，选品条件只影响旧的关键词兜底，不再是主链路的一环。
 * 认证信息、名称、品类都在列表页的「编辑配置」弹窗里 —— 两件事分开，
 * 改发布平台时不会误碰 App Secret。
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  ArrowLeft,
  Refresh,
  Close,
  VideoPlay,
  User,
  Microphone,
  Promotion,
  Goods,
  Document,
  ChatDotRound,
  Files,
  Setting,
  Collection,
} from '@element-plus/icons-vue'
import PageHeader from '@/components/common/PageHeader.vue'
import ModelSelect from '@/components/common/ModelSelect.vue'
import AvatarPickerDialog from '@/components/common/AvatarPickerDialog.vue'
import {
  botsApi, feishuApi,
  type FeishuBotItem,
} from '@/utils/api'
import { openSafeUrl } from '@/utils/helpers'
import { useAppStore } from '@/stores'
import { kokoroVoices } from '@/data/kokoroVoices'
import { PLATFORM_NAMES, ACTIVE_PLATFORMS } from '@/constants/platforms'
import { settingsApi } from '@/utils/api'
import { platformsForRatio, isPlatformAllowedForRatio } from '@/constants/feishu'
import type { PublishPlatformId } from '@/types'

const route = useRoute()
const router = useRouter()
const appStore = useAppStore()

const botId = String(route.params.id || '')
const loading = ref(false)
const saving = ref(false)
const activeAppId = ref('')
const categories = ref<Array<{ value: string; label: string }>>([])
const bot = ref<FeishuBotItem | null>(null)

/** 只放自动化相关字段：认证/名称在配置弹窗里改 */
const draft = reactive({
  autoGenerate: true,
  requireApproval: true,
  triggerStatus: '待生成',
  avatarId: '',
  avatarUrl: '',
  avatarName: '',
  voiceId: '',
  voiceName: '',
  cloneModelId: '',
  platforms: [] as string[],
  publishTiming: 'now',
  publishAt: '20:00',
  publishMode: 'manual',
  /** 发布平台/时机由飞书卡片选（默认开）；关掉则按这里的配置直接发 */
  publishChooseInCard: true,
  /** 审批卡等待人工处理的时长（分钟），流程一/流程二共用 */
  reviewTtlMinutes: 60,
  /** 审批超时处理：hold 挂起不发布（默认）/ publish 按默认平台与时机自动发布 */
  approvalTimeoutAction: 'hold' as 'hold' | 'publish',
  /** 视频时长：0 = 跟随平台配置（只有手动流程允许在这里覆盖） */
  videoDuration: 0,
  /** 视频画幅：空串 = 跟随平台配置 */
  videoRatio: '',
  /** 流程开始前先自检，连不上就发报警卡片等人确认 */
  preflightCheck: true,
})

const isActive = computed(() => !!bot.value?.appId && bot.value.appId === activeAppId.value)
/** 点过「停止机器人」：长连接被持久关闭，页面必须显示出来，否则又是「写着生效中、实际没人应答」 */
const wsPaused = ref(false)
/** 顶部状态徽标：连接生效与启用开关是两个维度，合成一个结论，避免「生效中 + 已暂停」同时出现 */
const stateChip = computed(() => {
  if (bot.value?.setupComplete === false) return { label: '草稿', cls: 'warn', tip: '还没点「创建并继续配置 / 保存」：不占用飞书连接、不会响应消息' }
  if (!isActive.value) return { label: '未生效', cls: 'warn', tip: '没占用飞书连接：不收消息、不能手动运行' }
  if (wsPaused.value) {
    return { label: '已停止', cls: 'warn', tip: '长连接已关闭，发消息不会有反应。保存配置或「设为生效」可恢复' }
  }
  if (!bot.value?.enabled) return { label: '已暂停', cls: 'warn', tip: '飞书连接未开启：开启后才能接收消息并手动运行' }
  return { label: '生效中', cls: 'ok', tip: '占用飞书连接，可接收飞书消息并手动运行' }
})
const tableLinkReady = computed(() => !!(bot.value?.bitableAppToken && bot.value?.bitableTableId) || !!bot.value?.bitableUrl)
/** 单流程：统一走商品库手动触发（飞书菜单 / 页面运行一次） */
const isManualFlow = computed(() => false)
const flowLabel = computed(() => '商品库手动流程')

/** 商品来源/凭证/运行参数都收在「编辑配置」弹窗里，这里只给入口，不再重复一套表单 */
function goEditConfig() {
  ElMessage.info('在机器人列表点「编辑配置」：应用凭证、运行参数都在那个弹窗里')
  void router.push('/feishu-bot?tab=bots')
}

const avatars = computed(() => appStore.getMaterialsByType('avatar'))
const voiceMaterials = computed(() => appStore.getMaterialsByType('voice') || [])
const cloneVoices = ref<Array<{ id: string; name: string; source: string }>>([])
watch(() => draft.cloneModelId, async (id) => {
  if (!id) { cloneVoices.value = []; return }
  try {
    const res = await settingsApi.listCloneVoices(id)
    cloneVoices.value = res?.voices || []
  } catch { cloneVoices.value = [] }
}, { immediate: true })

async function load() {
  loading.value = true
  try {
    const res = await botsApi.get(botId)
    bot.value = res.bot
    categories.value = res.categories || []
    activeAppId.value = res.activeAppId || ''
    wsPaused.value = res.wsPaused === true
    Object.assign(draft, {
      autoGenerate: res.bot.autoGenerate,
      requireApproval: res.bot.requireApproval,
      triggerStatus: res.bot.triggerStatus,
      avatarId: res.bot.avatarId,
      avatarUrl: res.bot.avatarUrl,
      avatarName: res.bot.avatarName,
      voiceId: res.bot.voiceId,
      voiceName: res.bot.voiceName,
      cloneModelId: res.bot.cloneModelId || '',
      platforms: [...(res.bot.platforms || [])],
      publishTiming: res.bot.publishTiming || 'now',
      publishAt: res.bot.publishAt || '20:00',
      publishMode: res.bot.publishMode || 'manual',
      publishChooseInCard: res.bot.publishChooseInCard !== false,
      reviewTtlMinutes: Number(res.bot.reviewTtlMinutes) > 0 ? Number(res.bot.reviewTtlMinutes) : 60,
      approvalTimeoutAction: res.bot.approvalTimeoutAction === 'publish' ? 'publish' : 'hold',
      // 时长/画幅没存过就是「跟随平台配置」，不要在这里补 30/9:16：
      // 补了就变成机器人级覆盖，平台以后改了这两项它不跟着变
      videoDuration: Number(res.bot.videoDuration) || 0,
      videoRatio: res.bot.videoRatio || '',
      preflightCheck: res.bot.preflightCheck !== false,
    })
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '读取机器人失败')
    void router.replace('/feishu-bot?tab=bots')
  } finally {
    loading.value = false
  }
}

const dirty = computed(() => {
  const b = bot.value
  if (!b) return false
  return JSON.stringify({
    autoGenerate: b.autoGenerate,
    requireApproval: b.requireApproval,
    triggerStatus: b.triggerStatus,
    avatarId: b.avatarId,
    voiceId: b.voiceId,
    cloneModelId: b.cloneModelId || '',
    platforms: b.platforms || [],
    publishTiming: b.publishTiming,
    publishAt: b.publishAt,
    publishMode: b.publishMode,
    publishChooseInCard: b.publishChooseInCard !== false,
    reviewTtlMinutes: Number(b.reviewTtlMinutes) > 0 ? Number(b.reviewTtlMinutes) : 60,
    approvalTimeoutAction: b.approvalTimeoutAction === 'publish' ? 'publish' : 'hold',
    videoDuration: Number(b.videoDuration) || 0,
    videoRatio: b.videoRatio || '',
    preflightCheck: b.preflightCheck !== false,
  }) !== JSON.stringify(draft)
})

async function save() {
  saving.value = true
  try {
    const saved = await botsApi.update(botId, {
      autoGenerate: draft.autoGenerate,
      requireApproval: draft.requireApproval,
      triggerStatus: draft.triggerStatus,
      avatarId: draft.avatarId,
      avatarUrl: draft.avatarUrl,
      avatarName: draft.avatarName,
      voiceId: draft.voiceId,
      voiceName: draft.voiceName,
      cloneModelId: draft.cloneModelId,
      platforms: draft.platforms,
      publishTiming: draft.publishTiming,
      publishAt: draft.publishAt,
      publishMode: draft.publishMode,
      publishChooseInCard: draft.publishChooseInCard,
      reviewTtlMinutes: draft.reviewTtlMinutes,
      approvalTimeoutAction: draft.approvalTimeoutAction,
      // 0 / '' 表示跟随平台配置（后端据此清掉机器人级覆盖）
      videoDuration: isManualFlow.value ? (draft.videoDuration || 0) : 0,
      videoRatio: isManualFlow.value ? (draft.videoRatio || '') : '',
      preflightCheck: draft.preflightCheck,
    })
    bot.value = saved
    ElMessage.success('自动化配置已保存')
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '保存失败')
  } finally {
    saving.value = false
  }
}

/* ---------- 生效切换 ---------- */

async function activate() {
  if (bot.value?.setupComplete === false) {
    ElMessage.warning('这是未保存的草稿：先回列表点「编辑配置」完成保存，再设为生效')
    return
  }
  const reviving = wsPaused.value
  try {
    const res = await botsApi.activate(botId)
    activeAppId.value = res?.activeAppId || bot.value?.appId || ''
    wsPaused.value = false
    ElMessage.success(`${reviving ? '已恢复' : '已启用'}「${bot.value?.name || ''}」${reviving ? '：长连接已重连' : ''}`)
    await load()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '启用失败')
  }
}

/* ---------- 运行 / 停止 / 测试 ---------- */

const running = ref(false)

function requireActive(): boolean {
  if (bot.value?.setupComplete === false) {
    ElMessage.warning('这是未保存的草稿：先回列表点「编辑配置」完成保存，再运行')
    return false
  }
  if (isActive.value) return true
  ElMessage.warning('这个机器人还没生效，先回列表点「启用」，再操作运行/停止')
  return false
}

async function runOnce() {
  if (!requireActive()) return
  running.value = true
  try {
    const res = await botsApi.run(botId)
    const table = res.table?.name ? `，台账「${res.table.name}」` : ''
    const written = Number(res.written || 0)
    const created = Number(res.created || 0)
    const pending = Number(res.pending || 0)
    if (created > 0) {
      ElMessage.success(`已写入台账 ${written} 行，生成 ${created} 条任务${table}`)
    } else if (pending > 0) {
      // 有商品待生成、但一条都没跑起来：说清是「抓不到」还是「写了没读到」，
      // 不要一律回「没有可生成的商品」——那会让人以为来源是空的。
      const why = res.message || (res.errors || [])[0] || '检查商品链接是否可抓取（1688 需扫码登录）、以及台账字段是否齐全'
      ElMessage.warning({ message: `商品库有 ${pending} 个待生成，但这轮没有生成任何任务：${why}`, duration: 10000, showClose: true, customClass: 'wide-message' })
    } else if (written > 0) {
      ElMessage.warning(`台账写了 ${written} 行，但没有一行被读回生成：检查「触发状态」是否与写入值一致${table}`)
    } else if (res.skipped) {
      ElMessage.warning(res.message || `本轮没有待生成商品${table}`)
    } else {
      ElMessage.warning(res.message || `本轮没有可生成的商品${table}：检查商品来源配置`)
    }
    await load()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '运行失败')
  } finally {
    running.value = false
  }
}

/* ---------- 连通性测试：两条流程都只依赖发布登录态 ---------- */

type CheckItem = { kind: string; platform: string; label: string; ok: boolean; reason: string; fix?: string; action?: 'login' }

const checking = ref(false)
const publishChecks = ref<CheckItem[]>([])

/** 采集平台只属于「爆款视频」页；这条自动化配置页只测发布平台 */
async function checkPublishConnectivity() {
  if (!requireActive()) return
  // 一个平台都没勾就别测了：空列表跑出来 items 为空，会被当成「全部通过」，
  // 反而给了一个假的绿灯（平台很多时候故意留空、交给飞书卡片里人选）
  const picked = [...draft.platforms]
  if (!picked.length) {
    publishChecks.value = []
    ElMessage.warning('还没选发布平台：先在下面「默认发布到」里勾一个再测（若只在飞书卡片里让人选，这里就没得测）')
    return
  }
  checking.value = true
  try {
    const res = await botsApi.connectivity(botId, {
      scope: 'publish',
      hotspotPlatforms: [],
      publishPlatforms: picked,
    })
    const items = res.items || []
    publishChecks.value = items
    if (!items.length) {
      ElMessage.warning('没有可测试的平台')
      return
    }
    const bad = items.filter((i) => !i.ok)
    if (!bad.length) ElMessage.success('发布平台全部可发布')
    else {
      // 需要登录的优先说，用户点一下就能去扫码；具体每个平台的原因看下面的明细列表
      const needLogin = bad.find((i) => i.action === 'login')
      ElMessage.warning(
        needLogin
          ? `${bad.length} 个平台连不通，其中「${needLogin.label}」需要登录：${needLogin.fix || '到设置页扫码登录'}`
          : `${bad.length} 个平台连不通：${bad.map((i) => i.label).join('、')}（原因见下方明细）`,
      )
    }
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '连通性测试失败')
  } finally {
    checking.value = false
  }
}

async function stopBot() {
  if (!requireActive()) return
  try {
    await ElMessageBox.confirm('停止机器人？正在跑的任务会继续到结束，但不再接受新任务。', '停止确认', {
      type: 'warning',
      confirmButtonText: '停止',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  await feishuApi.stopFeishuBot()
  await load() // 停止是持久标记，刷新后徽标变「已停止」，不会与「生效中」打架
  ElMessage.success('已停止：长连接已关闭，保存配置或「设为生效」可恢复')
}

async function testConnection() {
  if (!requireActive()) return
  try {
    const res: any = await feishuApi.testConnection()
    if (res?.ok) ElMessage.success(res.reason || '连接正常')
    else ElMessage.warning(res?.reason || '连接测试未通过')
  } catch {
    /* 拦截器已提示 */
  }
}

/* ---------- 台账 ---------- */

const verifyResult = ref('')

/**
 * 「打开」始终按当前机器人记录的 app_token + table_id 拼地址。
 * 老数据在「立即建表」时只更新了 tableUrl，bitableUrl 还停在上一张表，
 * 直接用它就会跳到已删除的旧台账；token 是建表/接管时都会写回的权威字段。
 */
function openTable() {
  const current = bot.value
  if (!current) return
  const url = current.bitableAppToken && current.bitableTableId
    ? `https://feishu.cn/base/${current.bitableAppToken}?table=${current.bitableTableId}`
    : current.bitableUrl
  if (url) openSafeUrl(url)
}

/* ---------- 人物 / 音色 ---------- */

function goMaterials() {
  void router.push({ path: '/character-reference', query: { view: 'character' } })
}

function pickAvatar(m: { id: string; name: string; preview?: string; url?: string }) {
  draft.avatarId = m.id
  draft.avatarName = m.name
  draft.avatarUrl = m.preview || m.url || ''
}

/** 角色参考库弹窗：选中的参考素材已经落进素材库，回到 store 里取完整字段 */
const avatarPickerVisible = ref(false)
function onAvatarPicked(option: { id: string; name: string; thumb: string; url: string }) {
  const material = appStore.materials.find((m) => m.id === option.id)
  pickAvatar(material ? { id: material.id, name: material.name, preview: material.preview, url: material.url } : option)
}

/** 下拉选择后回填名称与图片地址；清空表示不指定 */
function onAvatarChange(id: string) {
  if (!id) {
    pickAvatar({ id: '', name: '', url: '' })
    return
  }
  const m = avatars.value.find((x) => x.id === id)
  if (m) pickAvatar(m)
}

/** 当前音色对应的试听文件（只有 Kokoro 预设带样音） */
const currentVoice = computed(() => {
  if (!draft.voiceId?.startsWith('kokoro:')) return null
  const id = draft.voiceId.slice(7)
  return kokoroVoices.find((v) => v.id === id) || null
})

const audio = ref<HTMLAudioElement | null>(null)
/** 正在播的是哪一项：试听按钮挂在每个音色选项上，需要按 id 区分 */
const playingId = ref('')

/**
 * 试听：点哪个音色就放哪个的样音，跟「有没有选中」无关。
 * 同一个再点一次是暂停，换一个会先停掉上一个。
 */
function previewAudio(url: string, id: string) {
  if (!url) {
    ElMessage.warning('这一项没有样音文件，先上传或换一个音色')
    return
  }
  if (!audio.value) {
    audio.value = new Audio()
    audio.value.onended = () => (playingId.value = '')
    audio.value.onerror = () => {
      playingId.value = ''
      ElMessage.warning('试听失败：样音文件缺失或无法播放')
    }
  }
  if (playingId.value === id) {
    audio.value.pause()
    playingId.value = ''
    return
  }
  audio.value.pause()
  audio.value.src = url
  playingId.value = id
  void audio.value.play().catch(() => {
    playingId.value = ''
    ElMessage.warning('试听失败：样音文件缺失或浏览器拦截了自动播放')
  })
}

function previewKokoro(v: { id: string; file: string }) {
  previewAudio(v.file, `kokoro:${v.id}`)
}

function previewMaterial(m: { id: string; url?: string; preview?: string }) {
  previewAudio(String(m.url || m.preview || ''), `voice:${m.id}`)
}

onBeforeUnmount(() => {
  audio.value?.pause()
})

async function pickVoice(value: string) {
  if (!value) {
    draft.voiceId = ''
    draft.voiceName = ''
    return
  }
  draft.voiceId = value
  if (value.startsWith('kokoro:')) {
    const id = value.slice(7)
    draft.voiceName = kokoroVoices.find((v) => v.id === id)?.name || id
  } else if (value.startsWith('voice:')) {
    const id = value.slice(6)
    draft.voiceName = voiceMaterials.value.find((m) => m.id === id)?.name || id
  } else if (value.startsWith('clone:')) {
    const id = value.slice(6)
    draft.voiceName = cloneVoices.value.find((v) => v.id === id)?.name || id
  }
  // 选 Kokoro / 上传音色时把样音上传到克隆模型，换用厂商 voice_id
  if (draft.cloneModelId && /^(kokoro:|voice:|material:)/.test(value)) {
    const normalized = value.startsWith('voice:') ? `material:${value.slice(6)}` : value
    try {
      const created = await settingsApi.cloneVoice({ modelId: draft.cloneModelId, voice: normalized })
      draft.voiceId = `clone:${created.id}`
      draft.voiceName = created.name
      if (!cloneVoices.value.some((v) => v.id === created.id)) {
        cloneVoices.value.unshift({ id: created.id, name: created.name, source: 'local' })
      }
      ElMessage.success(`已上传样音并克隆音色：${created.name}`)
    } catch {
      ElMessage.warning('样音自动克隆失败，出片时会重试；请检查克隆模型的 Key 与实名状态')
    }
  }
  // 选中后停掉试听，避免「已经换了音色，耳朵里还是上一个」
  audio.value?.pause()
  playingId.value = ''
}

/* ---------- 发布 ---------- */

/**
 * 审批与视频规格只在「编辑配置 → 运行参数」里改（避免同一个值两处都能改、改完不知道哪边生效）。
 * 这里把这几个当前值汇总成一句话，页面仍然能一眼看到生效的是什么。
 */
const specSummary = computed(() => [
  draft.requireApproval ? '发布前需人工确认' : '生成后直接发布',
  `审批等待 ${draft.reviewTtlMinutes} 分钟`,
  draft.approvalTimeoutAction === 'publish' ? '超时按默认平台自动发布' : '超时挂起不发布',
  `视频 ${draft.videoDuration ? `${draft.videoDuration} 秒` : '时长跟随平台配置'}`,
  draft.videoRatio ? `${draft.videoRatio} 画幅` : '画幅跟随平台配置',
].join(' · '))

/** 平台选择提示：画幅收窄时把「只能发哪几个」写在旁边，别让人猜为什么灰了 */const publishPlatformHint = computed(() => {
  const allowed = platformsForRatio(draft.videoRatio)
  if (allowed.length >= 5) {
    return '卡片打开时默认勾选这些平台'
  }
  const names = allowed.map((p) => PLATFORM_NAMES[p]).join('、')
  return `当前画幅只能发 ${names}；发多个平台请用 9:16`
})

function togglePlatform(p: PublishPlatformId) {
  // 画幅不支持这个平台时直接拦下：置灰只是视觉，键盘/脚本仍可能触发 click
  if (!isPlatformAllowedForRatio(draft.videoRatio, p)) {
    const names = platformsForRatio(draft.videoRatio).map((x) => PLATFORM_NAMES[x]).join('、')
    ElMessage.warning(`当前画幅 ${draft.videoRatio || '9:16'} 只能发布到 ${names}，要发更多平台请改用 9:16`)
    return
  }
  const list = [...draft.platforms]
  const idx = list.indexOf(p)
  if (idx >= 0) list.splice(idx, 1)
  else list.push(p)
  draft.platforms = list
}

/**
 * 画幅一改，把默认平台里发不出去的剔掉。
 * 不剔的话保存后，卡片会用后端过滤结果，页面显示 5 个勾、实际只有 1 个生效，人对不上。
 */
watch(() => draft.videoRatio, (ratio) => {
  const allowed = platformsForRatio(ratio)
  const kept = draft.platforms.filter((p) => allowed.includes(p as PublishPlatformId))
  draft.platforms = kept.length ? kept : [allowed[0]]
})

function catLabel(value: string): string {
  return categories.value.find((c) => c.value === value)?.label || value
}

/**
 * 下一张台账表名：一天一张，名字只带日期。
 * 以后端算好的 nextTableName 为准，前端只做兜底，避免两边各算一遍算出不同的表名。
 */
const nextTableName = computed(() => {
  if (bot.value?.nextTableName) return bot.value.nextTableName
  const p2 = (n: number) => String(n).padStart(2, '0')
  const now = new Date()
  return `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}:${p2(now.getMinutes())} 带货台账`
})

onMounted(load)
</script>

<template>
  <div v-loading="loading" class="page bot-auto">
    <PageHeader :title="`${bot?.name || '机器人'} · 自动化配置`">
      <template #meta>
        <span class="chip">{{ catLabel(String(bot?.category || '')) }}</span>
        <span class="chip flow-chip">{{ flowLabel }}</span>
        <span :class="['chip', stateChip.cls]" :title="stateChip.tip">
          <span :class="['status-dot', stateChip.cls]" />
          {{ stateChip.label }}
        </span>
      </template>
      <template #actions>
        <el-button :icon="ArrowLeft" @click="router.push('/feishu-bot?tab=bots')">返回列表</el-button>
        <el-button v-if="!isActive || wsPaused" type="primary" @click="activate">
          {{ wsPaused ? '恢复机器人' : '设为生效' }}
        </el-button>
        <el-button :icon="VideoPlay" :loading="running" @click="runOnce">运行一次</el-button>
        <el-button :icon="Close" @click="stopBot">停止机器人</el-button>
        <el-button :icon="Refresh" @click="testConnection">测试连接</el-button>
      </template>
    </PageHeader>

    <!-- 商品来源固定是平台商品库，这里只读展示 + 入口 -->
    <section class="ba-sec">
      <div class="ba-head">
        <span class="ba-idx">01</span>
        <div>
          <div class="ba-title"><el-icon><Goods /></el-icon>商品来源</div>
          <p class="ba-sub">
            从<b>平台商品库</b>挑未出片商品，自动建台账、生成视频并回写状态。
          </p>
        </div>
        <div class="ba-head-acts">
          <el-button size="small" :icon="Goods" @click="router.push('/products')">打开商品库</el-button>
          <el-button size="small" type="primary" plain :icon="Setting" @click="goEditConfig">去编辑配置</el-button>
        </div>
      </div>
      <div class="ba-static ba-pool-static">
        <span class="ba-table-name">商品来自平台商品库</span>
        <span class="ba-hint">待生成 = 未出片商品；结果回写商品库。</span>
      </div>
    </section>

    <!-- 02 写入台账：配置在「编辑配置 → 写入台账」里，这里只读展示 + 入口 -->
    <section class="ba-sec">
      <div class="ba-head">
        <span class="ba-idx">02</span>
        <div>
          <div class="ba-title"><el-icon><Document /></el-icon>写入台账</div>
          <p class="ba-sub">
            一个商品一行，脚本、视频链接、发布结果都写回该行。
            {{ tableLinkReady
              ? '换表、校验列在「编辑配置 → 写入台账」。'
              : '还没建台账，去「编辑配置 → 写入台账」生成。' }}
          </p>
        </div>
        <div class="ba-head-acts">
          <el-button size="small" :icon="Files" :disabled="!tableLinkReady" @click="openTable">打开表格</el-button>
          <el-button size="small" type="primary" plain :icon="Setting" @click="goEditConfig">去编辑配置</el-button>
        </div>
      </div>
      <div class="ba-grid">
        <div class="ba-field">
          <label>当前台账</label>
          <div class="ba-static">
            <span class="ba-table-name">{{ bot?.tableName || '还没有台账文档（编辑配置里生成）' }}</span>
            <a v-if="tableLinkReady" class="ba-link" @click="openTable">打开</a>
          </div>
          <span class="ba-hint">下一张（跨天新建）：{{ nextTableName }}</span>
          <span v-if="verifyResult" class="ba-hint">{{ verifyResult }}</span>
        </div>
      </div>
      <div class="ba-flow">
        <span class="ba-flow-step">① 商品库挑「未生成」的商品</span>
        <span class="ba-flow-arrow">→</span>
        <span class="ba-flow-step">② 写进当天台账</span>
        <span class="ba-flow-arrow">→</span>
        <span class="ba-flow-step">③ 选人物图片/音色 → 脚本与成片</span>
        <span class="ba-flow-arrow">→</span>
        <span class="ba-flow-step">④ 回填台账与商品库 → 推审批卡</span>
      </div>
      <p class="ba-hint ba-flow-tip">由飞书菜单或「运行一次」触发；<b>一天一张</b>，跨天自动换新。</p>
    </section>

    <!-- 03 人物形象 -->
    <section class="ba-sec">
      <div class="ba-head">
        <span class="ba-idx">03</span>
        <div>
          <div class="ba-title"><el-icon><User /></el-icon>人物形象</div>
          <p class="ba-sub">出镜图片取自素材库人物形象。</p>
        </div>
      </div>
      <div class="ba-row">
        <span class="ba-label">出镜形象</span>
        <el-select
          :model-value="draft.avatarId"
          class="ba-select"
          clearable
          :placeholder="avatars.length ? '选择人物形象' : '素材库还没有人物形象'"
          popper-class="avatar-select-popper"
          @change="onAvatarChange"
        >
          <el-option v-for="m in avatars" :key="m.id" :label="m.name" :value="m.id">
            <div class="av-opt">
              <span class="av-opt-name">{{ m.name }}</span>
              <img class="av-opt-prev" :src="m.preview || m.url" alt="" />
            </div>
          </el-option>
          <!-- 空素材库也要能点开：否则用户看不到这是个下拉框 -->
          <el-option v-if="!avatars.length" label="还没有人物形象，点下面的链接去上传" value="__empty__" disabled />
        </el-select>
        <el-button class="ba-avatar-ref" @click="avatarPickerVisible = true">
          <el-icon><Collection /></el-icon>角色参考库
        </el-button>
      </div>
      <AvatarPickerDialog v-model="avatarPickerVisible" tab="reference" @pick="onAvatarPicked" />
      <p v-if="!avatars.length" class="ba-empty">
        素材库还没有人物图片，
        <a class="ba-link" @click="goMaterials">去角色参考库上传</a>。
      </p>
    </section>

    <!-- 04 音色 -->
    <section class="ba-sec">
      <div class="ba-head">
        <span class="ba-idx">04</span>
        <div>
          <div class="ba-title"><el-icon><Microphone /></el-icon>音色</div>
          <p class="ba-sub">可试听；不选用全局默认。</p>
        </div>
      </div>
      <div class="ba-grid">
        <div class="ba-field">
          <label>Kokoro 预设</label>
          <div class="ba-field-row">
            <el-select
              :model-value="draft.voiceId?.startsWith('kokoro:') ? draft.voiceId : ''"
              filterable
              clearable
              placeholder="搜索音色名 / 语言"
              popper-class="voice-select-popper"
              @change="pickVoice"
            >
              <el-option
                v-for="v in kokoroVoices"
                :key="v.id"
                :label="`${v.name} · ${v.langLabel} · ${v.gender}`"
                :value="`kokoro:${v.id}`"
              >
                <div class="vc-opt">
                  <span class="vc-opt-name">{{ v.name }} · {{ v.langLabel }} · {{ v.gender }}</span>
                  <!-- 试听挂在每一项上：不选中也能听，点它不会把这一项选上 -->
                  <button
                    type="button"
                    class="vc-opt-play"
                    :class="{ on: playingId === `kokoro:${v.id}` }"
                    @click.stop.prevent="previewKokoro(v)"
                  >
                    {{ playingId === `kokoro:${v.id}` ? '暂停' : '试听' }}
                  </button>
                </div>
              </el-option>
            </el-select>
          </div>
        </div>
        <div class="ba-field">
          <label>素材库音色</label>
          <el-select
            :model-value="draft.voiceId?.startsWith('voice:') ? draft.voiceId : ''"
            filterable
            clearable
            :disabled="!voiceMaterials.length"
            :placeholder="voiceMaterials.length ? '选择已上传的音色' : '素材库暂无音频音色'"
            popper-class="voice-select-popper"
            @change="pickVoice"
          >
            <el-option v-for="m in voiceMaterials" :key="m.id" :label="m.name" :value="`voice:${m.id}`">
              <div class="vc-opt">
                <span class="vc-opt-name">{{ m.name }}</span>
                <button
                  type="button"
                  class="vc-opt-play"
                  :class="{ on: playingId === `voice:${m.id}` }"
                  @click.stop.prevent="previewMaterial(m)"
                >
                  {{ playingId === `voice:${m.id}` ? '暂停' : '试听' }}
                </button>
              </div>
            </el-option>
          </el-select>
        </div>
        <div class="ba-field">
          <label>音色克隆模型</label>
          <ModelSelect v-model="draft.cloneModelId" type="voice-clone" placeholder="可选：样音自动上传克隆" clearable :show-hint="false" />
        </div>
        <div class="ba-field">
          <label>已克隆音色</label>
          <el-select
            :model-value="draft.voiceId?.startsWith('clone:') ? draft.voiceId : ''"
            filterable
            clearable
            :disabled="!cloneVoices.length"
            :placeholder="cloneVoices.length ? '选择该 Key 下的音色（含手动上传）' : '先在上方选音色克隆模型'"
            popper-class="voice-select-popper"
            @change="pickVoice"
          >
            <el-option v-for="v in cloneVoices" :key="v.id" :label="v.name" :value="`clone:${v.id}`">
              <span class="vc-opt-name">{{ v.name }}</span>
              <span class="vc-opt-meta">{{ v.source === 'system' ? '系统预置' : '克隆/手动上传' }}</span>
            </el-option>
          </el-select>
        </div>
      </div>
      <p class="ba-hint ba-hint-indent">
        当前音色：{{ draft.voiceName || '未指定（用全局默认）' }}
        <span v-if="currentVoice"> · 样音：{{ currentVoice.text }}</span>
      </p>
    </section>

    <!-- 05 发布 -->
    <section class="ba-sec">
      <div class="ba-head">
        <span class="ba-idx">05</span>
        <div>
          <div class="ba-title"><el-icon><Promotion /></el-icon>发布平台</div>
          <p class="ba-sub">平台与时机在飞书卡片里选，支持立即或定时。</p>
        </div>
        <div class="ba-head-acts">
          <el-button size="small" :loading="checking" @click="checkPublishConnectivity">
            测试连通性
          </el-button>
        </div>
      </div>
      <div class="ba-row">
        <span class="ba-label">默认发布到</span>
        <div class="ba-chips">
          <button
            v-for="p in ACTIVE_PLATFORMS"
            :key="p"
            type="button"
            class="ba-chip"
            :class="{ on: draft.platforms.includes(p), dim: !isPlatformAllowedForRatio(draft.videoRatio, p) }"
            :disabled="!isPlatformAllowedForRatio(draft.videoRatio, p)"
            @click="togglePlatform(p)"
          >
            {{ PLATFORM_NAMES[p] }}
          </button>
        </div>
        <span class="ba-hint">{{ publishPlatformHint }}</span>
      </div>
      <div class="ba-row">
        <span class="ba-label">人工确认与规格</span>
        <span class="ba-hint">
          {{ specSummary }}
          <a class="ba-link" @click="goEditConfig">到「编辑配置 → 运行参数」里改</a>
        </span>
      </div>
      <div class="ba-row">
        <span class="ba-label">平台/时机来源</span>
        <el-switch v-model="draft.publishChooseInCard" />
        <span class="ba-hint">
          {{ draft.publishChooseInCard
            ? '在卡片里选平台与时机'
            : '按下方固定配置发布，卡片只做确认' }}
        </span>
      </div>
      <template v-if="!draft.publishChooseInCard">
        <div class="ba-row">
          <span class="ba-label">发布时机</span>
          <el-radio-group v-model="draft.publishTiming" size="small">
            <el-radio-button value="now">立即发布</el-radio-button>
            <el-radio-button value="scheduled">定时发布</el-radio-button>
          </el-radio-group>
          <el-time-select
            v-if="draft.publishTiming === 'scheduled'"
            v-model="draft.publishAt"
            start="00:00"
            step="00:30"
            end="23:30"
            placeholder="20:00"
            class="ba-time"
          />
        </div>
        <div class="ba-row">
          <span class="ba-label">发布方式</span>
          <el-select v-model="draft.publishMode" size="small" class="ba-select">
            <el-option label="确认后手动回填链接" value="manual" />
            <el-option label="接口直发（自动发布）" value="auto" />
          </el-select>
        </div>
      </template>
      <div class="ba-row">
        <span class="ba-label">流程前检查</span>
        <el-switch v-model="draft.preflightCheck" />
        <span class="ba-hint">
          开跑前检测发布平台，失败可继续或中断。
        </span>
      </div>
      <div v-if="publishChecks.length" class="ba-check-list">
        <div v-for="item in publishChecks" :key="item.platform" class="ba-check" :class="item.ok ? 'ok' : 'bad'">
          <span class="ba-check-dot" />
          <span class="ba-check-name">{{ item.label }}</span>
          <span class="ba-check-msg">{{ item.reason }}</span>
          <span v-if="!item.ok && item.fix" class="ba-check-fix">{{ item.fix }}</span>
        </div>
      </div>
    </section>

    <div class="ba-foot">
      <span class="ba-foot-tip">
        <el-icon><ChatDotRound /></el-icon>
        {{ dirty ? '有未保存的修改' : '自动化配置已保存' }}
      </span>
      <div class="ba-foot-acts">
        <el-button @click="load">重置</el-button>
        <el-button type="primary" :disabled="!dirty" :loading="saving" @click="save">保存配置</el-button>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.ba-sec {
  padding: 18px 0;
  border-bottom: 1px solid $border-color;

  &:first-of-type {
    padding-top: 4px;
  }
}

.ba-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 14px;
}

.ba-idx {
  flex: 0 0 22px;
  font-family: $font-mono;
  font-size: 11px;
  line-height: 20px;
  color: rgba(var(--app-primary-rgb), 0.65);
}

.flow-chip {
  color: rgba(var(--app-primary-rgb), 0.9);
  background: rgba(var(--app-primary-rgb), 0.1);
}

.ba-flow-intro .ba-sub {
  margin-top: 6px;
}

/* 商品来源只读展示：一行放下「来自商品库 + 说明」，不再放表单 */
.ba-pool-static {
  margin-left: 34px;
  height: auto;
  padding: 8px 11px;
  gap: 10px;
  flex-wrap: wrap;
  border-style: solid;
}

.ba-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: $text-primary;

  .el-icon {
    font-size: 13px;
    color: $text-secondary;
  }
}

.ba-sub {
  margin: 3px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: $text-secondary;
}

.ba-head-acts {
  margin-left: auto;
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.ba-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding-left: 34px;
  margin-bottom: 12px;

  &:last-child {
    margin-bottom: 0;
  }
}

.ba-label {
  flex: 0 0 96px;
  font-size: 12px;
  color: $text-secondary;
}

.ba-hint {
  font-size: 11px;
  color: $text-disabled;
  line-height: 1.5;
}

.ba-note {
  margin: 0 0 12px;
  padding: 8px 12px;
  padding-left: 12px;
  margin-left: 34px;
  font-size: 11px;
  line-height: 1.7;
  color: $text-secondary;
  background: rgba(var(--app-primary-rgb), 0.06);
  border-left: 2px solid rgba(var(--app-primary-rgb), 0.5);
  border-radius: 0 $radius-md $radius-md 0;

  b {
    color: $text-primary;
  }
}

/* 自产自销四步：一眼看出「写进去的行会自己读回来」 */
.ba-flow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 0 0 6px 34px;
  font-size: 11px;
  color: $text-secondary;
}

.ba-flow-step {
  padding: 3px 8px;
  background: rgba(var(--app-primary-rgb), 0.08);
  border: 1px solid rgba(var(--app-primary-rgb), 0.18);
  border-radius: $radius-md;
  line-height: 1.5;
}

.ba-flow-arrow {
  color: $text-disabled;
}

.ba-flow-tip {
  display: block;
  margin-left: 34px;
  margin-bottom: 12px;
}

/* 连通性测试结果：一行一个平台，失败给修复建议 */
.ba-check-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 4px 0 0;
  padding-left: 34px;
}

.ba-check {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11px;
  line-height: 1.6;

  .ba-check-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex: 0 0 auto;
  }

  .ba-check-name {
    color: $text-primary;
  }

  .ba-check-msg {
    color: $text-secondary;
  }

  .ba-check-fix {
    color: $text-disabled;
  }

  &.ok .ba-check-dot {
    background: $success-color;
  }

  &.bad .ba-check-dot {
    background: $danger-color;
  }

  &.bad .ba-check-msg {
    color: $danger-color;
  }
}

.ba-hint-indent {
  margin: 0;
  padding-left: 34px;
}

.ba-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 20px;
  padding-left: 34px;
  margin-bottom: 12px;
}

.ba-field {
  display: flex;
  flex-direction: column;
  gap: 6px;

  label {
    font-size: 12px;
    color: $text-secondary;
  }

  :deep(.el-select),
  :deep(.el-input-number) {
    width: 100%;
  }
}

/* 下拉 + 右侧操作按钮（试听） */
.ba-field-row {
  display: flex;
  align-items: center;
  gap: 8px;

  :deep(.el-select) {
    flex: 1;
    min-width: 0;
  }
}

/* 人物下拉项：默认只有名字，悬停才出缩略图 */
.av-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.av-opt-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.av-opt-prev {
  width: 24px;
  height: 24px;
  border-radius: 4px;
  object-fit: cover;
  opacity: 0;
  transition: opacity $transition-fast;
}

.av-opt:hover .av-opt-prev {
  opacity: 1;
}

.ba-static {
  height: 32px;
  display: flex;
  align-items: center;
  padding: 0 11px;
  font-size: 12px;
  color: $text-secondary;
  border: 1px dashed $border-strong;
  border-radius: $radius-md;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 表文件 + 数据表两个下拉并排：选完文件和选表是两步，摆一起才看得出先后 */
.ba-adopt {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* 表格来源那一行：左边一句当前模式，右边是收起/展开高级项 */
.ba-mode {
  font-size: 12px;
  color: $text-secondary;
}

.ba-error {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: $danger-color;
}

.ba-link {
  color: $primary-color;
  cursor: pointer;
  text-decoration: none;

  &:hover {
    text-decoration: underline;
  }
}

.ba-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ba-chip {
  padding: 4px 12px;
  font-size: 12px;
  color: $text-secondary;
  background: rgba(255, 255, 255, 0.02);
  border: 1px solid $border-color;
  border-radius: 6px;
  cursor: pointer;
  transition: all $transition-fast;

  &.on {
    color: $primary-light;
    border-color: rgba(var(--app-primary-rgb), 0.6);
    background: rgba(var(--app-primary-rgb), 0.12);
  }

  &:hover {
    border-color: rgba(var(--app-primary-rgb), 0.4);
  }

  /* 画幅不支持的平台：置灰 + 删除线，明示「不是没做完，是这个尺寸发不上去」 */
  &.dim,
  &:disabled {
    opacity: 0.38;
    cursor: not-allowed;
    text-decoration: line-through;

    &:hover {
      border-color: $border-color;
    }
  }
}

.ba-time {
  width: 120px;
}

.ba-select {
  width: 200px;
}

.ba-ttl {
  width: 120px;
}

/* 人物形象 */
.ba-avatars {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding-left: 34px;
}

.ba-avatar {
  width: 92px;
  padding: 0;
  border: 1px solid $border-color;
  border-radius: $radius-md;
  background: rgba(255, 255, 255, 0.02);
  cursor: pointer;
  overflow: hidden;
  transition: all $transition-fast;

  img {
    display: block;
    width: 100%;
    height: 92px;
    object-fit: cover;
  }

  &.on {
    border-color: rgba(var(--app-primary-rgb), 0.7);
    box-shadow: 0 0 0 1px rgba(var(--app-primary-rgb), 0.4);
  }

  &:hover {
    border-color: rgba(var(--app-primary-rgb), 0.45);
  }
}

.ba-avatar-name {
  display: block;
  padding: 5px 6px;
  font-size: 10px;
  color: $text-secondary;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ba-avatar-none {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 92px;
  color: $text-disabled;
  background: rgba(255, 255, 255, 0.015);

  .el-icon {
    font-size: 22px;
  }

  .ba-avatar-name {
    padding: 6px 0 0;
  }
}

.ba-empty {
  margin: 0;
  padding-left: 34px;
  font-size: 11px;
  color: $text-disabled;
}

/* 吸底 */
.ba-foot {
  position: sticky;
  bottom: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 0;
  background: linear-gradient(180deg, rgba(0, 0, 0, 0), var(--app-bg, #0b0f19) 30%);
}

.ba-foot-tip {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: $text-disabled;
}

.ba-foot-acts {
  display: flex;
  gap: 8px;
}

@media (max-width: 1100px) {
  .ba-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .ba-label {
    flex-basis: 84px;
  }
}
</style>

<style lang="scss">
/*
 * 人物形象下拉的缩略图：选项渲染在 body 上的 popper 里，
 * 这里用 popper-class 单独兜一层，保证「平时只有名字，悬停才出缩略图」。
 */
.avatar-select-popper {
  .el-select-dropdown__item {
    height: auto;
    min-height: 30px;
    padding-top: 3px;
    padding-bottom: 3px;
  }

  .av-opt {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    height: 24px;
  }

  .av-opt-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .av-opt-prev {
    flex: 0 0 auto;
    width: 0;
    height: 24px;
    border-radius: 4px;
    object-fit: cover;
    opacity: 0;
    transition: width 0.15s ease, opacity 0.15s ease;
  }

  .el-select-dropdown__item:hover .av-opt-prev,
  .el-select-dropdown__item.is-hovering .av-opt-prev,
  .el-select-dropdown__item.hover .av-opt-prev {
    width: 24px;
    opacity: 1;
  }
}

/*
 * 音色下拉：每行右侧一个试听按钮，不选中也能听。
 * 按钮在 el-option 内部，必须吃掉点击事件，否则会顺带把这个音色选上。
 */
.voice-select-popper {
  .el-select-dropdown__item {
    height: auto;
    min-height: 32px;
    padding-top: 2px;
    padding-bottom: 2px;
  }

  .vc-opt {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    height: 28px;
  }

  .vc-opt-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .vc-opt-meta {
    flex: 0 0 auto;
    font-size: 11px;
    opacity: 0.62;
  }

  .vc-opt-play {
    flex: 0 0 auto;
    height: 22px;
    padding: 0 8px;
    font-size: 11px;
    line-height: 20px;
    color: var(--app-text-secondary);
    background: transparent;
    border: 1px solid var(--app-border-strong);
    border-radius: 4px;
    cursor: pointer;
    transition: color 0.15s ease, border-color 0.15s ease;

    &:hover {
      color: var(--app-primary);
      border-color: var(--app-primary);
    }

    &.on {
      color: var(--app-primary);
      border-color: var(--app-primary);
    }
  }
}
</style>
