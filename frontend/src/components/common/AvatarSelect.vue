<script setup lang="ts">
/**
 * 人物图下拉：素材库人物，带缩略图预览。
 *
 * 原来三处页面都是纯文字 el-option，选完才知道选的是哪张图；
 * 这里直接用缩略图，避免「同名人物选错」。
 * 素材库里没有满意的人？右侧按钮打开「角色参考库」弹窗（1499 条参考素材，带搜索/分页），
 * 选中后自动导进素材库再回填，取数链路和手选素材完全一致。
 */
import { computed, onMounted, ref } from 'vue'
import { ElButton, ElIcon, ElOption, ElOptionGroup, ElSelect, ElTooltip } from 'element-plus'
import { Collection, User } from '@element-plus/icons-vue'
import { useAppStore } from '@/stores'
import { buildAvatarOptions, type AvatarOption } from '@/utils/avatarCatalog'
import AvatarPickerDialog from './AvatarPickerDialog.vue'

const props = withDefaults(defineProps<{
  modelValue: string
  placeholder?: string
  size?: 'large' | 'default' | 'small'
  disabled?: boolean
}>(), {
  placeholder: '选择人物图片',
  size: 'default',
  disabled: false,
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  change: [value: string, option?: AvatarOption]
}>()

const appStore = useAppStore()

const options = computed(() => buildAvatarOptions(appStore.materials as any))
const libraryOptions = computed(() => options.value.filter((o) => o.source === 'library'))
/** 当前值不在列表里（如任务恢复的 id）时兜底展示，别把裸 id 摊在框里 */
const orphanLabel = computed(() => (props.modelValue && !options.value.some((o) => o.id === props.modelValue) ? '已选人物（素材已删除）' : ''))

const pickerVisible = ref(false)

onMounted(() => {
  // 角色参考库会往素材库里写新图，进页面先拉一次才不会选到旧列表
  if (!appStore.materials.length) void appStore.refreshMaterials?.()
})

function pick(value: string) {
  const hit = options.value.find((o) => o.id === value)
  emit('update:modelValue', value || '')
  emit('change', value || '', hit)
}

/** 弹窗选人：Reference 会先落素材库，拿回来的就是普通素材 id */
function onPicked(option: { id: string; name: string }) {
  pick(option.id)
}
</script>

<template>
  <div class="avatar-select-row">
    <ElSelect
      :model-value="modelValue || undefined"
      :placeholder="orphanLabel || placeholder"
      :size="size"
      :disabled="disabled"
      filterable
      clearable
      class="avatar-select"
      @update:model-value="pick"
      @clear="pick('')"
    >
      <ElOptionGroup v-if="libraryOptions.length" label="素材库人物">
        <ElOption v-for="o in libraryOptions" :key="o.id" :label="o.name" :value="o.id">
          <div class="avatar-row">
            <ElTooltip v-if="o.thumb" placement="right" :show-after="100" popper-class="avatar-preview-popper" trigger="hover">
              <img class="avatar-thumb" :src="o.thumb" alt="" />
              <template #content>
                <img class="avatar-preview-image" :src="o.url || o.thumb" alt="" />
              </template>
            </ElTooltip>
            <span v-else class="avatar-thumb avatar-thumb-empty"><ElIcon><User /></ElIcon></span>
            <span class="avatar-name">{{ o.name }}</span>
          </div>
        </ElOption>
      </ElOptionGroup>

      <ElOption v-if="!options.length" disabled value="">
        <span class="avatar-empty">还没有人物图，点右侧按钮从「角色参考库」选</span>
      </ElOption>
    </ElSelect>

    <ElButton class="avatar-reference-btn" :size="size" :disabled="disabled" @click="pickerVisible = true">
      <ElIcon><Collection /></ElIcon>角色参考库
    </ElButton>

    <AvatarPickerDialog v-model="pickerVisible" tab="reference" @pick="onPicked" />
  </div>
</template>

<style scoped lang="scss">
.avatar-select-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  /* 窄容器（两列表单）里按钮换行，绝不把下拉压成一条缝 */
  flex-wrap: wrap;
}
.avatar-select { flex: 1 1 140px; min-width: 140px; }
.avatar-reference-btn { flex: 0 0 auto; }
.avatar-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.avatar-thumb {
  width: 26px;
  height: 26px;
  flex: 0 0 auto;
  border-radius: 6px;
  object-fit: cover;
  background: var(--el-fill-color-light);
}
.avatar-thumb-empty {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--el-text-color-placeholder);
}
.avatar-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.avatar-empty { font-size: 12px; opacity: 0.7; }
</style>

<!-- 悬浮大图挂在 body 上，必须全局样式（scoped 的选择器打不到 popper） -->
<style lang="scss">
.avatar-preview-popper.el-popper {
  padding: 6px;
  background: #fff;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
}
.avatar-preview-image {
  display: block;
  width: auto;
  max-width: 260px;
  height: auto;
  max-height: 360px;
  object-fit: contain;
  border-radius: 6px;
}
</style>
