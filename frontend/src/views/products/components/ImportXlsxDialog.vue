<script setup lang="ts">
/**
 * 从电商后台导出的 Excel 导入商品库。
 *
 * 商品库现在不采集了，选品来源就是「1688 后台 → 批量导出 → 这里导入」。
 * 上传文件 + 选一级分类 + 二级分类（可搜索已有值，也可直接输入新建），后端解析入库。
 *
 * 注意：只收 .xlsx。.xls（老 BIFF 格式）和 .csv 都不是 zip 包，后端读不了，
 * 这里先挡掉并告诉用户「另存为 .xlsx」，比传上去再报错干净。
 */
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { UploadFilled, Document } from '@element-plus/icons-vue'
import { productsApi } from '@/utils/api'
import { PRODUCT_CATEGORIES, categoryProfileOf } from '@/utils/categories'

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; imported: [] }>()

const open = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
})

interface ImportResult {
  sheet: string
  total: number
  created: number
  duplicated: number
  /** 已存在、这次只补了分类的条数 */
  categorized?: number
  skipped: number
  skippedRows: Array<{ line: number; reason: string }>
  mapped: string[]
}

const file = ref<File | null>(null)
const importing = ref(false)
const percent = ref(0)
const result = ref<ImportResult | null>(null)
const dragOver = ref(false)
/** 一级分类：必选（流程二写台账、挑品类模板都靠它） */
const category = ref('')
/** 二级分类：可从已有值里搜/选，也可以直接输入一个新的（回车即创建） */
const subCategory = ref('')
/** 已有二级分类只从「商品库里真的有商品」的值来，某个二级分类没商品了自动消失 */
const subCategoryOptions = ref<string[]>([])
const canImport = computed(() => !!file.value && !!category.value && !!subCategory.value.trim())

async function loadSubCategories() {
  try {
    const rows = await productsApi.listAll()
    const out = new Set<string>()
    for (const p of rows) {
      const s = String(p?.subCategory || '').trim()
      if (s) out.add(s)
    }
    subCategoryOptions.value = [...out].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
  } catch {
    subCategoryOptions.value = []
  }
}

function reset() {
  file.value = null
  importing.value = false
  percent.value = 0
  result.value = null
  dragOver.value = false
  category.value = ''
  subCategory.value = ''
}

watch(open, (v) => {
  if (v) {
    reset()
    void loadSubCategories()
  }
})

function accept(candidate: File | undefined | null) {
  if (!candidate) return
  const name = candidate.name.toLowerCase()
  if (name.endsWith('.xls')) {
    ElMessage.warning('这个文件是老的 .xls 格式：用 Excel/WPS 打开后「另存为 .xlsx」再导入')
    return
  }
  if (!name.endsWith('.xlsx')) {
    ElMessage.warning('只支持 .xlsx 文件（Excel 2007 及以上）')
    return
  }
  if (candidate.size > 20 * 1024 * 1024) {
    ElMessage.warning('文件不能超过 20MB')
    return
  }
  file.value = candidate
  result.value = null
  percent.value = 0
}

function onPick(e: Event) {
  const input = e.target as HTMLInputElement
  accept(input.files?.[0])
  // 清空 value：再选同一个文件也要能触发 change
  input.value = ''
}

function onDrop(e: DragEvent) {
  dragOver.value = false
  accept(e.dataTransfer?.files?.[0])
}

async function doImport() {
  if (!file.value || importing.value) return
  if (!category.value) {
    ElMessage.warning('请先选一级分类：流程二按它写台账「一级分类」')
    return
  }
  if (!subCategory.value.trim()) {
    ElMessage.warning('请选择或输入二级分类：例如「防晒衣」「单肩包」')
    return
  }
  importing.value = true
  percent.value = 0
  try {
    const res = await productsApi.importXlsx(
      file.value,
      { category: category.value, subCategory: subCategory.value.trim() },
      (p) => (percent.value = p),
    )
    percent.value = 100
    result.value = res as ImportResult
    if (res.created > 0) {
      emit('imported')
      ElMessage.success(`已导入 ${res.created} 个商品`)
    } else if (res.duplicated > 0) {
      ElMessage.warning(`这 ${res.duplicated} 个商品商品库里已经有了，没有新增`)
    }
  } catch (error) {
    // API 拦截器已弹后端的具体原因（表头没认出来 / 文件不是 xlsx 等）
    console.error(error)
  } finally {
    importing.value = false
  }
}

const sizeText = computed(() => {
  if (!file.value) return ''
  const mb = file.value.size / 1024 / 1024
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(file.value.size / 1024))} KB`
})
</script>

<template>
  <el-dialog v-model="open" title="导入商品（Excel）" width="560px" append-to-body>
    <!-- 结果页：导入完只看结论，要改字段去卡片上编辑 -->
    <div v-if="result" class="ix-result">
      <div class="ixr-head">
        <el-icon class="ixr-icon"><Document /></el-icon>
        <div>
          <div class="ixr-title">「{{ result.sheet }}」导入完成</div>
          <div class="ixr-sub">共读到 {{ result.total }} 行数据</div>
        </div>
      </div>

      <div class="ixr-stats">
        <div class="ixr-stat ok">
          <span class="ixr-num">{{ result.created }}</span>
          <span class="ixr-label">新增</span>
        </div>
        <div class="ixr-stat mute">
          <span class="ixr-num">{{ result.duplicated }}</span>
          <span class="ixr-label">已存在跳过</span>
        </div>
        <div class="ixr-stat warn">
          <span class="ixr-num">{{ result.skipped }}</span>
          <span class="ixr-label">无法识别</span>
        </div>
      </div>

      <div v-if="result.skippedRows.length" class="ixr-skipped">
        <div class="ixr-skipped-title">这些行没导进去：</div>
        <div v-for="row in result.skippedRows" :key="row.line" class="ixr-skip-row">
          <span class="ixr-line">第 {{ row.line }} 行</span>
          <span>{{ row.reason }}</span>
        </div>
      </div>

      <p v-if="result.categorized" class="ixr-categorized">
        其中 {{ result.categorized }} 个商品已经在库里、原来没填分类，这次补上了
        「{{ category }} / {{ subCategory.trim() }}」。
      </p>

      <p class="ixr-note">
        识别到的字段：{{ result.mapped.join('、') || '—' }}。表头保留标题 / 商品ID / 商品链接 / 主图 / 价格即可。
      </p>
    </div>
    <!-- 上传页 -->
    <template v-else>
      <div
        :class="['ix-drop', { over: dragOver, ready: !!file }]"
        @dragover.prevent="dragOver = true"
        @dragleave.prevent="dragOver = false"
        @drop.prevent="onDrop"
      >
        <template v-if="file">
          <el-icon class="ix-drop-icon"><Document /></el-icon>
          <div class="ix-file-name">{{ file.name }}</div>
          <div class="ix-file-size">{{ sizeText }}</div>
          <div class="ix-drop-actions">
            <label class="ix-repick">
              换一个文件
              <input type="file" accept=".xlsx" hidden @change="onPick" />
            </label>
          </div>
        </template>
        <template v-else>
          <el-icon class="ix-drop-icon"><UploadFilled /></el-icon>
          <div class="ix-drop-main">把 Excel 拖到这里，或 <label class="ix-repick">点击选择<input type="file" accept=".xlsx" hidden @change="onPick" /></label></div>
          <div class="ix-drop-sub">仅支持 .xlsx，单文件 ≤ 20MB</div>
        </template>
      </div>

      <div class="ix-fields">
        <div class="ix-field">
          <label>一级分类 <span class="ix-req">必选</span></label>
          <el-select v-model="category" placeholder="选择一级分类" size="small">
            <el-option v-for="c in PRODUCT_CATEGORIES" :key="c.value" :label="c.label" :value="c.label" />
          </el-select>
          <p class="ix-field-hint">{{ categoryProfileOf(category).hint }}</p>
        </div>
        <div class="ix-field">
          <label>二级分类 <span class="ix-req">必填</span></label>
          <!-- 可搜索 + 可选已有 + 直接输入新建：输入后按回车即创建，下次导入就能在下拉里选到 -->
          <el-select
            v-model="subCategory"
            filterable
            allow-create
            default-first-option
            clearable
            size="small"
            placeholder="搜索已有，或输入新的"
          >
            <el-option v-for="s in subCategoryOptions" :key="s" :label="s" :value="s" />
          </el-select>
        </div>
      </div>

      <div v-if="importing" class="ix-progress">
        <el-progress :percentage="percent" :stroke-width="6" />
        <span class="ix-progress-tip">正在解析并写入商品库…</span>
      </div>

      <p class="ix-note">
        分类会应用到本次导入的每个商品；一行一个，按商品 ID / 链接自动去重。
      </p>
    </template>

    <template #footer>
      <div class="ix-foot">
        <el-button v-if="result" @click="reset">再导入一份</el-button>
        <el-button @click="open = false">{{ result ? '完成' : '取消' }}</el-button>
        <el-button v-if="!result" type="primary" :loading="importing" :disabled="!canImport" @click="doImport">
          开始导入
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.ix-drop {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 168px;
  padding: 20px;
  border: 1px dashed $border-strong;
  border-radius: $radius-lg;
  background: $bg-elevated;
  text-align: center;
  transition: border-color $transition-fast, background $transition-fast;

  &.over { border-color: $primary-color; background: rgba(var(--app-primary-rgb), 0.06); }
  &.ready { border-style: solid; }
}

.ix-drop-icon { font-size: 34px; color: $text-disabled; }
.ix-drop-main { font-size: 13px; color: $text-secondary; }
.ix-drop-sub { font-size: 11px; color: $text-disabled; }
.ix-file-name { font-size: 13px; font-weight: 600; color: $text-primary; word-break: break-all; }
.ix-file-size { font-size: 11px; color: $text-disabled; }
.ix-drop-actions { margin-top: 4px; }

.ix-repick {
  color: $primary-color;
  cursor: pointer;
  text-decoration: underline;

  &:hover { opacity: 0.8; }
}

/* 一级选择、二级搜索/新建：两个都要填，流程二靠它写台账 */
.ix-fields {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: $spacing-md;
  margin-top: $spacing-md;
}

.ix-field {
  display: flex;
  flex-direction: column;
  gap: 5px;

  label {
    font-size: 11px;
    color: $text-secondary;
    display: flex;
    align-items: center;
    gap: 4px;
  }
}

.ix-req {
  color: $danger-color;
  font-size: 10px;
}

.ix-field-hint {
  margin: 0;
  font-size: 10px;
  line-height: 1.5;
  color: $text-disabled;
}

.ix-progress {
  margin-top: $spacing-md;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ix-progress-tip { font-size: 11px; color: $text-secondary; }

.ix-note {
  margin: $spacing-md 0 0;
  font-size: 11px;
  line-height: 1.7;
  color: $text-disabled;
}

.ix-foot {
  display: flex;
  justify-content: flex-end;
  gap: $spacing-sm;
}

/* 结果 */
.ixr-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: $spacing-md;
}

.ixr-icon { font-size: 22px; color: $primary-color; }
.ixr-title { font-size: 14px; font-weight: 600; }
.ixr-sub { font-size: 11px; color: $text-secondary; }

.ixr-stats {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}

.ixr-stat {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 10px 6px;
  border-radius: $radius-md;
  border: 1px solid $border-color;
  background: $bg-elevated;

  &.ok { border-color: rgba(var(--app-success-rgb), 0.35); }
  &.warn { border-color: rgba(234, 179, 8, 0.35); }
}

.ixr-num { font-size: 18px; font-weight: 600; font-family: $font-mono; }
.ixr-label { font-size: 11px; color: $text-secondary; }

.ixr-skipped {
  margin-top: $spacing-md;
  padding: 10px 12px;
  border-radius: $radius-md;
  border: 1px solid rgba(234, 179, 8, 0.3);
  background: rgba(234, 179, 8, 0.06);
  font-size: 12px;
}

.ixr-skipped-title { font-weight: 600; margin-bottom: 4px; }
.ixr-skip-row { display: flex; gap: 8px; color: $text-secondary; line-height: 1.7; }
.ixr-line { color: $warning-color; flex-shrink: 0; }

.ixr-note {
  margin: $spacing-md 0 0;
  font-size: 11px;
  line-height: 1.7;
  color: $text-disabled;
}

.ixr-categorized {
  margin: $spacing-md 0 0;
  padding: 8px 10px;
  border-radius: $radius-md;
  background: rgba(var(--app-primary-rgb), 0.07);
  border: 1px solid rgba(var(--app-primary-rgb), 0.2);
  font-size: 12px;
  color: $text-secondary;
}

</style>
