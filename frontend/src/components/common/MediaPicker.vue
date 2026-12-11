<script setup lang="ts">
/**
 * 素材选择器：人物图片 + 音色/音频 + 字幕开关
 * 视频复刻、视频创作共用。
 * 音色只认「音色库」：这里不再有游离的上传态，上传即入库，其他页面立刻可选。
 */
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import {
  ElMessage,
  ElUpload,
  ElRadioGroup,
  ElRadioButton,
  ElSelect,
  ElOption,
  ElSwitch,
  ElTag,
  ElIcon,
  ElButton,
  ElInput,
  ElPagination,
} from 'element-plus'
import { Upload, Picture, Mic, Delete, ChatDotSquare, VideoPlay, VideoPause, Setting, Collection } from '@element-plus/icons-vue'
import { useAppStore } from '@/stores'
import { isFileTypeAllowed, createFilePreview, revokeFilePreview, formatFileSize } from '@/utils/helpers'
import { addVoiceToLibrary, inspectVoiceInfo, isVoiceFile, voiceNameFromFile, VOICE_ACCEPT, VOICE_FORMAT_HINT, VOICE_MAX_BYTES, VOICE_SPEC_HINT } from '@/utils/voiceLibrary'
import {
  buildVoiceOptions, CLONE_PREFIX, KOKORO_PREFIX, MATERIAL_PREFIX, normalizeVoiceId, type VoiceOption,
} from '@/utils/voiceCatalog'
import { buildAvatarOptions } from '@/utils/avatarCatalog'
import { settingsApi } from '@/utils/api'
import AvatarPickerDialog from './AvatarPickerDialog.vue'

const avatarFile = defineModel<File | null>('avatarFile', { default: null })
const avatarMaterialId = defineModel<string>('avatarMaterialId', { default: '' })
const voiceFile = defineModel<File | null>('voiceFile', { default: null })
const voiceId = defineModel<string>('voiceId', { default: '' })
const ttsText = defineModel<string>('ttsText', { default: '' })
const addSubtitle = defineModel<boolean>('addSubtitle', { default: true })
/** 音色克隆模型：选 Kokoro / 上传音色后自动把样音传给该模型 */
const cloneModelId = defineModel<string>('cloneModelId', { default: '' })

const appStore = useAppStore()

const avatarAccept = '.jpg,.jpeg,.png,.webp'

const voiceMode = ref<'select' | 'upload' | 'tts'>('select')
const avatarPreview = ref('')

// 音色上传暂存（保存到音色库后才算数）
const pendingVoiceFile = ref<File | null>(null)
const pendingVoiceName = ref('')
/** 待入库音色的时长（秒），0 表示没读到 */
const pendingVoiceDuration = ref(0)
const savingVoice = ref(false)

const playingId = ref('')
const audioRef = ref<HTMLAudioElement | null>(null)

const avatarOptions = computed(() => buildAvatarOptions(appStore.materials as any))
const selectedAvatar = computed(() => avatarOptions.value.find((o) => o.id === avatarMaterialId.value))
const voiceMaterials = computed(() => appStore.getMaterialsByType('voice'))
/** 音色选项：音色库上传音色 + Kokoro 预设（123 条样音），两条来源都能试听 */
const voiceOptions = computed(() => buildVoiceOptions(appStore.materials as any))
const selectedVoice = computed(() => voiceOptions.value.find((o) => o.id === normalizeVoiceId(voiceId.value)))
const cloningVoice = ref(false)

/* ============ 人物图片：从角色参考库 / 素材库里挑（弹窗，内部已分页） ============ */
const avatarPickerVisible = ref(false)
const avatarPickerTab = ref<'mine' | 'generated' | 'reference'>('reference')

function openAvatarPicker(tab: 'mine' | 'generated' | 'reference' = 'reference') {
  avatarPickerTab.value = tab
  avatarPickerVisible.value = true
}

/** 选中的东西可能来自素材库或参考素材（已导入素材库），统一给预览用 */
const selectedAvatarView = computed(() => {
  if (avatarFile.value) return { thumb: avatarPreview.value, name: avatarFile.value.name, tag: '本地上传' }
  if (selectedAvatar.value) {
    return {
      thumb: selectedAvatar.value.thumb || selectedAvatar.value.url,
      name: selectedAvatar.value.name,
      tag: '素材库',
    }
  }
  return null
})

function onAvatarPicked(option: { id: string; name: string }) {
  avatarMaterialId.value = option.id
  avatarFile.value = null
  ElMessage.success(`已选择「${option.name}」`)
}

/* ============ 音色分页：预设 123 条 + 库里的上传音色，一页 20 个 ============ */
const VOICE_PAGE_SIZE = 20
const voicePage = ref(1)
const voicePageCount = computed(() => Math.max(1, Math.ceil(voiceOptions.value.length / VOICE_PAGE_SIZE)))
const pagedVoiceOptions = computed(() => {
  const start = (voicePage.value - 1) * VOICE_PAGE_SIZE
  return voiceOptions.value.slice(start, start + VOICE_PAGE_SIZE)
})

/** 选中项不在当前页时自动翻到它那一页，避免「选完了看不见」 */
function focusVoicePage(id: string) {
  const index = voiceOptions.value.findIndex((o) => o.id === id)
  if (index < 0) return
  voicePage.value = Math.floor(index / VOICE_PAGE_SIZE) + 1
}

watch(voiceId, (value) => {
  const normalized = normalizeVoiceId(value)
  if (normalized) focusVoicePage(normalized)
})

watch(() => voiceOptions.value.length, () => {
  if (voicePage.value > voicePageCount.value) voicePage.value = voicePageCount.value
})

/** 音色克隆模型下的音色：厂商预置 + 手动上传的克隆音色 */
const cloneOptions = ref<Array<{ id: string; name: string; source: string }>>([])
async function loadCloneVoices() {
  if (!cloneModelId.value) { cloneOptions.value = []; return }
  try {
    const res = await settingsApi.listCloneVoices(cloneModelId.value)
    cloneOptions.value = (res?.voices || []).map((v) => ({ id: `${CLONE_PREFIX}${v.id}`, name: v.name, source: v.source }))
  } catch { cloneOptions.value = [] }
}
watch(cloneModelId, () => void loadCloneVoices(), { immediate: true })

// 清理本地预览地址，避免内存泄漏
watch(avatarFile, (file) => {
  if (avatarPreview.value) {
    revokeFilePreview(avatarPreview.value)
    avatarPreview.value = ''
  }
  // 只在上传新文件时清素材 ID；pickAvatar 里把 avatarFile 置 null 会触发本 watch，
  // 若在这里清 ID，刚选中的素材库人物会被立刻抹掉
  if (file) {
    avatarMaterialId.value = ''
    avatarPreview.value = createFilePreview(file)
  }
})

onBeforeUnmount(() => {
  if (avatarPreview.value) revokeFilePreview(avatarPreview.value)
})

function beforeAvatarUpload(file: File) {
  if (!isFileTypeAllowed(file, ['image/*'])) {
    ElMessage.error('请上传 JPG/PNG/WebP 格式的图片')
    return false
  }
  if (file.size > 10 * 1024 * 1024) {
    ElMessage.error('人物图片大小不能超过 10MB')
    return false
  }
  avatarFile.value = file
  return false // 阻止自动上传，仅本地暂存
}

/** auto-upload=false 时 element-plus 不会调 before-upload，改用 on-change 拿到原始文件 */
function onAvatarChange(upload: { raw?: File }) {
  if (upload.raw) beforeAvatarUpload(upload.raw)
}

function onVoiceChange(upload: { raw?: File }) {
  // 读时长是异步的，这里不 await：校验结果通过 pendingVoiceFile 是否落值体现
  if (upload.raw) void beforeVoiceUpload(upload.raw)
}

function removeAvatar() {
  avatarFile.value = null
  avatarMaterialId.value = ''
}

/* ============ 音色：只从音色库来 ============ */

async function beforeVoiceUpload(file: File) {
  if (!isVoiceFile(file)) {
    ElMessage.error(`不支持的音频格式。${VOICE_FORMAT_HINT}`)
    return false
  }
  if (file.size > VOICE_MAX_BYTES) {
    ElMessage.error(`音频大小不能超过 ${VOICE_MAX_BYTES / 1048576}MB（火山与阿里的上限）`)
    return false
  }
  // 必须同时满足三家声音复刻的共同规格（10–60 秒 / ≤10MB / ≥16kHz / mp3,wav,m4a），
  // 否则传上去训练必然失败，这里直接拒绝并说明原因
  const { duration, error } = await inspectVoiceInfo(file)
  if (error) {
    pendingVoiceFile.value = null
    pendingVoiceDuration.value = 0
    ElMessage({ type: 'warning', duration: 6000, message: error })
    return false
  }
  pendingVoiceDuration.value = duration
  pendingVoiceFile.value = file
  pendingVoiceName.value = voiceNameFromFile(file)
  return false
}

async function saveVoiceToLibrary() {
  if (!pendingVoiceFile.value) return
  savingVoice.value = true
  try {
    const material = await addVoiceToLibrary(pendingVoiceFile.value, { name: pendingVoiceName.value })
    // 同时保留 File 给后端做音色克隆，voiceId 指向库里的条目
    voiceFile.value = pendingVoiceFile.value
    voiceId.value = `material:${material.id}`
    pendingVoiceFile.value = null
    pendingVoiceName.value = ''
    pendingVoiceDuration.value = 0
    voiceMode.value = 'select'
    ElMessage.success(`「${material.name}」已加入音色库`)
  } catch (error) {
    console.error(error)
    // 时长这类本地校验抛的是普通 Error，走不到 API 拦截器，这里补一次提示
    const err = error as { response?: unknown; message?: string }
    if (!err.response && err.message) ElMessage.error(err.message)
  } finally {
    savingVoice.value = false
  }
}

function clearPendingVoice() {
  pendingVoiceFile.value = null
  pendingVoiceName.value = ''
  pendingVoiceDuration.value = 0
}

async function pickVoice(id: string) {
  const normalized = normalizeVoiceId(id)
  voiceId.value = normalized
  // 从库里/预设里选，不是本地文件；清掉 File 免得后端拿旧文件去克隆
  voiceFile.value = null
  if (!cloneModelId.value || !(normalized.startsWith(KOKORO_PREFIX) || normalized.startsWith(MATERIAL_PREFIX))) return
  cloningVoice.value = true
  try {
    const created = await settingsApi.cloneVoice({ modelId: cloneModelId.value, voice: normalized })
    const cloneId = `${CLONE_PREFIX}${created.id}`
    if (!cloneOptions.value.some((o) => o.id === cloneId)) {
      cloneOptions.value.unshift({ id: cloneId, name: created.name, source: 'local' })
    }
    voiceId.value = cloneId
    ElMessage.success(`已上传样音并克隆音色：${created.name}`)
  } catch {
    ElMessage.warning('样音自动克隆失败，生成时会重试；请检查克隆模型的 Key 与实名状态')
  } finally {
    cloningVoice.value = false
  }
}

function togglePlay(option: VoiceOption) {
  if (!audioRef.value || !option.preview) return
  if (playingId.value === option.id) {
    audioRef.value.pause()
    playingId.value = ''
    return
  }
  // 切歌前先停掉旧的；pause 事件不再清状态，避免把新播放态误清
  audioRef.value.pause()
  audioRef.value.src = option.preview
  // 按播放的真实结果设置状态，play() 被拒时不留残留播放态
  audioRef.value.play().then(() => {
    playingId.value = option.id
  }).catch((error) => {
    console.error(error)
    playingId.value = ''
    ElMessage.warning('播放失败')
  })
}

function stopPlay() {
  playingId.value = ''
}
</script>

<template>
  <div class="media-picker">
    <!-- 人物图片 -->
    <section class="picker-block">
      <header class="picker-header">
        <ElIcon><Picture /></ElIcon>
        <span class="picker-title">人物图片</span>
        <ElTag size="small" type="danger">必选</ElTag>
        <ElTag v-if="selectedAvatarView" size="small" type="success">{{ selectedAvatarView.tag }}</ElTag>
      </header>
      <p class="picker-desc">
        上传正脸照（建议 512×512 以上），或从素材库选择
      </p>

      <ElUpload
        v-if="!selectedAvatarView"
        class="upload-area"
        action="#"
        :auto-upload="false"
        :accept="avatarAccept"
        :show-file-list="false"
        :on-change="onAvatarChange"
      >
        <ElIcon class="upload-icon"><Upload /></ElIcon>
        <p class="upload-text">点击或拖拽上传人物图片</p>
        <p class="upload-hint">支持 JPG / PNG / WebP，最大 10MB</p>
      </ElUpload>

      <div v-else class="preview-box">
        <img :src="selectedAvatarView.thumb" :alt="selectedAvatarView.name" class="preview-img" />
        <div class="preview-meta">
          <span v-if="avatarFile">{{ avatarFile.name }}（{{ formatFileSize(avatarFile.size) }}）</span>
          <span v-else>{{ selectedAvatarView.tag }}：{{ selectedAvatarView.name }}</span>
          <ElButton size="small" text type="danger" @click="removeAvatar">
            <ElIcon><Delete /></ElIcon>移除
          </ElButton>
        </div>
      </div>

      <!-- 1499 条人物参考塞不进网格，统一走弹窗（内含搜索 + 分类 + 分页） -->
      <div class="avatar-source-row">
        <ElButton size="small" @click="openAvatarPicker('reference')">
          <ElIcon><Collection /></ElIcon>从角色参考库选择
        </ElButton>
        <ElButton size="small" text @click="openAvatarPicker('mine')">我的素材</ElButton>
        <ElButton size="small" text @click="openAvatarPicker('generated')">我的生成</ElButton>
        <router-link class="manage-link" to="/character-reference" target="_blank">
          <ElIcon><Setting /></ElIcon>管理角色参考库
        </router-link>
      </div>

      <AvatarPickerDialog v-model="avatarPickerVisible" :tab="avatarPickerTab" @pick="onAvatarPicked" />
    </section>

    <!-- 音色 / 音频 -->
    <section class="picker-block">
      <header class="picker-header">
        <ElIcon><Mic /></ElIcon>
        <span class="picker-title">音色 / 音频</span>
        <ElTag v-if="selectedVoice" size="small" type="success">音色 · {{ selectedVoice.name }}</ElTag>
        <router-link class="manage-link" to="/voice-library" target="_blank">
          <ElIcon><Setting /></ElIcon>管理音色库
        </router-link>
      </header>
      <p class="picker-desc">
        音色库 {{ voiceMaterials.length }} 个 · Kokoro 预设 {{ voiceOptions.length - voiceMaterials.length }} 个。
        <template v-if="voicePageCount > 1">&nbsp;共 {{ voiceOptions.length }} 个，第 {{ voicePage }} / {{ voicePageCount }} 页。</template>
      </p>
      <p v-if="cloningVoice" class="picker-hint">正在上传样音并创建克隆音色…</p>

      <ElRadioGroup v-model="voiceMode" class="mode-switch">
        <ElRadioButton value="select">音色库 / 预设</ElRadioButton>
        <ElRadioButton value="upload">上传新音色</ElRadioButton>
        <ElRadioButton value="tts">文本转语音</ElRadioButton>
      </ElRadioGroup>

      <!-- 从音色库 / 预设选 -->
      <div v-if="voiceMode === 'select'" class="mode-body">
        <div v-if="voiceOptions.length" class="material-grid voice-grid">
          <div
            v-for="o in pagedVoiceOptions"
            :key="o.id"
            class="material-item voice"
            :class="{ active: normalizeVoiceId(voiceId) === o.id }"
            @click="pickVoice(o.id)"
          >
            <div class="voice-cover">
              <ElIcon class="voice-icon"><Mic /></ElIcon>
              <button class="mini-play" type="button" :title="playingId === o.id ? '停止试听' : '试听'" @click.stop="togglePlay(o)">
                <ElIcon><VideoPause v-if="playingId === o.id" /><VideoPlay v-else /></ElIcon>
              </button>
            </div>
            <span class="material-name">{{ o.name }}</span>
            <ElTag size="small" effect="plain" class="mini-tag">{{ o.source === 'library' ? '音色库' : o.gender }}</ElTag>
          </div>
        </div>
        <ElPagination
          v-if="voicePageCount > 1"
          v-model:current-page="voicePage"
          class="voice-pager"
          small
          background
          layout="prev, pager, next"
          :page-size="VOICE_PAGE_SIZE"
          :total="voiceOptions.length"
        />
        <div v-if="cloneOptions.length" class="clone-voice-strip">
          <span class="clone-voice-title">音色克隆（该 Key 下全部音色）</span>
          <div class="material-grid voice-grid">
            <div
              v-for="o in cloneOptions"
              :key="o.id"
              class="material-item voice"
              :class="{ active: normalizeVoiceId(voiceId) === o.id }"
              @click="voiceId = o.id"
            >
              <span class="material-name">{{ o.name }}</span>
              <ElTag size="small" effect="plain" class="mini-tag">{{ o.source === 'system' ? '系统' : '克隆' }}</ElTag>
            </div>
          </div>
        </div>
        <p v-if="!voiceOptions.length && !cloneOptions.length" class="empty-tip">
          音色库还是空的。
          <ElButton size="small" text type="primary" @click="voiceMode = 'upload'">上传第一个音色</ElButton>
        </p>
      </div>

      <!-- 上传新音色：保存到音色库 -->
      <div v-else-if="voiceMode === 'upload'" class="mode-body">
        <ElUpload
          v-if="!pendingVoiceFile"
          class="upload-area"
          action="#"
          :auto-upload="false"
          :accept="VOICE_ACCEPT"
          :show-file-list="false"
          :on-change="onVoiceChange"
        >
          <ElIcon class="upload-icon"><Upload /></ElIcon>
          <p class="upload-text">点击或拖拽上传参考音频</p>
          <p class="upload-hint">{{ VOICE_FORMAT_HINT }}，{{ VOICE_SPEC_HINT }}</p>
        </ElUpload>
        <div v-else class="voice-pending">
          <div class="pending-file">
            <ElIcon><Mic /></ElIcon>
            <span>
              {{ pendingVoiceFile.name }}（{{ formatFileSize(pendingVoiceFile.size) }}<template v-if="pendingVoiceDuration">，{{ pendingVoiceDuration.toFixed(1) }} 秒</template>）
            </span>
          </div>
          <ElInput v-model="pendingVoiceName" placeholder="音色名称，会显示在音色库里" class="pending-name" />
          <div class="pending-ops">
            <ElButton size="small" type="primary" :loading="savingVoice" @click="saveVoiceToLibrary">
              保存到音色库并使用
            </ElButton>
            <ElButton size="small" text @click="clearPendingVoice">重新选择</ElButton>
          </div>
          <p class="picker-hint">保存后可在音色库试听和选用。</p>
        </div>
      </div>

      <!-- 文本转语音 -->
      <div v-else class="mode-body">
        <ElSelect
          :model-value="normalizeVoiceId(voiceId) || undefined"
          placeholder="选择音色（音色库 / Kokoro 预设）"
          class="voice-select"
          filterable
          @change="pickVoice"
        >
          <ElOption
            v-for="o in voiceOptions"
            :key="o.id"
            :label="o.name"
            :value="o.id"
          />
        </ElSelect>
        <ElInput
          v-model="ttsText"
          type="textarea"
          :rows="3"
          class="mt-md"
          placeholder="输入要转换为语音的口播文本…"
        />
      </div>

      <audio ref="audioRef" class="hidden-audio" @ended="stopPlay" />
    </section>

    <!-- 字幕 -->
    <section class="picker-block">
      <header class="picker-header">
        <ElIcon><ChatDotSquare /></ElIcon>
        <span class="picker-title">字幕设置</span>
      </header>
      <ElSwitch v-model="addSubtitle" active-text="生成视频时添加字幕" inactive-text="不添加字幕" />
      <p class="picker-desc mt-sm">按脚本生成并烧录字幕。</p>
    </section>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.media-picker {
  display: flex;
  flex-direction: column;
  gap: $spacing-lg;
}

.picker-block {
  padding: 0;

  /* 块与块之间用一条发丝线分组，而不是在卡片里再套一层同色卡片 */
  & + & {
    margin-top: $spacing-lg;
    padding-top: $spacing-lg;
    border-top: 1px solid $border-color;
  }
}

.picker-header {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  margin-bottom: $spacing-xs;
}

.picker-title {
  font-size: $font-size-base;
  font-weight: $font-weight-medium;
  color: $text-primary;
}

.manage-link {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: $font-size-xs;
  color: $primary-color;
  text-decoration: none;

  &:hover {
    text-decoration: underline;
  }
}

.picker-desc {
  font-size: $font-size-sm;
  color: $text-secondary;
  margin-bottom: $spacing-md;
}

.picker-hint {
  font-size: $font-size-xs;
  color: $text-disabled;
  margin-top: $spacing-sm;
}

.upload-area {
  width: 100%;
  max-width: 420px;
}

.upload-area :deep(.el-upload),
.upload-area :deep(.el-upload-dragger) {
  width: 100%;
  border: 1px dashed $border-color;
  border-radius: $radius-md;
  padding: $spacing-lg $spacing-md;
  text-align: center;
  /* 图标 / 主文 / 提示各占一行，别在行内挤成一段 */
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  /* 图标 / 主文 / 提示各占一行，别在行内挤成一段 */
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  transition: all $transition-fast;

  &:hover {
    border-color: $primary-color;
    background: rgba(var(--app-primary-rgb), 0.04);
  }
}

.upload-icon {
  font-size: 36px;
  color: $text-disabled;
  margin-bottom: $spacing-sm;
}

.upload-text {
  font-size: $font-size-sm;
  color: $text-secondary;
  margin: 0;
}

.upload-hint {
  font-size: $font-size-xs;
  color: $text-disabled;
  margin-top: $spacing-xs;
}

.preview-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: $spacing-sm;
}

.preview-img {
  max-width: 180px;
  max-height: 180px;
  border-radius: $radius-md;
  box-shadow: $shadow-md;
  object-fit: cover;
}

.preview-meta {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  font-size: $font-size-sm;
  color: $text-secondary;
}

.mode-switch {
  margin-bottom: $spacing-md;
}

.mode-body {
  min-height: 80px;
}

.voice-select {
  width: 240px;
}

.material-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
  gap: $spacing-sm;
}

.material-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: $spacing-xs;
  padding: $spacing-sm;
  background: $bg-white;
  border: 2px solid $border-color;
  border-radius: $radius-md;
  cursor: pointer;
  transition: all $transition-fast;

  &:hover {
    border-color: $primary-color;
  }

  &.active {
    border-color: $primary-color;
    background: rgba(var(--app-primary-rgb), 0.06);
  }

  img {
    width: 56px;
    height: 56px;
    border-radius: $radius-sm;
    object-fit: cover;
  }
}

.material-item.voice {
  padding: $spacing-md $spacing-sm;
}

.voice-cover {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 44px;
}

.voice-icon {
  font-size: 24px;
  color: $text-disabled;
}

.mini-play {
  position: absolute;
  right: 0;
  top: 0;
  border: none;
  background: transparent;
  color: $text-secondary;
  cursor: pointer;
  padding: 2px;
  border-radius: $radius-full;

  &:hover {
    color: $primary-color;
    background: rgba(var(--app-primary-rgb), 0.1);
  }
}

.material-name {
  width: 100%;
  font-size: $font-size-xs;
  color: $text-secondary;
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mini-tag {
  transform: scale(0.85);
}

.empty-tip {
  font-size: $font-size-sm;
  color: $text-disabled;
}

.voice-pending {
  display: flex;
  flex-direction: column;
  gap: $spacing-sm;
  padding: $spacing-md;
  border: 1px dashed $border-color;
  border-radius: $radius-md;
  background: $bg-white;
}

.pending-file {
  display: flex;
  align-items: center;
  gap: $spacing-xs;
  font-size: $font-size-sm;
  color: $text-primary;
  word-break: break-all;
}

.pending-name {
  max-width: 320px;
}

.pending-ops {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  flex-wrap: wrap;
}

.hidden-audio {
  display: none;
}

.clone-voice-strip {
  margin-top: $spacing-md;
  padding-top: $spacing-sm;
  border-top: 1px dashed var(--app-border);
}
.clone-voice-title {
  display: block;
  margin-bottom: $spacing-sm;
  font-size: $font-size-xs;
  opacity: 0.7;
}

/* 人物图片的三个来源入口：一行放按钮，右侧留「管理参考库」 */
.avatar-source-row {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  flex-wrap: wrap;
  margin-top: $spacing-md;
}

/* 音色分页：贴着网格底部右对齐，不额外占一张卡片 */
.voice-pager {
  margin-top: $spacing-md;
  justify-content: flex-end;
}
</style>
