<script setup lang="ts">
import { computed } from 'vue'
import { Promotion, Connection, Refresh, EditPen } from '@element-plus/icons-vue'
import VideoPlayer from '@/components/common/VideoPlayer.vue'
import { formatFileSize } from '@/utils/helpers'
import { videoResolution } from '@/utils/videoSpec'
import type { VideoCreateTask, PublishRecord } from '@/types'

interface PublishCopy { titles: string[]; hashtags: string[]; description: string }

const props = defineProps<{
  currentTask: VideoCreateTask | null
  hasResult: boolean
  publishPlatforms: string[]
  publishing: boolean
  videoPublishRecords: PublishRecord[]
  publishPlatformOptions: { value: string; label: string }[]
  publishStatusType: (status: string) => 'success' | 'danger' | 'warning' | 'info'
  publishStatusLabel: (status: string) => string
  publishCopy: PublishCopy | null
  generatingCopy: boolean
}>()

const publishScheduledAt = defineModel<string>('publishScheduledAt', { default: '' })

/** 成片预览按画幅收口，与第 3 步的监视器同一套 */
const monitorClass = computed(() => {
  const ratio = props.currentTask?.ratio || '9:16'
  return ratio === '16:9' ? 'r-landscape' : ratio === '1:1' ? 'r-square' : 'r-portrait'
})

const emit = defineEmits<{
  togglePlatform: [p: string]
  generateCopy: []
  pickTitle: [title: string]
  publish: []
  prev: []
  reset: []
}>()
</script>

<template>
  <div class="publish-wrap">
    <el-card shadow="never" class="panel">
      <template #header>
        <div class="panel-head">
          <span class="panel-index">04</span><h3>发布到平台</h3>
          <span class="panel-head-note">扫码登录后直接发布</span>
        </div>
      </template>

      <div v-if="hasResult" class="publish-grid">
        <!-- 左：平台与定时 -->
        <div class="publish-form">
          <div class="publish-field">
            <span class="field-label">发布平台<em>可多选</em></span>
            <div class="publish-platforms">
              <button
                v-for="p in publishPlatformOptions"
                :key="p.value"
                class="publish-platform"
                :class="{ active: publishPlatforms.includes(p.value) }"
                @click="emit('togglePlatform', p.value)"
              >
                {{ p.label }}
              </button>
            </div>
          </div>
          <div class="publish-field">
            <span class="field-label">定时发布<em>可选</em></span>
            <el-date-picker
              v-model="publishScheduledAt"
              type="datetime"
              placeholder="默认立即发布"
              size="small"
              format="YYYY-MM-DD HH:mm"
              value-format="YYYY-MM-DDTHH:mm:ss"
              clearable
            />
          </div>
          <div class="publish-field">
            <span class="field-label">发布文案<em>标题 / 话题 / 描述</em></span>
            <el-button size="small" :loading="generatingCopy" @click="emit('generateCopy')">
              <el-icon><EditPen /></el-icon>{{ publishCopy ? '重新生成文案' : '生成发布文案' }}
            </el-button>
            <div v-if="publishCopy" class="copy-result">
              <template v-if="publishCopy.titles.length">
                <div class="copy-line"><span class="copy-label">标题</span>
                  <button v-for="(t, i) in publishCopy.titles" :key="i" class="copy-title" @click="emit('pickTitle', t)">{{ t }}</button>
                </div>
              </template>
              <div v-if="publishCopy.hashtags.length" class="copy-line"><span class="copy-label">话题</span>
                <span class="copy-text">{{ publishCopy.hashtags.map((h) => `#${h.replace(/^#/, '')}`).join(' ') }}</span>
              </div>
              <div v-if="publishCopy.description" class="copy-line"><span class="copy-label">描述</span>
                <span class="copy-text">{{ publishCopy.description }}</span>
              </div>
              <div v-if="!publishCopy.titles.length && !publishCopy.hashtags.length && !publishCopy.description" class="copy-empty">本次未返回文案，请重试或检查模型配置</div>
            </div>
          </div>
          <el-button type="primary" size="large" class="generate-btn" :loading="publishing" :disabled="publishing" @click="emit('publish')">
            <el-icon><Promotion /></el-icon>一键发布
          </el-button>
          <p class="panel-hint publish-hint">扫码登录后可发抖音 / 小红书 / 快手；飞书流程只存草稿。</p>
        </div>

        <!-- 右：成片监视器 -->
        <div class="publish-monitor">
          <div class="monitor-frame" :class="monitorClass">
            <VideoPlayer :src="currentTask!.generatedVideo!.url" />
          </div>
          <div class="result-meta">
            <span class="timecode">{{ currentTask!.generatedVideo!.duration || currentTask!.duration || 0 }} 秒</span>
            <span>{{ videoResolution({ resolution: currentTask!.generatedVideo!.resolution, width: currentTask!.width, height: currentTask!.height, ratio: currentTask!.ratio }) }}</span>
            <span>{{ formatFileSize(currentTask!.generatedVideo!.size) }}</span>
            <span>{{ currentTask!.generatedVideo!.hasSubtitle ? '含字幕' : '无字幕' }}</span>
          </div>
        </div>
      </div>

      <div v-else class="result-empty">还没有可发布的成片，请先完成视频生成</div>
    </el-card>

    <el-card shadow="never" class="panel">
      <template #header>
        <div class="panel-head">
          <h3>发布记录</h3>
          <el-tag size="small" effect="plain">{{ videoPublishRecords.length }}</el-tag>
        </div>
      </template>
      <div v-if="videoPublishRecords.length === 0" class="result-empty">该视频暂无发布记录</div>
      <ul v-else class="publish-record-list">
        <li v-for="rec in videoPublishRecords" :key="rec.id" class="publish-record-item">
          <span class="publish-record-title">{{ rec.videoTitle }}</span>
          <el-tag size="small" effect="plain" :type="publishStatusType(rec.status)">{{ publishStatusLabel(rec.status) }}</el-tag>
          <span class="publish-record-time timecode">{{ rec.scheduledAt ? `定时 ${rec.scheduledAt.slice(0, 16).replace('T', ' ')}` : '即时发布' }}</span>
        </li>
      </ul>
    </el-card>

    <div class="step-footer">
      <el-button @click="emit('prev')"><el-icon><Connection /></el-icon>上一步</el-button>
      <el-button @click="emit('reset')"><el-icon><Refresh /></el-icon>新建任务</el-button>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.panel-hint { margin: 0; font-size: $font-size-xs; color: $text-secondary; line-height: 1.6; }

/* 平台表单 + 成片监视器 */
.publish-grid { display: grid; grid-template-columns: minmax(0, 1fr) 250px; gap: $spacing-lg; align-items: start; }
.publish-form { display: flex; flex-direction: column; gap: $spacing-md; min-width: 0; }
.publish-monitor { position: sticky; top: $spacing-md; }

.publish-field { display: flex; flex-direction: column; gap: 6px; }
.field-label { font-size: $font-size-xs; color: $text-secondary;
  em { font-style: normal; margin-left: 4px; color: $text-disabled; } }

.publish-platforms { display: flex; flex-wrap: wrap; gap: $spacing-sm; }
.publish-platform {
  padding: 5px 12px; border: 1px solid $border-color; border-radius: $radius-md;
  background: $bg-card; color: $text-secondary; font-size: $font-size-sm; cursor: pointer;
  transition: border-color $transition-fast, background $transition-fast, color $transition-fast;
  &:hover { border-color: $border-strong; color: $text-primary; }
  &.active { border-color: $primary-color; background: rgba(var(--app-primary-rgb), 0.08); color: $primary-color; }
}

.generate-btn { width: 100%; }
.publish-hint { padding-top: $spacing-sm; border-top: 1px solid $border-color; }

/* 发布文案结果 */
.copy-result { display: flex; flex-direction: column; gap: 6px; padding: $spacing-sm; border: 1px solid $border-color; border-radius: $radius-md; background: $bg-card; }
.copy-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; font-size: $font-size-xs; }
.copy-label { color: $text-disabled; flex-shrink: 0; min-width: 30px; }
.copy-title { padding: 2px 8px; border: 1px dashed $border-strong; border-radius: $radius-md; background: transparent; color: $primary-color; font-size: $font-size-xs; cursor: pointer; transition: background $transition-fast; &:hover { background: rgba(var(--app-primary-rgb), 0.08); } }
.copy-text { color: $text-primary; line-height: 1.6; word-break: break-all; }
.copy-empty { color: $text-disabled; font-size: $font-size-xs; }

/* 监视器：与第 3 步同一套深底画框 */
.monitor-frame {
  position: relative; width: 100%; overflow: hidden;
  border: 1px solid $border-color; border-radius: $radius-md; background: #000;

  &.r-portrait { aspect-ratio: 9 / 16; }
  &.r-landscape { aspect-ratio: 16 / 9; }
  &.r-square { aspect-ratio: 1 / 1; }

  :deep(.video-player-container) { height: 100%; aspect-ratio: auto; border-radius: 0; }
}
.result-meta { display: flex; flex-wrap: wrap; gap: $spacing-sm; margin-top: $spacing-sm;
  font-size: $font-size-xs; color: $text-secondary; }
.result-empty { padding: $spacing-xl; text-align: center; color: $text-disabled; font-size: $font-size-sm; }

.publish-record-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.publish-record-item {
  display: flex; align-items: center; gap: $spacing-sm; flex-wrap: wrap;
  padding: $spacing-sm 0; border-bottom: 1px solid $border-color;
  &:last-child { border-bottom: none; }
}
.publish-record-title { flex: 1; min-width: 0; font-size: $font-size-sm; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.publish-record-time { color: $text-disabled; }

.step-footer { display: flex; align-items: center; justify-content: space-between; gap: $spacing-sm;
  margin-top: $spacing-md; padding-top: $spacing-md; border-top: 1px solid $border-color; }
.step-footer .el-button { flex-shrink: 0; }

@media (max-width: 1180px) {
  .publish-grid { grid-template-columns: 1fr; }
  .publish-monitor { position: static; max-width: 260px; }
}
</style>
