/**
 * 视频创作页选动作：只读角色参考库的姿势目录（233 组正面图）。
 * 不复制子应用的交互，避免把 3MB catalog 和整套筛选逻辑搬进主应用。
 */
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Search } from '@element-plus/icons-vue'
import { referenceApi } from '@/utils/api'
import { mediaUrl } from '@/utils/localMedia'

interface PoseItem {
  id: string
  code: string
  name: string
  series: string
  category: string
  categoryLabel: string
  thumb: string
  url: string
}

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  pick: [item: PoseItem]
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const query = ref('')
const category = ref('all')
const page = ref(1)
const pageSize = 24
const total = ref(0)
const loading = ref(false)
const list = ref<PoseItem[]>([])
const categories = ref<Array<{ id: string; label: string; count: number }>>([])
let searchTimer: ReturnType<typeof setTimeout> | null = null

async function load() {
  loading.value = true
  try {
    const result: any = await referenceApi.poses({
      query: query.value.trim() || undefined,
      category: category.value === 'all' ? undefined : category.value,
      page: page.value,
      pageSize,
    })
    list.value = Array.isArray(result?.list) ? result.list : []
    total.value = Number(result?.total) || 0
    if (Array.isArray(result?.categories) && result.categories.length) {
      categories.value = result.categories
    }
  } catch (error) {
    console.warn('[pose-picker] 姿势目录加载失败：', error)
  } finally {
    loading.value = false
  }
}

watch(visible, (open) => {
  if (open) {
    page.value = 1
    void load()
  }
})
watch(category, () => {
  page.value = 1
  void load()
})
watch(query, () => {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    page.value = 1
    void load()
  }, 260)
})
watch(page, () => void load())

function pick(item: PoseItem) {
  emit('pick', item)
  visible.value = false
}
</script>

<template>
  <el-dialog
    v-model="visible"
    title="选择动作参考"
    width="860px"
    append-to-body
    destroy-on-close
    class="pose-picker-dialog"
  >
    <div class="pose-toolbar">
      <el-input v-model="query" placeholder="搜索动作 / 系列 / 编号" clearable size="small" class="pose-search">
        <template #prefix><el-icon><Search /></el-icon></template>
      </el-input>
      <div class="pose-cats">
        <button type="button" class="pose-cat" :class="{ active: category === 'all' }" @click="category = 'all'">全部</button>
        <button
          v-for="c in categories"
          :key="c.id"
          type="button"
          class="pose-cat"
          :class="{ active: category === c.id }"
          @click="category = c.id"
        >{{ c.label }} {{ c.count }}</button>
      </div>
    </div>

    <div v-loading="loading" class="pose-grid">
      <button v-for="item in list" :key="item.id" type="button" class="pose-card" @click="pick(item)">
        <img :src="mediaUrl(item.thumb)" :alt="item.name" loading="lazy" />
        <span class="pose-name">{{ item.name }}</span>
        <span class="pose-meta">{{ item.categoryLabel }}<template v-if="item.series"> · {{ item.series }}</template></span>
      </button>
      <p v-if="!loading && !list.length" class="pose-empty">没有匹配的动作，换个关键词试试</p>
    </div>

    <div v-if="total > pageSize" class="pose-pager">
      <el-pagination
        v-model:current-page="page"
        :page-size="pageSize"
        :total="total"
        layout="prev, pager, next"
        small
        background
      />
    </div>
  </el-dialog>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.pose-toolbar { display: flex; flex-direction: column; gap: $spacing-sm; margin-bottom: $spacing-sm; }
.pose-search { max-width: 320px; }
.pose-cats { display: flex; flex-wrap: wrap; gap: 6px; }
.pose-cat {
  border: 1px solid $border-color;
  background: transparent;
  color: $text-secondary;
  border-radius: 999px;
  padding: 3px 10px;
  font-size: 11px;
  cursor: pointer;
  &:hover { border-color: $primary-color; color: $primary-color; }
  &.active { border-color: $primary-color; color: $primary-color; background: rgba($primary-color, 0.07); }
}
.pose-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: $spacing-sm;
  min-height: 220px;
  max-height: 460px;
  overflow-y: auto;
}
.pose-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 0;
  border: 1px solid $border-color;
  border-radius: 8px;
  background: $bg-color;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  &:hover { border-color: $primary-color; }
  img { width: 100%; aspect-ratio: 3 / 4; object-fit: cover; display: block; background: #f4f4f4; }
}
.pose-name { padding: 6px 7px 0; font-size: 11px; color: $text-primary; line-height: 1.4; }
.pose-meta { padding: 0 7px 7px; font-size: 10px; color: $text-disabled; line-height: 1.4; }
.pose-empty { grid-column: 1 / -1; text-align: center; padding: 48px 0; color: $text-disabled; font-size: $font-size-sm; }
.pose-pager { display: flex; justify-content: center; margin-top: $spacing-sm; }

@media (max-width: 720px) {
  .pose-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
