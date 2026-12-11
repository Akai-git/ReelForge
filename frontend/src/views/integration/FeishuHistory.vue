<script setup lang="ts">
import { computed } from 'vue'
import { Promotion, User, Right, Document, Refresh } from '@element-plus/icons-vue'
import { useAppStore } from '@/stores'
import { FEISHU_PLATFORMS, FEISHU_PLATFORM_NAMES } from '@/constants/feishu'
import type { AutomationRun, PublishPlatformId, FeishuBotConfig, FeishuLog } from '@/types'

const props = defineProps<{
  runs: AutomationRun[]
  logs: FeishuLog[]
  config: FeishuBotConfig
}>()

const emit = defineEmits<{
  (e: 'recheck', runId: string, platform: PublishPlatformId): void
  (e: 'backfill-all'): void
  (e: 'go-settings'): void
  (e: 'save-config', payload: Partial<FeishuBotConfig>): void
}>()

const appStore = useAppStore()
const platformName = FEISHU_PLATFORM_NAMES

/** 全部已发布的目标，摊平成监控列表 */
const publishedRows = computed(() =>
  props.runs.flatMap((run) =>
    run.targets
      .filter((t) => !!t.url)
      .map((t) => ({
        runId: run.id,
        title: run.product.title,
        platform: t.platform,
        url: t.url as string,
        stats: t.stats,
        publishedAt: t.publishedAt,
        backfill: t.backfill,
      })),
  ),
)

function accountOf(platform: PublishPlatformId) {
  return appStore.accountOfPlatform(platform)
}

function accountState(platform: PublishPlatformId) {
  const acc = accountOf(platform)
  const st = acc?.session?.status || 'none'
  if (st === 'bound') {
    const d = acc?.session?.expiresAt ? new Date(acc.session.expiresAt) : null
    return { ok: true, text: d ? `已登录 · ${d.getMonth() + 1}-${d.getDate()} 到期` : '已登录' }
  }
  if (st === 'binding') return { ok: false, text: '等待扫码' }
  if (st === 'expired') return { ok: false, text: '已过期' }
  return { ok: false, text: '未登录' }
}

function timeOf(iso: string) {
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false })
}
</script>

<template>
  <div class="main-grid">
    <div class="grid-main">
      <section class="panel monitor-panel">
        <div class="section-head">
          <div>
            <div class="section-title"><el-icon><Promotion /></el-icon>发布监控</div>
            <p class="section-sub">抓回作品链接并校验播放与 GMV</p>
          </div>
          <div class="mon-acts">
            <span class="chip muted">{{ publishedRows.length }} 条已发布</span>
            <el-button size="small" text :icon="Refresh" @click="emit('backfill-all')">
              批量回填
            </el-button>
          </div>
        </div>

        <div class="acc-strip">
          <div class="acc-strip-head">
            <span class="acc-strip-title"><el-icon><User /></el-icon>账号登录态</span>
            <span class="acc-strip-hint">与设置页共用同一份</span>
            <button class="acc-link" @click="emit('go-settings')">
              去设置管理
              <el-icon><Right /></el-icon>
            </button>
            <div class="acc-global">
              <span class="text-xs">自动回填</span>
              <el-switch
                :model-value="config.autoBackfill"
                size="small"
                @update:model-value="(v: any) => emit('save-config', { autoBackfill: !!v })"
              />
            </div>
          </div>
          <div class="acc-cards">
            <div
              v-for="p in FEISHU_PLATFORMS"
              :key="p"
              :class="['acc-card', accountState(p).ok ? 'a-bound' : 'a-none']"
            >
              <span class="acc-badge">{{ platformName[p].slice(0, 1) }}</span>
              <div class="acc-main">
                <div class="acc-name">
                  {{ accountOf(p)?.name || platformName[p] }}
                  <span
                    v-if="accountState(p).ok && accountOf(p)?.autoBackfill !== false"
                    class="acc-auto"
                  >
                    自动
                  </span>
                </div>
                <div class="acc-meta">{{ accountState(p).text }}</div>
              </div>
            </div>
          </div>
        </div>

        <div v-if="!publishedRows.length" class="empty-box">
          <el-icon class="empty-icon"><Promotion /></el-icon>
          <p>还没有发布记录</p>
          <p class="text-xs">确认发布并回填后显示数据</p>
        </div>

        <div v-else class="mon-table">
          <div class="mon-head">
            <span>商品</span>
            <span>平台</span>
            <span>播放</span>
            <span>互动</span>
            <span>GMV</span>
            <span>校验</span>
          </div>
          <div v-for="row in publishedRows" :key="`${row.runId}-${row.platform}`" class="mon-row">
            <div class="mon-prod">
              <span class="mon-title">{{ row.title }}</span>
              <span class="mon-link">
                {{ row.url }}
                <span v-if="row.backfill" :class="['mon-src', row.backfill]">
                  {{ row.backfill === 'session' ? '自动' : '人工' }}
                </span>
              </span>
            </div>
            <span class="mon-plat">{{ platformName[row.platform] }}</span>
            <span class="mon-num num">{{ row.stats?.views?.toLocaleString() ?? '—' }}</span>
            <span class="mon-num num">{{ row.stats?.likes?.toLocaleString() ?? '—' }}</span>
            <span class="mon-num num">
              {{ row.stats?.gmv != null ? `¥${row.stats.gmv.toLocaleString()}` : '—' }}
            </span>
            <button class="mon-check" @click="emit('recheck', row.runId, row.platform)">
              重新校验
            </button>
          </div>
        </div>
      </section>
    </div>

    <aside class="grid-side">
      <section class="panel log-panel">
        <div class="section-head">
          <div class="section-title"><el-icon><Document /></el-icon>事件日志</div>
          <span class="text-xs text-secondary">最近 200 条</span>
        </div>
        <div class="log-list">
          <div v-for="log in logs.slice(0, 24)" :key="log.id" class="log-row">
            <span :class="['log-dot', log.kind]" />
            <span class="log-time num">{{ timeOf(log.at) }}</span>
            <span class="log-msg">{{ log.message }}</span>
          </div>
          <div v-if="!logs.length" class="log-empty">暂无日志，飞书链路开始运行后这里会记录事件</div>
        </div>
      </section>
    </aside>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

/* ---------- 主栅格 ---------- */
.main-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(340px, 1fr);
  gap: $spacing-lg;
  align-items: start;
}

.grid-main,
.grid-side {
  display: flex;
  flex-direction: column;
  gap: $spacing-lg;
  min-width: 0;
}

/* ---------- 发布监控 ---------- */
.monitor-panel {
  padding: 18px;
}

.mon-table {
  margin-top: 2px;
}

.mon-head,
.mon-row {
  display: grid;
  grid-template-columns: minmax(0, 2fr) 64px 74px 60px 84px 82px;
  align-items: center;
  gap: 10px;
}

.mon-head {
  padding: 0 10px 8px;
  font-size: 11px;
  color: $text-disabled;
  border-bottom: 1px solid $border-color;

  span:not(:first-child) {
    text-align: right;
  }
}

.mon-row {
  padding: 9px 10px;
  border-bottom: 1px solid rgba(128, 140, 170, 0.09);
  transition: background $transition-fast;

  &:last-child {
    border-bottom: none;
  }

  &:hover {
    background: rgba(var(--app-primary-rgb), 0.04);
  }
}

.mon-prod {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.mon-title {
  font-size: $font-size-sm;
  color: $text-primary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mon-link {
  font-size: 10px;
  font-family: $font-mono;
  color: $text-disabled;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mon-plat {
  justify-self: start;
  font-size: 10px;
  padding: 1px 7px;
  border-radius: 4px;
  color: $success-color;
  background: rgba(var(--app-success-rgb), 0.1);
  border: 1px solid rgba(var(--app-success-rgb), 0.2);
}

.mon-num {
  justify-self: end;
  font-size: 12px;
  color: $text-secondary;
}

.mon-check {
  justify-self: end;
  height: 24px;
  padding: 0 9px;
  font-size: 11px;
  color: $primary-color;
  background: rgba(var(--app-primary-rgb), 0.1);
  border: 1px solid rgba(var(--app-primary-rgb), 0.22);
  border-radius: 5px;
  transition: all $transition-fast;

  &:hover {
    background: rgba(var(--app-primary-rgb), 0.18);
    border-color: rgba(var(--app-primary-rgb), 0.42);
  }
}

/* ============ 账号托管 ============ */
.mon-acts {
  display: flex;
  align-items: center;
  gap: 6px;
}

.acc-strip {
  margin-bottom: $spacing-md;
  padding: 12px;
  border-radius: $radius-lg;
  border: 1px solid $border-color;
  background: rgba(255, 255, 255, 0.02);
}

.acc-strip-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}

.acc-strip-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: $text-primary;

  .el-icon {
    color: $primary-light;
  }
}

.acc-strip-hint {
  font-size: 11px;
  color: $text-disabled;
}

.acc-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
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

.acc-global {
  display: flex;
  align-items: center;
  gap: 6px;
}

.acc-cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.acc-card {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: $radius-md;
  border: 1px solid $border-color;
  background: rgba(255, 255, 255, 0.02);
  transition: border-color $transition-fast;

  &.a-bound {
    border-color: rgba(var(--app-success-rgb, 16, 185, 129), 0.28);
    background: rgba(var(--app-success-rgb, 16, 185, 129), 0.05);
  }
}

.acc-badge {
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: 7px;
  font-size: 11px;
  font-weight: 600;
  color: $text-secondary;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid $border-color;
}

.a-bound .acc-badge {
  color: $success-color;
  border-color: rgba(var(--app-success-rgb, 16, 185, 129), 0.3);
}

.acc-main {
  flex: 1;
  min-width: 0;
}

.acc-name {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: $text-primary;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.acc-auto {
  padding: 0 4px;
  font-size: 10px;
  color: $cyan-color;
  border: 1px solid rgba(var(--app-cyan-rgb), 0.3);
  border-radius: 4px;
}

.acc-meta {
  margin-top: 2px;
  font-size: 10px;
  color: $text-disabled;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mon-src {
  margin-left: 6px;
  padding: 0 4px;
  font-size: 10px;
  border-radius: 3px;

  &.session {
    color: $cyan-color;
    background: rgba(var(--app-cyan-rgb), 0.1);
  }

  &.manual {
    color: $text-disabled;
    background: rgba(255, 255, 255, 0.05);
  }
}

/* ---------- 日志 ---------- */
.log-panel {
  padding: 18px;
}

.log-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
  max-height: 320px;
  overflow-y: auto;
  margin-top: 2px;
  padding-right: 4px;
}

.log-empty {
  padding: 12px 0;
  text-align: center;
  font-size: 11px;
  color: $text-disabled;
}

.log-row {
  display: flex;
  align-items: baseline;
  gap: 7px;
  font-size: 11px;
  line-height: 1.5;
}

.log-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  flex-shrink: 0;
  background: $text-disabled;
  margin-top: 5px;

  &.state { background: $primary-color; }
  &.card { background: $accent-color; }
  &.adapter { background: $cyan-color; }
  &.human { background: $warning-color; }
  &.system { background: $success-color; }
}

.log-time {
  color: $text-disabled;
  font-size: 10px;
  flex-shrink: 0;
}

.log-msg {
  color: $text-secondary;
  word-break: break-word;
}

@media (max-width: 1200px) {
  .main-grid {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 1280px) {
  .acc-cards {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
