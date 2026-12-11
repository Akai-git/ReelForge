<script setup lang="ts">
import { SCRIPT_STYLE_OPTIONS } from '@/constants/scriptStyles'

withDefaults(defineProps<{
  modelValue?: string
  placeholder?: string
  size?: 'small' | 'default' | 'large'
  clearable?: boolean
}>(), {
  modelValue: '',
  placeholder: '选择转化风格',
  size: 'default',
  clearable: true,
})

const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>()
</script>

<template>
  <el-select
    :model-value="modelValue"
    :size="size"
    :placeholder="placeholder"
    :clearable="clearable"
    @update:model-value="emit('update:modelValue', $event || '')"
  >
    <el-option
      v-for="item in SCRIPT_STYLE_OPTIONS"
      :key="item.key"
      :label="item.label"
      :value="item.key"
    />
  </el-select>
</template>
