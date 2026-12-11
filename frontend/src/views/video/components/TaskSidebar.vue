<script setup lang="ts">
import { computed } from 'vue'
import TaskCard from '@/components/common/TaskCard.vue'
import type { VideoCreateTask, VideoCloneTask } from '@/types'

const props = defineProps<{
  tasks: VideoCreateTask[]
}>()

const filter = defineModel<'all' | 'active' | 'done'>('filter', { default: 'all' })

const emit = defineEmits<{
  view: [task: VideoCloneTask | VideoCreateTask]
  retry: [task: VideoCloneTask | VideoCreateTask]
  deleting: [task: VideoCloneTask | VideoCreateTask]
  deleted: [task: VideoCloneTask | VideoCreateTask]
  deleteFailed: [task: VideoCloneTask | VideoCreateTask]
}>()

/** 创作方式只剩商品链接：不再按类型过滤，历史图片任务也能在这里看到 */
const typedTasks = computed(() => props.tasks)

const ACTIVE_STATUS = ['analyzing', 'awaiting', 'scripting', 'generating']
const activeTasks = computed(() => typedTasks.value.filter((t) => ACTIVE_STATUS.includes(t.status)))

const filteredTasks = computed(() => typedTasks.value.filter((t) => {
  if (filter.value === 'active') return ACTIVE_STATUS.includes(t.status)
  if (filter.value === 'done') return t.status === 'completed'
  return true
}))
</script>

<template>
  <el-card shadow="hover" class="panel task-panel">
    <template #header>
      <div class="panel-head"><h3>创作任务</h3><el-tag size="small">{{ typedTasks.length }}</el-tag></div>
    </template>
    <el-radio-group v-model="filter" size="small" class="task-filter">
      <el-radio-button value="all">全部</el-radio-button>
      <el-radio-button value="active">进行中 {{ activeTasks.length || '' }}</el-radio-button>
      <el-radio-button value="done">已完成</el-radio-button>
    </el-radio-group>
    <div v-if="filteredTasks.length === 0" class="result-empty">暂无任务</div>
    <div v-else class="task-list">
      <TaskCard
        v-for="task in filteredTasks"
        :key="task.id"
        :task="task"
        type="create"
        @view="emit('view', $event)"
        @retry="emit('retry', $event)"
        @deleting="emit('deleting', $event)"
        @deleted="emit('deleted', $event)"
        @delete-failed="emit('deleteFailed', $event)"
      />
    </div>
  </el-card>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.panel { border-radius: $radius-lg; }
.panel-head { display: flex; align-items: center; gap: $spacing-sm; flex-wrap: wrap;
  h3 { margin: 0; font-size: $font-size-base; } }
.task-filter { display: flex; width: 100%; margin-bottom: $spacing-sm; }
.task-list { display: flex; flex-direction: column; gap: $spacing-sm; max-height: calc(100vh - 280px); overflow-y: auto; padding-right: $spacing-xs; }
.result-empty { padding: $spacing-xl; text-align: center; color: $text-disabled; font-size: $font-size-sm; }

@media (max-width: 1024px) {
  .task-list { max-height: 320px; }
}
</style>
