<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  Link,
  VideoPlay,
  Refresh,
  Delete,
  Search,
  Goods,
} from '@element-plus/icons-vue'
import { useTaskStore, useAppStore } from '@/stores'
import { generateId, formatFileSize } from '@/utils/helpers'
import { videoApi, growthApi, automationApi, tasksApi, productsApi } from '@/utils/api'
import { detectProductPlatform } from '@/utils/productUrl'
import { downloadGeneratedVideo } from '@/utils/downloadVideo'
import { resolveBackendVideo } from '@/utils/backendVideo'
import { DEFAULT_VIDEO_RESOLUTION, videoSizeOfRatio, VIDEO_RATIO_CHOICES } from '@/utils/videoSpec'
import { avatarUrlOf, buildAvatarOptions } from '@/utils/avatarCatalog'
import { mediaUrl } from '@/utils/localMedia'
import { requireModel } from '@/utils/modelSelect'
import { durationCapabilityFromModel, durationSplitHint } from '@/utils/modelPresets'
import { categoryProfileOf } from '@/utils/categories'
import type { VideoCreateTask, VideoCloneTask, VideoCreateInput, VideoScript, GeneratedVideo, PublishRecord, ReferenceAnalysis } from '@/types'
import PageHeader from '@/components/common/PageHeader.vue'
import VideoPlayer from '@/components/common/VideoPlayer.vue'
import ModelSelect from '@/components/common/ModelSelect.vue'
import VoiceSelect from '@/components/common/VoiceSelect.vue'
import ScriptStyleSelect from '@/components/common/ScriptStyleSelect.vue'
import ScriptStep from './components/ScriptStep.vue'
import ReferenceAnalysisPicker from '@/components/common/ReferenceAnalysisPicker.vue'
import { useReferenceStore } from '@/stores/reference'
import MaterialStep from './components/MaterialStep.vue'
import PreviewStep from './components/PreviewStep.vue'
import PublishStep from './components/PublishStep.vue'
import TaskSidebar from './components/TaskSidebar.vue'

const taskStore = useTaskStore()
const appStore = useAppStore()
const route = useRoute()
const router = useRouter()
// 组件卸载 / 删除当前任务时中止轮询，避免卸载后继续回调。
// 必须是可重建的：删除任务后再发起新任务，旧 signal 已经 aborted 会让轮询立刻退出
let pollAbort = new AbortController()
/** 当前任务被用户删掉后置为 true：后续每个 await 点都要停下来，别再烧模型额度 */
let flowCanceled = false

/** 创作方式只剩商品链接（商品图创作 2026-12-07 下线，历史任务仍可查看），类型直接写死 'link' */
const isAnalyzing = ref(false)
/** 按链接抓取商品资料（不核验，仅提取页面信息） */
const fetchingProduct = ref(false)
/** 公共参考拆解选择器：支持直接选视频自动分析，也支持复用历史拆解 */
const showReferencePicker = ref(false)
const initialRefUrl = ref(String(route.query.refUrl || ''))
const initialRefTitle = ref(String(route.query.refTitle || ''))
const initialRefTrend = ref(String(route.query.refTrend || ''))
const autoRefStart = ref(route.query.autoRef === '1')
const referenceAnalysis = ref<ReferenceAnalysis | null>(null)
const referenceStore = useReferenceStore()
const analysisResult = ref<any>(null)
const currentTaskId = ref('')
const previewUrl = ref('')
const showPreview = ref(false)
const taskFilter = ref<'all' | 'active' | 'done'>('all')

const productForm = reactive({ name: '', price: '', spec: '', shop: '', audienceAge: '' })
const scriptForm = reactive({
  title: '',
  hooks: [] as string[],
  script: '',
  sellingPoints: [] as string[],
  targetAudience: [] as string[],
  painPoints: [] as string[],
  scenes: [] as NonNullable<VideoScript['scenes']>,
})
const structure = reactive({ hook: '', pain: '', selling: '', trust: '', cta: '' })
// applyScript 回填结构时会触发 watch，用它挡住这次合并，避免把原始多行脚本截断成五段标签格式
const applyingScript = ref(false)

/* ============ 脚本增强：品类 / 风格 / 时长 / 尺寸 / 钩子A/B / 违禁词 ============ */
/**
 * 画面尺寸：比例决定成片分辨率。
 * 以前创作页只有脚本时长、没有尺寸，出片尺寸完全由后端兜底，用户想发横屏/方屏也没处选。
 */
const scriptParams = reactive({ style: '', duration: 30, ratio: '9:16', resolution: DEFAULT_VIDEO_RESOLUTION })
/**
 * 显式模型选择：同类配了多个平台（例如两个视频模型）时必须由用户指定，
 * 不能靠后端「默认模型」静默兜底——否则用户不知道这条片子走的是哪个平台。
 * 只有一个可用模型时 ModelSelect 会自动选中，不用多一步操作。
 */
const llmModelId = ref('')
const videoModelId = ref('')
/** TTS 配音模型：脚本台词逐句配音，字幕按真实语音时长对齐 */
const ttsModelId = ref('')
/** 音色克隆模型：选 Kokoro / 音色库样音时自动上传克隆，合成用厂商 voice_id */
const cloneModelId = ref('')
const currentSize = computed(() => videoSizeOfRatio(scriptParams.ratio, scriptParams.resolution))
/**
 * 创作规格必须先确认：以前时长/尺寸藏在分析结果里面、还有默认值，
 * 用户没选就出了脚本，刷新后又恢复成 30s/9:16。现在未经确认不能分析，
 * 改了规格也要重新确认，避免脚本按旧规格写、成片按新规格剪。
 */
const specConfirmed = ref(false)
/** 商品资料是否已确认：确认前不生成脚本，避免用没核对过的数据写话术 */
const profileConfirmed = ref(false)
let restoringTask = false
watch(
  () => [scriptParams.duration, scriptParams.ratio, scriptParams.resolution],
  () => { if (!restoringTask) specConfirmed.value = false },
)
function confirmSpec() {
  // 规格 = 时长/画幅/分辨率。这一步之后要做的是「识别商品 + 写脚本」，
  // 所以只卡语言模型；人物图、音色、视频/配音模型配不齐不影响先出脚本，
  // 它们的缺口由规格卡的提示列出来，真正拦截放在出片那一步。
  if (requireModel(appStore.settings.models, 'llm', llmModelId.value)) {
    ElMessage.warning('请先选择语言模型：识别商品与写脚本都用它')
    return
  }
  specConfirmed.value = true
  // 提醒还差哪些出片条件，别等点了生成才发现没法出片。
  // 分类决定画面来源：人物向分类要人物图，商品向分类要商品首帧，其他二选一。
  const rest: string[] = []
  const flow = videoMode.value
  if (flow === 'product') {
    if (!productImageUrl.value) rest.push('商品首帧图')
  } else if (flow === 'character') {
    if (!avatarMaterialId.value && !avatarFile.value) rest.push('人物图片')
  } else if (!avatarMaterialId.value && !avatarFile.value && !productImageUrl.value) {
    rest.push('人物图片或商品首帧图')
  }
  if (!voiceId.value && !voiceFile.value) rest.push('音色')
  if (requireModel(appStore.settings.models, 'video', videoModelId.value)) rest.push('视频模型')
  if (requireModel(appStore.settings.models, 'tts', ttsModelId.value)) rest.push('配音模型')
  if (rest.length) ElMessage.info(`规格已确认；出片前还需选择：${rest.join('、')}`)
  else ElMessage.success('规格已确认，可以开始识别商品')
}
function editSpec() {
  specConfirmed.value = false
}

/** 模型就绪：设置页已加载的模型列表足够判断，不必再请求接口 */
const modelReadiness = computed(() => {
  const models = (appStore.settings?.models || []) as Array<{ type: string; isEnabled?: boolean }>
  const ready = (type: string) => models.some((m) => m.type === type && m.isEnabled !== false)
  return {
    // 文本模型与语言模型互通
    llm: ready('llm') || ready('text'),
    video: ready('video'),
    tts: ready('tts'),
    asr: ready('asr'),
  }
})

/** 漫剧弹窗同样按所选视频模型提示要分几段生成 */
const comicGenDurationHint = computed(() => {
  const models = (appStore.settings?.models || []) as any[]
  const picked = models.find((m) => m.id === comicGenForm.videoModelId) || null
  return durationSplitHint(picked, comicGenForm.duration)
})

/** 所选视频模型的单次生成时长能力：用于规格卡时长输入联动与提示 */
const videoDurationCap = computed(() => {
  const models = (appStore.settings?.models || []) as any[]
  const picked = videoModelId.value
    ? models.find((m) => m.id === videoModelId.value)
    : models.find((m) => m.type === 'video' && m.isDefault && m.isEnabled !== false)
    || models.find((m) => m.type === 'video' && m.isEnabled !== false)
  return durationCapabilityFromModel(picked || { type: 'video' })
})

/* ============ 从商品库选商品 ============ */
/**
 * 商品库里的商品已经过人工补全（分类/卖点/图片），比现场粘贴链接更稳。
 * 这里只负责把 sourceUrl 填进启动卡，后续核验仍走同一条真实数据链路。
 */
const productPickerVisible = ref(false)
const productPickerLoading = ref(false)
const productPickerKeyword = ref('')
const productPickerAll = ref<any[]>([])

async function openProductPicker() {
  productPickerVisible.value = true
  if (productPickerAll.value.length) return
  productPickerLoading.value = true
  try {
    productPickerAll.value = await productsApi.listAll()
  } catch (error) {
    console.warn('[video-create] 商品库加载失败：', error)
  } finally {
    productPickerLoading.value = false
  }
}

/** 只列有商品链接的：没有链接就没法核验真实数据 */
const productPickerList = computed(() => {
  const rows = productPickerAll.value.filter((p) => String(p?.sourceUrl || '').trim())
  const kw = productPickerKeyword.value.trim().toLowerCase()
  // 商品库实际返回 name / shopName（老数据可能是 title / shop），两种都要能搜到
  const hit = kw
    ? rows.filter((p) => [p?.name, p?.title, p?.shopName, p?.shop, p?.platform, p?.category].some((v) => String(v || '').toLowerCase().includes(kw)))
    : rows
  return hit.slice(0, 60)
})

/** 商品库的图在 images[] 里（历史记录可能只有 mainImage），统一过 mediaUrl 兼容本地媒体 */
function productThumb(p: any): string {
  const first = Array.isArray(p?.images) ? p.images.find((x: any) => String(x || '').trim()) : ''
  return mediaUrl(first || p?.mainImage || p?.image || '')
}

function pickProduct(row: any) {
  linkForm.productUrl = String(row?.sourceUrl || '')
  productId.value = String(row?.id || '')
  productPlatformId.value = String(row?.productId || '')
  productCategory.value = String(row?.category || '')
  productSubCategory.value = String(row?.subCategory || '')
  productImageUrl.value = productThumb(row)
  // 商品库实体是 name / shopName；title / shop 只是历史数据兼容
  const productName = String(row?.name || row?.title || '')
  const shopName = String(row?.shopName || row?.shop || '')
  if (productName) productForm.name = productName
  if (shopName) productForm.shop = shopName
  if (row?.price !== undefined && row?.price !== null && row?.price !== '') productForm.price = String(row.price)
  productPickerVisible.value = false
  // 规格已确认时直接核验；未确认时只提示「库里有没有历史分析」，不把资料提前铺开
  // （没有任务 id 时提前铺开，用户会点到一个无法落库的「确认资料」）
  if (specConfirmed.value) {
    void analyze()
    return
  }
  void checkCachedProductAnalysis().then((cached) => {
    if (cached) {
      ElMessage.success('这个商品已有历史分析，确认规格后点「分析并核验商品」会直接复用')
    } else {
      ElMessage.success(`已填入商品链接（${productCategory.value || '未分类'}），点「分析并核验商品」继续`)
    }
  })
}

/** 查商品分析缓存：只返回是否命中，不提前回填；真正回填由 analyze() 创建任务后统一做 */
let productLookupToken = 0
async function checkCachedProductAnalysis(): Promise<boolean> {
  const token = ++productLookupToken
  const url = linkForm.productUrl.trim()
  if (!productId.value && !productPlatformId.value && !url) return false
  try {
    const cached: any = await productsApi.lookupAnalysis({
      productId: productId.value || undefined,
      platformProductId: productPlatformId.value || undefined,
      url: url || undefined,
      platform: linkForm.platform || undefined,
    })
    // 用户已经选了另一个商品 / 页面已重置，旧请求回来不能影响新选择
    if (token !== productLookupToken || !cached) return false
    return true
  } catch {
    // 缓存查询失败不能挡住正常分析：没查到就按未分析处理
    return false
  }
}

/** File 对象不能 JSON 落库，登记分析任务时只保留可序列化的输入摘要 */
function serializableInput(input: VideoCreateInput) {
  const { productImages, sourceVideo, avatarImage, voiceAudio, ...rest } = input
  return {
    ...rest,
    // 老任务仍有图片计数，新建任务只走商品链接
    imageCount: productImages?.length || 0,
    hasSourceVideo: !!sourceVideo,
    hasAvatar: !!avatarImage,
    hasVoice: !!voiceAudio,
  }
}

/** 分析/脚本/出片各阶段把参数写回统一任务表，刷新后靠它恢复整条工作台 */
function persistTask(taskId: string, patch: Record<string, any>) {
  void tasksApi.update(taskId, { data: patch }).catch((error) => {
    console.warn('[video-create] 任务参数未写入后端，刷新后可能丢失：', error)
  })
}
const hookCandidates = ref<{ hooks: string[]; types: string[]; visuals: string[]; captions: string[] } | null>(null)
const generatingHooks = ref(false)
const scriptLoading = ref(false)
const bannedReport = ref<any>(null)
const checkingBanned = ref(false)

async function generateHookCandidates() {
  if (!specConfirmed.value) return ElMessage.warning('请先确认成片时长、画幅与分辨率')
  generatingHooks.value = true
  hookCandidates.value = null
  try {
    const res: any = await videoApi.generateHooks({
      title: productForm.name,
      sellingPoints: scriptForm.sellingPoints,
      count: 5,
    })
    hookCandidates.value = {
      hooks: res.hooks || [], types: res.types || [],
      visuals: res.visuals || [], captions: res.captions || [],
    }
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    generatingHooks.value = false
  }
}

function pickHook(hook: string) {
  structure.hook = hook
  hookCandidates.value = null
  ElMessage.success('已选用该钩子')
}

async function checkBannedWords() {
  checkingBanned.value = true
  try {
    bannedReport.value = await videoApi.checkScript({
      script: scriptForm.script,
      hooks: scriptForm.hooks,
      modelId: llmModelId.value || undefined,
    })
    const ai = bannedReport.value?.aiReview
    if (bannedReport.value.clean && (!ai || ai.issues?.length === 0)) ElMessage.success('未发现违禁词')
    else if (ai?.issues?.length) ElMessage.warning(`AI 复核发现 ${ai.issues.length} 处合规风险`)
    else ElMessage.warning(`发现 ${bannedReport.value.hits.length} 处违禁表达`)
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    checkingBanned.value = false
  }
}

/* ============ 脚本质量评估（promptfoo/OpenEvals 风格多维度评分） ============ */
const evalResult = ref<any>(null)
const evaluating = ref(false)
const compareResult = ref<any[]>([])
const comparing = ref(false)

async function evaluateScriptQuality() {
  evaluating.value = true
  evalResult.value = null
  try {
    evalResult.value = await videoApi.evaluateScript({
      script: {
        title: scriptForm.title,
        hooks: scriptForm.hooks,
        script: scriptForm.script,
        sellingPoints: scriptForm.sellingPoints,
        targetAudience: scriptForm.targetAudience,
        painPoints: scriptForm.painPoints,
        scenes: scriptForm.scenes,
      },
      duration: scriptParams.duration,
    })
    ElMessage.success(`评估完成，总分 ${evalResult.value.overall} 分`)
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    evaluating.value = false
  }
}

async function compareScriptModels() {
  comparing.value = true
  compareResult.value = []
  try {
    const llmModels = (appStore.settings?.models || []).filter((m: any) => m.type === 'llm' && m.isEnabled).slice(0, 3)
    if (!llmModels.length) {
      ElMessage.warning('请先在模型管理中配置 LLM 模型')
      return
    }
    compareResult.value = await videoApi.compareScripts({
      script: {
        title: scriptForm.title,
        hooks: scriptForm.hooks,
        script: scriptForm.script,
        sellingPoints: scriptForm.sellingPoints,
        targetAudience: scriptForm.targetAudience,
        painPoints: scriptForm.painPoints,
        scenes: scriptForm.scenes,
      },
      modelIds: llmModels.map((m: any) => m.id),
      duration: scriptParams.duration,
    })
    ElMessage.success(`对比完成，共 ${compareResult.value.length} 个模型`)
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    comparing.value = false
  }
}

function evalScoreClass(score: number): string {
  if (score >= 85) return 'excellent'
  if (score >= 70) return 'good'
  if (score >= 60) return 'fair'
  return 'poor'
}

function evalProgressColor(score: number): string {
  if (score >= 85) return 'var(--app-success)'
  if (score >= 70) return 'var(--app-primary)'
  if (score >= 60) return 'var(--app-warning)'
  return 'var(--app-danger)'
}

const linkForm = reactive({ productUrl: '', platform: '1688' as NonNullable<VideoCreateInput['platform']> })
/**
 * 商品库带过来的一级分类。分类决定创作方式，不能只存在商品库里：
 * 视频页选完商品后要把它带到脚本、任务记录和出片闸门。
 */
const productCategory = ref('')
const productSubCategory = ref('')
const productId = ref('')
/** 平台侧商品 ID（1688 offerId 等）：商品库记录里带，用于跨链接复用分析 */
const productPlatformId = ref('')
const productImageUrl = ref('')
const productCategoryProfile = computed(() => categoryProfileOf(productCategory.value))
const videoMode = computed(() => productCategoryProfile.value.videoMode)

/** 分析结果里可当首帧的商品图（核验通过、未排除） */
const productImageCandidates = computed<string[]>(() => {
  const list = analysisResult.value?.images
  if (!Array.isArray(list)) return []
  return list
    .filter((img: any) => img && img.url && img.reachable !== false && img.suitable !== false)
    .map((img: any) => String(img.url))
})

watch(
  () => analysisResult.value?.images,
  () => {
    if (!productImageUrl.value || !productImageCandidates.value.includes(productImageUrl.value)) {
      productImageUrl.value = productImageCandidates.value[0] || ''
    }
  },
  { deep: true },
)
watch(
  () => analysisResult.value?.category,
  (value) => {
    if (productCategory.value || !value) return
    const profile = categoryProfileOf(String(value))
    // 只接受白名单里的一级分类；「女装裤子」这类二级分类没有对应创作策略，不拿来判断
    if (profile.value !== 'other' || String(value).includes('其他')) productCategory.value = profile.label
  },
)

const avatarFile = ref<File | null>(null)
const avatarMaterialId = ref('')
const voiceFile = ref<File | null>(null)

const voiceId = ref('')
const ttsText = ref('')
const addSubtitle = ref(true)

// 本地视频生成
const localGenVisible = ref(false)
const localGenLoading = ref(false)
const localGenResult = ref<any>(null)
const localGenBatchVisible = ref(false)
const localGenBatchResultVisible = ref(false)
const localGenBatchLoading = ref(false)
const localGenBatchResults = ref<any[]>([])
const localGenForm = reactive({
  topic: '',
  modelId: '',
  ratio: '9:16',
  duration: 30,
  ttsModelId: '',
  cloneModelId: '',
  voice: '',
  addSubtitle: true,
  script: null as any,
  productImageUrl: '',
  characterImageUrl: '',
  style: '',
})
const localGenResultVisible = ref(false)
const localGenBatchForm = reactive({
  style: '',
  modelId: '',
  items: [] as { topic: string; ratio: string; duration: number; ttsModelId: string; voice: string; addSubtitle: boolean; modelId?: string }[],
})

const createTasks = computed(() => taskStore.createTasks)
const currentTask = computed(() => createTasks.value.find((t) => t.id === currentTaskId.value) || null)
/** 全自动在规格卡里直接选形象/音色，不再要求先滚到第二步 */
const avatarMaterials = computed(() => appStore.getMaterialsByType('avatar'))
/** 人物图解析表：素材库，提交前用它把选择值翻成可出片的 url */
const avatarOptions = computed(() => buildAvatarOptions(appStore.materials as any))
const hasResult = computed(() => !!currentTask.value?.generatedVideo)

function startLocalGen() {
  if (!localGenForm.topic.trim()) return ElMessage.warning('请输入话题')
  localGenLoading.value = true
  localGenResult.value = null
  videoApi.localGenerate({
    topic: localGenForm.topic,
    modelId: localGenForm.modelId || undefined,
    ratio: localGenForm.ratio,
    duration: localGenForm.duration,
    ttsModelId: localGenForm.ttsModelId || undefined,
    cloneModelId: localGenForm.cloneModelId || undefined,
    voice: localGenForm.voice || undefined,
    addSubtitle: localGenForm.addSubtitle,
    productImageUrl: localGenForm.productImageUrl || undefined,
    characterImageUrl: localGenForm.characterImageUrl || undefined,
    category: analysisResult.value?.category || productCategory.value || undefined,
    style: localGenForm.style || undefined,
    script: localGenForm.script || undefined,
  }).then((res: any) => {
    // 后端是异步任务，返回 taskId；只有未来改成同步返回时才直接展示成片。
    if (res?.url) {
      localGenResult.value = res
      localGenResultVisible.value = true
      return
    }
    localGenVisible.value = false
    ElMessage.success('本地生成任务已提交，可在任务中心查看进度和成片')
    void router.push('/tasks')
  }).catch((err) => {
    console.error(err)
    // API 拦截器已弹错误提示
  }).finally(() => {
    localGenLoading.value = false
  })
}

function addBatchItem() {
  localGenBatchForm.items.push({ topic: '', ratio: '9:16', duration: 30, ttsModelId: '', voice: '', addSubtitle: true })
}

function localBatchStatusLabel(status: string): string {
  if (status === 'completed') return '成功'
  if (status === 'failed') return '失败'
  if (status === 'running') return '生成中'
  return '排队中'
}

function startLocalGenBatch() {
  const items = localGenBatchForm.items.filter((i) => i.topic.trim())
  if (items.length === 0) return ElMessage.warning('请至少添加一条话题')
  localGenBatchLoading.value = true
  localGenBatchResults.value = []
  videoApi.localGenerateBatch({
    items: items.map((i) => ({
      ...i,
      modelId: localGenBatchForm.modelId || i.modelId || undefined,
      style: localGenBatchForm.style || undefined,
    })),
  }).then((res: any) => {
    const taskIds: string[] = Array.isArray(res?.taskIds) ? res.taskIds : []
    // 后端返回的是任务 ID，不是已完成结果；按提交顺序回填话题，避免结果列表为空。
    localGenBatchResults.value = taskIds.map((taskId, index) => ({
      taskId,
      topic: items[index]?.topic || `任务 ${index + 1}`,
      status: 'queued',
      url: '',
    }))
    ElMessage.success(`已提交 ${taskIds.length} 个本地生成任务，可在任务中心查看进度和成片`)
    localGenBatchVisible.value = false
    localGenBatchResultVisible.value = true
  }).catch((err) => {
    console.error(err)
    // API 拦截器已弹错误提示
  }).finally(() => {
    localGenBatchLoading.value = false
  })
}

// 漫剧生成（ArcReel 风格）
const comicGenVisible = ref(false)
const comicGenLoading = ref(false)
const comicGenResult = ref<any>(null)
const comicGenForm = reactive({
  sourceText: '',
  ratio: '9:16',
  duration: 60,
  style: '',
  modelId: '',
  imageModelId: '',
  videoModelId: '',
  ttsModelId: '',
  cloneModelId: '',
  voice: '',
  addSubtitle: true,
  characterConsistency: true,
})

function startComicGen() {
  if (!comicGenForm.sourceText.trim()) return ElMessage.warning('请输入带货脚本或商品卖点')
  comicGenLoading.value = true
  comicGenResult.value = null
  videoApi.comicGenerate({
    sourceText: comicGenForm.sourceText,
    ratio: comicGenForm.ratio,
    duration: comicGenForm.duration,
    style: comicGenForm.style || undefined,
    modelId: comicGenForm.modelId || undefined,
    imageModelId: comicGenForm.imageModelId || undefined,
    videoModelId: comicGenForm.videoModelId || undefined,
    ttsModelId: comicGenForm.ttsModelId || undefined,
    cloneModelId: comicGenForm.cloneModelId || undefined,
    voice: comicGenForm.voice || undefined,
    addSubtitle: comicGenForm.addSubtitle,
    characterConsistency: comicGenForm.characterConsistency,
  }).then((res: any) => {
    comicGenResult.value = res
    ElMessage.success('漫剧生成任务已提交')
  }).catch((err) => {
    console.error(err)
    // API 拦截器已弹错误提示
  }).finally(() => {
    comicGenLoading.value = false
  })
}

function resetComicGen() {
  comicGenForm.sourceText = ''
  comicGenForm.ratio = '9:16'
  comicGenForm.duration = 60
  comicGenForm.style = ''
  comicGenForm.modelId = ''
  comicGenForm.imageModelId = ''
  comicGenForm.videoModelId = ''
  comicGenForm.ttsModelId = ''
  comicGenForm.voice = ''
  comicGenForm.addSubtitle = true
  comicGenForm.characterConsistency = true
  comicGenResult.value = null
}

function resetLocalGen() {
  localGenForm.topic = ''
  localGenForm.ratio = '9:16'
  localGenForm.duration = 30
  localGenForm.ttsModelId = ''
  localGenForm.voice = ''
  localGenForm.addSubtitle = true
  localGenForm.script = null
  localGenForm.productImageUrl = ''
  localGenForm.characterImageUrl = ''
  localGenForm.style = ''
  localGenResult.value = null
  localGenResultVisible.value = false
}

watch(structure, () => {
  // 脚本回填期间跳过合并，用户手动改结构时仍会实时合并
  if (applyingScript.value) return
  scriptForm.script = [
    structure.hook && `（钩子）${structure.hook}`,
    structure.pain && `（痛点）${structure.pain}`,
    structure.selling && `（卖点）${structure.selling}`,
    structure.trust && `（背书）${structure.trust}`,
    structure.cta && `（促单）${structure.cta}`,
  ].filter(Boolean).join('\n')
}, { deep: true })

/**
 * 用户手动改的商品档案/脚本也要跟着任务落库：
 * 以前只改内存，刷新就退回识别时的版本，看起来像「改了没保存」。
 */
let editorPersistTimer: ReturnType<typeof setTimeout> | undefined
watch(
  [productForm, scriptForm, scriptParams],
  () => {
    const id = currentTaskId.value
    if (!id || applyingScript.value || restoringTask) return
    if (editorPersistTimer) clearTimeout(editorPersistTimer)
    editorPersistTimer = setTimeout(() => {
      const hasScript = !!scriptForm.script.trim()
      const profile = analysisResult.value
        ? { ...analysisResult.value, ...profileFields() }
        : undefined
      persistTask(id, {
        // 还没生成脚本时停在「商品资料」阶段，别把空脚本写进去，
        // 否则刷新后会被误判成「脚本已生成、资料已确认」
        phase: hasScript ? 'scripting' : (analysisResult.value ? 'awaiting' : ''),
        productSnapshot: { ...productForm },
        ...(hasScript ? { script: scriptToType(scriptForm) } : {}),
        ...(profile ? { analysisResult: profile } : {}),
        duration: scriptParams.duration,
        ratio: scriptParams.ratio,
        resolution: scriptParams.resolution,
        width: currentSize.value.width,
        height: currentSize.value.height,
      })
      taskStore.updateCreateTask(id, {
        productSnapshot: { ...productForm },
        ...(hasScript ? { script: scriptToType(scriptForm) } : {}),
        ...(profile ? { analysisResult: profile } : {}),
      })
    }, 400)
  },
  { deep: true },
)

function applyStructure(script: string) {
  const pick = (label: string) => {
    const match = script.match(new RegExp(`（${label}）([^\\n]+)`))
    return match ? match[1].trim() : ''
  }
  structure.hook = pick('钩子') || pick('开场')
  structure.pain = pick('痛点')
  structure.selling = pick('卖点')
  structure.trust = pick('背书') || pick('信任')
  structure.cta = pick('促单') || pick('结尾')
  if (!structure.hook && script) structure.hook = script.split('\n')[0].slice(0, 60)
}

/**
 * 从商品库跳转过来（/video-create?product=xxx）：
 * 直接切到「商品链接创作」并把商品链接填好 —— 用户点「生成视频」就是想按这个商品出片，
 * 不该让他再手动切模式、再粘一次链接。平台按链接自动识别。
 */
function loadProduct(id: string) {
  const p = appStore.getProduct(id)
  if (!p) return
  productId.value = p.id
  productPlatformId.value = String(p.productId || '')
  productCategory.value = String(p.category || '')
  productSubCategory.value = String(p.subCategory || '')
  productForm.name = p.name
  productForm.price = String(p.price)
  scriptForm.title = p.name
  // 商品档案字段可能缺失，展开前统一兜底成数组
  const arr = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : [])
  const hooks = arr(p.hooks)
  const sellingPoints = arr(p.sellingPoints)
  const painPoints = arr(p.painPoints)
  scriptForm.hooks = [...hooks]
  scriptForm.sellingPoints = [...sellingPoints]
  scriptForm.targetAudience = [...arr(p.targetAudience)]
  scriptForm.painPoints = [...painPoints]
  structure.hook = hooks[0] || ''
  structure.pain = painPoints[0] || ''
  structure.selling = sellingPoints[0] || ''
  structure.trust = sellingPoints[1] || ''
  structure.cta = ''
  const firstImage = arr(p.images)[0]
  if (firstImage) productImageUrl.value = mediaUrl(firstImage)
  if (p.sourceUrl) {
    linkForm.productUrl = p.sourceUrl
    linkForm.platform = detectProductPlatform(p.sourceUrl)
    // 提示要短：商品标题往往二三十个字，整句塞进 toast 会撑成一整条横幅
    ElMessage.success('已载入商品，链接已填好')
  } else {
    ElMessage.warning('商品档案里没有商品链接，请到商品库编辑补上')
  }
  // 商品库带过来的商品也先查一次分析缓存，避免从商品库进来又重复识别
  void checkCachedProductAnalysis().then((cached) => {
    if (cached) ElMessage.success('这个商品已有历史分析，确认规格后点「分析并核验商品」可直接复用')
  })
}

/**
 * 任务中心「前往处理 / 查看」带 ?task=<id> 跳过来：直接打开这条任务。
 * 任务列表在 App 启动时拉过一次，这里再拉一遍兜底（刚创建的任务可能还没进本地列表）。
 */
async function openTaskById(id: string) {
  if (!id) return
  await taskStore.loadTasks()
  const task = taskStore.createTasks.find((t) => t.id === id)
  if (!task) {
    ElMessage.warning('任务不存在或已被删除')
    return
  }
  if (task.type === 'video') {
    ElMessage.warning('视频切片创作已下线，该历史任务无法继续打开')
    return
  }
  viewTask(task)
}

onMounted(async () => {
  // 角色参考库可能刚往素材库写了人物图 / 一键生图结果，进页面先同步一次
  void appStore.refreshMaterials()
  const pid = route.query.product as string | undefined
  if (pid) {
    loadProduct(pid)
    // 从商品库点「生成视频」进来时，目标是这个商品；不要再恢复最近一条任务把它覆盖掉
    return
  }
  // 爆款「借鉴创作」/ 复刻页「带去创作」带过来的参考拆解：先挂上，商品分析回来时自动合并
  const refId = String(route.query.ref || '')
  if (refId) {
    const record = referenceStore.get(refId)
    if (record) {
      applyReference(record)
      return
    }
    ElMessage.warning('参考拆解不存在或已被移除，可以在当前页重新选择视频分析')
  }
  if (autoRefStart.value) {
    showReferencePicker.value = true
    return
  }
  const tid = route.query.task as string | undefined
  if (tid) {
    await openTaskById(tid)
    return
  }
  // 刷新页面后恢复最近一条创作任务：以前分析状态和参数只活在内存里，
  // 一刷新就变成空白页，用户以为「生成完了又没了」。
  await taskStore.loadTasks()
  const latest = taskStore.createTasks[0]
  if (latest) {
    viewTask(latest)
    ElMessage.info('已恢复上次的创作任务')
  }
})

onBeforeUnmount(() => {
  pollAbort.abort()
  if (editorPersistTimer) clearTimeout(editorPersistTimer)
})

watch(currentTask, (task) => {
  if (task?.script && !scriptForm.script) applyScript(task.script)
})

/** 重新识别前清掉上一次的分析/脚本草稿，避免新旧内容混在一份工作台里 */
function clearAnalysisWorkbench() {
  analysisResult.value = null
  profileConfirmed.value = false
  scriptForm.title = ''
  scriptForm.hooks = []
  scriptForm.script = ''
  scriptForm.sellingPoints = []
  scriptForm.targetAudience = []
  scriptForm.painPoints = []
  scriptForm.scenes = []
  productForm.shop = ''
  productForm.audienceAge = ''
  structure.hook = ''
  structure.pain = ''
  structure.selling = ''
  structure.trust = ''
  structure.cta = ''
  hookCandidates.value = null
  bannedReport.value = null
  evalResult.value = null
  compareResult.value = []
}

async function analyze() {
  if (!specConfirmed.value) {
    ElMessage.warning('请先选择并确认成片时长与画面尺寸，再识别商品生成脚本')
    return
  }
  if (!linkForm.productUrl.trim()) return ElMessage.warning('请粘贴商品详情页链接')
  // 平台按链接自动识别：页面上不再让人先选 1688 / 快分销 / 精选联盟
  linkForm.platform = detectProductPlatform(linkForm.productUrl)
  const input: VideoCreateInput = {
    productUrl: linkForm.productUrl,
    platform: linkForm.platform,
    productCategory: productCategory.value || undefined,
    productSubCategory: productSubCategory.value || undefined,
    productId: productId.value || undefined,
  }

  isAnalyzing.value = true
  flowCanceled = false
  pollAbort = new AbortController()
  // 分析阶段就用同一个 id 在后端登记，出片时复用它：刷新后脚本、时长、尺寸、
  // 成片都还在同一条任务里，不会出现「分析中一条、生成中另一条」。
  const taskId = generateId('vct_')
  const now = new Date().toISOString()
  const task: VideoCreateTask = {
    id: taskId, type: 'link', status: 'analyzing', progress: 20,
    input, duration: scriptParams.duration, ratio: scriptParams.ratio,
    resolution: scriptParams.resolution,
    width: currentSize.value.width, height: currentSize.value.height,
    productCategory: productCategory.value || undefined,
    productSubCategory: productSubCategory.value || undefined,
    productImageUrl: productImageUrl.value || undefined,
    createdAt: now, updatedAt: now,
  }
  taskStore.addCreateTask(task)
  currentTaskId.value = taskId
  clearAnalysisWorkbench()
  try {
    await tasksApi.create({
      id: taskId,
      kind: 'create',
      data: {
        type: 'link',
        input: serializableInput(input),
        title: productForm.name || linkForm.productUrl || '视频创作任务',
        phase: 'analyzing',
        duration: scriptParams.duration,
        ratio: scriptParams.ratio,
        resolution: scriptParams.resolution,
        width: currentSize.value.width,
        height: currentSize.value.height,
        specConfirmed: true,
        avatarMaterialId: avatarMaterialId.value || undefined,
        voiceId: voiceId.value || undefined,
        productCategory: productCategory.value || undefined,
        productSubCategory: productSubCategory.value || undefined,
        productImageUrl: productImageUrl.value || undefined,
        // 选用的模型随任务落库：刷新后读数与回看都要能看到这一条跑的是哪个模型
        models: { llm: llmModelId.value || undefined, video: videoModelId.value || undefined },
      },
    })
  } catch (error) {
    console.warn('[video-create] 分析任务登记失败，出片时可能无法复用该记录：', error)
  }

  try {
    // 带上用户选的语言模型：商品资料抽取与看图判断都走它。
    // taskId 让后端把「这条创作任务」挂到分析缓存上，删除任务时一起清理。
    const result: any = await videoApi.analyzeProductUrl(
      linkForm.productUrl,
      detectProductPlatform(linkForm.productUrl),
      llmModelId.value || undefined,
      {
        taskId,
        productId: productId.value || undefined,
        platformProductId: productPlatformId.value || undefined,
      },
    )
    // 分析期间用户把任务删了：结果直接丢弃，别接着生成脚本
    if (flowCanceled) return

    applyProfile(result)
    // 资料先给用户核对：这一步不自动写脚本，确认后才交给模型
    profileConfirmed.value = false
    const analysisPatch: Partial<VideoCreateTask> = {
      status: 'awaiting', progress: 45,
      analysisResult: result,
      dataSource: result?.dataSource || '',
      dataSourceLabel: result?.dataSourceLabel || '',
      dataSourceWarning: result?.warning || '',
      productCategory: productCategory.value || undefined,
      productImageUrl: productImageUrl.value || undefined,
      productSnapshot: {
        name: productForm.name, price: productForm.price, spec: productForm.spec,
      },
      profileConfirmed: false,
    }
    taskStore.updateCreateTask(taskId, analysisPatch)
    persistTask(taskId, {
      phase: 'awaiting', ...analysisPatch,
      specConfirmed: true,
    })
    if (!result?.verified) {
      ElMessage.warning('商品资料不完整，请先补全再生成脚本')
    } else if (!scriptForm.sellingPoints.length) {
      ElMessage.warning('商品数据已核验，但模型没抽到卖点，请手动补充后再生成脚本')
    } else if (result?.fromCache) {
      ElMessage.success('已复用历史商品分析，请确认卖点/人群与图片后生成脚本')
    } else {
      ElMessage.success('已核验商品真实资料，请确认卖点/人群与图片后生成脚本')
    }
  } catch (error) {
    console.error(error)
    taskStore.updateCreateTask(taskId, { status: 'failed', progress: 0 })
    persistTask(taskId, { status: 'failed', phase: '' })
    // 报错发生在请求前或接口返回里，都拿 message 兜一遍：
    // 「未配置文本模型」是必配项缺失，直接给个去设置页的入口，别让用户自己去猜在哪加
    const message = error instanceof Error ? error.message : ''
    const needLogin = (error as any)?.response?.status === 428
      || (error as any)?.response?.data?.code === 428
      || /1688 选品登录/.test(message)
    if (needLogin) {
      void guideTo1688Login(message)
    } else if (/未配置.{0,6}模型|模型.{0,4}未配置/.test(message)) {
      void guideToModelSetup()
    }
    // API 拦截器已弹错误提示
  } finally {
    isAnalyzing.value = false
  }
}

/** 真实商品数据拿不到时给明确出路，不用模型推演出来的价格/卖点糊弄用户 */
async function guideTo1688Login(reason: string) {
  try {
    await ElMessageBox.confirm(
      `${reason}\n\n没有真实商品数据就不会生成脚本，避免编造价格与卖点。登录后回到本页重试即可。`,
      '需要先登录 1688',
      { confirmButtonText: '去扫码登录', cancelButtonText: '稍后', type: 'warning' },
    )
    void router.push('/settings#claw-login')
  } catch { /* 用户点稍后 */ }
}

/** 引导去设置页添加模型：带上类型，落地即打开添加弹窗 */
async function guideToModelSetup() {
  try {
    await ElMessageBox.confirm(
      '创作需要语言模型来生成商品卖点、钩子与脚本。现在去「设置 → 模型配置」添加一个语言模型（填 API 地址和 Key，保存后会自动设为默认）。',
      '还差一个语言模型',
      { confirmButtonText: '去设置', cancelButtonText: '稍后', type: 'warning' },
    )
    void router.push('/settings?addModel=llm')
  } catch { /* 用户点稍后 */ }
}

async function generateScript() {
  const taskId = currentTaskId.value
  if (!analysisResult.value || !taskId) return
  if (!profileConfirmed.value) {
    ElMessage.warning('请先核对并确认商品资料，再生成脚本')
    return
  }
  if (!productCategory.value) {
    ElMessage.warning('请先选择商品一级分类，分类决定后续是人物上身图还是商品图直出')
    return
  }
  if (flowCanceled) return
  scriptLoading.value = true
  try {
    // 交给模型的是用户确认过的资料（含手改后的卖点/人群/图片），不是模型上一轮的原始输出
    const profile = { ...analysisResult.value, ...profileFields() }
    const result = await videoApi.generateScript({
      type: 'link',
      profile,
      // duration 必须跟用户选的时长一致：以前这里写死 60，脚本按 60 秒写、成片按 30 秒剪
      preferences: { style: '带货口播', duration: scriptParams.duration, resolution: scriptParams.resolution },
      style: scriptParams.style || undefined,
      duration: scriptParams.duration,
      ratio: scriptParams.ratio,
      // 一级分类决定品类话术模板：传 value（apparel），后端按 CATEGORY_PROMPTS 取
      category: productCategoryProfile.value.value,
      modelId: llmModelId.value || undefined,
    })
    if (flowCanceled) return
    applyScript(result)
    const script = scriptToType(result)
    taskStore.updateCreateTask(taskId, { status: 'scripting', progress: 70, script, resolution: scriptParams.resolution })
    persistTask(taskId, {
      phase: 'scripting', script,
      duration: scriptParams.duration,
      ratio: scriptParams.ratio,
      resolution: scriptParams.resolution,
      width: currentSize.value.width,
      height: currentSize.value.height,
      title: script.title || productForm.name,
      profileConfirmed: true,
    })
    if (!script.script.trim()) {
      ElMessage.warning('模型没返回脚本正文，请点「重新生成」再试一次')
      return
    }
    ElMessage.success('脚本已生成，可编辑五段结构')
  } catch (error) {
    console.error(error)
    // 失败原因写进任务，任务卡不再只显示笼统的「请重试」
    const message = error instanceof Error ? error.message : '脚本生成失败'
    if (!flowCanceled) {
      taskStore.updateCreateTask(taskId, { status: 'failed', progress: 0, errorMessage: message })
      persistTask(taskId, { status: 'failed', phase: '', errorMessage: message })
    }
  } finally {
    scriptLoading.value = false
  }
}

function scriptToType(result: any): VideoScript {
  return {
    title: result.title || '',
    hooks: result.hooks || [],
    script: result.script || '',
    sellingPoints: result.sellingPoints || [],
    targetAudience: result.targetAudience || [],
    painPoints: result.painPoints || [],
    scenes: result.scenes || [],
  }
}

/** 把核验后的商品资料回填到可编辑表单：用户改的就是最终交给模型的资料 */
/** 按链接抓取商品资料：只提取页面信息回填，不做真实数据核验 */
async function fetchProduct() {
  const url = linkForm.productUrl.trim()
  if (!url) return ElMessage.warning('请先粘贴商品详情页链接')
  if (fetchingProduct.value) return
  fetchingProduct.value = true
  try {
    const res: any = await productsApi.fetchUrl({ url, platform: detectProductPlatform(url) })
    linkForm.productUrl = res.sourceUrl || url
    applyProfile(res)
    ElMessage.success('已抓取页面资料，请核对卖点 / 图片后点「分析并核验商品」')
  } catch (error) {
    console.error(error)
  } finally {
    fetchingProduct.value = false
  }
}

function applyReferenceFromPicker(record: ReferenceAnalysis) {
  initialRefUrl.value = ''
  initialRefTitle.value = ''
  initialRefTrend.value = ''
  autoRefStart.value = false
  // 自动分析参数只用于本次进入页面，成功后清掉，刷新不会重复分析同一条视频
  const query = { ...route.query }
  delete query.refUrl
  delete query.refTitle
  delete query.refTrend
  delete query.autoRef
  void router.replace({ query })
  applyReference(record)
}

/** 选择一条已完成的参考拆解；只在脚本字段上合并，商品事实仍以当前商品为准 */
function applyReference(record: ReferenceAnalysis) {
  referenceAnalysis.value = record
  if (analysisResult.value) {
    // 已有商品分析：重新套一遍 profile，让 applyProfile 按「参考优先」合并字段
    applyProfile(analysisResult.value)
  } else {
    fillReferenceFields(record)
    ElMessage.info('已引用参考拆解，继续分析商品后即可生成脚本')
  }
}

function fillReferenceFields(record: ReferenceAnalysis) {
  if (record.hooks.length) scriptForm.hooks = [...record.hooks]
  if (record.sellingPoints.length) scriptForm.sellingPoints = [...record.sellingPoints]
  if (record.targetAudience.length) scriptForm.targetAudience = [...record.targetAudience]
  if (record.painPoints.length) scriptForm.painPoints = [...record.painPoints]
  if (record.script) scriptForm.script = record.script
  if (record.scenes.length) {
    scriptForm.scenes = record.scenes.map((scene, index) => ({
      ...scene,
      id: scene.id || generateId('scene_'),
      order: index + 1,
      visualPrompt: scene.visualPrompt || scene.description || '',
      narration: scene.narration || '',
      duration: Number(scene.duration ?? 0),
    }))
  }
}

/** 商品分析回来时，参考拆解的钩子/卖点/人群/痛点优先；商品名称价格规格永远用商品分析 */
function referenceValue<K extends keyof ReferenceAnalysis>(key: K): ReferenceAnalysis[K] | null {
  const record = referenceAnalysis.value
  if (!record) return null
  const value = record[key]
  if (Array.isArray(value) ? value.length > 0 : Boolean(value)) return value
  return null
}

function applyProfile(result: any) {
  if (!result) return
  const str = (v: unknown) => String(v ?? '').trim()
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(String).filter(Boolean) : [])
  analysisResult.value = result
  productForm.name = str(result.name) || productForm.name
  productForm.price = str(result.price)
  productForm.spec = str(result.spec)
  productForm.shop = str(result.shop)
  productForm.audienceAge = str(result.audienceAge)
  scriptForm.title = str(result.name) || scriptForm.title
  scriptForm.hooks = (referenceValue('hooks') as string[] | null) || arr(result.hooks)
  scriptForm.sellingPoints = (referenceValue('sellingPoints') as string[] | null) || arr(result.sellingPoints)
  scriptForm.targetAudience = (referenceValue('targetAudience') as string[] | null) || arr(result.targetAudience)
  scriptForm.painPoints = (referenceValue('painPoints') as string[] | null) || arr(result.painPoints)
  const referenceScript = referenceValue('script') as string | null
  if (referenceScript) scriptForm.script = referenceScript
  const referenceScenes = referenceValue('scenes') as ReferenceAnalysis['scenes'] | null
  if (referenceScenes) {
    scriptForm.scenes = referenceScenes.map((scene, index) => ({
      ...scene,
      id: scene.id || generateId('scene_'),
      order: index + 1,
      visualPrompt: scene.visualPrompt || scene.description || '',
      narration: scene.narration || '',
      duration: Number(scene.duration ?? 0),
    }))
  }
  // 图片核验结果里第一张可用图先作为商品首帧候选；用户之后在商品图里改选会覆盖它
  const usableImage = Array.isArray(result.images)
    ? result.images.find((img: any) => img && img.url && img.reachable !== false && img.suitable !== false)
    : null
  if (usableImage?.url && (!productImageUrl.value || !productImageCandidates.value.includes(productImageUrl.value))) {
    productImageUrl.value = String(usableImage.url)
  }
  // 商品库选过分类时以商品库为准；只有分析结果明确返回白名单一级分类才回填
  if (!productCategory.value && result.category) {
    const profile = categoryProfileOf(String(result.category))
    if (profile.value !== 'other' || String(result.category).includes('其他')) productCategory.value = profile.label
  }
}

/** 资料确认后才生成脚本：确认的是「事实」，不是模型写的正文 */
async function confirmProfile() {
  if (!analysisResult.value) return ElMessage.warning('请先识别商品')
  if (!productForm.name.trim()) return ElMessage.warning('请先填写商品名称')
  if (!scriptForm.sellingPoints.length) return ElMessage.warning('至少保留一条商品卖点')
  profileConfirmed.value = true
  const taskId = currentTaskId.value
  if (taskId) {
    // 把用户手改后的资料写回任务，刷新后还是这份，不会退回模型原始输出
    const profile = { ...analysisResult.value, ...profileFields() }
    analysisResult.value = profile
    taskStore.updateCreateTask(taskId, { analysisResult: profile, profileConfirmed: true, status: 'scripting', progress: 55 })
    persistTask(taskId, { analysisResult: profile, profileConfirmed: true, phase: 'scripting' })
  }
  await generateScript()
}

/** 当前表单里的事实字段，写回 profile 用 */
function profileFields() {
  return {
    name: productForm.name,
    price: productForm.price,
    spec: productForm.spec,
    shop: productForm.shop,
    audienceAge: productForm.audienceAge,
    category: productCategory.value,
    subCategory: productSubCategory.value,
    hooks: [...scriptForm.hooks],
    sellingPoints: [...scriptForm.sellingPoints],
    targetAudience: [...scriptForm.targetAudience],
    painPoints: [...scriptForm.painPoints],
  }
}

/** 勾选/取消某张商品图是否用于视频 */
function toggleProfileImage(index: number) {
  const list = analysisResult.value?.images
  if (!Array.isArray(list) || !list[index]) return
  const img = list[index]
  if (img.reachable === false) return
  img.suitable = img.suitable === false
  // 商品首帧必须仍是核验通过的图；用户取消勾选时自动换到下一张
  if (!productImageCandidates.value.includes(productImageUrl.value)) {
    productImageUrl.value = productImageCandidates.value[0] || ''
  }
  const taskId = currentTaskId.value
  if (taskId) persistTask(taskId, { analysisResult: analysisResult.value })
}


function applyScript(result: any) {
  const s = scriptToType(result)
  // 回填结构前先挡住 watch，避免 applyStructure 把原始多行脚本覆盖掉
  applyingScript.value = true
  scriptForm.title = s.title
  scriptForm.hooks = [...s.hooks]
  scriptForm.sellingPoints = [...s.sellingPoints]
  scriptForm.targetAudience = [...s.targetAudience]
  scriptForm.painPoints = [...s.painPoints]
  scriptForm.scenes = s.scenes.map((scene) => ({ ...scene, id: scene.id || generateId('scene_') }))
  applyStructure(s.script)
  scriptForm.script = s.script
  productForm.name = s.title || productForm.name
  // watch 跑完后再复位，用户之后手动编辑五段结构仍会实时合并到完整脚本
  void nextTick(() => { applyingScript.value = false })
}

function addScene() {
  scriptForm.scenes.push({ id: generateId('scene_'), order: scriptForm.scenes.length + 1, visualPrompt: '', narration: '', duration: 5 })
}

async function generate() {
  if (!specConfirmed.value) return ElMessage.warning('请先确认成片时长、画幅与分辨率')
  // 画面来源由商品一级分类决定：
  // - 人物向分类（服饰/鞋包/美妆/饰品）要人物图，商品细节交给脚本分镜；
  // - 商品向分类（数码/家电/家居/食品/日用品）直接用核验通过的商品图做首帧；
  // - 其他分类二选一，用户已经选了什么就用什么。
  const hasAvatar = !!avatarFile.value || !!avatarMaterialId.value
  const hasProductImage = !!productImageUrl.value
  const hasVoice = !!voiceFile.value || !!voiceId.value
  const flow = videoMode.value
  if (flow === 'character' && !hasAvatar) return ElMessage.warning('该商品属于人物向分类，请先选择人物图片或生成人物上身图')
  if (flow === 'product' && !hasProductImage) return ElMessage.warning('该商品属于商品向分类，请先在商品图里选择一张可用首帧')
  if (flow === 'optional' && !hasAvatar && !hasProductImage) return ElMessage.warning('请先选择人物图片或商品首帧图')
  if (!hasVoice) return ElMessage.warning('请先选择音色（创作规格或素材选择里）')
  { const msg = requireModel(appStore.settings.models, 'video', videoModelId.value); if (msg) return ElMessage.warning(msg) }
  { const msg = requireModel(appStore.settings.models, 'tts', ttsModelId.value); if (msg) return ElMessage.warning(msg) }
  if (!scriptForm.script) return ElMessage.warning('请先分析商品并确认脚本')

  const taskId = currentTaskId.value
  if (!taskId) return
  if (flowCanceled) return
  // 每次出片用新的 controller：上一次的 signal 可能已因删除任务而 aborted
  pollAbort = new AbortController()
  const script = scriptToType(scriptForm)
  taskStore.updateCreateTask(taskId, {
    status: 'generating', progress: 80, script,
    duration: scriptParams.duration, ratio: scriptParams.ratio, resolution: scriptParams.resolution,
    width: currentSize.value.width, height: currentSize.value.height,
  })
  persistTask(taskId, {
    phase: '', script,
    duration: scriptParams.duration, ratio: scriptParams.ratio, resolution: scriptParams.resolution,
    width: currentSize.value.width, height: currentSize.value.height,
  })

  try {
    let video: GeneratedVideo

    // 选素材库人物时没有本地 File，把解析出的 url 作为 avatarUrl 提交（后端已支持 body.avatarUrl）
    const avatarUrl = !avatarFile.value && avatarMaterialId.value
      ? avatarUrlOf(avatarMaterialId.value, avatarOptions.value) || undefined
      : undefined
    // 时长与画面尺寸跟脚本参数走：后端按 duration 出片、按 width×height 校验成片尺寸
    const size = currentSize.value
    // 消费后端结果，脚本与切片配置一并提交
    const payload = await videoApi.startCreateTask({
      script: scriptForm,
      taskId,
      modelId: videoModelId.value || undefined,
      ttsModelId: ttsModelId.value || undefined,
      cloneModelId: cloneModelId.value || undefined,
      avatarImage: flow === 'product' ? undefined : (avatarFile.value || undefined),
      // 商品图直出：商品向分类优先商品首帧；人物向/其他分类优先人物图
      avatarUrl: flow === 'product' ? undefined : avatarUrl,
      imageUrl: flow === 'product'
        ? (productImageUrl.value || undefined)
        : (!avatarUrl && !avatarFile.value ? (productImageUrl.value || undefined) : undefined),
      voiceAudio: voiceFile.value || undefined,
      voiceId: voiceId.value || undefined,
      addSubtitle: addSubtitle.value,
      duration: scriptParams.duration,
      ratio: scriptParams.ratio,
      resolution: scriptParams.resolution,
      width: size.width,
      height: size.height,
    })
    video = await resolveBackendVideo(payload, {
      taskId,
      kind: 'create',
      onProgress: (p) => taskStore.updateCreateTask(taskId, { progress: p }),
      signal: pollAbort.signal,
    })
    if (flowCanceled) return

    taskStore.updateCreateTask(taskId, {
      status: 'completed', progress: 100, generatedVideo: video,
      duration: scriptParams.duration, ratio: scriptParams.ratio, resolution: scriptParams.resolution,
      width: size.width, height: size.height,
    })
    persistTask(taskId, {
      phase: '', duration: scriptParams.duration, ratio: scriptParams.ratio, resolution: scriptParams.resolution,
      width: size.width, height: size.height,
      generatedVideo: video,
    })
    appStore.addGeneratedVideo(video)
    ElMessage.success('视频生成完成！')
    // 出片完成自动进入发布步骤
    currentStep.value = 4
  } catch (error) {
    console.error(error)
    const message = error instanceof Error ? error.message : '视频生成失败'
    if (flowCanceled) return
    taskStore.updateCreateTask(taskId, { status: 'failed', progress: 0, errorMessage: message })
    persistTask(taskId, { phase: '', status: 'failed', errorMessage: message })
    // API 拦截器已弹错误提示
  }
}

/** 视频页内生成人物上身图后，直接把它设为本次出片的人物图 */
async function onCharacterGenerated(payload: { materialId?: string; url?: string }) {
  if (!payload?.materialId) {
    ElMessage.warning('人物上身图已生成，但未写入素材库；请到角色参考库查看')
    return
  }
  avatarMaterialId.value = payload.materialId
  avatarFile.value = null
  // 素材库列表要刷新，MediaPicker 才能按 id 找到刚生成的图
  await appStore.refreshMaterials()
  ElMessage.success('人物上身图已选用，继续下一步即可出片')
}

function reset() {
  isAnalyzing.value = false
  productLookupToken += 1
  analysisResult.value = null
  currentTaskId.value = ''
  linkForm.productUrl = ''
  productId.value = ''
  productPlatformId.value = ''
  productCategory.value = ''
  productSubCategory.value = ''
  productImageUrl.value = ''
  productForm.name = ''
  productForm.price = ''
  productForm.spec = ''
  productForm.shop = ''
  productForm.audienceAge = ''
  scriptForm.title = ''
  scriptForm.hooks = []
  scriptForm.script = ''
  scriptForm.sellingPoints = []
  scriptForm.targetAudience = []
  scriptForm.painPoints = []
  scriptForm.scenes = []
  structure.hook = ''
  structure.pain = ''
  structure.selling = ''
  structure.trust = ''
  structure.cta = ''
  avatarFile.value = null
  avatarMaterialId.value = ''
  voiceFile.value = null
  voiceId.value = ''
  ttsText.value = ''
  ttsModelId.value = ''
  addSubtitle.value = true
  scriptParams.style = ''
  scriptParams.duration = 30
  scriptParams.ratio = '9:16'
  scriptParams.resolution = DEFAULT_VIDEO_RESOLUTION
  // 新建任务要重新确认规格，不能沿用上一条任务的选择
  specConfirmed.value = false
  profileConfirmed.value = false
  hookCandidates.value = null
  bannedReport.value = null
  publishCopy.value = null
  publishTitle.value = ''
  previewUrl.value = ''
  showPreview.value = false
  resetLocalGen()
  currentStep.value = 1
  publishPlatforms.value = ['douyin']
  publishScheduledAt.value = ''
}

function viewTask(value: VideoCreateTask | VideoCloneTask) {
  const task = value as VideoCreateTask
  currentTaskId.value = task.id
  // 历史图片任务只能看脚本：图片入口已下线，重新出片必须走商品链接
  if (task.type && task.type !== 'link') {
    ElMessage.info('商品图创作已下线，该历史任务可查看脚本，继续出片请新建商品链接任务')
  }
  flowCanceled = false
  pollAbort = new AbortController()
  // 时长/尺寸改用任务记录里的值，不能用页面默认值：用户选过 60 秒横屏，
  // 刷新后如果被 30 秒竖屏覆盖，再生成就是另一个规格了
  restoringTask = true
  if (task.duration) scriptParams.duration = task.duration
  if (task.ratio) scriptParams.ratio = task.ratio
  if (task.resolution) scriptParams.resolution = task.resolution
  // 只有用户真的确认过规格才算前置步骤完成；只是打开旧任务仍需先看规格页
  specConfirmed.value = Boolean((task as any).specConfirmed)
  void nextTick(() => { restoringTask = false })
  if (task.input?.productUrl) {
    linkForm.productUrl = task.input.productUrl
    linkForm.platform = task.input.platform || detectProductPlatform(task.input.productUrl)
  }
  if (task.productCategory) productCategory.value = task.productCategory
  if (task.productSubCategory) productSubCategory.value = task.productSubCategory
  if (task.productImageUrl) productImageUrl.value = task.productImageUrl
  const snapshot = task.productSnapshot
  if (snapshot) {
    productForm.name = String(snapshot.name ?? '')
    productForm.price = String(snapshot.price ?? '')
    productForm.spec = String(snapshot.spec ?? '')
  }
  // 全自动选过的人物图/音色也要恢复，否则刷新后合规校验会说「没选」
  if (task.avatarMaterialId) avatarMaterialId.value = task.avatarMaterialId
  if (task.voiceId) voiceId.value = task.voiceId
  if (task.analysisResult) applyProfile(task.analysisResult)
  else if (task.script) analysisResult.value = task.script
  // 有脚本就视为资料已确认过（老任务没有 profileConfirmed 字段）
  profileConfirmed.value = Boolean(task.profileConfirmed ?? task.script)
  if (task.generatedVideo) {
    previewUrl.value = task.generatedVideo.url
    showPreview.value = true
    currentStep.value = 4
  } else if (task.script) {
    applyScript(task.script)
    currentStep.value = 1
  } else if (analysisResult.value) {
    currentStep.value = 1
  }
}

/** 失败任务重试：回填原任务的脚本与参数，重新生成 */
async function retryTask(task: VideoCreateTask | VideoCloneTask) {
  const create = task as VideoCreateTask
  currentTaskId.value = create.id
  // 重试是一次全新的流程：清掉之前「任务被删」的取消标记，否则一进来就 return
  flowCanceled = false
  pollAbort = new AbortController()
  if (create.input?.productUrl) {
    linkForm.productUrl = create.input.productUrl
    linkForm.platform = create.input.platform || '1688'
  }
  if (create.script) applyScript(create.script)
  if (create.duration) scriptParams.duration = create.duration
  if (create.ratio) scriptParams.ratio = create.ratio
  if (create.resolution) scriptParams.resolution = create.resolution
  specConfirmed.value = true
  taskStore.updateCreateTask(create.id, {
    status: 'scripting', progress: 70, errorMessage: undefined,
    duration: scriptParams.duration, ratio: scriptParams.ratio, resolution: scriptParams.resolution,
  })
  // 商品图创作已下线：历史图片任务没有链接、本地图片也无法恢复，重试走不通
  if (create.type && create.type !== 'link') {
    ElMessage.warning('该历史任务不是商品链接创作，请新建任务并粘贴商品链接后重试')
    return
  }
  ElMessage.info('已回填原任务参数，正在重新生成')
  await generate()
}

/**
 * 用户确认删除的瞬间就停前端流程，不等 DELETE 返回。
 * 分析和脚本是页面自己发起的同步请求（不在后端任务队列里），
 * 后端删了记录也不会中断它们，所以这里必须自己收手，否则会出现
 * 「显示已删除，进度却还在涨」。
 */
function onTaskDeleting(task: VideoCreateTask | VideoCloneTask) {
  if (task.id !== currentTaskId.value) return
  flowCanceled = true
  isAnalyzing.value = false
  scriptLoading.value = false
  pollAbort.abort()
}

/** 删除成功后把工作台一起清掉：只删卡片、留着分析结果会被误认成「还在分析中」 */
function onTaskDeleted(task: VideoCreateTask | VideoCloneTask) {
  if (task.id !== currentTaskId.value) return
  flowCanceled = true
  isAnalyzing.value = false
  scriptLoading.value = false
  pollAbort.abort()
  currentTaskId.value = ''
  reset()
}

/** 后端删除失败，任务已回滚到列表：允许这条任务继续操作 */
function onTaskDeleteFailed(task: VideoCreateTask | VideoCloneTask) {
  if (task.id !== currentTaskId.value) return
  flowCanceled = false
  pollAbort = new AbortController()
  ElMessage.warning('删除失败，任务已恢复')
}

function statusType(status: string): 'success' | 'danger' | 'warning' | 'info' {
  if (status === 'completed') return 'success'
  if (status === 'failed') return 'danger'
  if (['generating', 'analyzing', 'awaiting', 'scripting'].includes(status)) return 'warning'
  return 'info'
}

function statusLabel(status: string) {
  const map: Record<string, string> = {
    analyzing: '分析中', awaiting: '待确认资料', scripting: '脚本中', generating: '生成中', completed: '已完成', failed: '失败',
  }
  return map[status] || status
}

/* ============ 向导步骤 ============ */
const currentStep = ref(1)
const steps = [
  { title: '脚本生成' },
  { title: '素材选择' },
  { title: '预览生成' },
  { title: '发布' },
]

function canAccessStep(step: number): boolean {
  if (step <= 1) return true
  if (step <= 3) return !!analysisResult.value
  return !!currentTask.value?.generatedVideo
}

function goToStep(step: number) {
  if (step === currentStep.value || !canAccessStep(step)) return
  currentStep.value = step
}

function nextStep() {
  if (currentStep.value < steps.length) goToStep(currentStep.value + 1)
}

function prevStep() {
  if (currentStep.value > 1) goToStep(currentStep.value - 1)
}

/* ============ 发布（复用分发中心的发布记录 + 后端分发服务） ============ */
const publishPlatforms = ref<string[]>(['douyin'])
const publishScheduledAt = ref('')
const publishing = ref(false)
const publishCopy = ref<{ titles: string[]; hashtags: string[]; description: string } | null>(null)
const generatingCopy = ref(false)
const publishTitle = ref('')

/** 生成发布文案：走「发布文案」技能 + LLM；未配语言模型时提示去设置 */
async function generatePublishCopy() {
  if (!llmModelId.value) return ElMessage.warning('请先在上方选择一个语言模型，用于生成发布文案')
  generatingCopy.value = true
  try {
    publishCopy.value = await videoApi.publishCopy({
      title: scriptForm.title || '',
      script: scriptForm.script,
      platform: publishPlatforms.value[0] || 'douyin',
      modelId: llmModelId.value,
    })
    ElMessage.success('发布文案已生成')
  } catch (error) {
    console.error(error)
  } finally {
    generatingCopy.value = false
  }
}

/** 点击生成的标题：采用为本次发布标题，发布记录会用它 */
function pickPublishTitle(title: string) {
  publishTitle.value = title
  ElMessage.success('已采用该标题，发布时使用')
}

// 网页版自动化发布平台（抖音/小红书/快手）：扫码登录即可
const publishPlatformOptions = [
  { value: 'douyin', label: '抖音' },
  { value: 'xiaohongshu', label: '小红书' },
  { value: 'kuaishou', label: '快手' },
]

const videoPublishRecords = computed(() =>
  appStore.publishRecords.filter((r) => r.videoId === currentTask.value?.generatedVideo?.id)
)

function togglePublishPlatform(p: string) {
  const i = publishPlatforms.value.indexOf(p)
  if (i === -1) publishPlatforms.value.push(p)
  else publishPlatforms.value.splice(i, 1)
}

async function publishVideo() {
  const video = currentTask.value?.generatedVideo
  if (!video) return ElMessage.warning('还没有可发布的视频')
  if (!publishPlatforms.value.length) return ElMessage.warning('请选择发布平台')
  publishing.value = true
  let okCount = 0
  try {
    for (const p of publishPlatforms.value) {
      const now = new Date().toISOString()
      const record: PublishRecord = {
        id: generateId('pub_'),
        videoId: video.id,
        videoTitle: publishTitle.value || currentTask.value?.script?.title || video.taskId || '未命名成片',
        platform: p as PublishRecord['platform'],
        accountId: '',
        status: 'queued',
        scheduledAt: publishScheduledAt.value || now,
        createdAt: now,
      }
      const saved = await growthApi.publishRecords.create(record) as PublishRecord
      const final = { ...record, ...(saved || {}) }
      appStore.publishRecords.unshift(final)
      // 交给后端分发服务执行（含定时发布）：网页版平台自动走扫码登录态的网页自动化
      await automationApi.publishRecord(final.id, { scheduledAt: final.scheduledAt })
      const index = appStore.publishRecords.findIndex((r) => r.id === final.id)
      if (index !== -1) appStore.publishRecords[index] = { ...appStore.publishRecords[index], status: 'publishing' }
      okCount += 1
    }
    ElMessage.success(`已提交 ${okCount} 个平台的发布任务`)
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    publishing.value = false
  }
}

function publishStatusType(status: string): 'success' | 'danger' | 'warning' | 'info' {
  if (status === 'published') return 'success'
  if (status === 'failed') return 'danger'
  if (status === 'publishing') return 'warning'
  return 'info'
}

function publishStatusLabel(status: string) {
  const map: Record<string, string> = {
    queued: '排队中', publishing: '发布中', published: '已发布', failed: '失败',
  }
  return map[status] || status
}
</script>

<template>
  <div class="create-page">
    <PageHeader title="视频创作" subtitle="四步向导：脚本 → 素材 → 生成 → 发布">
      <template #meta>
        <span class="mode-chip"><el-icon><Link /></el-icon>商品链接创作</span>
        <span class="mode-note">粘贴链接，核验商品资料后生成脚本</span>
      </template>
      <template #actions><el-button @click="reset"><el-icon><Refresh /></el-icon>新建任务</el-button></template>
    </PageHeader>

    <el-steps :active="currentStep - 1" finish-status="success" align-center class="wizard-steps">
      <el-step
        v-for="(s, i) in steps"
        :key="s.title"
        :title="s.title"
        :class="{ 'step-locked': !canAccessStep(i + 1) }"
        @click="goToStep(i + 1)"
      />
    </el-steps>

    <div class="wizard-body">
      <!-- 任务列表：侧栏常驻，不用滚到页面底部 -->
      <aside class="task-sidebar">
        <TaskSidebar
          v-model:filter="taskFilter"
          :tasks="createTasks"
          @view="viewTask"
          @retry="retryTask"
          @deleting="onTaskDeleting"
          @deleted="onTaskDeleted"
          @delete-failed="onTaskDeleteFailed"
        />
      </aside>

      <main class="wizard-main">
        <!-- 步骤 1：脚本生成（分析商品 → 生成脚本 → 评估脚本） -->
        <div v-if="currentStep === 1" class="step-content">
          <ScriptStep
            :link-form="linkForm"
            :is-analyzing="isAnalyzing"
            :fetching-product="fetchingProduct"
            :reference-title="referenceAnalysis?.title || ''"
            :analysis-result="analysisResult"
            :product-form="productForm"
            v-model:product-category="productCategory"
            :script-form="scriptForm"
            :structure="structure"
            :script-params="scriptParams"
            :spec-confirmed="specConfirmed"
            :profile-confirmed="profileConfirmed"
            :avatar-materials="avatarMaterials"
            v-model:avatar-material-id="avatarMaterialId"
            v-model:voice-id="voiceId"
            :avatar-file-selected="!!avatarFile"
            :voice-file-selected="!!voiceFile"
            :model-readiness="modelReadiness"
            :video-duration-cap="videoDurationCap"
            v-model:llm-model-id="llmModelId"
            v-model:video-model-id="videoModelId"
            v-model:tts-model-id="ttsModelId"
            v-model:clone-model-id="cloneModelId"
            :hook-candidates="hookCandidates"
            :generating-hooks="generatingHooks"
            :script-loading="scriptLoading"
            :banned-report="bannedReport"
            :checking-banned="checkingBanned"
            :eval-result="evalResult"
            :evaluating="evaluating"
            :compare-result="compareResult"
            :comparing="comparing"
            :current-task="currentTask"
            :status-type="statusType"
            :status-label="statusLabel"
            :eval-score-class="evalScoreClass"
            :eval-progress-color="evalProgressColor"
            @analyze="analyze"
            @pick-product="openProductPicker"
            @fetch-product="fetchProduct"
            @open-reference-picker="showReferencePicker = true"
            @confirm-spec="confirmSpec"
            @edit-spec="editSpec"
            @confirm-profile="confirmProfile"
            @toggle-profile-image="toggleProfileImage"
            @regenerate="generateScript"
            @regenerate-profile="analyze"
            @generate-hooks="generateHookCandidates"
            @pick-hook="pickHook"
            @check-banned="checkBannedWords"
            @evaluate="evaluateScriptQuality"
            @compare="compareScriptModels"
            @add-scene="addScene"
            @clear-hooks="() => (hookCandidates = null)"
            @next="nextStep"
            @open-local-gen="() => (localGenVisible = true)"
            @open-local-gen-batch="() => (localGenBatchVisible = true)"
            @open-comic-gen="() => (comicGenVisible = true)"
          />
        </div>

        <!-- 步骤 2：素材选择（形象图片、音色、商品图） -->
        <div v-else-if="currentStep === 2" class="step-content">
          <MaterialStep
            :link-form="linkForm"
            :product-name="productForm.name"
            :product-category="productCategory"
            :product-image-url="productImageUrl"
            :video-mode="videoMode"
            :product-images="analysisResult?.images || []"
            v-model:avatar-file="avatarFile"
            v-model:avatar-material-id="avatarMaterialId"
            v-model:voice-file="voiceFile"
            v-model:voice-id="voiceId"
            v-model:clone-model-id="cloneModelId"
            v-model:tts-text="ttsText"
            v-model:add-subtitle="addSubtitle"
            @prev="prevStep"
            @next="nextStep"
            @character-generated="onCharacterGenerated"
          />
        </div>

        <!-- 步骤 3：预览与生成（启动任务、监控进度） -->
        <div v-else-if="currentStep === 3" class="step-content">
          <PreviewStep
            :current-task="currentTask"
            :has-result="hasResult"
            v-model:video-model-id="videoModelId"
            @generate="generate"
            @preview="(url) => { previewUrl = url; showPreview = true }"
            @prev="prevStep"
            @next="nextStep"
          />
        </div>

        <!-- 步骤 4：发布到平台 -->
        <div v-else class="step-content">
          <PublishStep
            :current-task="currentTask"
            :has-result="hasResult"
            :publish-platforms="publishPlatforms"
            v-model:publish-scheduled-at="publishScheduledAt"
            :publishing="publishing"
            :video-publish-records="videoPublishRecords"
            :publish-platform-options="publishPlatformOptions"
            :publish-status-type="publishStatusType"
            :publish-status-label="publishStatusLabel"
            :publish-copy="publishCopy"
            :generating-copy="generatingCopy"
            @toggle-platform="togglePublishPlatform"
            @generate-copy="generatePublishCopy"
            @pick-title="pickPublishTitle"
            @publish="publishVideo"
            @prev="prevStep"
            @reset="reset"
          />
        </div>
      </main>
    </div>

    <el-dialog append-to-body v-model="localGenVisible" title="本地生成视频" width="520px" :close-on-click-modal="false" destroy-on-close>
      <el-form :model="localGenForm" label-width="90px" size="small">
        <el-form-item label="话题">
          <el-input v-model="localGenForm.topic" placeholder="如：夏季防晒指南" />
        </el-form-item>
        <el-form-item label="画面比例">
          <el-radio-group v-model="localGenForm.ratio">
            <el-radio-button v-for="item in VIDEO_RATIO_CHOICES" :key="item.value" :value="item.value">
              {{ item.label }}
            </el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="时长">
          <el-input-number v-model="localGenForm.duration" :min="10" :max="120" :step="5" />
          <span class="field-suffix">秒</span>
        </el-form-item>
        <el-form-item label="语言模型">
          <ModelSelect v-model="localGenForm.modelId" type="llm" placeholder="写脚本用" />
        </el-form-item>
        <el-form-item label="配音模型">
          <ModelSelect v-model="localGenForm.ttsModelId" type="tts" placeholder="配音用" />
        </el-form-item>
        <el-form-item label="音色克隆">
          <ModelSelect v-model="localGenForm.cloneModelId" type="voice-clone" placeholder="可选：样音自动上传克隆" clearable :show-hint="false" />
        </el-form-item>
        <el-form-item label="音色">
          <VoiceSelect v-model="localGenForm.voice" :clone-model-id="localGenForm.cloneModelId" placeholder="选择音色（可选，可试听）" />
        </el-form-item>
        <el-form-item label="字幕">
          <el-switch v-model="localGenForm.addSubtitle" />
        </el-form-item>
        <el-form-item label="转化风格">
          <ScriptStyleSelect v-model="localGenForm.style" placeholder="选择转化风格" style="width:100%" />
        </el-form-item>
        <el-form-item label="商品原图">
          <el-input v-model="localGenForm.productImageUrl" placeholder="商品原图 URL（锁定不变形）" />
        </el-form-item>
        <el-form-item label="角色定妆照">
          <el-input v-model="localGenForm.characterImageUrl" placeholder="角色定妆照 URL（跨镜头一致性）" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="localGenVisible = false; resetLocalGen()">取消</el-button>
        <el-button type="primary" :loading="localGenLoading" @click="startLocalGen">
          <el-icon><VideoPlay /></el-icon>开始生成
        </el-button>
      </template>
    </el-dialog>

    <el-dialog append-to-body v-model="localGenBatchVisible" title="批量本地生成" width="640px" :close-on-click-modal="false" destroy-on-close>
      <div class="batch-style-row">
        <span>统一转化风格</span>
        <ScriptStyleSelect v-model="localGenBatchForm.style" size="small" placeholder="可选" style="width:220px" />
      </div>
      <div class="batch-style-row">
        <span>统一语言模型</span>
        <ModelSelect v-model="localGenBatchForm.modelId" type="llm" size="small" placeholder="写脚本用（可选）" style="width:300px" />
      </div>
      <div v-for="(item, i) in localGenBatchForm.items" :key="i" class="batch-item">
        <el-input v-model="item.topic" placeholder="话题" size="small" class="batch-topic" />
        <el-input-number v-model="item.duration" :min="10" :max="120" :step="5" size="small" class="batch-dur" />
        <el-button size="small" type="danger" circle @click="localGenBatchForm.items.splice(i, 1)">
          <el-icon><Delete /></el-icon>
        </el-button>
      </div>
      <el-button size="small" @click="addBatchItem" class="mb-sm">+ 添加一条</el-button>
      <template #footer>
        <el-button @click="localGenBatchVisible = false">取消</el-button>
        <el-button type="primary" :loading="localGenBatchLoading" :disabled="localGenBatchForm.items.length === 0" @click="startLocalGenBatch">
          <el-icon><VideoPlay /></el-icon>批量生成（{{ localGenBatchForm.items.length }} 条）
        </el-button>
      </template>
    </el-dialog>

    <el-dialog append-to-body v-model="localGenResultVisible" title="生成结果" width="700px" destroy-on-close>
      <div v-if="localGenResult" class="local-gen-result">
        <VideoPlayer v-if="localGenResult.url" :src="localGenResult.url" />
        <div class="result-meta">
          <span>{{ localGenResult.duration }} 秒</span>
          <span>{{ formatFileSize(localGenResult.size) }}</span>
        </div>
        <div class="result-actions">
          <el-button size="small" @click="previewUrl = localGenResult.url; showPreview = true">预览</el-button>
          <el-button size="small" type="primary" @click="downloadGeneratedVideo(localGenResult)">下载</el-button>
        </div>
      </div>
      <div v-else-if="localGenLoading" class="result-loading">
        <el-progress :percentage="50" :stroke-width="10" />
        <p>本地生成中…</p>
      </div>
      <div v-else class="result-empty">暂无结果</div>
    </el-dialog>

    <!-- 漫剧生成 -->
    <el-dialog append-to-body v-model="comicGenVisible" title="漫剧生成（ArcReel 风格）" width="640px" :close-on-click-modal="false" destroy-on-close>
      <el-form :model="comicGenForm" label-width="100px" size="small">
        <el-form-item label="带货脚本">
          <el-input v-model="comicGenForm.sourceText" type="textarea" :rows="6" placeholder="粘贴带货脚本、商品卖点或场景描述，AI 将拆解为分镜" />
        </el-form-item>
        <el-form-item label="画面比例">
          <el-radio-group v-model="comicGenForm.ratio">
            <el-radio-button v-for="item in VIDEO_RATIO_CHOICES" :key="item.value" :value="item.value">
              {{ item.label }}
            </el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="时长">
          <div>
            <el-input-number v-model="comicGenForm.duration" :min="15" :max="120" :step="5" />
            <span class="field-suffix">秒</span>
            <p class="field-hint">{{ comicGenDurationHint }}</p>
          </div>
        </el-form-item>
        <el-form-item label="转化风格">
          <ScriptStyleSelect v-model="comicGenForm.style" placeholder="选择转化风格" style="width:100%" />
        </el-form-item>
        <el-form-item label="语言模型">
          <ModelSelect v-model="comicGenForm.modelId" type="llm" placeholder="拆剧本 / 写分镜用" />
        </el-form-item>
        <el-form-item label="图片模型" required>
          <ModelSelect v-model="comicGenForm.imageModelId" type="image" placeholder="生成漫画面板用" />
        </el-form-item>
        <el-form-item label="视频模型">
          <ModelSelect v-model="comicGenForm.videoModelId" type="video" placeholder="不选则静态图+FFmpeg" />
        </el-form-item>
        <el-form-item label="配音模型">
          <ModelSelect v-model="comicGenForm.ttsModelId" type="tts" placeholder="配音用" />
        </el-form-item>
        <el-form-item label="音色克隆">
          <ModelSelect v-model="comicGenForm.cloneModelId" type="voice-clone" placeholder="可选：样音自动上传克隆" clearable :show-hint="false" />
        </el-form-item>
        <el-form-item label="音色">
          <VoiceSelect v-model="comicGenForm.voice" :clone-model-id="comicGenForm.cloneModelId" placeholder="选择音色（可选，可试听）" />
        </el-form-item>
        <el-form-item label="字幕">
          <el-switch v-model="comicGenForm.addSubtitle" />
        </el-form-item>
        <el-form-item label="角色一致">
          <el-switch v-model="comicGenForm.characterConsistency" active-text="保持角色外观一致" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="comicGenVisible = false; resetComicGen()">取消</el-button>
        <el-button type="primary" :loading="comicGenLoading" @click="startComicGen">
          <el-icon><VideoPlay /></el-icon>开始生成
        </el-button>
      </template>
    </el-dialog>

    <el-dialog append-to-body v-model="localGenBatchResultVisible" title="批量生成结果" width="700px" destroy-on-close>
      <div v-if="localGenBatchResults.length === 0" class="result-empty">暂无结果</div>
      <div v-else class="batch-results">
        <div v-for="(r, i) in localGenBatchResults" :key="i" class="batch-result-item">
          <span class="batch-result-topic">{{ r.topic }}</span>
          <el-tag size="small" :type="r.status === 'completed' ? 'success' : r.status === 'failed' ? 'danger' : 'info'">{{ localBatchStatusLabel(r.status) }}</el-tag>
          <span v-if="r.url" class="batch-result-url">{{ r.url }}</span>
        </div>
      </div>
      <template #footer>
        <el-button @click="localGenBatchResultVisible = false">关闭</el-button>
        <el-button type="primary" @click="localGenBatchResultVisible = false; router.push('/tasks')">查看任务中心</el-button>
      </template>
    </el-dialog>

    <!-- 商品库选择：只列带商品链接的，选中后回填链接走同一条核验链路 -->
    <el-dialog append-to-body v-model="productPickerVisible" title="从商品库选择商品" width="680px" destroy-on-close>
      <el-input v-model="productPickerKeyword" placeholder="搜索商品标题 / 店铺 / 平台" clearable size="default" class="pp-search">
        <template #prefix><el-icon><Search /></el-icon></template>
      </el-input>
      <div v-loading="productPickerLoading" class="pp-list">
        <button v-for="p in productPickerList" :key="p.id" type="button" class="pp-row" @click="pickProduct(p)">
          <img v-if="productThumb(p)" :src="productThumb(p)" class="pp-thumb" alt="" />
          <span v-else class="pp-thumb pp-thumb-empty"><el-icon><Goods /></el-icon></span>
          <span class="pp-main">
            <strong>{{ p.name || p.title || '未命名商品' }}
              <span v-if="p.category" class="pp-cat">{{ p.category }}</span>
            </strong>
            <em class="pp-sub">
              <span v-if="p.price !== undefined && p.price !== null && p.price !== ''">¥{{ p.price }}</span>
              <span v-if="p.shopName || p.shop">{{ p.shopName || p.shop }}</span>
              <span v-if="p.sourceUrl" class="pp-url">{{ p.sourceUrl }}</span>
            </em>
          </span>
          <span class="pp-pick">选用</span>
        </button>
        <p v-if="!productPickerLoading && !productPickerList.length" class="pp-empty">
          商品库里还没有带链接的商品，<router-link to="/products">去商品库添加</router-link>
        </p>
      </div>
    </el-dialog>

    <el-dialog append-to-body v-model="showPreview" title="视频预览" width="90%" fullscreen>
      <VideoPlayer v-if="previewUrl" :src="previewUrl" />
    </el-dialog>

    <ReferenceAnalysisPicker
      v-model="showReferencePicker"
      :initial-url="initialRefUrl"
      :initial-title="initialRefTitle"
      :initial-trend-id="initialRefTrend"
      :auto-start="autoRefStart"
      @select="applyReferenceFromPicker"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.create-page { max-width: $content-max-width; margin: 0 auto; }

/* 创作方式说明：一行贴在页头，不占一整张卡 */
.mode-chip {
  display: inline-flex; align-items: center; gap: 5px;
  height: 22px; padding: 0 8px;
  border: 1px solid $border-color; border-radius: $radius-sm;
  background: $bg-elevated; color: $text-secondary; font-size: $font-size-xs;
  .el-icon { font-size: 12px; }
}
.mode-note { font-size: $font-size-xs; color: $text-disabled; line-height: 1.5; }

/* 向导步骤条 */
.wizard-steps { margin: 0 0 $spacing-md; }
.wizard-steps :deep(.el-step) { cursor: pointer; }
.wizard-steps :deep(.el-step.step-locked) { cursor: not-allowed; opacity: 0.55; }

/* 侧栏任务列表 + 主内容区：侧栏窄一点，主区留给卡片 */
.wizard-body { display: grid; grid-template-columns: 280px minmax(0, 1fr); gap: $spacing-md; align-items: start; }
.task-sidebar { position: sticky; top: $spacing-md; min-width: 0; }
.wizard-main { min-width: 0; }
.step-content { display: flex; flex-direction: column; gap: $spacing-md; min-width: 0; }

/* 本地生成结果 */
.local-gen-result { display: flex; flex-direction: column; gap: $spacing-sm; }
.batch-results { display: flex; flex-direction: column; gap: $spacing-sm; max-height: 400px; overflow-y: auto; }
.batch-result-item { display: flex; align-items: center; gap: $spacing-sm; padding: $spacing-sm 0; border-bottom: 1px solid $border-color; }
.batch-result-topic { flex: 1; font-size: $font-size-sm; }
.batch-result-url { font-size: $font-size-xs; color: $text-secondary; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* 商品库选择弹窗：行式列表，缩略图 + 标题 + 店铺/价格/链接 */
.pp-search { margin-bottom: $spacing-sm; }
.pp-list { max-height: 420px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.pp-row {
  display: flex; align-items: center; gap: $spacing-sm; width: 100%;
  padding: 8px; border: 1px solid transparent; border-radius: $radius-md;
  background: transparent; text-align: left; cursor: pointer; color: inherit;
  &:hover { background: $bg-elevated; border-color: $border-color; }
}
.pp-thumb {
  width: 44px; height: 44px; flex-shrink: 0; object-fit: cover;
  border-radius: $radius-sm; border: 1px solid $border-color;
}
.pp-thumb-empty { display: flex; align-items: center; justify-content: center; color: $text-disabled; background: $bg-color; }
.pp-main {
  flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px;
  strong { font-size: $font-size-sm; font-weight: $font-weight-medium; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
}
.pp-sub {
  display: flex; align-items: center; gap: $spacing-sm; font-style: normal;
  font-size: $font-size-xs; color: $text-secondary;
  .pp-url { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: $text-disabled; }
}
.pp-pick { flex-shrink: 0; font-size: $font-size-xs; color: $primary-color; }
.pp-cat {
  margin-left: 6px;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 400;
  color: $primary-color;
  background: rgba($primary-color, 0.08);
  vertical-align: 1px;
}
.pp-empty { padding: $spacing-lg; text-align: center; color: $text-disabled; font-size: $font-size-sm; }

.field-hint { margin: 4px 0 0; font-size: $font-size-xs; color: $text-secondary; line-height: 1.5; }

.batch-style-row {
  display: flex;
  align-items: center;
  gap: $spacing-md;
  margin-bottom: $spacing-md;
  font-size: $font-size-sm;
  color: $text-secondary;
}

@media (max-width: 1280px) { .wizard-body { grid-template-columns: 250px minmax(0, 1fr); } }
@media (max-width: 1024px) { .wizard-body { grid-template-columns: 1fr; }
  .task-sidebar { position: static; } }
</style>
