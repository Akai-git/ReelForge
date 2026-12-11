<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  TrendCharts,
  VideoPlay,
  Search,
  Link,
  Delete,
  Picture,
  User,
  Refresh,
  DataLine,
  Trophy,
  DocumentCopy,
  MagicStick,
} from '@element-plus/icons-vue'
import PageHeader from '@/components/common/PageHeader.vue'
import MetricCard from '@/components/common/MetricCard.vue'
import { useAppStore } from '@/stores'
import { useReferenceStore } from '@/stores/reference'
import { growthApi } from '@/utils/api'
import { openSafeUrl } from '@/utils/helpers'
import { copyWithFeedback } from '@/utils/clipboard'
import { formatCompactNumber as formatCount } from '@/stores/helpers'
import type { TrendItem } from '@/types'

const router = useRouter()
const appStore = useAppStore()
const referenceStore = useReferenceStore()

/** 统一平台标识：搜索接口返回 xhs，库里可能存 xiaohongshu */
const platformMeta: Record<string, { label: string; key: string; tone: string }> = {
  douyin: { label: '抖音', key: 'douyin', tone: 'primary' },
  xhs: { label: '小红书', key: 'xhs', tone: 'err' },
  xiaohongshu: { label: '小红书', key: 'xhs', tone: 'err' },
  kuaishou: { label: '快手', key: 'kuaishou', tone: 'warn' },
}
const platformOf = (p: string) => platformMeta[p] || { label: p || '未知', key: p, tone: 'muted' }

/* ================= 搜索条件 ================= */
const keyword = ref('')
const platforms = ref<string[]>(['douyin', 'xhs'])
const sort = ref<'popular' | 'latest' | 'general'>('popular')
const timeWindow = ref<'week' | 'day' | 'half_year' | 'all'>('week')
const contentType = ref<'video' | 'image' | 'all'>('video')
const limit = ref(20)

const searching = ref(false)
const results = ref<TrendItem[]>([])
const searchedKeyword = ref('')
const savedCount = ref(0)

/* 关键词建议：只填入输入框，由用户手动点「搜爆款」触发，避免误触直接采集 */
const hotKeywords = ['女装', '防晒衣', '露营', '零食', '猫粮', '收纳', '平价彩妆']

function pickHotKeyword(k: string) {
  keyword.value = k
}

/* ================= 采集账号登录态 ================= */
const loginState = ref<Record<string, boolean>>({})
const loginLoading = ref(false)

async function loadLoginState() {
  loginLoading.value = true
  try {
    const res: any = await growthApi.loginInfo()
    const map: Record<string, boolean> = {}
    for (const p of res?.platforms || []) map[platformOf(p.id || p.platform).key] = Boolean(p.logged_in)
    loginState.value = map
  } catch {
    // 采集内核没装/没起来时不打扰：登录态只作为提示，不阻断页面
    loginState.value = {}
  } finally {
    loginLoading.value = false
  }
}

/** 当前选中平台里有没有一个已登录的；一个都没登录时搜索结果大概率为空 */
const anyPlatformLogged = computed(() => platforms.value.some((p) => loginState.value[platformOf(p).key]))

/* ================= 搜索 ================= */
/* ================= 搜索失败：常驻提示，未登录时直接给登录按钮 ================= */
const searchError = ref<{ text: string; needLogin: boolean } | null>(null)

const goCrawlLogin = () => router.push({ path: '/settings', hash: '#trends-login' })
/** 后端把鉴权失败写成人话（含「需要先登录采集账号 / 扫码」），据此决定要不要给按钮 */
const needLoginError = (text: string) =>
  /AUTH_REQUIRED|AUTH_EXPIRED|需要先登录|未登录|登录态|扫码/i.test(text)

async function doSearch(kw?: string) {
  const q = (kw ?? keyword.value).trim()
  if (!q) {
    ElMessage.warning('先输入一个关键词，例如「防晒衣」')
    return
  }
  if (!platforms.value.length) {
    ElMessage.warning('至少选一个平台')
    return
  }
  // 所选平台全都没登录：先问一句，确认后直接跳登录页，省得白搜一轮
  const unlogged = platforms.value.filter((p) => loginState.value[p] === false)
  if (unlogged.length && unlogged.length === platforms.value.length) {
    try {
      await ElMessageBox.confirm(
        `${unlogged.map((p) => platformOf(p).label).join('、')}还没有登录账号，平台要求登录后才会返回搜索结果。现在去「设置 → 账号登录」登录？`,
        '账号未登录',
        { type: 'warning', confirmButtonText: '去登录', cancelButtonText: '仍然搜索' },
      )
      void goCrawlLogin()
      return
    } catch {
      // 用户选择仍然搜索：继续走，失败原因会显示在下方
    }
  }
  keyword.value = q
  searching.value = true
  searchError.value = null
  // 记录搜索前的库总量：搜完对比出「新增了几条」，让爆款库的积累看得见
  const beforeCount = appStore.trends.length
  try {
    const res: any = await growthApi.trendsSearch({
      keyword: q,
      platforms: platforms.value.join(','),
      sort: sort.value,
      time: timeWindow.value === 'all' ? undefined : timeWindow.value,
      type: contentType.value,
      limit: limit.value,
      save: '1',
    })
    results.value = (res?.items || []).map((t: any) => ({ ...t }))
    searchedKeyword.value = q
    savedCount.value = Number(res?.stats?.saved || 0)
    mode.value = 'results'
    sortBy.value = 'heat'
    if (!results.value.length) {
      ElMessage.info('没搜到匹配的爆款，换个关键词或放宽时间窗')
    } else {
      await reloadLibrary()
      const added = Math.max(0, appStore.trends.length - beforeCount)
      ElMessage.success(`搜到 ${results.value.length} 条，新增入库 ${added} 条，爆款库共 ${appStore.trends.length} 条`)
    }
  } catch (e) {
    // 拦截器已弹提示，这里留一条常驻的：能把「去登录采集账号」按钮留在页面上
    const text = e instanceof Error ? e.message : '搜索失败'
    searchError.value = { text, needLogin: needLoginError(text) }
  } finally {
    searching.value = false
  }
}

async function reloadLibrary() {
  try {
    // 库会累积每次搜索的结果（超过 100 条很常见），后端单页最多 100，
    // 这里按 total 翻页取全量；上限 10 页兜底，避免异常 total 把请求拖死
    const all: TrendItem[] = []
    let pageNo = 1
    let total = 0
    do {
      const res: any = await growthApi.trends.list({ page: pageNo, pageSize: 100 })
      const list = Array.isArray(res) ? res : (Array.isArray(res?.list) ? res.list : [])
      total = Number(res?.total ?? list.length)
      all.push(...list)
      pageNo += 1
    } while (all.length < total && pageNo <= 10)
    appStore.trends = all
  } catch {
    // 库刷新失败不影响本轮结果
  }
}

/* ================= 列表：本轮结果 / 爆款库 ================= */
const mode = ref<'results' | 'library'>('results')
const sortBy = ref<'heat' | 'likes' | 'collects' | 'latest'>('heat')
const platformFilter = ref<'all' | string>('all')
const libraryKeyword = ref('')

const sourceList = computed<TrendItem[]>(() => (mode.value === 'results' ? results.value : appStore.trends))

/** 爆款指数：搜索结果有 viral（0-100）；旧数据只有 heat，兜底用它 */
const scoreOf = (t: TrendItem) => Number((t as any).viral ?? t.heat ?? 0)

const filtered = computed(() => {
  const q = libraryKeyword.value.trim().toLowerCase()
  return sourceList.value.filter((t) => {
    const p = platformOf(t.platform).key
    if (platformFilter.value !== 'all' && p !== platformFilter.value) return false
    if (q && !`${t.title} ${t.author} ${(t.tags || []).join(' ')}`.toLowerCase().includes(q)) return false
    return true
  })
})

const sorted = computed(() => {
  const list = [...filtered.value]
  const at = (t: TrendItem) => new Date((t as any).publishedAt || t.capturedAt || 0).getTime() || 0
  const num = (t: TrendItem, key: 'likes' | 'collects') => Number((t as any)[key] || 0)
  switch (sortBy.value) {
    case 'likes': return list.sort((a, b) => num(b, 'likes') - num(a, 'likes'))
    case 'collects': return list.sort((a, b) => num(b, 'collects') - num(a, 'collects'))
    case 'latest': return list.sort((a, b) => at(b) - at(a))
    default: return list.sort((a, b) => scoreOf(b) - scoreOf(a))
  }
})

const page = ref(1)
const pageSize = ref(10)
const paged = computed(() => {
  const start = (page.value - 1) * pageSize.value
  return sorted.value.slice(start, start + pageSize.value)
})
watch([sortBy, platformFilter, libraryKeyword, mode], () => { page.value = 1 })
watch(pageSize, () => { page.value = 1 })
/** 切到别的列表时清空勾选：两边的数据不是一批，留着会误删 */
watch(mode, () => { selected.value = new Set() })

/* ================= 统计 ================= */
/* 播放量 / 互动率已不展示（抖音、小红书的搜索接口不返回播放量，算出来也是误导），指标卡只看点赞和收藏 */
const stats = computed(() => {
  const list = filtered.value
  const likes = list.reduce((s, t) => s + (t.likes || 0), 0)
  const collects = list.reduce((s, t) => s + Number((t as any).collects || 0), 0)
  return {
    count: list.length,
    avgLikes: list.length ? Math.round(likes / list.length) : 0,
    maxLikes: list.reduce((m, t) => Math.max(m, t.likes || 0), 0),
    avgCollects: list.length ? Math.round(collects / list.length) : 0,
  }
})

/* ================= 封面兜底 / 时间展示 ================= */
const brokenCovers = ref<Set<string>>(new Set())
function markCoverBroken(id: string) {
  if (brokenCovers.value.has(id)) return
  const next = new Set(brokenCovers.value)
  next.add(id)
  brokenCovers.value = next
}

function relativeTime(t: TrendItem) {
  const raw = (t as any).publishedAt || t.capturedAt
  const ts = new Date(raw || 0).getTime()
  if (!ts) return '—'
  const diff = Date.now() - ts
  if (diff < 0) return '刚刚'
  const min = Math.floor(diff / 60000)
  if (min < 60) return `${Math.max(1, min)} 分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.floor(hour / 24)
  if (day < 30) return `${day} 天前`
  const month = Math.floor(day / 30)
  if (month < 12) return `${month} 个月前`
  return `${Math.floor(month / 12)} 年前`
}

function openSource(url?: string) {
  if (!openSafeUrl(url)) ElMessage.warning('这条没有可用的原视频链接')
}

/** 复刻页的 platform 取值与搜索接口不同（xhs→xiaohongshu） */
const clonePlatform: Record<string, string> = {
  douyin: 'douyin', kuaishou: 'kuaishou', xhs: 'xiaohongshu', xiaohongshu: 'xiaohongshu',
}

/** 复刻：把原视频链接和平台一并带过去，复刻页直接开始解析，不用再粘贴一次 */
function cloneVideo(t: TrendItem) {
  const query: Record<string, string> = { trend: t.id, title: t.title }
  if (t.sourceUrl) query.url = t.sourceUrl
  const p = clonePlatform[platformOf(t.platform).key]
  if (p) query.platform = p
  void router.push({ path: '/video-studio', query: { ...query, mode: 'clone' } })
}

/**
 * 借鉴创作：有已完成的参考拆解直接引用；没有就进创作页，
 * 由参考拆解弹窗对这条爆款的原视频自动下载分析，不再绕到视频复刻。
 */
function borrowCreate(t: TrendItem) {
  const existing = referenceStore.findByTrend(t.id)
  if (existing) {
    void router.push({ path: '/video-studio', query: { mode: 'create', ref: existing.id } })
    return
  }
  const query: Record<string, string> = {
    mode: 'create',
    autoRef: '1',
    refTitle: t.title || '',
    refTrend: t.id,
  }
  if (t.sourceUrl) query.refUrl = t.sourceUrl
  void router.push({ path: '/video-studio', query })
}

/** 复制爆款标题：复刻页可按标题检索回填，先把标题放到剪贴板 */
function copyTitle(t: TrendItem) {
  void copyWithFeedback(t.title || '', '标题已复制')
}

/* ================= 库：多选删除 ================= */
const selected = ref<Set<string>>(new Set())
const deleting = ref(false)
const allSelected = computed(() => paged.value.length > 0 && paged.value.every((t) => selected.value.has(t.id)))
const someSelected = computed(() => paged.value.some((t) => selected.value.has(t.id)) && !allSelected.value)

function toggleSelect(id: string) {
  const next = new Set(selected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selected.value = next
}

function toggleSelectAll() {
  const next = new Set(selected.value)
  if (allSelected.value) paged.value.forEach((t) => next.delete(t.id))
  else paged.value.forEach((t) => next.add(t.id))
  selected.value = next
}

async function deleteSelected() {
  const ids = [...selected.value]
  if (!ids.length) return
  try {
    await ElMessageBox.confirm(
      `删除 ${ids.length} 条？本轮结果与爆款库会一起移除，只删本地记录，不影响平台上的视频。`,
      '删除确认',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  deleting.value = true
  try {
    const res = await growthApi.trendsBatchDelete(ids)
    const removed = new Set(ids)
    appStore.trends = appStore.trends.filter((t) => !removed.has(t.id))
    results.value = results.value.filter((t) => !removed.has(t.id))
    selected.value = new Set()
    const maxPage = Math.max(1, Math.ceil(sorted.value.length / pageSize.value))
    if (page.value > maxPage) page.value = maxPage
    ElMessage.success(`已删除 ${res?.deleted ?? ids.length} 条`)
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '删除失败')
  } finally {
    deleting.value = false
  }
}

onMounted(() => {
  void loadLoginState()
  void reloadLibrary()
})
</script>

<template>
  <div class="page">
    <PageHeader title="爆款视频" subtitle="按关键词搜抖音 / 小红书 / 快手的爆款视频，看中即复刻">
      <template #actions>
        <el-button :loading="loginLoading" @click="loadLoginState">
          <el-icon><Refresh /></el-icon>刷新登录态
        </el-button>
        <el-button type="primary" @click="router.push('/video-studio?mode=clone')">
          <el-icon><VideoPlay /></el-icon>手动复刻
        </el-button>
      </template>
    </PageHeader>

    <!-- 搜索区：页面第一屏就是找视频，不是浏览列表 -->
    <section class="panel search-hero">
      <div class="hero-row">
        <el-input
          v-model="keyword"
          size="large"
          placeholder="输入商品 / 品类 / 人群词；用逗号分隔可一次搜多个词，例如「防晒衣,学生党零食」"
          clearable
          class="hero-input"
          @keyup.enter="doSearch()"
        >
          <template #prefix><el-icon><Search /></el-icon></template>
        </el-input>
        <el-select
          v-model="platforms"
          multiple
          collapse-tags
          collapse-tags-tooltip
          size="large"
          class="hero-platforms"
          placeholder="平台"
        >
          <el-option label="抖音" value="douyin" />
          <el-option label="小红书" value="xhs" />
          <el-option label="快手" value="kuaishou" />
        </el-select>
        <el-button type="primary" size="large" :loading="searching" @click="doSearch()">
          <el-icon><Search /></el-icon>搜爆款
        </el-button>
      </div>

      <div class="filter-row">
        <span class="filter-label">排序</span>
        <el-radio-group v-model="sort" size="small" :disabled="searching">
          <el-radio-button value="popular">最热</el-radio-button>
          <el-radio-button value="latest">最新</el-radio-button>
          <el-radio-button value="general">综合</el-radio-button>
        </el-radio-group>

        <span class="filter-label">发布时间</span>
        <el-select v-model="timeWindow" size="small" style="width: 104px" :disabled="searching">
          <el-option label="一天内" value="day" />
          <el-option label="一周内" value="week" />
          <el-option label="半年内" value="half_year" />
          <el-option label="不限" value="all" />
        </el-select>

        <span class="filter-label">内容</span>
        <el-select v-model="contentType" size="small" style="width: 88px" :disabled="searching">
          <el-option label="视频" value="video" />
          <el-option label="图文" value="image" />
          <el-option label="全部" value="all" />
        </el-select>

        <span class="filter-label">条数</span>
        <!-- 手动输入：每个平台每个词抓多少条（1~100），不放下拉框，避免只能选预设值 -->
        <el-input-number
          v-model="limit"
          :min="1"
          :max="100"
          :step="10"
          step-strictly
          size="small"
          controls-position="right"
          style="width: 96px"
          :disabled="searching"
        />

        <span class="filter-tip">
          每个平台每个词抓多少条（最多 100）；关键词可用逗号分隔。
        </span>
      </div>

      <div v-if="!searchedKeyword" class="hot-words">
        <span class="hot-label">试试</span>
        <button
          v-for="k in hotKeywords"
          :key="k"
          class="hot-word"
          :class="{ active: keyword === k }"
          @click="pickHotKeyword(k)"
        >{{ k }}</button>
      </div>

      <!-- 登录态：没登录几乎搜不到（平台会返回空） -->
      <div class="login-line">
        <span class="login-label">
          <el-icon><User /></el-icon>登录账号
        </span>
        <span
          v-for="(meta, key) in { douyin: platformMeta.douyin, xhs: platformMeta.xhs, kuaishou: platformMeta.kuaishou }"
          :key="key"
          :class="['login-chip', loginState[key] ? 'ok' : 'off']"
        >
          {{ meta.label }}{{ loginState[key] ? '已登录' : '未登录' }}
        </span>
        <span v-if="!anyPlatformLogged && !loginLoading" class="login-warn">
          所选平台未登录，可能搜不到数据 ——
          <a class="login-link" @click="goCrawlLogin">去设置 → 账号登录</a>
        </span>
      </div>

      <!-- 搜索失败：常驻提示，未登录时一键去扫码（toast 关掉就找不到入口了） -->
      <div v-if="searchError" class="search-err">
        <span class="search-err-text">
          <b>{{ searchError.needLogin ? '账号未登录' : '搜索没有成功' }}</b>
          {{ searchError.text }}
        </span>
        <el-button v-if="searchError.needLogin" size="small" type="primary" @click="goCrawlLogin">
          去登录账号
        </el-button>
        <a class="login-link" @click="searchError = null">收起</a>
      </div>
    </section>

    <el-row :gutter="14" class="mb-lg">
      <el-col :xs="12" :md="6"><MetricCard label="当前列表" :value="stats.count" unit="条" :icon="TrendCharts" tone="blue" hint="本轮结果或爆款库" /></el-col>
      <el-col :xs="12" :md="6">
        <MetricCard label="平均点赞" :value="formatCount(stats.avgLikes)" :icon="VideoPlay" tone="green" hint="这批选题的量级" />
      </el-col>
      <el-col :xs="12" :md="6">
        <MetricCard label="最高点赞" :value="formatCount(stats.maxLikes)" :icon="Trophy" tone="amber" hint="同批里最热的那条" />
      </el-col>
      <el-col :xs="12" :md="6">
        <MetricCard label="平均收藏" :value="formatCount(stats.avgCollects)" :icon="DataLine" tone="violet" hint="收藏高说明有复用价值" />
      </el-col>
    </el-row>

    <section class="panel list-panel">
      <div class="list-head">
        <div class="mode-switch">
          <button
            :class="['mode-btn', { active: mode === 'results' }]"
            @click="mode = 'results'"
          >
            本轮结果 <span class="mode-num">{{ results.length }}</span>
          </button>
          <button
            :class="['mode-btn', { active: mode === 'library' }]"
            @click="mode = 'library'"
          >
            爆款库 <span class="mode-num">{{ appStore.trends.length }}</span>
          </button>
        </div>

        <div class="list-tools">
          <el-select v-model="platformFilter" size="small" style="width: 112px">
            <el-option label="全部平台" value="all" />
            <el-option label="抖音" value="douyin" />
            <el-option label="小红书" value="xhs" />
            <el-option label="快手" value="kuaishou" />
          </el-select>
          <el-select v-model="sortBy" size="small" style="width: 118px">
            <el-option label="按爆款指数" value="heat" />
            <el-option label="按点赞" value="likes" />
            <el-option label="按收藏" value="collects" />
            <el-option label="按发布时间" value="latest" />
          </el-select>
          <el-input v-model="libraryKeyword" size="small" placeholder="过滤标题 / 作者 / 标签" clearable style="width: 200px">
            <template #prefix><el-icon><Search /></el-icon></template>
          </el-input>
        </div>
      </div>

      <!-- 批量操作：本轮结果和爆款库都能选，本轮结果本来就已经入库，删了同步消失 -->
      <div v-if="sorted.length" class="batch-bar">
        <el-checkbox :model-value="allSelected" :indeterminate="someSelected" @change="toggleSelectAll">
          全选本页
        </el-checkbox>
        <span class="batch-count">已选 {{ selected.size }} 条</span>
        <el-button
          size="small"
          type="danger"
          plain
          :icon="Delete"
          :disabled="!selected.size"
          :loading="deleting"
          @click="deleteSelected"
        >
          批量删除
        </el-button>
        <span class="batch-hint">
          {{
            mode === 'library'
              ? '库里的视频只存一份，机器人流水线也读这里'
              : '删除会同步从爆款库移除'
          }}
        </span>
      </div>

      <div v-if="!sorted.length" class="empty-box">
        <el-icon class="empty-icon"><TrendCharts /></el-icon>
        <p v-if="mode === 'results'">输入关键词，搜一周内最热的视频。</p>
        <p v-else>爆款库为空，搜一次就会自动入库。</p>
      </div>

      <div v-else class="viral-list">
        <article v-for="(t, i) in paged" :key="t.id" class="viral-item">
          <el-checkbox
            class="viral-check"
            :model-value="selected.has(t.id)"
            @change="toggleSelect(t.id)"
          />
          <span :class="['rank', { top: (page - 1) * pageSize + i < 3 }]">{{ (page - 1) * pageSize + i + 1 }}</span>

          <img
            v-if="t.cover && !brokenCovers.has(t.id)"
            :src="t.cover"
            :alt="t.title"
            class="viral-cover"
            referrerpolicy="no-referrer"
            loading="lazy"
            @error="markCoverBroken(t.id)"
          />
          <div v-else class="viral-cover cover-ph"><el-icon><Picture /></el-icon></div>

          <div class="viral-main">
            <div class="viral-title" :title="t.title">{{ t.title || '（无标题）' }}</div>
            <div class="viral-meta">
              <span :class="['chip', platformOf(t.platform).tone]">{{ platformOf(t.platform).label }}</span>
              <span>{{ t.author || '未知作者' }}</span>
              <span v-if="t.duration" class="dot-sep">·</span>
              <span v-if="t.duration">{{ t.duration }}s</span>
              <span class="dot-sep">·</span>
              <span>{{ relativeTime(t) }}</span>
            </div>
            <div v-if="t.tags?.length" class="viral-tags">
              <span v-for="tag in t.tags.slice(0, 6)" :key="tag" class="mini-tag">#{{ tag }}</span>
            </div>
          </div>

          <div class="viral-stats">
            <div class="vs-item">
              <span class="vs-value num">{{ formatCount(t.likes || 0) }}</span>
              <span class="vs-label">点赞</span>
            </div>
            <div class="vs-item">
              <span class="vs-value num">{{ formatCount((t as any).comments || 0) }}</span>
              <span class="vs-label">评论</span>
            </div>
            <div class="vs-item">
              <span class="vs-value num">{{ formatCount((t as any).collects || 0) }}</span>
              <span class="vs-label">收藏</span>
            </div>
            <div class="vs-heat">
              <div class="heat-bar"><div class="heat-fill" :style="{ width: `${Math.min(100, scoreOf(t))}%` }" /></div>
              <span class="heat-num num" :title="`爆款指数 ${scoreOf(t)} / 100`">{{ scoreOf(t) }}</span>
            </div>
          </div>

          <div class="viral-actions">
            <el-button size="small" @click="copyTitle(t)">
              <el-icon><DocumentCopy /></el-icon>复制标题
            </el-button>
            <el-button v-if="t.sourceUrl" size="small" @click="openSource(t.sourceUrl)">
              <el-icon><Link /></el-icon>原视频
            </el-button>
            <el-button size="small" type="primary" @click="cloneVideo(t)">复刻原片</el-button>
            <el-button size="small" plain @click="borrowCreate(t)">
              <el-icon><MagicStick /></el-icon>借鉴创作
            </el-button>
          </div>
        </article>
      </div>

      <div v-if="sorted.length" class="pager">
        <el-pagination
          v-model:current-page="page"
          v-model:page-size="pageSize"
          :total="sorted.length"
          :page-sizes="[10, 20, 50, 100]"
          layout="total, sizes, prev, pager, next"
          small
          background
        />
      </div>
    </section>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.search-hero {
  padding: $spacing-lg;
  margin-bottom: $spacing-lg;
  background:
    radial-gradient(120% 140% at 0% 0%, rgba(var(--app-primary-rgb), 0.10), transparent 60%),
    $bg-card;
}

.hero-row {
  display: flex;
  gap: $spacing-sm;
  align-items: center;
}

.hero-input { flex: 1; }
.hero-platforms { width: 190px; }

.filter-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: $spacing-md;
  flex-wrap: wrap;
}

.filter-label {
  font-size: 11px;
  color: $text-disabled;
}

.filter-tip {
  margin-left: auto;
  font-size: 11px;
  color: $text-disabled;
}

.hot-words {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 10px;
  flex-wrap: wrap;
}

.hot-label {
  font-size: 11px;
  color: $text-disabled;
}

.hot-word {
  border: 1px solid $border-color;
  background: transparent;
  color: $text-secondary;
  font-size: 11px;
  padding: 2px 10px;
  border-radius: $radius-full;
  cursor: pointer;
  transition: all $transition-fast;

  &:hover {
    color: $primary-color;
    border-color: rgba(var(--app-primary-rgb), 0.4);
    background: rgba(var(--app-primary-rgb), 0.06);
  }

  &.active {
    color: $primary-color;
    border-color: rgba(var(--app-primary-rgb), 0.5);
    background: rgba(var(--app-primary-rgb), 0.1);
  }
}

.login-line {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px dashed $border-color;
  flex-wrap: wrap;
  font-size: 11px;
}

.login-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: $text-disabled;
}

.login-chip {
  padding: 1px 8px;
  border-radius: $radius-full;
  border: 1px solid $border-color;

  &.ok { color: $success-color; border-color: rgba(var(--app-success-rgb), 0.35); }
  &.off { color: $text-disabled; }
}

.login-warn { color: $warning-color; }

.login-link {
  color: $primary-color;
  cursor: pointer;
  text-decoration: underline;
}

/* 搜索失败条：右侧按钮对齐，长文案可换行 */
.search-err {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 10px;
  padding: 8px 12px;
  border: 1px solid rgba(var(--app-danger-rgb), 0.45);
  border-radius: $radius-md;
  background: rgba(var(--app-danger-rgb), 0.06);
  font-size: 12px;
}

.search-err-text {
  flex: 1 1 auto;
  min-width: 0;
  color: $text-secondary;
  line-height: 1.6;

  b {
    margin-right: 6px;
    color: $danger-color;
  }
}

.list-panel { padding: $spacing-lg; }

.list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $spacing-md;
  flex-wrap: wrap;
  margin-bottom: $spacing-md;
}

.mode-switch {
  display: inline-flex;
  padding: 3px;
  gap: 3px;
  border-radius: $radius-full;
  background: rgba(var(--app-primary-rgb), 0.07);
}

.mode-btn {
  border: 0;
  background: transparent;
  color: $text-secondary;
  font-size: 12px;
  padding: 5px 14px;
  border-radius: $radius-full;
  cursor: pointer;
  transition: all $transition-fast;

  &.active {
    background: $bg-card;
    color: $text-primary;
    font-weight: 600;
    box-shadow: 0 1px 6px rgba(0, 0, 0, 0.08);
  }
}

.mode-num {
  font-family: $font-mono;
  font-size: 11px;
  color: $text-disabled;
  margin-left: 2px;
}

.list-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.batch-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  margin-bottom: 8px;
  border-radius: 8px;
  border: 1px dashed $border-color;
  font-size: 12px;

  .batch-count { color: $text-primary; }
  .batch-hint { margin-left: auto; color: $text-disabled; }
}

.empty-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 48px 0;
  color: $text-disabled;
  font-size: 12px;

  .empty-icon { font-size: 26px; opacity: 0.6; }
}

.viral-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.viral-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px;
  border-radius: 10px;
  border: 1px solid transparent;
  transition: all $transition-fast;

  &:hover {
    background: rgba(var(--app-primary-rgb), 0.05);
    border-color: $border-color;
  }
}

.viral-check {
  flex: 0 0 auto;
  margin-right: -4px;
}

.rank {
  width: 20px;
  font-family: $font-mono;
  font-size: 13px;
  font-weight: 600;
  color: $text-disabled;
  text-align: center;
  flex-shrink: 0;

  &.top { color: $warning-color; }
}

.viral-cover {
  width: 58px;
  height: 58px;
  border-radius: 8px;
  object-fit: cover;
  flex-shrink: 0;
  border: 1px solid $border-color;
}

.cover-ph {
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(var(--app-primary-rgb), 0.05);
  color: $text-disabled;
  font-size: 18px;
}

.viral-main { flex: 1; min-width: 0; }

.viral-title {
  font-size: 13px;
  font-weight: 600;
  color: $text-primary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.viral-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 3px;
  font-size: 11px;
  color: $text-disabled;
  flex-wrap: wrap;
}

.viral-tags {
  display: flex;
  gap: 5px;
  margin-top: 4px;
  flex-wrap: wrap;
}

.mini-tag {
  font-size: 10px;
  color: $cyan-color;
  opacity: 0.85;
}

.dot-sep { opacity: 0.5; }

.viral-stats {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}

.vs-item {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
}

.vs-value {
  font-size: 13px;
  font-weight: 600;
  color: $text-primary;
}

.vs-label {
  font-size: 10px;
  color: $text-disabled;
}

.vs-heat {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 76px;
}

.heat-bar {
  flex: 1;
  height: 4px;
  border-radius: $radius-full;
  background: rgba(var(--app-primary-rgb), 0.12);
  overflow: hidden;
}

.heat-fill {
  height: 100%;
  background: var(--app-primary);
  border-radius: $radius-full;
}

.heat-num {
  font-size: 10px;
  color: $text-secondary;
  min-width: 18px;
}

.viral-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}

.pager {
  display: flex;
  justify-content: flex-end;
  padding: 12px 4px 2px;
}

@media (max-width: 900px) {
  .hero-row { flex-wrap: wrap; }
  .hero-platforms { width: 100%; }
  .filter-tip { margin-left: 0; width: 100%; }
  .viral-stats { display: none; }
  .viral-item {
    flex-wrap: wrap;
    .viral-actions {
      flex-direction: row;
      width: 100%;
      justify-content: flex-end;
      margin-top: 6px;
    }
  }
}
</style>
