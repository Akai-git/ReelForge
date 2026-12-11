<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  DataAnalysis,
  Plus,
  Trophy,
  Delete,
  TrendCharts,
  MagicStick,
  VideoPlay,
  Refresh,
  Search,
  Picture,
} from '@element-plus/icons-vue'
import PageHeader from '@/components/common/PageHeader.vue'
import MetricCard from '@/components/common/MetricCard.vue'
import { useAppStore } from '@/stores'
import { growthApi, automationApi, videoApi } from '@/utils/api'
import { generateId } from '@/utils/helpers'
import type { ABTest, ABVariant, Product } from '@/types'

const appStore = useAppStore()

const dialogOpen = ref(false)

const form = reactive({
  productId: '',
  variantCount: 3,
})

const product = computed(() => appStore.getProduct(form.productId))

/** 取商品封面：首图优先，兼容历史单图字段 */
function productImage(p: Product | undefined): string {
  if (!p) return ''
  const legacy = (p as any).image || (p as any).imageUrl
  return String(p.images?.[0] || legacy || '')
}

/** 商品库存的是平台键，页面上不要露出 other 这种内部枚举 */
function platformLabel(platform?: string): string {
  const key = String(platform || '').toLowerCase()
  const map: Record<string, string> = {
    '1688': '1688', taobao: '淘宝', tmall: '天猫', jd: '京东',
    douyin: '抖音', kuaishou: '快手', xiaohongshu: '小红书', xhs: '小红书', other: '其他',
  }
  return map[key] || platform || '未标注'
}

/* ============ 列表：按商品标题搜索 ============ */
const searchKeyword = ref('')
/** 当前悬停标题的测试 id：悬停标题时放大对应商品封面 */
const hoverThumb = ref('')
const filteredTests = computed(() => {
  const q = searchKeyword.value.trim().toLowerCase()
  if (!q) return appStore.abTests
  return appStore.abTests.filter((t) =>
    `${t.productName} ${t.name}`.toLowerCase().includes(q),
  )
})

/* ============ 统计 ============ */
const stats = computed(() => {
  const tests = appStore.abTests
  const variants = tests.flatMap((t) => t.variants)
  const totalOrders = variants.reduce((s, v) => s + v.orders, 0)
  const totalGmv = variants.reduce((s, v) => s + v.gmv, 0)
  const bestRoi = Math.max(...variants.map((v) => roiOf(v)), 0)
  return {
    running: tests.filter((t) => t.status === 'running').length,
    variants: variants.length,
    totalOrders,
    totalGmv,
    bestRoi,
  }
})

function roiOf(v: ABVariant) {
  // 简化口径：以千次播放带来的 GMV 作为投放效率参考
  if (!v.views) return 0
  return Math.round((v.gmv / v.views) * 1000)
}

function cvrOf(v: ABVariant) {
  if (!v.views) return 0
  return ((v.orders / v.views) * 100).toFixed(2)
}

/** 互动率：点赞 + 评论 占播放的比例 */
function engagementOf(v: ABVariant) {
  if (!v.views) return 0
  return (((v.likes + v.comments) / v.views) * 100).toFixed(1)
}

function isWinner(test: ABTest, v: ABVariant) {
  return test.winnerId === v.id
}

/**
 * 转化率显著性：两比例 z 检验（正态近似）。
 * 原来点「设为优胜」纯靠肉眼，播放 50 和 5 万的差距也会被当成结论；
 * 这里给一个最小可信提示：样本不足直接说，够了再报 p 值。
 */
function normalCdf(z: number): number {
  // Abramowitz-Stegun 误差函数近似，精度足够判定 0.05 阈值
  const t = 1 / (1 + 0.2316419 * Math.abs(z))
  const d = 0.3989423 * Math.exp((-z * z) / 2)
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))))
  return z > 0 ? 1 - p : p
}

const MIN_VIEWS = 200

const significance = computed(() => {
  const results: Record<string, { verdict: string; detail: string; tone: 'ok' | 'warn' | 'muted' }> = {}
  for (const test of appStore.abTests) {
    const pool = test.variants
      .filter((v) => (v.views || 0) > 0)
      .sort((a, b) => (b.orders / Math.max(b.views, 1)) - (a.orders / Math.max(a.views, 1)))
    if (pool.length < 2) {
      results[test.id] = { verdict: '样本不足', detail: '至少需要 2 个有播放的版本', tone: 'muted' }
      continue
    }
    const [best, second] = pool
    if (Math.min(best.views, second.views) < MIN_VIEWS) {
      results[test.id] = {
        verdict: '样本不足',
        detail: `两个版本各需至少 ${MIN_VIEWS} 播放（当前 ${best.views} / ${second.views}）`,
        tone: 'muted',
      }
      continue
    }
    const p1 = best.orders / best.views
    const p2 = second.orders / second.views
    const pooled = (best.orders + second.orders) / (best.views + second.views)
    const se = Math.sqrt(pooled * (1 - pooled) * (1 / best.views + 1 / second.views)) || 1e-9
    const z = (p1 - p2) / se
    const p = 2 * (1 - normalCdf(Math.abs(z)))
    const pText = p < 0.001 ? '<0.001' : p.toFixed(3)
    if (p < 0.05) {
      results[test.id] = {
        verdict: `${best.name} 显著领先`,
        detail: `转化 ${(p1 * 100).toFixed(1)}% vs ${(p2 * 100).toFixed(1)}%，p=${pText}（<0.05 可信）`,
        tone: 'ok',
      }
    } else {
      results[test.id] = {
        verdict: '差距未显著',
        detail: `${best.name} ${(p1 * 100).toFixed(1)}% vs ${second.name} ${(p2 * 100).toFixed(1)}%，p=${pText}，建议继续积累样本`,
        tone: 'warn',
      }
    }
  }
  return results
})

/** 每个测试内的最大订单数，用于条形图归一 */
function maxOrders(test: ABTest) {
  return Math.max(...test.variants.map((v) => v.orders), 1)
}

/* ============ 新建测试 ============ */
function openCreate() {
  form.productId = appStore.products[0]?.id || ''
  form.variantCount = 3
  dialogOpen.value = true
}

const creating = ref(false)
const generatingAngles = ref(false)
const backfilling = ref('')

async function createTest() {
  if (!form.productId) {
    ElMessage.warning('请选择商品')
    return
  }
  const p = product.value
  // 商品库现在只存商品本身，不再录入钩子：没有钩子就现场让模型按商品标题出一组角度，
  // 否则「商品库一件商品都没钩子」会让测款功能直接不可用。
  let angles = Array.isArray(p?.hooks) ? p!.hooks : []
  if (!angles.length) {
    generatingAngles.value = true
    try {
      const res: any = await videoApi.generateHooks({
        title: p?.name,
        sellingPoints: p?.sellingPoints,
        category: p?.category,
        count: Math.max(3, form.variantCount),
      })
      angles = (Array.isArray(res?.hooks) ? res.hooks : []).map((h: any) => String(h)).filter(Boolean)
    } catch {
      angles = []
    } finally {
      generatingAngles.value = false
    }
  }
  if (!angles.length) {
    ElMessage.warning('没拿到可用的钩子角度：先在「视频创作」里生成过一次钩子，或检查是否配置了语言模型')
    return
  }
  const labels = ['A', 'B', 'C', 'D', 'E']

  const variants: ABVariant[] = Array.from({ length: form.variantCount }, (_, i) => ({
    id: generateId('v_'),
    name: `${labels[i]} · ${angles[i % angles.length]}`,
    hookAngle: angles[i % angles.length],
    status: 'ready',
    views: 0,
    likes: 0,
    comments: 0,
    orders: 0,
    gmv: 0,
  }))

  const test: ABTest = {
    id: generateId('ab_'),
    name: p?.name || '未命名商品',
    productId: form.productId,
    productName: p?.name || '未命名商品',
    productImage: productImage(p),
    status: 'running',
    variants,
    startedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  }
  creating.value = true
  try {
    const saved = await growthApi.abTests.create(test) as ABTest
    appStore.abTests.unshift({ ...test, ...(saved || {}) })
    dialogOpen.value = false
    ElMessage.success(`已创建 ${variants.length} 个变体，发布后回填数据即可对比`)
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    creating.value = false
  }
}

async function pickWinner(test: ABTest, variant: ABVariant) {
  try {
    await growthApi.abTests.update(test.id, { winnerId: variant.id, status: 'decided' })
    const index = appStore.abTests.findIndex((t) => t.id === test.id)
    if (index !== -1) {
      appStore.abTests[index] = { ...appStore.abTests[index], winnerId: variant.id, status: 'decided' }
    }
    ElMessage.success(`已选定「${variant.name}」为优胜方案`)
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  }
}

async function removeTest(test: ABTest) {
  try {
    await ElMessageBox.confirm(`确定删除测试「${test.name}」吗？`, '删除确认', { type: 'warning' })
  } catch {
    return
  }
  try {
    await growthApi.abTests.remove(test.id)
    appStore.abTests = appStore.abTests.filter((t) => t.id !== test.id)
    ElMessage.success('已删除测试')
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  }
}

async function backfill(test: ABTest) {
  backfilling.value = test.id
  try {
    await automationApi.backfillABTest(test.id)
    const updated = await growthApi.abTests.get(test.id) as ABTest
    const index = appStore.abTests.findIndex((t) => t.id === test.id)
    if (index !== -1) appStore.abTests[index] = { ...appStore.abTests[index], ...updated }
    ElMessage.success('投放数据已从后端回填')
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    backfilling.value = ''
  }
}
</script>

<template>
  <div class="page">
    <PageHeader
      title="测款实验室"
      subtitle="多变体对比，用数据挑出最优款"
    >
      <template #actions>
        <el-button type="primary" @click="openCreate">
          <el-icon><Plus /></el-icon>新建测款
        </el-button>
      </template>
    </PageHeader>

    <el-row :gutter="14" class="mb-lg">
      <el-col :xs="12" :md="6"><MetricCard label="进行中测试" :value="stats.running" :icon="DataAnalysis" tone="blue" hint="同时对比的款数" /></el-col>
      <el-col :xs="12" :md="6"><MetricCard label="变体总数" :value="stats.variants" :icon="VideoPlay" tone="cyan" hint="所有测试的版本" /></el-col>
      <el-col :xs="12" :md="6"><MetricCard label="累计成交" :value="stats.totalOrders" unit="单" :icon="Trophy" tone="green" hint="全变体合计" /></el-col>
      <el-col :xs="12" :md="6"><MetricCard label="最高千播 GMV" :value="stats.bestRoi" unit="元" :icon="TrendCharts" tone="violet" hint="衡量投放效率" /></el-col>
    </el-row>

    <el-input
      v-model="searchKeyword"
      placeholder="按商品标题搜索"
      clearable
      :prefix-icon="Search"
      class="search-box mb-lg"
    />

    <div v-if="!appStore.abTests.length" class="empty-box panel">
      <el-icon class="empty-icon"><DataAnalysis /></el-icon>
      <p>还没有测款实验</p>
      <p class="text-xs">选商品生成变体，对比哪个更能卖</p>
      <el-button type="primary" size="small" class="mt-sm" @click="openCreate">
        <el-icon><Plus /></el-icon>新建第一个测款
      </el-button>
    </div>

    <div v-else-if="!filteredTests.length" class="empty-box panel">
      <el-icon class="empty-icon"><Search /></el-icon>
      <p>没有匹配「{{ searchKeyword }}」的测款</p>
    </div>

    <div v-else class="test-list">
      <article v-for="test in filteredTests" :key="test.id" class="test-card panel">
        <div class="test-head">
          <div :class="['test-thumb', { zoom: hoverThumb === test.id }]">
            <img
              v-if="test.productImage"
              :src="test.productImage"
              :alt="test.productName"
              referrerpolicy="no-referrer"
              loading="lazy"
            />
            <div v-else class="thumb-ph"><el-icon><Picture /></el-icon></div>
          </div>
          <div class="test-main">
            <div class="test-title-row">
              <span :class="['status-dot', test.status === 'decided' ? 'ok' : 'running']" />
              <h3
                class="test-title"
                :title="test.productName"
                @mouseenter="hoverThumb = test.id"
                @mouseleave="hoverThumb = ''"
              >{{ test.productName }}</h3>
              <span :class="['chip', test.status === 'decided' ? 'ok' : test.status === 'running' ? 'primary' : 'muted']">
                {{ test.status === 'decided' ? '已定款' : test.status === 'running' ? '数据采集中' : '已暂停' }}
              </span>
            </div>
            <div class="test-sub">
              {{ test.variants.length }} 个变体 · 开始于
              {{ new Date(test.startedAt).toLocaleDateString('zh-CN') }}
            </div>
          </div>
          <div class="test-actions">
            <el-button size="small" :loading="backfilling === test.id" @click="backfill(test)">
              <el-icon><Refresh /></el-icon>回填数据
            </el-button>
            <el-button size="small" @click="removeTest(test)"><el-icon><Delete /></el-icon></el-button>
          </div>
        </div>

        <div class="variant-grid">
          <div
            v-for="v in test.variants"
            :key="v.id"
            :class="['variant', { winner: isWinner(test, v) }]"
          >
            <div class="variant-head">
              <span class="variant-name">{{ v.name }}</span>
              <span v-if="isWinner(test, v)" class="winner-badge"><el-icon><Trophy /></el-icon>优胜</span>
            </div>
            <p class="variant-hook">「{{ v.hookAngle }}」</p>

            <div class="variant-metrics">
              <div class="vm"><span class="vm-value num">{{ (v.views || 0).toLocaleString() }}</span><span class="vm-label">播放</span></div>
              <div class="vm"><span class="vm-value num">{{ engagementOf(v) }}%</span><span class="vm-label">互动率</span></div>
              <div class="vm"><span class="vm-value num">{{ v.orders }}</span><span class="vm-label">成交</span></div>
              <div class="vm"><span class="vm-value num">¥{{ (v.gmv || 0).toLocaleString() }}</span><span class="vm-label">GMV</span></div>
            </div>

            <div class="variant-bar-row">
              <div class="variant-bar"><div class="variant-fill" :style="{ width: `${(v.orders / maxOrders(test)) * 100}%` }" /></div>
              <span class="variant-cvr num">转化 {{ cvrOf(v) }}%</span>
            </div>

            <el-button
              v-if="!isWinner(test, v) && test.status !== 'decided' && v.views > 0"
              size="small"
              text
              type="primary"
              class="pick-btn"
              @click="pickWinner(test, v)"
            >
              定为优胜方案
            </el-button>
          </div>
        </div>

        <div v-if="significance[test.id]" :class="['sig-line', significance[test.id].tone]">
          <strong>{{ significance[test.id].verdict }}</strong>
          <span>{{ significance[test.id].detail }}</span>
        </div>

        <div v-if="test.status === 'decided'" class="decided-note">
          <el-icon><MagicStick /></el-icon>
          <span>
            已锁定优胜，可用这个变体去创作：
            <router-link to="/video-studio?mode=create" class="link">按此变体出片 →</router-link>
          </span>
        </div>
      </article>
    </div>

    <!-- 新建弹窗 -->
    <el-dialog append-to-body v-model="dialogOpen" title="新建测款" width="520px" destroy-on-close>
      <div class="field">
        <label>选择商品</label>
        <el-select
          v-model="form.productId"
          placeholder="按标题搜索商品"
          filterable
          style="width: 100%"
          no-data-text="商品库暂无商品"
        >
          <el-option v-for="p in appStore.products" :key="p.id" :label="p.name" :value="p.id">
            <div class="option-product">
              <img
                v-if="productImage(p)"
                :src="productImage(p)"
                :alt="p.name"
                referrerpolicy="no-referrer"
                loading="lazy"
              />
              <div v-else class="option-product-ph"><el-icon><Picture /></el-icon></div>
              <div class="option-product-main">
                <span class="option-name">{{ p.name }}</span>
                <span class="option-meta">{{ platformLabel(p.platform) }}<template v-if="p.price"> · ¥{{ p.price }}</template></span>
              </div>
            </div>
          </el-option>
        </el-select>
      </div>

      <div v-if="product" class="selected-product">
        <img
          v-if="productImage(product)"
          :src="productImage(product)"
          :alt="product.name"
          referrerpolicy="no-referrer"
          loading="lazy"
        />
        <div v-else class="selected-product-ph"><el-icon><Picture /></el-icon></div>
        <div class="selected-product-main">
          <div class="selected-name" :title="product.name">{{ product.name }}</div>
          <div class="selected-meta">{{ platformLabel(product.platform) }}<template v-if="product.price"> · ¥{{ product.price }}</template></div>
        </div>
      </div>

      <div class="field">
        <label>变体数量</label>
        <el-slider v-model="form.variantCount" :min="2" :max="5" show-stops :marks="{ 2: '2', 3: '3', 4: '4', 5: '5' }" />
        <p class="field-hint">各变体仅换开场钩子，便于对比</p>
      </div>
      <template #footer>
        <el-button @click="dialogOpen = false">取消</el-button>
        <el-button type="primary" :loading="creating" @click="createTest">创建变体</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.test-list {
  display: flex;
  flex-direction: column;
  gap: $spacing-lg;
}

.test-card { padding: $spacing-lg; }

.test-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $spacing-md;
  flex-wrap: wrap;
}

.test-thumb {
  width: 72px;
  height: 92px;
  border-radius: $radius-md;
  overflow: hidden;
  flex-shrink: 0;
  background: $bg-deep;

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    transition: transform 0.2s ease;
  }

  .thumb-ph {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    color: $text-disabled;
  }
}

/* 悬停标题时，对应商品封面自动放大预览 */
.test-thumb.zoom img {
  transform: scale(1.08);
}

.test-main { flex: 1; min-width: 0; }

.test-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.test-title {
  font-size: $font-size-md;
  font-weight: 600;
  color: $text-primary;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.test-actions {
  display: flex;
  gap: 4px;

  .el-button { margin: 0 !important; }
}

.test-sub {
  margin-top: 6px;
  font-size: 11px;
  color: $text-disabled;
}

/* 列表搜索框 */
.search-box { max-width: 320px; }

/* 弹窗：选项商品行 */
.option-product {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 2px 0;

  img, .option-product-ph {
    width: 40px;
    height: 40px;
    border-radius: $radius-sm;
    object-fit: cover;
    flex-shrink: 0;
    background: $bg-deep;
  }

  .option-product-ph {
    display: flex;
    align-items: center;
    justify-content: center;
    color: $text-disabled;
  }

  .option-product-main { display: flex; flex-direction: column; min-width: 0; }
  .option-name {
    font-size: 13px;
    color: $text-primary;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .option-meta { font-size: 11px; color: $text-secondary; }
}

/* 弹窗：已选商品卡 */
.selected-product {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 0 0 $spacing-md;
  padding: 10px 12px;
  border: 1px solid $border-color;
  border-radius: $radius-md;
  background: $bg-card;

  img, .selected-product-ph {
    width: 56px;
    height: 72px;
    border-radius: $radius-sm;
    object-fit: cover;
    flex-shrink: 0;
    background: $bg-deep;
  }

  .selected-product-ph {
    display: flex;
    align-items: center;
    justify-content: center;
    color: $text-disabled;
  }

  .selected-product-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .selected-name {
    font-size: 13px;
    font-weight: 600;
    color: $text-primary;
    overflow: hidden;
    text-overflow: ellipsis;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
  }
  .selected-meta { font-size: 11px; color: $text-secondary; }
}

.variant-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: $spacing-md;
  margin-top: $spacing-md;
}

.variant {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px;
  border-radius: 10px;
  border: 1px solid $border-color;
  background: rgba(var(--app-primary-rgb), 0.02);
  transition: all $transition-normal;

  &:hover {
    border-color: rgba(var(--app-primary-rgb), 0.4);
  }

  &.winner {
    border-color: rgba(var(--app-success-rgb), 0.55);
    background: rgba(var(--app-success-rgb), 0.06);
    box-shadow: 0 0 0 3px rgba(var(--app-success-rgb), 0.08);
  }
}

.variant-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.variant-name {
  font-size: 12px;
  font-weight: 600;
  color: $text-primary;
}

.winner-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  font-weight: 600;
  color: $success-color;
}

.variant-hook {
  font-size: 11px;
  color: $text-secondary;
  line-height: 1.5;
  margin: 0;
  min-height: 32px;
}

.variant-metrics {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 6px;
}

.vm {
  display: flex;
  flex-direction: column;
  gap: 0;
}

.vm-value {
  font-size: 14px;
  font-weight: 600;
  color: $text-primary;
}

.vm-label {
  font-size: 10px;
  color: $text-disabled;
}

.variant-bar-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.variant-bar {
  flex: 1;
  height: 4px;
  border-radius: $radius-full;
  background: rgba(var(--app-primary-rgb), 0.12);
  overflow: hidden;
}

.variant-fill {
  height: 100%;
  background: var(--app-primary);
  border-radius: $radius-full;
  transition: width 0.5s ease;
}

.variant-cvr {
  font-size: 10px;
  color: $text-disabled;
  white-space: nowrap;
}

.pick-btn {
  align-self: flex-start;
  padding: 0 !important;
  height: auto !important;
}

.decided-note {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: $spacing-md;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(var(--app-success-rgb), 0.08);
  border: 1px solid rgba(var(--app-success-rgb), 0.18);
  font-size: 12px;
  color: $text-secondary;

  .el-icon { color: $success-color; }
}

.link { color: $primary-color; font-weight: 500; }

.field-hint {
  margin: 6px 0 0;
  font-size: 11px;
  color: $text-disabled;
  line-height: 1.5;
}
.sig-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-top: 10px;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.6;

  strong { flex: none; }
  span { color: $text-secondary; }

  &.ok { background: rgba(52, 199, 89, 0.1); strong { color: $success-color; } }
  &.warn { background: rgba(255, 159, 10, 0.1); strong { color: $warning-color; } }
  &.muted { background: rgba(255, 255, 255, 0.04); strong { color: $text-secondary; } }
}
</style>
