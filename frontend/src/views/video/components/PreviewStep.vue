<script setup lang="ts">
import { computed } from 'vue'
import { VideoPlay, FullScreen, Download, Connection, Promotion } from '@element-plus/icons-vue'
import VideoPlayer from '@/components/common/VideoPlayer.vue'
import ModelSelect from '@/components/common/ModelSelect.vue'
import { formatFileSize } from '@/utils/helpers'
import { downloadGeneratedVideo } from '@/utils/downloadVideo'
import { videoResolution, videoSpecText } from '@/utils/videoSpec'
import { durationSegmentsFor } from '@/utils/modelPresets'
import { useAppStore } from '@/stores'
import type { VideoCreateTask } from '@/types'

const appStore = useAppStore()

const props = defineProps<{
  currentTask: VideoCreateTask | null
  hasResult: boolean
  /** 出片模型：在出片这一步也要能看见并切换，别让人回头找第 1 步 */
  videoModelId: string
}>()

/** 成片规格：后端字段缺失时用任务登记的时长/画幅兜底，刷新后也要看得到 */
function specOf() {
  const task = props.currentTask
  if (!task) return ''
  return videoSpecText({
    duration: task.duration || task.generatedVideo?.duration,
    ratio: task.ratio,
    width: task.width,
    height: task.height,
    resolution: task.generatedVideo?.resolution,
    size: task.generatedVideo?.size,
  })
}

/** 监视器按成片画幅收口，不把 9:16 塞进 16:9 的黑框里 */
const monitorClass = computed(() => {
  const ratio = props.currentTask?.ratio || '9:16'
  return ratio === '16:9' ? 'r-landscape' : ratio === '1:1' ? 'r-square' : 'r-portrait'
})

const generating = computed(() => props.currentTask?.status === 'generating')

/** 左栏的清单：没有成片时也有内容可看，不让半张卡空着 */
const briefRows = computed(() => {
  const task = props.currentTask
  const scenes = task?.script?.scenes?.length || 0
  const chars = task?.script?.script?.length || 0
  return [
    { label: '脚本', value: task?.script?.title || '未命名任务' },
    { label: '分镜', value: scenes ? `${scenes} 镜 · ${chars} 字口播` : '—' },
    { label: '出片规格', value: specOf() || '—', mono: true },
    { label: '人物图 / 音色', value: `${task?.avatarMaterialId ? '已选' : '—'} / ${task?.voiceId ? '已选' : '—'}` },
  ]
})

/**
 * 出片前预检：按所选模型的单段时长能力算要跑几段、大概多久，
 * 并列出缺项。以前点下去才发现没选人物图/音色，白等一轮。
 */
const precheck = computed(() => {
  const task = props.currentTask
  if (!task) return null
  const model = appStore.settings.models.find((m) => m.id === props.videoModelId)
  const { perSegment, segments } = durationSegmentsFor(model, Number(task.duration) || 0)
  const low = Math.max(1, Math.ceil(segments * 1.5))
  const high = Math.max(low + 1, Math.ceil(segments * 4))
  const missing: string[] = []
  if (!task.avatarMaterialId) missing.push('人物图')
  if (!task.voiceId) missing.push('音色')
  if (!props.videoModelId) missing.push('视频模型')
  return { perSegment, segments, low, high, missing }
})

const emit = defineEmits<{
  generate: []
  preview: [url: string]
  prev: []
  next: []
  'update:videoModelId': [value: string]
}>()
</script>

<template>
  <div class="stage-wrap">
    <el-card shadow="never" class="panel">
      <template #header>
        <div class="panel-head">
          <span class="panel-index">03</span><h3>生成与成片</h3>
          <span class="panel-head-note">右侧预览成片</span>
        </div>
      </template>

      <div class="stage-grid">
        <!-- 左：操作 -->
        <div class="stage-controls">
          <p class="panel-hint">生成中可离开页面，任务会继续。</p>
          <ul class="stage-brief">
            <li v-for="row in briefRows" :key="row.label">
              <span>{{ row.label }}</span>
              <b :class="{ timecode: row.mono }">{{ row.value }}</b>
            </li>
          </ul>
          <label class="stage-model">
            <span>本次出片模型</span>
            <ModelSelect
              :model-value="videoModelId"
              type="video"
              placeholder="选择视频生成模型"
              @update:model-value="(v: string) => emit('update:videoModelId', v)"
            />
          </label>
          <div v-if="precheck" :class="['precheck', { warn: precheck.missing.length }]">
            <span>
              预计 {{ precheck.segments }} 段 × {{ precheck.perSegment }}s 视频调用，约 {{ precheck.low }}–{{ precheck.high }} 分钟
            </span>
            <span v-if="precheck.missing.length">还缺：{{ precheck.missing.join('、') }}</span>
            <span v-else>所需素材与模型已就绪</span>
          </div>
          <el-button type="primary" size="large" class="generate-btn" :loading="generating" :disabled="generating" @click="emit('generate')">
            <el-icon><VideoPlay /></el-icon>{{ hasResult ? '重新生成视频' : '生成创作视频' }}
          </el-button>
          <div v-if="generating" class="stage-progress">
            <el-progress :percentage="currentTask?.progress || 0" :stroke-width="6" />
            <p>AI 正在按结构脚本合成视频…</p>
          </div>
          <div v-else-if="hasResult" class="stage-actions">
            <el-button size="small" @click="emit('preview', currentTask!.generatedVideo!.url)">
              <el-icon><FullScreen /></el-icon>全屏预览
            </el-button>
            <el-button size="small" type="primary" plain @click="downloadGeneratedVideo(currentTask!.generatedVideo!)">
              <el-icon><Download /></el-icon>下载
            </el-button>
          </div>
          <p v-else class="stage-idle">脚本已就绪，点上面的按钮开始合成；成片会出现在右侧。</p>
        </div>

        <!-- 右：监视器 -->
        <div class="stage-monitor">
          <div class="monitor-frame" :class="monitorClass">
            <VideoPlayer v-if="hasResult && !generating" :src="currentTask!.generatedVideo!.url" />
            <div v-else class="monitor-idle">
              <el-icon><VideoPlay /></el-icon>
              <span>{{ generating ? '生成中' : '尚无成片' }}</span>
            </div>
          </div>
          <div v-if="hasResult" class="result-meta">
            <span class="timecode">{{ currentTask!.generatedVideo!.duration || currentTask!.duration || 0 }} 秒</span>
            <span>{{ videoResolution({ resolution: currentTask!.generatedVideo!.resolution, width: currentTask!.width, height: currentTask!.height, ratio: currentTask!.ratio }) }}</span>
            <span>{{ formatFileSize(currentTask!.generatedVideo!.size) }}</span>
            <span>{{ currentTask!.generatedVideo!.hasSubtitle ? '含字幕' : '无字幕' }}</span>
          </div>
        </div>
      </div>
    </el-card>

    <div class="step-footer">
      <el-button @click="emit('prev')"><el-icon><Connection /></el-icon>上一步</el-button>
      <el-button type="primary" :disabled="!hasResult" @click="emit('next')">下一步：发布<el-icon><Promotion /></el-icon></el-button>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.panel-hint { margin: 0 0 $spacing-md; font-size: $font-size-xs; color: $text-secondary; line-height: 1.6; }

/* 操作 + 监视器：左宽右窄，监视器贴顶 */
.stage-grid { display: grid; grid-template-columns: minmax(0, 1fr) 250px; gap: $spacing-lg; align-items: start; }
.stage-controls { min-width: 0; }
.stage-monitor { position: sticky; top: $spacing-md; }

/* 左栏清单：四项读数，和右栏监视器同一高度节奏 */
.stage-brief { list-style: none; margin: 0 0 $spacing-lg; padding: 0;
  li { display: flex; align-items: baseline; justify-content: space-between; gap: $spacing-md;
    padding: 7px 0; border-bottom: 1px solid $border-color;
    &:last-child { border-bottom: none; } }
  span { font-size: $font-size-xs; color: $text-secondary; white-space: nowrap; }
  b { font-size: $font-size-sm; font-weight: 500; color: $text-primary; text-align: right;
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } }
/* 出片模型：读数行下方单独一行，标签左、选择器右 */
.stage-model {
  display: flex; align-items: center; gap: $spacing-md;
  margin-bottom: $spacing-md;
  > span { flex-shrink: 0; font-size: $font-size-xs; color: $text-secondary; white-space: nowrap; }
  .model-select { flex: 1; min-width: 0; }
}
.generate-btn { width: 100%; }

.precheck {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
  padding: 7px 10px;
  border-radius: 8px;
  background: rgba(52, 199, 89, 0.08);
  color: $text-secondary;
  font-size: 12px;
  line-height: 1.5;

  &.warn {
    background: rgba(255, 159, 10, 0.1);
    span:last-child { color: $warning-color; }
  }
}
.stage-progress { display: flex; flex-direction: column; gap: $spacing-sm; margin-top: $spacing-md;
  p { margin: 0; font-size: $font-size-xs; color: $text-secondary; } }
.stage-actions { display: flex; gap: $spacing-sm; margin-top: $spacing-md; flex-wrap: wrap; }
.stage-idle { margin: $spacing-md 0 0; font-size: $font-size-xs; color: $text-disabled; }

/* 监视器：深底 + 发丝边，按画幅收口，播放器跟着容器走 */
.monitor-frame {
  position: relative;
  width: 100%;
  overflow: hidden;
  border: 1px solid $border-color;
  border-radius: $radius-md;
  background: #000;

  &.r-portrait { aspect-ratio: 9 / 16; }
  &.r-landscape { aspect-ratio: 16 / 9; }
  &.r-square { aspect-ratio: 1 / 1; }

  :deep(.video-player-container) { height: 100%; aspect-ratio: auto; border-radius: 0; }
}
.monitor-idle { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 6px; color: $text-disabled; font-size: $font-size-xs;
  .el-icon { font-size: 22px; opacity: 0.6; } }

.result-meta { display: flex; flex-wrap: wrap; gap: $spacing-sm; margin-top: $spacing-sm;
  font-size: $font-size-xs; color: $text-secondary; }

.step-footer { display: flex; align-items: center; justify-content: space-between; gap: $spacing-sm;
  margin-top: $spacing-md; padding-top: $spacing-md; border-top: 1px solid $border-color; }
.step-footer .el-button { flex-shrink: 0; }

@media (max-width: 1180px) {
  .stage-grid { grid-template-columns: 1fr; }
  .stage-monitor { position: static; max-width: 260px; }
}
</style>
