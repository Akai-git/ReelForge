<script setup lang="ts">
import { ref } from 'vue'
import { ElTag, ElInput, ElIcon } from 'element-plus'
import { Plus } from '@element-plus/icons-vue'

withDefaults(
  defineProps<{
    label: string
    tone?: 'primary' | 'success' | 'info' | 'warning' | 'danger'
    placeholder?: string
    compact?: boolean
  }>(),
  { tone: 'primary', placeholder: '输入后回车添加', compact: false },
)

const model = defineModel<string[]>({ default: () => [] })
const draft = ref('')

function add() {
  // 回车提交后 draft 已清空，紧随的 blur 不应重复添加
  if (!draft.value) return
  const value = draft.value.trim()
  if (!value) return
  model.value = [...model.value, value]
  draft.value = ''
}

function remove(index: number) {
  model.value = model.value.filter((_, i) => i !== index)
}
</script>

<template>
  <div class="editable-tags" :class="{ compact }">
    <div class="tags-head">
      <span class="tags-label">{{ label }}</span>
      <span class="tags-count">{{ model.length }}</span>
    </div>
    <div class="tags-body">
      <ElTag
        v-for="(item, i) in model"
        :key="`${item}-${i}`"
        size="small"
        :type="tone"
        closable
        @close="remove(i)"
      >{{ item }}</ElTag>
      <ElInput
        v-model="draft"
        size="small"
        class="tags-input"
        :placeholder="placeholder"
        @keyup.enter="add"
        @blur="add"
      >
        <template #prefix><ElIcon><Plus /></ElIcon></template>
      </ElInput>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.editable-tags {
  padding: $spacing-sm $spacing-md;
  border: 1px solid $border-color;
  border-radius: $radius-md;
  background: $bg-color;

  &.compact { padding: $spacing-xs $spacing-sm; }
}

.tags-head {
  display: flex;
  align-items: center;
  gap: $spacing-xs;
  margin-bottom: $spacing-sm;
}

.tags-label {
  font-size: $font-size-sm;
  font-weight: $font-weight-medium;
  color: $text-primary;
}

.tags-count {
  font-size: $font-size-xs;
  color: $text-disabled;
  background: $bg-elevated;
  border-radius: $radius-full;
  padding: 0 6px;
}

.tags-body {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.tags-input {
  width: 140px;
  flex: 1 1 120px;
  min-width: 110px;
}
</style>
