<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { ElButton, ElIcon, ElMessage, ElSlider, ElTooltip } from 'element-plus'
import {
  VideoPlay,
  VideoPause,
  FullScreen,
  Mute,
  Setting,
  ChatDotSquare,
  Refresh,
} from '@element-plus/icons-vue'
import { mediaUrl } from '@/utils/localMedia'

interface Props {
  src: string
  poster?: string
  autoPlay?: boolean
  showControls?: boolean
  showSubtitle?: boolean
  subtitleUrl?: string
}

const props = defineProps<Props>()
const emit = defineEmits<{
  play: []
  pause: []
  ended: []
  timeupdate: [currentTime: number, duration: number]
  error: [error: Event]
}>()

const videoRef = ref<HTMLVideoElement | null>(null)
const resolvedSrc = computed(() => mediaUrl(props.src))
const isPlaying = ref(false)
const currentTime = ref(0)
const duration = ref(0)
const volume = ref(1)
const isMuted = ref(false)
const isFullscreen = ref(false)
const showSettings = ref(false)
const playbackRate = ref(1)
const showSubtitle = ref(props.showSubtitle || false)

// 父组件后续切换 prop 时同步本地开关，避免只取初始化快照
watch(() => props.showSubtitle, (value) => {
  showSubtitle.value = !!value
})

const playbackRates = [0.5, 0.75, 1, 1.25, 1.5, 2]

onMounted(() => {
  // 全屏事件在 document 上派发，容器上的监听收不到
  document.addEventListener('fullscreenchange', onFullscreenChange)
  if (videoRef.value) {
    videoRef.value.volume = volume.value
    if (props.autoPlay) {
      videoRef.value.play().catch(() => {})
    }
  }
})

onUnmounted(() => {
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  if (document.fullscreenElement) {
    void document.exitFullscreen()
  }
})

function handleLoadedMetadata() {
  duration.value = videoRef.value?.duration || 0
}

function handleTimeUpdate() {
  if (videoRef.value) {
    currentTime.value = videoRef.value.currentTime
    emit('timeupdate', currentTime.value, duration.value)
  }
}

function handlePlay() {
  isPlaying.value = true
  emit('play')
}

function handlePause() {
  isPlaying.value = false
  emit('pause')
}

function handleEnded() {
  isPlaying.value = false
  emit('ended')
}

function handleError(event: Event) {
  emit('error', event)
}

function togglePlay() {
  if (!videoRef.value) return
  if (isPlaying.value) {
    videoRef.value.pause()
  } else {
    // 浏览器自动播放策略可能拒绝 play()，不 catch 会变成未处理的 Promise rejection
    void videoRef.value.play().catch(() => {
      ElMessage.warning('浏览器拦截了自动播放，请再点一次播放')
    })
  }
}

function handleSeekChange(value: number | number[]) {
  const time = Array.isArray(value) ? value[0] : value
  if (videoRef.value) {
    videoRef.value.currentTime = time
  }
}

function handleVolumeChange(value: number | number[]) {
  const vol = Array.isArray(value) ? value[0] : value
  volume.value = vol
  if (videoRef.value) {
    videoRef.value.volume = vol
    isMuted.value = vol === 0
  }
}

function toggleMute() {
  if (!videoRef.value) return
  if (isMuted.value) {
    videoRef.value.volume = volume.value
    isMuted.value = false
  } else {
    videoRef.value.volume = 0
    isMuted.value = true
  }
}

function handleRateChange(rate: number) {
  playbackRate.value = rate
  if (videoRef.value) {
    videoRef.value.playbackRate = rate
  }
  showSettings.value = false
}

async function toggleFullscreen() {
  if (!videoRef.value) return

  if (!isFullscreen.value) {
    try {
      await videoRef.value.requestFullscreen()
      isFullscreen.value = true
    } catch (e) {
      console.error('Fullscreen request failed:', e)
    }
  } else {
    try {
      await document.exitFullscreen()
      isFullscreen.value = false
    } catch (e) {
      console.error('Exit fullscreen failed:', e)
    }
  }
}

function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`
}

function handleSubtitleToggle() {
  showSubtitle.value = !showSubtitle.value
  if (videoRef.value) {
    const track = videoRef.value.textTracks[0]
    if (track) {
      track.mode = showSubtitle.value ? 'showing' : 'hidden'
    }
  }
}

function onFullscreenChange() {
  isFullscreen.value = !!document.fullscreenElement
}
</script>

<template>
  <div class="video-player-container">
    <video
      ref="videoRef"
      class="video-element"
      :src="resolvedSrc"
      :poster="poster"
      crossorigin="anonymous"
      @loadedmetadata="handleLoadedMetadata"
      @timeupdate="handleTimeUpdate"
      @play="handlePlay"
      @pause="handlePause"
      @ended="handleEnded"
      @error="handleError"
      @dblclick="toggleFullscreen"
      playsinline
    >
      <track
        v-if="props.subtitleUrl"
        kind="subtitles"
        :src="props.subtitleUrl"
        srclang="zh"
        label="中文"
        default
      />
    </video>

    <div class="video-controls" v-show="showControls !== false || isPlaying || isFullscreen">
      <div class="progress-bar-container">
        <ElSlider
          v-model="currentTime"
          :max="duration || 100"
          :show-tooltip="false"
          class="progress-slider"
          @change="handleSeekChange"
        />
        <div class="time-display">
          <span>{{ formatTime(currentTime) }}</span>
          <span>/</span>
          <span>{{ formatTime(duration) }}</span>
        </div>
      </div>

      <div class="controls-bar">
        <div class="controls-left">
          <ElButton class="control-btn" circle size="small" @click="togglePlay">
            <ElIcon><VideoPause v-if="isPlaying" /><VideoPlay v-else /></ElIcon>
          </ElButton>

          <ElButton class="control-btn" circle size="small" @click="handleRateChange(1)">
            <ElIcon><Refresh /></ElIcon>
          </ElButton>

          <ElTooltip content="播放速度" placement="top">
            <ElButton class="control-btn" circle size="small" @click="showSettings = !showSettings">
              <ElIcon><Setting /></ElIcon>
            </ElButton>
          </ElTooltip>

          <div v-show="showSettings" class="settings-panel">
            <div class="setting-item">
              <span>播放速度</span>
              <div class="rate-options">
                <button
                  v-for="rate in playbackRates"
                  :key="rate"
                  :class="['rate-btn', { active: playbackRate === rate }]"
                  @click="handleRateChange(rate)"
                >
                  {{ rate }}x
                </button>
              </div>
            </div>
            <div class="setting-item" v-if="props.subtitleUrl">
              <span>字幕</span>
              <ElButton
                class="control-btn"
                size="small"
                :type="showSubtitle ? 'primary' : ''"
                @click="handleSubtitleToggle"
              >
                <ElIcon><ChatDotSquare /></ElIcon>
                {{ showSubtitle ? '开启' : '关闭' }}
              </ElButton>
            </div>
          </div>
        </div>

        <div class="controls-right">
          <ElTooltip content="音量" placement="top">
            <ElButton class="control-btn" circle size="small" @click="toggleMute">
              <ElIcon>
                <Mute />
              </ElIcon>
            </ElButton>
          </ElTooltip>

          <ElSlider
            v-model="volume"
            :max="1"
            :step="0.1"
            :show-tooltip="false"
            class="volume-slider"
            @change="handleVolumeChange"
            style="width: 80px;"
          />

          <ElButton class="control-btn" circle size="small" @click="toggleFullscreen">
            <ElIcon><FullScreen /></ElIcon>
          </ElButton>
        </div>
      </div>
    </div>

    <div v-if="!src" class="video-placeholder">
      <ElIcon class="placeholder-icon"><VideoPlay /></ElIcon>
      <p>暂无视频</p>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.video-player-container {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  background: #000;
  border-radius: $radius-lg;
  overflow: hidden;
}

.video-element {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}

.video-controls {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  background: linear-gradient(transparent, rgba(0, 0, 0, 0.8));
  padding: $spacing-lg $spacing-md $spacing-md;
  opacity: 0;
  transition: opacity $transition-fast;
}

.video-player-container:hover .video-controls,
.video-player-container:focus-within .video-controls,
.video-controls:hover {
  opacity: 1;
}

.progress-bar-container {
  position: relative;
  margin-bottom: $spacing-sm;
  padding-top: $spacing-md;
}

.progress-slider {
  width: 100% !important;
}

.progress-slider .el-slider__runway {
  height: 4px;
  border-radius: $radius-full;
}

.progress-slider .el-slider__bar {
  height: 4px;
  border-radius: $radius-full;
  background: $primary-color;
}

.progress-slider .el-slider__button {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: $bg-white;
  box-shadow: $shadow-md;
  border: none;
  transform: translate(-7px, -5px);
}

.progress-slider .el-slider__button:hover {
  transform: translate(-7px, -5px) scale(1.2);
}

.time-display {
  position: absolute;
  right: 0;
  top: 0;
  font-size: $font-size-xs;
  color: $bg-white;
  opacity: 0.8;
}

.controls-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.controls-left,
.controls-right {
  display: flex;
  align-items: center;
  gap: $spacing-xs;
}

.control-btn {
  color: $bg-white;
  background: rgba(255, 255, 255, 0.1);
  border: none;

  &:hover {
    background: rgba(255, 255, 255, 0.2);
  }
}

.volume-slider {
  width: 80px !important;
}

.volume-slider .el-slider__runway {
  height: 3px;
}

.volume-slider .el-slider__bar {
  height: 3px;
}

.volume-slider .el-slider__button {
  width: 12px;
  height: 12px;
  transform: translate(-6px, -4.5px);
}

.settings-panel {
  position: absolute;
  bottom: 100%;
  left: 0;
  margin-bottom: $spacing-sm;
  padding: $spacing-md;
  background: $bg-card;
  border-radius: $radius-md;
  box-shadow: $shadow-lg;
  border: 1px solid $border-color;
  min-width: 160px;
  z-index: 10;
  animation: slideUp $transition-fast ease;
}

@keyframes slideUp {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.setting-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: $spacing-xs 0;
  font-size: $font-size-sm;
  color: $text-primary;
  border-bottom: 1px solid $border-color;

  &:last-child {
    border-bottom: none;
  }
}

.rate-options {
  display: flex;
  gap: $spacing-xs;
}

.rate-btn {
  padding: $spacing-xs $spacing-sm;
  font-size: $font-size-xs;
  border: 1px solid $border-color;
  border-radius: $radius-sm;
  background: $bg-white;
  color: $text-secondary;
  cursor: pointer;
  transition: all $transition-fast;

  &.active {
    background: $primary-color;
    border-color: $primary-color;
    color: $bg-white;
  }

  &:hover:not(.active) {
    border-color: $primary-color;
    color: $primary-color;
  }
}

.video-placeholder {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: $text-disabled;
  background: $bg-color;
}

.placeholder-icon {
  font-size: 48px;
  margin-bottom: $spacing-md;
  opacity: 0.5;
}

.video-placeholder p {
  font-size: $font-size-base;
  margin: 0;
}

/* 全屏样式 */
.video-player-container:fullscreen {
  max-width: none;
  max-height: none;
  width: 100vw;
  height: 100vh;
  border-radius: 0;
  z-index: 9999;
}

/* 字幕样式 */
video::cue {
  background: rgba(0, 0, 0, 0.7);
  color: $bg-white;
  padding: $spacing-xs $spacing-sm;
  border-radius: $radius-sm;
  font-size: $font-size-base;
}
</style>