<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  Search,
  VideoPlay,
  Refresh,
  Download,
  CopyDocument,
  Link,
  FullScreen,
  Document,
  Aim,
  CircleCheck,
  Box,
  Camera,
  Star,
  Picture,
} from '@element-plus/icons-vue'
import { useTaskStore, useAppStore, useReferenceStore } from '@/stores'
import { generateId, formatFileSize, isSafeHttpUrl } from '@/utils/helpers'
import { videoApi, growthApi, productsApi } from '@/utils/api'
import { detectProductPlatform, detectVideoPlatform, VIDEO_CLONE_PLATFORM_HINT, type VideoSourcePlatform } from '@/utils/productUrl'
import { downloadGeneratedVideo } from '@/utils/downloadVideo'
import { copyWithFeedback } from '@/utils/clipboard'
import { resolveBackendVideo } from '@/utils/backendVideo'
import { videoResolution, VIDEO_RATIO_CHOICES } from '@/utils/videoSpec'
import { durationCapabilityFromModel } from '@/utils/modelPresets'
import { avatarUrlOf, buildAvatarOptions } from '@/utils/avatarCatalog'
import type {
  VideoCloneTask,
  VideoCreateTask,
  GeneratedVideo,
  VideoScene,
  ShotShoot,
  ShotConfidence,
  ShotJobStatus,
  TrendItem,
  TrendSource,
  ReferenceAnalysis,
} from '@/types'
import PageHeader from '@/components/common/PageHeader.vue'
import TaskCard from '@/components/common/TaskCard.vue'
import VideoPlayer from '@/components/common/VideoPlayer.vue'
import EditableTags from '@/components/common/EditableTags.vue'
import ModelSelect from '@/components/common/ModelSelect.vue'
import AvatarSelect from '@/components/common/AvatarSelect.vue'
import VoiceSelect from '@/components/common/VoiceSelect.vue'
import ScriptStyleSelect from '@/components/common/ScriptStyleSelect.vue'
import { requireModel } from '@/utils/modelSelect'

const taskStore = useTaskStore()
const appStore = useAppStore()
const referenceStore = useReferenceStore()

const route = useRoute()
const router = useRouter()
// 组件卸载时中止视频轮询，避免回调里操作已销毁的组件状态
const pollAbort = new AbortController()

const isParsing = ref(false)
const urlInputRef = ref<any>(null)
const parsedInfo = ref<VideoCloneTask['parsedInfo'] | null>(null)
const currentTaskId = ref('')
const previewUrl = ref('')
const showPreview = ref(false)
const taskFilter = ref<'all' | 'active' | 'done'>('all')

const urlForm = reactive({ sourceUrl: '', sourcePlatform: 'douyin' as VideoSourcePlatform })
/** 粘贴即识别来源平台：不再让用户先点一遍「抖音/快手/小红书/B站」 */
watch(() => urlForm.sourceUrl, (url) => {
  if (!String(url || '').trim()) return
  urlForm.sourcePlatform = detectVideoPlatform(url)
})

/* ================= 从爆款库选片 ================= */
/** 当前关联的爆款来源：选片后回填，刷新后随任务持久化 */
const trendSource = ref<TrendSource | null>(null)
const showTrendPicker = ref(false)
const trendKeyword = ref('')
const trendLibraryLoading = ref(false)

/** 按标题 / 作者 / 标签在本地爆款库内检索（复刻页可直接按标题搜爆款） */
const pickedTrends = computed<TrendItem[]>(() => {
  const q = trendKeyword.value.trim().toLowerCase()
  if (!q) return appStore.trends
  return appStore.trends.filter((t) =>
    `${t.title} ${t.author} ${(t.tags || []).join(' ')}`.toLowerCase().includes(q),
  )
})

/** 弹窗打开时按页翻全量拉一次（上限 10 页兜底），保证标题检索覆盖整库 */
async function ensureTrendLibrary() {
  trendLibraryLoading.value = true
  try {
    const all: TrendItem[] = []
    let pageNo = 1
    let total = 0
    do {
      const res: any = await growthApi.trends.list({ page: pageNo, pageSize: 100 })
      const list = Array.isArray(res) ? res : (Array.isArray(res?.list) ? res.list : [])
      total = Number(res?.total ?? list.length)
      all.push(...list)
      pageNo += 1
    } while (all.length < total && pageNo <= 10)
    appStore.trends = all
  } catch {
    ElMessage.warning('爆款库加载失败，请稍后重试')
  } finally {
    trendLibraryLoading.value = false
  }
}

function openTrendPicker() {
  trendKeyword.value = ''
  showTrendPicker.value = true
  void ensureTrendLibrary()
}

function toTrendSource(t: TrendItem): TrendSource {
  return { id: t.id, title: t.title, cover: t.cover, sourceUrl: t.sourceUrl, platform: t.platform }
}

/** 选中爆款：有安全链接就回填并下载原片分析；下载失败再退回页面公开文案解析 */
function applyTrend(t: TrendItem) {
  trendSource.value = toTrendSource(t)
  showTrendPicker.value = false
  if (t.sourceUrl && isSafeHttpUrl(t.sourceUrl)) {
    urlForm.sourceUrl = t.sourceUrl
    urlForm.sourcePlatform = detectVideoPlatform(t.sourceUrl)
    void analyzeTrendUrl({ fallbackToPage: true })
  } else {
    ElMessage.info(`已选爆款：${t.title || t.id}，请粘贴原片链接`)
  }
}

/** 出片要用的形象与声音：必须显式选，不拿「素材库里有货」当已选 */
const avatarMaterialId = ref('')
const voiceId = ref('')
const addSubtitle = ref(true)

const videoModelId = ref('')
/** 成片画幅：与视频创作 / 漫剧同一套平台口径（抖音/快手/小红书） */
const ratio = ref('9:16')
/** TTS 配音模型：脚本台词逐句配音，字幕按真实语音时长对齐 */
const ttsModelId = ref('')
/** 音色克隆模型：选 Kokoro / 上传音色后自动上传样音克隆 */
const cloneModelId = ref('')
/** 语音识别模型：智能切片的口播转写用，多平台时可指定 */
const asrModelId = ref('')
/** 文案模型：逐句复刻改写用（走 video-clone 能力位的技能） */
const llmModelId = ref('')
/** 复刻改写的转化风格：只影响文案语气，不改变原片逐句结构 */
const rewriteStyle = ref('')
const rewriting = ref(false)

const cloneTasks = computed(() => taskStore.cloneTasks)
const filteredTasks = computed(() => cloneTasks.value.filter((t) => {
  if (taskFilter.value === 'active') return ['parsing', 'analyzing', 'ready', 'generating'].includes(t.status)
  if (taskFilter.value === 'done') return t.status === 'completed'
  return true
}))
const activeCount = computed(() => cloneTasks.value.filter((t) => ['parsing', 'analyzing', 'ready', 'generating'].includes(t.status)).length)
const currentTask = computed(() => cloneTasks.value.find((t) => t.id === currentTaskId.value) || null)
const avatarOptions = computed(() => buildAvatarOptions(appStore.materials as any))
const hasResult = computed(() => !!currentTask.value?.generatedVideo)

/* ---------------- 商品分析：与视频创作共用同一份缓存 ----------------
 * 复刻页的商品卖点来自原片拆解，但当用户明确选了商品库里的商品时，
 * 应该优先用真实商品分析（卖点/人群/痛点），并且和创作页共享「分析一次、到处复用」。
 */
const cloneProducts = ref<any[]>([])
const cloneProductId = ref('')
const cloneProductsLoading = ref(false)
const cloneProductAnalyzing = ref(false)
const cloneProductOptions = computed(() =>
  cloneProducts.value.filter((p) => String(p?.sourceUrl || '').trim()),
)

async function loadCloneProducts() {
  cloneProductsLoading.value = true
  try {
    cloneProducts.value = await productsApi.listAll()
  } catch (error) {
    console.warn('[video-clone] 商品库加载失败：', error)
  } finally {
    cloneProductsLoading.value = false
  }
}

/** 商品分析结果合并进五维拆解：不覆盖原片的钩子/脚本/分镜，只替换商品事实 */
function applyProductAnalysisToClone(result: any) {
  if (!parsedInfo.value || !result) return
  const arr = (value: unknown) => (Array.isArray(value) ? value.map(String).filter(Boolean) : [])
  const sellingPoints = arr(result.sellingPoints)
  const targetAudience = arr(result.targetAudience)
  const painPoints = arr(result.painPoints)
  const hooks = arr(result.hooks)
  parsedInfo.value = {
    ...parsedInfo.value,
    sellingPoints: sellingPoints.length ? sellingPoints : parsedInfo.value.sellingPoints,
    targetAudience: targetAudience.length ? targetAudience : parsedInfo.value.targetAudience,
    painPoints: painPoints.length ? painPoints : parsedInfo.value.painPoints,
    hooks: hooks.length ? hooks : parsedInfo.value.hooks,
    warning: result.warning || parsedInfo.value.warning,
  }
}

async function applyCloneProduct(id: string) {
  const product = cloneProductOptions.value.find((p) => String(p.id) === String(id))
  if (!product) return
  if (!parsedInfo.value) {
    ElMessage.warning('请先解析参考视频，再选商品复用商品分析')
    return
  }
  const url = String(product.sourceUrl || '').trim()
  if (!url) {
    ElMessage.warning('这个商品没有商品链接，请先到商品库补上链接')
    return
  }
  cloneProductAnalyzing.value = true
  try {
    const cached: any = await productsApi.lookupAnalysis({
      productId: String(product.id || ''),
      platformProductId: String(product.productId || ''),
      url,
      platform: String(product.platform || detectProductPlatform(url)),
    })
    const result: any = cached || await videoApi.analyzeProductUrl(
      url,
      detectProductPlatform(url),
      llmModelId.value || undefined,
      {
        taskId: currentTaskId.value || undefined,
        productId: String(product.id || ''),
        platformProductId: String(product.productId || ''),
      },
    )
    applyProductAnalysisToClone(result)
    if (currentTaskId.value) {
      taskStore.updateCloneTask(currentTaskId.value, { parsedInfo: parsedInfo.value || undefined })
    }
    // 已经生成过公共拆解记录的，同步更新；否则「带去创作」仍会引用旧卖点
    if (lastReferenceId.value && parsedInfo.value) {
      saveReferenceRecord(parsedInfo.value, {
        id: lastReferenceId.value,
        origin: trendSource.value?.id ? 'trend' : 'link',
        sourceUrl: urlForm.sourceUrl.trim(),
        title: currentTask.value?.title || trendSource.value?.title || '参考视频拆解',
      })
    }
    if (result?.warning) ElMessage.warning(result.warning)
    else ElMessage.success(cached ? '已复用历史商品分析' : '商品分析已生成并保存，下次选择同一商品直接复用')
  } catch (error) {
    console.error('[video-clone] 商品分析失败：', error)
  } finally {
    cloneProductAnalyzing.value = false
  }
}

/* ---------------- 逐镜拆解（REA · 视频制作方式逆向拆解） ---------------- */

/** 单次生成时长上限跟随所选视频模型：可灵 5/10s、Seedance 5-30s、万相 2-30s … */
const pickedVideoModel = computed(() =>
  (appStore.settings.models as any[]).find((m) => m.id === videoModelId.value) || null,
)
const MAX_SHOT_SECONDS = computed(() => {
  if (!pickedVideoModel.value) return 5
  const cap = durationCapabilityFromModel(pickedVideoModel.value as any)
  if (!cap) return 5
  return cap.options?.length ? Math.max(...cap.options) : cap.max
})
const dryRunning = ref(false)
const dryRunResult = ref<Array<{ label: string; value: string; tone?: 'ok' | 'warn' }> | null>(null)

/* ---------------- 逐镜拆解任务（后端 REA job：提交 → 轮询 → 回填分镜） ---------------- */
const decomposeRunning = ref(false)
const decomposeStage = ref('')
let decomposeTimer: ReturnType<typeof setInterval> | null = null

/** rea-video 制作方式 → 复刻镜头类型归一 */
const REA_SHOOT_MAP: Record<string, ShotShoot> = {
  live_action: 'live', avatar: 'live', still_motion: 'live',
  ai_video: 'ai', cg_3d: 'ai', ai: 'ai',
  code_render: 'code', screen_capture: 'code',
}

function mapReaConfidence(c: number | null | undefined): ShotConfidence | undefined {
  if (c === null || c === undefined || !Number.isFinite(Number(c))) return undefined
  const score = Number(c)
  if (score >= 0.7) return 'hard'
  if (score >= 0.4) return 'visual'
  return 'unsure'
}

/** 后端拆解结果 shots → 复刻页分镜结构 */
function mapReaShots(result: any): VideoScene[] {
  const list: any[] = Array.isArray(result?.shots) ? result.shots : []
  return list.map((s, i) => {
    const start = Number(s.start ?? 0)
    const end = Number(s.end ?? start)
    const method = String(s.method || '').toLowerCase()
    const shoot: ShotShoot = REA_SHOOT_MAP[method]
      || (method.includes('code') ? 'code' : method.includes('ai') ? 'ai' : 'hybrid')
    return {
      id: `shot_${Number(s.index ?? i + 1)}`,
      startTime: start,
      endTime: end,
      description: String(s.description || ''),
      visualPrompt: String(s.description || ''),
      narration: '',
      duration: Math.max(0.5, end - start),
      shoot,
      evidence: s.keyframeUrl ? `关键帧：${s.keyframeUrl}` : '',
      confidence: mapReaConfidence(s.confidence),
      jobStatus: 'idle',
    }
  })
}

function stopDecomposeTimer() {
  if (decomposeTimer) { clearInterval(decomposeTimer); decomposeTimer = null }
}

/** 提交 REA 拆解任务并轮询回收，拆完把分镜回填到当前解析结果 */
async function runDecompose() {
  const url = urlForm.sourceUrl.trim()
  if (!url) return ElMessage.warning('请先粘贴原片链接')
  if (decomposeRunning.value) return

  // 能力探测：未装 rea-video / 缺 ffmpeg / 缺视觉模型时当场提示，不提交后才失败
  try {
    const health: any = await videoApi.reaVideoHealth()
    if (health && health.available === false) {
      return ElMessage.warning(`${health.message || '拆解能力不可用'}${health.hint ? '：' + health.hint : ''}`)
    }
  } catch { /* 探测失败不阻断提交，后端会再拦截 */ }

  decomposeRunning.value = true
  decomposeStage.value = '提交拆解任务…'
  try {
    const created: any = await videoApi.decomposeVideo({ videoUrl: url, modelId: llmModelId.value || undefined })
    const taskId = String(created?.id || '')
    if (!taskId) throw new Error('拆解任务未创建')
    decomposeStage.value = '拆解中，长视频需几分钟…'
    decomposeTimer = setInterval(async () => {
      try {
        const task: any = await videoApi.getDecomposeTask(taskId)
        if (task.stage) decomposeStage.value = task.stage
        if (task.status === 'failed') {
          stopDecomposeTimer()
          decomposeRunning.value = false
          decomposeStage.value = ''
          ElMessage.error(task.errorMessage || '拆解失败')
          return
        }
        if (task.status === 'success' || task.status === 'completed' || task.result) {
          stopDecomposeTimer()
          const scenes = mapReaShots(task.result)
          const base = parsedInfo.value || {
            hooks: [], script: '', sellingPoints: [], targetAudience: [], painPoints: [], scenes: [],
          }
          parsedInfo.value = { ...base, scenes }
          decomposeRunning.value = false
          decomposeStage.value = ''
          ElMessage.success(`拆解完成：${scenes.length} 个镜头`)
        }
      } catch (e) {
        console.error(e)
      }
    }, 2500)
  } catch (error) {
    console.error(error)
    stopDecomposeTimer()
    decomposeRunning.value = false
    decomposeStage.value = ''
  }
}

/* ---------------- 参考视频分析：本地上传 / 爆款链接下载，共用一套回填与保存 ---------------- */
const analyzeFile = ref<File | null>(null)
const analyzingVideo = ref(false)
const analyzingTrend = ref(false)
/** 最近一次保存的参考拆解 id：用于「分析完直接带去创作」 */
const lastReferenceId = ref('')

function handleAnalyzeVideoChange(file: any) {
  analyzeFile.value = file?.raw ?? null
}

/** 把各接口返回的 scenes 统一成页面/复刻任务使用的镜头结构，保留 shoot 等逐镜拆解字段 */
function normalizeAnalysisScenes(rawScenes: unknown): VideoScene[] {
  if (!Array.isArray(rawScenes)) return []
  return rawScenes.map((raw: any, index: number) => ({
    ...raw,
    id: String(raw?.id || `shot_${index + 1}`),
    startTime: Number(raw?.startTime ?? raw?.start ?? 0),
    endTime: Number(raw?.endTime ?? raw?.end ?? raw?.startTime ?? raw?.start ?? 0),
    description: String(raw?.description || ''),
    visualPrompt: String(raw?.visualPrompt || raw?.description || ''),
    narration: String(raw?.narration || ''),
    duration: Number(raw?.duration ?? 0),
  })) as VideoScene[]
}

function parsedContentExists(info: VideoCloneTask['parsedInfo']): boolean {
  return Boolean(info && (info.hooks.length || info.script || info.sellingPoints.length || info.scenes.length))
}

/** 拆解结果落公共记录：创作页和爆款页都从这里引用，不再重复上传 */
function saveReferenceRecord(
  info: NonNullable<VideoCloneTask['parsedInfo']>,
  opts: { origin: ReferenceAnalysis['origin']; sourceUrl: string; title: string; transcript?: string; trendId?: string; id?: string },
): ReferenceAnalysis | null {
  if (!parsedContentExists(info)) return null
  const record = referenceStore.save({
    id: opts.id,
    title: opts.title || '未命名参考拆解',
    sourceUrl: opts.sourceUrl,
    platform: detectVideoPlatform(opts.sourceUrl),
    transcript: opts.transcript || '',
    hooks: info.hooks,
    script: info.script,
    sellingPoints: info.sellingPoints,
    targetAudience: info.targetAudience,
    painPoints: info.painPoints,
    scenes: info.scenes,
    origin: opts.origin,
    trendId: opts.trendId || trendSource.value?.id,
    warning: info.warning,
  })
  lastReferenceId.value = record.id
  return record
}

/** 上传/下载分析结果 → 五维信息，并保存公共拆解记录 */
function applyAnalysisResult(
  res: any,
  opts: { origin: ReferenceAnalysis['origin']; sourceUrl: string; title: string },
): ReferenceAnalysis | null {
  const base = parsedInfo.value || {
    hooks: [], script: '', sellingPoints: [], targetAudience: [], painPoints: [], scenes: [],
  }
  const scenes = normalizeAnalysisScenes(res.scenes)
  const info: NonNullable<VideoCloneTask['parsedInfo']> = {
    ...base,
    hooks: Array.isArray(res.hooks) && res.hooks.length ? res.hooks.map(String) : base.hooks,
    script: String(res.script || base.script || ''),
    sellingPoints: Array.isArray(res.sellingPoints) && res.sellingPoints.length ? res.sellingPoints.map(String) : base.sellingPoints,
    targetAudience: Array.isArray(res.targetAudience) && res.targetAudience.length ? res.targetAudience.map(String) : base.targetAudience,
    painPoints: Array.isArray(res.painPoints) && res.painPoints.length ? res.painPoints.map(String) : base.painPoints,
    scenes: scenes.length ? scenes : base.scenes,
    warning: res.warning || undefined,
  }
  parsedInfo.value = info
  return saveReferenceRecord(info, {
    origin: opts.origin,
    sourceUrl: opts.sourceUrl,
    title: opts.title,
    transcript: String(res.transcript || ''),
    trendId: trendSource.value?.id,
  })
}

async function analyzeReferenceVideo() {
  if (!analyzeFile.value) return ElMessage.warning('请先上传参考视频')
  if (analyzeFile.value.size > 500 * 1024 * 1024) return ElMessage.warning('视频不能超过 500MB')
  analyzingVideo.value = true
  try {
    const res: any = await videoApi.analyzeVideo(analyzeFile.value)
    const record = applyAnalysisResult(res, {
      origin: 'upload',
      sourceUrl: urlForm.sourceUrl.trim() || `local:${analyzeFile.value.name}`,
      title: analyzeFile.value.name.replace(/\.[^.]+$/, '') || '本地上传参考视频',
    })
    if (res.warning) ElMessage.warning(res.warning)
    else if (record) ElMessage.success('视频分析完成，已保存为公共参考拆解')
    else ElMessage.warning('没有提取到可用的钩子/卖点/分镜，请检查视频是否有台词')
  } catch (error) {
    console.error(error)
  } finally {
    analyzingVideo.value = false
  }
}

/** 从链接下载原片 → ASR → 拆解；这是「视频复刻」分析中心的核心动作 */
async function analyzeTrendUrl(opts: { next?: string; fallbackToPage?: boolean } = {}) {
  const url = urlForm.sourceUrl.trim()
  if (!url) return ElMessage.warning('请先粘贴爆款视频链接')
  if (!isSafeHttpUrl(url)) return ElMessage.warning('链接协议或地址不安全，仅支持公网 http(s) 链接')
  if (analyzingTrend.value) return

  analyzingTrend.value = true
  isParsing.value = true
  urlForm.sourcePlatform = detectVideoPlatform(url)
  const taskId = generateId('vc_')
  taskStore.addCloneTask({
    id: taskId,
    sourceUrl: url,
    sourcePlatform: urlForm.sourcePlatform,
    title: '爆款原片下载分析中…',
    description: '',
    duration: 0,
    thumbnail: '',
    status: 'analyzing',
    progress: 15,
    trendSource: trendSource.value || undefined,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
  currentTaskId.value = taskId
  parsedInfo.value = null
  cloneProductId.value = ''
  newLines.value = []

  try {
    const res: any = await videoApi.analyzeTrendVideo({
      url,
      platform: urlForm.sourcePlatform,
      modelId: llmModelId.value || undefined,
    })
    const title = String(res.title || '').trim() && res.title !== '未命名视频'
      ? String(res.title)
      : (trendSource.value?.title || '爆款参考视频')
    const record = applyAnalysisResult(res, { origin: 'trend', sourceUrl: url, title })
    taskStore.updateCloneTask(taskId, {
      status: 'ready',
      progress: 100,
      title,
      parsedInfo: parsedInfo.value || undefined,
    })
    if (!record) {
      ElMessage.warning(res.warning || '原片没有识别到可用台词，暂时不能作为拆解引用')
      return
    }
    if (res.warning) ElMessage.warning(res.warning)
    else ElMessage.success('已下载原片并完成拆解，可继续逐镜 REA 或带去创作')
    if (opts.next === 'create') {
      await router.push({ path: '/video-studio', query: { mode: 'create', ref: record.id } })
    }
  } catch (error: any) {
    const message = error?.response?.data?.message || error?.message || '原片下载分析失败'
    taskStore.updateCloneTask(taskId, { status: 'failed', progress: 100, errorMessage: message })
    if (opts.fallbackToPage) {
      ElMessage.warning(`${message}，改为解析页面公开文案`)
      await parseUrl()
    } else {
      ElMessage.error(message)
    }
  } finally {
    analyzingTrend.value = false
    isParsing.value = false
  }
}

const shots = computed<VideoScene[]>(() => parsedInfo.value?.scenes || [])

/** 后端可能返回枚举外的 shoot 值（如「实拍」），统一归一到合法枚举，未知归 live */
function normalizeShoot(shoot?: string): ShotShoot {
  return (['live', 'ai', 'code', 'hybrid'] as string[]).includes(shoot || '') ? (shoot as ShotShoot) : 'live'
}

const shootCount = computed(() =>
  shots.value.reduce(
    (acc, shot) => {
      // 脏数据统一归一，未知值归到实拍，避免 acc[key] 为 undefined 后 += 1 变成 NaN
      const key = normalizeShoot(shot.shoot)
      acc[key] += 1
      return acc
    },
    { live: 0, ai: 0, code: 0, hybrid: 0 } as Record<ShotShoot, number>,
  ),
)
/** 只有 AI / 混合镜会产生付费调用，实拍与代码镜不该花模型钱 */
const paidShotCount = computed(() => shootCount.value.ai + shootCount.value.hybrid)
const unsureCount = computed(() => shots.value.filter((s) => s.confidence === 'unsure').length)
const overLimitShots = computed(() => shots.value.filter((s) => shotSeconds(s) > MAX_SHOT_SECONDS.value))

const shootMeta = {
  live: { label: '实拍', tone: 'success', action: '标记已拍', hue: [150, 190] },
  ai: { label: 'AI 生成', tone: 'primary', action: '生成此镜', hue: [245, 285] },
  code: { label: '代码动效', tone: 'warning', action: '生成组件', hue: [30, 55] },
  hybrid: { label: '混合', tone: 'info', action: '生成此镜', hue: [200, 235] },
} as const

function shotSeconds(shot: VideoScene) {
  return shot.duration ?? Math.max(0, shot.endTime - shot.startTime)
}

function shootOf(shot: VideoScene) {
  return shootMeta[normalizeShoot(shot.shoot)]
}

function shotTime(seconds: number) {
  const m = Math.floor(seconds / 60)
  const s = Math.round((seconds % 60) * 10) / 10
  return m > 0 ? `${m}:${String(s).padStart(4, '0')}` : `${s}s`
}

function confLabel(level?: ShotConfidence) {
  return level === 'hard' ? '硬证据' : level === 'unsure' ? '存疑待复核' : '视觉观察'
}

function confTone(level?: ShotConfidence) {
  return level === 'hard' ? 'success' : level === 'unsure' ? 'danger' : 'info'
}

function jobLabel(status?: ShotJobStatus) {
  const map: Record<ShotJobStatus, string> = {
    idle: '待处理', queued: '排队中', running: '生成中', done: '已就绪', failed: '失败',
  }
  return map[status || 'idle']
}

/** 零成本预检：只做本地可执行性判断，不调用任何付费模型 */
async function runDryRun() {
  if (!shots.value.length) return ElMessage.warning('还没有逐镜数据，请先解析原片')
  dryRunning.value = true
  dryRunResult.value = null
  const over = overLimitShots.value.length
  dryRunResult.value = [
    { label: '可执行镜头', value: `${shots.value.length} 镜` },
    { label: '自拍 · 0 调用', value: `${shootCount.value.live} 镜`, tone: 'ok' },
    { label: '代码渲染 · 0 调用', value: `${shootCount.value.code} 镜`, tone: 'ok' },
    { label: '付费生成', value: `${paidShotCount.value} 次`, tone: paidShotCount.value ? 'warn' : 'ok' },
    { label: `超 ${MAX_SHOT_SECONDS.value}s 需拆批`, value: `${over} 镜`, tone: over ? 'warn' : 'ok' },
    { label: '存疑待复核', value: `${unsureCount.value} 镜`, tone: unsureCount.value ? 'warn' : 'ok' },
  ]
  dryRunning.value = false
  ElMessage.success('预检完成，未产生任何付费调用')
}

/** 逐镜执行：实拍与代码镜不进视频模型，只有 AI / 混合镜提交生成 job */
async function generateShot(shot: VideoScene) {
  const action = normalizeShoot(shot.shoot)
  if (action === 'live') {
    shot.jobStatus = 'done'
    ElMessage.info('该镜判定为实拍，AI 生成无意义。按复刻方式补拍后，把片段传回素材库替换此镜')
    return
  }
  if (action === 'code') {
    shot.jobStatus = 'done'
    ElMessage.info('该镜是代码动效，交给 Remotion 组件渲染，不用视频模型——否则中文必糊')
    return
  }
  ElMessage.warning('逐镜生成需后端运行 REA job（提交 → 轮询 → 回收），当前未接入')
}

function resetShotJobs() {
  shots.value.forEach((shot) => {
    shot.jobStatus = 'idle'
    shot.resultUrl = undefined
  })
  dryRunResult.value = null
  ElMessage.success('已清空逐镜状态，可重新预检')
}

/**
 * 复制提示词。
 * 不能直接用 navigator.clipboard：客户多用 http://IP:端口 打开，那不是浏览器的安全上下文，
 * 该 API 可能压根不存在 —— 统一走 utils/clipboard 的降级实现（execCommand + 失败时弹可选中文本）。
 */
function copyPrompt(shot: VideoScene) {
  void copyWithFeedback(shot.visualPrompt, `镜头 ${shot.id} 提示词已复制`)
}

const sourceLines = computed(() => (parsedInfo.value?.script || '').split('\n').map((s) => s.trim()).filter(Boolean))
const newLines = ref<string[]>([])
watch(sourceLines, (lines) => { if (lines.length) newLines.value = [...lines] }, { immediate: true })
const newScript = computed(() => newLines.value.filter(Boolean).join('\n'))

const keyframes = computed(() =>
  sourceLines.value.slice(0, 6).map((line, i) => ({
    index: i + 1,
    label: line.replace(/^（[^）]*）/, '').slice(0, 16),
  })),
)

watch(currentTask, (task) => {
  if (task?.parsedInfo && !parsedInfo.value) parsedInfo.value = task.parsedInfo
})

/** 空态引导：聚焦链接输入框，用户直接粘贴即可开始 */
function focusUrlInput() {
  urlInputRef.value?.focus()
}

/** 链接格式实时校验：空着不报错，填了但不合法才提示并禁用解析按钮 */
const urlInvalid = computed(() => {
  const url = urlForm.sourceUrl.trim()
  return !!url && !isSafeHttpUrl(url)
})

async function parseUrl() {
  const url = urlForm.sourceUrl.trim()
  if (!url) return ElMessage.warning('请先粘贴视频链接')
  if (!isSafeHttpUrl(url)) return ElMessage.warning('链接协议或地址不安全，仅支持公网 http(s) 链接')

  isParsing.value = true
  urlForm.sourcePlatform = detectVideoPlatform(url)
  const taskId = generateId('vc_')
  const task: VideoCloneTask = {
    id: taskId,
    sourceUrl: url,
    sourcePlatform: urlForm.sourcePlatform,
    title: '视频解析中…',
    description: '',
    duration: 0,
    thumbnail: '',
    status: 'parsing',
    progress: 20,
    trendSource: trendSource.value || undefined,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  taskStore.addCloneTask(task)
  currentTaskId.value = taskId
  parsedInfo.value = null
  cloneProductId.value = ''
  newLines.value = []

  try {
    const result = await videoApi.parseVideoUrl(url, urlForm.sourcePlatform)

    // /api/video/parse 返回的是展开字段（后端同时兼容包裹形式），这里统一包一层
    // parsedInfo，让即时解析与任务恢复两条路径消费同一份结构；没有包裹时用整份结果兜底
    const adapted = { ...result, parsedInfo: result?.parsedInfo || result }
    const parsed = adapted.parsedInfo as VideoCloneTask['parsedInfo']
    parsedInfo.value = parsed
    if (parsed) {
      saveReferenceRecord(parsed as NonNullable<VideoCloneTask['parsedInfo']>, {
        origin: 'link',
        sourceUrl: url,
        title: String(result.title || '链接解析参考'),
      })
    }
    taskStore.updateCloneTask(taskId, {
      status: 'ready',
      progress: 100,
      title: result.title || '未命名视频',
      duration: result.duration || 0,
      parsedInfo: parsed,
    })
    // 视频链接可能被风控 / 脚本渲染，拿不到公开文案：后端回传 warning 时如实提示，
    // 不再当作成功拆解；用户可手动粘贴台词或上传切片转写后继续。
    if (result.warning) ElMessage.warning(result.warning)
    else ElMessage.success('解析完成，可编辑五维信息与逐句脚本')
  } catch (error) {
    console.error(error)
    taskStore.updateCloneTask(taskId, { status: 'failed', progress: 0 })
    // API 拦截器已弹错误提示
  } finally {
    isParsing.value = false
  }
}

/** 把当前拆解带到创作页：已有记录直接复用，任务恢复等没有记录的现场补保存 */
async function goCreateWithReference() {
  if (!parsedInfo.value) return ElMessage.warning('请先完成原片解析或参考视频分析')
  let id = lastReferenceId.value
  if (!id) {
    const record = saveReferenceRecord(parsedInfo.value, {
      origin: trendSource.value?.id ? 'trend' : 'link',
      sourceUrl: urlForm.sourceUrl.trim(),
      title: currentTask.value?.title || trendSource.value?.title || '参考视频拆解',
      id: lastReferenceId.value || undefined,
    })
    id = record?.id || ''
  }
  if (!id) return ElMessage.warning('当前没有可引用的钩子/卖点/分镜，先完成分析再带去创作')
  await router.push({ path: '/video-studio', query: { mode: 'create', ref: id } })
}

async function generate() {
  // 必须显式选人物图与音色：素材库里有图不等于这次要用它，
  // 以前「有素材就算已选」会静默拿第一张图出片，换人换声的需求直接落空。
  if (!avatarMaterialId.value) return ElMessage.warning('请先在「出片配置」里选择人物图片')
  if (!voiceId.value) return ElMessage.warning('请先在「出片配置」里选择音色')
  if (!newScript.value) return ElMessage.warning('请先解析视频并编辑脚本')
  { const msg = requireModel(appStore.settings.models, 'video', videoModelId.value); if (msg) return ElMessage.warning(msg) }
  { const msg = requireModel(appStore.settings.models, 'tts', ttsModelId.value); if (msg) return ElMessage.warning(msg) }

  const taskId = currentTaskId.value
  if (!taskId) return

  taskStore.updateCloneTask(taskId, { status: 'generating', progress: 10 })

  try {
    // 选素材库形象时没有本地 File，后端 readJobInput 只认 multipart 的 avatarImage，
    // 因此把素材 url 作为 avatarUrl 字段一起提交（后端已支持 body.avatarUrl）
    const avatarUrl = avatarUrlOf(avatarMaterialId.value, avatarOptions.value) || undefined
    if (!avatarUrl) return ElMessage.warning('所选人物图取不到原图地址，请重新选择')
    // 把编辑后的脚本一并提交，消费后端返回的视频，绝不本地造假
    const payload = await videoApi.startCloneTask({
      sourceUrl: urlForm.sourceUrl,
      sourcePlatform: urlForm.sourcePlatform,
      script: newScript.value,
      avatarUrl,
      voiceId: voiceId.value,
      ratio: ratio.value,
      ttsModelId: ttsModelId.value || undefined,
      cloneModelId: cloneModelId.value || undefined,
      addSubtitle: addSubtitle.value,
      modelId: videoModelId.value || undefined,
      trendSource: trendSource.value || undefined,
    })
    const video: GeneratedVideo = await resolveBackendVideo(payload, {
      taskId,
      kind: 'clone',
      onProgress: (p) => taskStore.updateCloneTask(taskId, { progress: p }),
      signal: pollAbort.signal,
    })

    taskStore.updateCloneTask(taskId, { status: 'completed', progress: 100, generatedVideo: video })
    appStore.addGeneratedVideo(video)
    localStorage.removeItem(CLONE_DRAFT_KEY)
    ElMessage.success('视频生成完成！')
  } catch (error) {
    console.error(error)
    const message = error instanceof Error ? error.message : '视频生成失败'
    taskStore.updateCloneTask(taskId, { status: 'failed', progress: 0, errorMessage: message })
    // API 拦截器已弹错误提示
  }
}

/* ---------------- 视频切片（长视频 → 高光竖屏切片，集成 AutoClip/FunClip 思路） ---------------- */
const sliceFile = ref<File | null>(null)
const slicing = ref(false)
const sliceResult = ref<{ transcript: string; clips: Array<{ id: string; title: string; url: string; duration: number }> } | null>(null)

async function runSlice() {
  if (!sliceFile.value) return ElMessage.warning('请先上传长视频')
  if (sliceFile.value.size > 500 * 1024 * 1024) return ElMessage.warning('视频不能超过 500MB')
  slicing.value = true
  sliceResult.value = null
  try {
    const res: any = await videoApi.sliceVideo(sliceFile.value, asrModelId.value || undefined)
    sliceResult.value = { transcript: String(res.transcript || ''), clips: Array.isArray(res.clips) ? res.clips : [] }
    ElMessage.success(`切出 ${sliceResult.value.clips.length} 条高光切片`)
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    slicing.value = false
  }
}

function handleSliceChange(file: any) {
  sliceFile.value = file?.raw ?? null
}

function reset() {
  isParsing.value = false
  urlForm.sourceUrl = ''
  urlForm.sourcePlatform = 'douyin'
  parsedInfo.value = null
  cloneProductId.value = ''
  newLines.value = []
  currentTaskId.value = ''
  avatarMaterialId.value = ''
  voiceId.value = ''
  addSubtitle.value = true
  previewUrl.value = ''
  showPreview.value = false
  sliceFile.value = null
  sliceResult.value = null
}

function viewTask(value: VideoCloneTask | VideoCreateTask) {
  const task = value as VideoCloneTask
  currentTaskId.value = task.id
  cloneProductId.value = ''
  parsedInfo.value = task.parsedInfo || null
  urlForm.sourceUrl = task.sourceUrl || ''
  urlForm.sourcePlatform = (task.sourcePlatform || 'douyin') as VideoSourcePlatform
  trendSource.value = task.trendSource || null
  if (task.generatedVideo) {
    previewUrl.value = task.generatedVideo.url
    showPreview.value = true
  }
}

async function copyScript() {
  if (!newScript.value) return
  try {
    await navigator.clipboard.writeText(newScript.value)
    ElMessage.success('脚本已复制')
  } catch {
    ElMessage.warning('复制失败，请手动选择文本')
  }
}

/**
 * 逐句复刻改写：把原片台词交给文案模型改成本品文案。
 * 后端读 video-clone 能力位的技能，改完的句子一句对一句回填，不覆盖用户已手改的内容则需确认。
 */
async function rewriteScript() {
  const lines = sourceLines.value.map((l) => String(l || '').trim()).filter(Boolean)
  if (!lines.length) return ElMessage.warning('请先解析出原片台词')
  const msg = requireModel(appStore.settings.models, 'llm', llmModelId.value)
  if (msg) return ElMessage.warning(msg)
  if (newLines.value.some((l) => String(l || '').trim())) {
    try {
      await ElMessageBox.confirm('复刻文案里已有内容，改写会全部覆盖，继续？', '确认改写', {
        type: 'warning', confirmButtonText: '覆盖改写', cancelButtonText: '取消',
      })
    } catch { return }
  }
  rewriting.value = true
  try {
    const res: any = await videoApi.rewriteCloneScript({
      lines,
      sellingPoints: parsedInfo.value?.sellingPoints || [],
      modelId: llmModelId.value || undefined,
      style: rewriteStyle.value || undefined,
    })
    const out = Array.isArray(res?.lines) ? res.lines.map((l: any) => String(l ?? '')) : []
    if (!out.length) return ElMessage.warning('模型没有返回文案，请重试')
    newLines.value = out
    ElMessage.success('已按复刻技能逐句改写')
  } catch (error: any) {
    ElMessage.error(error?.message || '改写失败，请检查文案模型配置')
  } finally {
    rewriting.value = false
  }
}

/** 失败任务重试：回填原参数与脚本，重新走生成流程 */
async function retryTask(task: VideoCloneTask | VideoCreateTask) {
  const clone = task as VideoCloneTask
  currentTaskId.value = clone.id
  urlForm.sourceUrl = clone.sourceUrl || ''
  urlForm.sourcePlatform = (clone.sourcePlatform || 'douyin') as VideoSourcePlatform
  parsedInfo.value = clone.parsedInfo || null
  trendSource.value = clone.trendSource || null
  newLines.value = clone.parsedInfo
    ? (clone.parsedInfo.script || '').split('\n').map((s) => s.trim()).filter(Boolean)
    : []
  taskStore.updateCloneTask(clone.id, { status: 'ready', progress: 100, errorMessage: undefined })
  ElMessage.info('已回填原任务参数，正在重新生成')
  await generate()
}

function statusType(status: string) {
  if (status === 'completed' || status === 'ready') return 'success'
  if (status === 'failed') return 'danger'
  if (['generating', 'parsing', 'analyzing'].includes(status)) return 'warning'
  return 'info'
}

function statusLabel(status: string) {
  const map: Record<string, string> = {
    pending: '待处理', parsing: '解析中', analyzing: '分析中', ready: '待生成',
    generating: '生成中', completed: '已完成', failed: '失败',
  }
  return map[status] || status
}

/** 从爆款视频页跳过来会带 url：直接预填并解析；只有标题时才提示用户自己粘贴，不拿 ID 猜 URL */
const CLONE_DRAFT_KEY = 'draft:video-clone-url'

onMounted(() => {
  void appStore.refreshMaterials()
  void loadCloneProducts()
  void initFromRoute()
  // 任务中心「查看 / 前往处理」带 ?task=<id>：直接打开这条复刻任务
  const taskId = route.query.task as string | undefined
  if (taskId) { void openTaskById(taskId); return }
  // 没有带来源链接时恢复上次粘贴的链接：刷新/误关页面不用回爆款库重找
  if (!route.query.url && !urlForm.sourceUrl.trim()) {
    const saved = localStorage.getItem(CLONE_DRAFT_KEY)
    if (saved) {
      urlForm.sourceUrl = saved
      ElMessage.info('已恢复上次粘贴的视频链接，点「解析」继续')
    }
  }
})

watch(() => urlForm.sourceUrl, (url) => {
  const value = String(url || '').trim()
  if (value) localStorage.setItem(CLONE_DRAFT_KEY, value)
  else localStorage.removeItem(CLONE_DRAFT_KEY)
})

/** 从爆款页跳转带过来的 trend/title/url：先在爆款库按 id 回填来源，有安全链接再自动解析 */
async function initFromRoute() {
  const trend = route.query.trend as string | undefined
  const title = route.query.title as string | undefined
  const url = route.query.url as string | undefined
  const auto = String(route.query.auto || '')
  const next = String(route.query.next || '')
  if (url) {
    if (!isSafeHttpUrl(url)) {
      ElMessage.warning('来源链接不安全，已取消自动解析')
      return
    }
    urlForm.sourceUrl = url
    urlForm.sourcePlatform = detectVideoPlatform(url)
    if (trend) {
      await ensureTrendLibrary()
      const found = appStore.trends.find((t) => t.id === trend)
      if (found) trendSource.value = toTrendSource(found)
    }
    // 爆款「借鉴创作」/ 复刻页主动下载：走原片下载分析；普通过来只解析页面公开文案
    if (auto === '1' || auto === 'trend') void analyzeTrendUrl({ next, fallbackToPage: true })
    else void parseUrl()
    return
  }
  if (trend) {
    await ensureTrendLibrary()
    const found = appStore.trends.find((t) => t.id === trend)
    if (found) applyTrend(found)
    else ElMessage.info(`已选爆款：${title || trend}，请粘贴原片链接`)
  }
}

async function openTaskById(id: string) {
  await taskStore.loadTasks()
  const task = taskStore.cloneTasks.find((t) => t.id === id)
  if (!task) {
    ElMessage.warning('任务不存在或已被删除')
    return
  }
  viewTask(task)
}

onBeforeUnmount(() => {
  pollAbort.abort()
  stopDecomposeTimer()
})
</script>

<template>
  <div class="clone-page">
    <PageHeader title="视频复刻" subtitle="逐句改写，换人换声出新片">
      <template #actions>
        <el-button @click="reset"><el-icon><Refresh /></el-icon>新建任务</el-button>
      </template>
    </PageHeader>

    <el-card shadow="hover" class="source-bar mb-lg">
      <div class="source-bar-main">
        <!-- 平台不再手选：粘贴链接后自动识别来源 -->
        <el-input
          ref="urlInputRef"
          v-model="urlForm.sourceUrl"
          placeholder="粘贴视频分享链接"
          clearable
          @keyup.enter="parseUrl"
        >
          <template #prefix><el-icon><Link /></el-icon></template>
        </el-input>
        <el-button type="primary" :loading="isParsing" :disabled="isParsing || urlInvalid" @click="parseUrl">
          <el-icon><Search /></el-icon>{{ parsedInfo ? '重新解析' : '解析原片' }}
        </el-button>
        <el-button :loading="analyzingTrend" :disabled="isParsing || urlInvalid" @click="analyzeTrendUrl({ fallbackToPage: true })">
          <el-icon><Download /></el-icon>下载原片分析
        </el-button>
        <el-button :disabled="isParsing" @click="openTrendPicker">
          <el-icon><Star /></el-icon>从爆款选片
        </el-button>
      </div>
      <div class="url-platform-hint">{{ VIDEO_CLONE_PLATFORM_HINT }}</div>
      <div v-if="urlInvalid" class="url-error">链接格式不正确，仅支持 http(s) 公网地址</div>
      <div class="source-bar-meta">
        <el-tag v-if="currentTask" :type="statusType(currentTask.status)" size="small" effect="dark">
          {{ statusLabel(currentTask.status) }}
        </el-tag>
        <span v-if="currentTask" class="meta-text">{{ currentTask.title }}</span>
        <el-tag v-if="trendSource" size="small" type="info" effect="plain" class="trend-source-tag">
          来源爆款：{{ trendSource.title || '未命名' }}
        </el-tag>
      </div>
    </el-card>

    <el-card shadow="hover" class="source-bar mb-lg slice-bar">
      <div class="source-bar-main">
        <el-upload
          :auto-upload="false"
          :show-file-list="false"
          accept="video/*"
          :on-change="handleSliceChange"
        >
          <el-button :icon="Camera">{{ sliceFile ? sliceFile.name : '上传长视频' }}</el-button>
        </el-upload>
        <el-button type="primary" :loading="slicing" @click="runSlice">
          <el-icon><VideoPlay /></el-icon>智能切片
        </el-button>
        <el-upload
          :auto-upload="false"
          :show-file-list="false"
          accept="video/*"
          :on-change="handleAnalyzeVideoChange"
        >
          <el-button :icon="Picture">{{ analyzeFile ? analyzeFile.name : '上传参考视频' }}</el-button>
        </el-upload>
        <el-button type="primary" plain :loading="analyzingVideo" @click="analyzeReferenceVideo">
          <el-icon><Aim /></el-icon>分析参考视频
        </el-button>
        <span class="slice-hint">长视频 / 直播回放 → AI 挑高光切片；参考视频 → 提炼卖点与分镜</span>
        <!-- 转写走 ASR：同类多平台时由用户指定，不静默吃默认 -->
        <div class="slice-model">
          <ModelSelect v-model="asrModelId" type="asr" placeholder="语音识别（默认）" :show-hint="false" />
        </div>
      </div>
      <div v-if="sliceResult" class="slice-results">
        <el-collapse v-if="sliceResult.transcript" class="slice-transcript">
          <el-collapse-item title="转写文本" name="transcript">
            <div class="transcript-text">{{ sliceResult.transcript }}</div>
          </el-collapse-item>
        </el-collapse>
        <div v-for="(c, i) in sliceResult.clips" :key="c.id" class="slice-item">
          <VideoPlayer :src="c.url" />
          <div class="slice-meta">
            <strong>{{ i + 1 }}. {{ c.title }}</strong>
            <span>{{ c.duration }} 秒</span>
            <el-button size="small" type="primary" plain @click="downloadGeneratedVideo({ id: c.id, taskId: c.id, url: c.url, format: 'mp4', size: 0, duration: c.duration } as any)">
              <el-icon><Download /></el-icon>下载
            </el-button>
          </div>
        </div>
      </div>
    </el-card>

    <!-- 出片配置：解析前就能先选好人、声、模型；解析完直接点生成，不用再滚到右边找 -->
    <el-card shadow="hover" class="panel config-card mb-lg">
      <template #header>
        <div class="panel-head">
          <span class="panel-index">01</span><h3>出片配置</h3>
          <span class="panel-head-note">人物、音色与模型都在这里配置</span>
          <el-button
            type="primary" size="small" class="config-generate"
            :loading="currentTask?.status === 'generating'"
            :disabled="!parsedInfo || currentTask?.status === 'generating'"
            @click="generate"
          >
            <el-icon><VideoPlay /></el-icon>生成复刻视频
          </el-button>
          <el-button size="small" plain :disabled="!parsedInfo" @click="goCreateWithReference">
            <el-icon><Document /></el-icon>带去创作
          </el-button>
        </div>
      </template>

      <div class="config-grid">
        <div class="config-field">
          <span class="config-label">人物图片<em>*</em></span>
          <AvatarSelect v-model="avatarMaterialId" placeholder="选择人像（可从参考库上传）" />
          <router-link v-if="!avatarOptions.length" class="config-link" to="/character-reference?view=character">去上传人物图</router-link>
        </div>
        <div class="config-field">
          <span class="config-label">音色<em>*</em></span>
          <VoiceSelect v-model="voiceId" :clone-model-id="cloneModelId" placeholder="选择音色（可试听）" />
          <router-link class="config-link" to="/voice-library">音色库与试听</router-link>
        </div>
        <div class="config-field">
          <span class="config-label">音色克隆（可选）</span>
          <ModelSelect v-model="cloneModelId" type="voice-clone" placeholder="选 Kokoro 样音后自动上传克隆" clearable :show-hint="false" />
        </div>
        <div class="config-field">
          <span class="config-label">文案模型</span>
          <ModelSelect v-model="llmModelId" type="llm" placeholder="逐句复刻改写用" />
        </div>
        <div class="config-field">
          <span class="config-label">转化风格</span>
          <ScriptStyleSelect v-model="rewriteStyle" placeholder="选择转化风格" />
        </div>
        <div class="config-field">
          <span class="config-label">视频模型<em>*</em></span>
          <ModelSelect v-model="videoModelId" type="video" placeholder="生成复刻画面用" />
        </div>
        <div class="config-field">
          <span class="config-label">画面比例</span>
          <el-select v-model="ratio" style="width: 100%">
            <el-option
              v-for="item in VIDEO_RATIO_CHOICES"
              :key="item.value"
              :label="`${item.label} · ${item.size}`"
              :value="item.value"
            />
          </el-select>
          <span class="config-hint">9:16 三平台通用；3:4 仅小红书原生</span>
        </div>
        <div class="config-field">
          <span class="config-label">配音模型<em>*</em></span>
          <ModelSelect v-model="ttsModelId" type="tts" placeholder="逐句配音，字幕按真实语音对齐" />
        </div>
      </div>

      <div class="config-foot">
        <el-switch v-model="addSubtitle" size="small" active-text="烧录字幕" />
        <span class="config-hint">
          <template v-if="!parsedInfo">先配好人物、音色和模型，再解析原片。</template>
          <template v-else>人物图作角色参考，音色逐句合成；缺模型会拦截。</template>
        </span>
      </div>
    </el-card>

    <div v-if="!parsedInfo" class="empty-workbench">
      <el-icon><VideoPlay /></el-icon>
      <h3>粘贴视频链接开始复刻</h3>
      <el-button type="primary" class="mt-md" @click="focusUrlInput">
        <el-icon><Link /></el-icon>粘贴链接开始
      </el-button>
    </div>

    <div v-else class="workbench">
      <section class="bench-col bench-left">
        <el-card shadow="hover" class="panel">
          <template #header>
            <div class="panel-head"><span class="panel-index">02</span><h3>原片信息</h3></div>
          </template>
          <div class="source-preview">
            <div class="source-fallback"><el-icon><VideoPlay /></el-icon><span>原片封面</span></div>
            <div class="source-overlay">
              <strong>{{ currentTask?.title || '未命名视频' }}</strong>
              <span>{{ currentTask?.duration || 0 }} 秒 · {{ urlForm.sourcePlatform.toUpperCase() }}</span>
            </div>
          </div>
          <div class="keyframe-strip">
            <div v-for="frame in keyframes" :key="frame.index" class="keyframe">
              <div class="keyframe-box"><span>{{ frame.index }}</span></div>
              <p :title="frame.label">{{ frame.label }}</p>
            </div>
          </div>
        </el-card>

        <el-card shadow="hover" class="panel">
          <template #header>
            <div class="panel-head"><span class="panel-index">03</span><h3>五维拆解</h3></div>
          </template>
          <div class="product-analysis-bar">
            <span class="product-analysis-label">商品分析</span>
            <el-select
              v-model="cloneProductId"
              size="small"
              filterable
              clearable
              :loading="cloneProductsLoading || cloneProductAnalyzing"
              placeholder="选商品，复用已分析结果"
              style="width: 240px"
              @change="applyCloneProduct"
            >
              <el-option
                v-for="p in cloneProductOptions"
                :key="p.id"
                :label="`${p.name || p.title || '未命名商品'} · ${p.category || '未分类'}`"
                :value="p.id"
              />
            </el-select>
            <span class="product-analysis-hint">
              {{ cloneProductAnalyzing ? '正在读取商品分析…' : '未分析会自动生成，与视频创作共用' }}
            </span>
          </div>
          <p class="panel-hint">点标签删除，回车新增。</p>
          <div class="edit-grid">
            <EditableTags v-model="parsedInfo.hooks" label="核心勾子" tone="primary" />
            <EditableTags v-model="parsedInfo.sellingPoints" label="商品卖点" tone="success" />
            <EditableTags v-model="parsedInfo.targetAudience" label="适用人群" tone="info" />
            <EditableTags v-model="parsedInfo.painPoints" label="人群痛点" tone="warning" />
          </div>
        </el-card>
      </section>

      <section class="bench-col bench-mid">
        <el-card shadow="hover" class="panel panel-tall">
          <template #header>
            <div class="panel-head">
              <span class="panel-index">04</span><h3>逐句对照脚本</h3>
              <el-button
                size="small" text type="primary"
                :loading="rewriting" :disabled="rewriting || !sourceLines.length"
                @click="rewriteScript"
              >
                <el-icon><Refresh /></el-icon>AI 复刻改写
              </el-button>
              <el-button size="small" text type="primary" @click="copyScript">
                <el-icon><CopyDocument /></el-icon>复制新脚本
              </el-button>
            </div>
          </template>
          <p class="panel-hint">左侧原片台词，右侧改写文案，可直接编辑。</p>
          <div class="compare-head">
            <span><el-icon><Document /></el-icon>原片台词</span>
            <span><el-icon><Aim /></el-icon>复刻文案（可编辑）</span>
          </div>
          <div class="compare-list">
            <div v-for="(line, i) in sourceLines" :key="i" class="compare-row">
              <div class="compare-source"><span class="line-no">{{ i + 1 }}</span><p>{{ line }}</p></div>
              <el-input v-model="newLines[i]" type="textarea" :rows="3" resize="none" placeholder="输入复刻后的口播文案…" />
            </div>
            <div v-if="!sourceLines.length" class="compare-empty">原片未解析出台词</div>
          </div>
          <div class="script-summary">
            <span>共 {{ sourceLines.length }} 句 · {{ newScript.length }} 字</span>
            <el-tag size="small" type="info" effect="plain">脚本随任务保存</el-tag>
          </div>
        </el-card>
      </section>

      <section class="bench-col bench-right">
        <el-card shadow="hover" class="panel">
          <template #header><div class="panel-head"><h3>生成结果</h3></div></template>
          <div v-if="currentTask?.status === 'generating'" class="result-loading">
            <el-progress :percentage="currentTask.progress" :stroke-width="10" />
            <p>AI 正在按逐句脚本合成视频…</p>
          </div>
          <template v-else-if="hasResult">
            <VideoPlayer :src="currentTask!.generatedVideo!.url" />
            <div class="result-meta">
              <span>{{ currentTask!.generatedVideo!.duration || currentTask!.duration || 0 }} 秒</span>
              <span>{{ videoResolution({ resolution: currentTask!.generatedVideo!.resolution, ratio: currentTask!.ratio }) }}</span>
              <span>{{ formatFileSize(currentTask!.generatedVideo!.size) }}</span>
              <span>{{ currentTask!.generatedVideo!.hasSubtitle ? '含字幕' : '无字幕' }}</span>
            </div>
            <div class="result-actions">
              <el-button size="small" @click="previewUrl = currentTask!.generatedVideo!.url; showPreview = true">
                <el-icon><FullScreen /></el-icon>预览
              </el-button>
              <el-button size="small" type="primary" plain @click="downloadGeneratedVideo(currentTask!.generatedVideo!)">
                <el-icon><Download /></el-icon>下载
              </el-button>
            </div>
          </template>
          <div v-else class="result-empty">生成后，成片显示在这里</div>
        </el-card>

        <el-card shadow="hover" class="panel">
          <template #header>
            <div class="panel-head"><h3>复刻任务</h3><el-tag size="small">{{ cloneTasks.length }}</el-tag></div>
          </template>
          <el-radio-group v-model="taskFilter" size="small" class="task-filter">
            <el-radio-button value="all">全部</el-radio-button>
            <el-radio-button value="active">进行中 {{ activeCount || '' }}</el-radio-button>
            <el-radio-button value="done">已完成</el-radio-button>
          </el-radio-group>
          <div v-if="filteredTasks.length === 0" class="result-empty">暂无任务</div>
          <div v-else class="task-list">
            <TaskCard v-for="task in filteredTasks" :key="task.id" :task="task" type="clone" @view="viewTask" @retry="retryTask" />
          </div>
        </el-card>
      </section>
    </div>

    <section v-if="parsedInfo" class="rea-section">
      <el-card shadow="hover" class="panel">
        <template #header>
          <div class="panel-head">
            <span class="panel-index">07</span>
            <h3>逐镜拆解 · REA</h3>
            <div class="rea-summary">
              <el-tag size="small" effect="plain">{{ shots.length }} 镜</el-tag>
              <el-tag size="small" type="success" effect="plain">实拍 {{ shootCount.live }}</el-tag>
              <el-tag size="small" type="primary" effect="plain">AI {{ shootCount.ai }}</el-tag>
              <el-tag size="small" type="warning" effect="plain">代码 {{ shootCount.code }}</el-tag>
              <el-tag v-if="shootCount.hybrid" size="small" type="info" effect="plain">混合 {{ shootCount.hybrid }}</el-tag>
            </div>
            <div class="rea-actions">
              <el-button size="small" text @click="resetShotJobs">重置状态</el-button>
              <el-button
                size="small"
                type="primary"
                plain
                :loading="decomposeRunning"
                :disabled="!urlForm.sourceUrl.trim()"
                @click="runDecompose"
              >
                <el-icon><Aim /></el-icon>{{ decomposeRunning ? '拆解中' : '运行逐镜拆解' }}
              </el-button>
              <el-button size="small" type="primary" plain :loading="dryRunning" @click="runDryRun">
                <el-icon><CircleCheck /></el-icon>零成本预检
              </el-button>
            </div>
          </div>
        </template>

        <p class="panel-hint">
          逐镜拆解并判定拍摄方式，存疑镜头需人工复核
          <span v-if="decomposeStage" class="rea-stage">（{{ decomposeStage }}）</span>
        </p>

        <div v-if="dryRunResult" class="dryrun">
          <div class="dryrun-head">
            <el-icon><CircleCheck /></el-icon>
            <strong>dry-run 预检通过</strong>
            <span>未产生任何付费调用，确认无误再提交生成</span>
            <el-button link size="small" @click="dryRunResult = null">收起</el-button>
          </div>
          <div class="dryrun-grid">
            <div v-for="item in dryRunResult" :key="item.label" class="dryrun-item" :class="item.tone">
              <span class="dryrun-value">{{ item.value }}</span>
              <span class="dryrun-label">{{ item.label }}</span>
            </div>
          </div>
          <p class="dryrun-note">
            实拍 {{ shootCount.live }} 镜、代码 {{ shootCount.code }} 镜不进模型，省 {{ shootCount.live + shootCount.code }} 次调用；
            <template v-if="overLimitShots.length">
              超 {{ MAX_SHOT_SECONDS }}s 的 {{ overLimitShots.length }} 镜需拆批。
            </template>
            <template v-else>镜头均未超 {{ MAX_SHOT_SECONDS }}s，可一次提交。</template>
          </p>
        </div>

        <div v-if="!shots.length" class="result-empty">暂无逐镜数据</div>
        <div v-else class="shot-grid">
          <article v-for="shot in shots" :key="shot.id" class="shot-card">
            <header class="shot-head">
              <span class="shot-no">{{ String(shot.id).padStart(2, '0') }}</span>
              <span class="shot-time">{{ shotTime(shot.startTime) }} – {{ shotTime(shot.endTime) }}</span>
              <span class="shot-dur">· {{ shotSeconds(shot) }}s</span>
              <span class="shot-tags">
                <el-tag size="small" :type="shootOf(shot).tone" effect="dark">{{ shootOf(shot).label }}</el-tag>
                <el-tag size="small" :type="confTone(shot.confidence)" effect="plain">{{ confLabel(shot.confidence) }}</el-tag>
              </span>
            </header>

            <p class="shot-desc">{{ shot.description }}</p>

            <div class="shot-field">
              <label><el-icon><Search /></el-icon>判定证据</label>
              <p>{{ shot.evidence || '未给出可核对证据，需人工复核' }}</p>
            </div>
            <div class="shot-field">
              <label><el-icon><Camera /></el-icon>复刻方式</label>
              <p>{{ shot.remake || '—' }}</p>
            </div>

            <div v-if="shot.assets" class="shot-assets">
              <el-icon><Box /></el-icon><span>需自备：{{ shot.assets }}</span>
            </div>

            <div class="shot-prompt">
              <div class="prompt-head">
                <span>生成提示词</span>
                <el-button link size="small" type="primary" @click="copyPrompt(shot)">复制</el-button>
              </div>
              <p>{{ shot.visualPrompt }}</p>
            </div>

            <footer class="shot-foot">
              <span class="job-state" :class="`is-${shot.jobStatus || 'idle'}`">{{ jobLabel(shot.jobStatus) }}</span>
              <el-button
                size="small"
                :type="normalizeShoot(shot.shoot) === 'ai' || normalizeShoot(shot.shoot) === 'hybrid' ? 'primary' : 'default'"
                :disabled="shot.jobStatus === 'running' || shot.jobStatus === 'queued'"
                @click="generateShot(shot)"
              >
                {{ shootOf(shot).action }}
              </el-button>
            </footer>
          </article>
        </div>
      </el-card>
    </section>

    <el-dialog append-to-body v-model="showPreview" title="视频预览" width="90%" fullscreen>
      <VideoPlayer v-if="previewUrl" :src="previewUrl" />
    </el-dialog>

    <el-dialog append-to-body v-model="showTrendPicker" title="从爆款视频选片" width="640px">
      <div class="trend-picker">
        <el-input
          v-model="trendKeyword"
          placeholder="按标题 / 作者 / 标签搜索爆款"
          clearable
          :prefix-icon="Search"
        />
        <div v-loading="trendLibraryLoading" class="trend-picker-list">
          <div v-if="!pickedTrends.length" class="trend-picker-empty">
            {{ trendLibraryLoading ? '爆款库加载中…' : '暂无可选爆款，先到「爆款视频」采集' }}
          </div>
          <div v-for="t in pickedTrends" :key="t.id" class="trend-picker-item" @click="applyTrend(t)">
            <img
              v-if="t.cover"
              :src="t.cover"
              :alt="t.title"
              class="trend-picker-cover"
              referrerpolicy="no-referrer"
            />
            <div v-else class="trend-picker-cover ph"><el-icon><Picture /></el-icon></div>
            <div class="trend-picker-main">
              <div class="trend-picker-title" :title="t.title">{{ t.title || '（无标题）' }}</div>
              <div class="trend-picker-meta">
                <span>{{ t.author || '未知作者' }}</span>
                <span class="dot-sep">·</span>
                <span>{{ t.platform }}</span>
                <span class="dot-sep">·</span>
                <span>点赞 {{ t.likes || 0 }}</span>
              </div>
            </div>
            <el-button size="small" type="primary" plain @click.stop="applyTrend(t)">选此片</el-button>
          </div>
        </div>
      </div>
    </el-dialog>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.clone-page { max-width: $content-max-width; margin: 0 auto; }

.source-bar { padding: $spacing-md; }
.source-bar-main { display: flex; align-items: center; gap: $spacing-sm; flex-wrap: wrap;
  .el-input { flex: 1; min-width: 220px; } }
.source-bar-meta { display: flex; align-items: center; gap: $spacing-sm; flex-wrap: wrap; margin-top: $spacing-sm; }
.url-platform-hint { margin-top: $spacing-xs; font-size: $font-size-xs; color: $text-secondary; line-height: 1.6; }
.url-error { margin-top: $spacing-xs; font-size: $font-size-xs; color: $danger-color; }
.meta-text { font-size: $font-size-xs; color: $text-secondary; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 320px; }
.trend-source-tag { max-width: 320px; }

/* 爆款选片弹窗 */
.trend-picker { display: flex; flex-direction: column; gap: $spacing-sm; }
.trend-picker-list { display: flex; flex-direction: column; gap: $spacing-sm; max-height: 380px; overflow-y: auto; }
.trend-picker-empty { padding: $spacing-lg 0; text-align: center; font-size: $font-size-sm; color: $text-secondary; }
.trend-picker-item {
  display: flex; align-items: center; gap: $spacing-sm; padding: $spacing-sm;
  border: 1px solid $border-color; border-radius: $radius-md; cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
  &:hover { border-color: $primary-color; background: $bg-card; }
}
.trend-picker-cover {
  width: 64px; height: 84px; border-radius: $radius-sm; object-fit: cover; flex-shrink: 0; background: $bg-deep;
  &.ph { display: flex; align-items: center; justify-content: center; color: $text-disabled; }
}
.trend-picker-main { flex: 1; min-width: 0; }
.trend-picker-title {
  font-size: $font-size-sm; color: $text-primary; overflow: hidden; text-overflow: ellipsis;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
}
.trend-picker-meta { margin-top: 4px; font-size: $font-size-xs; color: $text-secondary; display: flex; gap: 4px; align-items: center; }

.slice-hint { font-size: $font-size-xs; color: $text-secondary; }
.slice-results { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: $spacing-md; margin-top: $spacing-md; }
.slice-transcript { grid-column: 1 / -1; }
.transcript-text { font-size: $font-size-sm; color: $text-secondary; white-space: pre-wrap; max-height: 200px; overflow-y: auto; }
.slice-item { border: 1px solid $border-color; border-radius: $radius-md; overflow: hidden; }
.slice-meta { display: flex; flex-direction: column; gap: 4px; padding: $spacing-sm;
  strong { font-size: $font-size-sm; }
  span { font-size: $font-size-xs; color: $text-secondary; } }

.empty-workbench {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  min-height: 220px; border: 1px dashed $border-color; border-radius: $radius-lg; background: $bg-card;
  color: $text-disabled; text-align: center;
  > .el-icon { font-size: 44px; margin-bottom: $spacing-sm; color: $primary-color; opacity: 0.6; }
  h3 { margin: 0 0 $spacing-xs; color: $text-primary; font-size: $font-size-lg; }
  p { margin: 0; font-size: $font-size-sm; }
}

.workbench { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(0, 1.15fr) minmax(0, 1fr); gap: $spacing-md; align-items: start; }
.bench-col { display: flex; flex-direction: column; gap: $spacing-md; min-width: 0; }
.panel { border-radius: $radius-lg; }
.panel-tall { min-height: 620px; }
.panel-hint { margin: 0 0 $spacing-md; font-size: $font-size-xs; color: $text-secondary; line-height: 1.6; }

.source-preview { position: relative; aspect-ratio: 9 / 16; max-height: 280px; border-radius: $radius-md; overflow: hidden; background: #000;
  video { width: 100%; height: 100%; object-fit: cover; opacity: 0.85; } }
.source-fallback { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; color: #fff; gap: $spacing-sm;
  .el-icon { font-size: 40px; } span { font-size: $font-size-sm; } }
.source-overlay { position: absolute; left: 0; right: 0; bottom: 0; padding: $spacing-md; display: flex; flex-direction: column; gap: 2px;
  background: linear-gradient(transparent, rgba(0, 0, 0, 0.8)); color: #fff;
  strong { font-size: $font-size-sm; } span { font-size: $font-size-xs; opacity: 0.8; } }

.keyframe-strip { display: grid; grid-template-columns: repeat(3, 1fr); gap: $spacing-xs; margin-top: $spacing-sm; }
.keyframe { min-width: 0;
  .keyframe-box { position: relative; aspect-ratio: 9 / 16; border-radius: $radius-sm; overflow: hidden;
    background: rgba(var(--app-primary-rgb), 0.14);
    border: 1px solid $border-color; display: flex; align-items: center; justify-content: center;
    span { font-size: $font-size-lg; font-weight: $font-weight-bold; color: $primary-light; opacity: 0.8; } }
  p { margin: 4px 0 0; font-size: 11px; color: $text-secondary; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } }

.edit-grid { display: flex; flex-direction: column; gap: $spacing-sm; }

.compare-head { display: grid; grid-template-columns: 1fr 1fr; gap: $spacing-sm; margin-bottom: $spacing-sm;
  span { display: flex; align-items: center; gap: 4px; font-size: $font-size-xs; font-weight: $font-weight-medium; color: $text-secondary; } }
.compare-list { display: flex; flex-direction: column; gap: $spacing-sm; max-height: 560px; overflow-y: auto; padding-right: 2px; }
.compare-row { display: grid; grid-template-columns: 1fr 1fr; gap: $spacing-sm; align-items: stretch;
  padding: $spacing-sm; border: 1px solid $border-color; border-radius: $radius-md; background: $bg-color; }
.compare-source { display: flex; gap: $spacing-xs; min-width: 0;
  .line-no { flex-shrink: 0; width: 20px; height: 20px; border-radius: 50%; background: $bg-elevated; color: $text-disabled;
    display: inline-flex; align-items: center; justify-content: center; font-size: 11px; }
  p { margin: 0; font-size: $font-size-sm; line-height: 1.7; color: $text-secondary; } }
.compare-empty { padding: $spacing-xl; text-align: center; color: $text-disabled; font-size: $font-size-sm; }
.script-summary { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: $spacing-sm;
  margin-top: $spacing-md; padding-top: $spacing-md; border-top: 1px solid $border-color; font-size: $font-size-xs; color: $text-secondary; }

.slice-model { width: 200px; flex-shrink: 0; }

/* 出片配置：常驻卡片，六列字段一行两排（人物图 / 音色 / 克隆 / 文案 / 视频 / 配音） */
.config-card .panel-head { flex-wrap: wrap; }
.config-generate { margin-left: auto; }
.config-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: $spacing-md $spacing-lg;
  align-items: start;
}
.config-field {
  display: flex; flex-direction: column; gap: 4px; min-width: 0;
  .config-label {
    font-size: $font-size-xs; color: $text-secondary; white-space: nowrap;
    em { font-style: normal; color: $danger-color; margin-left: 2px; }
  }
  :deep(.el-select), :deep(.model-select), :deep(.el-input) { width: 100%; }
}
.config-link {
  font-size: $font-size-xs; color: $primary-light; text-decoration: none;
  &:hover { text-decoration: underline; }
}
.config-foot {
  display: flex; align-items: center; gap: $spacing-md; flex-wrap: wrap;
  margin-top: $spacing-md; padding-top: $spacing-sm; border-top: 1px solid $border-color;
}
.config-hint { font-size: $font-size-xs; color: $text-disabled; line-height: 1.6; flex: 1; min-width: 0; }
.product-analysis-bar {
  display: flex; align-items: center; gap: $spacing-sm; flex-wrap: wrap;
  margin-bottom: $spacing-sm; padding: $spacing-sm $spacing-md;
  border: 1px dashed $border-color; border-radius: $radius-md;
  background: rgba(var(--app-primary-rgb), 0.04);
}
.product-analysis-label { font-size: $font-size-xs; color: $text-secondary; white-space: nowrap; }
.product-analysis-hint { font-size: $font-size-xs; color: $text-disabled; line-height: 1.6; }
.result-loading { display: flex; flex-direction: column; gap: $spacing-md; padding: $spacing-md 0; color: $text-secondary; font-size: $font-size-sm; }
.result-meta { display: flex; flex-wrap: wrap; gap: $spacing-md; margin-top: $spacing-sm; font-size: $font-size-xs; color: $text-secondary; }
.result-actions { display: flex; gap: $spacing-sm; margin-top: $spacing-sm; flex-wrap: wrap; }
.result-empty { padding: $spacing-xl; text-align: center; color: $text-disabled; font-size: $font-size-sm; }
.task-filter { display: flex; width: 100%; margin-bottom: $spacing-sm; }
.task-list { display: flex; flex-direction: column; gap: $spacing-sm; }

/* ---------- 逐镜拆解 · REA ---------- */
.rea-section { margin-top: $spacing-md; }
.rea-summary { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-left: $spacing-sm; }
.rea-actions { margin-left: auto; display: flex; align-items: center; gap: $spacing-sm; flex-wrap: wrap; }

.dryrun { margin-bottom: $spacing-md; padding: $spacing-md; border-radius: $radius-md;
  border: 1px solid rgba(var(--app-success-rgb), 0.32); background: rgba(var(--app-success-rgb), 0.06); }
.dryrun-head { display: flex; align-items: center; gap: $spacing-sm; flex-wrap: wrap; margin-bottom: $spacing-md;
  font-size: $font-size-sm; color: $success-color;
  strong { font-size: $font-size-base; }
  span { color: $text-secondary; }
  .el-button { margin-left: auto; } }
.dryrun-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(118px, 1fr)); gap: $spacing-sm; }
.dryrun-item { display: flex; flex-direction: column; gap: 2px; padding: $spacing-sm $spacing-md;
  border-radius: $radius-sm; border: 1px solid $border-color; background: rgba(255, 255, 255, 0.03);
  .dryrun-value { font-family: $font-mono; font-size: $font-size-lg; font-weight: $font-weight-semibold; color: $text-primary; }
  .dryrun-label { font-size: $font-size-xs; color: $text-secondary; }
  &.ok .dryrun-value { color: $success-color; }
  &.warn { border-color: rgba(var(--app-warning-rgb), 0.4);
    .dryrun-value { color: $warning-color; } } }
.dryrun-note { margin: $spacing-md 0 0; font-size: $font-size-xs; line-height: 1.7; color: $text-secondary; }

.shot-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: $spacing-md; }
.shot-card { display: flex; flex-direction: column; gap: $spacing-sm; padding: $spacing-md;
  border: 1px solid $border-color; border-radius: $radius-lg; background: $bg-color;
  transition: border-color $transition-fast, transform $transition-fast;
  &:hover { border-color: rgba(var(--app-primary-rgb), 0.45); } }
.shot-head { display: flex; align-items: center; gap: $spacing-xs; flex-wrap: nowrap; }
.shot-no { flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 22px;
  border-radius: $radius-sm; background: rgba(var(--app-primary-rgb), 0.16); color: $primary-light;
  font-family: $font-mono; font-size: $font-size-xs; font-weight: $font-weight-bold; }
.shot-time { flex-shrink: 0; font-family: $font-mono; font-size: $font-size-xs; color: $text-secondary; }
.shot-dur { flex-shrink: 0; font-family: $font-mono; font-size: 11px; color: $text-secondary; }
.shot-tags { margin-left: auto; display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.shot-desc { margin: 0; font-size: $font-size-base; font-weight: $font-weight-medium; color: $text-primary; line-height: 1.6; }
.shot-field { display: flex; flex-direction: column; gap: 2px;
  label { display: inline-flex; align-items: center; gap: 4px; font-size: $font-size-xs; color: $text-disabled; }
  p { margin: 0; font-size: $font-size-sm; line-height: 1.7; color: $text-secondary; } }
.shot-assets { display: flex; align-items: flex-start; gap: 6px; padding: $spacing-xs $spacing-sm;
  border-radius: $radius-sm; background: rgba(var(--app-warning-rgb), 0.1);
  color: $warning-color; font-size: $font-size-xs; line-height: 1.6; }
.shot-prompt { padding: $spacing-sm; border-radius: $radius-sm; border: 1px dashed $border-color; background: rgba(255, 255, 255, 0.02);
  .prompt-head { display: flex; align-items: center; justify-content: space-between; gap: $spacing-sm; margin-bottom: 2px;
    span { font-size: $font-size-xs; color: $text-disabled; } }
  p { margin: 0; font-family: $font-mono; font-size: $font-size-xs; line-height: 1.7; color: $text-secondary; } }
.shot-foot { margin-top: auto; padding-top: $spacing-sm; border-top: 1px solid $border-color;
  display: flex; align-items: center; justify-content: space-between; gap: $spacing-sm; }
.job-state { font-size: $font-size-xs; color: $text-disabled;
  &.is-queued { color: $warning-color; }
  &.is-running { color: $primary-light; }
  &.is-done { color: $success-color; }
  &.is-failed { color: $danger-color; } }

@media (max-width: 1280px) { .workbench { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 820px) { .workbench { grid-template-columns: 1fr; } .source-bar-main { flex-direction: column; align-items: stretch; } }
</style>
