<script setup lang="ts">
import { ref, reactive, onMounted, onBeforeUnmount, computed } from 'vue'
import { ElMessage } from 'element-plus'
import { Film, Refresh, Download, Goods, Search, Link, DataAnalysis, MagicStick } from '@element-plus/icons-vue'
import { videoApi, productsApi } from '@/utils/api'
import { useAppStore, useTaskStore } from '@/stores'
import { modelNameOf, requireModel } from '@/utils/modelSelect'
import { buildAvatarOptions, avatarUrlOf, avatarNameOf } from '@/utils/avatarCatalog'
import { voiceLabelOf, buildVoiceOptions } from '@/utils/voiceCatalog'
import AvatarSelect from '@/components/common/AvatarSelect.vue'
import VoiceSelect from '@/components/common/VoiceSelect.vue'
import ScriptStyleSelect from '@/components/common/ScriptStyleSelect.vue'
import ModelSelect from '@/components/common/ModelSelect.vue'
import PageHeader from '@/components/common/PageHeader.vue'
import VideoPlayer from '@/components/common/VideoPlayer.vue'
import { downloadGeneratedVideo } from '@/utils/downloadVideo'
import { VIDEO_RESOLUTION_PRESETS, DEFAULT_VIDEO_RESOLUTION, videoSizeOfRatio, VIDEO_RATIO_CHOICES } from '@/utils/videoSpec'
import { durationSegmentsFor, durationSplitHint } from '@/utils/modelPresets'

const appStore = useAppStore()
const taskStore = useTaskStore()

const submitting = ref(false)
const loading = ref(true)
const result = ref<any>(null)
const tasks = ref<any[]>([])

const form = reactive({
  productId: '',
  sceneDesc: '',
  ratio: '9:16',
  resolution: DEFAULT_VIDEO_RESOLUTION,
  duration: 60,
  style: '',
  modelId: '',
  imageModelId: '',
  videoModelId: '',
  ttsModelId: '',
  cloneModelId: '',
  voice: '',
  avatarId: '',
  addSubtitle: true,
  characterConsistency: true,
})

/* ============ 带货策划：商品库 → 钩子/卖点/痛点/分镜 ============ */
const selectedProduct = ref<any>(null)
const plan = ref<any>(null)
/** 生成策划时用的风格：提交出片时若风格变了，旧策划的钩子/分镜就不作数 */
const planStyle = ref('')
const planning = ref(false)
const scriptDraft = ref('')
const sceneGenerating = ref(false)
const sceneNote = ref('')

const voices = computed(() => buildVoiceOptions(appStore.materials as any))
const avatarOptions = computed(() => buildAvatarOptions(appStore.materials as any))
const voiceLabel = computed(() => voiceLabelOf(voices.value, form.voice) || '默认音色')
const avatarLabel = computed(() => avatarNameOf(form.avatarId, avatarOptions.value) || '未选择')
const sceneButtonText = computed(() => {
  if (sceneGenerating.value) return '识别商品中…'
  return form.sceneDesc.trim() ? 'AI 优化场景' : 'AI 生成场景'
})

/* ============ 商品库选择 ============ */
const productPickerVisible = ref(false)
const productPickerLoading = ref(false)
const productPickerKeyword = ref('')
const productRows = ref<any[]>([])

async function openProductPicker() {
  productPickerVisible.value = true
  if (productRows.value.length) return
  productPickerLoading.value = true
  try {
    productRows.value = await productsApi.listAll()
  } catch {
    // 拦截器已提示
  } finally {
    productPickerLoading.value = false
  }
}

const filteredProducts = computed(() => {
  const kw = productPickerKeyword.value.trim().toLowerCase()
  if (!kw) return productRows.value
  return productRows.value.filter((p) =>
    [p.name, p.shopName, p.sourceUrl].some((v) => String(v || '').toLowerCase().includes(kw)),
  )
})

function productThumb(row: any): string {
  const images = Array.isArray(row?.images) ? row.images : []
  return String(row?.image || row?.imageUrl || images[0] || '')
}

function pickProduct(row: any) {
  selectedProduct.value = row
  form.productId = String(row?.id || '')
  // 换了商品，上一份策划就是别的商品的卖点，必须作废，避免拿 A 的卖点出 B 的片
  plan.value = null
  scriptDraft.value = ''
  planStyle.value = ''
  form.sceneDesc = ''
  sceneNote.value = ''
  // 旧场景 / 旧策划请求还在飞时换商品：让它们的结果失效，
  // 不能把 A 的场景或策划填到 B 上（planPollSeq 只增不减，旧轮询的 seq 比对会失败）
  sceneSeq += 1
  planPollSeq += 1
  sceneGenerating.value = false
  planning.value = false
  planJobId.value = ''
  productPickerVisible.value = false
  ElMessage.success(`已选用商品「${row?.name || row?.title || '未命名'}」，下一步生成场景或策划`)
}

/* ============ 粘贴链接抓取商品：抓回后入商品库并选中 ============ */
const productLink = ref('')
const fetchingProduct = ref(false)

async function fetchProductFromUrl() {
  const url = productLink.value.trim()
  if (!url) return ElMessage.warning('请先粘贴商品链接')
  if (fetchingProduct.value) return
  fetchingProduct.value = true
  try {
    const res: any = await productsApi.fetchUrl({ url })
    const created: any = await productsApi.create({
      name: res.name,
      price: res.price,
      category: res.category,
      platform: res.platform,
      sourceUrl: res.sourceUrl,
      images: res.images,
      sellingPoints: res.sellingPoints,
      targetAudience: res.targetAudience,
      painPoints: res.painPoints,
      hooks: res.hooks,
      tags: res.tags,
    })
    productRows.value = [created, ...productRows.value]
    productLink.value = ''
    pickProduct(created)
  } catch (error) {
    console.error(error)
  } finally {
    fetchingProduct.value = false
  }
}
// 模型读数交给统一口径：同类多平台时显示的就是用户真正选中的那一个
const models = computed(() => appStore.settings.models)

/**
 * 当前生效的视频模型：显式选的优先，没选就按默认/第一个启用的兜底，
 * 和出片时后端的取模型顺序一致，这样时长提示不会和实际调用打架。
 */
const pickedVideoModel = computed(() => {
  const list = models.value as any[]
  return list.find((m) => m.id === form.videoModelId)
    || list.find((m) => m.type === 'video' && m.isDefault && m.isEnabled !== false)
    || list.find((m) => m.type === 'video' && m.isEnabled !== false)
    || null
})

/** 总时长要按模型单段能力切几段：60 秒配 5 秒/段的模型就是 12 次调用 */
const durationHint = computed(() => durationSplitHint(pickedVideoModel.value, form.duration))
/** 单段时长随所选视频模型走：后端逐镜出片必须用同一个值，否则 UI 说 5 秒、模型收到 8 秒 */
const clipSeconds = computed(() => durationSegmentsFor(pickedVideoModel.value, form.duration).perSegment)

/** 监视器按画幅收口，与视频创作页同一套 */
const monitorClass = computed(() => {
  const ratio = result.value?.ratio || form.ratio
  return ratio === '16:9' ? 'r-landscape' : ratio === '1:1' ? 'r-square' : 'r-portrait'
})

const specText = computed(() => {
  const ratio = result.value?.ratio || form.ratio
  const size = videoSizeOfRatio(ratio, form.resolution)
  // 档位与像素都写出来：720p 和 720×1280 是同一件事的两种说法，只给一个用户还得自己换算
  const label = String(VIDEO_RESOLUTION_PRESETS[form.resolution]?.label || form.resolution).split('（')[0]
  const seconds = result.value?.duration || form.duration
  return `${seconds} 秒 · ${ratio} · ${label} · ${size.width}×${size.height}`
})

/** 右侧读数：把模型翻成名字，缺省时给「默认」而不是空白 */
const productLabel = computed(() => {
  const p = selectedProduct.value
  if (!p) return '未选择'
  return String(p.name || p.title || form.productId)
})
const llmName = computed(() => modelNameOf(models.value, 'llm', form.modelId, '未选择'))
const ttsName = computed(() => modelNameOf(models.value, 'tts', form.ttsModelId, '未使用配音模型'))
const imageName = computed(() => modelNameOf(models.value, 'image', form.imageModelId, '未选择'))
const videoName = computed(() => modelNameOf(models.value, 'video', form.videoModelId, '未选择（静态图+FFmpeg）'))
const voiceName = computed(() => voiceLabel.value)

function taskStatusLabel(status: string) {
  const map: Record<string, string> = {
    completed: '已完成', generating: '生成中', failed: '失败', pending: '排队中', queued: '排队中', running: '生成中',
  }
  return map[status] || status || '未知'
}

function taskStatusType(status: string): 'success' | 'warning' | 'danger' | 'info' {
  if (status === 'completed') return 'success'
  if (status === 'failed') return 'danger'
  if (status === 'generating' || status === 'running') return 'warning'
  return 'info'
}

async function loadTasks() {
  try {
    const res: any = await videoApi.comicTasks()
    // 后端返回 { tasks: [...] }；历史上这里读的是 res.tasks.list，历史列表永远是空的
    tasks.value = Array.isArray(res?.tasks) ? res.tasks : (res?.tasks?.list || [])
  } catch { /* 忽略 */ } finally {
    loading.value = false
  }
}

/**
 * 任务进度优先走 WebSocket（taskStore.onTaskEvent），20 秒兜底查一次状态。
 * 之前每 4 秒轮询一次 /comic/task，和 WS 推送重复；页面切走还在跑。
 */
let pollTimer: ReturnType<typeof setTimeout> | null = null
const pollingTaskId = ref('')
let unsubscribeTask: (() => void) | null = null

function stopPoll() {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null }
  pollingTaskId.value = ''
}

async function pollResult(taskId: string) {
  pollTimer = null
  try {
    const res: any = await videoApi.comicTask(taskId)
    const task = res?.task || res
    const status = String(task?.status || '')
    if (status === 'completed') {
      const page: any = await videoApi.getVideos({ page: 1, pageSize: 20, type: 'comic', taskId })
      const hit = (page?.list || []).find((v: any) => String(v?.taskId || '') === taskId)
      if (hit) result.value = hit
      ElMessage.success(hit ? '漫剧已生成' : '任务已完成，到「视频库」查看成片')
      pollingTaskId.value = ''
      void loadTasks()
      return
    }
    if (status === 'failed') {
      ElMessage.error(task?.errorMessage || '漫剧生成失败')
      pollingTaskId.value = ''
      void loadTasks()
      return
    }
  } catch { /* 单次失败继续等下一次事件或兜底 */ }
  // 兜底：WS 没连上或事件丢了，也能在 20 秒内发现终态
  if (pollingTaskId.value === taskId) pollTimer = setTimeout(() => void pollResult(taskId), 20_000)
}

/** 提交前把「模型齐不齐」说清楚：别等后半段跑到 Figma 才报未配置 */
function checkModels(): string {
  const list = models.value
  const checks: Array<[Parameters<typeof requireModel>[1], string]> = [
    ['llm', form.modelId],
    ['image', form.imageModelId],
  ]
  for (const [type, id] of checks) {
    const msg = requireModel(list, type, id)
    if (msg) return msg
  }
  // 视频模型是可选增强（不选就静态图+FFmpeg），但一旦显示多个可用配置仍要用户确认口径
  if (form.videoModelId) {
    const msg = requireModel(list, 'video', form.videoModelId)
    if (msg) return msg
  }
  return ''
}

/** 生成策划：提交后台任务 + 轮询，慢模型不再撞浏览器/nginx 的 180s 超时 */
const planJobId = ref('')
let planPollSeq = 0
let sceneSeq = 0

function applyPlan(res: any) {
  plan.value = res
  scriptDraft.value = String(res?.script || '')
  planStyle.value = form.style
  ElMessage.success('带货策划已生成，可改台词后再出片')
}

async function generatePlan() {
  if (!form.productId) return ElMessage.warning('请先从商品库选择商品')
  const modelError = requireModel(models.value, 'llm', form.modelId)
  if (modelError) return ElMessage.warning(modelError)
  const seq = ++planPollSeq
  planning.value = true
  try {
    const created: any = await videoApi.comicProductPlanJob({
      productId: form.productId,
      modelId: form.modelId || undefined,
      duration: form.duration,
      style: form.style || undefined,
      sceneDesc: form.sceneDesc || undefined,
    })
    const id = String(created?.id || '')
    if (!id) throw new Error('策划任务创建失败')
    planJobId.value = id

    const deadline = Date.now() + 10 * 60 * 1000
    let failures = 0
    while (seq === planPollSeq && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      try {
        const state: any = await videoApi.comicProductPlanJobStatus(id)
        failures = 0
        if (state?.status === 'success') {
          applyPlan(state.plan)
          return
        }
        if (state?.status === 'error') throw new Error(state.error || '策划生成失败')
      } catch (error) {
        if (seq !== planPollSeq) return
        failures += 1
        // 网络抖一下不算失败，连续 5 次才把错误抛给用户
        if (failures >= 5) throw error
      }
    }
    if (seq === planPollSeq) throw new Error('策划生成超时，请重试或换一个语言模型')
  } catch (error) {
    if (seq === planPollSeq) {
      ElMessage.error(error instanceof Error ? error.message : '策划生成失败')
    }
  } finally {
    if (seq === planPollSeq) planning.value = false
  }
}

/** 选择商品后，把商品档案交给模型，生成一段可拍的场景偏好 */
async function generateScene() {
  if (!form.productId) return ElMessage.warning('请先从商品库选择商品')
  if (sceneGenerating.value) return
  const modelError = requireModel(models.value, 'llm', form.modelId)
  if (modelError) return ElMessage.warning(modelError)

  const seq = ++sceneSeq
  const productId = form.productId
  sceneGenerating.value = true
  sceneNote.value = ''
  try {
    const res: any = await videoApi.comicProductScene({
      productId,
      modelId: form.modelId || undefined,
      currentScene: form.sceneDesc.trim() || undefined,
    })
    // 用户已经换了商品/重置：丢弃旧请求，避免串场景
    if (seq !== sceneSeq || productId !== form.productId) return
    const scene = String(res?.scene || '').trim()
    if (!scene) throw new Error('模型没有返回场景偏好，请重试')
    const hadPlan = Boolean(plan.value)
    form.sceneDesc = scene
    sceneNote.value = String(res?.reason || '').trim() || '商品品类、卖点与目标人群匹配'
    if (hadPlan) {
      plan.value = null
      scriptDraft.value = ''
      planStyle.value = ''
      ElMessage.success('场景偏好已更新，请重新生成策划')
    } else {
      ElMessage.success('已根据商品信息生成场景偏好')
    }
  } catch (error) {
    if (seq !== sceneSeq) return
    console.error(error)
    ElMessage.error(error instanceof Error ? error.message : '场景偏好生成失败')
  } finally {
    if (seq === sceneSeq) sceneGenerating.value = false
  }
}

async function submit() {
  if (!form.productId) return ElMessage.warning('请先从商品库选择商品')
  if (!plan.value) return ElMessage.warning('请先点「生成策划」，确认钩子、卖点与分镜后再出片')
  if (planStyle.value !== form.style) {
    return ElMessage.warning('转化风格已修改，请重新生成策划，避免旧分镜按新风格出片')
  }
  const modelError = checkModels()
  if (modelError) return ElMessage.warning(modelError)
  // 选了人物图就把原图地址带上：面板生成会用它做角色参考，保证人物一致
  const avatarUrl = avatarUrlOf(form.avatarId, avatarOptions.value)
  if (form.avatarId && !avatarUrl) {
    return ElMessage.warning('所选人物图取不到原图地址，请重新选择或改成素材库里的图片')
  }
  if (!scriptDraft.value.trim()) return ElMessage.warning('分镜脚本为空，请重新生成策划')

  submitting.value = true
  result.value = null
  try {
    const res: any = await videoApi.comicAutoGenerate({
      productId: form.productId,
      // 带上用户改过的台词与已确认的分镜：后端不再拆一次剧本，页面看到的就是出片用的
      script: scriptDraft.value,
      episodes: plan.value?.episodes,
      sceneDesc: form.sceneDesc || undefined,
      modelId: form.modelId || undefined,
      style: form.style || undefined,
      imageModelId: form.imageModelId || undefined,
      videoModelId: form.videoModelId || undefined,
      duration: form.duration,
      clipSeconds: clipSeconds.value,
      ratio: form.ratio,
      resolution: form.resolution,
      ttsModelId: form.ttsModelId || undefined,
      cloneModelId: form.cloneModelId || undefined,
      voice: form.voice || undefined,
      avatarUrl: avatarUrl || undefined,
      addSubtitle: form.addSubtitle,
      characterConsistency: form.characterConsistency,
    })
    // 后端只返回 taskId，成片要等任务跑完再从视频库取；这里挂轮询，避免监视器永远停在黑框
    const taskId = String(res?.taskId || res?.task?.id || '')
    result.value = taskId ? null : res
    ElMessage.success('漫剧生成任务已提交')
    void loadTasks()
    if (taskId) {
      stopPoll()
      pollingTaskId.value = taskId
      void pollResult(taskId)
    }
  } catch (err: any) {
    console.error(err)
    // API 拦截器已弹错误提示
  } finally {
    submitting.value = false
  }
}

function reset() {
  form.productId = ''
  form.sceneDesc = ''
  form.ratio = '9:16'
  form.resolution = DEFAULT_VIDEO_RESOLUTION
  form.duration = 60
  form.style = ''
  form.modelId = ''
  form.imageModelId = ''
  form.videoModelId = ''
  form.ttsModelId = ''
  form.voice = ''
  form.avatarId = ''
  form.addSubtitle = true
  form.characterConsistency = true
  plan.value = null
  scriptDraft.value = ''
  planStyle.value = ''
  sceneNote.value = ''
  sceneSeq += 1
  planPollSeq += 1
  sceneGenerating.value = false
  planning.value = false
  planJobId.value = ''
  selectedProduct.value = null
  stopPoll()
  result.value = null
}

onMounted(() => {
  void loadTasks()
  // WS 事件到得比轮询快：完成/失败时立刻去查详情，不再干等 20 秒
  unsubscribeTask = taskStore.onTaskEvent((event) => {
    if (!pollingTaskId.value || event.taskId !== pollingTaskId.value) return
    if (event.type !== 'complete' && event.type !== 'error') return
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null }
    void pollResult(event.taskId)
  })
})
onBeforeUnmount(() => {
  stopPoll()
  unsubscribeTask?.()
  unsubscribeTask = null
  planPollSeq += 1
})
</script>

<template>
  <div class="comic-studio">
    <PageHeader title="漫剧带货" subtitle="选商品，自动策划分镜并生成漫剧">
      <template #actions>
        <el-button @click="reset"><el-icon><Refresh /></el-icon>重置</el-button>
      </template>
    </PageHeader>

    <div class="comic-layout">
      <!-- 左：配置（编号 01），窄栏常驻 -->
      <div class="comic-form">
        <el-card shadow="never" class="panel">
          <template #header>
            <div class="panel-head">
              <span class="panel-index">01</span><h3>生成配置</h3>
              <span class="panel-head-note">先选商品库商品</span>
            </div>
          </template>

          <el-form :model="form" label-position="top" size="small" class="comic-fields">
            <el-form-item label="商品库商品" required class="span-2">
              <div v-if="selectedProduct" class="picked-product">
                <img v-if="productThumb(selectedProduct)" :src="productThumb(selectedProduct)" class="picked-thumb" alt="" />
                <span v-else class="picked-thumb picked-thumb-empty"><el-icon><Goods /></el-icon></span>
                <div class="picked-main">
                  <strong>{{ selectedProduct.name || selectedProduct.title || '未命名商品' }}</strong>
                  <em>
                    <span v-if="selectedProduct.price !== undefined && selectedProduct.price !== null && selectedProduct.price !== ''">¥{{ selectedProduct.price }}</span>
                    <span v-if="selectedProduct.shopName || selectedProduct.shop">{{ selectedProduct.shopName || selectedProduct.shop }}</span>
                    <span v-if="selectedProduct.category">{{ selectedProduct.category }}</span>
                  </em>
                </div>
                <el-button text @click="openProductPicker">更换</el-button>
              </div>
              <el-button v-else @click="openProductPicker">
                <el-icon><Goods /></el-icon>从商品库选择商品
              </el-button>
              <p v-if="selectedProduct" class="field-hint">按商品真实参数生成，无需手填。</p>
            </el-form-item>

            <el-form-item label="场景偏好" class="span-2">
              <el-input
                v-model="form.sceneDesc"
                type="textarea"
                :rows="3"
                placeholder="可选：如「职场女性下班后护肤，闺蜜推荐」"
                @input="sceneNote = ''"
              />
              <div class="scene-tools">
                <p class="field-hint">
                  {{ form.productId ? '留空则按商品品类自动定场景；也可以让 AI 读取商品信息后推荐。' : '先从商品库选择商品，再让 AI 读取商品信息推荐场景。' }}
                </p>
                <el-button
                  size="small"
                  plain
                  :loading="sceneGenerating"
                  :disabled="!form.productId"
                  :title="form.productId ? '读取商品名称、卖点、人群和品类，生成一个可拍场景' : '先从商品库选择商品'"
                  @click="generateScene"
                >
                  <el-icon><MagicStick /></el-icon>{{ sceneButtonText }}
                </el-button>
              </div>
              <p v-if="sceneNote" class="field-hint scene-note">生成依据：{{ sceneNote }}</p>
            </el-form-item>

            <el-form-item label="画面比例" class="span-2">
              <div class="ratio-field">
                <el-radio-group v-model="form.ratio">
                  <el-radio-button v-for="item in VIDEO_RATIO_CHOICES" :key="item.value" :value="item.value">
                    {{ item.label }}
                  </el-radio-button>
                </el-radio-group>
                <p class="field-hint">
                  {{ VIDEO_RATIO_CHOICES.find((r) => r.value === form.ratio)?.size }}
                  · {{ VIDEO_RATIO_CHOICES.find((r) => r.value === form.ratio)?.note }}
                </p>
              </div>
            </el-form-item>
            <el-form-item label="总时长" class="span-2">
              <div class="dur-field">
                <el-input-number v-model="form.duration" :min="5" :max="180" :step="5" controls-position="right" />
                <span class="timecode">秒</span>
                <p class="field-hint">{{ durationHint }}</p>
              </div>
            </el-form-item>
            <el-form-item label="转化风格" class="span-2">
              <ScriptStyleSelect v-model="form.style" placeholder="选择转化风格" style="width:100%" />
            </el-form-item>
            <el-form-item label="分辨率" class="span-2">
              <el-select v-model="form.resolution" placeholder="选择分辨率">
                <el-option v-for="(preset, key) in VIDEO_RESOLUTION_PRESETS" :key="key" :label="preset.label" :value="key" />
              </el-select>
            </el-form-item>

            <el-form-item label="语言模型">
              <ModelSelect v-model="form.modelId" type="llm" placeholder="拆剧本 / 写分镜用" />
            </el-form-item>
            <el-form-item label="图片模型" required>
              <ModelSelect v-model="form.imageModelId" type="image" placeholder="生成漫画面板用" />
            </el-form-item>
            <el-form-item label="视频模型">
              <ModelSelect v-model="form.videoModelId" type="video" placeholder="不选则静态图+FFmpeg" />
            </el-form-item>
            <el-form-item label="配音模型">
              <ModelSelect v-model="form.ttsModelId" type="tts" placeholder="角色台词配音用" />
            </el-form-item>
            <el-form-item label="音色克隆">
              <ModelSelect v-model="form.cloneModelId" type="voice-clone" placeholder="可选：样音自动上传克隆" clearable :show-hint="false" />
            </el-form-item>
            <el-form-item label="字幕">
              <el-switch v-model="form.addSubtitle" />
            </el-form-item>

            <!-- 人物图带「角色参考库」按钮，占半栏会把下拉压成一条缝，这里整行给足宽度 -->
            <el-form-item label="人物图像" class="span-2">
              <AvatarSelect v-model="form.avatarId" placeholder="选择人物图像（可选，用于角色一致性）" />
            </el-form-item>

            <el-form-item label="音色" class="span-2">
              <VoiceSelect v-model="form.voice" :clone-model-id="form.cloneModelId" placeholder="选择音色（可选，可试听）" />
            </el-form-item>

            <el-form-item label="角色一致性" class="span-2">
              <el-switch v-model="form.characterConsistency" active-text="保持角色外观一致" />
            </el-form-item>

            <div class="form-submit span-2">
              <span class="timecode">{{ specText }}</span>
              <div class="submit-actions">
                <el-button
                  :loading="planning"
                  :disabled="!form.productId"
                  :title="planJobId ? `后台策划任务：${planJobId}` : '按商品真实参数生成钩子、卖点与分镜'"
                  @click="generatePlan"
                >
                  {{ planning ? '后台策划中…' : plan ? '重新策划' : '生成策划' }}
                </el-button>
                <el-button type="primary" :loading="submitting" :disabled="!plan" @click="submit">
                  <el-icon><Film /></el-icon>生成漫剧
                </el-button>
              </div>
            </div>
          </el-form>
        </el-card>
      </div>

      <!-- 右：策划（编号 02）→ 结果（03）→ 历史 -->
      <div class="comic-stage">
        <el-card v-loading="planning" shadow="never" class="panel plan-panel">
          <template #header>
            <div class="panel-head">
              <span class="panel-index">02</span><h3>带货策划</h3>
              <span class="panel-head-note">
                {{ plan ? (plan.reusedProfile ? '卖点/痛点取自商品档案' : '本次由模型生成') : '选商品后点「生成策划」' }}
              </span>
            </div>
          </template>

          <div v-if="!plan" class="plan-empty">
            <el-icon><Goods /></el-icon>
            <strong>还没有策划</strong>
            <span>选商品后点「生成策划」</span>
          </div>

          <template v-else>
            <div class="plan-grid">
              <div class="plan-block">
                <h4>开场钩子</h4>
                <ul><li v-for="(h, i) in plan.hooks" :key="i">{{ h }}</li></ul>
              </div>
              <div class="plan-block">
                <h4>商品卖点</h4>
                <ul><li v-for="(s, i) in plan.sellingPoints" :key="i">{{ s }}</li></ul>
              </div>
              <div class="plan-block">
                <h4>买家痛点</h4>
                <ul><li v-for="(p, i) in plan.painPoints" :key="i">{{ p }}</li></ul>
              </div>
            </div>
            <div class="plan-script">
              <div class="plan-script-head">
                <h4>分镜脚本</h4>
                <span>画面和台词都可编辑，按改后的内容出片</span>
              </div>
              <el-input v-model="scriptDraft" type="textarea" :rows="14" />
            </div>
          </template>
        </el-card>

        <el-card shadow="never" class="panel">
          <template #header>
            <div class="panel-head">
              <span class="panel-index">03</span><h3>生成结果</h3>
            </div>
          </template>

          <div class="stage-body" :class="monitorClass">
            <div class="monitor-frame">
              <VideoPlayer v-if="result?.url" :src="result.url" />
              <div v-else class="monitor-idle">
                <el-icon><Film /></el-icon>
                <strong>{{ pollingTaskId ? '正在生成漫剧' : '生成后在此预览' }}</strong>
                <span>{{ pollingTaskId ? '完成后自动取回成片，可先去做别的' : '填好左侧配置，点「生成漫剧」提交' }}</span>
              </div>
            </div>
            <!-- 右侧读数：把这次要跑的参数摊开，免得只有一块黑框 -->
            <div class="stage-readout">
              <div class="readout-row"><span>商品</span><b>{{ productLabel }}</b></div>
              <div class="readout-row"><span>画幅 / 时长</span><b class="timecode">{{ specText }}</b></div>
              <div class="readout-row"><span>语言模型</span><b>{{ llmName }}</b></div>
              <div class="readout-row"><span>图片模型</span><b>{{ imageName }}</b></div>
              <div class="readout-row"><span>视频模型</span><b>{{ videoName }}</b></div>
              <div class="readout-row"><span>配音</span><b>{{ ttsName }}<template v-if="form.voice"> · {{ voiceName }}</template></b></div>
              <div class="readout-row"><span>人物图像</span><b>{{ avatarLabel }}</b></div>
              <div class="readout-row"><span>字幕</span><b>{{ form.addSubtitle ? '开' : '关' }}</b></div>
              <div class="readout-row"><span>角色一致性</span><b>{{ form.characterConsistency ? '保持外观' : '不限制' }}</b></div>
              <div class="readout-actions">
                <el-button v-if="result?.url" size="small" type="primary" @click="downloadGeneratedVideo(result)">
                  <el-icon><Download /></el-icon>下载视频
                </el-button>
                <span v-else class="readout-hint">提交后显示任务与下载入口</span>
              </div>
            </div>
          </div>
        </el-card>

        <el-card shadow="never" class="panel" v-loading="loading">
          <template #header>
            <div class="panel-head">
              <h3>历史任务</h3>
              <el-tag size="small" effect="plain">{{ tasks.length }}</el-tag>
            </div>
          </template>
          <div v-if="tasks.length === 0 && !loading" class="empty-hint">暂无历史任务</div>
          <ul v-else class="task-list">
            <li v-for="t in tasks" :key="t.id" class="task-item">
              <span class="task-title">{{ t.title || t.id.slice(0, 12) }}</span>
              <el-tag size="small" effect="plain" :type="taskStatusType(t.status)">{{ taskStatusLabel(t.status) }}</el-tag>
              <span class="task-meta timecode">{{ (t.createdAt || '').slice(0, 16).replace('T', ' ') }}</span>
            </li>
          </ul>
        </el-card>
      </div>
    </div>

    <!-- 商品库选择：选中后回填商品名称/图片/链接，生成时带 productId -->
    <el-dialog v-model="productPickerVisible" title="从商品库选择商品" width="640px" append-to-body destroy-on-close>
      <div class="fetch-product-row">
        <el-input v-model="productLink" placeholder="粘贴商品链接，抓取后自动入商品库" clearable>
          <template #prefix><el-icon><Link /></el-icon></template>
        </el-input>
        <el-button type="primary" plain :loading="fetchingProduct" @click="fetchProductFromUrl">
          <el-icon><DataAnalysis /></el-icon>抓取链接商品
        </el-button>
      </div>
      <el-input v-model="productPickerKeyword" placeholder="搜索商品标题 / 店铺 / 链接" clearable>
        <template #prefix><el-icon><Search /></el-icon></template>
      </el-input>
      <div v-loading="productPickerLoading" class="product-picker-list">
        <button
          v-for="p in filteredProducts"
          :key="p.id"
          type="button"
          class="product-picker-row"
          @click="pickProduct(p)"
        >
          <img v-if="productThumb(p)" :src="productThumb(p)" class="product-picker-thumb" alt="" />
          <span v-else class="product-picker-thumb product-picker-empty"><el-icon><Goods /></el-icon></span>
          <span class="product-picker-main">
            <strong>{{ p.name || p.title || '未命名商品' }}</strong>
            <em>
              <span v-if="p.price !== undefined && p.price !== null && p.price !== ''">¥{{ p.price }}</span>
              <span v-if="p.shopName || p.shop">{{ p.shopName || p.shop }}</span>
              <span v-if="p.platform">{{ p.platform }}</span>
            </em>
          </span>
          <span class="product-picker-pick">选用</span>
        </button>
        <p v-if="!productPickerLoading && !filteredProducts.length" class="empty-hint">商品库还没有商品，先去「商品库」导入</p>
      </div>
    </el-dialog>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.comic-studio { max-width: 1320px; margin: 0 auto; }

/* 配置栏 + 结果区：左窄右宽，结果区贴顶 */
.comic-layout {
  display: grid;
  grid-template-columns: minmax(340px, 400px) minmax(0, 1fr);
  gap: $spacing-md;
  align-items: start;
}

.comic-form { position: sticky; top: $spacing-md; }
.comic-stage { display: flex; flex-direction: column; gap: $spacing-md; min-width: 0; }

/* 表单：两列网格，标签在上，长字段跨两列 */
.comic-fields :deep(.el-form-item) { margin-bottom: $spacing-md; }
.comic-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 0 $spacing-md; align-items: start; }
.span-2 { grid-column: 1 / -1; }
.comic-fields :deep(.el-select),
.comic-fields :deep(.el-input-number) { width: 100%; }
.comic-fields :deep(.el-radio-group) { flex-wrap: wrap; }
/* 时长 = 数字 + 单位 + 一行切段说明；说明另起一行，不和输入框抢宽度 */
.dur-field { display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  .field-hint { flex-basis: 100%; } }
/* 比例：三个档位一行放不下时自动换行，下面跟一行像素/平台说明 */
.ratio-field { width: 100%;
  .field-hint { margin-top: 6px; }
  :deep(.el-radio-group) { flex-wrap: wrap; row-gap: 6px; } }

.form-submit {
  display: flex; align-items: center; justify-content: space-between; gap: $spacing-sm;
  padding-top: $spacing-md; border-top: 1px solid $border-color; flex-wrap: wrap;
  .el-button { flex-shrink: 0; }
}

/* 结果监视器 + 右侧读数：竖屏固定一列宽，横屏改成上下（全宽画框） */
.stage-body { display: grid; grid-template-columns: 248px minmax(0, 1fr); gap: $spacing-lg; align-items: start; }
.stage-body.r-landscape { grid-template-columns: minmax(0, 1fr); }
.monitor-frame {
  position: relative; width: 100%; overflow: hidden; aspect-ratio: 9 / 16;
  border: 1px solid $border-color; border-radius: $radius-md; background: #000;

  :deep(.video-player-container) { height: 100%; aspect-ratio: auto; border-radius: 0; }
}
.stage-body.r-landscape .monitor-frame { aspect-ratio: 16 / 9; max-width: 520px; }
.stage-body.r-square .monitor-frame { aspect-ratio: 1 / 1; }
.monitor-idle {
  position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 6px; color: $text-disabled; text-align: center; padding: $spacing-lg;
  .el-icon { font-size: 28px; opacity: 0.6; }
  strong { font-size: $font-size-sm; font-weight: 500; color: $text-secondary; }
  span { font-size: $font-size-xs; }
}
.stage-readout { display: flex; flex-direction: column; min-width: 0; }
.readout-row { display: flex; align-items: baseline; justify-content: space-between; gap: $spacing-md;
  padding: 8px 0; border-bottom: 1px solid $border-color;
  span { font-size: $font-size-xs; color: $text-secondary; white-space: nowrap; }
  b { font-size: $font-size-sm; font-weight: 500; color: $text-primary;
    text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } }
.readout-actions { margin-top: $spacing-md; }
.readout-hint { font-size: $font-size-xs; color: $text-disabled; }

.empty-hint { padding: $spacing-lg; text-align: center; color: $text-disabled; font-size: $font-size-sm; }
.task-list { list-style: none; margin: 0; padding: 0; max-height: 260px; overflow-y: auto; }
.task-item { display: flex; align-items: center; gap: $spacing-sm; padding: $spacing-sm 0; border-bottom: 1px solid $border-color;
  &:last-child { border-bottom: none; } }
.task-title { flex: 1; min-width: 0; font-size: $font-size-sm; color: $text-primary;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-meta { color: $text-disabled; }

@media (max-width: 1100px) {
  .comic-layout { grid-template-columns: 1fr; }
  .comic-form { position: static; }
  .stage-body { grid-template-columns: 1fr; }
  .readout-row b { text-align: left; }
}

/* 已选商品：缩略图 + 名称/价格/店铺，只读展示，不提供手填 */
.picked-product {
  display: flex; align-items: center; gap: $spacing-sm; width: 100%;
  padding: 8px; border: 1px solid $border-color; border-radius: $radius-md;
  background: var(--el-fill-color-lighter);
}
.picked-thumb { width: 44px; height: 44px; flex: 0 0 auto; border-radius: 6px; object-fit: cover; background: var(--el-fill-color-light); }
.picked-thumb-empty { display: inline-flex; align-items: center; justify-content: center; color: $text-disabled; }
.picked-main {
  flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px;
  strong { font-size: $font-size-sm; font-weight: 500; color: $text-primary; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  em { font-style: normal; font-size: $font-size-xs; color: $text-disabled; display: flex; gap: $spacing-sm; overflow: hidden; white-space: nowrap; }
}

.submit-actions { display: flex; align-items: center; gap: $spacing-sm; flex-shrink: 0; margin-left: auto; }

/* 策划卡：钩子 / 卖点 / 痛点 三列 + 可编辑分镜 */
.plan-empty {
  display: flex; flex-direction: column; align-items: center; gap: 6px;
  padding: $spacing-xl $spacing-lg; text-align: center; color: $text-disabled;
  .el-icon { font-size: 28px; opacity: 0.6; }
  strong { font-size: $font-size-sm; font-weight: 500; color: $text-secondary; }
  span { font-size: $font-size-xs; max-width: 460px; line-height: 1.6; }
}
.plan-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: $spacing-md; }
.plan-block {
  border: 1px solid $border-color; border-radius: $radius-md; padding: $spacing-sm $spacing-md;
  h4 { margin: 0 0 6px; font-size: $font-size-xs; font-weight: 500; color: $text-secondary; }
  ul { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 4px; }
  li { font-size: $font-size-sm; color: $text-primary; line-height: 1.5; }
}
.plan-script { margin-top: $spacing-md; }
.plan-script-head {
  display: flex; align-items: baseline; gap: $spacing-sm; margin-bottom: 6px;
  h4 { margin: 0; font-size: $font-size-xs; font-weight: 500; color: $text-secondary; }
  span { font-size: $font-size-xs; color: $text-disabled; }
}
@media (max-width: 900px) { .plan-grid { grid-template-columns: 1fr; } }

/* 商品库选择：输入框 + 按钮同一行，选中后给出关联提示 */
.product-field { display: flex; gap: $spacing-sm; width: 100%; align-items: center; }
.product-field .el-input { flex: 1 1 auto; }
.voice-field { width: 100%; }
/* 提示原来用 text-disabled（几乎看不见）且行高偏紧，两行挤在一起；
   改成次级文字色 + 1.5 行高，长句读起来不压抑。 */
.field-hint { margin: 6px 0 0; font-size: $font-size-xs; color: $text-secondary; line-height: 1.5; }
.scene-tools {
  display: flex; align-items: flex-start; justify-content: space-between; gap: $spacing-sm;
  margin-top: 6px;
  .field-hint { flex: 1 1 auto; margin: 0; }
  .el-button { flex: 0 0 auto; }
}
.scene-note { color: var(--el-color-primary); }
@media (max-width: 560px) {
  .scene-tools { flex-direction: column; align-items: stretch; }
  .scene-tools .el-button { width: 100%; }
}

.fetch-product-row { display: flex; gap: $spacing-sm; margin-bottom: $spacing-md; }
.product-picker-list { margin-top: $spacing-md; max-height: 420px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
.product-picker-row {
  display: flex; align-items: center; gap: $spacing-sm; width: 100%; padding: 8px;
  border: 1px solid $border-color; border-radius: 8px; background: transparent; cursor: pointer; text-align: left;
  &:hover { border-color: var(--el-color-primary-light-5); background: var(--el-color-primary-light-9); }
}
.product-picker-thumb { width: 44px; height: 44px; flex: 0 0 auto; border-radius: 6px; object-fit: cover; background: var(--el-fill-color-light); }
.product-picker-empty { display: inline-flex; align-items: center; justify-content: center; color: $text-disabled; }
.product-picker-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px;
  strong { font-size: $font-size-sm; font-weight: 500; color: $text-primary; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  em { font-style: normal; font-size: $font-size-xs; color: $text-disabled; display: flex; gap: $spacing-sm; overflow: hidden; white-space: nowrap; } }
.product-picker-pick { flex: 0 0 auto; font-size: $font-size-xs; color: var(--el-color-primary); }
</style>
