<script setup lang="ts">
/**
 * 公共参考拆解选择器。
 *
 * 现在支持在创作页直接选视频并自动分析：
 * - 爆款视频：点一条就下载原片 → ASR → LLM 拆解；
 * - 本地视频：选完自动上传分析；
 * - 视频链接：粘贴后分析并下载原片；
 * - 已拆解：仍可复用历史结果。
 *
 * 不再要求用户先跳去「视频复刻」；分析完成后直接回填创作页。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import {
  Collection, Delete, Film, Link, Loading, Search, TrendCharts, UploadFilled, VideoPlay,
} from '@element-plus/icons-vue'
import { useReferenceStore } from '@/stores/reference'
import { growthApi, videoApi } from '@/utils/api'
import { isSafeHttpUrl } from '@/utils/helpers'
import { detectVideoPlatform } from '@/utils/productUrl'
import { buildReferenceAnalysis, trendAnalysisSource } from '@/utils/referenceAnalysis'
import type { ReferenceAnalysis, TrendItem } from '@/types'

const props = defineProps<{
  modelValue: boolean
  /** 可选：只展示某条爆款关联的拆解 */
  trendId?: string
  /** 从爆款「借鉴创作」带过来的链接，打开后自动分析 */
  initialUrl?: string
  initialTitle?: string
  initialTrendId?: string
  autoStart?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  select: [record: ReferenceAnalysis]
}>()

const store = useReferenceStore()
const keyword = ref('')
const activeTab = ref<'pick' | 'saved'>('pick')
const sourceMode = ref<'trend' | 'upload' | 'link'>('trend')

const trends = ref<TrendItem[]>([])
const trendsLoading = ref(false)
const trendsLoaded = ref(false)
const trendKeyword = ref('')
const selectedTrendId = ref('')
const linkUrl = ref('')
const linkTitle = ref('')
const autoStarted = ref(false)
const analyzing = ref(false)
const analyzingLabel = ref('')
const analyzeError = ref('')

const records = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  return store.sorted.filter((item) => {
    if (props.trendId && item.trendId !== props.trendId) return false
    if (!q) return true
    return `${item.title} ${item.sourceUrl} ${item.transcript} ${item.hooks.join(' ')}`
      .toLowerCase()
      .includes(q)
  })
})

const filteredTrends = computed(() => {
  const q = trendKeyword.value.trim().toLowerCase()
  if (!q) return trends.value
  return trends.value.filter((item) =>
    `${item.title} ${item.author} ${(item.tags || []).join(' ')} ${item.platform}`.toLowerCase().includes(q),
  )
})

watch(() => props.modelValue, (open) => {
  if (!open) return
  analyzeError.value = ''
  activeTab.value = 'pick'
  keyword.value = ''
  trendKeyword.value = ''
  linkUrl.value = ''
  if (props.initialUrl && props.autoStart) {
    sourceMode.value = 'link'
    linkUrl.value = props.initialUrl
    linkTitle.value = props.initialTitle || '链接参考视频'
    if (!autoStarted.value) {
      autoStarted.value = true
      void nextTick(() => analyzeLink())
    }
    return
  }
  sourceMode.value = 'trend'
  linkTitle.value = ''
  void loadTrends()
})

watch(activeTab, (tab) => {
  if (tab === 'pick' && sourceMode.value === 'trend') void loadTrends()
})

watch(sourceMode, (mode) => {
  if (mode === 'trend' && props.modelValue) void loadTrends()
})

/** 爆款库一次拉全，页面内搜索才不会只搜当前 20 条 */
async function loadTrends() {
  if (trendsLoaded.value || trendsLoading.value) return
  trendsLoading.value = true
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
    trends.value = all
    trendsLoaded.value = true
  } catch {
    // 爆款库为空或接口暂时不可用时，仍可走本地上传/链接
    trends.value = []
  } finally {
    trendsLoading.value = false
  }
}

function platformForApi(url: string, fallback = ''): string {
  const detected = detectVideoPlatform(url)
  return detected !== 'other' ? detected : fallback
}

function close() {
  emit('update:modelValue', false)
}

function pick(record: ReferenceAnalysis) {
  emit('select', record)
  close()
  ElMessage.success(`已引用：${record.title}`)
}

function remove(record: ReferenceAnalysis) {
  store.remove(record.id)
  ElMessage.success('已移除这条参考拆解')
}

function sourceLabel(record: ReferenceAnalysis): string {
  if (record.origin === 'trend') return '爆款下载'
  if (record.origin === 'upload') return '本地上传'
  return '链接解析'
}

function platformLabel(platform: string): string {
  const map: Record<string, string> = { douyin: '抖音', kuaishou: '快手', xiaohongshu: '小红书', xhs: '小红书', bilibili: 'B站' }
  return map[platform] || platform || '视频'
}

async function runAnalysis(meta: {
  title: string
  sourceUrl: string
  origin: ReferenceAnalysis['origin']
  platform?: string
  trendId?: string
}, analyze: () => Promise<any>) {
  if (analyzing.value) return
  analyzing.value = true
  analyzeError.value = ''
  analyzingLabel.value = meta.origin === 'upload' ? '正在上传并分析本地视频…' : '正在下载原片并分析…'
  try {
    const res = await analyze()
    const record = buildReferenceAnalysis(res, {
      title: meta.title,
      sourceUrl: meta.sourceUrl,
      origin: meta.origin,
      platform: meta.platform || platformForApi(meta.sourceUrl),
      trendId: meta.trendId,
    })
    if (!record) {
      analyzeError.value = res?.warning || '没有提取到钩子 / 卖点 / 分镜，这条视频暂时不能作为参考拆解'
      ElMessage.warning(analyzeError.value)
      return
    }
    // 同一爆款 / 同一链接重复分析时覆盖旧记录，避免「已拆解」里堆重复项
    const existing = store.analyses.find((item) =>
      (record.trendId && item.trendId === record.trendId) ||
      (record.sourceUrl && item.sourceUrl === record.sourceUrl),
    )
    const saved = store.save(existing ? { ...record, id: existing.id, createdAt: existing.createdAt } : record)
    ElMessage.success(`分析完成，已引用：${saved.title}`)
    emit('select', saved)
    close()
  } catch (error: any) {
    analyzeError.value = error?.response?.data?.message || error?.message || '视频分析失败，请稍后重试'
    ElMessage.error(analyzeError.value)
  } finally {
    analyzing.value = false
    analyzingLabel.value = ''
    selectedTrendId.value = ''
  }
}

function analyzeTrend(trend: TrendItem) {
  if (analyzing.value) return
  const meta = trendAnalysisSource(trend)
  if (!meta.sourceUrl) {
    ElMessage.warning('这条爆款没有原视频链接，无法自动分析')
    return
  }
  if (!isSafeHttpUrl(meta.sourceUrl)) {
    ElMessage.warning('原视频链接不安全，仅支持 http(s) 公网地址')
    return
  }
  selectedTrendId.value = trend.id
  void runAnalysis(
    {
      title: meta.title,
      sourceUrl: meta.sourceUrl,
      origin: 'trend',
      platform: platformForApi(meta.sourceUrl, meta.platform),
      trendId: meta.trendId,
    },
    () => videoApi.analyzeTrendVideo({
      url: meta.sourceUrl,
      platform: platformForApi(meta.sourceUrl, meta.platform),
    }),
  )
}

function onLocalPicked(file: any) {
  const raw: File | undefined = file?.raw
  if (!raw || analyzing.value) return
  if (raw.size > 500 * 1024 * 1024) {
    ElMessage.warning('视频不能超过 500MB')
    return
  }
  const title = raw.name.replace(/\.[^.]+$/, '') || '本地上传参考视频'
  void runAnalysis(
    { title, sourceUrl: `local:${raw.name}`, origin: 'upload' },
    () => videoApi.analyzeVideo(raw),
  )
}

function analyzeLink() {
  const url = linkUrl.value.trim()
  if (!url) return ElMessage.warning('请先粘贴视频链接')
  if (!isSafeHttpUrl(url)) return ElMessage.warning('链接协议或地址不安全，仅支持公网 http(s) 链接')
  const isInitialLink = Boolean(props.initialUrl && url === props.initialUrl)
  void runAnalysis(
    {
      title: isInitialLink && linkTitle.value ? linkTitle.value : '链接参考视频',
      sourceUrl: url,
      origin: 'link',
      platform: platformForApi(url),
      trendId: isInitialLink ? (props.initialTrendId || undefined) : undefined,
    },
    () => videoApi.analyzeTrendVideo({ url, platform: platformForApi(url) }),
  )
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    title="参考拆解"
    width="720px"
    top="8vh"
    class="reference-picker-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="picker-intro">
      <span>直接选视频做拆解：爆款视频自动下载分析，本地视频自动上传分析，链接粘贴后分析；也可以用以前的拆解结果。</span>
      <el-tag v-if="analyzing" type="warning" effect="plain">
        <el-icon class="is-loading"><Loading /></el-icon>{{ analyzingLabel }}
      </el-tag>
    </div>

    <el-tabs v-model="activeTab" class="picker-tabs">
      <el-tab-pane label="选择视频分析" name="pick">
        <div class="source-switch">
          <el-radio-group v-model="sourceMode" :disabled="analyzing">
            <el-radio-button value="trend"><el-icon><TrendCharts /></el-icon>爆款视频</el-radio-button>
            <el-radio-button value="upload"><el-icon><UploadFilled /></el-icon>本地视频</el-radio-button>
            <el-radio-button value="link"><el-icon><Link /></el-icon>视频链接</el-radio-button>
          </el-radio-group>
        </div>

        <el-alert v-if="analyzeError" class="analysis-error" type="error" :closable="false" show-icon :title="analyzeError" />

        <div v-if="sourceMode === 'trend'" class="source-panel">
          <el-input v-model="trendKeyword" clearable placeholder="搜索爆款标题、作者或标签" class="source-search">
            <template #prefix><el-icon><Search /></el-icon></template>
          </el-input>
          <div v-if="trendsLoading" class="source-empty">
            <el-icon class="is-loading"><Loading /></el-icon>爆款库加载中…
          </div>
          <div v-else-if="!filteredTrends.length" class="source-empty">
            <span class="empty-state-icon"><el-icon><Film /></el-icon></span>
            <strong>没有可用的爆款视频</strong>
            <p>先到「爆款视频」采集，或切到「本地视频 / 视频链接」直接分析。</p>
          </div>
          <div v-else class="trend-list">
            <button
              v-for="t in filteredTrends"
              :key="t.id"
              class="trend-item"
              type="button"
              :disabled="analyzing || !t.sourceUrl"
              @click="analyzeTrend(t)"
            >
              <img v-if="t.cover" :src="t.cover" alt="" class="trend-cover" />
              <span v-else class="trend-cover trend-cover-empty"><el-icon><VideoPlay /></el-icon></span>
              <span class="trend-main">
                <strong>{{ t.title || '未命名爆款' }}</strong>
                <small>{{ platformLabel(t.platform) }} · {{ t.author || '未知作者' }}<template v-if="!t.sourceUrl"> · 缺少原视频链接</template></small>
              </span>
              <span class="trend-action">
                <template v-if="analyzing && selectedTrendId === t.id">
                  <el-icon class="is-loading"><Loading /></el-icon>分析中…
                </template>
                <template v-else-if="t.sourceUrl">分析并引用</template>
                <template v-else>不可分析</template>
              </span>
            </button>
          </div>
        </div>

        <div v-else-if="sourceMode === 'upload'" class="source-panel">
          <el-upload
            drag
            :auto-upload="false"
            :show-file-list="false"
            accept="video/*"
            :disabled="analyzing"
            :on-change="(file: any) => onLocalPicked(file)"
          >
            <el-icon class="upload-icon"><UploadFilled /></el-icon>
            <div class="el-upload__text">把视频拖到这里，或 <em>选择本地视频</em></div>
            <template #tip>
              <div class="el-upload__tip">支持 MP4 / MOV / WebM，最大 500MB。</div>
            </template>
          </el-upload>
        </div>

        <div v-else class="source-panel">
          <div class="link-row">
            <el-input v-model="linkUrl" placeholder="粘贴抖音 / 快手 / 小红书视频链接" @keyup.enter="analyzeLink">
              <template #prefix><el-icon><Link /></el-icon></template>
            </el-input>
            <el-button type="primary" :loading="analyzing" :disabled="analyzing" @click="analyzeLink">
              分析并引用
            </el-button>
          </div>
          <p class="source-tip">会下载、转写并拆解；失败时检查采集账号登录。</p>
        </div>

        <div v-if="analyzing" class="analysis-progress">
          <el-icon class="is-loading"><Loading /></el-icon>
          <span>{{ analyzingLabel }}，完成后会自动带入创作表单。</span>
        </div>
      </el-tab-pane>

      <el-tab-pane :label="`已拆解（${records.length}）`" name="saved">
        <el-input v-model="keyword" clearable placeholder="搜索标题、链接、台词或钩子" class="picker-search">
          <template #prefix><el-icon><Search /></el-icon></template>
        </el-input>

        <div v-if="!records.length" class="picker-empty">
          <span class="empty-state-icon"><el-icon><Collection /></el-icon></span>
          <strong>还没有已保存的参考拆解</strong>
          <p>切到「选择视频分析」，选一条视频分析完成后会自动保存到这里。</p>
        </div>

        <div v-else class="picker-list">
          <article v-for="record in records" :key="record.id" class="picker-item">
            <div class="picker-item-main">
              <div class="picker-item-head">
                <strong>{{ record.title || '未命名参考拆解' }}</strong>
                <el-tag size="small" effect="plain">{{ sourceLabel(record) }}</el-tag>
              </div>
              <p v-if="record.transcript" class="picker-transcript">{{ record.transcript.slice(0, 140) }}{{ record.transcript.length > 140 ? '…' : '' }}</p>
              <p v-else-if="record.script" class="picker-transcript">{{ record.script.slice(0, 140) }}{{ record.script.length > 140 ? '…' : '' }}</p>
              <div class="picker-meta">
                <span>{{ record.hooks.length }} 个钩子</span>
                <span>{{ record.sellingPoints.length }} 条卖点</span>
                <span>{{ record.scenes.length }} 个分镜</span>
                <span>{{ new Date(record.createdAt).toLocaleString('zh-CN') }}</span>
              </div>
              <a v-if="record.sourceUrl && isSafeHttpUrl(record.sourceUrl)" class="picker-source" :href="record.sourceUrl" target="_blank" rel="noreferrer">
                <el-icon><Link /></el-icon>原视频链接
              </a>
            </div>
            <div class="picker-item-actions">
              <el-button type="primary" size="small" @click="pick(record)">引用</el-button>
              <el-button text size="small" @click="remove(record)">
                <el-icon><Delete /></el-icon>移除
              </el-button>
            </div>
          </article>
        </div>
      </el-tab-pane>
    </el-tabs>
  </el-dialog>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.picker-intro {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
  padding: 10px 12px;
  border: 1px solid $border-color;
  border-radius: 8px;
  background: rgba(var(--app-primary-rgb), 0.04);
  font-size: 12px;
  line-height: 1.6;
  color: $text-secondary;
}

.reference-picker-dialog :deep(.el-dialog__body) { max-height: 72vh; overflow-y: auto; }
.picker-tabs :deep(.el-tabs__content) { overflow: visible; }
.source-switch { margin-bottom: 12px; }
.source-switch :deep(.el-radio-button__inner) {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.source-switch :deep(.el-radio-button__inner .el-icon) {
  width: 14px;
  height: 14px;
  flex: 0 0 14px;
  font-size: 14px;
}
.source-switch :deep(.el-radio-button__inner .el-icon svg) {
  width: 14px;
  height: 14px;
}
.source-search, .picker-search { margin-bottom: 12px; }
.source-panel { min-height: 180px; }
.source-empty {
  display: grid;
  justify-items: center;
  gap: 8px;
  padding: 24px 20px;
  text-align: center;
  color: $text-secondary;

  > .el-icon { font-size: 28px; color: $primary-color; }
  strong { color: $text-primary; font-size: 14px; }
  p { margin: 0; font-size: 12px; line-height: 1.7; }
}
.empty-state-icon {
  display: inline-grid;
  place-items: center;
  width: 48px;
  height: 48px;
  border: 1px solid rgba(var(--app-primary-rgb), 0.2);
  border-radius: 50%;
  background: rgba(var(--app-primary-rgb), 0.08);
  color: $primary-color;

  .el-icon { font-size: 24px; }
}
.trend-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 320px;
  overflow-y: auto;
}
.trend-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px;
  border: 1px solid $border-color;
  border-radius: 8px;
  background: $bg-card;
  color: inherit;
  text-align: left;
  cursor: pointer;
  &:hover:not(:disabled) { border-color: rgba(var(--app-primary-rgb), 0.4); }
  &:disabled { cursor: not-allowed; opacity: 0.58; }
}
.trend-cover {
  width: 52px;
  height: 68px;
  flex: 0 0 auto;
  object-fit: cover;
  border-radius: 6px;
  background: $bg-elevated;
}
.trend-cover-empty {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: $text-disabled;
  .el-icon { font-size: 22px; }
}
.trend-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
  strong { font-size: 13px; color: $text-primary; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  small { font-size: 11px; color: $text-disabled; }
}
.trend-action {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: $primary-color;
}
.link-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.source-tip {
  margin: 10px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: $text-secondary;
}
.upload-icon { font-size: 34px; color: $primary-color; }
.analysis-error { margin-bottom: 10px; }
.analysis-progress {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  padding: 9px 11px;
  border-radius: 7px;
  background: rgba(var(--app-primary-rgb), 0.08);
  color: $text-secondary;
  font-size: 12px;
}

.picker-empty {
  display: grid;
  justify-items: center;
  gap: 8px;
  padding: 36px 20px;
  text-align: center;
  color: $text-secondary;

  > .el-icon { font-size: 28px; color: $primary-color; }
  strong { color: $text-primary; font-size: 14px; }
  p { max-width: 480px; margin: 0; font-size: 12px; line-height: 1.7; }
}

.picker-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 360px;
  overflow-y: auto;
}

.picker-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 12px;
  border: 1px solid $border-color;
  border-radius: 8px;
  background: $bg-card;
  transition: border-color $transition-fast;

  &:hover { border-color: rgba(var(--app-primary-rgb), 0.35); }
}

.picker-item-main { min-width: 0; flex: 1; }
.picker-item-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; color: $text-primary; }
}
.picker-transcript { margin: 6px 0 0; font-size: 12px; line-height: 1.6; color: $text-secondary; }
.picker-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 8px;
  font-size: 11px;
  color: $text-disabled;
  flex-wrap: wrap;
}
.picker-source {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 6px;
  font-size: 11px;
  color: $primary-color;
  text-decoration: none;
}
.picker-item-actions { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; flex-shrink: 0; }

@media (max-width: 640px) {
  .picker-intro { align-items: flex-start; flex-direction: column; }
  .link-row { align-items: stretch; flex-direction: column; }
  .picker-item { flex-direction: column; }
  .picker-item-actions { flex-direction: row; }
}
</style>
