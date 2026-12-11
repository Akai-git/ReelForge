<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessageBox, ElMessage } from 'element-plus'
import { View, Delete, Refresh, Download, VideoPlay } from '@element-plus/icons-vue'
import { formatDuration, formatFileSize, formatRelativeTime, getStatusInfo, getTaskTypeLabel } from '@/utils/helpers'
import { mediaUrl, isLocalMedia, removeMedia } from '@/utils/localMedia'
import { downloadGeneratedVideo } from '@/utils/downloadVideo'
import { videoResolution, videoSpecText } from '@/utils/videoSpec'
import { useTaskStore } from '@/stores'
import { videoApi } from '@/utils/api'
import type { VideoCloneTask, VideoCreateTask } from '@/types'
import VideoPlayer from './VideoPlayer.vue'

const props = defineProps<{
  task: VideoCloneTask | VideoCreateTask
  type: 'clone' | 'create'
}>()
const emit = defineEmits<{
  retry: [task: VideoCloneTask | VideoCreateTask]
  /** 用户已确认删除：立刻停前端流程，不等后端 404/200 回来 */
  deleting: [task: VideoCloneTask | VideoCreateTask]
  /** 删除成功后通知父级：清掉工作台残留，不能继续显示「分析中」 */
  deleted: [task: VideoCloneTask | VideoCreateTask]
  /** 后端删除失败、任务被回滚回列表：父级可恢复流程标记 */
  deleteFailed: [task: VideoCloneTask | VideoCreateTask]
}>()

const taskStore = useTaskStore()
const showPreview = ref(false)

const statusInfo = computed(() => getStatusInfo(props.task.status))
const parsedInfo = computed(() => (props.task as VideoCloneTask).parsedInfo)
const isProcessing = computed(() => ['pending', 'parsing', 'analyzing', 'scripting', 'generating', 'processing', 'training', 'ready'].includes(props.task.status))
const isCompleted = computed(() => props.task.status === 'completed')
const isFailed = computed(() => props.task.status === 'failed')
const video = computed(() => props.task.generatedVideo)
const failureReason = computed(() => (props.task as any).errorMessage || '任务失败，请重试')
const createTask = computed(() => props.task as VideoCreateTask)
/** 进行中也能看到本次出片规格，不必等成片；旧任务字段缺失时按画幅兜底 */
const specText = computed(() => videoSpecText({
  duration: (props.task as VideoCloneTask).duration || createTask.value.duration || video.value?.duration,
  ratio: createTask.value.ratio || (props.task as VideoCloneTask).ratio,
  width: createTask.value.width,
  height: createTask.value.height,
  resolution: video.value?.resolution,
}))
const resolutionText = computed(() => videoResolution({
  resolution: video.value?.resolution,
  width: createTask.value.width,
  height: createTask.value.height,
  ratio: createTask.value.ratio || (props.task as VideoCloneTask).ratio,
}))

/** 后端解析结果字段可能缺失或不是数组，展示时统一归一化 */
const arrayLength = (value: unknown): number => (Array.isArray(value) ? value.length : 0)

function handleRetry() {
  emit('retry', props.task)
}

function handleDownload() {
  if (video.value) void downloadGeneratedVideo(video.value)
}

async function handleDelete() {
  try {
    await ElMessageBox.confirm(
      isProcessing.value
        ? '这个任务还在运行，删除会中止它并清掉进度，确定删除吗？'
        : '确定删除这个任务及其生成的视频吗？',
      '删除确认',
      { type: 'warning' },
    )
  } catch {
    return
  }
  // 先停流程再等接口：以前要等 DELETE 返回才通知父级，分析请求在这几百毫秒里
  // 继续推进度、回写状态，用户就会看到「已删除但仍显示分析中」
  emit('deleting', props.task)
  if (video.value && isLocalMedia(video.value.url)) await removeMedia(video.value.url)
  // 必须等后端结果再提示：以前不 await，删除失败也会先弹「已删除」，
  // 紧接着又弹「删除失败」——用户只会觉得「删了还在」
  const ok = props.type === 'clone'
    ? await taskStore.removeCloneTask(props.task.id)
    : await taskStore.removeCreateTask(props.task.id)
  if (!ok) {
    emit('deleteFailed', props.task)
    return
  }
  ElMessage.success('已删除')
  emit('deleted', props.task)
  if (video.value) {
    videoApi.deleteVideo(video.value.id).catch(() => ElMessage.warning('视频文件删除失败，记录已删除'))
  }
}
</script>

<template>
  <div class="task-card card">
    <div class="card-header flex-between">
      <div class="task-header-info">
        <div class="flex gap-sm items-center">
          <ElTag :type="statusInfo.type" size="small" effect="dark">{{ statusInfo.label }}</ElTag>
          <ElTag v-if="type === 'create'" size="small" type="info" effect="dark">
            {{ getTaskTypeLabel((task as VideoCreateTask).type) }}
          </ElTag>
        </div>
        <p class="task-title" v-if="type === 'clone'">{{ (task as VideoCloneTask).title }}</p>
        <p class="task-title" v-else>{{ (task as VideoCreateTask).input?.productUrl || '商品链接创作' }}</p>
      </div>
      <div class="task-time">{{ formatRelativeTime(task.createdAt) }}</div>
    </div>

    <div class="card-body">
      <div class="task-progress-section">
        <div class="flex-between mb-sm">
          <span class="progress-label">处理进度</span>
          <span class="progress-value">{{ task.progress }}%</span>
        </div>
        <ElProgress
          :percentage="task.progress"
          :status="isProcessing ? 'warning' : (isCompleted ? 'success' : (isFailed ? 'exception' : ''))"
          :stroke-width="8"
          :show-text="false"
          class="task-progress-bar"
        />
        <p v-if="isProcessing" class="progress-message">{{ statusInfo.label }}… 正在处理中</p>
        <p v-if="specText" class="progress-message spec timecode">{{ specText }}</p>
        <p v-if="isFailed" class="progress-message error" :title="failureReason">
          {{ failureReason }}
        </p>
      </div>

      <div v-if="type === 'clone' && parsedInfo" class="parsed-info mt-md">
        <h4 class="font-medium mb-sm">解析结果预览</h4>
        <div class="info-grid">
          <div class="info-item"><span class="info-label">勾子</span><span class="info-value">{{ arrayLength(parsedInfo.hooks) }}</span></div>
          <div class="info-item"><span class="info-label">卖点</span><span class="info-value">{{ arrayLength(parsedInfo.sellingPoints) }}</span></div>
          <div class="info-item"><span class="info-label">人群</span><span class="info-value">{{ arrayLength(parsedInfo.targetAudience) }}</span></div>
          <div class="info-item"><span class="info-label">痛点</span><span class="info-value">{{ arrayLength(parsedInfo.painPoints) }}</span></div>
        </div>
      </div>

      <div v-if="video" class="generated-video mt-md">
        <button class="video-thumb" @click="showPreview = true">
          <video :src="mediaUrl(video.url)" :poster="video.thumbnail" muted preload="metadata" />
          <span class="play-badge"><ElIcon><VideoPlay /></ElIcon></span>
        </button>
        <div class="video-meta">
          <span>{{ formatDuration(video.duration) }}</span>
          <span>{{ formatFileSize(video.size) }}</span>
          <span>{{ resolutionText }}</span>
          <ElTag v-if="video.hasSubtitle" size="small" type="success">含字幕</ElTag>
        </div>
      </div>
    </div>

    <div class="card-footer flex-between">
      <div class="task-actions">
        <ElButton v-if="video" size="small" @click="showPreview = true">
          <ElIcon><View /></ElIcon><span>预览</span>
        </ElButton>
        <ElButton v-if="video" size="small" type="primary" @click="handleDownload">
          <ElIcon><Download /></ElIcon><span>下载</span>
        </ElButton>
        <ElButton v-if="isFailed" size="small" type="success" @click="handleRetry">
          <ElIcon><Refresh /></ElIcon><span>重试</span>
        </ElButton>
        <ElButton size="small" type="danger" @click="handleDelete"><ElIcon><Delete /></ElIcon></ElButton>
      </div>
    </div>

    <el-dialog append-to-body v-model="showPreview" title="视频预览" width="90%" fullscreen destroy-on-close>
      <VideoPlayer v-if="video" :src="video.url" :show-subtitle="video.hasSubtitle" />
      <template #footer>
        <el-button @click="showPreview = false">关闭</el-button>
        <el-button type="primary" @click="handleDownload"><el-icon><Download /></el-icon>下载</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.task-card { transition: all $transition-normal; }
.task-header-info { flex: 1; min-width: 0; }
.task-title {
  margin: $spacing-xs 0 0 0; font-size: $font-size-base; font-weight: $font-weight-medium;
  color: $text-primary; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.task-time { font-size: $font-size-xs; color: $text-disabled; white-space: nowrap; margin-left: $spacing-md; }
.progress-label { font-size: $font-size-sm; color: $text-secondary; }
.progress-value { font-size: $font-size-sm; font-weight: $font-weight-medium; color: $primary-light; }
.task-progress-bar { margin-bottom: $spacing-sm; }
.progress-message { font-size: $font-size-xs; color: $text-secondary; margin: 0;
  &.error { color: $danger-color; }
  &.spec { color: $text-secondary; margin-top: 4px; font-family: $font-mono; font-size: 11px; }
}
.parsed-info { padding-top: $spacing-md; border-top: 1px solid $border-color; }
.info-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(100px, 1fr)); gap: $spacing-sm; }
.info-item { display: flex; flex-direction: column; gap: $spacing-xs; }
.info-label { font-size: $font-size-xs; color: $text-disabled; }
.info-value { font-size: $font-size-md; font-weight: $font-weight-medium; color: $text-primary; font-variant-numeric: tabular-nums; }
.generated-video { padding-top: $spacing-md; border-top: 1px solid $border-color; }
.video-thumb {
  position: relative; display: block; width: 100%; aspect-ratio: 16 / 9; border-radius: $radius-md;
  overflow: hidden; background: #000; cursor: pointer;
  video { width: 100%; height: 100%; object-fit: cover; display: block; }
  &:hover .play-badge { opacity: 1; transform: scale(1); }
}
.play-badge {
  position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%) scale(0.8); opacity: 0;
  width: 56px; height: 56px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
  background: rgba(var(--app-primary-rgb), 0.85); color: #fff; font-size: 26px; transition: all $transition-fast;
}
.video-meta { display: flex; flex-wrap: wrap; gap: $spacing-md; padding: $spacing-sm 0 0; color: $text-secondary; font-size: $font-size-xs; }
.task-actions { display: flex; align-items: center; gap: $spacing-xs; flex-wrap: wrap; }
</style>
