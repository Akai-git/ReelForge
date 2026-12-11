<script setup lang="ts">
/**
 * 商品库：只放「商品本身」。
 *
 * 定位变化（2026-12-07）：
 *  - 不再采集（1688 登录搬到设置页），选品来源 = 电商后台批量导出 → 导入 Excel；
 *  - 不再录入钩子/卖点/人群/痛点/标签：这些是创作阶段按商品现场生成的，
 *    商品库放它们只会让人以为「必须填完才能用」。
 * 所以这里只有：商品图、标题、价格、店铺、平台、商品 ID（可隐藏）、排序与筛选。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  Plus,
  Search,
  Goods,
  Edit,
  Delete,
  MagicStick,
  Picture,
  Upload,
  Link,
  View,
  Hide,
  Filter,
  ArrowDown,
  CopyDocument,
} from '@element-plus/icons-vue'
import PageHeader from '@/components/common/PageHeader.vue'
import ImportXlsxDialog from './components/ImportXlsxDialog.vue'
import { copyWithFeedback } from '@/utils/clipboard'
import { useAppStore } from '@/stores'
import { productsApi } from '@/utils/api'
import { generateId, openLocalOrSafeUrl } from '@/utils/helpers'
import { PRODUCT_CATEGORIES, categoryProfileOf } from '@/utils/categories'
import { mediaUrl } from '@/utils/localMedia'
import { uploadMedia } from '@/utils/serverMedia'
import type { Product } from '@/types'

const router = useRouter()
const appStore = useAppStore()

/** 后端字段可能缺失或非数组，统一归一化避免 .join/.map 抛错 */
function asArray<T = any>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

function normalizeProduct(p: any): Product {
  return {
    ...p,
    images: asArray<string>(p?.images),
    tags: asArray<string>(p?.tags),
    serviceTags: asArray<string>(p?.serviceTags),
  }
}

function listOf(res: any): Product[] {
  const rows = Array.isArray(res) ? res : (Array.isArray(res?.list) ? res.list : [])
  return rows.map(normalizeProduct)
}

const loading = ref(false)

/**
 * 一次拉全量。
 * 后端 /api/products 默认 pageSize=50，一份导出就有 60 个商品 —— 只取第一页会
 * 「导入成功了但只显示 50 个」，所以这里按 total 循环翻页。
 */
async function loadProducts() {
  loading.value = true
  try {
    const collected: Product[] = []
    for (let page = 1; page <= 20; page += 1) {
      const res: any = await productsApi.list({ page, pageSize: 100 })
      collected.push(...listOf(res))
      const total = Number(res?.total ?? collected.length)
      if (collected.length >= total || !Array.isArray(res?.list) || !res.list.length) break
    }
    appStore.products = collected
  } catch (error) {
    console.warn('商品列表加载失败，暂用本地缓存：', error)
  } finally {
    loading.value = false
  }
}

/** 复制商品标题：批量做图/创作时经常要把标题粘到别处 */
async function copyTitle(product: Product) {
  await copyWithFeedback(product.name, '已复制标题')
}

onMounted(loadProducts)

const keyword = ref('')
/**
 * 生成状态筛选：流程二从商品库挑商品生成后会回写，这里能直接看出谁还没跑。
 * 用按钮组而不是下拉 —— 这是商品库最高频的筛选，点一下就切。
 */
type GenFilter = 'all' | 'pending' | 'generating' | 'generated' | 'failed'
const genFilter = ref<GenFilter>('all')

/** 生成状态 → 展示文案与色调。没有 generationStatus = 从没跑过，同样算待生成 */
function genMeta(product: Product): { label: string; tone: string } {
  switch (product.generationStatus) {
    case 'generated': return { label: '已生成', tone: 'ok' }
    case 'generating': return { label: '生成中', tone: 'warn' }
    case 'failed': return { label: '生成失败', tone: 'err' }
    default: return { label: '待生成', tone: 'muted' }
  }
}

const genStats = computed(() => {
  let pending = 0
  let generated = 0
  for (const p of appStore.products) {
    if (p.generationStatus === 'generated') generated += 1
    else if (!p.generationStatus) pending += 1
  }
  return { pending, generated }
})

type SortKey =
  | 'newest' | 'oldest'
  | 'price-desc' | 'price-asc'
  | 'repeat-desc' | 'repeat-asc'
  | 'age-desc' | 'age-asc'
  | 'name'
const sortBy = ref<SortKey>('newest')
/** 三个数值维度都给「由高到低 / 由低到高」两条：别只给一头，反向看的时候只能改筛选 */
const sortOptions: Array<{ value: SortKey; label: string }> = [
  { value: 'newest', label: '最新导入' },
  { value: 'oldest', label: '最早导入' },
  { value: 'price-desc', label: '价格 由高到低' },
  { value: 'price-asc', label: '价格 由低到高' },
  { value: 'repeat-desc', label: '回头率 由高到低' },
  { value: 'repeat-asc', label: '回头率 由低到高' },
  { value: 'age-desc', label: '开店时长 由高到低' },
  { value: 'age-asc', label: '开店时长 由低到高' },
  { value: 'name', label: '名称 A → Z' },
]

/** 「16年」「1年6个月」「8个月」→ 月数；认不出返回 -1（排在最后） */
function shopAgeMonths(age?: string): number {
  const text = String(age ?? '')
  if (!text.trim()) return -1
  const years = text.match(/(\d+(?:\.\d+)?)\s*年/)
  const months = text.match(/(\d+)\s*个?月/)
  let total = 0
  if (years) total += Number(years[1]) * 12
  if (months) total += Number(months[1])
  // 只有一个裸数字（如「3」）按年算
  if (!years && !months) {
    const bare = text.match(/(\d+(?:\.\d+)?)/)
    if (bare) total = Number(bare[1]) * 12
  }
  return total > 0 ? total : -1
}

/** 数值比较：非有限值（字段没填）永远排最后，升降序都一样 */
function compareNum(a: number, b: number, desc = false): number {
  const aMissing = !Number.isFinite(a)
  const bMissing = !Number.isFinite(b)
  if (aMissing || bMissing) return aMissing && bMissing ? 0 : aMissing ? 1 : -1
  return desc ? b - a : a - b
}

/**
 * 1688 官方筛选分组（服务保障 / 开票服务 / 商家特色 / 分销特色 / 商品特色）。
 *
 * 商品库里的值来自导入的三列 —— 商品标签、服务标签、店铺身份。官方前台把它们
 * 归成这五类，这里照抄分组，用户不用记「某个词到底存在哪个字段里」。
 * aliases 用来吃掉导出文件的写法差异（「7天无理由」/「7天无理由退货」）；
 * loose 表示子串也算（「满200包邮」要能被「包邮」命中）。
 */
type TagOption = { label: string; aliases?: string[]; loose?: boolean }
const TAG_GROUPS: Array<{ key: string; label: string; options: TagOption[] }> = [
  {
    key: 'service',
    label: '服务保障',
    options: [
      { label: '48H发货', aliases: ['48小时发货'] },
      { label: '7天无理由退货', aliases: ['7天无理由', '七天无理由'] },
      { label: '官方物流' },
      { label: '先采后付' },
    ],
  },
  { key: 'invoice', label: '开票服务', options: [{ label: '极速开票' }] },
  {
    key: 'merchant',
    label: '商家特色',
    options: [
      { label: '超级工厂' },
      { label: '源头旗舰' },
      { label: '实力商家' },
      { label: '真实工厂认证', aliases: ['真实工厂'] },
    ],
  },
  {
    key: 'dist',
    label: '分销特色',
    options: [
      { label: '一件代发' },
      { label: '铺货素材包' },
      { label: '抖音面单' },
      { label: '多多面单' },
      { label: '快手面单' },
      { label: '小红书面单' },
      { label: '淘宝面单' },
      { label: '京东面单' },
      { label: '微信小店面单' },
      { label: '24H支揽率高' },
      { label: '48H支揽率高' },
      { label: '24H晚揽必赔' },
      { label: '48H晚揽必赔' },
    ],
  },
  {
    key: 'goods',
    label: '商品特色',
    options: [
      { label: '新品' },
      { label: '严选' },
      { label: '分销严选' },
      { label: '哇噢定制' },
      { label: '包邮', loose: true },
    ],
  },
]

/** 标签比对前统一：去空白、去全角空格、转小写（「48H」与「48h」视为同一个） */
function normTag(value: string): string {
  return String(value ?? '').replace(/[\s\u3000]/g, '').toLowerCase()
}

/** 一个商品的「标签集合」= 商品标签 + 服务标签 + 店铺身份 */
function productTagSet(product: Product): string[] {
  return [
    ...asArray<string>(product.tags),
    ...asArray<string>(product.serviceTags),
    product.shopIdentity || '',
  ].filter(Boolean)
}

function optionMatches(tags: string[], option: TagOption): boolean {
  const names = [option.label, ...(option.aliases || [])].map(normTag)
  return tags.some((tag) => {
    const v = normTag(tag)
    return names.some((name) => v === name || (option.loose && v.includes(name)))
  })
}

/**
 * 价格 / 回头率 / 开店时长都做成档位下拉：和排序同一个交互，不用手输数字。
 * 档位一律「由高到低」排（高价值、高回头、老店铺先看到），要反向就换排序下拉里的「由低到高」。
 */
const PRICE_BANDS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '不限价格' },
  { value: 'gt300', label: '300 元以上' },
  { value: '200-300', label: '200 - 300 元' },
  { value: '150-200', label: '150 - 200 元' },
  { value: '100-150', label: '100 - 150 元' },
  { value: 'lt100', label: '100 元以下' },
]
const REPEAT_BANDS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '不限回头率' },
  { value: '60', label: '60% 以上' },
  { value: '50', label: '50% 以上' },
  { value: '45', label: '45% 以上' },
  { value: '40', label: '40% 以上' },
]
const AGE_BANDS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '不限开店时长' },
  { value: 'gt120', label: '10 年以上' },
  { value: '60-120', label: '5 - 10 年' },
  { value: '36-60', label: '3 - 5 年' },
  { value: '12-36', label: '1 - 3 年' },
  { value: 'lt12', label: '1 年以内' },
]

const filters = reactive({
  priceBand: 'all',
  repeatBand: 'all',
  ageBand: 'all',
  tags: Object.fromEntries(TAG_GROUPS.map((g) => [g.key, [] as string[]])) as Record<string, string[]>,
})
const filterOpen = ref(false)

function matchPriceBand(price: number, band: string): boolean {
  switch (band) {
    case 'lt100': return price < 100
    case '100-150': return price >= 100 && price < 150
    case '150-200': return price >= 150 && price < 200
    case '200-300': return price >= 200 && price < 300
    case 'gt300': return price >= 300
    default: return true
  }
}

function matchAgeBand(months: number, band: string): boolean {
  switch (band) {
    case 'lt12': return months >= 0 && months < 12
    case '12-36': return months >= 12 && months < 36
    case '36-60': return months >= 36 && months < 60
    case '60-120': return months >= 60 && months < 120
    case 'gt120': return months >= 120
    default: return true
  }
}

function toggleTag(groupKey: string, label: string) {
  if (!filters.tags[groupKey]) filters.tags[groupKey] = []
  const picked = filters.tags[groupKey]
  const at = picked.indexOf(label)
  if (at === -1) picked.push(label)
  else picked.splice(at, 1)
}

function isTagPicked(groupKey: string, label: string): boolean {
  return (filters.tags[groupKey] || []).includes(label)
}

/** 官方五类之外、数据里真的出现的标签（深度验厂、假一赔四这类），单独一组也能筛 */
const otherTagOptions = computed(() => {
  const known = new Set<string>()
  const looseNames: string[] = []
  for (const g of TAG_GROUPS) {
    for (const o of g.options) {
      known.add(normTag(o.label))
      for (const a of o.aliases || []) known.add(normTag(a))
      if (o.loose) looseNames.push(normTag(o.label))
    }
  }
  const out = new Set<string>()
  for (const p of appStore.products) {
    for (const tag of productTagSet(p)) {
      const v = normTag(tag)
      if (known.has(v) || looseNames.some((n) => v.includes(n))) continue
      out.add(tag)
    }
  }
  return [...out].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
})

/** 已启用的筛选条件数：按钮上显示角标，避免「筛完忘了自己筛过什么」 */
const activeFilterCount = computed(() => {
  let count = 0
  if (filters.priceBand !== 'all') count += 1
  if (filters.repeatBand !== 'all') count += 1
  if (filters.ageBand !== 'all') count += 1
  for (const key of Object.keys(filters.tags)) if (filters.tags[key].length) count += 1
  return count
})

function resetFilters() {
  filters.priceBand = 'all'
  filters.repeatBand = 'all'
  filters.ageBand = 'all'
  for (const key of Object.keys(filters.tags)) filters.tags[key] = []
}

/** 商品 ID 默认隐藏：多数人只关心标题和价格，要核对来源时再打开（选择会记住） */
const SHOW_ID_KEY = 'product-library-show-id'
const showProductId = ref(localStorage.getItem(SHOW_ID_KEY) === '1')
watch(showProductId, (v) => localStorage.setItem(SHOW_ID_KEY, v ? '1' : '0'))

/**
 * 二级分类选项：只取商品库里真的出现过的值。
 * 这样「某个二级分类下已经没有商品」时，它就从下拉里自动消失，不用单独维护一张分类表。
 */
const formSubCategoryOptions = computed(() => {
  const out = new Set<string>()
  for (const p of appStore.products) {
    const s = String(p.subCategory || '').trim()
    if (s) out.add(s)
  }
  return [...out].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
})

/** 平台只用在「新增/编辑」表单里（导入会带），商品库列表不再按平台分类展示 */
const platformMeta: Record<Product['platform'], { label: string; tone: string }> = {
  '1688': { label: '1688', tone: 'muted' },
  kuaishou: { label: '快分销', tone: 'warn' },
  douyin: { label: '精选联盟', tone: 'primary' },
  other: { label: '其他', tone: 'muted' },
}

/** 卡片上展示的标签：服务标签（验厂、赔付这类）比商品标签更有说服力，排前面 */
function chipsOf(product: Product): Array<{ label: string; service: boolean }> {  return [
    ...asArray<string>(product.serviceTags).filter(Boolean).map((label) => ({ label, service: true })),
    ...asArray<string>(product.tags).filter(Boolean).map((label) => ({ label, service: false })),
  ]
}

const filtered = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  const rows = appStore.products.filter((p) => {
    const tags = productTagSet(p)
    const matchGen = genFilter.value === 'all'
      || (genFilter.value === 'pending'
        ? !p.generationStatus
        : p.generationStatus === genFilter.value)
    const matchPrice = matchPriceBand(p.price || 0, filters.priceBand)
    const matchRepeat = filters.repeatBand === 'all' || (p.repeatRate ?? 0) >= Number(filters.repeatBand)
    const matchAge = matchAgeBand(shopAgeMonths(p.shopAge), filters.ageBand)
    // 组内「任一命中」，组间「同时满足」：选了服务保障+商家特色，两个都要沾
    const matchGroups = TAG_GROUPS.every((group) => {
      const picked = filters.tags[group.key] || []
      if (!picked.length) return true
      return picked.some((label) => {
        const option = group.options.find((o) => o.label === label)
        return option ? optionMatches(tags, option) : tags.includes(label)
      })
    })
    const otherPicked = filters.tags.other || []
    const matchOther = !otherPicked.length || otherPicked.some((label) => tags.includes(label))
    const matchText = !q || [
      p.name, p.shopName, p.productId, p.location, p.shopIdentity,
      asArray<string>(p.tags).join(' '), asArray<string>(p.serviceTags).join(' '),
    ].join(' ').toLowerCase().includes(q)
    return matchGen && matchPrice && matchRepeat && matchAge
      && matchGroups && matchOther && matchText
  })

  const sorted = [...rows]
  // 缺失值（没填回头率 / 认不出开店时长）永远排最后：升序降序都不许跑到第一屏
  const repeatOf = (p: Product) => (typeof p.repeatRate === 'number' ? p.repeatRate : Number.NaN)
  const ageOf = (p: Product) => {
    const months = shopAgeMonths(p.shopAge)
    return months < 0 ? Number.NaN : months
  }
  switch (sortBy.value) {
    case 'price-desc':
      sorted.sort((a, b) => (b.price || 0) - (a.price || 0))
      break
    case 'price-asc':
      sorted.sort((a, b) => (a.price || 0) - (b.price || 0))
      break
    case 'repeat-desc':
      sorted.sort((a, b) => compareNum(repeatOf(a), repeatOf(b), true))
      break
    case 'repeat-asc':
      sorted.sort((a, b) => compareNum(repeatOf(a), repeatOf(b)))
      break
    case 'age-desc':
      sorted.sort((a, b) => compareNum(ageOf(a), ageOf(b), true))
      break
    case 'age-asc':
      sorted.sort((a, b) => compareNum(ageOf(a), ageOf(b)))
      break
    case 'name':
      sorted.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN'))
      break
    case 'oldest':
      sorted.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
      break
    default:
      sorted.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
  }
  return sorted
})

/* ============ 分页与批量选择 ============ */
/** 一页 20 个：商品图卡片比较占屏，默认 20 刚好一屏半，多了要滚很久 */
const page = ref(1)
const pageSize = ref(20)
const pageRows = computed(() => {
  const start = (page.value - 1) * pageSize.value
  return filtered.value.slice(start, start + pageSize.value)
})

/** 筛选/排序/商品增减都回到第一页：否则筛完还停在第 3 页，看起来像「没有商品」 */
watch(filtered, () => { page.value = 1 })

/** 选中的商品 id：Set 在 Vue 3 里是响应式的，增删会触发 computed */
const selectedIds = reactive(new Set<string>())
const selectedCount = computed(() => selectedIds.size)
const deleting = ref(false)
const pageAllSelected = computed(() =>
  pageRows.value.length > 0 && pageRows.value.every((p) => selectedIds.has(p.id)),
)

function toggleSelect(id: string) {
  if (selectedIds.has(id)) selectedIds.delete(id)
  else selectedIds.add(id)
}

function togglePageSelect() {
  if (pageAllSelected.value) {
    for (const p of pageRows.value) selectedIds.delete(p.id)
  } else {
    for (const p of pageRows.value) selectedIds.add(p.id)
  }
}

function clearSelection() {
  selectedIds.clear()
}

/* ---------- 批量设置分类：机器人按分类取货，导入的商品经常要成批归类 ---------- */
const batchCategoryOpen = ref(false)
const batchSaving = ref(false)
const batchCategory = reactive({ category: '', subCategory: '' })

function openBatchCategory() {
  if (!selectedCount.value) return
  batchCategory.category = ''
  batchCategory.subCategory = ''
  batchCategoryOpen.value = true
}

async function applyBatchCategory() {
  if (!batchCategory.category) return ElMessage.warning('请选择一级分类')
  const ids = [...selectedIds]
  batchSaving.value = true
  let done = 0
  try {
    for (const id of ids) {
      try {
        await productsApi.update(id, {
          category: batchCategory.category,
          subCategory: batchCategory.subCategory.trim(),
        })
        done += 1
      } catch { /* 单条失败继续，最后统一报数量 */ }
    }
    ElMessage.success(`已归类 ${done}/${ids.length} 个商品`)
    batchCategoryOpen.value = false
    clearSelection()
    await loadProducts()
  } finally {
    batchSaving.value = false
  }
}

/** 批量删除：逐个调删除接口（后端只有单条删除），全部走完再统一报结果 */
async function removeSelected() {
  const ids = [...selectedIds]
  if (!ids.length) return
  try {
    await ElMessageBox.confirm(
      `确定删除选中的 ${ids.length} 个商品？关联的批量任务不会自动删除。`,
      '批量删除',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  deleting.value = true
  try {
    const results = await Promise.all(
      ids.map(async (id) => {
        try {
          await productsApi.remove(id)
          return true
        } catch {
          return false
        }
      }),
    )
    const removed = ids.filter((_, i) => results[i])
    if (removed.length) {
      appStore.products = appStore.products.filter((p) => !removed.includes(p.id))
      for (const id of removed) selectedIds.delete(id)
      ElMessage.success(`已删除 ${removed.length} 个商品`)
    }
    const failed = ids.length - removed.length
    if (failed) ElMessage.error(`${failed} 个商品删除失败${removed.length ? '' : '：检查是否有任务正在使用'}`)
  } finally {
    deleting.value = false
  }
}

/* ============ 导入 Excel ============ */
const importOpen = ref(false)

/* ============ 新建 / 编辑 ============ */
const drawerOpen = ref(false)
const editingId = ref<string>('')
const saving = ref(false)

const blank = () => ({
  name: '',
  platform: '1688' as Product['platform'],
  price: 0,
  originalPrice: 0,
  category: '',
  subCategory: '',
  stock: 0,
  commission: 0,
  productId: '',
  sourceUrl: '',
  shopName: '',
  location: '',
  images: [] as string[],
  tags: [] as string[],
})

const form = reactive(blank())

/** 一级分类决定视频创作方式；表单里实时提示，避免用户随手选错 */
const formCategoryProfile = computed(() => categoryProfileOf(form.category))

function resetForm() {
  Object.assign(form, blank())
  editingId.value = ''
}

function openCreate() {
  resetForm()
  drawerOpen.value = true
}

function openEdit(product: Product) {
  editingId.value = product.id
  Object.assign(form, {
    name: product.name,
    platform: product.platform,
    price: product.price,
    originalPrice: product.originalPrice || 0,
    category: product.category || '',
    subCategory: product.subCategory || '',
    stock: product.stock || 0,
    commission: product.commission || 0,
    productId: product.productId || '',
    sourceUrl: product.sourceUrl || '',
    shopName: product.shopName || '',
    location: product.location || '',
    images: asArray<string>(product.images),
    tags: asArray<string>(product.tags),
  })
  drawerOpen.value = true
}

async function handleImageUpload(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files || [])
  // 已有图片也要算进上限，否则再选一批会突破 3 张
  const limit = Math.max(0, Math.min(3 - form.images.length, files.length))
  for (const file of files.slice(0, limit)) {
    if (!file.type.startsWith('image/')) continue
    if (file.size > 10 * 1024 * 1024) {
      ElMessage.warning('单张图片不能超过 10MB')
      continue
    }
    const uploaded = await uploadMedia(file, 'template', (msg) => ElMessage.warning(msg))
    form.images.push(uploaded.url)
  }
  input.value = ''
}

async function save() {
  if (!form.name.trim()) {
    ElMessage.warning('请填写商品名称')
    return
  }
  if (!form.category) {
    ElMessage.warning('请选一级分类：流程二按它写台账「一级分类」')
    return
  }
  if (!form.subCategory.trim()) {
    ElMessage.warning('请选择或输入二级分类：流程二按它写台账「二级分类」')
    return
  }
  saving.value = true
  try {
    if (editingId.value) {
      const updated = await productsApi.update(editingId.value, { ...form }) as Product
      const index = appStore.products.findIndex((p) => p.id === editingId.value)
      if (index !== -1) appStore.products[index] = { ...appStore.products[index], ...form, ...updated }
      ElMessage.success('商品已更新')
    } else {
      const now = new Date().toISOString()
      const product: Product = {
        id: generateId('prod_'),
        ...form,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      }
      const created = await productsApi.create(product) as Product
      appStore.products.unshift(normalizeProduct({ ...product, ...(created || {}) }))
      ElMessage.success('商品已加入商品库')
    }
    drawerOpen.value = false
    resetForm()
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    saving.value = false
  }
}

async function remove(product: Product) {
  try {
    await ElMessageBox.confirm(`确定删除「${product.name}」？关联的批量任务不会自动删除。`, '删除商品', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    })
  } catch {
    /* 用户取消 */
    return
  }
  try {
    await productsApi.remove(product.id)
    appStore.products = appStore.products.filter((p) => p.id !== product.id)
    ElMessage.success('已删除')
  } catch (error) {
    console.error(error)
  }
}

function createVideo(product: Product) {
  void router.push({ path: '/video-studio', query: { mode: 'create', product: product.id } })
}

/** 只允许 http(s) 或本站相对路径；阻断 javascript:/data: 等可执行协议 */
function openExternalOrLocal(raw?: string): boolean {
  return openLocalOrSafeUrl(raw)
}

function openSource(product: Product) {
  if (!product.sourceUrl) return
  if (!openExternalOrLocal(product.sourceUrl)) ElMessage.warning('商品链接格式不安全，已阻止打开')
}

/**
 * 点卡片 = 看商品详情：新标签页打开商品来源页（1688/快分销/精选联盟的商品页），
 * 不在本页弹窗里看 —— 比图、看评价、看规格都在原页面更真实，也不打断筛选状态。
 */
function openDetail(product: Product) {
  if (!product.sourceUrl) {
    ElMessage.info('这个商品没有来源链接，点右侧编辑按钮补充「商品链接」')
    return
  }
  if (!openExternalOrLocal(product.sourceUrl)) ElMessage.warning('商品链接格式不安全，已阻止打开')
}

/** 看成片：流程二生成后回写的视频地址 */
function openVideo(product: Product) {
  if (product.generatedVideoUrl && !openExternalOrLocal(product.generatedVideoUrl)) {
    ElMessage.warning('视频链接格式不安全，已阻止打开')
  }
}

const stats = computed(() => ({
  total: appStore.products.length,
  active: appStore.products.filter((p) => p.status === 'active').length,
  shops: new Set(appStore.products.map((p) => p.shopName).filter(Boolean)).size,
}))
</script>

<template>
  <div class="page">
    <PageHeader
      title="商品库"
      subtitle="导入商品后，创作时直接选商品生成脚本与视频"
    >
      <template #meta>
        <span class="chip">{{ stats.total }} 个商品</span>
        <span class="chip ok">在售 {{ stats.active }}</span>
        <span class="chip muted">待生成 {{ genStats.pending }}</span>
        <span v-if="stats.shops" class="chip muted">店铺 {{ stats.shops }} 家</span>
      </template>
      <template #actions>
        <el-button @click="importOpen = true">
          <el-icon><Upload /></el-icon>导入 Excel
        </el-button>
        <el-button type="primary" @click="openCreate">
          <el-icon><Plus /></el-icon>新增商品
        </el-button>
      </template>
    </PageHeader>

    <!-- 筛选 + 排序 -->
    <div class="toolbar panel">
      <el-input v-model="keyword" placeholder="搜索标题、店铺、商品 ID、标签" clearable class="toolbar-search">
        <template #prefix><el-icon><Search /></el-icon></template>
      </el-input>

      <!-- 生成状态：流程二回写的「是否生成」，直接当分类切 -->
      <el-radio-group v-model="genFilter" size="small" class="toolbar-gen">
        <el-radio-button value="all">全部</el-radio-button>
        <el-radio-button value="pending">待生成 {{ genStats.pending }}</el-radio-button>
        <el-radio-button value="generating">生成中</el-radio-button>
        <el-radio-button value="generated">已生成 {{ genStats.generated }}</el-radio-button>
        <el-radio-button value="failed">失败</el-radio-button>
      </el-radio-group>

      <!-- 价格 / 回头率 / 标签 / 店铺 / 开店时长：展开成面板，不常驻占行 -->
      <button class="filter-btn" :class="{ on: activeFilterCount > 0 }" @click="filterOpen = !filterOpen">
        <el-icon><Filter /></el-icon>筛选
        <span v-if="activeFilterCount" class="filter-count">{{ activeFilterCount }}</span>
        <el-icon class="filter-caret" :class="{ open: filterOpen }"><ArrowDown /></el-icon>
      </button>

      <el-select v-model="sortBy" size="small" style="width: 168px" class="toolbar-sort">
        <el-option v-for="s in sortOptions" :key="s.value" :label="s.label" :value="s.value" />
      </el-select>
      <el-tooltip :content="showProductId ? '隐藏商品 ID' : '显示商品 ID'" placement="top">
        <button class="id-toggle" :class="{ on: showProductId }" @click="showProductId = !showProductId">
          <el-icon><component :is="showProductId ? View : Hide" /></el-icon>
          ID
        </button>
      </el-tooltip>
    </div>

    <!-- 筛选面板：工具栏下方展开。不用弹层 —— 里面的下拉本身也是弹层，点到下拉会被判成点外面把面板关掉 -->
    <transition name="flt-slide">
      <div v-show="filterOpen" class="filter-panel panel">
        <!-- 价格 / 回头率 / 开店时长：都是档位下拉，不用手输数字 -->
        <div class="flt-bands">
          <div class="flt-band">
            <span class="flt-label">价格</span>
            <el-select v-model="filters.priceBand" size="small" class="flt-select">
              <el-option v-for="b in PRICE_BANDS" :key="b.value" :label="b.label" :value="b.value" />
            </el-select>
          </div>
          <div class="flt-band">
            <span class="flt-label">回头率</span>
            <el-select v-model="filters.repeatBand" size="small" class="flt-select">
              <el-option v-for="b in REPEAT_BANDS" :key="b.value" :label="b.label" :value="b.value" />
            </el-select>
          </div>
          <div class="flt-band">
            <span class="flt-label">开店时长</span>
            <el-select v-model="filters.ageBand" size="small" class="flt-select">
              <el-option v-for="b in AGE_BANDS" :key="b.value" :label="b.label" :value="b.value" />
            </el-select>
          </div>
        </div>

        <!-- 1688 官方五类标签：点一下选中，同组任一命中、不同组同时满足 -->
        <div class="flt-groups">
          <div v-for="group in TAG_GROUPS" :key="group.key" class="flt-group">
            <span class="flt-group-label">{{ group.label }}</span>
            <div class="flt-chips">
              <button
                v-for="option in group.options"
                :key="option.label"
                class="tag-chip"
                :class="{ on: isTagPicked(group.key, option.label) }"
                @click="toggleTag(group.key, option.label)"
              >{{ option.label }}</button>
            </div>
          </div>

          <div v-if="otherTagOptions.length" class="flt-group">
            <span class="flt-group-label">其他标签</span>
            <div class="flt-chips">
              <button
                v-for="tag in otherTagOptions"
                :key="tag"
                class="tag-chip"
                :class="{ on: isTagPicked('other', tag) }"
                @click="toggleTag('other', tag)"
              >{{ tag }}</button>
            </div>
          </div>
        </div>

        <div class="flt-actions">
          <span class="flt-foot">命中 {{ filtered.length }} 个商品</span>
          <div class="flt-acts">
            <el-button size="small" :disabled="!activeFilterCount" @click="resetFilters">清空条件</el-button>
            <el-button size="small" type="primary" plain @click="filterOpen = false">收起</el-button>
          </div>
        </div>
      </div>
    </transition>

    <!-- 商品网格：按分页切片渲染（page 默认 1、pageSize 默认 20） -->
    <div v-if="pageRows.length" v-loading="loading" class="product-grid">
      <article
        v-for="product in pageRows"
        :key="product.id"
        :class="['product-card', { selected: selectedIds.has(product.id) }]"
        role="link"
        tabindex="0"
        :title="product.sourceUrl ? '在新标签页打开商品详情' : '这个商品没有来源链接'"
        @click="openDetail(product)"
        @keyup.enter="openDetail(product)"
      >
        <div class="pc-cover">
          <img
            v-if="product.images?.[0]"
            :src="mediaUrl(product.images[0])"
            :alt="product.name"
            referrerpolicy="no-referrer"
            loading="lazy"
          />
          <div v-else class="pc-cover-empty"><el-icon><Picture /></el-icon></div>
          <!-- 勾选框：点它不跳商品页（batch 删除靠它选） -->
          <span class="pc-check" @click.stop>
            <el-checkbox :model-value="selectedIds.has(product.id)" @change="toggleSelect(product.id)" />
          </span>
          <!-- 流程二回写的生成状态：一眼看出这个商品跑没跑过、有没有成片 -->
          <span :class="['chip', genMeta(product).tone, 'pc-gen']">
            {{ genMeta(product).label }}
            <button v-if="product.generatedVideoUrl" class="pc-gen-play" title="看成片" @click.stop="openVideo(product)">▶</button>
          </span>
        </div>

        <div class="pc-body">
          <div class="pc-name-row">
            <h3 class="pc-name" :title="product.name">{{ product.name }}</h3>
            <button
              class="pc-copy"
              type="button"
              title="复制标题"
              aria-label="复制标题"
              @click.stop="copyTitle(product)"
            >
              <el-icon><CopyDocument /></el-icon>
            </button>
          </div>
          <div class="pc-price">
            <span class="price-now num">¥{{ product.price }}</span>
            <span v-if="product.originalPrice" class="price-old num">¥{{ product.originalPrice }}</span>
          </div>

          <!-- 店铺名称不展示（导出里一长串公司名，看着乱）；只留发货地 -->
          <div v-if="product.location" class="pc-shop">
            <span class="pc-shop-loc">{{ product.location }}</span>
          </div>

          <div v-if="product.shopIdentity || product.repeatRate != null || product.shopAge" class="pc-meta">
            <span v-if="product.shopIdentity" class="pc-badge">{{ product.shopIdentity }}</span>
            <span v-if="product.repeatRate != null">回头率 {{ product.repeatRate }}%</span>
            <span v-if="product.shopAge">开店 {{ product.shopAge }}</span>
          </div>

          <!-- 失败原因直接摊在卡片上：省得人去飞书/日志里翻为什么没出片 -->
          <div v-if="product.generationStatus === 'failed' && product.generationNote" class="pc-gen-note" :title="product.generationNote">
            {{ product.generationNote }}
          </div>

          <div v-if="showProductId" class="pc-id">
            <span class="pc-id-label">ID</span>
            <span class="pc-id-value" :title="product.productId">{{ product.productId || '—' }}</span>
            <a v-if="product.sourceUrl" class="pc-id-link" title="打开商品页" @click.stop="openSource(product)">
              <el-icon><Link /></el-icon>
            </a>
          </div>

          <div v-if="chipsOf(product).length" class="pc-tags">
            <span
              v-for="c in chipsOf(product).slice(0, 4)"
              :key="(c.service ? 's-' : 't-') + c.label"
              :class="['pc-tag', c.service ? 'svc' : '']"
              :title="c.label"
            >{{ c.label }}</span>
            <span v-if="chipsOf(product).length > 4" class="pc-tag more">+{{ chipsOf(product).length - 4 }}</span>
          </div>
        </div>

        <div class="pc-actions">
          <el-button size="small" type="primary" @click.stop="createVideo(product)">
            <el-icon><MagicStick /></el-icon>生成视频
          </el-button>
          <el-button size="small" @click.stop="openEdit(product)">
            <el-icon><Edit /></el-icon>
          </el-button>
          <el-button size="small" @click.stop="remove(product)">
            <el-icon><Delete /></el-icon>
          </el-button>
        </div>
      </article>
    </div>

    <!-- 分页 + 批量操作 -->
    <div v-if="pageRows.length" class="pager panel">
      <el-checkbox :model-value="pageAllSelected" @change="togglePageSelect">全选本页</el-checkbox>
      <span class="pager-tip">
        {{ selectedCount ? `已选 ${selectedCount} 个` : `共 ${filtered.length} 个商品` }}
      </span>
      <el-pagination
        v-model:current-page="page"
        v-model:page-size="pageSize"
        :page-sizes="[20, 40, 60, 100]"
        :total="filtered.length"
        layout="sizes, prev, pager, next, jumper"
        background
        size="small"
        class="pager-ctrl"
        @size-change="page = 1"
      />
      <template v-if="selectedCount">
        <el-button size="small" @click="openBatchCategory">批量分类</el-button>
        <el-button size="small" type="danger" :loading="deleting" @click="removeSelected">
          删除选中（{{ selectedCount }}）
        </el-button>
        <el-button size="small" text @click="clearSelection">取消选择</el-button>
      </template>
    </div>

    <div v-else class="empty-box panel">
      <el-icon class="empty-icon"><Goods /></el-icon>
      <p>{{ keyword || genFilter !== 'all' || activeFilterCount ? '没有匹配的商品' : '商品库还是空的' }}</p>
      <p class="text-xs">导入 1688 导出的 Excel，或手动新增。</p>
      <div class="empty-actions">
        <el-button v-if="activeFilterCount" size="small" @click="resetFilters">清空筛选条件</el-button>
        <el-button type="primary" size="small" @click="importOpen = true">
          <el-icon><Upload /></el-icon>导入 Excel
        </el-button>
        <el-button size="small" @click="openCreate">
          <el-icon><Plus /></el-icon>手动新增
        </el-button>
      </div>
    </div>

    <!-- 编辑抽屉 -->
    <el-drawer v-model="drawerOpen" :title="editingId ? '编辑商品' : '新增商品'" size="520px" destroy-on-close>
      <div class="drawer-body">
        <div class="field">
          <label>商品名称 *</label>
          <el-input v-model="form.name" placeholder="例如：冰丝凉感防晒衣 UPF50+" />
        </div>

        <div class="form-grid">
          <div class="field">
            <label>平台</label>
            <el-select v-model="form.platform">
              <el-option v-for="(meta, key) in platformMeta" :key="key" :label="meta.label" :value="key" />
            </el-select>
          </div>
          <div class="field">
            <label>一级分类 * <span class="field-hint-inline">决定创作方式</span></label>
            <el-select v-model="form.category" placeholder="选择一级分类" clearable>
              <el-option v-for="c in PRODUCT_CATEGORIES" :key="c.value" :label="c.label" :value="c.label" />
            </el-select>
            <p class="field-hint">{{ formCategoryProfile.hint }}</p>
          </div>
          <div class="field">
            <label>二级分类 <span class="required">*</span></label>
            <!-- 可搜索已有值，也可直接输入新建（回车即创建） -->
            <el-select
              v-model="form.subCategory"
              filterable
              allow-create
              default-first-option
              clearable
              placeholder="搜索已有，或输入新的"
            >
              <el-option v-for="s in formSubCategoryOptions" :key="s" :label="s" :value="s" />
            </el-select>
          </div>
          <div class="field">
            <label>售价（元）</label>
            <el-input-number v-model="form.price" :min="0" :precision="1" controls-position="right" />
          </div>
          <div class="field">
            <label>原价（元）</label>
            <el-input-number v-model="form.originalPrice" :min="0" :precision="1" controls-position="right" />
          </div>
          <div class="field">
            <label>库存</label>
            <el-input-number v-model="form.stock" :min="0" controls-position="right" />
          </div>
          <div class="field">
            <label>佣金率（%）</label>
            <el-input-number v-model="form.commission" :min="0" :max="80" controls-position="right" />
          </div>
          <div class="field">
            <label>商品 ID</label>
            <el-input v-model="form.productId" placeholder="平台商品 ID（用于去重）" />
          </div>
          <div class="field">
            <label>店铺名称</label>
            <el-input v-model="form.shopName" placeholder="导出文件里带的店铺名" />
          </div>
        </div>

        <div class="field">
          <label>商品链接</label>
          <el-input v-model="form.sourceUrl" placeholder="https://detail.1688.com/offer/....html" clearable />
          <p class="field-hint">抓商品详情用；导入 Excel 会自动带入。</p>
        </div>

        <div class="field">
          <label>商品图（最多 3 张）</label>
          <div class="image-row">
            <div v-for="(img, i) in form.images" :key="img" class="image-thumb">
              <img :src="mediaUrl(img)" alt="" referrerpolicy="no-referrer" />
              <button class="thumb-del" @click="form.images.splice(i, 1)">×</button>
            </div>
            <label v-if="form.images.length < 3" class="image-add">
              <el-icon><Plus /></el-icon>
              <span>上传</span>
              <input type="file" accept="image/*" multiple hidden @change="handleImageUpload" />
            </label>
          </div>
        </div>
      </div>

      <template #footer>
        <div class="drawer-footer">
          <el-button @click="drawerOpen = false">取消</el-button>
          <el-button type="primary" :loading="saving" @click="save">
            {{ editingId ? '保存修改' : '加入商品库' }}
          </el-button>
        </div>
      </template>
    </el-drawer>

    <!-- 导入 Excel（1688 后台「批量导出」的文件直接拖进来） -->
    <ImportXlsxDialog v-model="importOpen" @imported="loadProducts" />

    <!-- 批量分类 -->
    <el-dialog v-model="batchCategoryOpen" title="批量设置分类" width="380px">
      <p class="batch-hint">将覆盖选中的 {{ selectedCount }} 个商品分类；一级决定创作方式，二级用于筛选。</p>
      <el-form label-width="84px">
        <el-form-item label="一级分类">
          <el-select v-model="batchCategory.category" placeholder="选择一级分类" style="width: 100%">
            <el-option v-for="c in PRODUCT_CATEGORIES" :key="c.value" :label="c.label" :value="c.label" />
          </el-select>
        </el-form-item>
        <el-form-item label="二级分类">
          <el-input v-model="batchCategory.subCategory" placeholder="可留空" clearable />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="batchCategoryOpen = false">取消</el-button>
        <el-button type="primary" :loading="batchSaving" @click="applyBatchCategory">应用</el-button>
      </template>
    </el-dialog>

  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.toolbar {
  display: flex;
  align-items: center;
  gap: $spacing-md;
  padding: 12px 16px;
  margin-bottom: $spacing-lg;
  flex-wrap: wrap;
}

.toolbar-search {
  flex: 1;
  min-width: 220px;
  max-width: 340px;
}

.toolbar-sort { margin-left: auto; }

/* 生成状态分类：比下拉更直观，点一下切一档 */
.toolbar-gen { flex-shrink: 0; }

/* 「筛选」按钮 + 已选条件角标 */
.filter-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border-radius: $radius-md;
  border: 1px solid $border-color;
  background: transparent;
  color: $text-secondary;
  font-size: 12px;
  cursor: pointer;
  flex-shrink: 0;
  transition: all $transition-fast;

  &:hover { border-color: $border-strong; color: $text-primary; }
  &.on {
    color: rgb(var(--app-primary-rgb));
    border-color: rgba(var(--app-primary-rgb), 0.45);
    background: rgba(var(--app-primary-rgb), 0.08);
  }
}

.filter-count {
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: 8px;
  background: rgba(var(--app-primary-rgb), 0.9);
  color: #fff;
  font-size: 10px;
  line-height: 15px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.id-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border-radius: $radius-md;
  border: 1px solid $border-color;
  background: transparent;
  color: $text-secondary;
  font-size: 12px;
  cursor: pointer;
  transition: all $transition-fast;

  &:hover { border-color: $border-strong; color: $text-primary; }
  &.on {
    color: rgb(var(--app-primary-rgb));
    border-color: rgba(var(--app-primary-rgb), 0.45);
    background: rgba(var(--app-primary-rgb), 0.08);
  }
}

/* 筛选面板：工具栏下方抽屉式展开 */
.filter-panel {
  padding: 14px 16px;
  margin-bottom: $spacing-lg;
  max-height: 56vh;
  overflow-y: auto;
}

/* 三个档位下拉：价格 / 回头率 / 开店时长 */
.flt-bands {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 20px;
  padding-bottom: 12px;
}

.flt-band {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.flt-label {
  flex-shrink: 0;
  font-size: 12px;
  color: $text-secondary;
}

.flt-select { width: 160px; }

/* 1688 官方五类标签 */
.flt-groups {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 12px;
  border-top: 1px dashed $border-color;
}

.flt-group {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.flt-group-label {
  flex-shrink: 0;
  width: 64px;
  padding-top: 4px;
  font-size: 12px;
  color: $text-secondary;
}

.flt-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.tag-chip {
  height: 26px;
  padding: 0 10px;
  border-radius: 5px;
  border: 1px solid $border-color;
  background: transparent;
  color: $text-secondary;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  transition: all $transition-fast;

  &:hover { border-color: $border-strong; color: $text-primary; }
  &.on {
    color: rgb(var(--app-primary-rgb));
    border-color: rgba(var(--app-primary-rgb), 0.5);
    background: rgba(var(--app-primary-rgb), 0.1);
  }
}

.flt-actions {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid $border-color;
}

.flt-foot {
  font-size: 11px;
  color: $text-disabled;
  font-variant-numeric: tabular-nums;
}

.flt-acts {
  margin-left: auto;
  display: flex;
  gap: 6px;
}

.filter-caret {
  font-size: 11px;
  transition: transform $transition-fast;

  &.open { transform: rotate(180deg); }
}

.flt-slide-enter-active,
.flt-slide-leave-active {
  transition: opacity $transition-fast, transform $transition-fast;
}

.flt-slide-enter-from,
.flt-slide-leave-to {
  opacity: 0;
}

/* 分页条：左边勾选/计数，右边页码；选中后右侧出现批量删除 */
.pager {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  margin-top: $spacing-md;
  flex-wrap: wrap;
}

.pager-tip {
  font-size: 12px;
  color: $text-secondary;
  font-variant-numeric: tabular-nums;
}

.pager-ctrl { margin-left: auto; }

/* 商品网格 */
.product-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(272px, 1fr));
  gap: $spacing-md;
}

.product-card {
  display: flex;
  flex-direction: column;
  border-radius: $radius-lg;
  border: 1px solid $border-color;
  background: $bg-card;
  overflow: hidden;
  /* 点卡片 = 新标签页看商品详情 */
  cursor: pointer;
  transition: border-color $transition-fast;

  &:hover {
    border-color: $border-strong;
  }

  &:focus-visible {
    outline: 2px solid var(--app-primary);
    outline-offset: 2px;
  }

  /* 批量选中：描边加亮，配合勾选框一眼看出选了哪几个 */
  &.selected {
    border-color: rgba(var(--app-primary-rgb), 0.65);
    box-shadow: 0 0 0 1px var(--app-primary);
  }
}

/* 卡片左上角勾选框：点它只选中，不打开商品详情（外面套了 @click.stop） */
.pc-check {
  position: absolute;
  top: 7px;
  left: 7px;
  z-index: 2;
  display: inline-flex;
  padding: 2px 3px;
  border-radius: 5px;
  background: rgba(0, 0, 0, 0.45);

  :deep(.el-checkbox) {
    height: 15px;
    margin-right: 0;
  }

  :deep(.el-checkbox__inner) {
    width: 15px;
    height: 15px;
    background: rgba(255, 255, 255, 0.92);
    border-color: rgba(255, 255, 255, 0.75);
  }

  :deep(.el-checkbox__input.is-checked .el-checkbox__inner) {
    background: rgb(var(--app-primary-rgb));
    border-color: rgb(var(--app-primary-rgb));
  }
}

.pc-cover {
  position: relative;
  aspect-ratio: 16 / 10;
  background: $bg-elevated;
  overflow: hidden;

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
}

.pc-cover-empty {
  display: grid;
  place-items: center;
  height: 100%;
  font-size: 32px;
  color: $text-disabled;
  opacity: 0.5;
}

/* 生成状态角标：位置固定在右上，看图时第一眼就能看到跑没跑过 */
.pc-gen {
  position: absolute;
  top: 10px;
  right: 10px;
  backdrop-filter: blur(8px);
  gap: 4px;
}

.pc-gen-play {
  border: none;
  background: transparent;
  color: inherit;
  padding: 0;
  font-size: 9px;
  line-height: 1;
  cursor: pointer;
  opacity: 0.85;
  &:hover { opacity: 1; }
}

.pc-gen-note {
  margin-top: 6px;
  font-size: 11px;
  line-height: 1.4;
  color: $danger-color;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.pc-body {
  padding: 12px 14px 4px;
  flex: 1;
}

.pc-name-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
}

.pc-copy {
  flex-shrink: 0;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  margin-top: 0;
  border-radius: 5px;
  color: $text-disabled;
  opacity: 0.7;
  transition: opacity $transition-fast, background $transition-fast, color $transition-fast;

  &:hover {
    background: rgba(var(--app-primary-rgb), 0.1);
    color: $primary-color;
  }
}

.pc-card:hover .pc-copy {
  opacity: 1;
  color: $text-secondary;
}

.pc-name {
  font-size: $font-size-sm;
  font-weight: 600;
  line-height: 1.4;
  color: $text-primary;
  margin: 0 0 6px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.pc-price {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-bottom: 6px;
}

.price-now {
  font-family: $font-mono;
  font-size: 16px;
  font-weight: 600;
  color: $danger-color;
}

.price-old {
  font-size: 11px;
  color: $text-disabled;
  text-decoration: line-through;
}

.pc-shop {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: $text-secondary;
  margin-bottom: 4px;
}

.pc-shop-loc {
  color: $text-disabled;
  flex-shrink: 0;
}

.pc-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  color: $text-disabled;
  margin-bottom: 4px;
  font-variant-numeric: tabular-nums;
}

.pc-badge {
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid rgba(var(--app-primary-rgb), 0.3);
  color: rgb(var(--app-primary-rgb));
  font-size: 10px;
}

.pc-id {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 3px 6px;
  border-radius: 5px;
  background: rgba(var(--app-primary-rgb), 0.06);
  font-size: 11px;
  margin-bottom: 6px;
}

.pc-id-label {
  color: $text-disabled;
  font-size: 10px;
  letter-spacing: 0.04em;
}

.pc-id-value {
  font-family: $font-mono;
  color: $text-secondary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pc-id-link {
  margin-left: auto;
  color: rgb(var(--app-primary-rgb));
  cursor: pointer;
  display: inline-flex;
}

.pc-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-height: 20px;
}

.pc-tag {
  font-size: 10px;
  padding: 2px 7px;
  border-radius: 5px;
  background: rgba(var(--app-success-rgb), 0.09);
  color: $success-color;
  border: 1px solid rgba(var(--app-success-rgb), 0.16);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;

  /* 服务标签（验厂、假一赔四…）与商品标签用色区分开 */
  &.svc {
    background: rgba(var(--app-primary-rgb), 0.08);
    color: rgb(var(--app-primary-rgb));
    border-color: rgba(var(--app-primary-rgb), 0.18);
  }

  &.more { color: $text-disabled; background: transparent; border-color: $border-color; }
}

.pc-actions {
  display: flex;
  gap: 6px;
  padding: 10px 14px 12px;
  border-top: 1px solid $border-color;
  margin-top: 8px;

  .el-button { margin: 0 !important; }
  .el-button:first-child { flex: 1; }
}

.empty-actions {
  display: flex;
  gap: $spacing-sm;
  justify-content: center;
  margin-top: $spacing-sm;
}

/* 抽屉 */
.drawer-body {
  display: flex;
  flex-direction: column;
  gap: 0;
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0 $spacing-md;
}

.field-hint {
  margin: 6px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: $text-disabled;
}

.field-hint-inline {
  margin-left: 4px;
  font-size: 10px;
  font-weight: 400;
  color: $text-disabled;
}

.image-row {
  display: flex;
  gap: $spacing-sm;
  flex-wrap: wrap;
}

.image-thumb {
  position: relative;
  width: 88px;
  height: 88px;
  border-radius: $radius-md;
  overflow: hidden;
  border: 1px solid $border-color;

  img { width: 100%; height: 100%; object-fit: cover; }
}

.thumb-del {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.6);
  color: #fff;
  font-size: 12px;
  line-height: 1;
  display: grid;
  place-items: center;
}

.image-add {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  width: 88px;
  height: 88px;
  border-radius: $radius-md;
  border: 1px dashed $border-strong;
  color: $text-disabled;
  font-size: 11px;
  cursor: pointer;
  transition: all $transition-fast;

  &:hover {
    border-color: $primary-color;
    color: $primary-color;
  }
}

.drawer-footer {
  display: flex;
  justify-content: flex-end;
  gap: $spacing-sm;
}
.batch-hint {
  margin: 0 0 14px;
  font-size: 12px;
  line-height: 1.6;
  color: $text-secondary;
}
.required {
  color: var(--el-color-danger);
}
</style>
