<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  Plus, Delete, Edit, Connection, Setting, VideoCamera, Picture,
  ChatDotRound, Microphone, Headset, Key, Promotion, Link,
} from '@element-plus/icons-vue'
import { useAppStore, useAuthStore } from '@/stores'
import { useRoute } from 'vue-router'
import { generateId } from '@/utils/helpers'
import { settingsApi, authApi, audioApi, botsApi } from '@/utils/api'
import type { ModelConfig } from '@/types'
import { isStrictImageModel } from '@/utils/image-model-policy'
import {
  presetsForType,
  MODEL_PRESETS,
  durationCapabilityFromModel,
  durationCapabilityText,
  type ModelPreset,
  type PresetAuth,
  type PresetAuthMode,
} from '@/utils/modelPresets'
import PageHeader from '@/components/common/PageHeader.vue'
import AccountLoginCenter from '@/components/growth/AccountLoginCenter.vue'

const appStore = useAppStore()
const auth = useAuthStore()
const route = useRoute()

/* ============ 账号安全：修改密码（原独立页面已并入设置） ============ */
const pwFormRef = ref()
const pwLoading = ref(false)
const pwForm = reactive({ oldPassword: '', newPassword: '', confirmPassword: '' })

function validatePwConfirm(_rule: any, value: string, callback: any) {
  if (value !== pwForm.newPassword) callback(new Error('两次输入的新密码不一致'))
  else callback()
}

const pwRules = {
  oldPassword: [{ required: true, message: '请输入原密码', trigger: 'blur' }],
  newPassword: [
    { required: true, message: '请输入新密码', trigger: 'blur' },
    { min: 8, message: '新密码至少 8 位', trigger: 'blur' },
  ],
  confirmPassword: [
    { required: true, message: '请再次输入新密码', trigger: 'blur' },
    { validator: validatePwConfirm, trigger: 'blur' },
  ],
}

async function submitPassword() {
  const valid = await pwFormRef.value?.validate().catch(() => false)
  if (!valid) return
  pwLoading.value = true
  try {
    await auth.changePassword(pwForm.oldPassword, pwForm.newPassword)
    ElMessage.success('密码修改成功，其他设备已退出登录')
    pwForm.oldPassword = ''
    pwForm.newPassword = ''
    pwForm.confirmPassword = ''
    pwFormRef.value?.clearValidate()
  } catch (error: any) {
    // API 拦截器已弹错误提示
  } finally {
    pwLoading.value = false
  }
}

/** 密码强度：长度 + 字符类别综合评分（0-5），输入时实时反馈 */
const pwStrength = computed(() => {
  const v = pwForm.newPassword
  if (!v) return { score: 0, label: '' }
  let score = 0
  if (v.length >= 8) score++
  if (v.length >= 12) score++
  if (/[a-z]/.test(v) && /[A-Z]/.test(v)) score++
  if (/\d/.test(v)) score++
  if (/[^a-zA-Z0-9]/.test(v)) score++
  const labels = ['', '弱', '较弱', '中等', '较强', '强']
  return { score, label: labels[score] }
})

/* ============ 注销账号：需要密码验证，服务端删除整个租户库与文件 ============ */
const deleteBusy = ref(false)
async function deleteAccount() {
  if (auth.user?.role === 'owner' || auth.user?.role === 'admin') {
    ElMessage.warning('管理员账号不可注销')
    return
  }
  try {
    const { value } = await ElMessageBox.prompt(
      '注销后该账号的所有数据（含独立数据库、素材与成片）会被永久删除，无法恢复。请输入当前密码确认：',
      '注销账号',
      { inputType: 'password', inputPlaceholder: '当前密码', confirmButtonText: '继续', confirmButtonClass: 'el-button--danger' },
    )
    await ElMessageBox.confirm('这是最后一次确认，确定要永久注销吗？', '不可恢复', { type: 'warning' })
    deleteBusy.value = true
    await authApi.deleteAccount(value)
    await auth.logout()
    window.location.href = '/login'
  } catch (error: any) {
    // API 拦截器已弹错误提示；用户取消时静默处理
  } finally {
    deleteBusy.value = false
  }
}




/**
 * 只保留真正会被调用的模型类型。
 * 「文本模型（旧分类）」已并入语言模型、向量模型全项目无调用点，2026-12-07 从界面移除；
 * 后端仍保留这两个 type（`models.ts` 里 llm 找不到时回退 text），老记录不会因此报错。
 *
 * `short` 给左侧导航用：六个标题统一四个字，否则「语言」比其它短一半，
 * 后面的数字会被拉到不同位置，看着参差不齐（不要再用 label.replace('模型','') 现算）。
 */
const modelTypes: Array<{ value: ModelConfig['type']; label: string; short: string; icon: any; desc: string }> = [
  { value: 'video', label: '视频生成模型', short: '视频生成', icon: VideoCamera, desc: '视频创作/复刻出片必配；没配只能写脚本，不能出片' },
  { value: 'image', label: '图片生成模型', short: '图片生成', icon: Picture, desc: '仅限阿里云百炼 / 千问 AI 平台的 Qwen-Image 3.0/2.1、Wan2.7，以及火山方舟 Seedream 5.5/5.0/4.0；其他厂商模型不进入选择器' },
  { value: 'llm', label: '语言模型', short: '语言模型', icon: ChatDotRound, desc: '必配：商品识别、卖点/人群/痛点、钩子与脚本都靠它' },
  { value: 'tts', label: '语音合成模型', short: '语音合成', icon: Microphone, desc: '可选：本地配音/字幕旁白；云端视频模型自带配音时可不配' },
  { value: 'asr', label: '语音识别模型', short: '语音识别', icon: Headset, desc: '可选：视频复刻字幕、切片转写' },
  { value: 'voice-clone', label: '音色克隆模型', short: '音色克隆', icon: Promotion, desc: '配 Key 后列出该账号下的音色（含手动上传）；选 Kokoro 样音会自动上传克隆' },
]

const showModelDialog = ref(false)
const editingId = ref<string | null>(null)
const testingId = ref('')
const savingModel = ref(false)
/** 弹窗里「用地址+Key 拉模型列表」的状态 */
const discovering = ref(false)
const discoveredModels = ref<string[]>([])
const discoverHint = ref('')
const testingDraft = ref(false)
const activeModelType = ref<ModelConfig['type']>('video')
const modelForm = reactive<ModelConfig>({
  id: '',
  type: 'video',
  name: '',
  provider: '',
  apiUrl: '',
  apiKey: '',
  modelName: '',
  isDefault: false,
  isEnabled: true,
})

/* ============ 文件存储位置：客户自己填目录，留空用默认 ============ */
/**
 * 只给两个输入框（素材 / 视频），不再把 data/tenants/... 一串服务端绝对路径铺给客户看：
 * 那是部署细节，客户看不懂也不需要懂。要换到大容量磁盘就填绝对路径，
 * 留空即用安装目录里的默认位置。保存时后端会当场建目录 + 验可写，失败给明确原因。
 */
const storage = ref<{
  materialCustom: string
  videoCustom: string
  materialPath: string
  videoPath: string
  materialDefault: string
  videoDefault: string
} | null>(null)
const storageError = ref('')

const storageForm = reactive({ materialStoragePath: '', videoOutputPath: '' })
const savedStorage = reactive({ materialStoragePath: '', videoOutputPath: '' })
const savingStorage = ref(false)

const storageDirty = computed(
  () => storageForm.materialStoragePath !== savedStorage.materialStoragePath
    || storageForm.videoOutputPath !== savedStorage.videoOutputPath,
)

async function loadStorage() {
  try {
    const info = await settingsApi.storageInfo() as any
    storage.value = info
    storageError.value = ''
    storageForm.materialStoragePath = String(info.materialCustom || '')
    storageForm.videoOutputPath = String(info.videoCustom || '')
    savedStorage.materialStoragePath = storageForm.materialStoragePath
    savedStorage.videoOutputPath = storageForm.videoOutputPath
  } catch (error: any) {
    storageError.value = error?.message || '读取存储位置失败，请刷新重试'
  }
}

async function saveStorage() {
  if (savingStorage.value) return
  savingStorage.value = true
  try {
    const done = await appStore.updateSettings({
      materialStoragePath: storageForm.materialStoragePath.trim(),
      videoOutputPath: storageForm.videoOutputPath.trim(),
    })
    if (done) {
      ElMessage.success('已保存存储位置：之后新生成的文件会写到新目录')
      await loadStorage()
    }
  } finally {
    savingStorage.value = false
  }
}

const models = computed(() => appStore.settings.models)
const currentModelType = computed(() => modelTypes.find((mt) => mt.value === activeModelType.value))
const currentModels = computed(() => models.value.filter((m) => m.type === activeModelType.value))
/** 列表顺序：默认置顶 → 启用优先 → 其余按名称。装十几个模型时不用每次滚着找默认那一个 */
const sortedModels = computed(() => {
  const rank = (m: any) => (m.isDefault ? 0 : m.isEnabled ? 1 : 2)
  return [...currentModels.value].sort((a: any, b: any) =>
    rank(a) - rank(b) || String(a.name || '').localeCompare(String(b.name || ''), 'zh'))
})
/** 弹窗里当前选的类型名（用于「已获取 N 个语言模型」这类提示） */
const formTypeLabel = computed(() => modelTypes.find((mt) => mt.value === modelForm.type)?.label || '模型')

/** 图片模型只保留严格白名单厂商；其他厂商预设不再展示，避免配了也用不了 */
const STRICT_IMAGE_PRESET_KEYS = new Set(['aliyun-image', 'qianwenai-image', 'volcengine-image'])
/** 当前模型类型可用的厂商预设（API 地址内置，选平台即自动填） */
const availablePresets = computed(() => {
  const list = presetsForType(modelForm.type)
  return modelForm.type === 'image'
    ? list.filter((preset) => STRICT_IMAGE_PRESET_KEYS.has(preset.key))
    : list
})
/** 当前选中的预设 key，用于下拉回显 */
const selectedPresetKey = ref('')
const selectedPreset = computed(() => findPreset(selectedPresetKey.value))

/**
 * 当前鉴权方式：优先取预设，其次取已保存的 params.authMode（编辑旧模型、预设没匹配上时也能正确提示）。
 * 签名类接口（TC3 / JWT / OAuth / HMAC）没有「列模型」接口，隐藏获取按钮，避免用户反复试。
 */
const AUTH_FALLBACK: Record<PresetAuthMode, PresetAuth> = {
  bearer: { mode: 'bearer', label: 'API Key', placeholder: 'sk-... / 控制台创建的 API Key', supportsDiscovery: true },
  tc3: { mode: 'tc3', label: '签名凭证', placeholder: 'SecretId:SecretKey', supportsDiscovery: false },
  kling: { mode: 'kling', label: '签名凭证', placeholder: 'AccessKey:SecretKey', supportsDiscovery: false },
  baidu: { mode: 'baidu', label: '签名凭证', placeholder: 'APIKey:SecretKey', supportsDiscovery: false },
  xfyun: { mode: 'xfyun', label: '签名凭证', placeholder: 'APPID:APIKey:APISecret', supportsDiscovery: false },
}
const currentAuthMode = computed<PresetAuthMode>(() => {
  if (selectedPreset.value?.auth) return selectedPreset.value.auth.mode
  const mode = String(modelForm.params?.authMode || '')
  return (['bearer', 'tc3', 'kling', 'baidu', 'xfyun'].includes(mode) ? mode : 'bearer') as PresetAuthMode
})
const authHint = computed<PresetAuth>(() => selectedPreset.value?.auth ?? AUTH_FALLBACK[currentAuthMode.value])
const canDiscover = computed(() => authHint.value.supportsDiscovery !== false)
const presetDocs = computed(() => selectedPreset.value?.docs || '')
/** 天翼AI（星辰 MaaS）：只填 API Key 就能调；X-APP-ID 只有部分账号要求，按需补 */
const needsAppId = computed(() => modelForm.provider === 'teleai'
  || /teleai\.com\.cn$/i.test(String(modelForm.apiUrl || '').replace(/^https?:\/\//i, '').split('/')[0]))
const modelAppId = computed({
  get: () => String(modelForm.params?.appId || ''),
  set: (value: string) => {
    const next = { ...(modelForm.params || {}) }
    const trimmed = String(value || '').trim()
    if (trimmed) next.appId = trimmed
    else delete next.appId
    modelForm.params = next
  },
})
/**
 * 参考图字段名：图生图 / 主体注入类模型的图片入参字段（image、images、subject_image…）。
 * 各家字段名不统一，留空即视为「该模型只做文生图」——一键生图会直接提示换模型，
 * 而不是把一个猜出来的字段塞给上游换回 400。
 */
const modelReferenceField = computed({
  get: () => String(modelForm.params?.referenceField || ''),
  set: (value: string) => {
    const next = { ...(modelForm.params || {}) }
    const trimmed = String(value || '').trim()
    if (trimmed) next.referenceField = trimmed
    else delete next.referenceField
    modelForm.params = next
  },
})
/** 音色克隆模型拉的不是「模型名」，而是该 Key 下的音色列表 */
const discoverLabel = computed(() => modelForm.type === 'voice-clone' ? '获取音色' : '获取模型')

function findPreset(key: string): ModelPreset | undefined {
  return MODEL_PRESETS.find((p) => p.key === key && (p.types as string[]).includes(modelForm.type))
}

/** 选厂商预设：自动填服务商、API 地址与协议参数；模型名不预置，留空由「获取模型」拉取或手填 */
function onPresetChange(key: string) {
  const preset = findPreset(key)
  if (!preset) return
  modelForm.provider = preset.provider
  modelForm.apiUrl = preset.apiUrl
  // 不再把预设示例模型名写进模型名称：选完预设后留空，避免把文档示例名当成可用模型直接保存
  modelForm.modelName = ''
  // 把时长能力写进 params：为 0 时删除，避免给非视频模型留下无用字段
  const params: Record<string, any> = { ...(modelForm.params || {}) }
  // 协议标记与接口路径由预设负责：先清掉，避免从阿里云切到火山方舟后残留 dashscope 协议
  // （同理，切走天翼AI 后不能留下 chatPath=completions / imageProtocol=teleai 污染别家）
  for (const key of [
    'videoProtocol', 'speechProtocol', 'asrProtocol', 'authMode',
    'speechPath', 'transcribePath', 'submitPath', 'queryPath', 'chatPath', 'imagePath',
    'imageField', 'imagesField', 'sizeField', 'sizeFormat', 'imageProtocol', 'apiModel', 'referenceField',
    'voiceIdField', 'videoQueryMethod', 'videoQueryIdField',
    'voiceCloneProtocol', 'voiceListPath', 'voiceUploadPath', 'voiceClonePath',
    'ratio', 'quality', 'resolution', 'sampleRate', 'taskId', 'pollTimeoutMs', 'extraBody',
    'omitN', 'omitResponseFormat', 'imageFieldArray', 'referenceProtocol',
  ]) {
    delete params[key]
  }
  if (preset.params) Object.assign(params, preset.params)
  // 鉴权方式决定后端用哪种签名：Bearer / TC3 / JWT / OAuth / HMAC
  if (preset.auth) params.authMode = preset.auth.mode
  if (preset.duration) {
    params.durationMin = preset.duration.min
    params.durationMax = preset.duration.max
    if (preset.duration.options?.length) params.durationOptions = preset.duration.options
    else delete params.durationOptions
  } else {
    delete params.durationMin
    delete params.durationMax
    delete params.durationOptions
  }
  // 图片模型：预设决定参考图走 JSON image 数组还是 multipart edits。
  // 选了不带协议的预设（比如万相纯文生图）就清掉旧值，避免残留上一次的编辑端点。
  if (modelForm.type === 'image') {
    if (preset.imageProtocol) {
      params.editMode = preset.imageProtocol.editMode
      params.editPath = preset.imageProtocol.editPath
      if (preset.imageProtocol.imageField) params.imageField = preset.imageProtocol.imageField
      else delete params.imageField
    } else {
      delete params.editMode
      delete params.editPath
      delete params.imageField
    }
  }
  modelForm.params = params
  discoveredModels.value = []
  discoverHint.value = preset.note || ''
}

/* 图片模型的参考图协议由「厂商预设」决定并写入 params，表单不再暴露协议/路径/字段，
   避免用户把 JSON 接口配成 multipart 后只能在生成时才报错。 */

/** 视频模型卡片上展示时长能力（来自 preset 写入的 params 或按 provider+模型名反查预设表） */
function modelDurationText(model: ModelConfig): string {
  return durationCapabilityText(durationCapabilityFromModel(model))
}

/** 新增/编辑时回显厂商预设：按 provider + apiUrl 匹配，匹配不到留空（手填模型） */
function syncPresetKey() {
  const match = availablePresets.value.find(
    (p) => p.provider === modelForm.provider && p.apiUrl === modelForm.apiUrl,
  )
  selectedPresetKey.value = match?.key || ''
}

/** 模型体检：代码里真的会调用的类型 + 是否已配置，避免用户配了「用不到」的类型却缺了必配的 */
const MODEL_CHECKS: Array<{ type: ModelConfig['type']; label: string; required: boolean; usage: string }> = [
  { type: 'llm', label: '语言模型', required: true, usage: '商品识别 / 卖点 / 人群 / 钩子 / 脚本' },
  { type: 'video', label: '视频生成模型', required: true, usage: '视频创作、复刻出片' },
  { type: 'tts', label: '语音合成模型', required: false, usage: '本地配音、字幕与漫剧旁白；云端视频模型自带配音时可不配' },
  { type: 'asr', label: '语音识别模型', required: false, usage: '视频复刻字幕、切片转写' },
  { type: 'image', label: '图片生成模型', required: false, usage: '角色参考库一键生图 / 服装拆解、漫剧分镜、本地视频兜底素材；仅限百炼 / 千问 AI 平台 / 火山方舟白名单模型' },
]
const modelChecks = computed(() => MODEL_CHECKS.map((item) => {
  // 文本模型与语言模型互通，体检时合并计数
  const types = item.type === 'llm' ? ['llm', 'text'] : [item.type]
  const list = models.value.filter((m) => types.includes(m.type))
  const enabled = list.filter((m) => m.isEnabled !== false && String(m.apiUrl || '').trim())
  return { ...item, count: list.length, ready: enabled.length > 0 }
}))
const missingRequired = computed(() => modelChecks.value.filter((m) => m.required && !m.ready))

onMounted(async () => {
  // 等后端设置加载完再同步表单，否则表单会被旧值覆盖
  await appStore.loadFromBackend()
  syncRetention()
  syncMediaPolicy()
  syncNotify()
  void loadNotifyBots()
  void loadStorage()
  scrollToAnchor()
  // 创作页「还差一个语言模型」会带 ?addModel=llm 跳过来：落地直接开添加弹窗
  const addType = String(route.query.addModel || '')
  if (addType) {
    // 只认还在界面上暴露的类型：?addModel=text 这类旧链接回落到语言模型
    const type = (modelTypes.some((mt) => mt.value === addType) ? addType : 'llm') as ModelConfig['type']
    activeModelType.value = type
    requestAnimationFrame(() => openAdd(type))
  }
})

/** 从别的页面带锚点跳过来（例如「采集内核未登录 → 去登录」），滚到对应区块 */
function scrollToAnchor() {
  const id = String(route.hash || '').replace(/^#/, '')
  if (!id) return
  requestAnimationFrame(() => {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  })
}

// 已在本页时从铃铛等处带 hash 跳转，路由组件不会重新挂载，需要单独监听
watch(() => route.hash, () => scrollToAnchor())

/* ============ 爆款库保留天数：独立保存，不和应用设置混在一张表单里 ============ */
const retentionDays = ref(7)
const savedRetention = ref(7)
const savingRetention = ref(false)

function syncRetention() {
  const days = Math.min(30, Math.max(1, Number(appStore.settings.trendRetentionDays) || 7))
  retentionDays.value = days
  savedRetention.value = days
}

async function saveRetention() {
  if (savingRetention.value) return
  savingRetention.value = true
  try {
    const done = await appStore.updateSettings({ trendRetentionDays: retentionDays.value })
    if (done) {
      ElMessage.success(`已设为保留 ${retentionDays.value} 天，超期记录会在下次清理时删除`)
      syncRetention()
    }
  } finally {
    savingRetention.value = false
  }
}

/* ============ 成片保留天数 / 视频链接有效期：与上面同一张卡片，独立保存 ============ */
const videoRetentionDays = ref(30)
const savedVideoRetention = ref(30)
const fileUrlTtlHours = ref(24)
const savedFileUrlTtl = ref(24)
const savingMediaPolicy = ref(false)

function syncMediaPolicy() {
  const s = appStore.settings
  const days = Math.min(365, Math.max(1, Number(s.videoRetentionDays) || 30))
  const hours = Math.min(720, Math.max(1, Number(s.fileUrlTtlHours) || 24))
  videoRetentionDays.value = days
  savedVideoRetention.value = days
  fileUrlTtlHours.value = hours
  savedFileUrlTtl.value = hours
}

const mediaPolicyDirty = computed(
  () => videoRetentionDays.value !== savedVideoRetention.value || fileUrlTtlHours.value !== savedFileUrlTtl.value,
)

async function saveMediaPolicy() {
  if (savingMediaPolicy.value) return
  savingMediaPolicy.value = true
  try {
    const done = await appStore.updateSettings({
      videoRetentionDays: videoRetentionDays.value,
      fileUrlTtlHours: fileUrlTtlHours.value,
    })
    if (done) {
      ElMessage.success(`已保存：成片保留 ${videoRetentionDays.value} 天，链接有效期 ${fileUrlTtlHours.value} 小时`)
      syncMediaPolicy()
    }
  } finally {
    savingMediaPolicy.value = false
  }
}

/* ============ 飞书通知：任务失败/完成推到群里，后台运行也能收到 ============ */
const notifyForm = reactive({
  channel: 'webhook' as 'webhook' | 'app' | 'both',
  webhook: '',
  secret: '',
  botId: '',
  receiveId: '',
  receiveType: 'open_id' as 'open_id' | 'chat_id',
  onTaskFailed: true,
  onTaskCompleted: false,
})
const savedNotify = reactive({ ...notifyForm })
const savingNotify = ref(false)
const testingNotify = ref(false)

/** 通知可选的机器人：只用已保存完成、且有 App ID 的，草稿机器人发不出消息 */
const notifyBots = ref<Array<{ id: string; name: string; appId: string; openId: string }>>([])
const notifyBotsLoading = ref(false)

async function loadNotifyBots() {
  notifyBotsLoading.value = true
  try {
    const res = await botsApi.list()
    notifyBots.value = (res.items || [])
      .filter((b) => b.setupComplete !== false && b.appId)
      .map((b) => ({ id: b.id, name: b.name, appId: b.appId, openId: b.openId || '' }))
  } catch {
    notifyBots.value = []
  } finally {
    notifyBotsLoading.value = false
  }
}

function syncNotify() {
  const s = appStore.settings as Record<string, any>
  notifyForm.channel = s.notifyChannel === 'app' ? 'app' : s.notifyChannel === 'both' ? 'both' : 'webhook'
  notifyForm.webhook = String(s.notifyFeishuWebhook || '')
  notifyForm.secret = String(s.notifyFeishuSecret || '')
  notifyForm.botId = String(s.notifyBotId || '')
  notifyForm.receiveId = String(s.notifyReceiveId || '')
  notifyForm.receiveType = s.notifyReceiveType === 'chat_id' ? 'chat_id' : 'open_id'
  notifyForm.onTaskFailed = s.notifyOnTaskFailed !== false
  notifyForm.onTaskCompleted = s.notifyOnTaskCompleted === true
  Object.assign(savedNotify, notifyForm)
}

const notifyDirty = computed(() => (
  notifyForm.channel !== savedNotify.channel
  || notifyForm.webhook !== savedNotify.webhook
  || notifyForm.secret !== savedNotify.secret
  || notifyForm.botId !== savedNotify.botId
  || notifyForm.receiveId !== savedNotify.receiveId
  || notifyForm.receiveType !== savedNotify.receiveType
  || notifyForm.onTaskFailed !== savedNotify.onTaskFailed
  || notifyForm.onTaskCompleted !== savedNotify.onTaskCompleted
))

async function saveNotify() {
  if (savingNotify.value) return
  savingNotify.value = true
  try {
    const done = await appStore.updateSettings({
      notifyChannel: notifyForm.channel,
      notifyFeishuWebhook: notifyForm.webhook.trim(),
      notifyFeishuSecret: notifyForm.secret.trim(),
      notifyBotId: notifyForm.botId,
      notifyReceiveId: notifyForm.receiveId.trim(),
      notifyReceiveType: notifyForm.receiveType,
      notifyOnTaskFailed: notifyForm.onTaskFailed,
      notifyOnTaskCompleted: notifyForm.onTaskCompleted,
    })
    if (done) {
      ElMessage.success('通知设置已保存')
      syncNotify()
    }
  } finally {
    savingNotify.value = false
  }
}

async function testNotify() {
  if (testingNotify.value) return
  if (notifyForm.channel === 'webhook' && !notifyForm.webhook.trim()) {
    ElMessage.warning('先填飞书群机器人的 webhook 地址')
    return
  }
  testingNotify.value = true
  try {
    await settingsApi.testNotify({
      channel: notifyForm.channel,
      webhook: notifyForm.webhook.trim(),
      secret: notifyForm.secret.trim(),
      botId: notifyForm.botId,
      receiveId: notifyForm.receiveId.trim(),
      receiveType: notifyForm.receiveType,
    })
    ElMessage.success('测试消息已发送，请查看飞书')
  } catch (error) {
    // 拦截器已把后端中文原因弹出来，这里不重复
  } finally {
    testingNotify.value = false
  }
}

/* ============ 应用设置脏检查已随表单一并下线（只剩保留策略，各自独立保存） ============ */

function resetDiscover() {
  discovering.value = false
  testingDraft.value = false
  discoveredModels.value = []
  discoverHint.value = ''
}

function openAdd(type?: ModelConfig['type']) {
  editingId.value = null
  const nextType = type || activeModelType.value
  // 该类型还没有模型时默认勾上「设为默认」：第一个模型就该直接可用，
  // 否则用户会在创作时收到「未配置文本模型」的报错，回头还找不到原因
  const isFirstOfType = !models.value.some((m) => m.type === nextType)
  Object.assign(modelForm, {
    id: '',
    type: nextType,
    name: '',
    provider: '',
    apiUrl: '',
    apiKey: '',
    modelName: '',
    params: {},
    isDefault: isFirstOfType,
    isEnabled: true,
  })
  resetDiscover()
  syncPresetKey()
  snapshotModelForm()
  showModelDialog.value = true
}

/** 新增态切换类型时重算「是否该类第一个模型」，编辑态不动用户已保存的勾选 */
function onModelTypeChange(type: ModelConfig['type']) {
  // 类型一变，之前按旧类型拉到的模型列表和预设就都不适用了：留着会让用户
  // 在「图片生成」下选到刚才拉的语言模型，保存后生成必报错。
  resetDiscover()
  selectedPresetKey.value = ''
  modelForm.modelName = ''
  if (editingId.value) return
  modelForm.isDefault = !models.value.some((m) => m.type === type)
}

function openEdit(model: ModelConfig) {
  editingId.value = model.id
  Object.assign(modelForm, { ...model })
  resetDiscover()
  syncPresetKey()
  snapshotModelForm()
  showModelDialog.value = true
}

/**
 * 按 API 地址 + 密钥拉服务商的可用模型。
 * 兼容 OpenAI 兼容网关（GET /v1/models）、Gemini 与 Ollama，失败时提示手填。
 */
async function fetchModelList() {
  if (!modelForm.apiUrl.trim()) return ElMessage.warning('请先填写 API 地址')
  if (!canDiscover.value) return ElMessage.warning(`${currentAuthMode.value === 'bearer' ? '该服务商' : '签名鉴权'}不支持列举模型，请直接填写模型名称`)
  if (discovering.value) return
  discovering.value = true
  discoverHint.value = ''
  try {
    const res: any = await settingsApi.discoverModels({
      apiUrl: modelForm.apiUrl.trim(),
      apiKey: modelForm.apiKey.trim(),
      provider: modelForm.provider.trim(),
      // 后端按所选类型过滤：语言模型下不会再混进 tts / 图片 / 向量模型
      type: modelForm.type,
      // 编辑态密钥框里是掩码：带上模型 id，后端会用已保存的密钥去鉴权
      modelId: editingId.value || undefined,
    })
    const idOf = (m: any) => String(typeof m === 'string' ? m : m?.id || '').trim()
    const list: string[] = (Array.isArray(res?.models) ? res.models : []).map(idOf).filter(Boolean)
    // 图片模型再按三图白名单过滤一次：服务商可能同时返回纯文生图 / 单图编辑模型
    const strictList = modelForm.type === 'image'
      ? list.filter((name) => isStrictImageModel({ apiUrl: modelForm.apiUrl, modelName: name }))
      : list
    discoveredModels.value = [...new Set(strictList)]
    if (!discoveredModels.value.length) {
      discoverHint.value = modelForm.type === 'image'
        ? '该服务商没有返回严格白名单内的图片模型（qwen-image-3.0 / 2.1、wan2.7-image、doubao-seedream-5.5 / 5.0 / 4.0）'
        : '服务商没有返回模型名，请手动填写'
      return
    }
    if (discoveredModels.value.length === 1) modelForm.modelName = discoveredModels.value[0]
    else if (!discoveredModels.value.includes(modelForm.modelName.trim())) modelForm.modelName = ''
    if (modelForm.type === 'voice-clone') {
      discoverHint.value = `已获取 ${discoveredModels.value.length} 个音色（含手动上传的克隆音色），可在下拉里选`
      return
    }
    const count = discoveredModels.value.length
    const level = String(res?.filterLevel || (res?.filteredByType === false ? 'none' : 'exact'))
    const hiddenByType = Number(res?.hiddenByType || 0)
    const hiddenThreeD = Number(res?.hiddenThreeD || 0)
    const parts: string[] = []
    if (level === 'none') {
      // 没有类型接口就不猜：全量给出，由用户确认，绝不让真实存在的模型被藏起来
      parts.push(`该服务商没有按类型查询模型的接口，已列出全部 ${count} 个，请按名字确认`)
    } else {
      parts.push(`已获取 ${count} 个${formTypeLabel.value}${level === 'coarse' ? '（服务商只区分到模态级，可能含相邻类型）' : '（服务商接口按类型返回）'}`)
      if (hiddenByType > 0) parts.push(`已隐藏 ${hiddenByType} 个类型不符的模型`)
    }
    if (hiddenThreeD > 0) parts.push(`已过滤 ${hiddenThreeD} 个 3D 生成模型（如 Seed3D / Hyper3D），图片接口用不了`)
    discoverHint.value = parts.join('；')
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    discovering.value = false
  }
}

/** 弹窗里直接测当前填写值，不用先保存 */
async function testDraft() {
  if (!modelForm.apiUrl.trim()) return ElMessage.warning('请先填写 API 地址')
  if (!modelForm.modelName.trim()) return ElMessage.warning('请先填写模型名称')
  if (testingDraft.value) return
  testingDraft.value = true
  try {
    const res: any = await settingsApi.testModel({
      type: modelForm.type,
      provider: modelForm.provider.trim(),
      apiUrl: modelForm.apiUrl.trim(),
      apiKey: modelForm.apiKey.trim(),
      modelName: modelForm.modelName.trim(),
      params: modelForm.params || {},
      modelId: editingId.value || undefined,
    })
    const message = String(res?.message || '接口连通')
    // 后端已经用 ok 表达结论（401/403/额度不足都是 ok:false），
    // 不要再按文案里有没有「鉴权」二次猜测——那会把成功结果染成警告色。
    if (res?.ok) ElMessage.success(message)
    else ElMessage.warning(message)
  } catch (error) {
    console.error(error)
  } finally {
    testingDraft.value = false
  }
}

/* ============ 模型表单脏检查：未保存内容在关闭/切换前确认 ============ */
const modelFormSnapshot = ref('')

function snapshotModelForm() {
  modelFormSnapshot.value = JSON.stringify(modelForm)
}

const modelFormDirty = computed(
  () => modelFormSnapshot.value !== '' && JSON.stringify(modelForm) !== modelFormSnapshot.value,
)

/** 关闭弹窗（取消按钮 / ESC / 点遮罩）前确认未保存内容 */
async function cancelModelDialog() {
  if (modelFormDirty.value) {
    try {
      await ElMessageBox.confirm('当前模型配置尚未保存，确定放弃修改吗？', '未保存的修改', {
        type: 'warning',
        confirmButtonText: '放弃修改',
        cancelButtonText: '继续编辑',
      })
    } catch {
      return // 继续编辑，不关闭
    }
  }
  showModelDialog.value = false
}

/** 切换模型类型前，若表单有未保存内容则确认 */
async function switchModelType(type: ModelConfig['type']) {
  if (type === activeModelType.value) return
  if (showModelDialog.value && modelFormDirty.value) {
    try {
      await ElMessageBox.confirm('当前模型配置尚未保存，切换类型将丢失修改，确定吗？', '未保存的修改', {
        type: 'warning',
        confirmButtonText: '放弃并切换',
        cancelButtonText: '取消',
      })
    } catch {
      return
    }
  }
  activeModelType.value = type
}

async function saveModel() {
  // 名称字段已去掉：卡片标题直接用模型名称，避免「名称」和「模型名称」两份信息互相打架
  const displayName = modelForm.modelName.trim()
  if (!modelForm.apiUrl.trim() || !displayName) {
    ElMessage.warning('请填写 API 地址与模型名称')
    return
  }
  if (savingModel.value) return // 防重复提交
  savingModel.value = true
  try {
    const payload: ModelConfig = { ...modelForm, name: displayName, id: editingId.value || generateId('model_') }
    // 后端写成功才会返回 true，失败时不弹成功提示
    const ok = editingId.value
      ? await appStore.updateModel(editingId.value, payload)
      : await appStore.addModel(payload)
    if (!ok) return
    if (payload.isDefault) await appStore.setDefaultModel(payload.type, payload.id)
    showModelDialog.value = false
    ElMessage.success('模型配置已保存')
  } finally {
    savingModel.value = false
  }
}

async function removeModel(model: ModelConfig) {
  try {
    await ElMessageBox.confirm(`确定删除模型「${model.name}」吗？`, '删除确认', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  // deleteModel 内部调用 settingsApi.deleteModel，这里不再重复请求
  const ok = await appStore.deleteModel(model.id)
  if (!ok) return
  ElMessage.success('已删除')
}

async function testModel(model: ModelConfig) {
  testingId.value = model.id
  try {
    // 列表接口只回掩码密钥：带上 modelId，后端用库里已保存的 Key 去探活，
    // 用户不必为了点一下「测试连接」重新粘贴一次密钥
    await settingsApi.testModel({
      type: model.type,
      provider: model.provider,
      apiUrl: model.apiUrl,
      apiKey: model.apiKey.includes('•') ? '' : model.apiKey,
      modelName: model.modelName,
      modelId: model.id,
    })
    ElMessage.success(`「${model.name}」连接测试成功`)
  } catch (error: any) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    testingId.value = ''
  }
}

/** 用真实模型试听一次 TTS；没有配置模型时后端会明确报错 */
async function tryTts(model: ModelConfig) {
  try {
    const { value } = await ElMessageBox.prompt('输入要合成的文本', '语音合成试听', {
      inputValue: '欢迎使用 AI 带货工作台',
    })
    const res = await audioApi.tts({ text: value, modelId: model.id })
    const audio = new Audio(res.url)
    await audio.play()
    ElMessage.success('试听已开始')
  } catch (error: any) {
    if (error !== 'cancel' && error !== 'close') {
      // API 拦截器已弹错误提示
    }
  }
}

/** 上传一段音频，用真实 ASR 模型转写，结果只来自模型返回 */
function tryAsr(model: ModelConfig) {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'audio/*'
  input.onchange = async () => {
    const file = input.files?.[0]
    if (!file) return
    try {
      const res = await audioApi.asr(file, model.id)
      await ElMessageBox.alert(res.text || '（模型没有返回文本）', '转写结果')
    } catch (error: any) {
      // API 拦截器已弹错误提示
    }
  }
  input.click()
}

/* ---------- 设置页吸顶目录 ---------- */
const navItems = [
  { id: 'models', label: '大模型配置' },
  { id: 'claw-login', label: '账号登录' },
  { id: 'app-settings', label: '应用设置' },
  { id: 'notify', label: '飞书通知' },
  { id: 'password', label: '账号安全' },
]
const activeSection = ref('models')
let navObserver: IntersectionObserver | null = null

function scrollToSection(id: string) {
  const el = document.getElementById(id)
  if (!el) return
  const top = el.getBoundingClientRect().top + window.scrollY - 92
  window.scrollTo({ top, behavior: 'smooth' })
  activeSection.value = id
}

onMounted(() => {
  navObserver = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((e) => e.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0]
      if (visible?.target?.id) activeSection.value = visible.target.id
    },
    { rootMargin: '-90px 0px -60% 0px', threshold: [0, 1] },
  )
  for (const item of navItems) {
    const el = document.getElementById(item.id)
    if (el) navObserver.observe(el)
  }
})

onBeforeUnmount(() => {
  navObserver?.disconnect()
  navObserver = null
})
</script>

<template>
  <div class="settings-page">
    <PageHeader title="设置" subtitle="配置模型地址与运行参数" />

    <div class="settings-layout">
      <aside class="settings-side">
        <div class="side-title">设置导航</div>
        <nav class="settings-nav">
          <button
            v-for="item in navItems"
            :key="item.id"
            :class="['nav-item', { active: activeSection === item.id }]"
            @click="scrollToSection(item.id)"
          >{{ item.label }}</button>
        </nav>
        <p class="side-tip">按分组切换配置。</p>
      </aside>

      <div class="settings-main">

    <div id="models" class="section-title"><el-icon><Connection /></el-icon>大模型配置</div>
    <!-- 模型体检：只列代码里真的会调用的类型，必配缺失时直接标红 -->
    <div class="model-checks">
      <div class="checks-head">
        <strong>用到的模型</strong>
        <span v-if="missingRequired.length" class="checks-warn">还缺 {{ missingRequired.map((m) => m.label).join('、') }}，对应功能会失败</span>
        <span v-else class="checks-ok">必配模型已就绪</span>
      </div>
      <div class="checks-grid">
        <div v-for="item in modelChecks" :key="item.type" class="check-item" :class="{ missing: item.required && !item.ready, ok: item.ready }">
          <span class="check-dot" />
          <div class="check-main">
            <div class="check-title">
              {{ item.label }}
              <el-tag size="small" :type="item.required ? 'danger' : 'info'" effect="plain">{{ item.required ? '必配' : '可选' }}</el-tag>
              <el-tag size="small" :type="item.ready ? 'success' : 'warning'" effect="plain">{{ item.ready ? `已配置 ${item.count}` : '未配置' }}</el-tag>
            </div>
            <span class="check-usage">{{ item.usage }}</span>
          </div>
        </div>
      </div>
    </div>
    <div class="model-config">
      <!-- 左侧：模型类型导航 -->
      <div class="type-rail">
        <button
          v-for="mt in modelTypes"
          :key="mt.value"
          :class="['rail-item', { active: activeModelType === mt.value }]"
          @click="switchModelType(mt.value)"
        >
          <el-icon><component :is="mt.icon" /></el-icon>
          <span class="rail-label">{{ mt.short }}</span>
          <span class="rail-count">{{ models.filter((m) => m.type === mt.value).length }}</span>
        </button>
      </div>

      <!-- 右侧：当前类型的模型卡片 -->
      <div class="model-panel">
        <div class="panel-head">
          <div>
            <h3>{{ currentModelType?.label }}</h3>
            <p>{{ currentModelType?.desc }}</p>
          </div>
          <el-button type="primary" size="small" @click="openAdd(activeModelType)">
            <el-icon><Plus /></el-icon>添加模型
          </el-button>
        </div>

        <div v-if="currentModels.length === 0" class="model-empty">
          <el-icon><component :is="currentModelType?.icon" /></el-icon>
          <p>该类型还没有配置模型</p>
        </div>

        <div v-else class="model-row-list">
          <div
            v-for="model in sortedModels"
            :key="model.id"
            :class="['model-row', { disabled: !model.isEnabled, default: model.isDefault }]"
          >
            <span class="row-icon"><el-icon><component :is="currentModelType?.icon" /></el-icon></span>
            <div class="row-main">
              <div class="row-title">
                <strong>{{ model.name }}</strong>
                <el-tag v-if="model.isDefault" size="small" type="success" effect="dark">默认</el-tag>
                <el-tag v-if="!model.isEnabled" size="small" type="info" effect="plain">已停用</el-tag>
                <el-tag v-if="model.type === 'image' && model.strictImageModel === false" size="small" type="danger" effect="plain">
                  不在白名单
                </el-tag>
                <el-tag v-if="model.type === 'video' && modelDurationText(model)" size="small" type="warning" effect="plain">
                  {{ modelDurationText(model) }}
                </el-tag>
              </div>
              <div class="row-meta">
                <span class="row-provider">{{ model.provider || '自定义' }}</span>
                <span v-if="model.modelName && model.modelName !== model.name" class="row-model">{{ model.modelName }}</span>
                <span v-else-if="!model.modelName" class="row-model row-model-missing">未设置模型名</span>
                <span class="row-url" :title="model.apiUrl || '未设置 API 地址'">{{ model.apiUrl || '未设置 API 地址' }}</span>
              </div>
            </div>
            <div class="row-state">
              <el-switch v-model="model.isEnabled" size="small" @change="appStore.updateModel(model.id, { isEnabled: $event as boolean })" />
              <span class="row-state-label">启用</span>
            </div>
            <div class="row-actions">
              <el-button size="small" text type="primary" :disabled="model.isDefault" @click="appStore.setDefaultModel(model.type, model.id)">
                设为默认
              </el-button>
              <el-tooltip content="测试连接"><el-button size="small" circle :loading="testingId === model.id" @click="testModel(model)"><el-icon><Connection /></el-icon></el-button></el-tooltip>
              <el-tooltip v-if="model.type === 'tts'" content="试听合成"><el-button size="small" circle @click="tryTts(model)"><el-icon><Microphone /></el-icon></el-button></el-tooltip>
              <el-tooltip v-if="model.type === 'asr'" content="上传音频试转写"><el-button size="small" circle @click="tryAsr(model)"><el-icon><Headset /></el-icon></el-button></el-tooltip>
              <el-tooltip content="编辑"><el-button size="small" circle @click="openEdit(model)"><el-icon><Edit /></el-icon></el-button></el-tooltip>
              <el-tooltip content="删除"><el-button size="small" circle type="danger" @click="removeModel(model)"><el-icon><Delete /></el-icon></el-button></el-tooltip>
            </div>
          </div>
        </div>
      </div>
    </div>


    <!-- 账号登录：采集（搜爆款）、网页版发布、1688 选品原本是三块独立面板，
         同一个平台要在两个下拉里各登录一次，用户分不清登没登；现在合成一张平台卡片墙。
         三个旧锚点保留：商品库 / 创作页 / 发布页等处还在深链 #claw-login、#trends-login、#publish-login。 -->
    <div id="claw-login" class="section-title mt-xl"><el-icon><Link /></el-icon>账号登录</div>
    <span id="trends-login" class="anchor-alias" />
    <span id="publish-login" class="anchor-alias" />
    <AccountLoginCenter />

    <div id="app-settings" class="section-title mt-xl"><el-icon><Setting /></el-icon>应用设置</div>
    <el-card shadow="hover" class="app-settings-card">
      <!-- 文件存储位置：客户自己填，留空就是默认位置。
           不展示服务端绝对路径清单——那是部署细节，客户看不懂也没法改。 -->
      <div class="settings-block">
        <div class="settings-block-head">
          <strong>文件存储位置</strong>
          <span>默认在安装目录的 data/；留空使用默认。</span>
        </div>
        <div class="storage-field">
          <label>素材存储目录</label>
          <el-input
            v-model="storageForm.materialStoragePath"
            :placeholder="storage ? `留空使用默认：${storage.materialDefault}` : '留空使用默认位置'"
            clearable
          />
          <span class="storage-hint">人物图、音色、上传视频和中间文件。</span>
        </div>
        <div class="storage-field">
          <label>视频输出目录</label>
          <el-input
            v-model="storageForm.videoOutputPath"
            :placeholder="storage ? `留空使用默认：${storage.videoDefault}` : '留空使用默认位置'"
            clearable
          />
          <span class="storage-hint">成片 mp4 存这里，按「成片保留天数」清理。</span>
        </div>
        <div class="storage-foot">
          <span class="storage-note-text">
            只影响新生成的文件；路径里的 <code>{tenant}</code> 会替换为账号名。
          </span>
          <div class="storage-ops">
            <span v-if="storageError" class="app-dirty-hint"><span class="status-dot err" />{{ storageError }}</span>
            <span v-else-if="storageDirty" class="app-dirty-hint"><span class="status-dot warn" />有未保存的修改</span>
            <el-button
              type="primary"
              :loading="savingStorage"
              :disabled="!storageDirty"
              @click="saveStorage"
            >
              保存
            </el-button>
          </div>
        </div>
      </div>

      <el-divider class="settings-divider" />

      <!-- 数据保留策略：原「数据管理」整块并入应用设置，保留天数都在这里改 -->
      <div class="settings-block">
        <div class="settings-block-head">
          <strong>数据保留策略</strong>
          <span>到期只清理本地记录或成片文件，不影响平台上已发布的作品。</span>
        </div>
        <!-- 爆款库保留期：用户自己的库自己定，默认 7 天，最长 30 天 -->
        <div class="retention-row">
          <div class="retention-main">
            <strong>爆款库保留天数</strong>
            <span class="retention-hint">超过天数自动清理本地记录，默认 7 天，最长 30 天。</span>
          </div>
          <div class="retention-ops">
            <el-input-number
              v-model="retentionDays"
              :min="1"
              :max="30"
              :step="1"
              controls-position="right"
              style="width: 112px"
            />
            <span class="retention-unit">天</span>
            <el-button
              type="primary"
              :loading="savingRetention"
              :disabled="retentionDays === savedRetention"
              @click="saveRetention"
            >
              保存
            </el-button>
          </div>
        </div>
        <!-- 成片保留 + 链接有效期：都影响「视频还能不能看」，放同一张卡片，一次保存 -->
        <div class="retention-row">
          <div class="retention-main">
            <strong>成片保留天数</strong>
            <span class="retention-hint">成片文件到期清理，任务记录保留；默认 30 天，最长 365 天。</span>
          </div>
          <div class="retention-ops">
            <el-input-number
              v-model="videoRetentionDays"
              :min="1"
              :max="365"
              :step="1"
              controls-position="right"
              style="width: 112px"
            />
            <span class="retention-unit">天</span>
          </div>
        </div>
        <div class="retention-row">
          <div class="retention-main">
            <strong>视频链接有效期</strong>
            <span class="retention-hint">签名链接过期后重新打开即可，视频不会被删除。</span>
          </div>
          <div class="retention-ops">
            <el-input-number
              v-model="fileUrlTtlHours"
              :min="1"
              :max="720"
              :step="1"
              controls-position="right"
              style="width: 112px"
            />
            <span class="retention-unit">小时</span>
          </div>
        </div>
        <!-- 两项一起保存：按钮放在两组下方，避免「改上面那行却要去下面找保存」 -->
        <div class="media-policy-foot">
          <span v-if="mediaPolicyDirty" class="app-dirty-hint"><span class="status-dot warn" />有未保存的修改</span>
          <el-button
            type="primary"
            :loading="savingMediaPolicy"
            :disabled="!mediaPolicyDirty"
            @click="saveMediaPolicy"
          >
            保存
          </el-button>
        </div>
      </div>

      <el-divider class="settings-divider" />

      <!-- 飞书通知：支持群自定义机器人 webhook，也支持复用「飞书机器人」页的应用凭证 -->
      <div id="notify" class="settings-block">
        <div class="settings-block-head">
          <strong>飞书通知</strong>
          <span>任务完成或失败时推送到飞书。</span>
        </div>

        <div class="storage-field">
          <label>通知通道</label>
          <el-radio-group v-model="notifyForm.channel" class="notify-channel-group">
            <el-radio-button value="webhook">群机器人 Webhook</el-radio-button>
            <el-radio-button value="app">应用机器人（复用机器人配置）</el-radio-button>
            <el-radio-button value="both">两个都发</el-radio-button>
          </el-radio-group>
          <span class="storage-hint">
            Webhook 适合只收通知的群；应用机器人复用「飞书机器人」里的凭证。
          </span>
        </div>

        <template v-if="notifyForm.channel !== 'app'">
          <div class="storage-field">
            <label>Webhook 地址</label>
            <el-input
              v-model="notifyForm.webhook"
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
              clearable
            />
            <span class="storage-hint">飞书群 → 设置 → 群机器人 → 自定义机器人，复制地址。</span>
          </div>
          <div class="storage-field">
            <label>签名密钥（可选）</label>
            <el-input
              v-model="notifyForm.secret"
              type="password"
              show-password
              placeholder="机器人开启「签名校验」时填写"
              clearable
            />
          </div>
        </template>

        <template v-if="notifyForm.channel !== 'webhook'">
          <div class="settings-block-sep" v-if="notifyForm.channel === 'both'">应用机器人</div>
          <div class="storage-field">
            <label>使用机器人</label>
            <el-select
              v-model="notifyForm.botId"
              :loading="notifyBotsLoading"
              placeholder="留空 = 当前生效机器人"
              clearable
              style="width: 100%"
            >
              <el-option
                v-for="bot in notifyBots"
                :key="bot.id"
                :label="`${bot.name}（${bot.appId}）`"
                :value="bot.id"
              />
            </el-select>
            <span class="storage-hint">
              复用「飞书机器人」页保存的凭证。
              <router-link to="/feishu-bot" class="link">去管理 →</router-link>
              <template v-if="!notifyBotsLoading && !notifyBots.length">暂无已保存的机器人。</template>
            </span>
          </div>
          <div class="storage-field">
            <label>接收人 / 群</label>
            <div class="notify-receive-row">
              <el-input
                v-model="notifyForm.receiveId"
                placeholder="留空 = 机器人默认接收人；也可填 ou_ 开头的 open_id 或 oc_ 开头的群 chat_id"
                clearable
              />
              <el-select v-model="notifyForm.receiveType" style="width: 130px">
                <el-option label="个人 open_id" value="open_id" />
                <el-option label="群 chat_id" value="chat_id" />
              </el-select>
            </div>
            <span class="storage-hint">
              按 ou_ / oc_ 前缀自动识别类型；留空用机器人默认接收人。
            </span>
          </div>
        </template>

        <div class="notify-switch-row">
          <div class="notify-switch-item">
            <el-switch v-model="notifyForm.onTaskFailed" />
            <span>任务失败时通知</span>
          </div>
          <div class="notify-switch-item">
            <el-switch v-model="notifyForm.onTaskCompleted" />
            <span>任务完成时通知（每条都发，可能刷屏）</span>
          </div>
        </div>
        <div class="storage-foot">
          <span class="storage-note-text">
            应用机器人需开通 im:message:send_as_bot 并发布版本。
          </span>
          <div class="storage-ops">
            <span v-if="notifyDirty" class="app-dirty-hint"><span class="status-dot warn" />有未保存的修改</span>
            <el-button :loading="testingNotify" @click="testNotify">发送测试</el-button>
            <el-button
              type="primary"
              :loading="savingNotify"
              :disabled="!notifyDirty"
              @click="saveNotify"
            >
              保存
            </el-button>
          </div>
        </div>
      </div>

      <p class="data-desc">业务数据与密钥保存在服务端；浏览器只存主题等界面偏好。</p>
      <div class="data-ops">
        <span class="data-ops-tip">备份或清空数据请联系管理员。</span>
      </div>
    </el-card>

    <div id="password" class="section-title mt-xl"><el-icon><Key /></el-icon>账号安全</div>
    <el-card shadow="hover">
      <div v-if="auth.user?.expired" class="expired-banner">
        账号已到期，部分操作可能受限。请联系管理员续费。
      </div>
      <el-form ref="pwFormRef" :model="pwForm" :rules="pwRules" label-width="150px" class="pw-form">
        <el-form-item label="原密码" prop="oldPassword">
          <el-input v-model="pwForm.oldPassword" type="password" show-password placeholder="请输入当前密码" autocomplete="current-password" />
        </el-form-item>
        <el-form-item label="新密码" prop="newPassword">
          <el-input v-model="pwForm.newPassword" type="password" show-password placeholder="至少 8 位" autocomplete="new-password" />
          <div v-if="pwForm.newPassword" class="pw-strength">
            <div class="pw-strength-bar">
              <div
                class="pw-strength-fill"
                :class="`lv${pwStrength.score}`"
                :style="{ width: `${(pwStrength.score / 5) * 100}%` }"
              />
            </div>
            <span class="pw-strength-label" :class="`lv${pwStrength.score}`">{{ pwStrength.label }}</span>
          </div>
        </el-form-item>
        <el-form-item label="确认新密码" prop="confirmPassword">
          <el-input v-model="pwForm.confirmPassword" type="password" show-password placeholder="再输入一次新密码" autocomplete="new-password" />
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :loading="pwLoading" @click="submitPassword">修改密码</el-button>
          <span class="pw-tip">修改后当前设备保持登录，其他设备会被强制退出</span>
        </el-form-item>
      </el-form>
      <div class="account-danger">
        <div>
          <strong>注销账号</strong>
          <p>永久删除你的数据库、素材、成片与配置。</p>
        </div>
        <el-button type="danger" plain :loading="deleteBusy" @click="deleteAccount">注销账号</el-button>
      </div>
    </el-card>



    <el-dialog append-to-body v-model="showModelDialog" :title="editingId ? '编辑模型' : '添加模型'" width="560px" destroy-on-close :before-close="cancelModelDialog">
      <el-form :model="modelForm" label-width="100px">
        <el-form-item label="模型类型">
          <el-select v-model="modelForm.type" style="width: 100%" @change="onModelTypeChange">
            <el-option v-for="mt in modelTypes" :key="mt.value" :label="mt.label" :value="mt.value" />
          </el-select>
        </el-form-item>
        <el-form-item label="厂商预设">
          <el-select v-model="selectedPresetKey" style="width: 100%" clearable filterable
            placeholder="选平台自动填 API 地址（可再手动改）" @change="onPresetChange">
            <el-option v-for="p in availablePresets" :key="p.key" :label="p.vendor" :value="p.key" />
          </el-select>
          <div v-if="selectedPreset && selectedPreset.note" class="preset-note">
            {{ selectedPreset.note }}
            <a v-if="presetDocs" :href="presetDocs" target="_blank" rel="noopener" class="preset-doc-link">官方 API 文档 ↗</a>
          </div>
        </el-form-item>
        <el-form-item label="服务商"><el-input v-model="modelForm.provider" placeholder="例如：OpenAI / 阿里云 / 自建" /></el-form-item>
        <el-form-item label="API 地址"><el-input v-model="modelForm.apiUrl" placeholder="https://api.example.com/v1" /></el-form-item>
        <el-form-item :label="authHint.label">
          <el-input v-model="modelForm.apiKey" type="password" show-password :placeholder="authHint.placeholder" />
          <p class="mn-hint">
            <template v-if="currentAuthMode === 'tc3'">按「SecretId:SecretKey」填写，后端做 TC3 签名。</template>
            <template v-else-if="currentAuthMode === 'kling'">按「AccessKey:SecretKey」填写，后端现签 JWT。</template>
            <template v-else-if="currentAuthMode === 'baidu'">按「API Key:Secret Key」填写，后端换取 access_token。</template>
            <template v-else-if="currentAuthMode === 'xfyun'">按「APPID:APIKey:APISecret」填写，后端做 HMAC 签名。</template>
            <template v-else>直接填服务商控制台的 API Key。</template>
          </p>
        </el-form-item>
        <el-form-item v-if="needsAppId" label="AppID（可选）">
          <el-input v-model="modelAppId" placeholder="多数账号不用填" />
          <p class="mn-hint">多数账号不用填；报缺少 X-APP-ID 时再填。</p>
        </el-form-item>
        <el-form-item v-if="modelForm.type === 'image'" label="参考图字段">
          <el-input v-model="modelReferenceField" placeholder="如 image / images" />
          <p class="mn-hint">仅图生图模型填写，字段名见官方文档；留空表示只做文生图。</p>
        </el-form-item>
        <el-form-item :label="modelForm.type === 'voice-clone' ? '默认音色 / 试听模型' : '模型名称'">
          <div class="mn-row">
            <!-- 拉到列表才用下拉（可搜索、也可临时输入新值）；没拉到时保持普通输入框 -->
            <el-select
              v-if="discoveredModels.length"
              v-model="modelForm.modelName"
              filterable
              allow-create
              default-first-option
              clearable
              class="mn-select"
              placeholder="选择或输入模型名"
            >
              <el-option v-for="m in discoveredModels" :key="m" :label="m" :value="m" />
            </el-select>
            <el-input v-else v-model="modelForm.modelName" placeholder="例如：gpt-4o / wanx-v1" />
            <el-button :loading="discovering" :disabled="!canDiscover" @click="fetchModelList">{{ discoverLabel }}</el-button>
          </div>
          <p class="mn-hint">
            {{ discoverHint || (modelForm.type === 'voice-clone'
              ? '按 API Key 拉取音色；Kokoro 样音也可直接选并自动克隆。'
              : canDiscover
                ? '按 API 地址 + Key 自动获取；不支持时直接填写模型名。'
                : '该类接口不支持列举，请直接填写模型名。') }}
          </p>
        </el-form-item>
        <template v-if="modelForm.type === 'image'">
          <el-form-item label="参考图接口">
            <p class="preset-note">
              仅支持 Qwen-Image 3.0/2.1、Wan2.7、Seedream 5.5/5.0/4.0；其他图片模型保存时会被拒绝。
            </p>
          </el-form-item>
        </template>
        <el-form-item label="设为默认"><el-switch v-model="modelForm.isDefault" /></el-form-item>
        <el-form-item label="启用"><el-switch v-model="modelForm.isEnabled" /></el-form-item>
      </el-form>
      <template #footer>
        <div class="model-dialog-footer">
          <el-button :loading="testingDraft" @click="testDraft">测试连接</el-button>
          <div>
            <el-button @click="cancelModelDialog">取消</el-button>
            <el-button type="primary" :loading="savingModel" @click="saveModel">保存</el-button>
          </div>
        </div>
      </template>
    </el-dialog>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.settings-page { max-width: $content-max-width; margin: 0 auto; }

/* 固定顶栏会盖住锚点标题，留出滚动偏移（铃铛里的 #app-settings 直达也生效） */
#models, #claw-login, #app-settings, #notify, #password { scroll-margin-top: calc(#{$header-height} + 20px); }

/* 设置页两栏：左侧目录吸顶跟随，右侧内容随页面滚动 */
.settings-layout {
  display: grid;
  grid-template-columns: 196px minmax(0, 1fr);
  gap: 22px;
  align-items: start;
}
.settings-side { position: sticky; top: calc(#{$header-height} + #{$spacing-md}); }
.side-title {
  margin: 0 0 8px 4px;
  color: $text-disabled;
  font-size: 11px;
  letter-spacing: 0.08em;
}
.side-tip {
  margin: 10px 4px 0;
  color: $text-disabled;
  font-size: 11px;
  line-height: 1.6;
}
.settings-main { min-width: 0; }

.settings-nav {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px;
  border: 1px solid $border-color;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.02);
}
.nav-item {
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: $text-secondary;
  font-size: $font-size-sm;
  text-align: left;
  cursor: pointer;
  transition: background 160ms ease, color 160ms ease;
}
.nav-item:hover { background: rgba(255, 255, 255, 0.06); color: $text-primary; }
.nav-item.active { background: rgba(var(--app-primary-rgb), 0.16); color: $text-primary; font-weight: 600; }

@media (max-width: 1180px) {
  .settings-layout { grid-template-columns: 1fr; gap: 12px; }
  .settings-side { position: static; }
  .settings-nav { flex-direction: row; overflow-x: auto; }
  .nav-item { width: auto; flex: none; padding: 6px 12px; }
  .side-title, .side-tip { display: none; }
}

.notify-receive-row { display: flex; gap: 8px; }
.notify-channel-group { display: flex; flex-wrap: wrap; row-gap: 8px; }
/* 「两个都发」时，Webhook 与机器人两组字段之间的分隔标题 */
.settings-block-sep {
  margin: 16px 0 4px;
  padding-top: 12px;
  border-top: 1px dashed $border-color;
  color: $text-secondary;
  font-size: $font-size-sm;
  font-weight: 600;
}
.app-dirty-hint { margin-right: $spacing-md; color: $warning-color; font-size: $font-size-sm; }
.pw-form { max-width: 620px; }
.pw-strength {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  width: 100%;
  margin-top: 8px;
}
.pw-strength-bar {
  flex: 1;
  height: 4px;
  border-radius: $radius-full;
  background: rgba(var(--app-primary-rgb), 0.12);
  overflow: hidden;
}
.pw-strength-fill {
  height: 100%;
  border-radius: $radius-full;
  transition: width $transition-normal, background $transition-normal;

  &.lv1 { background: $danger-color; }
  &.lv2 { background: $danger-color; }
  &.lv3 { background: $warning-color; }
  &.lv4 { background: $success-color; }
  &.lv5 { background: $success-color; }
}
.pw-strength-label {
  font-size: $font-size-xs;
  color: $text-secondary;
  white-space: nowrap;

  &.lv1, &.lv2 { color: $danger-color; }
  &.lv3 { color: $warning-color; }
  &.lv4 { color: $success-color; }
  &.lv5 { color: $success-color; }
}
.pw-tip { margin-left: 12px; color: $text-secondary; font-size: $font-size-xs; }
.account-danger {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  margin-top: 18px; padding-top: 16px; border-top: 1px solid $border-color;
  strong { font-size: $font-size-sm; }
  p { margin: 4px 0 0; font-size: $font-size-xs; color: $text-secondary; }
}
.expired-banner {
  padding: 10px 14px;
  margin-bottom: 18px;
  border-radius: 8px;
  background: rgba(248, 113, 113, 0.12);
  border: 1px solid rgba(248, 113, 113, 0.3);
  color: $danger-color;
  font-size: 12px;
}

.model-config { display: flex; gap: $spacing-lg; align-items: flex-start; }
.model-checks { margin: 0 0 $spacing-md; padding: $spacing-md; border: 1px solid $border-color; border-radius: $radius-lg; background: $bg-card; }
.checks-head { display: flex; align-items: center; gap: $spacing-sm; flex-wrap: wrap; margin-bottom: $spacing-sm;
  strong { font-size: $font-size-sm; } }
.checks-warn { font-size: $font-size-xs; color: $danger-color; }
.checks-ok { font-size: $font-size-xs; color: $success-color; }
.checks-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: $spacing-sm; }
.check-item { display: flex; gap: $spacing-sm; padding: $spacing-sm; border-radius: $radius-md; background: $bg-color;
  border: 1px solid transparent;
  &.ok { border-color: rgba(var(--app-success-rgb), 0.35); }
  &.missing { border-color: rgba(var(--app-danger-rgb), 0.45); } }
.check-dot { width: 8px; height: 8px; margin-top: 6px; border-radius: 50%; background: $text-disabled; flex-shrink: 0;
  .ok & { background: $success-color; }
  .missing & { background: $danger-color; } }
.check-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.check-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: $font-size-sm; font-weight: $font-weight-medium; }
.check-usage { font-size: $font-size-xs; color: $text-secondary; line-height: 1.5; }
.checks-note { margin: $spacing-sm 0 0; font-size: $font-size-xs; color: $text-secondary; }
.type-rail {
  flex: 0 0 190px; display: flex; flex-direction: column; gap: 4px; padding: $spacing-sm;
  border: 1px solid $border-color; border-radius: $radius-lg; background: $bg-card;
}
.rail-item {
  display: flex; align-items: center; gap: $spacing-sm; width: 100%; padding: $spacing-sm $spacing-md;
  border-radius: $radius-md; color: $text-secondary; text-align: left; transition: all $transition-fast;
  &:hover { background: rgba(var(--app-primary-rgb), 0.08); color: $text-primary; }
  &.active { background: rgba(var(--app-primary-rgb), 0.14); color: $primary-light; font-weight: $font-weight-medium; }
  .el-icon { font-size: 18px; }
}
.rail-label { flex: 1; font-size: $font-size-sm; white-space: nowrap; }
.rail-count { font-size: $font-size-xs; padding: 0 6px; border-radius: $radius-full; background: $bg-elevated; color: $text-disabled; }

.model-panel { flex: 1; min-width: 0; }
.panel-head {
  display: flex; justify-content: space-between; align-items: center; gap: $spacing-md; margin-bottom: $spacing-md;
  h3 { margin: 0 0 2px; font-size: $font-size-base; font-weight: $font-weight-semibold; }
  p { margin: 0; font-size: $font-size-xs; color: $text-secondary; }
}
.model-empty {
  display: flex; flex-direction: column; align-items: center; justify-content: center; padding: $spacing-xxl;
  border: 1px dashed $border-color; border-radius: $radius-lg; background: $bg-card; color: $text-disabled;
  > .el-icon { font-size: 48px; margin-bottom: $spacing-md; opacity: 0.5; }
  p { margin: 0 0 $spacing-xs; font-size: $font-size-sm; color: $text-secondary; }
  span { font-size: $font-size-xs; }
}
/* 模型列表：一行一个模型。
   卡片式装到 5 个以上就是一大片留白的纵向长列表，行式把名称 / 厂商 / 地址 / 状态 / 操作
   压到同一条水平线上，扫读快、多个模型也不会散。 */
.model-row-list {
  display: flex; flex-direction: column; max-height: 540px; overflow-y: auto;
  border: 1px solid $border-color; border-radius: $radius-lg; background: $bg-card;
}
.model-row {
  display: flex; align-items: center; gap: $spacing-md; padding: 10px $spacing-md;
  border-bottom: 1px solid $border-color; transition: background $transition-fast;
  &:last-child { border-bottom: none; }
  &:hover { background: $bg-elevated; }
  &.disabled { opacity: 0.55; }
  &.default { box-shadow: inset 2px 0 0 rgba(var(--app-success-rgb), 0.8); }
}
.row-icon {
  width: 32px; height: 32px; flex-shrink: 0; display: flex; align-items: center; justify-content: center;
  border-radius: $radius-sm; background: rgba(var(--app-primary-rgb), 0.12); color: $primary-light; font-size: 16px;
}
.row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.row-title {
  display: flex; align-items: center; gap: 6px; min-width: 0;
  strong { font-size: $font-size-sm; font-weight: 500; color: $text-primary; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .el-tag { flex-shrink: 0; height: 18px; line-height: 16px; font-size: 10px; }
}
.row-meta {
  display: flex; align-items: center; gap: $spacing-sm; min-width: 0;
  font-size: $font-size-xs; color: $text-disabled;
  .row-provider { flex-shrink: 0; color: $text-secondary; }
  .row-model { flex-shrink: 0; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row-model-missing { color: $warning-color; }
  .row-url { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; }
}
.row-state { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.row-state-label { font-size: $font-size-xs; color: $text-secondary; }
.row-actions { display: flex; align-items: center; gap: 2px; flex-shrink: 0; padding-right: 4px; }
.preset-note { width: 100%; margin: 4px 0 0; font-size: 11px; line-height: 1.6; color: $text-disabled; }
.preset-doc-link { display: inline-block; margin-left: 6px; color: rgba(var(--app-primary-rgb), 0.9); text-decoration: none; white-space: nowrap;
  &:hover { text-decoration: underline; }
}

/* 添加模型弹窗：模型名称下拉 + 获取模型按钮 */
.mn-row { display: flex; align-items: center; gap: $spacing-sm; width: 100%; }
.mn-select { flex: 1; }
.mn-row .el-input { flex: 1; }
.mn-row .el-button { flex-shrink: 0; }
.mn-hint { width: 100%; margin: 4px 0 0; font-size: 11px; line-height: 1.6; color: $text-disabled; }
.model-dialog-footer { display: flex; align-items: center; justify-content: space-between; }
.model-dialog-footer > div { display: flex; gap: $spacing-sm; }

.app-form { max-width: 720px; }
@media (max-width: 768px) { .model-config { flex-direction: column; } .type-rail { flex: none; width: 100%; flex-direction: row; flex-wrap: wrap; } .rail-item { width: auto; } }
/* ============ 应用设置：数据存储位置 + 保留策略（原「数据管理」已并入） ============ */
.settings-block-head {
  display: flex; flex-direction: column; gap: 4px; margin-bottom: $spacing-md;
  strong { font-size: $font-size-sm; color: $text-primary; }
  > span { max-width: 760px; font-size: 11px; line-height: 1.6; color: $text-secondary; }
}
.settings-divider { margin: $spacing-md 0 $spacing-lg; }
/* 文件存储位置：两个输入框，标签在上、说明在下；底部一行提示 + 保存 */
.storage-field {
  display: flex; flex-direction: column; gap: 4px; margin-bottom: $spacing-md;
  > label { font-size: $font-size-xs; font-weight: $font-weight-medium; color: $text-primary; }
}
.storage-hint { font-size: 11px; line-height: 1.5; color: $text-secondary; }
.storage-foot {
  display: flex; align-items: flex-start; justify-content: space-between; gap: $spacing-md; flex-wrap: wrap;
  padding-top: $spacing-sm; border-top: 1px dashed rgba(var(--app-primary-rgb), 0.12);
}
.storage-note-text {
  flex: 1 1 360px; min-width: 0; font-size: 11px; line-height: 1.6; color: $text-disabled;
  code {
    padding: 0 4px; border-radius: 4px; background: $bg-elevated;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: $text-secondary;
  }
}
.storage-ops { display: flex; align-items: center; gap: $spacing-sm; flex-shrink: 0; }
/* 飞书通知开关：两行，标签在开关右侧 */
.notify-switch-row { display: flex; flex-direction: column; gap: 10px; margin-bottom: $spacing-md; }
.notify-switch-item {
  display: flex; align-items: center; gap: $spacing-sm;
  font-size: $font-size-xs; color: $text-secondary;
}
/* 保留行原本是给「无内边距卡片」写的，搬进设置卡后去掉左右补白，避免双重缩进 */
.app-settings-card .retention-row,
.app-settings-card .media-policy-foot,
.app-settings-card .data-ops { padding-left: 0; padding-right: 0; }

/* ============ 本地数据 ============ */
.data-card { padding: $spacing-sm 0; }
/* 爆款库保留期：左边说明、右边输入 + 保存，和下面的数据说明用虚线隔开 */
.retention-row {
  display: flex; align-items: center; justify-content: space-between; gap: $spacing-md;
  padding: 0 $spacing-lg $spacing-md;
  margin-bottom: $spacing-md;
  border-bottom: 1px dashed $border-color;
}
.retention-main { display: flex; flex-direction: column; gap: 4px; }
.retention-main strong { font-size: $font-size-sm; color: $text-primary; }
.retention-hint { max-width: 720px; font-size: 11px; line-height: 1.6; color: $text-secondary; }
.retention-ops { display: flex; align-items: center; gap: $spacing-sm; flex-shrink: 0; }
.retention-unit { font-size: $font-size-xs; color: $text-secondary; }
/* 成片保留 + 链接有效期共用一个保存按钮，放在两组下方右侧 */
.media-policy-foot {
  display: flex; align-items: center; justify-content: flex-end; gap: $spacing-md;
  padding: 0 $spacing-lg $spacing-sm;
}
.data-desc { margin: 0; max-width: 800px; font-size: $font-size-xs; line-height: 1.65; color: $text-secondary; }
.data-ops {
  display: flex; align-items: center; justify-content: space-between; gap: $spacing-md;
  margin-top: $spacing-md; padding: $spacing-md $spacing-lg 0;
  border-top: 1px dashed $border-color;
}
.data-ops-tip { font-size: 11px; color: $text-secondary; }

@media (max-width: 900px) {
  .data-ops { flex-direction: column; align-items: flex-start; }
  .retention-row { flex-direction: column; align-items: flex-start; }
}

/* 扫码弹窗只保留说明文案的样式，二维码占位相关的死样式已移除 */
.qr-note {
  padding: 8px 10px; border-radius: $radius-md; text-align: left;
  font-size: 11px; line-height: 1.6; color: $text-disabled; background: rgba(255, 255, 255, 0.03);
}

</style>
