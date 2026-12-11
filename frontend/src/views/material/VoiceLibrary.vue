<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Upload, Delete, Search, Mic, Headset, Star, VideoPlay, VideoPause } from '@element-plus/icons-vue'
import { useAppStore } from '@/stores'
import { formatFileSize, formatDate } from '@/utils/helpers'
import { removeMedia, mediaUrl } from '@/utils/localMedia'
import { addVoiceToLibrary, inspectVoiceInfo, isVoiceFile, VOICE_ACCEPT, VOICE_FORMAT_HINT, VOICE_MAX_BYTES, VOICE_SPEC_HINT } from '@/utils/voiceLibrary'
import { kokoroVoices, type KokoroVoice } from '@/data/kokoroVoices'
import type { Material } from '@/types'
import PageHeader from '@/components/common/PageHeader.vue'

const appStore = useAppStore()

const voiceTypes: Material['type'][] = ['voice', 'music']
type TabValue = Material['type'] | 'all' | 'kokoro'
const activeType = ref<TabValue>('all')
const keyword = ref('')
const showUpload = ref(false)
const uploadFile = ref<File | null>(null)
/** 选中文件的时长（秒），0 表示还没读到；用于在弹窗里展示并做超时提示 */
const uploadDuration = ref(0)
/** 正在解码读时长：期间禁用保存，避免用户以为没选上文件 */
const probingVoice = ref(false)
const uploadForm = ref({ name: '', type: 'voice' as Material['type'], tags: '' })
const playingId = ref('')
const audioRef = ref<HTMLAudioElement | null>(null)

// Kokoro 预设音色筛选状态
const kokoroKeyword = ref('')
const kokoroLang = ref<'all' | string>('all')
const kokoroGender = ref<'all' | string>('all')
const kokoroPlayingId = ref('')

const typeTabs: Array<{ label: string; value: TabValue; icon: any }> = [
  { label: '全部', value: 'all', icon: Headset },
  { label: '音色', value: 'voice', icon: Mic },
  { label: '背景音乐', value: 'music', icon: Headset },
  { label: 'Kokoro 预设', value: 'kokoro', icon: Mic },
]

const kokoroLangs = computed(() => {
  const set = new Set(kokoroVoices.map((v) => v.langLabel))
  return ['all', ...Array.from(set)]
})
const kokoroGenders = computed(() => {
  const set = new Set(kokoroVoices.map((v) => v.gender))
  return ['all', ...Array.from(set)]
})

const filteredKokoro = computed(() =>
  kokoroVoices.filter((v) => {
    const matchKeyword = !kokoroKeyword.value || v.name.toLowerCase().includes(kokoroKeyword.value.toLowerCase()) || v.id.toLowerCase().includes(kokoroKeyword.value.toLowerCase())
    const matchLang = kokoroLang.value === 'all' || v.langLabel === kokoroLang.value
    const matchGender = kokoroGender.value === 'all' || v.gender === kokoroGender.value
    return matchKeyword && matchLang && matchGender
  }),
)

const filtered = computed(() =>
  appStore.materials.filter((m) => {
    if (!voiceTypes.includes(m.type)) return false
    const matchType = activeType.value === 'all' || m.type === activeType.value
    const matchKeyword = !keyword.value || m.name.toLowerCase().includes(keyword.value.toLowerCase())
    return matchType && matchKeyword
  }),
)

/* ============ 分页：Kokoro 123 条 / 上传音频都可能很长，一页 12 张卡 ============ */
const PAGE_SIZE = 12
const kokoroPage = ref(1)
const uploadPage = ref(1)
const kokoroPageCount = computed(() => Math.max(1, Math.ceil(filteredKokoro.value.length / PAGE_SIZE)))
const uploadPageCount = computed(() => Math.max(1, Math.ceil(filtered.value.length / PAGE_SIZE)))
const pagedKokoro = computed(() => filteredKokoro.value.slice((kokoroPage.value - 1) * PAGE_SIZE, kokoroPage.value * PAGE_SIZE))
const pagedUploads = computed(() => filtered.value.slice((uploadPage.value - 1) * PAGE_SIZE, uploadPage.value * PAGE_SIZE))

// 搜索 / 筛 / 换页签后页码必须回到 1，否则会停在一个空页上
watch([kokoroKeyword, kokoroLang, kokoroGender, activeType], () => { kokoroPage.value = 1 })
watch([keyword, activeType], () => { uploadPage.value = 1 })
watch(kokoroPageCount, (count) => { if (kokoroPage.value > count) kokoroPage.value = count })
watch(uploadPageCount, (count) => { if (uploadPage.value > count) uploadPage.value = count })

onMounted(() => appStore.loadFromStorage())

function onChange(upload: { raw?: File }) {
  if (upload.raw) void beforeUpload(upload.raw)
}

async function beforeUpload(file: File) {
  // 不收 ogg/flac/aac：火山认、但阿里和 MiniMax 不认，音色只能用在某一家的模型上
  if (!isVoiceFile(file)) {
    ElMessage.warning(`不支持的音频格式。${VOICE_FORMAT_HINT}`)
    return false
  }
  if (file.size > VOICE_MAX_BYTES) {
    ElMessage.warning(`音频大小不能超过 ${VOICE_MAX_BYTES / 1048576}MB（火山与阿里的上限）`)
    return false
  }
  // 必须同时满足三家声音复刻的共同规格才允许入库：
  // 10–60 秒（MiniMax 下限 / 阿里上限）、≤10MB、采样率 ≥16kHz（阿里）。
  // 不合规的样音传上去训练必然失败，所以选文件时就拦下并说明原因。
  probingVoice.value = true
  try {
    const { duration, error } = await inspectVoiceInfo(file)
    if (error) {
      uploadFile.value = null
      uploadDuration.value = 0
      ElMessage({ type: 'warning', duration: 6000, message: error })
      return false
    }
    uploadDuration.value = duration
  } finally {
    probingVoice.value = false
  }
  uploadForm.value.name = file.name.replace(/\.[^.]+$/, '')
  uploadForm.value.type = 'voice'
  uploadFile.value = file
  return false
}

function closeUpload() {
  showUpload.value = false
  uploadFile.value = null
  uploadDuration.value = 0
}

const uploading = ref(false)
async function submitUpload() {
  if (uploading.value) return // 防重复提交：双击会保存两份音色
  if (probingVoice.value) {
    ElMessage.info('正在检查音频时长，请稍候')
    return
  }
  if (!uploadFile.value) {
    ElMessage.warning('请选择音频文件')
    return
  }
  uploading.value = true
  const file = uploadFile.value
  try {
    // 与视频复刻、视频创作共用同一条入库路径，保证音色库是唯一来源
    await addVoiceToLibrary(file, {
      name: uploadForm.value.name,
      tags: uploadForm.value.tags.split(/[,，\s]+/).filter(Boolean),
      type: uploadForm.value.type === 'music' ? 'music' : 'voice',
    })
    ElMessage.success('音频已保存到音色库')
  } catch (error) {
    console.error(error)
    // 分类可能在选完文件后才改成「背景音乐」，保存时由 addVoiceToLibrary 按最终分类再判一次时长；
    // 时长这类本地校验抛的是普通 Error，走不到 API 拦截器，这里补一次提示
    const err = error as { response?: unknown; message?: string }
    if (!err.response && err.message) ElMessage.error(err.message)
  } finally {
    uploading.value = false
    // 无论成功失败都关掉弹窗，避免失败后卡在上传态
    closeUpload()
  }
}

function play(item: Material) {
  if (!audioRef.value) return
  if (playingId.value === item.id) {
    audioRef.value.pause()
    playingId.value = ''
    return
  }
  audioRef.value.src = mediaUrl(item.url)
  // 按播放的真实结果设置状态；不在 pause 事件里清，避免切音频时旧 pause 把新播放态清掉
  audioRef.value.play().then(() => {
    playingId.value = item.id
  }).catch((error) => {
    console.error(error)
    playingId.value = ''
    ElMessage.warning('音频播放失败')
  })
}

function onPlayEnd() {
  playingId.value = ''
  kokoroPlayingId.value = ''
}

/** Kokoro 预设音色试听：样音为 frontend/public 下的静态 MP3，直接按绝对路径播放 */
function playKokoro(item: KokoroVoice) {
  if (!audioRef.value) return
  if (kokoroPlayingId.value === item.id) {
    audioRef.value.pause()
    kokoroPlayingId.value = ''
    return
  }
  audioRef.value.src = item.file
  audioRef.value.play().then(() => {
    kokoroPlayingId.value = item.id
  }).catch((error) => {
    console.error(error)
    kokoroPlayingId.value = ''
    ElMessage.warning('试听播放失败')
  })
}

/** 复制 Kokoro 音色 ID，供在视频创作里把该 ID 作为 voice 参数使用 */
async function copyKokoroId(item: KokoroVoice) {
  try {
    await navigator.clipboard.writeText(item.id)
    ElMessage.success(`已复制音色 ID：${item.id}`)
  } catch {
    ElMessage.info(`音色 ID：${item.id}`)
  }
}

function setDefault(item: Material) {
  appStore.setDefaultVoice(item.id)
  ElMessage.success(`已把「${item.name}」设为本机预选音色（各链路仍可手动改选）`)
}

async function removeMaterial(id: string) {
  const material = appStore.materials.find((m) => m.id === id)
  try {
    await ElMessageBox.confirm(`确定删除音色「${material?.name || id}」吗？`, '删除确认', { type: 'warning' })
  } catch {
    return
  }
  if (playingId.value === id) {
    audioRef.value?.pause()
    playingId.value = ''
  }
  // 先删元数据：文件删除失败也不能让记录残留下来，否则音色库里会出现点不开的死记录
  appStore.removeMaterial(id)
  if (material) {
    try {
      await removeMedia(material.url)
    } catch (error) {
      console.error(error)
      ElMessage.warning('文件删除失败，记录已移除')
    }
  }
  ElMessage.success('已删除')
}
</script>

<template>
  <div class="voice-page">
    <PageHeader title="音色库" subtitle="管理播报音色与背景音乐，供创作使用">
      <template #actions>
        <el-button type="primary" @click="showUpload = true"><el-icon><Upload /></el-icon>上传音频</el-button>
      </template>
    </PageHeader>

    <el-card shadow="hover">
      <div class="toolbar">
        <el-radio-group v-model="activeType">
          <el-radio-button v-for="tab in typeTabs" :key="tab.value" :value="tab.value">
            <el-icon><component :is="tab.icon" /></el-icon>{{ tab.label }}
          </el-radio-button>
        </el-radio-group>
        <el-input v-model="keyword" placeholder="搜索音频名称" clearable style="width: 220px">
          <template #prefix><el-icon><Search /></el-icon></template>
        </el-input>
      </div>

      <!-- Kokoro 预设音色：只读目录，试听样音 + 复制 ID 供合成选用 -->
      <div v-if="activeType === 'kokoro'">
        <div class="kokoro-filters">
          <el-input v-model="kokoroKeyword" placeholder="搜索音色名称或 ID" clearable style="width: 200px">
            <template #prefix><el-icon><Search /></el-icon></template>
          </el-input>
          <el-select v-model="kokoroLang" placeholder="语言" style="width: 120px">
            <el-option v-for="l in kokoroLangs" :key="l" :label="l === 'all' ? '全部语言' : l" :value="l" />
          </el-select>
          <el-select v-model="kokoroGender" placeholder="性别" style="width: 110px">
            <el-option v-for="g in kokoroGenders" :key="g" :label="g === 'all' ? '全部' : g" :value="g" />
          </el-select>
          <span class="kokoro-count">共 {{ filteredKokoro.length }} 个音色</span>
        </div>
        <div v-if="filteredKokoro.length === 0" class="empty-state">
          <el-icon><Mic /></el-icon>
          <p>没有匹配的 Kokoro 音色</p>
        </div>
        <div v-else class="voice-grid">
          <div v-for="item in pagedKokoro" :key="item.id" class="voice-card">
            <div class="voice-thumb">
              <el-icon><Mic /></el-icon>
              <el-tag size="small" type="info" effect="dark" class="default-tag">{{ item.sequence }}</el-tag>
            </div>
            <div class="info">
              <div class="name" :title="item.name">{{ item.name }}</div>
              <div class="meta">{{ item.langLabel }} · {{ item.gender }} · {{ item.version }}</div>
              <div class="meta kokoro-id">ID：{{ item.id }}</div>
              <div class="date kokoro-text" :title="item.text">{{ item.text }}</div>
            </div>
            <div class="actions">
              <el-button size="small" :type="kokoroPlayingId === item.id ? 'warning' : 'primary'" @click="playKokoro(item)">
                <el-icon><VideoPause v-if="kokoroPlayingId === item.id" /><VideoPlay v-else /></el-icon>
                {{ kokoroPlayingId === item.id ? '停止' : '试听' }}
              </el-button>
              <el-button size="small" @click="copyKokoroId(item)">
                <el-icon><Search /></el-icon>复制 ID
              </el-button>
            </div>
          </div>
        </div>
        <el-pagination
          v-if="kokoroPageCount > 1"
          v-model:current-page="kokoroPage"
          class="voice-pager" small background
          layout="prev, pager, next, total" :page-size="PAGE_SIZE" :total="filteredKokoro.length"
        />
      </div>

      <!-- 用户上传的音色 / 背景音乐 -->
      <template v-else>
        <div v-if="filtered.length === 0" class="empty-state">
          <el-icon><Mic /></el-icon>
          <p>还没有音频，上传音色或背景音乐开始吧</p>
          <el-button type="primary" @click="showUpload = true">
            <el-icon><Upload /></el-icon>上传音频
          </el-button>
        </div>
        <div v-else class="voice-grid">
          <div v-for="item in pagedUploads" :key="item.id" class="voice-card">
            <div class="voice-thumb">
              <el-icon><component :is="item.type === 'voice' ? Mic : Headset" /></el-icon>
              <el-tag v-if="item.isDefault" size="small" type="success" effect="dark" class="default-tag">默认</el-tag>
            </div>
            <div class="info">
              <div class="name" :title="item.name">{{ item.name }}</div>
              <div class="meta">{{ appStore.getMaterialTypeLabel(item.type) }} · {{ formatFileSize(item.size) }}</div>
              <div class="date">{{ formatDate(item.createdAt) }}</div>
              <div v-if="item.tags.length" class="tags">
                <el-tag v-for="tag in item.tags" :key="tag" size="small" effect="plain">{{ tag }}</el-tag>
              </div>
            </div>
            <div class="actions">
              <el-button size="small" :type="playingId === item.id ? 'warning' : 'primary'" @click="play(item)">
                <el-icon><VideoPause v-if="playingId === item.id" /><VideoPlay v-else /></el-icon>
                {{ playingId === item.id ? '停止' : '试听' }}
              </el-button>
              <el-button v-if="item.type === 'voice'" size="small" :disabled="item.isDefault" @click="setDefault(item)">
                <el-icon><Star /></el-icon>默认
              </el-button>
              <el-button size="small" type="danger" @click="removeMaterial(item.id)">
                <el-icon><Delete /></el-icon>
              </el-button>
            </div>
          </div>
        </div>
        <el-pagination
          v-if="uploadPageCount > 1"
          v-model:current-page="uploadPage"
          class="voice-pager" small background
          layout="prev, pager, next, total" :page-size="PAGE_SIZE" :total="filtered.length"
        />
      </template>
      <audio ref="audioRef" @ended="onPlayEnd" style="display: none" />
    </el-card>

    <el-dialog append-to-body v-model="showUpload" title="上传音频" width="520px" destroy-on-close>
      <el-form :model="uploadForm" label-width="80px">
        <el-form-item label="音频文件">
          <el-upload action="#" :auto-upload="false" :show-file-list="false" :accept="VOICE_ACCEPT" :on-change="onChange">
            <el-button size="small"><el-icon><Upload /></el-icon>选择音频</el-button>
          </el-upload>
          <div v-if="uploadFile" class="file-meta">
            <span class="file-name">{{ uploadFile.name }}</span>
            <span v-if="uploadDuration" class="file-duration">{{ uploadDuration.toFixed(1) }} 秒</span>
          </div>
          <div class="upload-hint">{{ VOICE_FORMAT_HINT }}，{{ VOICE_SPEC_HINT }}（需同时满足三家规格）</div>
        </el-form-item>
        <el-form-item label="名称"><el-input v-model="uploadForm.name" placeholder="音频名称" /></el-form-item>
        <el-form-item label="分类">
          <el-select v-model="uploadForm.type" style="width: 100%">
            <el-option v-for="tab in typeTabs.filter((t) => t.value !== 'all')" :key="tab.value" :label="tab.label" :value="tab.value" />
          </el-select>
        </el-form-item>
        <el-form-item label="标签"><el-input v-model="uploadForm.tags" placeholder="多个标签用逗号分隔" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="closeUpload">取消</el-button>
        <el-button type="primary" :loading="uploading || probingVoice" @click="submitUpload">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.voice-page { max-width: $content-max-width; margin: 0 auto; }
.toolbar { display: flex; justify-content: space-between; align-items: center; gap: $spacing-md; flex-wrap: wrap; margin-bottom: $spacing-lg; }
.empty-state { display: flex; flex-direction: column; align-items: center; padding: $spacing-xxl; color: $text-disabled;
  > .el-icon { font-size: 56px; margin-bottom: $spacing-md; } p { margin-bottom: $spacing-lg; } }
.voice-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: $spacing-lg; }
.voice-card { position: relative; border: 1px solid $border-color; border-radius: $radius-md; overflow: hidden; transition: all $transition-fast;
  &:hover { box-shadow: $shadow-md; border-color: $primary-color; } }
.voice-thumb { height: 90px; background: $bg-color; display: flex; align-items: center; justify-content: center; position: relative;
  > .el-icon { font-size: 40px; color: $primary-color; } }
.default-tag { position: absolute; top: 8px; right: 8px; }
.info { padding: $spacing-sm $spacing-md; }
.name { font-size: $font-size-sm; font-weight: $font-weight-medium; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta, .date { font-size: $font-size-xs; color: $text-secondary; margin-top: 4px; }
.used { font-size: $font-size-xs; color: $success-color; margin-top: 4px; }
.tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: $spacing-sm; }
.actions { display: flex; gap: 4px; padding: 0 $spacing-sm $spacing-sm; flex-wrap: wrap; }
.file-meta { display: inline-flex; align-items: center; gap: $spacing-sm; margin-left: $spacing-md; min-width: 0; }
.file-name { font-size: $font-size-sm; color: $text-secondary; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-duration { font-size: $font-size-xs; color: $primary-color; white-space: nowrap; }
.upload-hint { width: 100%; font-size: $font-size-xs; color: $text-disabled; margin-top: 4px; }
.kokoro-filters { display: flex; align-items: center; gap: $spacing-sm; flex-wrap: wrap; margin-bottom: $spacing-lg; }
.kokoro-count { font-size: $font-size-sm; color: $text-secondary; margin-left: auto; }
.kokoro-id { font-family: $font-mono, monospace; color: $primary-color; }
.kokoro-text { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; color: $text-secondary; }
/* 分页统一贴右下角，和网格留一点呼吸 */
.voice-pager { margin-top: $spacing-lg; justify-content: flex-end; }
</style>
