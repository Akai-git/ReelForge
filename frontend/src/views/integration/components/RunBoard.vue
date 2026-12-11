<script setup lang="ts">
import { ref } from 'vue'
import { Timer, Picture, VideoPlay, Check, ArrowDown, Delete } from '@element-plus/icons-vue'
import { FEISHU_PLATFORM_NAMES, videoRatioSize } from '@/constants/feishu'
import type { AutomationRun, PublishPlatformId } from '@/types'
import VideoPlayer from '@/components/common/VideoPlayer.vue'
import { metaOf, shortTime } from './useRunStatus'

defineProps<{
  runs: AutomationRun[]
  pagedRuns: AutomationRun[]
  hasMoreRuns: boolean
  remaining: number
  backfillingId: string
}>()

const emit = defineEmits<{
  (e: 'approve', run: AutomationRun): void
  (e: 'reject', run: AutomationRun): void
  (e: 'regenerate', run: AutomationRun): void
  (e: 'reopen-approval', run: AutomationRun): void
  (e: 'publish', run: AutomationRun, platform: PublishPlatformId): void
  (e: 'auto-backfill', run: AutomationRun): void
  (e: 'cancel', runId: string): void
  (e: 'remove', run: AutomationRun): void
  (e: 'load-more'): void
  (e: 'open-avatar-batch'): void
}>()

const platformName = FEISHU_PLATFORM_NAMES

/**
 * 看片弹窗：以前封面上的播放按钮只是个装饰（没有 click），
 * 人要在平台里确认这条片能不能用，却没有地方能播——只能去飞书点外链。
 */
const playing = ref<AutomationRun | null>(null)

/** GMV 没有后端回收数据时显示占位符，不显示假的 ¥0 */
function gmvOf(run: AutomationRun) {
  const stats = run.targets.find((t) => t.stats)?.stats
  return stats?.gmv != null ? `¥${stats.gmv.toLocaleString()}` : '—'
}

function targetProgress(run: AutomationRun) {
  const done = run.targets.filter((t) => t.url).length
  return `${done}/${run.targets.length}`
}

function pendingTargets(run: AutomationRun) {
  return run.targets.filter((t) => !t.url)
}

/** 规格 + 耗时：审核的人要知道「这是几秒、多少像素、什么画幅、生成等了多久」 */
function specOf(run: AutomationRun) {
  const parts: string[] = []
  if (run.videoDuration) parts.push(`${run.videoDuration} 秒`)
  if (run.videoRatio) {
    const size = videoRatioSize(String(run.videoRatio))
    parts.push(`${run.videoRatio} ${size.width}×${size.height}`)
  }
  const ms = Number(run.generateElapsedMs || 0)
  if (ms > 0) {
    parts.push(ms < 60000
      ? `生成耗时 ${Math.max(1, Math.round(ms / 1000))} 秒`
      : `生成耗时 ${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`)
  }
  return parts.join(' · ')
}
</script>

<template>
  <section class="panel board">
    <div class="section-head">
      <div>
        <div class="section-title"><el-icon><Timer /></el-icon>运行看板</div>
        <p class="section-sub">一条记录对应一张飞书卡片</p>
      </div>
      <div class="board-acts">
        <el-button size="small" text :icon="Picture" @click="emit('open-avatar-batch')">
          批量指定形象
        </el-button>
        <span class="chip muted">{{ runs.length }} 条记录</span>
      </div>
    </div>

    <div v-if="!runs.length" class="empty-box">
      <el-icon class="empty-icon"><Timer /></el-icon>
      <p>还没有跑过任务</p>
      <p class="text-xs">点右上角「运行一次」开始</p>
    </div>

    <div v-else class="run-list">
      <article
        v-for="run in pagedRuns"
        :key="run.id"
        :class="['run-card', `s-${metaOf(run.status).tone}`]"
      >
        <div class="run-cover">
          <img :src="run.coverUrl" :alt="run.product.title" />
          <span v-if="run.avatarImage" class="cover-avatar" :title="`形象：${run.avatarName}`">
            <img :src="run.avatarImage" :alt="run.avatarName" />
          </span>
          <span v-if="run.status === 'generating'" class="cover-mask">
            {{ run.progress }}%
          </span>
          <button v-else-if="run.videoUrl" class="cover-play" type="button" @click="playing = run">
            <el-icon><VideoPlay /></el-icon>
          </button>
        </div>

        <div class="run-body">
          <div class="run-head">
            <span class="run-title">{{ run.product.title }}</span>
            <span :class="['chip', metaOf(run.status).tone]">{{ metaOf(run.status).label }}</span>
          </div>

          <div class="run-meta">
            <span class="meta-k">线索</span>
            <span class="meta-v">{{ run.trendKeyword }}</span>
            <span class="meta-sep">·</span>
            <span class="meta-k">热度</span>
            <span class="meta-v num">{{ (run.trendHeat ?? 0).toLocaleString() }}</span>
            <span class="meta-sep">·</span>
            <span class="meta-k">来源</span>
            <span class="meta-v">{{ run.product.shop }} ¥{{ run.product.price }}</span>
          </div>

          <div v-if="run.status === 'review'" class="run-hint">
            卡片已推送，待确认存草稿
            <span v-if="run.cardMessageId" class="hint-code">{{ run.cardMessageId }}</span>
          </div>
          <div v-else-if="run.status === 'expired'" class="run-hint">
            审批超时，成片未发布；可「再次发送」或重新生成
          </div>
          <!-- 成片已经有了才失败：卡在推卡/发布接口上，重发一次卡再确认比重跑视频划算 -->
          <div v-else-if="run.status === 'failed' && run.videoUrl" class="run-hint err">
            视频已生成，后续失败：{{ run.errorMessage || '接口报错' }}；成片保留，可再次发送
          </div>
          <div v-else-if="run.errorMessage" class="run-hint err">{{ run.errorMessage }}</div>
          <!-- 卡片本身没发出去：人根本没收到，不能只在日志里躺一条 -->
          <div v-if="run.cardError" class="run-hint err">
            审批卡发送失败：{{ run.cardError }}；可「再次发送」
          </div>
          <div v-if="specOf(run)" class="run-hint spec">{{ specOf(run) }}</div>

          <div class="run-bar">
            <div class="bar-fill" :style="{ width: `${run.progress}%` }" />
          </div>

          <div class="run-foot">
            <div class="run-targets">
              <span
                v-for="t in run.targets"
                :key="t.platform"
                :class="['plat', { live: !!t.url }]"
              >
                {{ platformName[t.platform] }}
                <el-icon v-if="t.url"><Check /></el-icon>
              </span>
              <span v-if="run.status === 'done'" class="run-stat num">
                {{ targetProgress(run) }} · GMV {{ gmvOf(run) }}
              </span>
            </div>

            <div class="run-actions">
              <template v-if="run.status === 'review'">
                <el-button size="small" text @click="emit('reopen-approval', run)">
                  再次发送
                </el-button>
                <el-button size="small" text @click="emit('regenerate', run)">
                  重新生成
                </el-button>
                <el-button size="small" text @click="emit('reject', run)">
                  驳回
                </el-button>
                <el-button size="small" type="primary" @click="emit('approve', run)">
                  保存为草稿
                </el-button>
              </template>
              <template v-else-if="run.status === 'expired'">
                <el-button
                  v-if="run.videoUrl"
                  size="small"
                  type="primary"
                  @click="emit('reopen-approval', run)"
                >
                  再次发送
                </el-button>
                <el-button size="small" text @click="emit('regenerate', run)">
                  重新生成
                </el-button>
              </template>
              <template v-else-if="run.status === 'publishing'">
                <el-button
                  size="small"
                  type="primary"
                  :loading="backfillingId === run.id"
                  @click="emit('auto-backfill', run)"
                >
                  自动获取链接
                </el-button>
                <el-dropdown trigger="click" @command="(p: PublishPlatformId) => emit('publish', run, p)">
                  <el-button size="small" text>
                    手动回填
                    <el-icon class="el-icon--right"><ArrowDown /></el-icon>
                  </el-button>
                  <template #dropdown>
                    <el-dropdown-menu>
                      <el-dropdown-item
                        v-for="t in pendingTargets(run)"
                        :key="t.platform"
                        :command="t.platform"
                      >
                        {{ platformName[t.platform] }}
                      </el-dropdown-item>
                    </el-dropdown-menu>
                  </template>
                </el-dropdown>
              </template>
              <template v-else-if="run.status === 'failed'">
                <!-- 成片已经出来的失败（推卡/发布接口报错）：重发卡片比重跑一遍视频划算 -->
                <el-button
                  v-if="run.videoUrl"
                  size="small"
                  type="primary"
                  @click="emit('reopen-approval', run)"
                >
                  再次发送
                </el-button>
                <el-button size="small" text @click="emit('regenerate', run)">重新生成</el-button>
              </template>
              <el-button
                v-else-if="run.status === 'generating'"
                size="small"
                text
                @click="emit('cancel', run.id)"
              >
                中止
              </el-button>
              <span v-else-if="run.status === 'done'" class="run-time">{{ shortTime(run.updatedAt) }}</span>
              <span v-else class="run-time">{{ shortTime(run.updatedAt) }}</span>

              <!-- 删除：清理跑错/验证性质的记录；执行中的不给删（后端任务还在跑） -->
              <el-button
                class="run-del"
                size="small"
                text
                :icon="Delete"
                title="删除这条记录"
                :disabled="run.status === 'generating' || run.status === 'publishing'"
                @click="emit('remove', run)"
              />
            </div>
          </div>
        </div>
      </article>

      <el-button
        v-if="hasMoreRuns"
        class="load-more-btn"
        size="small"
        text
        @click="emit('load-more')"
      >
        加载更多（还有 {{ remaining }} 条）
        <el-icon><ArrowDown /></el-icon>
      </el-button>
    </div>

    <!-- 看片：确认这条成片能不能用，再决定保存草稿 / 重新生成 -->
    <el-dialog
      :model-value="!!playing"
      :title="playing ? `成片预览 · ${playing.product.title}` : '成片预览'"
      width="420px"
      align-center
      @update:model-value="(v: boolean) => { if (!v) playing = null }"
    >
      <div v-if="playing" class="play-dialog">
        <VideoPlayer :src="playing.videoUrl || ''" />
        <div class="play-meta">
          <span>{{ specOf(playing) }}</span>
        </div>
      </div>
    </el-dialog>
  </section>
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

.board {
  padding: 18px;
}

.run-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 4px;
}

.load-more-btn {
  align-self: center;
  margin-top: 4px;
  color: $text-secondary;
}

.run-card {
  display: flex;
  gap: 14px;
  padding: 12px;
  border: 1px solid $border-color;
  border-radius: $radius-lg;
  background: rgba(255, 255, 255, 0.015);
  transition: border-color $transition-normal, transform $transition-normal;

  &:hover {
    border-color: rgba(var(--app-primary-rgb), 0.3);
  }

  &.s-warn {
    border-color: rgba(var(--app-warning-rgb), 0.3);
  }

  &.s-err {
    border-color: rgba(var(--app-danger-rgb), 0.3);
  }
}

.run-cover {
  position: relative;
  width: 76px;
  height: 76px;
  border-radius: $radius-md;
  overflow: hidden;
  flex-shrink: 0;
  background: #000;

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
}

.cover-mask {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: rgba(4, 6, 12, 0.62);
  font-family: $font-mono;
  font-size: $font-size-xs;
  color: #fff;
}

.cover-play {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: #fff;
  background: rgba(4, 6, 12, 0.28);
  font-size: 20px;
  transition: background $transition-fast;

  &:hover {
    background: rgba(4, 6, 12, 0.12);
  }
}

.run-body {
  flex: 1;
  min-width: 0;
}

.run-head {
  display: flex;
  align-items: center;
  gap: 8px;
  justify-content: space-between;
}

.run-title {
  font-size: $font-size-sm;
  font-weight: 500;
  color: $text-primary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.run-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 5px;
  font-size: 11px;
  color: $text-secondary;
  flex-wrap: wrap;
}

.meta-k {
  color: $text-disabled;
}

.meta-v {
  color: $text-secondary;
}

.meta-sep {
  color: $text-disabled;
  margin: 0 2px;
}

.run-hint {
  margin-top: 6px;
  font-size: 11px;
  color: $text-secondary;

  &.err {
    color: $danger-color;
  }

  /* 规格行：比状态提示弱一档，不抢注意力但一直可见 */
  &.spec {
    color: $text-disabled;
    font-family: $font-mono;
    font-size: 10px;
  }
}

.hint-code {
  font-family: $font-mono;
  font-size: 10px;
  color: $text-disabled;
  margin-left: 6px;
}

.run-bar {
  margin-top: 8px;
  height: 3px;
  border-radius: 999px;
  background: rgba(var(--app-primary-rgb), 0.1);
  overflow: hidden;
}

.bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--app-primary);
  transition: width 0.6s ease;
}

.run-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 9px;
  flex-wrap: wrap;
}

.run-targets {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.plat {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  padding: 1px 7px;
  border-radius: 4px;
  color: $text-secondary;
  background: rgba(128, 140, 170, 0.1);
  border: 1px solid transparent;

  &.live {
    color: $success-color;
    background: rgba(var(--app-success-rgb), 0.1);
    border-color: rgba(var(--app-success-rgb), 0.2);
  }
}

.run-stat {
  font-size: 10px;
  color: $text-secondary;
}

.run-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

.run-time {
  font-size: 10px;
  color: $text-disabled;
  font-family: $font-mono;
}

/* 删除按钮：常驻但低调，hover 变danger，避免误点也避免看不见 */
.run-del {
  margin-left: 2px;
  color: $text-disabled;
  padding: 0 4px;

  &:hover:not(.is-disabled) {
    color: $danger-color;
  }
}

/* ---------- 看片弹窗 ---------- */
.play-dialog { display: flex; flex-direction: column; gap: 8px; }
.play-meta { font-size: $font-size-xs; color: $text-secondary; text-align: center; }

/* ---------- 看板操作 ---------- */
.board-acts {  display: flex;
  align-items: center;
  gap: 4px;
}

.cover-avatar {
  position: absolute;
  right: 6px;
  bottom: 6px;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  overflow: hidden;
  border: 1.5px solid rgba(255, 255, 255, 0.55);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
}
</style>
