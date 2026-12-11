<script setup lang="ts">
/**
 * 模型选择器：一个组件覆盖所有类型（video / image / llm / tts / asr）
 *
 * 三条硬规则：
 * 1. 同类只有一个可用模型时自动选中（没有歧义，也不让用户白点一下）；
 * 2. 同类有多个（多平台）时必须手动选，不替用户决定花哪个平台的额度；
 * 3. 一个都没有时给出「去设置添加」的直达链接，而不是提交后才报「未配置模型」。
 */
import { computed, watch } from 'vue'
import { useAppStore } from '@/stores'
import {
  MODEL_TYPE_LABEL, MODEL_TYPE_SHORT, modelSubtitle, modelTitle, modelsOfType, type PickableModelType,
} from '@/utils/modelSelect'

const props = withDefaults(defineProps<{
  type: PickableModelType
  /** 允许为空（未选/跟随默认） */
  modelValue?: string
  placeholder?: string
  size?: 'small' | 'default' | 'large'
  disabled?: boolean
  /** 允许清空（可选项用），默认不允许：必选项清空只会让提交更难 */
  clearable?: boolean
  /** 是否显示下方提示行（卡片里空间紧张时可关掉） */
  showHint?: boolean
}>(), {
  placeholder: '',
  size: 'small',
  disabled: false,
  clearable: false,
  showHint: true,
})

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const appStore = useAppStore()
const options = computed(() => modelsOfType(appStore.settings.models, props.type))
const needPick = computed(() => options.value.length > 1)
const label = computed(() => MODEL_TYPE_LABEL[props.type])
const shortLabel = computed(() => MODEL_TYPE_SHORT[props.type])
const placeholderText = computed(() => props.placeholder || `选择${label.value}`)

watch(options, (list) => {
  if (!list.length) {
    if (props.modelValue) emit('update:modelValue', '')
    return
  }
  // 只剩一个可选时直接用它
  if (list.length === 1) {
    if (props.modelValue !== list[0].id) emit('update:modelValue', list[0].id)
    return
  }
  // 选中的模型被删除/停用后清空，避免提交时拿一个不存在的 id
  if (props.modelValue && !list.some((m) => m.id === props.modelValue)) emit('update:modelValue', '')
}, { immediate: true, deep: true })

function onPick(value: string) {
  emit('update:modelValue', value || '')
}
</script>

<template>
  <div class="model-select">
    <el-select
      :model-value="modelValue || ''"
      :size="size"
      :disabled="disabled || !options.length"
      :clearable="clearable"
      :placeholder="options.length ? placeholderText : `未配置${shortLabel}`"
      filterable
      class="ms-control"
      @update:model-value="onPick"
    >
      <el-option v-for="m in options" :key="m.id" :label="modelTitle(m)" :value="m.id">
        <span class="ms-title">{{ modelTitle(m) }}</span>
        <span class="ms-sub">{{ modelSubtitle(m) }}</span>
      </el-option>
    </el-select>

    <p v-if="showHint && !options.length" class="ms-hint bad">
      <template v-if="type === 'image'">
        图片模型仅支持 Qwen-Image 3.0/2.1、Wan2.7 或 Seedream 5.5/5.0/4.0 ·
      </template>
      未配置{{ label }} · <router-link :to="`/settings?addModel=${type}`">去添加</router-link>
    </p>
    <p v-else-if="showHint && needPick && !modelValue" class="ms-hint warn">
      有 {{ options.length }} 个可用{{ label }}，请手动选一个
    </p>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.model-select { width: 100%; }
.ms-control { width: 100%; }

/* 选项行：主名 + 平台/模型名，多平台同名时靠副标题区分 */
.ms-title { font-size: $font-size-sm; color: $text-primary; }
.ms-sub {
  margin-left: auto;
  padding-left: $spacing-sm;
  font-size: $font-size-xs;
  color: $text-disabled;
  font-variant-numeric: tabular-nums;
}

.ms-hint {
  margin: 4px 0 0;
  font-size: $font-size-xs;
  line-height: 1.5;
  &.bad { color: $danger-color; }
  &.warn { color: $warning-color; }
  a { color: $primary-color; text-decoration: none; }
}
</style>
