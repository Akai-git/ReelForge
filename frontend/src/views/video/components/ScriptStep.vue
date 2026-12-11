<script setup lang="ts">
import { computed } from 'vue'
import { Search, Delete, Refresh, VideoPlay, Check, DataAnalysis, Connection, Link, InfoFilled, Goods, Film } from '@element-plus/icons-vue'
import EditableTags from '@/components/common/EditableTags.vue'
import ModelSelect from '@/components/common/ModelSelect.vue'
import AvatarSelect from '@/components/common/AvatarSelect.vue'
import VoiceSelect from '@/components/common/VoiceSelect.vue'
import ScriptStyleSelect from '@/components/common/ScriptStyleSelect.vue'
import { VIDEO_RESOLUTION_PRESETS, videoSizeOfRatio, VIDEO_RATIO_CHOICES } from '@/utils/videoSpec'
import { SCRIPT_STAGES, scriptMethodSteps, scriptStageWindow } from '@/utils/scriptMethod'
import { durationCapabilityText, type DurationCapability } from '@/utils/modelPresets'
import { PRODUCT_CATEGORIES, categoryProfileOf } from '@/utils/categories'
import type { VideoCreateTask, VideoCreateInput, VideoScript } from '@/types'

const productCategory = defineModel<string>('productCategory', { default: '' })
const categoryHint = computed(() => categoryProfileOf(productCategory.value).hint)

const props = defineProps<{
  linkForm: { productUrl: string; platform: NonNullable<VideoCreateInput['platform']> }
  isAnalyzing: boolean
  /** 正在按链接抓取商品资料（不核验，仅提取页面信息） */
  fetchingProduct: boolean
  /** 已经引用的参考拆解标题；空 = 尚未引用 */
  referenceTitle: string
  analysisResult: any
  productForm: { name: string; price: string; spec: string; shop: string; audienceAge: string }
  scriptForm: {
    title: string
    hooks: string[]
    script: string
    sellingPoints: string[]
    targetAudience: string[]
    painPoints: string[]
    scenes: NonNullable<VideoScript['scenes']>
  }
  structure: { hook: string; pain: string; selling: string; trust: string; cta: string }
  scriptParams: { style: string; duration: number; ratio: string; resolution: string }
  specConfirmed: boolean
  /** 商品资料是否已确认：未确认不展示脚本面板，也不允许生成 */
  profileConfirmed: boolean
  /** 出片要用的形象与音色：全部手动选，规格卡里就要定下来 */
  avatarMaterials: Array<{ id: string; name: string; url?: string; preview?: string }>
  avatarMaterialId: string
  voiceId: string
  /** 第二步上传的本地文件也算已选（规格卡在第一步，选完回来不能还说没选） */
  avatarFileSelected: boolean
  voiceFileSelected: boolean
  /** 模型就绪情况：缺视频/配音模型时不能确认规格，提前说清楚 */
  modelReadiness: { llm: boolean; video: boolean; tts: boolean }
  /** 所选视频模型的单次生成时长能力：出片时长会参考它，避免填模型不支持的秒数 */
  videoDurationCap?: DurationCapability
  /** 本页显式选择的模型：同类多平台时必须手选，不能静默用默认 */
  llmModelId: string
  videoModelId: string
  /** TTS 配音模型：脚本台词逐句合成配音，字幕按真实语音时长对齐 */
  ttsModelId: string
  /** 音色克隆模型：选 Kokoro 样音后自动上传克隆 */
  cloneModelId: string
  hookCandidates: { hooks: string[]; types: string[]; visuals: string[]; captions: string[] } | null
  generatingHooks: boolean
  scriptLoading: boolean
  bannedReport: any
  checkingBanned: boolean
  evalResult: any
  evaluating: boolean
  compareResult: any[]
  comparing: boolean
  currentTask: VideoCreateTask | null
  statusType: (status: string) => 'success' | 'danger' | 'warning' | 'info'
  statusLabel: (status: string) => string
  evalScoreClass: (score: number) => string
  evalProgressColor: (score: number) => string
}>()

const emit = defineEmits<{
  analyze: []
  confirmSpec: []
  editSpec: []
  confirmProfile: []
  'update:avatarMaterialId': [value: string]
  'update:voiceId': [value: string]
  'update:llmModelId': [value: string]
  'update:videoModelId': [value: string]
  'update:ttsModelId': [value: string]
  'update:cloneModelId': [value: string]
  /** 打开商品库选择器（把商品链接填进来） */
  pickProduct: []
  /** 按链接抓取商品资料（不核验，仅提取页面信息回填） */
  fetchProduct: []
  /** 打开公共参考拆解选择器（复刻页分析结果） */
  openReferencePicker: []
  toggleProfileImage: [index: number]
  regenerate: []
  regenerateProfile: []
  generateHooks: []
  pickHook: [hook: string]
  checkBanned: []
  evaluate: []
  compare: []
  addScene: []
  clearHooks: []
  next: []
  openLocalGen: []
  openLocalGenBatch: []
  openComicGen: []
}>()

/** 链接来源提示：说清「只读真实数据」，用户才知道为什么 1688 未登录会被拦住 */
/** 规格摘要：分辨率是独立选择项，宽高由画幅×档位算出，不再写死 1080×1920 */
const specText = computed(() => {
  const size = videoSizeOfRatio(props.scriptParams.ratio, props.scriptParams.resolution)
  return `${props.scriptParams.duration} 秒 · ${props.scriptParams.resolution} · ${props.scriptParams.ratio} · ${size.width}×${size.height}`
})

/** 所选视频模型的时长能力提示：出片时会按模型能力收敛，避免填了不支持的秒数 */
const videoDurationCapText = computed(() => durationCapabilityText(props.videoDurationCap))

/** 五段口播 + 时间窗，按生成顺序展示；text 从结构表单实时同步 */
const stageRows = computed(() => {
  const values: Record<string, string> = {
    hook: props.structure.hook,
    pain: props.structure.pain,
    selling: props.structure.selling,
    trust: props.structure.trust,
    cta: props.structure.cta,
  }
  return SCRIPT_STAGES.map((stage, i) => ({
    ...stage,
    time: scriptStageWindow(props.scriptParams.duration, i),
    text: values[stage.key] || '（待补充）',
  }))
})

/** 分镜折叠展示：把时长累加成时间码，避免一堆无标题的密集段落 */
const sceneRows = computed(() => {
  let cursor = 0
  return props.scriptForm.scenes.map((scene, i) => {
    const start = cursor
    const duration = Math.max(1, Number(scene.duration) || 5)
    cursor += duration
    return {
      ...scene,
      index: i + 1,
      time: `${start}–${cursor}s`,
      role: SCRIPT_STAGES[Math.min(i, SCRIPT_STAGES.length - 1)].label,
    }
  })
})

const methodSteps = computed(() => scriptMethodSteps(props.scriptParams.duration))

/**
 * 出片配置全部手动选择：人物图、音色、语言/视频/配音模型缺一不可。
 * 「全自动」开关已下线——它只是把这些选项藏起来，用户还是得回来选一遍，
 * 反而多一次点击和一次「忘了选就出不了片」的失败。现在全部摊在规格卡里，
 * 缺什么直接列出来，确认规格时一并校验，避免出了脚本才发现没法出片。
 */
const missingConfig = computed(() => {
  const miss: string[] = []
  if (!props.avatarMaterialId && !props.avatarFileSelected) miss.push('人物图片')
  if (!props.voiceId && !props.voiceFileSelected) miss.push('音色')
  if (!props.modelReadiness.llm) miss.push('语言模型（未配置）')
  else if (!props.llmModelId) miss.push('语言模型（未选择）')
  if (!props.modelReadiness.video) miss.push('视频模型（未配置）')
  else if (!props.videoModelId) miss.push('视频模型（未选择）')
  if (!props.modelReadiness.tts) miss.push('配音模型（未配置）')
  else if (!props.ttsModelId) miss.push('配音模型（未选择）')
  return miss
})

/**
 * 确认规格的门槛只卡语言模型：这一步要做的是「识别商品 + 写脚本」，只要有文本模型就能跑。
 * 视频/配音模型与人物、音色是出片时才需要的，缺它们不该拦住先把脚本做出来——
 * 所以它们只进 missingConfig 的提示，真正拦截放在出片那一步。
 */
const specReady = computed(() => props.modelReadiness.llm && !!props.llmModelId)
/** 缺的是模型还是素材：缺模型给「去设置」入口，缺素材给上传入口，不让用户猜 */
const configMissingModels = computed(() => missingConfig.value.some((m) => m.includes('模型')))

/** 商品资料：图片列表来自后端核验（reachable/suitable/kind/reason） */
const profileImages = computed<Array<Record<string, any>>>(() => {
  const list = props.analysisResult?.images
  return Array.isArray(list) ? list.filter((img: any) => img && img.url) : []
})
const usableImageCount = computed(() => profileImages.value.filter((img) => img.reachable !== false && img.suitable !== false).length)
/** 兼容旧任务：没有 images 字段时，不显示图片区 */
const showImagePlan = computed(() => profileImages.value.length > 0)
</script>

<template>
  <!-- 启动卡：规格与商品链接是同一件事（定规格 → 粘链接），合成一张，少一层卡片头 -->
  <el-card shadow="never" class="panel launch-card" :class="{ confirmed: specConfirmed }">
    <template #header>
      <div class="panel-head">
        <span class="panel-index">01.1</span><h3>创作规格与商品链接</h3>
        <el-tag v-if="specConfirmed" type="success" size="small" effect="plain">已确认</el-tag>
        <el-tag v-else type="warning" size="small" effect="plain">待确认</el-tag>
        <el-tooltip v-if="!specConfirmed" :disabled="specReady" content="先选好语言模型：识别商品和写脚本都靠它" placement="bottom-end">
          <span>
            <el-button type="primary" size="small" :disabled="!specReady" @click="emit('confirmSpec')">确认规格</el-button>
          </span>
        </el-tooltip>
        <el-button v-else size="small" text type="primary" @click="emit('editSpec')">修改规格</el-button>
      </div>
    </template>
    <div class="spec-fields">
      <label class="param-field"><span>成片时长</span>
        <el-input-number :model-value="scriptParams.duration" :min="15" :max="60" :step="5" size="small" controls-position="right"
          @update:model-value="(v: number | undefined) => { scriptParams.duration = v || 30; emit('editSpec') }" />
        <em>秒</em>
        <span v-if="videoDurationCapText" class="duration-cap-hint" :title="videoDurationCapText">
          {{ videoDurationCapText }}
        </span>
      </label>
      <label class="param-field"><span>画面尺寸</span>
        <el-select :model-value="scriptParams.ratio" size="small" class="spec-ratio"
          @update:model-value="(v: string) => { scriptParams.ratio = v; emit('editSpec') }">
          <el-option v-for="item in VIDEO_RATIO_CHOICES" :key="item.value" :label="item.label" :value="item.value">
            <span>{{ item.label }}</span>
            <span class="ratio-option-note">{{ item.note }} · {{ item.size }}</span>
          </el-option>
        </el-select>
      </label>
      <label class="param-field"><span>分辨率</span>
        <el-select :model-value="scriptParams.resolution" size="small" class="spec-resolution"
          @update:model-value="(v: string) => { scriptParams.resolution = v; emit('editSpec') }">
          <el-option v-for="(preset, key) in VIDEO_RESOLUTION_PRESETS" :key="key" :label="preset.label" :value="key" />
        </el-select>
      </label>
      <label class="param-field"><span>转化风格</span>
        <ScriptStyleSelect v-model="scriptParams.style" size="small" placeholder="可选" class="param-select" />
      </label>
    </div>

    <!-- 出片配置：人物图 / 音色 / 三个模型全部手动指定，不再有「全自动」开关 -->
    <div class="launch-config">
      <div class="config-field config-avatar">
        <span class="config-label">人物图片<em>*</em></span>
        <AvatarSelect
          :model-value="avatarMaterialId"
          placeholder="选择人物图片"
          @update:model-value="(v: string) => emit('update:avatarMaterialId', v)"
        />
        <router-link v-if="!avatarMaterials.length" class="config-link" to="/character-reference?view=character">去上传人物图</router-link>
      </div>
      <div class="config-field">
        <span class="config-label">音色<em>*</em></span>
        <VoiceSelect
          :model-value="voiceId"
          :clone-model-id="cloneModelId"
          placeholder="选择音色（可试听）"
          @update:model-value="(v: string) => emit('update:voiceId', v)"
        />
        <router-link class="config-link" to="/voice-library">音色库与试听</router-link>
      </div>
      <div class="config-field">
        <span class="config-label">音色克隆（可选）</span>
        <ModelSelect
          :model-value="cloneModelId"
          type="voice-clone"
          placeholder="选 Kokoro 样音后自动上传克隆"
          clearable
          :show-hint="false"
          @update:model-value="(v: string) => emit('update:cloneModelId', v)"
        />
      </div>
      <div class="config-field">
        <span class="config-label">语言模型<em>*</em></span>
        <ModelSelect
          :model-value="llmModelId"
          type="llm"
          placeholder="识别商品、写脚本用"
          @update:model-value="(v: string) => emit('update:llmModelId', v)"
        />
      </div>
      <div class="config-field">
        <span class="config-label">视频模型<em>*</em></span>
        <ModelSelect
          :model-value="videoModelId"
          type="video"
          placeholder="出片用，决定画质与时长上限"
          @update:model-value="(v: string) => emit('update:videoModelId', v)"
        />
      </div>
      <div class="config-field">
        <span class="config-label">配音模型<em>*</em></span>
        <ModelSelect
          :model-value="ttsModelId"
          type="tts"
          placeholder="逐句配音，字幕按真实语音对齐"
          @update:model-value="(v: string) => emit('update:ttsModelId', v)"
        />
      </div>
    </div>

    <div class="config-status">
      <el-tag v-if="missingConfig.length" size="small" type="warning" effect="plain">
        还差 {{ missingConfig.join('、') }}
      </el-tag>
      <el-tag v-else size="small" type="success" effect="plain">出片配置齐全</el-tag>
      <router-link v-if="configMissingModels" class="config-link" to="/settings">去配置模型</router-link>
    </div>

    <!-- 商品链接：选商品/抓链接/引用拆解不依赖规格，只有「分析并核验」需要规格 -->
    <div class="launch-source">
      <div class="source-row">
        <el-input
          v-model="linkForm.productUrl"
          size="large"
          placeholder="粘贴商品详情页链接，例如 https://detail.1688.com/offer/xxxx.html"
          clearable
          @keyup.enter="emit('analyze')"
        >
          <template #prefix><el-icon><Link /></el-icon></template>
        </el-input>
        <el-button size="large" :disabled="isAnalyzing" @click="emit('pickProduct')">
          <el-icon><Goods /></el-icon>从商品库选择
        </el-button>
        <el-button
          size="large"
          plain
          :loading="fetchingProduct"
          :disabled="isAnalyzing"
          @click="emit('fetchProduct')"
        >
          <el-icon><DataAnalysis /></el-icon>抓取链接商品
        </el-button>
        <el-button
          size="large"
          plain
          :disabled="isAnalyzing"
          @click="emit('openReferencePicker')"
        >
          <el-icon><Connection /></el-icon>{{ referenceTitle ? `已引用：${referenceTitle}` : '引用参考拆解' }}
        </el-button>
        <el-button type="primary" size="large" :loading="isAnalyzing" :disabled="isAnalyzing || !specConfirmed" @click="emit('analyze')">
          <el-icon><Search /></el-icon>{{ analysisResult ? '重新核验商品' : '分析并核验商品' }}
        </el-button>
      </div>
      <div class="link-hint">
        <el-icon><InfoFilled /></el-icon>
        <span>支持 1688 / 淘宝天猫 / 京东 / 抖音精选联盟 / 快手快分销</span>
      </div>
      <div class="alt-entry-row">
        <span class="alt-entry-label">没有商品链接？也可以直接：</span>
        <el-button size="small" plain @click="emit('openLocalGen')">
          <el-icon><VideoPlay /></el-icon>本地生成视频
        </el-button>
        <el-button size="small" plain @click="emit('openLocalGenBatch')">
          <el-icon><VideoPlay /></el-icon>批量本地生成
        </el-button>
        <el-button size="small" plain @click="emit('openComicGen')">
          <el-icon><Film /></el-icon>漫剧生成
        </el-button>
      </div>
    </div>

    <!-- 本次要用的模型已在规格卡里手选，这里只留出片读数 -->
    <div class="launch-foot">
      <span>本次出片：<b class="timecode">{{ specText }}</b></span>
      <span v-if="currentTask" class="launch-task">
        <el-tag :type="statusType(currentTask.status)" size="small" effect="plain">{{ statusLabel(currentTask.status) }}</el-tag>
        <span class="meta-text">{{ currentTask.script?.title || '未命名任务' }}</span>
      </span>
      <span v-else class="meta-text launch-quiet">可先选商品或引用参考，再确认规格</span>
    </div>
  </el-card>

  <div v-if="!analysisResult" class="empty-workbench">
    <el-icon><VideoPlay /></el-icon>
    <h3>{{ specConfirmed ? '粘贴链接，核验商品真实资料' : '先确认创作规格' }}</h3>
    <p>{{ specConfirmed ? '粘贴链接，核验商品资料后生成脚本。' : '确认规格后即可识别商品并生成脚本。' }}</p>
  </div>

  <template v-else>
    <el-card shadow="hover" class="panel">
      <template #header>
        <div class="panel-head">
          <span class="panel-index">01.2</span><h3>商品资料确认</h3>
          <el-tag v-if="analysisResult.verified" type="success" size="small" effect="dark">真实数据已核验</el-tag>
          <el-tag v-else type="warning" size="small" effect="plain">待补全</el-tag>
          <el-tag v-if="analysisResult.dataSourceLabel" size="small" effect="plain">来源：{{ analysisResult.dataSourceLabel }}</el-tag>
          <el-button size="small" text type="primary" :loading="isAnalyzing" :disabled="isAnalyzing || !specConfirmed" @click="emit('regenerateProfile')">
            <el-icon><Refresh /></el-icon>重新识别
          </el-button>
        </div>
      </template>
      <p class="panel-hint">核对商品资料与可用图片，确认后生成脚本；字段可改。</p>
      <el-alert v-if="analysisResult.warning" class="source-warning" type="warning" :closable="false" show-icon :title="analysisResult.warning" />
      <div class="product-basics">
        <label>商品名称<el-input v-model="productForm.name" size="small" placeholder="商品名称" /></label>
        <label class="category-field">
          一级分类
          <el-select v-model="productCategory" size="small" placeholder="选择一级分类（决定创作方式）" clearable>
            <el-option v-for="c in PRODUCT_CATEGORIES" :key="c.value" :label="c.label" :value="c.label" />
          </el-select>
          <small class="category-hint">{{ categoryHint }}</small>
        </label>
        <div class="basics-row">
          <label>价格<el-input v-model="productForm.price" size="small" placeholder="如 99" /></label>
          <label>规格<el-input v-model="productForm.spec" size="small" placeholder="如 500ml / 6件套" /></label>
        </div>
        <div class="basics-row">
          <label>店铺<el-input v-model="productForm.shop" size="small" placeholder="店铺/工厂名" /></label>
          <label>人群年龄<el-input v-model="productForm.audienceAge" size="small" placeholder="如 25-40 岁女性" /></label>
        </div>
      </div>

      <!-- 图片核验：哪些图适合入片，由模型看图判定 + 可达性检查，用户可再勾选 -->
      <div v-if="showImagePlan" class="profile-images">
        <div class="profile-images-head">
          <strong>商品图</strong>
          <span>推荐 {{ usableImageCount }}/{{ profileImages.length }} 张，勾选后用于分镜与封面</span>
        </div>
        <div class="profile-image-grid">
          <div
            v-for="(img, i) in profileImages"
            :key="img.url"
            class="profile-image"
            :class="{ excluded: img.reachable === false, picked: img.reachable !== false && img.suitable !== false }"
          >
            <img loading="lazy" :src="img.url" :alt="img.kind || '商品图'" />
            <el-checkbox
              class="pi-check"
              :model-value="img.reachable !== false && img.suitable !== false"
              :disabled="img.reachable === false"
              @update:model-value="() => emit('toggleProfileImage', i)"
            />
            <div class="pi-meta">
              <el-tag size="small" :type="img.reachable === false ? 'info' : img.suitable === false ? 'warning' : 'success'" effect="plain">{{ img.kind || '商品图' }}</el-tag>
              <span class="pi-reason" :title="img.reason">{{ img.reason }}</span>
            </div>
          </div>
        </div>
      </div>

      <div class="edit-grid">
        <EditableTags v-model="scriptForm.hooks" label="核心勾子" tone="primary" />
        <EditableTags v-model="scriptForm.sellingPoints" label="商品卖点" tone="success" />
        <EditableTags v-model="scriptForm.targetAudience" label="适用人群" tone="info" />
        <EditableTags v-model="scriptForm.painPoints" label="人群痛点" tone="warning" />
      </div>

      <div class="profile-actions">
        <span>只用以上资料，不编造价格 / 销量 / 认证。</span>
        <el-button type="primary" :loading="scriptLoading" :disabled="isAnalyzing" @click="emit('confirmProfile')">
          <el-icon><Check /></el-icon>{{ profileConfirmed ? '重新生成脚本' : '确认资料并生成脚本' }}
        </el-button>
      </div>
    </el-card>

    <el-card v-if="!profileConfirmed" shadow="hover" class="panel profile-waiting">
      <el-icon><DataAnalysis /></el-icon>
      <p>资料确认后生成脚本</p>
    </el-card>

    <el-card v-if="profileConfirmed" shadow="hover" class="panel">
      <template #header>
        <div class="panel-head">
          <span class="panel-index">01.3</span><h3>带货结构脚本</h3>
          <el-button size="small" text type="primary" :loading="scriptLoading" :disabled="scriptLoading" @click="emit('regenerate')">
            <el-icon><Refresh /></el-icon>重新生成
          </el-button>
        </div>
      </template>
      <p class="panel-hint">按成片顺序排列，可直接修改。</p>
      <div class="spec-summary">本次出片：<b class="timecode">{{ specText }}</b></div>
      <el-collapse class="method-collapse">
        <el-collapse-item name="method">
          <template #title><span class="collapse-title">生成步骤（电商短视频带货 Skill）</span></template>
          <ol class="method-list"><li v-for="(step, i) in methodSteps" :key="i">{{ step }}</li></ol>
        </el-collapse-item>
      </el-collapse>
      <div class="structure-timeline">
        <div v-for="stage in stageRows" :key="stage.key" class="timeline-item" :class="stage.key">
          <div class="timeline-rail">
            <span class="timeline-time">{{ stage.time }}</span>
            <span class="timeline-dot" />
          </div>
          <div class="timeline-body">
            <div class="timeline-head">
              <strong>{{ stage.label }}</strong>
              <span class="timeline-role">{{ stage.role }}</span>
            </div>
            <p class="timeline-hint">{{ stage.hint }}</p>
            <el-input v-model="structure[stage.key]" type="textarea" :rows="2" resize="none" :placeholder="stage.hint" />
          </div>
        </div>
      </div>
      <div v-if="hookCandidates" class="hook-ab">
        <div class="hook-ab-head">
          <span>钩子 A/B 候选（{{ hookCandidates.hooks.length }} 版）</span>
          <el-button size="small" text @click="emit('clearHooks')">收起</el-button>
        </div>
        <div class="hook-ab-list">
          <button
            v-for="(hook, i) in hookCandidates.hooks"
            :key="i"
            class="hook-ab-item"
            :class="{ picked: structure.hook === hook }"
            @click="emit('pickHook', hook)"
          >
            <span class="hook-ab-type">{{ hookCandidates.types[i] || '其他' }}</span>
            <span class="hook-ab-text">
              <b>{{ hook }}</b>
              <small v-if="hookCandidates.visuals[i]">画面：{{ hookCandidates.visuals[i] }}</small>
              <small v-if="hookCandidates.captions[i]">花字：{{ hookCandidates.captions[i] }}</small>
            </span>
          </button>
        </div>
      </div>

      <div class="script-actions">
        <el-button size="small" :loading="generatingHooks" @click="emit('generateHooks')">
          <el-icon><Refresh /></el-icon>钩子 A/B
        </el-button>
        <el-button size="small" :loading="checkingBanned" @click="emit('checkBanned')">
          <el-icon><Check /></el-icon>违禁词检测
        </el-button>
        <el-button size="small" type="primary" :loading="evaluating" @click="emit('evaluate')">
          <el-icon><DataAnalysis /></el-icon>质量评估
        </el-button>
        <el-button size="small" :loading="comparing" @click="emit('compare')">
          <el-icon><Connection /></el-icon>多模型对比
        </el-button>
      </div>
      <div v-if="bannedReport" class="banned-report" :class="{ dirty: !bannedReport.clean }">
        <template v-if="bannedReport.clean && !bannedReport.aiReview?.issues?.length">
          <span class="banned-ok">未发现违禁词</span>
        </template>
        <template v-else>
          <div v-for="(hit, i) in bannedReport.hits" :key="i" class="banned-hit">
            <el-tag size="small" type="danger" effect="plain">{{ hit.word }}</el-tag>
            <span class="banned-label">{{ hit.label }}</span>
            <span class="banned-suggest">{{ hit.suggestion }}</span>
          </div>
          <div v-if="bannedReport.aiReview?.issues?.length" class="ai-review">
            <div class="ai-review-head">
              <el-tag size="small" effect="plain" :type="bannedReport.aiReview.risk === 'high' ? 'danger' : 'warning'">AI 复核 · {{ bannedReport.aiReview.risk === 'high' ? '高风险' : bannedReport.aiReview.risk === 'medium' ? '中风险' : '低风险' }}</el-tag>
            </div>
            <div v-for="(issue, i) in bannedReport.aiReview.issues" :key="i" class="ai-review-item">
              <span class="ai-phrase">{{ issue.phrase }}</span>
              <span class="ai-reason">{{ issue.reason }}</span>
              <span class="ai-suggest">建议：{{ issue.suggestion }}</span>
            </div>
          </div>
        </template>
      </div>

      <!-- 脚本质量评估结果 -->
      <div v-if="evalResult" class="eval-report">
        <div class="eval-overall">
          <span class="eval-score" :class="evalScoreClass(evalResult.overall)">{{ evalResult.overall }}</span>
          <span class="eval-label">综合评分 · {{ evalResult.model }}</span>
        </div>
        <div class="eval-dims">
          <div v-for="s in evalResult.scores" :key="s.dimension" class="eval-dim">
            <span class="dim-label">{{ s.label }}</span>
            <el-progress :percentage="s.score" :stroke-width="6" :color="evalProgressColor(s.score)" :show-text="false" />
            <span class="dim-score">{{ s.score }}</span>
            <span class="dim-comment">{{ s.comment }}</span>
          </div>
        </div>
        <div v-if="evalResult.suggestions.length" class="eval-suggestions">
          <div v-for="(sug, i) in evalResult.suggestions" :key="i" class="eval-sug">{{ sug }}</div>
        </div>
      </div>

      <!-- 多模型对比结果 -->
      <div v-if="compareResult.length" class="compare-report">
        <div v-for="(r, i) in compareResult" :key="i" class="compare-item">
          <span class="compare-model">{{ r.model }}</span>
          <span class="compare-score" :class="evalScoreClass(r.overall)">{{ r.overall }}</span>
          <span class="compare-dims">
            {{ r.scores.map((s: any) => `${s.label}:${s.score}`).join(' · ') }}
          </span>
        </div>
      </div>

      <el-collapse class="detail-collapse">
        <el-collapse-item name="script">
          <template #title><span class="collapse-title">完整口播稿（{{ scriptForm.script.length }} 字）</span></template>
          <p class="script-total">{{ scriptForm.script || '尚未生成脚本' }}</p>
        </el-collapse-item>
        <el-collapse-item name="scenes">
          <template #title>
            <span class="collapse-title">分镜场景（{{ sceneRows.length }} 镜，可编辑）</span>
            <el-button size="small" @click.stop="emit('addScene')">+ 添加场景</el-button>
          </template>
          <div v-if="!sceneRows.length" class="scene-empty">还没有分镜，可点右上角添加</div>
          <div v-for="scene in sceneRows" :key="scene.id" class="scene-item">
            <div class="scene-head">
              <strong>镜 {{ scene.index }}</strong>
              <span class="scene-time">{{ scene.time }}</span>
              <span class="scene-role">{{ scene.role }}</span>
              <el-input-number v-model="scriptForm.scenes[scene.index - 1].duration" :min="1" :max="60" size="small" controls-position="right" />
              <el-button size="small" type="danger" text @click="scriptForm.scenes.splice(scene.index - 1, 1)"><el-icon><Delete /></el-icon></el-button>
            </div>
            <el-input v-model="scriptForm.scenes[scene.index - 1].narration" placeholder="这一镜的台词（≤2 句）" size="small" />
            <el-input v-model="scriptForm.scenes[scene.index - 1].visualPrompt" placeholder="画面/证明：演示、细节或对比，一镜一信息" size="small" class="mt-sm" />
          </div>
        </el-collapse-item>
      </el-collapse>

      <div class="step-footer">
        <span class="step-footer-hint">脚本确认后进入素材选择</span>
        <el-button type="primary" @click="emit('next')">下一步：素材选择<el-icon><Connection /></el-icon></el-button>
      </div>
    </el-card>
  </template>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.panel-hint { margin: 0 0 $spacing-md; font-size: $font-size-xs; color: $text-secondary; line-height: 1.6; }

/* 启动卡：规格段 + 链接段，中间一条发丝线 */
.launch-card {
  &.confirmed { border-color: rgba(var(--app-success-rgb), 0.45); }
}
.launch-source { margin-top: $spacing-md; padding-top: $spacing-md; border-top: 1px solid $border-color; }
/* 没有商品链接时的替代入口：本地生成/批量/漫剧，不能再只声明事件却没有按钮 */
.alt-entry-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: $spacing-sm;
  margin-top: $spacing-md;
  padding-top: $spacing-md;
  border-top: 1px dashed $border-color;
  .alt-entry-label { font-size: $font-size-xs; color: $text-secondary; }
}
.source-row { display: flex; align-items: center; gap: $spacing-sm;
  .el-input { flex: 1; min-width: 220px; }
  .el-button { flex-shrink: 0; } }
/* 出片配置：标签在上、控件在下，三列网格（人物图 / 音色 / 克隆模型 / 三个模型） */
.launch-config {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: $spacing-md $spacing-lg;
  margin-top: $spacing-md;
  padding-top: $spacing-md;
  border-top: 1px solid $border-color;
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
/* 人物图带「角色参考库」按钮：AvatarSelect 内部会在窄容器里把按钮换行，这里不设最小宽度，
   避免 3 列网格在窄屏被撑破 */
.config-link {
  font-size: $font-size-xs; color: $primary-light; text-decoration: none;
  &:hover { text-decoration: underline; }
}
.config-status {
  display: flex; align-items: center; gap: $spacing-sm; flex-wrap: wrap;
  margin-top: $spacing-sm;
}

.launch-foot { display: flex; align-items: center; gap: $spacing-md; flex-wrap: wrap;  margin-top: $spacing-md; padding-top: $spacing-sm; border-top: 1px solid $border-color;
  > span:first-child { font-size: $font-size-xs; color: $text-secondary;
    b { color: $text-primary; font-weight: $font-weight-medium; } } }
.launch-task { display: inline-flex; align-items: center; gap: $spacing-xs; min-width: 0; }
.launch-quiet { margin-left: auto; }

.source-warning { margin-top: $spacing-sm; }
:deep(.source-warning .el-alert__title) { line-height: 1.6; font-size: $font-size-xs; }

.meta-text { font-size: $font-size-xs; color: $text-secondary; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 320px; }
.link-hint { display: flex; align-items: flex-start; gap: 6px; margin-top: 6px;
  font-size: 10px; line-height: 1.6; color: $text-disabled;
  .el-icon { margin-top: 1px; flex-shrink: 0; } }
.empty-workbench {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  min-height: 300px; border: 1px dashed $border-strong; border-radius: $radius-lg; background: $bg-card;
  color: $text-disabled; text-align: center;
  > .el-icon { font-size: 56px; margin-bottom: $spacing-md; color: $primary-color; opacity: 0.6; }
  h3 { margin: 0 0 $spacing-xs; color: $text-primary; font-size: $font-size-lg; }
  p { margin: 0; font-size: $font-size-sm; }
}

.product-basics { display: flex; flex-direction: column; gap: $spacing-sm; margin-bottom: $spacing-md;
  label { display: flex; flex-direction: column; gap: 4px; font-size: $font-size-xs; color: $text-secondary; } }
.category-field { max-width: 360px; }
.category-hint { font-size: 10px; line-height: 1.5; color: $text-disabled; font-weight: 400; }
.edit-grid { display: flex; flex-direction: column; gap: $spacing-sm; }

/* 规格字段：一行四列，标签在上、控件在下（比标签挤在控件左侧更好扫） */
.spec-fields {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: $spacing-md $spacing-lg;
  align-items: start;
}
.spec-ratio, .spec-resolution, .param-select { width: 100%; }
.param-field { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center;
  gap: 4px 6px; min-width: 0;
  font-size: $font-size-xs; color: $text-secondary;
  /* 标签独占一行，控件与单位同一行：单位不会再掉到下一行 */
  > span { grid-column: 1 / -1; color: $text-secondary; font-weight: 400; white-space: nowrap; }
  em { font-style: normal; }
  .el-input-number, .el-select { width: 100%; }
  .duration-cap-hint { grid-column: 1 / -1; white-space: normal; font-size: 10px; line-height: 1.4; color: $warning-color; }
}

/* 画幅下拉里的补充说明：白天平台 + 像素，右对齐成第二列 */
.ratio-option-note { margin-left: $spacing-md; font-size: $font-size-xs; color: $text-disabled; }

/* 商品资料确认：图片核验 + 可编辑档案 */
.basics-row { display: flex; gap: $spacing-sm; > label { flex: 1; } }
.profile-images { margin: $spacing-sm 0 $spacing-md; padding-top: $spacing-sm; border-top: 1px dashed $border-color; }
.profile-images-head { display: flex; align-items: baseline; gap: $spacing-sm; flex-wrap: wrap; margin-bottom: $spacing-sm;
  strong { font-size: $font-size-sm; } span { font-size: $font-size-xs; color: $text-secondary; } }
.profile-image-grid { display: flex; flex-wrap: wrap; gap: $spacing-sm; }
.profile-image { position: relative; width: 116px; border: 1px solid $border-color; border-radius: $radius-sm; overflow: hidden;
  background: $bg-color; opacity: 0.65;
  &.picked { opacity: 1; border-color: rgba(var(--app-success-rgb), 0.5); }
  &.excluded { opacity: 0.4; border-style: dashed; }
  img { display: block; width: 100%; height: 96px; object-fit: cover; } }
.pi-check { position: absolute; top: 4px; left: 4px; padding: 0 4px; border-radius: $radius-sm; background: rgba(0, 0, 0, 0.45); }
.pi-meta { display: flex; flex-direction: column; gap: 2px; padding: 4px 6px; }
.pi-reason { font-size: 10px; color: $text-secondary; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.profile-actions { display: flex; align-items: center; justify-content: space-between; gap: $spacing-sm; flex-wrap: wrap;
  margin-top: $spacing-md; padding-top: $spacing-md; border-top: 1px solid $border-color;
  span { font-size: $font-size-xs; color: $text-secondary; } }
.profile-waiting { text-align: center; color: $text-disabled; padding: $spacing-xl 0;
  > .el-icon { font-size: 32px; color: $primary-color; opacity: 0.6; }
  p { margin: $spacing-sm 0 4px; color: $text-primary; font-size: $font-size-sm; }
  small { font-size: $font-size-xs; } }

/* 五段时间轴：比整段纯文本更直观，且每段仍可编辑 */
.spec-summary { margin-bottom: $spacing-sm; font-size: $font-size-xs; color: $text-secondary;
  b { color: $text-primary; font-weight: 500; } }
.method-collapse, .detail-collapse { margin-bottom: $spacing-md; }
.collapse-title { display: inline-flex; align-items: center; gap: $spacing-sm; font-size: $font-size-xs; color: $text-secondary; }
.method-list { margin: 0; padding-left: 20px; font-size: $font-size-xs; line-height: 1.9; color: $text-secondary; }
.structure-timeline { display: flex; flex-direction: column; }
.timeline-item { display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: $spacing-sm; }
.timeline-rail { display: flex; flex-direction: column; align-items: center; gap: 4px; }
.timeline-time { font-size: 10px; color: $text-secondary; white-space: nowrap; }
.timeline-dot { width: 8px; height: 8px; border-radius: 50%; background: $primary-color; flex-shrink: 0; }
.timeline-item:not(:last-child) .timeline-rail { position: relative; }
.timeline-item:not(:last-child) .timeline-rail::after {
  content: ''; position: absolute; top: 26px; bottom: -8px; width: 1px; background: $border-color;
}
.timeline-body { padding-bottom: $spacing-md; min-width: 0; }
.timeline-head { display: flex; align-items: center; gap: $spacing-sm; margin-bottom: 2px; font-size: $font-size-sm; }
.timeline-role { font-size: 10px; padding: 1px 6px; border-radius: $radius-full; background: rgba(var(--app-primary-rgb), 0.12); color: $primary-light; }
.timeline-hint { margin: 0 0 6px; font-size: 10px; color: $text-disabled; line-height: 1.5; }
.timeline-item.pain .timeline-dot { background: $warning-color; }
.timeline-item.selling .timeline-dot { background: $success-color; }
.timeline-item.trust .timeline-dot { background: $info-color; }
.timeline-item.cta .timeline-dot { background: $accent-color; }

.script-total { margin: 0; font-size: $font-size-sm; line-height: 1.9; color: $text-primary; white-space: pre-wrap; }
.scene-empty { padding: $spacing-md; font-size: $font-size-xs; color: $text-disabled; text-align: center; }
.scene-item { padding: $spacing-sm; margin-bottom: $spacing-sm; border: 1px solid $border-color; border-radius: $radius-md; background: $bg-color; }
.scene-head { display: flex; align-items: center; gap: $spacing-sm; margin-bottom: $spacing-xs; font-size: $font-size-xs; }
.scene-time { font-family: monospace; color: $text-secondary; }
.scene-role { padding: 1px 6px; border-radius: $radius-full; background: rgba(var(--app-primary-rgb), 0.12); color: $primary-light; }
.scene-head .el-input-number { margin-left: auto; width: 110px; }

.script-actions {
  display: flex;
  gap: $spacing-sm;
  margin-top: $spacing-md;
}

.hook-ab {
  margin-top: $spacing-md;
  padding: $spacing-sm $spacing-md;
  border: 1px solid rgba(var(--app-primary-rgb), 0.3);
  border-radius: $radius-md;
  background: rgba(var(--app-primary-rgb), 0.05);
}
.hook-ab-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: $font-size-xs;
  color: $text-secondary;
  margin-bottom: $spacing-xs;
}
.hook-ab-list { display: flex; flex-direction: column; gap: 4px; }
.hook-ab-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border: 1px solid $border-color;
  border-radius: $radius-sm;
  background: $bg-card;
  cursor: pointer;
  text-align: left;
  transition: all $transition-fast;
  &:hover { border-color: $primary-color; }
  &.picked { border-color: $primary-color; background: rgba(var(--app-primary-rgb), 0.08); }
}
.hook-ab-type {
  flex-shrink: 0;
  font-size: 10px;
  padding: 1px 6px;
  border-radius: $radius-full;
  background: rgba(var(--app-primary-rgb), 0.14);
  color: $primary-light;
}
.hook-ab-text { display: flex; flex-direction: column; gap: 2px; font-size: $font-size-xs; color: $text-primary;
  small { font-size: 10px; color: $text-secondary; line-height: 1.5; } }

.banned-report {
  margin-top: $spacing-sm;
  padding: $spacing-sm $spacing-md;
  border-radius: $radius-md;
  font-size: $font-size-xs;
  border: 1px solid rgba(var(--app-success-rgb), 0.3);
  background: rgba(var(--app-success-rgb), 0.05);
  &.dirty {
    border-color: rgba(var(--app-danger-rgb), 0.3);
    background: rgba(var(--app-danger-rgb), 0.05);
  }
}
.banned-ok { color: $success-color; }
.banned-hit {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 0;
  flex-wrap: wrap;
}
.banned-label { color: $danger-color; }
.banned-suggest { color: $text-secondary; }
.ai-review { margin-top: $spacing-sm; padding-top: $spacing-sm; border-top: 1px dashed $border-color; }
.ai-review-head { margin-bottom: 4px; }
.ai-review-item { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; padding: 3px 0; }
.ai-phrase { color: $danger-color; font-weight: 600; }
.ai-reason { color: $text-primary; }
.ai-suggest { color: $text-secondary; }

/* 脚本质量评估 */
.eval-report {
  margin-top: $spacing-sm;
  padding: $spacing-md;
  border-radius: $radius-md;
  border: 1px solid rgba(var(--app-primary-rgb), 0.2);
  background: rgba(var(--app-primary-rgb), 0.03);
}
.eval-overall {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  margin-bottom: $spacing-sm;
}
.eval-score {
  font-size: $font-size-xl;
  font-weight: 600;
  &.excellent { color: $success-color; }
  &.good { color: $primary-color; }
  &.fair { color: $warning-color; }
  &.poor { color: $danger-color; }
}
.eval-label { font-size: $font-size-xs; color: $text-secondary; }
.eval-dims { display: flex; flex-direction: column; gap: 6px; }
.eval-dim {
  display: grid;
  grid-template-columns: 80px 1fr 32px;
  gap: 8px;
  align-items: center;
  font-size: $font-size-xs;
}
.dim-label { color: $text-secondary; }
.dim-score { text-align: right; font-weight: 600; }
.dim-comment { grid-column: 1 / -1; color: $text-disabled; font-size: $font-size-xs; padding-left: 88px; }
.eval-suggestions { margin-top: $spacing-sm; }
.eval-sug {
  font-size: $font-size-xs;
  color: $text-secondary;
  padding: 2px 0;
}

/* 多模型对比 */
.compare-report {
  margin-top: $spacing-sm;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.compare-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px $spacing-sm;
  border-radius: $radius-sm;
  background: rgba(var(--app-bg-rgb), 0.5);
  font-size: $font-size-xs;
}
.compare-model { font-weight: 600; min-width: 100px; }
.compare-score {
  font-weight: 600;
  &.excellent { color: $success-color; }
  &.good { color: $primary-color; }
  &.fair { color: $warning-color; }
  &.poor { color: $danger-color; }
}
.compare-dims { color: $text-secondary; flex: 1; }

.step-footer { display: flex; align-items: center; justify-content: space-between; gap: $spacing-sm;
  margin-top: $spacing-md; padding-top: $spacing-md; border-top: 1px solid $border-color; }
.step-footer-hint { font-size: $font-size-xs; color: $text-secondary; }
.step-footer .el-button { flex-shrink: 0; }

@media (max-width: 1200px) {
  .spec-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .launch-config { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .source-row { flex-wrap: wrap; }
}
</style>
