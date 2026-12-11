<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  Promotion,
  Plus,
  Link,
  CircleCheck,
  Money,
  Delete,
  VideoPlay,
  Refresh,
  Download,
} from '@element-plus/icons-vue'
import PageHeader from '@/components/common/PageHeader.vue'
import MetricCard from '@/components/common/MetricCard.vue'
import { useAppStore } from '@/stores'
import { useRouter } from 'vue-router'
import { growthApi, automationApi } from '@/utils/api'
import { generateId } from '@/utils/helpers'
import type { PublishPlatform, PublishRecord } from '@/types'

const appStore = useAppStore()
const router = useRouter()

/** 网页版发布登录态由 social-auto-upload 服务维护，在设置页「账号登录」里扫码 */
function goAccountSettings() {
  void router.push('/settings#publish-login')
}

// 浏览器发布登录态（抖音/小红书/快手），用于账号矩阵展示
const webLogins = ref<Array<{ id: string; label: string; logged_in: boolean }>>([])
const webLoginError = ref('')
async function loadWebLogins() {
  try {
    const data: any = await growthApi.webLoginInfo()
    webLogins.value = Array.isArray(data?.platforms) ? data.platforms : []
    webLoginError.value = ''
  } catch (error) {
    console.warn('[publish] 网页版登录态探测失败：', error)
    webLogins.value = []
    webLoginError.value = error instanceof Error ? error.message : '发布服务暂不可用'
  }
}
onMounted(loadWebLogins)

// 已下线 TikTok / 视频号（2026-12）；历史记录里若仍有旧平台，渲染处按未知平台兜底
const platformMeta: Record<PublishPlatform, { label: string; tone: string; color: string }> = {
  douyin: { label: '抖音', tone: 'primary', color: '#6b8cff' },
  xiaohongshu: { label: '小红书', tone: 'err', color: '#fb7185' },
  kuaishou: { label: '快手', tone: 'warn', color: '#fbbf24' },
}

const stats = computed(() => {
  const records = appStore.publishRecords
  const published = records.filter((r) => r.status === 'published')
  return {
    connected: webLogins.value.filter((p) => p.logged_in).length,
    published: published.length,
    gmv: published.reduce((s, r) => s + (r.gmv || 0), 0),
    pending: records.filter((r) => ['queued', 'publishing'].includes(r.status)).length,
  }
})

/* ============ 一键分发 ============ */
const dialogOpen = ref(false)

const form = reactive({
  videoId: '',
  platforms: ['douyin'] as PublishPlatform[],
  scheduledAt: '',
})

const availableVideos = computed(() => appStore.generatedVideos)

function openPublish() {
  form.videoId = availableVideos.value[0]?.id || ''
  form.platforms = ['douyin']
  form.scheduledAt = ''
  dialogOpen.value = true
}

function togglePlatform(p: PublishPlatform) {
  const i = form.platforms.indexOf(p)
  if (i === -1) form.platforms.push(p)
  else form.platforms.splice(i, 1)
}

const publishing = ref(false)
const operatingId = ref('')

// 网页版自动化发布平台（抖音/小红书/快手）：扫码登录即可
const WEB_PUBLISH_PLATFORMS: PublishPlatform[] = ['douyin', 'xiaohongshu', 'kuaishou']
// 分发弹窗只列浏览器发布支持的平台；其余平台展示在历史记录标签里
const publishPlatformMeta = Object.fromEntries(
  WEB_PUBLISH_PLATFORMS.map((p) => [p, platformMeta[p]]),
) as Record<PublishPlatform, { label: string; tone: string; color: string }>

async function publish() {
  if (!form.videoId) {
    ElMessage.warning('先选一条已生成的成片')
    return
  }
  if (!form.platforms.length) {
    ElMessage.warning('请选择发布平台')
    return
  }
  const video = availableVideos.value.find((v) => v.id === form.videoId)
  if (!video) {
    ElMessage.warning('这条成片已不在视频库里，刷新后重试')
    return
  }
  publishing.value = true
  let okCount = 0
  try {
    for (const p of form.platforms) {
      // 发布统一走浏览器网页版登录态（social-auto-upload），无需绑定 OAuth 平台账号
      const now = new Date().toISOString()
      const record: PublishRecord = {
        id: generateId('pub_'),
        videoId: video.id,
        videoTitle: video.taskId || '未命名成片',
        platform: p,
        accountId: '',
        status: 'queued',
        scheduledAt: form.scheduledAt || now,
        createdAt: now,
      }
      const saved = await growthApi.publishRecords.create(record) as PublishRecord
      const final = { ...record, ...(saved || {}) }
      appStore.publishRecords.unshift(final)
      // 交给后端分发服务执行（含定时发布）：网页版平台自动走扫码登录态的网页自动化
      await automationApi.publishRecord(final.id, { scheduledAt: final.scheduledAt })
      const index = appStore.publishRecords.findIndex((r) => r.id === final.id)
      if (index !== -1) appStore.publishRecords[index] = { ...appStore.publishRecords[index], status: 'publishing' }
      okCount += 1
    }
    dialogOpen.value = false
    if (okCount) ElMessage.success(`已提交 ${okCount} 个平台的发布任务`)
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    publishing.value = false
  }
}

/* ---------- 记录筛选与批量重试：失败一条条点太慢，先聚合再统一处理 ---------- */
const recordFilter = ref<'all' | 'failed' | 'pending' | 'published'>('all')

const filteredRecords = computed(() => {
  const records = appStore.publishRecords
  if (recordFilter.value === 'all') return records
  if (recordFilter.value === 'pending') return records.filter((r) => ['queued', 'publishing'].includes(r.status))
  return records.filter((r) => r.status === recordFilter.value)
})

const failedCount = computed(() => appStore.publishRecords.filter((r) => r.status === 'failed').length)
const retryingAll = ref(false)

async function retryAllFailed() {
  const failed = appStore.publishRecords.filter((r) => r.status === 'failed')
  if (!failed.length) return ElMessage.info('没有失败记录')
  try {
    await ElMessageBox.confirm(`重新提交 ${failed.length} 条失败记录？平台风控期可能再次失败。`, '批量重试', { type: 'warning' })
  } catch {
    return
  }
  retryingAll.value = true
  let ok = 0
  for (const record of failed) {
    try {
      await automationApi.publishRecord(record.id)
      const index = appStore.publishRecords.findIndex((r) => r.id === record.id)
      if (index !== -1) appStore.publishRecords[index] = { ...appStore.publishRecords[index], status: 'publishing' }
      ok += 1
    } catch { /* 单条失败继续 */ }
  }
  retryingAll.value = false
  ElMessage.success(`已提交 ${ok}/${failed.length} 条`)
}

async function retryRecord(record: PublishRecord) {
  operatingId.value = record.id
  try {
    await automationApi.publishRecord(record.id)
    const index = appStore.publishRecords.findIndex((r) => r.id === record.id)
    if (index !== -1) appStore.publishRecords[index] = { ...appStore.publishRecords[index], status: 'publishing' }
    ElMessage.success('已重新提交发布')
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    operatingId.value = ''
  }
}

async function removeRecord(record: PublishRecord) {
  try {
    await ElMessageBox.confirm(
      `确定删除「${record.videoTitle}」的发布记录吗？删除后不可恢复。`,
      '删除确认',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await growthApi.publishRecords.remove(record.id)
    appStore.publishRecords = appStore.publishRecords.filter((r) => r.id !== record.id)
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  }
}

const statusMeta: Record<PublishRecord['status'], { label: string; tone: string }> = {
  queued: { label: '排队中', tone: 'warn' },
  publishing: { label: '发布中', tone: 'primary' },
  published: { label: '已发布', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
}

/** 导出发布记录为 CSV（带 BOM，Excel 打开中文不乱码） */
function exportRecordsCsv() {
  if (!appStore.publishRecords.length) return ElMessage.info('还没有发布记录可导出')
  const header = ['视频', '平台', '状态', '播放', '点赞', '成交', 'GMV']
  const rows = appStore.publishRecords.map((r) => [
    r.videoTitle,
    platformMeta[r.platform]?.label || r.platform,
    statusMeta[r.status]?.label || r.status,
    r.views || 0,
    r.likes || 0,
    r.orders ?? 0,
    r.gmv || 0,
  ])
  const csv = [header, ...rows]
    .map((cells) => cells.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))
    .join('\n')
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `发布记录_${new Date().toISOString().slice(0, 10)}.csv`
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
  ElMessage.success('发布记录已导出')
}
</script>

<template>
  <div class="page">
    <PageHeader
      title="分发中心"
      subtitle="统一管理账号，一键分发到多平台"
    >
      <template #actions>
        <el-button type="primary" @click="openPublish()">
          <el-icon><Promotion /></el-icon>一键分发
        </el-button>
      </template>
    </PageHeader>

    <el-row :gutter="14" class="mb-lg">
      <el-col :xs="12" :md="8"><MetricCard label="可用平台" :value="stats.connected" :icon="Link" tone="blue" hint="已登录即可分发" /></el-col>
      <el-col :xs="12" :md="8"><MetricCard label="已发布" :value="stats.published" unit="条" :icon="CircleCheck" tone="green" :hint="`${stats.pending} 条待发布`" /></el-col>
      <el-col :xs="12" :md="8"><MetricCard label="累计 GMV" :value="`¥${stats.gmv.toLocaleString()}`" :icon="Money" tone="violet" hint="已发布视频带来" /></el-col>
    </el-row>

    <!-- 账号矩阵：发布侧 cookie 快照，来源与采集是同一次登录（设置页「账号登录」） -->
    <section class="panel account-panel">
      <div class="section-head">
        <div>
          <div class="section-title"><el-icon><Link /></el-icon>可分发账号</div>
          <p class="section-sub">登录一次，采集与发布共用。</p>
        </div>
        <el-button size="small" text @click="loadWebLogins">
          <el-icon><Refresh /></el-icon>刷新
        </el-button>
      </div>
      <el-alert v-if="webLoginError" type="warning" :closable="false" show-icon class="web-login-tip">
        <template #title>发布服务未就绪</template>
        {{ webLoginError }}
      </el-alert>
      <div v-else-if="!webLogins.length" class="empty-box">
        <el-icon class="empty-icon"><Link /></el-icon>
        <p>还没有读取到可用的发布登录态</p>
        <p class="text-xs">在设置页登录一次即可发布</p>
        <el-button size="small" type="primary" class="mt-sm" @click="goAccountSettings">去设置扫码登录</el-button>
      </div>
      <div v-else class="account-grid">
        <div v-for="p in webLogins" :key="p.id" :class="['account-card', { off: !p.logged_in }]">
          <div class="acc-top">
            <span class="acc-avatar" :style="{ background: platformMeta[p.id as PublishPlatform]?.color || '#909399' }">
              {{ p.label?.slice(0, 1) || '?' }}
            </span>
            <div class="acc-info">
              <span class="acc-name">{{ p.label }}</span>
              <span class="acc-handle">采集 + 发布</span>
            </div>
            <span :class="['status-dot', p.logged_in ? 'ok' : '']" />
          </div>
          <div class="acc-session" :class="{ on: p.logged_in }">
            <span :class="['status-dot', p.logged_in ? 'ok' : '']" />
            {{ p.logged_in ? '已登录' : '未登录' }}
          </div>
          <button :class="['acc-btn', { connected: p.logged_in }]" @click="goAccountSettings">
            {{ p.logged_in ? '已登录 · 去管理' : '去设置登录' }}
          </button>
        </div>
      </div>
    </section>

    <!-- 发布记录 -->
    <section class="panel record-panel mt-lg">
      <div class="section-head">
        <div class="section-title"><el-icon><Promotion /></el-icon>发布记录</div>
        <div class="record-head-actions">
          <el-radio-group v-model="recordFilter" size="small">
            <el-radio-button value="all">全部</el-radio-button>
            <el-radio-button value="failed">失败{{ failedCount ? ` (${failedCount})` : '' }}</el-radio-button>
            <el-radio-button value="pending">待发</el-radio-button>
            <el-radio-button value="published">已发</el-radio-button>
          </el-radio-group>
          <el-button v-if="failedCount" size="small" type="danger" plain :loading="retryingAll" @click="retryAllFailed">
            重试失败（{{ failedCount }}）
          </el-button>
          <el-button
            v-if="appStore.publishRecords.length"
            size="small"
            text
            type="primary"
            @click="exportRecordsCsv"
          >
            <el-icon><Download /></el-icon>导出 CSV
          </el-button>
          <el-button size="small" text type="primary" @click="openPublish()">
            <el-icon><Plus /></el-icon>新增发布
          </el-button>
        </div>
      </div>

      <div v-if="!filteredRecords.length" class="empty-box">
        <el-icon class="empty-icon"><Promotion /></el-icon>
        <p>还没有发布记录</p>
        <p class="text-xs">生成视频并分发后，这里显示数据</p>
      </div>

      <div v-else class="record-list">
        <div class="record-head">
          <span>视频</span>
          <span>平台</span>
          <span>状态</span>
          <span class="ta-r">播放</span>
          <span class="ta-r">点赞</span>
          <span class="ta-r">成交</span>
          <span class="ta-r">GMV</span>
          <span></span>
        </div>
        <div v-for="rec in filteredRecords" :key="rec.id" class="record-row">
          <span class="rec-title">{{ rec.videoTitle }}</span>
          <span>
            <span :class="['chip', platformMeta[rec.platform]?.tone || 'muted']">{{ platformMeta[rec.platform]?.label || rec.platform }}</span>
          </span>
          <span>
            <span :class="['chip', statusMeta[rec.status]?.tone || 'muted']">{{ statusMeta[rec.status]?.label || rec.status }}</span>
          </span>
          <span class="ta-r num">{{ rec.views ? rec.views.toLocaleString() : '—' }}</span>
          <span class="ta-r num">{{ rec.likes ? rec.likes.toLocaleString() : '—' }}</span>
          <span class="ta-r num">{{ rec.orders ?? '—' }}</span>
          <span class="ta-r num">{{ rec.gmv ? `¥${rec.gmv.toLocaleString()}` : '—' }}</span>
          <span class="rec-actions">
            <el-button v-if="rec.status === 'failed'" size="small" text :loading="operatingId === rec.id" @click="retryRecord(rec)">
              <el-icon><Refresh /></el-icon>
            </el-button>
            <el-button size="small" text @click="removeRecord(rec)"><el-icon><Delete /></el-icon></el-button>
          </span>
        </div>
      </div>
    </section>

    <!-- 分发弹窗 -->
    <el-dialog append-to-body v-model="dialogOpen" title="一键分发" width="520px" class="publish-dialog" destroy-on-close>
      <div class="field">
        <label>视频</label>
        <el-select v-model="form.videoId" placeholder="选择已生成的成片" filterable style="width: 100%">
          <el-option
            v-for="v in availableVideos"
            :key="v.id"
            :label="`${v.taskId} · ${v.resolution}`"
            :value="v.id"
          />
        </el-select>
        <p class="field-hint" v-if="!availableVideos.length">
          视频库为空，先生成成片再分发
        </p>
      </div>

      <div class="field">
        <label>发布平台</label>
        <div class="pick-list">
          <button
            v-for="(meta, key) in publishPlatformMeta"
            :key="key"
            :class="['pick-item', { active: form.platforms.includes(key as PublishPlatform) }]"
            @click="togglePlatform(key as PublishPlatform)"
          >
            {{ meta.label }}
          </button>
        </div>
      </div>

      <div class="field">
        <label>定时发布（留空立即发布）</label>
        <el-input v-model="form.scheduledAt" type="datetime-local" />
      </div>

      <template #footer>
        <el-button @click="dialogOpen = false">取消</el-button>
        <el-button type="primary" :loading="publishing" @click="publish">
          <el-icon><VideoPlay /></el-icon>提交分发
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.account-panel, .record-panel { padding: $spacing-lg; }

.record-head-actions {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
}

.account-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: $spacing-md;
}

.account-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 12px;
  border: 1px solid $border-color;
  background: rgba(var(--app-primary-rgb), 0.02);
  transition: all $transition-fast;

  &:hover { border-color: rgba(var(--app-primary-rgb), 0.34); }

  &.off { opacity: 0.62; }
}

.acc-top {
  display: flex;
  align-items: center;
  gap: 10px;
}

.acc-avatar {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  display: grid;
  place-items: center;
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  flex-shrink: 0;
  opacity: 0.9;
}

.acc-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
  line-height: 1.3;
}

.acc-name {
  font-size: 12px;
  font-weight: 600;
  color: $text-primary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acc-handle {
  font-size: 10px;
  color: $text-disabled;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acc-session {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
  font-size: 11px;
  color: $text-disabled;

  &.on {
    color: $success-color;
  }
}

.acc-ops {
  display: flex;
  justify-content: center;
  .el-button { margin: 0 !important; padding: 0 4px !important; }
}

.acc-stats {
  display: flex;
  align-items: baseline;
  gap: 4px;
  font-size: 18px;
  font-weight: 600;
  color: $text-primary;
}

.acc-unit {
  font-size: 10px;
  font-weight: 400;
  color: $text-disabled;
}

.acc-btn {
  height: 28px;
  border-radius: 7px;
  font-size: 11px;
  font-weight: 500;
  color: $primary-color;
  border: 1px solid rgba(var(--app-primary-rgb), 0.3);
  background: rgba(var(--app-primary-rgb), 0.07);
  transition: all $transition-fast;

  &:hover { background: rgba(var(--app-primary-rgb), 0.14); }

  &.connected {
    color: $text-secondary;
    border-color: $border-color;
    background: transparent;
  }
}

/* 记录表 */
.record-list {
  display: flex;
  flex-direction: column;
}

.record-head,
.record-row {
  display: grid;
  grid-template-columns: minmax(150px, 2fr) 90px 90px 80px 80px 70px 100px 60px;
  align-items: center;
  gap: 8px;
  padding: 9px 6px;
}

.record-head {
  font-size: 11px;
  letter-spacing: 0;
  color: $text-disabled;
  border-bottom: 1px solid $border-color;
}

.record-row {
  border-bottom: 1px solid rgba(122, 146, 200, 0.06);
  font-size: 12px;
  color: $text-secondary;
  transition: background $transition-fast;

  &:hover { background: rgba(var(--app-primary-rgb), 0.04); }
  &:last-child { border-bottom: none; }
}

.rec-title {
  color: $text-primary;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ta-r { text-align: right; }

.rec-actions {
  display: flex;
  justify-content: flex-end;
  gap: 2px;

  .el-button { margin: 0 !important; padding: 0 4px !important; }
}

@media (max-width: 900px) {
  .record-head { display: none; }
  .record-row {
    grid-template-columns: 1fr auto;
    row-gap: 6px;
  }
}

/* 窄屏时分发弹窗宽度自适应，避免表单横向溢出 */
@media (max-width: 560px) {
  .pick-list {
    max-height: 200px;
    overflow-y: auto;
  }
}

.field-hint {
  margin: 6px 0 0;
  font-size: 11px;
  color: $text-disabled;
}

.pick-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pick-item {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid $border-color;
  font-size: 12px;
  color: $text-secondary;
  transition: all $transition-fast;

  &:hover { border-color: $primary-color; }

  &.active {
    background: rgba(var(--app-primary-rgb), 0.14);
    border-color: $primary-color;
    color: $primary-color;
    font-weight: 500;
  }
}
</style>

<!-- 对话框已 append-to-body，scoped 里的 :deep(.el-dialog) 够不到，这里用唯一类名做全局覆盖 -->
<style lang="scss">
@media (max-width: 560px) {
  .publish-dialog {
    width: 94% !important;
  }
}
</style>
