<script setup lang="ts">
/**
 * 人物图片选择器：我的上传 / 我的生成 / 角色参考库三个来源统一在一个弹窗里。
 *
 * 为什么要弹窗而不是下拉：角色参考库有 1499 条人物参考（catalog.json），一次性塞进
 * el-select 会卡死，也没法按分类筛；所以三个来源都走服务端分页。
 *
 * 选中参考素材时会先把它导进素材库（type=avatar，带 ref:<code> 标签做去重），
 * 之后各页面拿到的就是一个普通素材 id —— 出片链路（avatarUrlOf / 素材 url 签名）
 * 一行都不用改。目录导入和一键生图成品都不会混进「我的上传」，避免用户把
 * 别人的脸或已经带姿势/穿搭的成品图当成自己上传的人物图。
 */
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { Search, User, Loading } from '@element-plus/icons-vue'
import { useAppStore } from '@/stores'
import { materialApi, referenceApi } from '@/utils/api'
import { mediaUrl } from '@/utils/localMedia'

const props = withDefaults(defineProps<{
  modelValue: boolean
  /** 打开时默认落在哪个页签 */
  tab?: 'mine' | 'generated' | 'reference'
}>(), {
  tab: 'reference',
})

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  pick: [option: { id: string; name: string; thumb: string; url: string; source: 'mine' | 'generated' | 'reference' }]
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const appStore = useAppStore()
const activeTab = ref<'mine' | 'generated' | 'reference'>(props.tab)
const PAGE_SIZE = 24

/** 角色参考库目录导入的素材也落 type=avatar，但不应出现在「我的上传」里 */
const LIBRARY_REFERENCE_TAG = '角色参考'
/** 一键生图成品同样落 type=avatar，单独放在「我的生成」页签，不冒充用户上传 */
const GENERATED_TAG = '一键生图'

/* ============ 我的素材（materials.type=avatar，服务端分页） ============ */
const mineList = ref<Array<{ id: string; name: string; thumb: string; url: string }>>([])
const mineTotal = ref(0)
const minePage = ref(1)
const mineLoading = ref(false)

async function loadMine() {
  mineLoading.value = true
  try {
    const res: any = await materialApi.getList({
      type: 'avatar',
      page: minePage.value,
      pageSize: PAGE_SIZE,
      excludeTags: `${LIBRARY_REFERENCE_TAG},${GENERATED_TAG}`,
    })
    const rows = Array.isArray(res?.list) ? res.list : []
    mineList.value = rows.map((row: any) => ({
      id: String(row.id),
      name: String(row.name || '未命名人物'),
      thumb: mediaUrl(row.preview || row.url),
      url: String(row.url || row.preview || ''),
    }))
    mineTotal.value = Number(res?.total) || mineList.value.length
  } catch (error) {
    console.warn('[avatar-picker] 素材加载失败：', error)
    mineList.value = []
    mineTotal.value = 0
  } finally {
    mineLoading.value = false
  }
}

/* ============ 我的生成（一键生图成品，服务端分页） ============ */
const generatedList = ref<Array<{ id: string; name: string; thumb: string; url: string }>>([])
const generatedTotal = ref(0)
const generatedPage = ref(1)
const generatedLoading = ref(false)

async function loadGenerated() {
  generatedLoading.value = true
  try {
    const res: any = await materialApi.getList({
      type: 'avatar',
      page: generatedPage.value,
      pageSize: PAGE_SIZE,
      includeTags: GENERATED_TAG,
    })
    const rows = Array.isArray(res?.list) ? res.list : []
    generatedList.value = rows.map((row: any) => ({
      id: String(row.id),
      name: String(row.name || '未命名人物'),
      thumb: mediaUrl(row.preview || row.url),
      url: String(row.url || row.preview || ''),
    }))
    generatedTotal.value = Number(res?.total) || generatedList.value.length
  } catch (error) {
    console.warn('[avatar-picker] 生成图加载失败：', error)
    generatedList.value = []
    generatedTotal.value = 0
  } finally {
    generatedLoading.value = false
  }
}

/* ============ 角色参考库（服务端分页 + 搜索 + 分类） ============ */
interface PortraitRow {
  id: string
  code: string
  name: string
  series: string
  category: string
  categoryLabel: string
  thumb: string
  url: string
}

const refList = ref<PortraitRow[]>([])
const refTotal = ref(0)
const refPage = ref(1)
const refQuery = ref('')
const refCategory = ref('all')
const refCategories = ref<Array<{ id: string; label: string; count: number }>>([])
const refLoading = ref(false)
const importingCode = ref('')

async function loadReference() {
  refLoading.value = true
  try {
    const res: any = await referenceApi.portraits({
      query: refQuery.value.trim(),
      category: refCategory.value,
      page: refPage.value,
      pageSize: PAGE_SIZE,
    })
    refList.value = Array.isArray(res?.list) ? res.list : []
    refTotal.value = Number(res?.total) || 0
    if (Array.isArray(res?.categories) && res.categories.length) refCategories.value = res.categories
  } catch (error) {
    console.warn('[avatar-picker] 人物参考加载失败：', error)
    refList.value = []
    refTotal.value = 0
  } finally {
    refLoading.value = false
  }
}

let searchTimer: ReturnType<typeof setTimeout> | null = null
watch(refQuery, () => {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    refPage.value = 1
    void loadReference()
  }, 260)
})

function changeCategory(id: string) {
  if (refCategory.value === id) return
  refCategory.value = id
  refPage.value = 1
  void loadReference()
}

/** 参考素材 → 素材库：同一张图只导一次（靠 ref:<code> 标签去重） */
async function pickReference(item: PortraitRow) {
  if (importingCode.value) return
  const tag = `ref:${item.code}`
  const existing = appStore.materials.find((m) => Array.isArray(m.tags) && m.tags.includes(tag))
  if (existing) {
    emitPick({ id: String(existing.id), name: existing.name, thumb: mediaUrl(existing.preview || existing.url), url: String(existing.url || ''), source: 'reference' })
    return
  }
  importingCode.value = item.code
  try {
    const response = await fetch(item.url, { credentials: 'include' })
    if (!response.ok) throw new Error(`图片下载失败（HTTP ${response.status}）`)
    const blob = await response.blob()
    const ext = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : 'png'
    const file = new File([blob], `${item.code}.${ext}`, { type: blob.type || 'image/png' })
    const saved: any = await materialApi.upload(file, 'avatar', [LIBRARY_REFERENCE_TAG, tag], item.name)
    if (!saved?.id) throw new Error('素材入库没有返回 id')
    emitPick({
      id: String(saved.id),
      name: String(saved.name || item.name),
      thumb: mediaUrl(saved.preview || saved.url || item.thumb),
      url: String(saved.url || item.url),
      source: 'reference',
    })
    // 其它页面（视频创作的素材库网格等）也要立刻看到这张图
    void appStore.refreshMaterials?.()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '这张参考素材暂时取不到')
  } finally {
    importingCode.value = ''
  }
}

/* ============ 交互 ============ */
function emitPick(option: { id: string; name: string; thumb: string; url: string; source: 'mine' | 'generated' | 'reference' }) {
  if (!option.id) return
  emit('pick', option)
  visible.value = false
}

function pickMine(row: { id: string; name: string; thumb: string; url: string }) {
  emitPick({ ...row, source: 'mine' })
}

function pickGenerated(row: { id: string; name: string; thumb: string; url: string }) {
  emitPick({ ...row, source: 'generated' })
}

function reload() {
  if (activeTab.value === 'mine') void loadMine()
  else if (activeTab.value === 'generated') void loadGenerated()
  else if (activeTab.value === 'reference') void loadReference()
}

watch(visible, (open) => {
  if (!open) return
  activeTab.value = props.tab
  if (activeTab.value === 'mine') void loadMine()
  else if (activeTab.value === 'generated') void loadGenerated()
  else if (activeTab.value === 'reference') void loadReference()
})

function switchTab(tab: 'mine' | 'generated' | 'reference') {
  activeTab.value = tab
  reload()
}

watch(minePage, () => { if (activeTab.value === 'mine') void loadMine() })
watch(generatedPage, () => { if (activeTab.value === 'generated') void loadGenerated() })
watch(refPage, () => { if (activeTab.value === 'reference') void loadReference() })
</script>

<template>
  <el-dialog v-model="visible" title="选择人物图片" width="860px" append-to-body destroy-on-close class="avatar-picker-dialog">
    <div class="ap-tabs">
      <button type="button" class="ap-tab" :class="{ active: activeTab === 'reference' }" @click="switchTab('reference')">
        角色参考库
      </button>
      <button type="button" class="ap-tab" :class="{ active: activeTab === 'mine' }" @click="switchTab('mine')">
        我的上传
      </button>
      <button type="button" class="ap-tab" :class="{ active: activeTab === 'generated' }" @click="switchTab('generated')">
        我的生成
      </button>
    </div>

    <!-- 角色参考库 -->
    <template v-if="activeTab === 'reference'">
      <div class="ap-toolbar">
        <el-input v-model="refQuery" placeholder="搜索人物：短发 / 写真 / 西装…" clearable class="ap-search">
          <template #prefix><el-icon><Search /></el-icon></template>
        </el-input>
        <div class="ap-chips">
          <button type="button" class="ap-chip" :class="{ active: refCategory === 'all' }" @click="changeCategory('all')">全部</button>
          <button
            v-for="c in refCategories" :key="c.id" type="button" class="ap-chip"
            :class="{ active: refCategory === c.id }" @click="changeCategory(c.id)"
          >{{ c.label }}（{{ c.count }}）</button>
        </div>
      </div>
      <div v-loading="refLoading" class="ap-body">
        <div v-if="refList.length" class="ap-grid">
          <button
            v-for="item in refList" :key="item.id" type="button" class="ap-card"
            :disabled="!!importingCode" @click="pickReference(item)"
          >
            <img :src="item.thumb" :alt="item.name" loading="lazy" />
            <span class="ap-name">{{ item.name }}</span>
            <span v-if="importingCode === item.code" class="ap-importing"><el-icon class="is-loading"><Loading /></el-icon>导入中</span>
          </button>
        </div>
        <p v-else-if="!refLoading" class="ap-empty">没搜到匹配的人物参考，换个关键词试试。</p>
      </div>
      <el-pagination
        v-model:current-page="refPage" class="ap-pager" small background
        layout="total, prev, pager, next" :page-size="PAGE_SIZE" :total="refTotal"
      />
    </template>

    <!-- 我的上传 -->
    <template v-else-if="activeTab === 'mine'">
      <div v-loading="mineLoading" class="ap-body">
        <div v-if="mineList.length" class="ap-grid">
          <button v-for="item in mineList" :key="item.id" type="button" class="ap-card" @click="pickMine(item)">
            <img v-if="item.thumb" :src="item.thumb" :alt="item.name" loading="lazy" />
            <span v-else class="ap-thumb-empty"><el-icon><User /></el-icon></span>
            <span class="ap-name">{{ item.name }}</span>
          </button>
        </div>
        <p v-else-if="!mineLoading" class="ap-empty">
          还没有你自己上传的人物图。去「角色参考库 · 人物参考」导入会进入独立目录，不会混到这里。
        </p>
      </div>
      <el-pagination
        v-model:current-page="minePage" class="ap-pager" small background
        layout="total, prev, pager, next" :page-size="PAGE_SIZE" :total="mineTotal"
      />
    </template>

    <!-- 我的生成 -->
    <template v-else-if="activeTab === 'generated'">
      <div v-loading="generatedLoading" class="ap-body">
        <div v-if="generatedList.length" class="ap-grid">
          <button v-for="item in generatedList" :key="item.id" type="button" class="ap-card" @click="pickGenerated(item)">
            <img v-if="item.thumb" :src="item.thumb" :alt="item.name" loading="lazy" />
            <span v-else class="ap-thumb-empty"><el-icon><User /></el-icon></span>
            <span class="ap-name">{{ item.name }}</span>
          </button>
        </div>
        <p v-else-if="!generatedLoading" class="ap-empty">
          还没有一键生图成品。去「角色参考库」用姿势 + 服饰 + 人物生成后再回来选。
        </p>
      </div>
      <el-pagination
        v-model:current-page="generatedPage" class="ap-pager" small background
        layout="total, prev, pager, next" :page-size="PAGE_SIZE" :total="generatedTotal"
      />
    </template>

  </el-dialog>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.ap-tabs {
  display: flex;
  gap: 4px;
  padding: 3px;
  margin-bottom: $spacing-md;
  background: $bg-elevated;
  border-radius: $radius-md;
  width: fit-content;
}
.ap-tab {
  padding: 5px 14px;
  border: 0;
  border-radius: $radius-sm;
  background: transparent;
  color: $text-secondary;
  font-size: $font-size-sm;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
  &.active { background: $primary-color; color: #fff; }
}
.ap-toolbar { display: flex; flex-direction: column; gap: $spacing-sm; margin-bottom: $spacing-md; }
.ap-search { max-width: 320px; }
.ap-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.ap-chip {
  padding: 3px 10px;
  border: 1px solid $border-color;
  border-radius: $radius-full;
  background: transparent;
  color: $text-secondary;
  font-size: $font-size-xs;
  cursor: pointer;
  &.active { border-color: $primary-color; color: $primary-color; }
}
.ap-body { min-height: 220px; }
.ap-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: $spacing-sm;
}
.ap-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 0;
  border: 1px solid $border-color;
  border-radius: $radius-md;
  background: $bg-elevated;
  overflow: hidden;
  cursor: pointer;
  transition: border-color 0.15s, transform 0.15s;
  &:hover { border-color: $primary-color; transform: translateY(-1px); }
  &:disabled { cursor: progress; }
  img { width: 100%; aspect-ratio: 1; object-fit: cover; display: block; }
}
.ap-thumb-empty {
  display: flex; align-items: center; justify-content: center;
  width: 100%; aspect-ratio: 1; color: $text-disabled;
}
.ap-name {
  padding: 2px 6px 6px;
  font-size: $font-size-xs;
  color: $text-secondary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: center;
}
.ap-importing {
  position: absolute; inset: 0;
  display: flex; align-items: center; justify-content: center; gap: 4px;
  background: rgba(0, 0, 0, 0.55);
  color: #fff; font-size: $font-size-xs;
}
.ap-empty { margin: $spacing-xl 0; text-align: center; color: $text-disabled; font-size: $font-size-sm; }
.ap-pager { margin-top: $spacing-md; justify-content: flex-end; }
</style>
