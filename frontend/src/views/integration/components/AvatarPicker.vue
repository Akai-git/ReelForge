<script setup lang="ts">
import { ref, watch } from 'vue'
import { VideoCamera, Select } from '@element-plus/icons-vue'
import type { Material } from '@/types'

const props = defineProps<{
  modelValue: boolean
  batchMode: boolean
  avatars: Material[]
  targetCount: number
  selectedId: string
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'apply', materialId: string): void
}>()

const selected = ref(props.selectedId)

watch(
  () => props.selectedId,
  (value) => {
    selected.value = value
  },
)

function close() {
  emit('update:modelValue', false)
}

function apply() {
  if (!selected.value) return
  emit('apply', selected.value)
  close()
}
</script>

<template>
  <el-dialog append-to-body
    :model-value="modelValue"
    :title="batchMode ? '批量指定人物形象' : '更换人物形象'"
    width="640px"
    align-center
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="av-dialog">
      <div class="av-note">
        <el-icon><VideoCamera /></el-icon>
        <span>
          {{ batchMode
            ? `将应用到 ${targetCount} 条待处理任务`
            : '形象随脚本进生成队列，可做 A/B' }}
        </span>
      </div>

      <div v-if="!avatars.length" class="av-empty">
        <p>素材库里还没有人物形象</p>
        <span>去素材库上传后再选择</span>
      </div>

      <div v-else class="av-grid">
        <button
          v-for="m in avatars"
          :key="m.id"
          :class="['av-item', { on: selected === m.id }]"
          @click="selected = m.id"
        >
          <img :src="m.preview || m.url" :alt="m.name" />
          <span class="av-name">{{ m.name }}</span>
          <span v-if="selected === m.id" class="av-check"><el-icon><Select /></el-icon></span>
        </button>
      </div>

      <div class="av-tip">形象取自素材库；换图请发附件。</div>
    </div>
    <template #footer>
      <el-button @click="close">取消</el-button>
      <el-button type="primary" @click="apply">
        {{ batchMode ? '批量应用' : '确认更换' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

/* ---------- 形象选择弹窗 ---------- */
.av-note {
  display: flex;
  gap: 7px;
  padding: 9px 11px;
  border-radius: $radius-md;
  font-size: 11px;
  line-height: 1.6;
  color: $text-secondary;
  background: rgba(var(--app-primary-rgb), 0.07);
  border-left: 2px solid rgba(var(--app-primary-rgb), 0.4);

  .el-icon {
    flex-shrink: 0;
    margin-top: 2px;
    color: $primary-light;
  }
}

.av-empty {
  padding: 34px 0;
  text-align: center;
  color: $text-secondary;

  p {
    font-size: 13px;
  }

  span {
    font-size: 11px;
    color: $text-disabled;
  }
}

.av-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  margin-top: 12px;
  max-height: 340px;
  overflow-y: auto;
}

.av-item {
  position: relative;
  padding: 0;
  border-radius: $radius-md;
  overflow: hidden;
  border: 1px solid $border-color;
  background: rgba(255, 255, 255, 0.02);
  cursor: pointer;
  transition: all $transition-fast;

  img {
    display: block;
    width: 100%;
    aspect-ratio: 3 / 4;
    object-fit: cover;
    opacity: 0.9;
  }

  &:hover {
    border-color: rgba(var(--app-primary-rgb), 0.45);
  }

  &.on {
    border-color: var(--app-primary);
    box-shadow: 0 0 0 1px var(--app-primary);

    img {
      opacity: 1;
    }
  }
}

.av-name {
  display: block;
  padding: 5px 6px 6px;
  font-size: 11px;
  color: $text-secondary;
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.av-check {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--app-primary);
  color: #fff;
  font-size: 11px;
}

.av-tip {
  margin-top: 12px;
  padding: 9px 11px;
  border-radius: $radius-md;
  font-size: 11px;
  line-height: 1.6;
  color: $text-secondary;
  background: rgba(255, 255, 255, 0.03);
  border: 1px dashed $border-color;
}
</style>
