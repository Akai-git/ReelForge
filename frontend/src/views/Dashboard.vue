<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import {
  VideoPlay,
  Film,
  Goods,
  Money,
  Plus,
  ArrowRight,
  MagicStick,
  Cpu,
  Setting,
  Check,
  Loading,
  Promotion,
  TrendCharts,
  Files,
  Warning,
  Refresh,
} from '@element-plus/icons-vue'
import { useTaskStore, useAppStore } from '@/stores'
import { analyticsApi, automationApi } from '@/utils/api'
import PageHeader from '@/components/common/PageHeader.vue'
import MetricCard from '@/components/common/MetricCard.vue'
import TaskCard from '@/components/common/TaskCard.vue'

const router = useRouter()
const taskStore = useTaskStore()
const appStore = useAppStore()

/* ============ 新手三步 ============ */
const onboarding = computed(() => {
  const step1 = Object.keys(appStore.currentModelConfigs).length > 0
  const step2 = appStore.products.length > 0
  const step3 = appStore.generatedVideos.length > 0 || taskStore.completedTasks.length > 0
  const steps = [
    { key: 1, label: '配置大模型', desc: '填好模型地址与密钥', done: step1, path: '/settings', icon: Cpu },
    { key: 2, label: '建立商品档案', desc: '录入卖点人群痛点，一键复用', done: step2, path: '/products', icon: Goods },
    { key: 3, label: '生成第一条视频', desc: '粘贴商品链接生成视频', done: step3, path: '/video-studio?mode=create', icon: Film },
  ]
  const doneCount = steps.filter((s) => s.done).length
  return { steps, doneCount, total: steps.length, complete: doneCount === steps.length, percent: Math.round((doneCount / steps.length) * 100) }
})

/* ============ 指标：GMV 来自后端 analytics，其余来自后端同步的 store ============ */
const overview = ref<any>(null)
const loading = ref(true)

/** 后台调度器运行状态（队列深度、最近心跳、调度器开关） */
const automationStatus = ref<any>(null)
async function loadAutomationStatus() {
  try {
    automationStatus.value = await automationApi.getStatus()
  } catch (error) {
    console.warn('[工作台] 调度状态加载失败：', error)
  }
}

/* ============ AiToEarn 互动洞察 ============ */
const engagementInsights = ref<any>(null)
const engagementError = ref(false)
const engagementLoading = ref(false)

/* ============ Easel 账号画像 + 归因分析 ============ */
const accountProfiles = ref<any[]>([])
const attribution = ref<any>(null)
const profilesError = ref(false)
const attributionError = ref(false)
const profilesLoading = ref(false)
const attributionLoading = ref(false)

async function loadOverview() {
  try {
    overview.value = await analyticsApi.getOverview(7)
  } catch (error) {
    console.warn('[工作台] 数据总览加载失败：', error)
  }
}

async function loadEngagement() {
  engagementError.value = false
  engagementLoading.value = true
  try {
    engagementInsights.value = await analyticsApi.getEngagementInsights(7)
  } catch (error) {
    engagementError.value = true
    console.warn('[工作台] 互动洞察加载失败：', error)
  } finally {
    engagementLoading.value = false
  }
}

async function loadProfiles() {
  profilesError.value = false
  profilesLoading.value = true
  try {
    accountProfiles.value = await analyticsApi.getAccountProfiles()
  } catch (error) {
    profilesError.value = true
    console.warn('[工作台] 账号画像加载失败：', error)
  } finally {
    profilesLoading.value = false
  }
}

async function loadAttribution() {
  attributionError.value = false
  attributionLoading.value = true
  try {
    attribution.value = await analyticsApi.getAttribution(30)
  } catch (error) {
    attributionError.value = true
    console.warn('[工作台] 归因分析加载失败：', error)
  } finally {
    attributionLoading.value = false
  }
}

onMounted(() => {
  void loadOverview()
  void loadEngagement()
  void loadProfiles()
  void loadAttribution()
  void loadAutomationStatus()
  loading.value = false
})

const metrics = computed(() => ({
  // 成片数只按后端视频库计数，不叠加任务（同一条视频会被两处各记一次）
  videos: appStore.generatedVideos.length,
  activeTasks: taskStore.activeTaskCount + appStore.runningJobCount,
  products: appStore.products.length,
  gmv: Number(overview.value?.totals?.gmv) || 0,
}))

/**
 * 「需要处理」聚合：失败任务、失败发布、必配模型缺失。
 * 以前这些问题只能进各自页面才发现，首页全是漂亮数字看不到堵点。
 */
const attention = computed(() => {
  const items: Array<{ key: string; text: string; tone: 'err' | 'warn'; path: string }> = []
  const failedTasks = taskStore.allTasks.filter((t) => t.status === 'failed').length
  if (failedTasks) {
    items.push({ key: 'task', text: `${failedTasks} 条任务失败`, tone: 'err', path: '/task-center' })
  }
  const failedPublish = appStore.publishRecords.filter((r) => r.status === 'failed').length
  if (failedPublish) {
    items.push({ key: 'publish', text: `${failedPublish} 条发布失败`, tone: 'err', path: '/publish-center' })
  }
  const models = appStore.settings.models || []
  const has = (type: string) => models.some((m) => m.type === type && m.isEnabled !== false)
  const missing: string[] = []
  if (!has('llm') && !has('text')) missing.push('语言模型')
  if (!has('video')) missing.push('视频模型')
  if (!has('tts')) missing.push('配音模型')
  if (missing.length) {
    items.push({ key: 'model', text: `缺少${missing.join('、')}`, tone: 'warn', path: '/settings#models' })
  }
  return items
})

/* ============ 进行中任务 ============ */
const activeTasks = computed(() =>
  taskStore.allTasks
    // 状态口径与 taskStore.activeTaskCount 保持一致，避免列表条数与指标对不上
    .filter((t) => ['pending', 'parsing', 'analyzing', 'scripting', 'generating'].includes(t.status))
    .sort((a, b) => b.progress - a.progress),
)

const queuePreview = computed(() =>
  appStore.queueJobs
    .filter((j) => ['running', 'queued'].includes(j.status))
    .slice(0, 5),
)

const recentCompleted = computed(() =>
  [
    ...taskStore.cloneTasks
      .filter((t) => t.status === 'completed' && t.generatedVideo)
      .map((t) => ({ task: t, type: 'clone' as const })),
    ...taskStore.createTasks
      .filter((t) => t.status === 'completed' && t.generatedVideo)
      .map((t) => ({ task: t, type: 'create' as const })),
  ]
    .sort((a, b) => new Date(b.task.updatedAt).getTime() - new Date(a.task.updatedAt).getTime())
    .slice(0, 2),
)

const pendingPublish = computed(() =>
  appStore.publishRecords.filter((r) => ['queued', 'publishing'].includes(r.status)).slice(0, 4),
)

function stageOf(status: string): string {
  const map: Record<string, string> = {
    pending: '排队中', parsing: '解析视频', analyzing: '分析素材', scripting: '生成脚本',
    generating: '合成视频', processing: '处理中', ready: '等待生成',
  }
  return map[status] || '处理中'
}

const sourceLabel: Record<string, string> = {
  batch: '批量', create: '创作', clone: '复刻', schedule: '定时', abtest: '测款',
}

/* ============ 快捷 & 状态 ============ */
const quickActions = [
  { label: '视频工坊', desc: '复刻 / 创作 / 漫剧', icon: Film, path: '/video-studio' },
  { label: '爆款视频', desc: '按关键词搜爆款', icon: TrendCharts, path: '/viral-video' },
  { label: '测试款', desc: '多变体对比', icon: MagicStick, path: '/ab-test' },
  { label: '去分发', desc: '一键多平台', icon: Promotion, path: '/publish-center' },
]

const modelStatus = computed(() => {
  const cfg = appStore.currentModelConfigs
  return [
    { label: '视频模型', ok: !!cfg.video, name: cfg.video?.name },
    { label: '语言模型', ok: !!cfg.llm, name: cfg.llm?.name },
    { label: '语音模型', ok: !!cfg.tts, name: cfg.tts?.name },
    { label: '图片模型', ok: !!cfg.image, name: cfg.image?.name },
  ]
})

const configuredCount = computed(() => modelStatus.value.filter((m) => m.ok).length)
</script>

<template>
  <div class="page" v-loading="loading">
    <PageHeader
      title="工作台"
      subtitle="创作、复刻、分发与数据都在这里"
    >
      <template #meta>
        <span class="chip">
          <span class="status-dot ok" style="margin-right: 2px" />
          队列 <b class="num">{{ appStore.runningJobCount }}</b> 运行 / <b class="num">{{ appStore.queuedJobCount }}</b> 排队
        </span>
      </template>
      <template #actions>
        <el-button type="primary" @click="router.push('/video-studio?mode=create')">
          <el-icon><Plus /></el-icon>开始创作
        </el-button>
      </template>
    </PageHeader>

    <!-- 新手引导 -->
    <section v-if="!onboarding.complete" class="panel onboard">
      <div class="onboard-head">
        <div>
          <div class="onboard-title">
            <el-icon><MagicStick /></el-icon>
            三步上手，第一次也能做出可发布的视频
          </div>
          <p class="onboard-sub">已完成 {{ onboarding.doneCount }}/{{ onboarding.total }} 步</p>
        </div>
        <div class="onboard-progress">
          <span class="num">{{ onboarding.percent }}%</span>
          <div class="op-track"><div class="op-fill" :style="{ width: `${onboarding.percent}%` }" /></div>
        </div>
      </div>

      <div class="onboard-steps">
        <button
          v-for="step in onboarding.steps"
          :key="step.key"
          :class="['ob-step', { done: step.done }]"
          @click="router.push(step.path)"
        >
          <span class="ob-index">
            <el-icon v-if="step.done"><Check /></el-icon>
            <span v-else>{{ step.key }}</span>
          </span>
          <span class="ob-body">
            <span class="ob-label">{{ step.label }}</span>
            <span class="ob-desc">{{ step.desc }}</span>
          </span>
          <el-icon class="ob-arrow"><ArrowRight /></el-icon>
        </button>
      </div>
    </section>

    <!-- 指标 -->
    <el-row :gutter="14" class="mb-lg">
      <el-col :xs="12" :md="6">
        <MetricCard label="已产出视频" :value="metrics.videos" unit="条" :icon="VideoPlay" tone="blue" hint="已生成的成片" />
      </el-col>
      <el-col :xs="12" :md="6">
        <MetricCard label="进行中任务" :value="metrics.activeTasks" :icon="Loading" tone="violet" hint="复刻 / 创作 / 批量" />
      </el-col>
      <el-col :xs="12" :md="6">
        <MetricCard label="商品库 SKU" :value="metrics.products" :icon="Goods" tone="cyan" hint="可直接用于创作" />
      </el-col>
      <el-col :xs="12" :md="6">
        <MetricCard
          label="累计 GMV"
          :value="overview ? `¥${metrics.gmv.toLocaleString()}` : '—'"
          :icon="Money"
          tone="green"
          :hint="overview ? '已发布视频统计' : '数据加载失败'"
        />
      </el-col>
    </el-row>

    <!-- 需要处理：失败任务 / 发布 / 缺模型，一键跳过去 -->
    <div v-if="attention.length" class="attention-bar mb-lg">
      <span class="att-label"><el-icon><Warning /></el-icon>需要处理</span>
      <button
        v-for="item in attention"
        :key="item.key"
        :class="['att-item', item.tone]"
        @click="router.push(item.path)"
      >
        {{ item.text }}
        <el-icon><ArrowRight /></el-icon>
      </button>
    </div>

    <!-- 后台调度状态 -->
    <el-card class="mb-lg" shadow="never">
      <template #header>
        <div class="engagement-head">
          <span><el-icon><Cpu /></el-icon> 后台调度状态</span>
          <span class="chip muted">Scheduler</span>
        </div>
      </template>
      <el-row :gutter="16">
        <el-col :xs="12" :md="6">
          <div class="dash-stat">
            <span class="dash-label">调度器</span>
            <b :class="automationStatus?.schedulerRunning ? 'ok' : 'warn'">
              {{ automationStatus ? (automationStatus.schedulerRunning ? '运行中' : '已停止') : '—' }}
            </b>
          </div>
        </el-col>
        <el-col :xs="12" :md="6">
          <div class="dash-stat">
            <span class="dash-label">队列待处理</span>
            <b>{{ automationStatus?.queueDepth ?? '—' }}</b>
          </div>
        </el-col>
        <el-col :xs="12" :md="6">
          <div class="dash-stat">
            <span class="dash-label">最近心跳</span>
            <b>{{ automationStatus?.lastTickAt ? new Date(automationStatus.lastTickAt).toLocaleString() : '—' }}</b>
          </div>
        </el-col>
        <el-col :xs="12" :md="6">
          <div class="dash-stat">
            <span class="dash-label">分析任务</span>
            <b>{{ automationStatus?.workers?.analytics ? new Date(automationStatus.workers.analytics).toLocaleString() : '—' }}</b>
          </div>
        </el-col>
      </el-row>
    </el-card>

    <!-- AiToEarn 互动洞察 -->
    <el-card v-if="engagementInsights" class="mb-lg" shadow="never">
      <template #header>
        <div class="engagement-head">
          <span><el-icon><TrendCharts /></el-icon> 互动洞察 · 变现分析</span>
          <span class="chip muted">AiToEarn</span>
        </div>
      </template>
      <el-row :gutter="16">
        <el-col :xs="24" :md="12">
          <div v-if="engagementInsights.lowEngagementVideos.length" class="engagement-section">
            <div class="engagement-title"><span class="status-dot warn" />低互动视频（互动率 &lt; 1%）</div>
            <div v-for="v in engagementInsights.lowEngagementVideos" :key="v.videoId" class="engagement-item">
              <span class="ei-title">{{ v.title }}</span>
              <span class="ei-rate">{{ v.engagementRate }}%</span>
              <span class="ei-suggestion">{{ v.suggestion }}</span>
            </div>
          </div>
          <div v-else class="engagement-empty">暂无低互动视频</div>
        </el-col>
        <el-col :xs="24" :md="12">
          <div v-if="engagementInsights.topPerformers.length" class="engagement-section">
            <div class="engagement-title"><span class="status-dot ok" />优质变现视频</div>
            <div v-for="v in engagementInsights.topPerformers" :key="v.videoId" class="engagement-item">
              <span class="ei-title">{{ v.title }}</span>
              <span class="ei-gmv">¥{{ v.gmv.toLocaleString() }}</span>
              <span class="ei-rate">互动率 {{ v.engagementRate }}%</span>
            </div>
          </div>
          <div v-else class="engagement-empty">暂无变现数据</div>
        </el-col>
      </el-row>
      <div v-if="engagementInsights.autoActions.length" class="engagement-actions">
        <div v-for="(a, i) in engagementInsights.autoActions" :key="i" class="ea-item">{{ a }}</div>
      </div>
    </el-card>

    <div v-else-if="engagementLoading" class="panel skeleton-box mb-lg">
      <el-skeleton :rows="4" animated />
    </div>

    <div v-else-if="engagementError" class="panel error-box mb-lg">
      <el-icon class="empty-icon"><Warning /></el-icon>
      <p>互动洞察加载失败，网络或后端暂不可用</p>
      <el-button size="small" type="primary" @click="loadEngagement">
        <el-icon><Refresh /></el-icon>重试
      </el-button>
    </div>

    <!-- Easel 账号画像 + 归因分析 -->
    <el-row v-if="accountProfiles.length || attribution || profilesError || attributionError || profilesLoading || attributionLoading" :gutter="14" class="mb-lg easel-cards">
      <el-col :xs="24" :md="12">
        <el-card shadow="never">
          <template #header>
            <div class="engagement-head">
              <span><el-icon><Files /></el-icon> 账号画像</span>
              <span class="chip muted">Easel</span>
            </div>
          </template>
          <el-skeleton v-if="profilesLoading" :rows="3" animated />
          <div v-if="accountProfiles.length" class="profile-list">
            <div v-for="p in accountProfiles" :key="p.accountId" class="profile-item">
              <div class="profile-head">
                <span class="profile-name">{{ p.accountName }}</span>
                <el-tag size="small" :type="p.trend === 'rising' ? 'success' : p.trend === 'declining' ? 'danger' : 'info'">
                  {{ p.trend === 'rising' ? '上升' : p.trend === 'declining' ? '下降' : '稳定' }}
                </el-tag>
              </div>
              <div class="profile-meta">
                <span>{{ p.platform }}</span>
                <span>{{ p.totalVideos }} 条视频</span>
                <span>{{ p.totalViews.toLocaleString() }} 播放</span>
                <span class="profile-gmv">¥{{ p.totalGmv.toLocaleString() }}</span>
              </div>
              <div class="profile-meta">
                <span>互动率 {{ p.avgEngagementRate }}%</span>
                <span>最佳：{{ p.bestVideoTitle }}</span>
              </div>
            </div>
          </div>
          <div v-else-if="profilesError" class="profile-error">
            <p>账号画像加载失败</p>
            <el-button size="small" type="primary" @click="loadProfiles">重试</el-button>
          </div>
          <div v-else class="engagement-empty">暂无已连接账号</div>
        </el-card>
      </el-col>
      <el-col :xs="24" :md="12">
        <el-card shadow="never">
          <template #header>
            <div class="engagement-head">
              <span><el-icon><TrendCharts /></el-icon> 归因分析</span>
              <span class="chip muted">Easel</span>
            </div>
          </template>
          <el-skeleton v-if="attributionLoading" :rows="3" animated />
          <div v-if="attribution" class="attribution-sections">
            <div v-if="attribution.platformAttribution.length" class="attr-section">
              <div class="attr-title">平台归因</div>
              <div v-for="p in attribution.platformAttribution" :key="p.platform" class="attr-item">
                <span class="attr-name">{{ p.platform }}</span>
                <span class="attr-gmv">¥{{ p.gmv.toLocaleString() }}</span>
                <span class="attr-rate">{{ p.views.toLocaleString() }} 播放 · {{ p.conversionRate }}% 转化</span>
              </div>
            </div>
            <div v-if="attribution.categoryAttribution.length" class="attr-section">
              <div class="attr-title">品类归因</div>
              <div v-for="c in attribution.categoryAttribution" :key="c.category" class="attr-item">
                <span class="attr-name">{{ c.category }}</span>
                <span class="attr-gmv">¥{{ c.gmv.toLocaleString() }}</span>
                <span class="attr-rate">{{ c.count }} 条视频</span>
              </div>
            </div>
            <div v-if="attribution.topVideos.length" class="attr-section">
              <div class="attr-title">Top 视频</div>
              <div v-for="v in attribution.topVideos.slice(0, 5)" :key="v.videoId" class="attr-item">
                <span class="attr-name">{{ v.title }}</span>
                <span class="attr-gmv">¥{{ v.gmv.toLocaleString() }}</span>
                <span class="attr-rate">{{ v.platform }}</span>
              </div>
            </div>
          </div>
          <div v-else-if="attributionError" class="attribution-error">
            <p>归因分析加载失败</p>
            <el-button size="small" type="primary" @click="loadAttribution">重试</el-button>
          </div>
          <div v-else class="engagement-empty">暂无归因数据</div>
        </el-card>
      </el-col>
    </el-row>

    <div class="work-grid">
      <!-- 左：任务 -->
      <div class="col-main">
        <section class="panel block">
          <div class="section-head">
            <div>
              <div class="section-title"><el-icon><Loading /></el-icon>进行中的任务</div>
              <p class="section-sub">解析、脚本、合成各阶段的实时进度</p>
            </div>
            <el-button size="small" text type="primary" @click="router.push('/task-center')">
              任务中心<el-icon><ArrowRight /></el-icon>
            </el-button>
          </div>

          <div v-if="!activeTasks.length && !queuePreview.length" class="empty-box">
            <el-icon class="empty-icon"><Loading /></el-icon>
            <p>当前没有进行中的任务</p>
            <p class="text-xs">去创作一条视频，进度会实时出现在这里</p>
          </div>

          <div v-else class="task-stack">
            <!-- 队列任务 -->
            <div v-for="job in queuePreview" :key="job.id" class="task-row">
              <span :class="['status-dot', job.status === 'running' ? 'running' : '']" />
              <div class="tr-main">
                <div class="tr-title">
                  <span class="tr-name">{{ job.name }}</span>
                  <span class="chip muted">{{ sourceLabel[job.source] || job.source }}</span>
                  <span v-if="job.status === 'running'" class="tr-stage">{{ job.progress }}%</span>
                  <span v-else class="tr-stage">排队中</span>
                </div>
                <div class="tr-bar">
                  <div class="tr-fill" :style="{ width: `${job.progress}%` }" />
                </div>
              </div>
            </div>

            <!-- 复刻/创作任务 -->
            <div v-for="task in activeTasks" :key="task.id" class="task-row">
              <span class="status-dot running" />
              <div class="tr-main">
                <div class="tr-title">
                  <span class="tr-name">{{ task.name }}</span>
                  <span class="chip">{{ task.source === 'clone' ? '复刻' : '创作' }}</span>
                  <span class="tr-stage">{{ stageOf(task.status) }} · {{ task.progress }}%</span>
                </div>
                <div class="tr-bar">
                  <div class="tr-fill" :style="{ width: `${task.progress}%` }" />
                </div>
              </div>
            </div>
          </div>
        </section>

        <section class="panel block mt-lg">
          <div class="section-head">
            <div class="section-title"><el-icon><Check /></el-icon>最近完成</div>
            <el-button size="small" text type="primary" @click="router.push('/video-studio?mode=clone')">
              查看全部<el-icon><ArrowRight /></el-icon>
            </el-button>
          </div>
          <div v-if="!recentCompleted.length" class="empty-box">
            <el-icon class="empty-icon"><Film /></el-icon>
            <p>还没有完成的视频</p>
          </div>
          <div v-else class="recent-list">
            <TaskCard
              v-for="item in recentCompleted"
              :key="item.task.id"
              :task="item.task"
              :type="item.type"
            />
          </div>
        </section>
      </div>

      <!-- 右：快捷 & 状态 -->
      <div class="col-side">
        <section class="panel block">
          <div class="section-head">
            <div class="section-title"><el-icon><MagicStick /></el-icon>快捷入口</div>
          </div>
          <div class="quick-grid">
            <button v-for="action in quickActions" :key="action.label" class="quick-item" @click="router.push(action.path)">
              <span class="qi-icon"><el-icon><component :is="action.icon" /></el-icon></span>
              <span class="qi-text">
                <span class="qi-label">{{ action.label }}</span>
                <span class="qi-desc">{{ action.desc }}</span>
              </span>
            </button>
          </div>
        </section>

        <section class="panel block mt-lg">
          <div class="section-head">
            <div class="section-title"><el-icon><Promotion /></el-icon>待发布</div>
            <span class="chip muted">{{ pendingPublish.length }}</span>
          </div>
          <div v-if="!pendingPublish.length" class="mini-empty">暂无排期中的发布</div>
          <div v-else class="publish-list">
            <div v-for="rec in pendingPublish" :key="rec.id" class="publish-item">
              <span :class="['status-dot', rec.status === 'publishing' ? 'running' : '']" />
              <span class="pi-title">{{ rec.videoTitle }}</span>
              <span class="chip muted">{{ rec.platform }}</span>
            </div>
          </div>
          <el-button class="mt-sm" style="width: 100%" size="small" @click="router.push('/publish-center')">
            去分发中心
          </el-button>
        </section>

        <section class="panel block mt-lg">
          <div class="section-head">
            <div class="section-title"><el-icon><Setting /></el-icon>模型配置</div>
            <span :class="['chip', configuredCount === 4 ? 'ok' : 'warn']">{{ configuredCount }}/4</span>
          </div>
          <div class="model-list">
            <div v-for="m in modelStatus" :key="m.label" class="model-row">
              <span :class="['status-dot', m.ok ? 'ok' : '']" />
              <span class="model-label">{{ m.label }}</span>
              <span :class="['model-value', { ok: m.ok }]">{{ m.name || '未配置' }}</span>
            </div>
          </div>
          <el-button class="mt-sm" style="width: 100%" size="small" @click="router.push('/settings')">
            配置模型地址
          </el-button>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.dash-stat { display: flex; flex-direction: column; gap: 4px; }
.dash-label { font-size: 11px; color: $text-secondary; }
.dash-stat b { font-size: 14px; color: $text-primary; }
.dash-stat b.ok { color: $success-color; }
.dash-stat b.warn { color: $warning-color; }

/* 新手引导 */
.onboard {
  padding: 18px 20px;
  margin-bottom: $spacing-lg;
  border-color: rgba(var(--app-primary-rgb), 0.26);
  background: var(--app-elevated);
}

.onboard-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: $spacing-lg;
  flex-wrap: wrap;
  margin-bottom: $spacing-md;
}

.onboard-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: $font-size-md;
  font-weight: 600;
  color: $text-primary;

  .el-icon { color: $primary-color; }
}

.onboard-sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: $text-secondary;
}

.onboard-progress {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 180px;

  .num {
    font-size: 13px;
    font-weight: 600;
    color: $primary-color;
    font-family: $font-mono;
  }
}

.op-track {
  flex: 1;
  height: 5px;
  border-radius: $radius-full;
  background: rgba(var(--app-primary-rgb), 0.16);
  overflow: hidden;
}

.op-fill {
  height: 100%;
  border-radius: $radius-full;
  background: var(--app-primary);
  transition: width 0.5s ease;
}

.onboard-steps {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}

.ob-step {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid $border-color;
  background: rgba(255, 255, 255, 0.02);
  text-align: left;
  transition: all $transition-fast;

  &:hover {
    border-color: rgba(var(--app-primary-rgb), 0.4);
  }

  &.done {
    opacity: 0.72;
    .ob-index {
      background: rgba(var(--app-success-rgb), 0.16);
      border-color: rgba(var(--app-success-rgb), 0.4);
      color: $success-color;
    }
    .ob-label { text-decoration: line-through; }
  }
}

.ob-index {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 1px solid rgba(var(--app-primary-rgb), 0.4);
  background: rgba(var(--app-primary-rgb), 0.12);
  color: $primary-color;
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
}

.ob-body {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
  line-height: 1.35;
}

.ob-label {
  font-size: 12px;
  font-weight: 600;
  color: $text-primary;
}

.ob-desc {
  font-size: 10px;
  color: $text-disabled;
}

.ob-arrow {
  color: $text-disabled;
  font-size: 12px;
  flex-shrink: 0;
}

/* 互动洞察 */
.engagement-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.engagement-section {
  margin-bottom: 12px;
}
.engagement-title {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 8px;
  color: $text-primary;
}
.engagement-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
  font-size: 12px;
  border-bottom: 1px dashed $border-color;
  &:last-child { border-bottom: none; }
}
.ei-title {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ei-rate {
  font-weight: 600;
  color: $warning-color;
  min-width: 48px;
  text-align: right;
}
.ei-gmv {
  font-weight: 600;
  color: $success-color;
  min-width: 60px;
  text-align: right;
}
.ei-suggestion {
  font-size: 11px;
  color: $text-disabled;
  flex-basis: 100%;
  padding-left: 0;
}
.engagement-empty {
  font-size: 12px;
  color: $text-disabled;
  padding: 8px 0;
}

/* 区块加载中：骨架屏占位 */
.skeleton-box {
  padding: $spacing-lg;
}

/* 区块加载失败：错误提示 + 重试 */
.error-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: $spacing-sm;
  padding: $spacing-xl;
  color: $text-secondary;

  .empty-icon { font-size: 40px; color: $danger-color; opacity: 0.7; }
  p { margin: 0; font-size: 13px; }
}

.profile-error,
.attribution-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: $spacing-sm;
  padding: $spacing-lg 0;

  p { margin: 0; font-size: 12px; color: $danger-color; }
}
.engagement-actions {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid $border-color;
}
.ea-item {
  font-size: 12px;
  color: $text-secondary;
  padding: 2px 0;
}

/* Easel 账号画像 + 归因分析 卡片等高对齐 */
.easel-cards {
  :deep(.el-card) {
    height: 100%;
    display: flex;
    flex-direction: column;
  }
}

/* 账号画像 */
.profile-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.profile-item {
  padding: 8px;
  border-radius: 6px;
  background: var(--el-fill-color-light);
}
.profile-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
}
.profile-name {
  font-weight: 600;
  font-size: 13px;
}
.profile-meta {
  display: flex;
  gap: 8px;
  font-size: 11px;
  color: $text-secondary;
  margin-top: 2px;
  flex-wrap: wrap;
}
.profile-gmv {
  font-weight: 600;
  color: $success-color;
}

/* 归因分析 */
.attribution-sections {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.attr-section {
  &:not(:first-child) { border-top: 1px solid $border-color; padding-top: 8px; }
}
.attr-title {
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 4px;
  color: $text-primary;
}
.attr-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
  font-size: 11px;
}
.attr-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.attr-gmv {
  font-weight: 600;
  color: $success-color;
  min-width: 60px;
  text-align: right;
}
.attr-rate {
  color: $text-disabled;
  font-size: 10px;
}

/* 网格 */
.work-grid {
  display: grid;
  grid-template-columns: 1fr 340px;
  gap: $spacing-lg;
  align-items: start;
}

@media (max-width: 1180px) {
  .work-grid { grid-template-columns: 1fr; }
}

.col-side {
  position: sticky;
  top: $spacing-md;
}

.block { padding: $spacing-lg; }

/* 任务行 */
.task-stack {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.task-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 9px 8px;
  border-radius: 9px;
  transition: background $transition-fast;

  &:hover { background: rgba(var(--app-primary-rgb), 0.05); }
  .status-dot { margin-top: 6px; }
}

.tr-main { flex: 1; min-width: 0; }

.tr-title {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.tr-name {
  font-size: 12px;
  font-weight: 500;
  color: $text-primary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 60%;
}

.tr-stage {
  margin-left: auto;
  font-size: 11px;
  color: $primary-light;
  font-variant-numeric: tabular-nums;
}

.tr-bar {
  margin-top: 6px;
  height: 4px;
  border-radius: $radius-full;
  background: rgba(var(--app-primary-rgb), 0.12);
  overflow: hidden;
}

.tr-fill {
  height: 100%;
  border-radius: $radius-full;
  background: var(--app-primary);
  transition: width 0.5s ease;
}

.recent-list {
  display: flex;
  flex-direction: column;
  gap: $spacing-md;
}

/* 快捷 */
.quick-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

@media (max-width: 1180px) {
  .quick-grid { grid-template-columns: repeat(3, 1fr); }
}

.quick-item {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 10px;
  border-radius: 9px;
  border: 1px solid $border-color;
  background: rgba(255, 255, 255, 0.015);
  text-align: left;
  transition: all $transition-fast;

  &:hover {
    border-color: rgba(var(--app-primary-rgb), 0.4);
    background: rgba(var(--app-primary-rgb), 0.06);
  }
}

.qi-icon {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: rgba(var(--app-primary-rgb), 0.12);
  color: $primary-color;
  font-size: 14px;
  flex-shrink: 0;
}

.qi-text {
  display: flex;
  flex-direction: column;
  line-height: 1.3;
  min-width: 0;
}

.qi-label {
  font-size: 12px;
  font-weight: 600;
  color: $text-primary;
}

.qi-desc {
  font-size: 10px;
  color: $text-disabled;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 待发布 */
.publish-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.publish-item {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: $text-secondary;
}

.pi-title {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mini-empty {
  font-size: 11px;
  color: $text-disabled;
  padding: 10px 0;
}

/* 模型状态 */
.model-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.model-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  /* 移动端触控目标至少 44px 高，避免误触 */
  min-height: 44px;
  padding: 8px 10px;
  border-radius: 10px;
  transition: background $transition-fast;

  &:hover { background: rgba(var(--app-primary-rgb), 0.05); }
}

.model-label {
  width: 56px;
  color: $text-secondary;
  flex-shrink: 0;
}

.model-value {
  color: $text-disabled;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;

  &.ok { color: $success-color; }
}
.attention-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 14px;
  border: 1px solid $border-color;
  border-radius: 10px;
  background: rgba(255, 159, 10, 0.06);
}
.att-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-right: 4px;
  color: $warning-color;
  font-size: $font-size-sm;
  font-weight: 600;
}
.att-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.05);
  color: $text-secondary;
  font-size: 12px;
  cursor: pointer;

  &.err { color: $danger-color; border-color: rgba(255, 69, 58, 0.3); }
  &.warn { color: $warning-color; border-color: rgba(255, 159, 10, 0.3); }
  &:hover { background: rgba(255, 255, 255, 0.1); }
}
</style>
