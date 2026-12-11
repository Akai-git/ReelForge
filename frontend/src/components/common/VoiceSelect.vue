<script setup lang="ts">
/**
 * 音色下拉：合并「音色库上传音色」+「Kokoro 预设」，每条都能试听。
 *
 * 为什么要单独一个组件：音色原来分散在三处（视频创作规格卡、素材步骤、漫剧页），
 * 每处都各自读 materials(type=voice)，谁都读不到 Kokoro 预设，于是全显示「无数据」。
 * 统一到这里以后，新增音色来源只改 voiceCatalog 一处。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElIcon, ElMessage, ElOption, ElOptionGroup, ElSelect } from 'element-plus'
import { VideoPause, VideoPlay } from '@element-plus/icons-vue'
import { useAppStore } from '@/stores'
import { settingsApi } from '@/utils/api'
import {
  buildVoiceOptions, CLONE_PREFIX, KOKORO_PREFIX, MATERIAL_PREFIX, normalizeVoiceId, type VoiceOption,
} from '@/utils/voiceCatalog'

const props = withDefaults(defineProps<{
  modelValue: string
  placeholder?: string
  size?: 'large' | 'default' | 'small'
  disabled?: boolean
  clearable?: boolean
  /** 只列某类音色，默认全列 */
  only?: 'library' | 'kokoro'
  /** 音色克隆模型：选 Kokoro / 上传音色后自动把样音传给该模型克隆 */
  cloneModelId?: string
}>(), {
  placeholder: '选择音色',
  size: 'default',
  disabled: false,
  clearable: true,
  only: undefined,
  cloneModelId: undefined,
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  change: [value: string, option?: VoiceOption]
}>()

const appStore = useAppStore()

const options = computed(() => {
  const all = buildVoiceOptions(appStore.materials as any)
  return props.only ? all.filter((o) => o.source === props.only) : all
})

const libraryOptions = computed(() => options.value.filter((o) => o.source === 'library'))
const kokoroOptions = computed(() => options.value.filter((o) => o.source === 'kokoro'))

interface CloneOption {
  id: string
  name: string
  source: string
}
const cloneOptions = ref<CloneOption[]>([])
const cloning = ref(false)

/** 音色克隆模型下的全部音色：厂商预置 + 手动上传/接口克隆的都在这里 */
async function loadCloneVoices() {
  if (!props.cloneModelId) {
    cloneOptions.value = []
    return
  }
  try {
    const res = await settingsApi.listCloneVoices(props.cloneModelId)
    cloneOptions.value = (res?.voices || []).map((v) => ({ id: `${CLONE_PREFIX}${v.id}`, name: v.name, source: v.source }))
  } catch {
    cloneOptions.value = []
  }
}
watch(() => props.cloneModelId, () => void loadCloneVoices(), { immediate: true })

const playingId = ref('')
const audio = ref<HTMLAudioElement | null>(null)

/** 试听：同一条再点一次就停，切到另一条自动停掉上一条 */
function togglePreview(option: VoiceOption) {
  if (!option.preview) return
  if (playingId.value === option.id) {
    audio.value?.pause()
    playingId.value = ''
    return
  }
  if (!audio.value) audio.value = new Audio()
  audio.value.pause()
  audio.value.src = option.preview
  audio.value.currentTime = 0
  playingId.value = option.id
  void audio.value.play().catch(() => {
    playingId.value = ''
  })
}

watch(playingId, () => { /* 触发模板刷新 */ })
onBeforeUnmount(() => {
  audio.value?.pause()
  audio.value = null
})

/** 选择 Kokoro / 上传音色时，把对应样音上传到克隆模型，选中返回的厂商 voice_id */
async function autoClone(id: string) {
  if (!props.cloneModelId) return
  cloning.value = true
  try {
    const created = await settingsApi.cloneVoice({ modelId: props.cloneModelId, voice: id })
    const cloneId = `${CLONE_PREFIX}${created.id}`
    if (!cloneOptions.value.some((o) => o.id === cloneId)) {
      cloneOptions.value.unshift({ id: cloneId, name: created.name, source: 'local' })
    }
    emit('update:modelValue', cloneId)
    emit('change', cloneId)
    ElMessage.success(`已上传样音并克隆音色：${created.name}`)
  } catch {
    // 仍 emit 原音色：生成时后端会再试一次，并给出具体失败原因
    ElMessage.warning('样音自动克隆失败，生成时会重试；可先看「设置 → 模型配置」里克隆模型的 Key 与实名状态')
  } finally {
    cloning.value = false
  }
}

function pick(value: string) {
  const id = normalizeVoiceId(value)
  const hit = options.value.find((o) => o.id === id)
  emit('update:modelValue', id)
  emit('change', id, hit)
  if (props.cloneModelId && (id.startsWith(KOKORO_PREFIX) || id.startsWith(MATERIAL_PREFIX))) {
    void autoClone(id)
  }
}
</script>

<template>
  <ElSelect
    :model-value="normalizeVoiceId(modelValue) || undefined"
    :placeholder="cloning ? '正在上传样音并克隆…' : placeholder"
    :size="size"
    :disabled="disabled"
    :clearable="clearable"
    filterable
    class="voice-select"
    popper-class="voice-select-popper"
    @update:model-value="pick"
    @clear="pick('')"
  >
    <ElOptionGroup v-if="libraryOptions.length" label="音色库（上传音色）">
      <ElOption v-for="o in libraryOptions" :key="o.id" :label="o.name" :value="o.id">
        <div class="voice-row">
          <span class="voice-name">{{ o.name }}</span>
          <span class="voice-meta">{{ o.langLabel }}</span>
          <button
            class="voice-play"
            type="button"
            :title="playingId === o.id ? '停止试听' : '试听'"
            @click.stop.prevent="togglePreview(o)"
          >
            <ElIcon><VideoPause v-if="playingId === o.id" /><VideoPlay v-else /></ElIcon>
            <span>{{ playingId === o.id ? '停止' : '试听' }}</span>
          </button>
        </div>
      </ElOption>
    </ElOptionGroup>

    <ElOptionGroup v-if="cloneOptions.length" label="音色克隆（该 Key 下全部音色）">
      <ElOption v-for="o in cloneOptions" :key="o.id" :label="o.name" :value="o.id">
        <div class="voice-row">
          <span class="voice-name">{{ o.name }}</span>
          <span class="voice-meta">{{ o.source === 'system' ? '系统预置' : '克隆/手动上传' }}</span>
        </div>
      </ElOption>
    </ElOptionGroup>

    <ElOptionGroup v-if="kokoroOptions.length" label="Kokoro 预设（123 条样音）">
      <ElOption v-for="o in kokoroOptions" :key="o.id" :label="o.name" :value="o.id">
        <div class="voice-row">
          <span class="voice-name">{{ o.name }}</span>
          <span class="voice-meta">{{ o.gender }} · {{ o.langLabel }} · {{ o.duration }}s</span>
          <button
            class="voice-play"
            type="button"
            :title="playingId === o.id ? '停止试听' : '试听'"
            @click.stop.prevent="togglePreview(o)"
          >
            <ElIcon><VideoPause v-if="playingId === o.id" /><VideoPlay v-else /></ElIcon>
            <span>{{ playingId === o.id ? '停止' : '试听' }}</span>
          </button>
        </div>
      </ElOption>
    </ElOptionGroup>
  </ElSelect>
</template>

<style scoped lang="scss">
.voice-select { width: 100%; }
.voice-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.voice-name {
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.voice-meta {
  flex: 0 0 auto;
  font-size: 11px;
  opacity: 0.62;
}
.voice-play {
  flex: 0 0 auto;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border: 1px solid var(--el-border-color);
  border-radius: 9px;
  background: transparent;
  color: var(--el-color-primary);
  font-size: 11px;
  line-height: 1.5;
  cursor: pointer;
}
.voice-play:hover { background: var(--el-color-primary-light-9); }
</style>
