<script setup lang="ts">
import { computed, ref } from 'vue'
import { ChatDotRound } from '@element-plus/icons-vue'
import { FEISHU_PLATFORMS, FEISHU_PLATFORM_NAMES } from '@/constants/feishu'
import { videoSpecText } from '@/utils/videoSpec'
import type { AutomationRun, PublishPlatformId } from '@/types'
import { metaOf, timeOf } from './useRunStatus'

const props = defineProps<{
  previewRun: AutomationRun | null
}>()

const specText = computed(() => {
  const run = props.previewRun
  if (!run) return ''
  return videoSpecText({ duration: (run as any).videoDuration, ratio: (run as any).videoRatio })
})

const emit = defineEmits<{
  (e: 'approve', run: AutomationRun): void
  (e: 'reject', run: AutomationRun): void
  (e: 'begin-generate', runId: string): void
  (e: 'toggle-target', runId: string, platform: PublishPlatformId): void
  (e: 'open-avatar-picker', runId: string): void
}>()

const platformName = FEISHU_PLATFORM_NAMES

const previewVisible = ref(false)
</script>

<template>
  <section class="panel card-panel">
    <div class="section-head">
      <div>
        <div class="section-title"><el-icon><ChatDotRound /></el-icon>飞书卡片预览</div>
        <p class="section-sub">群内收到的消息，可点按钮体验</p>
      </div>
    </div>

    <div v-if="previewRun" class="feishu-card">
      <div class="fc-head">
        <div class="fc-avatar"><img class="fc-avatar-img" src="/brand/mark.png" alt="ReelForge" /></div>
        <div class="fc-head-text">
          <span class="fc-app">ReelForge 机器人</span>
          <span class="fc-tag">卡片消息</span>
        </div>
        <span class="fc-time">{{ timeOf(previewRun.updatedAt) }}</span>
      </div>

      <div class="fc-title">
        <span>AI 成片待确认</span>
        <span :class="['chip', metaOf(previewRun.status).tone]">
          {{ metaOf(previewRun.status).label }}
        </span>
      </div>

      <div class="fc-body">
        <img
          class="fc-cover"
          :src="previewRun.coverUrl"
          alt="成片封面"
          @click="previewVisible = true"
        />
        <div class="fc-info">
          <div class="fc-name">{{ previewRun.product.title }}</div>
          <div class="fc-price">¥{{ previewRun.product.price }}</div>
          <div class="fc-kv">
            <span>线索</span>
            <b>{{ previewRun.trendKeyword }}</b>
          </div>
          <div class="fc-kv">
            <span>记录</span>
            <b>{{ previewRun.recordId }}</b>
          </div>
          <div v-if="specText" class="fc-kv">
            <span>规格</span>
            <b class="timecode">{{ specText }}</b>
          </div>
        </div>
      </div>

      <div class="fc-platforms">
        <span class="fc-platforms-label">发布到</span>
        <button
          v-for="p in FEISHU_PLATFORMS"
          :key="p"
          :class="['fc-plat', { on: previewRun.targets.some((t) => t.platform === p) }]"
          :disabled="previewRun.status !== 'review'"
          @click="emit('toggle-target', previewRun.id, p)"
        >
          {{ platformName[p] }}
        </button>
      </div>

      <div class="fc-avatar-row">
        <span class="fc-avatar-label">人物形象</span>
        <div v-if="previewRun.avatarImage" class="fc-avatar">
          <img :src="previewRun.avatarImage" :alt="previewRun.avatarName" />
          <span class="fc-avatar-name">{{ previewRun.avatarName }}</span>
        </div>
        <span v-else class="fc-avatar-empty">未指定，先去素材库上传形象</span>
        <button class="fc-avatar-btn" @click="emit('open-avatar-picker', previewRun.id)">
          换一个
        </button>
      </div>

      <div class="fc-hook">{{ previewRun.hook }}</div>

      <div class="fc-script">
        <span class="fc-script-label">脚本摘要</span>
        <p>{{ (previewRun.script || '').split('\n')[0] }}</p>
      </div>

      <div class="fc-actions">
        <button
          class="fc-btn primary"
          :disabled="previewRun.status !== 'review'"
          @click="emit('approve', previewRun)"
        >
          保存为草稿
        </button>
        <button
          class="fc-btn"
          :disabled="previewRun.status !== 'review'"
          @click="emit('begin-generate', previewRun.id)"
        >
          换一版
        </button>
        <button
          class="fc-btn danger"
          :disabled="previewRun.status !== 'review'"
          @click="emit('reject', previewRun)"
        >
          驳回
        </button>
      </div>

      <div class="fc-foot">
        <span>记录 {{ previewRun.recordId }}</span>
        <span>v{{ previewRun.version }}</span>
      </div>
    </div>
    <div v-else class="empty-box">
      <p class="text-xs">暂无任务可预览</p>
    </div>
  </section>

  <el-dialog append-to-body v-model="previewVisible" title="成片预览" width="520px">
    <div v-if="previewRun" class="preview-box">
      <img :src="previewRun.coverUrl" alt="成片" />
      <p class="text-sm text-secondary">成片由后端生成，这里先展示封面</p>
    </div>
  </el-dialog>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

/* 状态标签补充色阶：运行中 / 待发布 */
.chip.run {
  color: $primary-color;
  background: rgba(var(--app-primary-rgb), 0.12);
  border-color: rgba(var(--app-primary-rgb), 0.24);
}

.chip.violet {
  color: $accent-color;
  background: rgba(var(--app-accent-rgb), 0.12);
  border-color: rgba(var(--app-accent-rgb), 0.26);
}

/* ---------- 飞书卡片 ---------- */
.card-panel {
  padding: 18px;
}

.feishu-card {
  border-radius: 12px;
  border: 1px solid $border-color;
  background: $bg-elevated;
  overflow: hidden;
  margin-top: 2px;
}

.fc-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  background: rgba(var(--app-primary-rgb), 0.08);
  border-bottom: 1px solid $border-color;
}

.fc-avatar {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  display: grid;
  place-items: center;
  font-size: 11px;
  font-weight: 600;
  color: #fff;
  background: var(--app-primary);
  overflow: hidden;
}
.fc-avatar-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.fc-head-text {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.fc-app {
  font-size: 11px;
  font-weight: 500;
  color: $text-primary;
}

.fc-tag {
  font-size: 9px;
  padding: 1px 5px;
  border-radius: 3px;
  color: $text-secondary;
  background: rgba(128, 140, 170, 0.14);
}

.fc-time {
  margin-left: auto;
  font-size: 10px;
  color: $text-disabled;
  font-family: $font-mono;
}

.fc-title {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 12px 0;
  font-size: $font-size-sm;
  font-weight: 500;
  color: $text-primary;
}

.fc-body {
  display: flex;
  gap: 10px;
  padding: 10px 12px;
}

.fc-cover {
  width: 64px;
  height: 64px;
  border-radius: 8px;
  object-fit: cover;
  flex-shrink: 0;
  cursor: pointer;
}

.fc-platforms {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 12px 10px;
  flex-wrap: wrap;
}

.fc-platforms-label {
  font-size: 10px;
  color: $text-disabled;
  margin-right: 2px;
}

.fc-plat {
  height: 24px;
  padding: 0 9px;
  border-radius: 5px;
  font-size: 11px;
  color: $text-disabled;
  background: transparent;
  border: 1px dashed $border-strong;
  transition: all $transition-fast;

  &.on {
    color: $primary-color;
    background: rgba(var(--app-primary-rgb), 0.12);
    border: 1px solid rgba(var(--app-primary-rgb), 0.34);
  }

  &:hover:not(:disabled) {
    border-color: rgba(var(--app-primary-rgb), 0.5);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.fc-info {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.fc-name {
  font-size: 12px;
  color: $text-primary;
  line-height: 1.35;
}

.fc-price {
  font-size: 14px;
  font-weight: 600;
  font-family: $font-mono;
  color: $danger-color;
}

.fc-kv {
  display: flex;
  gap: 6px;
  font-size: 10px;
  color: $text-secondary;

  span {
    color: $text-disabled;
    flex-shrink: 0;
  }

  b {
    font-weight: 500;
    color: $text-secondary;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.fc-hook {
  margin: 0 12px 8px;
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(var(--app-primary-rgb), 0.07);
  border: 1px solid rgba(var(--app-primary-rgb), 0.28);
  font-size: 11px;
  line-height: 1.6;
  color: $text-secondary;
}

.fc-script {
  margin: 0 12px 10px;

  .fc-script-label {
    font-size: 10px;
    color: $text-disabled;
  }

  p {
    margin: 3px 0 0;
    font-size: 11px;
    color: $text-secondary;
    line-height: 1.6;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
}

.fc-actions {
  display: flex;
  gap: 8px;
  padding: 0 12px 12px;
}

.fc-btn {
  flex: 1;
  height: 30px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  color: $text-primary;
  background: rgba(128, 140, 170, 0.14);
  border: 1px solid $border-color;
  transition: all $transition-fast;

  &:hover:not(:disabled) {
    border-color: rgba(var(--app-primary-rgb), 0.4);
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  &.primary {
    color: #fff;
    background: var(--app-primary);
    border-color: transparent;
  }

  &.danger {
    color: $danger-color;
    background: rgba(var(--app-danger-rgb), 0.1);
    border-color: rgba(var(--app-danger-rgb), 0.24);
  }
}

.fc-foot {
  display: flex;
  justify-content: space-between;
  padding: 8px 12px;
  border-top: 1px solid $border-color;
  font-size: 10px;
  font-family: $font-mono;
  color: $text-disabled;
}

/* ---------- 卡片形象行 ---------- */
.fc-avatar-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px 0;
}

.fc-avatar-label {
  font-size: 11px;
  color: $text-secondary;
}

.fc-avatar {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px 2px 2px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid $border-color;

  img {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    object-fit: cover;
  }
}

.fc-avatar-name {
  font-size: 11px;
  color: $text-primary;
}

.fc-avatar-empty {
  font-size: 11px;
  color: $text-disabled;
}

.fc-avatar-btn {
  margin-left: auto;
  padding: 2px 8px;
  font-size: 11px;
  color: $primary-light;
  background: rgba(var(--app-primary-rgb), 0.1);
  border: 1px solid rgba(var(--app-primary-rgb), 0.24);
  border-radius: 5px;
  cursor: pointer;

  &:hover {
    background: rgba(var(--app-primary-rgb), 0.2);
  }
}

.preview-box {
  display: flex;
  flex-direction: column;
  gap: 12px;

  img {
    width: 100%;
    border-radius: $radius-lg;
  }
}
</style>
