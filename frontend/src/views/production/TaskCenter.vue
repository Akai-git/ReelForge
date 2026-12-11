<script setup lang="ts">
import { computed, ref, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  Tickets,
  VideoPlay,
  Refresh,
  Delete,
  ArrowUp,
  Timer,
  CircleCheck,
  Warning,
  Loading,
} from '@element-plus/icons-vue'
import PageHeader from '@/components/common/PageHeader.vue'
import MetricCard from '@/components/common/MetricCard.vue'
import { useAppStore, useTaskStore } from '@/stores'
import { tasksApi } from '@/utils/api'
import { videoSpecText } from '@/utils/videoSpec'
import type { QueueJob } from '@/types'

const router = useRouter()
const appStore = useAppStore()
const taskStore = useTaskStore()
const loading = ref(true)
const cancelling = ref('')

/** 后端统一任务记录 → 前端队列视图 */
function listOf(res: any): any[] {
  if (Array.isArray(res)) return res
  if (Array.isArray(res?.list)) return res.list
  return []
}

function toQueueJob(t: any): QueueJob {
  const d = t.data || {}
  const sourceMap: Record<string, QueueJob['source']> = {
    clone: 'clone', create: 'create', batch: 'batch', schedule: 'schedule', abtest: 'abtest',
  }
  const status = ['queued', 'running', 'completed', 'failed', 'canceled'].includes(t.status) ? t.status : 'queued'
  return {
    id: t.id,
    name: d.name || d.title || `${sourceMap[t.kind] || t.kind || '后台'}任务`,
    source: sourceMap[t.kind] || 'batch',
    status,
    priority: d.priority === 'high' ? 'high' : 'normal',
    progress: Number(t.progress) || 0,
    refId: d.refId,
    duration: Number(d.duration) || 0,
    ratio: d.ratio ? String(d.ratio) : '',
    width: Number(d.width) || 0,
    height: Number(d.height) || 0,
    resolution: String(d.resolution || d.video?.resolution || ''),
    errorMessage: t.error || d.errorMessage,
    createdAt: t.createdAt || new Date().toISOString(),
    startedAt: t.startedAt,
    finishedAt: t.finishedAt,
  }
}

/** 服务端分页：不再一次拉 100 条全量，翻页/筛选/搜索都带上参数 */
const page = ref(1)
const pageSize = ref(20)
const total = ref(0)
const keyword = ref('')
const serverCounts = ref<Record<string, number | undefined>>({})

async function loadJobs() {
  loading.value = true
  try {
    const res: any = await tasksApi.list({
      page: page.value,
      pageSize: pageSize.value,
      status: filter.value === 'all' ? undefined : filter.value,
      q: keyword.value.trim() || undefined,
    })
    appStore.queueJobs = listOf(res).map(toQueueJob)
    total.value = Number(res?.total ?? appStore.queueJobs.length)
  } catch (error) {
    console.warn('任务队列加载失败，暂用本地缓存：', error)
  } finally {
    loading.value = false
  }
}

async function loadSummary() {
  try {
    const res: any = await tasksApi.summary()
    serverCounts.value = { ...serverCounts.value, ...(res || {}) }
  } catch { /* 统计失败不影响列表，退回当前页计数 */ }
}

function reload() {
  page.value = 1
  void loadJobs()
}

onMounted(() => {
  void loadJobs()
  void loadSummary()
  // 复刻/创作任务单独一份数据源，进页面时刷新一次，避免「前往处理」拿不到刚建的任务
  void taskStore.loadTasks()
})

const filter = ref<'all' | QueueJob['status']>('all')

const maxConcurrent = computed(() => appStore.settings.maxConcurrentTasks || 3)
const jobs = computed(() => appStore.queueJobs)

/**
 * 统计以服务端汇总为准（整表 GROUP BY），服务端还没返回时用当前页兜底。
 * 原来只统计已加载的 100 条，数字会随分页漏计。
 */
const counts = computed(() => {
  const fallback = (status: string) => jobs.value.filter((j) => j.status === status).length
  return {
    running: Number(serverCounts.value.running ?? fallback('running')),
    queued: Number(serverCounts.value.queued ?? fallback('queued')),
    completed: Number(serverCounts.value.completed ?? fallback('completed')),
    failed: Number(serverCounts.value.failed ?? fallback('failed')),
  }
})

const filtered = computed(() => [...jobs.value].sort((a, b) => {
  const weight = { running: 0, queued: 1, failed: 2, completed: 3, canceled: 4 }
  const diff = weight[a.status] - weight[b.status]
  if (diff !== 0) return diff
  return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
}))

const sourceMeta: Record<QueueJob['source'], { label: string; tone: string }> = {
  clone: { label: '视频复刻', tone: 'primary' },
  create: { label: '视频创作', tone: 'cyan' },
  batch: { label: '批量生产', tone: 'warn' },
  schedule: { label: '定时计划', tone: 'ok' },
  abtest: { label: '测款实验', tone: 'err' },
}

const statusMeta: Record<QueueJob['status'], { label: string; dot: string }> = {
  queued: { label: '排队中', dot: '' },
  running: { label: '生成中', dot: 'running' },
  completed: { label: '已完成', dot: 'ok' },
  failed: { label: '已失败', dot: 'err' },
  canceled: { label: '已取消', dot: '' },
}

/** 只有高优先级会单独标注，普通/低优先级不展示，无需定义未用项 */
const priorityMeta = { high: { label: '高', tone: 'err' } }

/** 并发槽位：用 maxConcurrent 个格子表示当前占用 */
const slots = computed(() =>
  Array.from({ length: maxConcurrent.value }, (_, i) => {
    const running = jobs.value.filter((j) => j.status === 'running')
    return running[i] || null
  }),
)

function onFilterChange() { reload() }
function onSearch() { reload() }

async function cancel(job: QueueJob) {
  cancelling.value = job.id
  try {
    await tasksApi.cancel(job.id)
    const index = appStore.queueJobs.findIndex((j) => j.id === job.id)
    if (index !== -1) {
      appStore.queueJobs[index] = {
        ...appStore.queueJobs[index],
        status: 'canceled',
        finishedAt: new Date().toISOString(),
      }
    }
    ElMessage.success('已取消')
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    cancelling.value = ''
  }
}

function promote(job: QueueJob) {
  appStore.updateQueueJob(job.id, { priority: 'high' })
  ElMessage.success('已提升为高优先级')
}

/* ---------- 任务详情抽屉 ---------- */
const detailVisible = ref(false)
const detailJob = ref<QueueJob | null>(null)

function openDetail(job: QueueJob) {
  detailJob.value = job
  detailVisible.value = true
}

/* ---------- 复刻 / 创作任务：跳到「这条任务」所在的页面 ---------- */
function taskRoute(task: { id: string; source: 'clone' | 'create' }): string {
  const id = encodeURIComponent(task.id)
  return task.source === 'clone' ? `/video-studio?mode=clone&task=${id}` : `/video-studio?mode=create&task=${id}`
}

/** 优先带用户去未完成的那个任务；都完成了就取最近一条 */
const firstPendingTask = computed(() => {
  const list = taskStore.allTasks
  return list.find((t) => !['completed', 'failed'].includes(t.status)) || list[0]
})

function gotoPendingTask() {
  const task = firstPendingTask.value
  // 一条任务都没有时给个能直接开工的落点
  if (!task) return router.push('/video-studio?mode=create')
  void router.push(taskRoute(task))
}

async function remove(job: QueueJob) {
  try {
    await ElMessageBox.confirm(`删除记录「${job.name}」？`, '删除', { type: 'warning' })
  } catch {
    return
  }
  // 队列和复刻/创作页共用一张后端任务表：必须一起删，不能只删当前列表
  const ok = await taskStore.removeTaskById(job.id)
  if (!ok) return
  appStore.removeQueueJobLocal(job.id)
  ElMessage.success('已删除')
}

async function clearFinished() {
  try {
    await ElMessageBox.confirm('将删除全部已完成 / 失败 / 取消的任务记录（不受当前页影响），确认继续？', '清理记录', { type: 'warning' })
  } catch {
    return
  }
  // 逐个状态按服务端分页取，避免只清掉当前页那 20 条
  const targets: QueueJob[] = []
  for (const status of ['completed', 'failed', 'canceled']) {
    let p = 1
    let reached = false
    for (;;) {
      const res: any = await tasksApi.list({ page: p, pageSize: 100, status })
      const list = listOf(res)
      targets.push(...list.map(toQueueJob))
      const statusTotal = Number(res?.total ?? list.length)
      const fetched = (p - 1) * 100 + list.length
      if (list.length === 100 && fetched < statusTotal && !reached) p += 1
      else { reached = true; break }
    }
  }
  if (!targets.length) return ElMessage.info('没有可清理的记录')
  const results = await Promise.all(targets.map((j) => taskStore.removeTaskById(j.id)))
  const removed = results.filter(Boolean).length
  ElMessage.success(`已清理 ${removed} 条记录`)
  reload()
  void loadSummary()
}

</script>

<template>
  <div class="page">
    <PageHeader
      title="任务中心"
      subtitle="统一任务队列，可调优先级、重试、取消"
    >
      <template #meta>
        <span class="chip">并发上限 {{ maxConcurrent }}</span>
        <span class="chip ok">已完成 {{ counts.completed }}</span>
        <span v-if="counts.failed" class="chip err">{{ counts.failed }} 个失败</span>
      </template>
      <template #actions>
        <el-button @click="clearFinished">清理记录</el-button>
        <el-button type="primary" @click="router.push('/video-studio?mode=create')">
          <el-icon><VideoPlay /></el-icon>新建视频任务
        </el-button>
      </template>
    </PageHeader>

    <el-row :gutter="14" class="mb-lg">
      <el-col :xs="12" :md="6"><MetricCard label="正在生成" :value="counts.running" :icon="Loading" tone="blue" :hint="`占用 ${counts.running}/${maxConcurrent} 个槽位`" /></el-col>
      <el-col :xs="12" :md="6"><MetricCard label="排队等待" :value="counts.queued" :icon="Timer" tone="amber" hint="按优先级依次出队" /></el-col>
      <el-col :xs="12" :md="6"><MetricCard label="已完成" :value="counts.completed" :icon="CircleCheck" tone="green" hint="本次会话累计" /></el-col>
      <el-col :xs="12" :md="6"><MetricCard label="失败" :value="counts.failed" :icon="Warning" tone="violet" hint="可一键重试" /></el-col>
    </el-row>

    <!-- 并发槽位 -->
    <section class="panel slots-panel">
      <div class="section-head">
        <div>
          <div class="section-title"><el-icon><Tickets /></el-icon>并发槽位</div>
          <p class="section-sub">同时最多运行 {{ maxConcurrent }} 条，超出的任务排队等待</p>
        </div>
        <span class="chip muted">{{ counts.running }}/{{ maxConcurrent }} 占用</span>
      </div>
      <div class="slot-row">
        <div v-for="(job, i) in slots" :key="i" :class="['slot', { busy: !!job }]">
          <template v-if="job">
            <span class="slot-name">{{ job.name }}</span>
            <div class="slot-bar"><div class="slot-fill" :style="{ width: `${job.progress}%` }" /></div>
            <span class="slot-num num">{{ job.progress }}%</span>
          </template>
          <template v-else>
            <span class="slot-idle">空闲</span>
          </template>
        </div>
      </div>
    </section>

    <!-- 队列列表 -->
    <section class="panel queue-panel" v-loading="loading">
      <div class="section-head">
        <div class="section-title"><el-icon><Timer /></el-icon>任务队列</div>
        <div class="queue-tools">
          <el-input
            v-model="keyword"
            size="small"
            clearable
            placeholder="搜索任务名 / 商品标题 / 任务ID"
            class="queue-search"
            @keyup.enter="onSearch"
            @clear="onSearch"
          />
          <el-button size="small" @click="onSearch">搜索</el-button>
          <el-radio-group v-model="filter" size="small" @change="onFilterChange">
            <el-radio-button value="all">全部</el-radio-button>
            <el-radio-button value="running">运行中</el-radio-button>
            <el-radio-button value="queued">排队</el-radio-button>
            <el-radio-button value="completed">完成</el-radio-button>
            <el-radio-button value="failed">失败</el-radio-button>
          </el-radio-group>
        </div>
      </div>

      <div v-if="filtered.length === 0 && !loading" class="empty-box">
        <el-icon class="empty-icon"><Tickets /></el-icon>
        <p>当前筛选下没有任务</p>
      </div>

      <div v-else class="queue-list">
        <article v-for="job in filtered" :key="job.id" class="queue-item">
          <span :class="['status-dot', statusMeta[job.status]?.dot || '']" />

          <div class="qi-main">
            <div class="qi-title-row">
              <span class="qi-name">{{ job.name }}</span>
              <span :class="['chip', sourceMeta[job.source]?.tone || 'muted']">{{ sourceMeta[job.source]?.label || job.source }}</span>
              <span v-if="job.priority === 'high'" :class="['chip', priorityMeta.high.tone]">高优先</span>
            </div>
            <div class="qi-meta">
              <span>{{ statusMeta[job.status]?.label || job.status }}</span>
              <span v-if="videoSpecText(job)">· {{ videoSpecText(job) }}</span>
              <span v-if="job.errorMessage" class="text-danger">· {{ job.errorMessage }}</span>
            </div>
            <div v-if="job.status === 'running'" class="qi-bar">
              <div class="qi-fill" :style="{ width: `${job.progress}%` }" />
            </div>
          </div>

          <div class="qi-progress num" v-if="job.status === 'running'">{{ job.progress }}%</div>

          <div class="qi-actions">
            <el-button size="small" @click="openDetail(job)">
              <el-icon><Tickets /></el-icon>
            </el-button>
            <el-button v-if="job.status === 'queued'" size="small" @click="promote(job)">
              <el-icon><ArrowUp /></el-icon>
            </el-button>
            <el-button
              v-if="['failed', 'canceled'].includes(job.status)"
              size="small"
              disabled
              title="后端暂不支持重新入队"
            >
              <el-icon><Refresh /></el-icon>
            </el-button>
            <el-button v-if="['queued', 'running'].includes(job.status)" size="small" :loading="cancelling === job.id" @click="cancel(job)">取消</el-button>
            <el-button size="small" @click="remove(job)"><el-icon><Delete /></el-icon></el-button>
          </div>
        </article>
      </div>

      <div v-if="total > 0" class="queue-pager">
        <el-pagination
          v-model:current-page="page"
          :page-size="pageSize"
          :total="total"
          layout="total, prev, pager, next, sizes"
          :page-sizes="[20, 50, 100]"
          background
          small
          @current-change="loadJobs"
          @size-change="() => { page = 1; loadJobs() }"
        />
      </div>
    </section>

    <!-- 页面内其它任务：空态也保留入口，避免整块消失后用户不知道去哪开工 -->
    <section class="panel queue-panel mt-lg">
      <div class="section-head">
        <div class="section-title"><el-icon><VideoPlay /></el-icon>复刻 / 创作任务</div>
        <el-button v-if="taskStore.allTasks.length" size="small" text type="primary" @click="gotoPendingTask">前往处理</el-button>
        <el-button v-else size="small" type="primary" @click="router.push('/video-studio?mode=create')">新建创作任务</el-button>
      </div>
      <div v-if="!taskStore.allTasks.length" class="empty-box">
        <el-icon class="empty-icon"><VideoPlay /></el-icon>
        <p>暂无复刻 / 创作任务，先选好时长、画幅与分辨率再开始创作</p>
      </div>
      <div v-else class="queue-list">
        <article v-for="task in taskStore.allTasks.slice(0, 6)" :key="task.id" class="queue-item">
          <span :class="['status-dot', task.status === 'completed' ? 'ok' : task.status === 'failed' ? 'err' : task.status === 'ready' ? 'warn' : 'running']" />
          <div class="qi-main">
            <div class="qi-title-row">
              <span class="qi-name">{{ task.name }}</span>
              <span :class="['chip', task.source === 'clone' ? 'primary' : 'cyan']">
                {{ task.source === 'clone' ? '复刻' : '创作' }}
              </span>
            </div>
            <div class="qi-meta">
              <span>{{ task.status === 'completed' ? '已完成' : task.status === 'failed' ? (task.errorMessage || '失败') : `进度 ${task.progress}%` }}</span>
              <span v-if="videoSpecText(task)" class="timecode">· {{ videoSpecText(task) }}</span>
            </div>
          </div>
          <div class="qi-actions">
            <el-button size="small" @click="router.push(taskRoute(task))">查看</el-button>
          </div>
        </article>
      </div>
    </section>

    <!-- 任务详情抽屉 -->
    <el-drawer v-model="detailVisible" title="任务详情" size="420px">
      <template v-if="detailJob">
        <div class="detail-card">
          <div class="detail-name">{{ detailJob.name }}</div>
          <div class="detail-rows">
            <div class="detail-row"><span>来源</span><b>{{ sourceMeta[detailJob.source]?.label || detailJob.source }}</b></div>
            <div class="detail-row"><span>状态</span><b>{{ statusMeta[detailJob.status]?.label || detailJob.status }}</b></div>
            <div class="detail-row"><span>优先级</span><b>{{ detailJob.priority === 'high' ? '高' : '普通' }}</b></div>
            <div class="detail-row"><span>出片规格</span><b>{{ videoSpecText(detailJob) || '未指定' }}</b></div>
            <div class="detail-row"><span>进度</span><b>{{ detailJob.progress }}%</b></div>
            <div class="detail-row"><span>创建时间</span><b>{{ detailJob.createdAt }}</b></div>
            <div class="detail-row"><span>开始时间</span><b>{{ detailJob.startedAt || '—' }}</b></div>
            <div class="detail-row"><span>完成时间</span><b>{{ detailJob.finishedAt || '—' }}</b></div>
            <div v-if="detailJob.errorMessage" class="detail-row">
              <span>错误信息</span><b class="text-danger">{{ detailJob.errorMessage }}</b>
            </div>
          </div>
        </div>
      </template>
    </el-drawer>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.slots-panel {
  padding: $spacing-lg;
  margin-bottom: $spacing-lg;
}

.slot-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}

.slot {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border-radius: 10px;
  border: 1px dashed $border-color;
  background: rgba(255, 255, 255, 0.015);
  min-height: 74px;
  justify-content: center;

  &.busy {
    border-style: solid;
    border-color: rgba(var(--app-primary-rgb), 0.32);
    background: rgba(var(--app-primary-rgb), 0.06);
  }
}

.slot-name {
  font-size: 11px;
  font-weight: 600;
  color: $text-primary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.slot-bar {
  height: 4px;
  border-radius: $radius-full;
  background: rgba(var(--app-primary-rgb), 0.14);
  overflow: hidden;
}

.slot-fill {
  height: 100%;
  background: var(--app-primary);
  transition: width 0.5s ease;
}

.slot-num {
  font-size: 10px;
  color: $text-secondary;
  text-align: right;
}

.slot-idle {
  font-size: 12px;
  color: $text-disabled;
  text-align: center;
}

.queue-panel {
  padding: $spacing-lg;
}

.queue-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.queue-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid transparent;
  transition: background $transition-fast, border-color $transition-fast;

  &:hover {
    background: rgba(var(--app-primary-rgb), 0.04);
    border-color: $border-color;
  }
}

.qi-main {
  flex: 1;
  min-width: 0;
}

.qi-title-row {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.qi-name {
  font-size: 13px;
  font-weight: 500;
  color: $text-primary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.qi-meta {
  font-size: 11px;
  color: $text-disabled;
  margin-top: 2px;
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}

.qi-bar {
  margin-top: 6px;
  height: 3px;
  border-radius: $radius-full;
  background: rgba(var(--app-primary-rgb), 0.12);
  overflow: hidden;
}

.qi-fill {
  height: 100%;
  background: var(--app-primary);
  transition: width 0.5s ease;
}

.qi-progress {
  font-size: 11px;
  font-weight: 600;
  color: $primary-color;
  min-width: 34px;
  text-align: right;
}

.qi-actions {
  display: flex;
  gap: 4px;
  flex-shrink: 0;

  .el-button { margin: 0 !important; }
}

/* 任务详情抽屉 */
.detail-card {
  display: flex;
  flex-direction: column;
  gap: $spacing-md;
}

.detail-name {
  font-size: 15px;
  font-weight: 600;
  color: $text-primary;
  padding-bottom: $spacing-md;
  border-bottom: 1px solid $border-color;
}

.detail-rows {
  display: flex;
  flex-direction: column;
}

.detail-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  padding: $spacing-xs 0;
  font-size: 13px;

  span { color: $text-disabled; flex-shrink: 0; }
  b { color: $text-secondary; font-weight: 500; text-align: right; word-break: break-all; }
}
.queue-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.queue-search { width: 230px; }

.queue-pager {
  display: flex;
  justify-content: flex-end;
  padding-top: 12px;
}
</style>
