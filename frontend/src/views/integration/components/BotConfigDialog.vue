<script setup lang="ts">
/**
 * 机器人基础配置弹窗（新增 / 编辑共用）。
 *
 * 字段与「连接配置」弹窗完全一致 —— 直接复用 ConfigForm，不再单独维护一份表单，
 * 免得两边字段一多就开始漂移（以前 App ID 校验、自动获取 open_id 都只在某一边有）。
 */
import { computed, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import ConfigForm from './ConfigForm.vue'
import LedgerForm from './LedgerForm.vue'
import ScriptStyleSelect from '@/components/common/ScriptStyleSelect.vue'
import { botsApi, productsApi, type FeishuBotItem, type BotFlowType, type BotProductPool } from '@/utils/api'
import { defaultFeishuConfig } from '@/stores/helpers'
import type { FeishuBotConfig } from '@/types'

const props = defineProps<{
  modelValue: boolean
  bot?: FeishuBotItem | null
  categories?: Array<{ value: string; label: string }>
  /** 当前生效机器人的 App ID：只有它才能用长连接实时等 open_id */
  activeAppId?: string
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  (e: 'saved', bot: FeishuBotItem, isNew?: boolean): void
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
})

const isEdit = computed(() => !!props.bot?.id)
/** 台账在弹窗里就地改动（建表/接管）后的最新记录；提交前只影响这个弹窗的展示 */
const ledgerBot = ref<FeishuBotItem | null>(props.bot || null)
watch(() => props.bot?.id, () => { ledgerBot.value = props.bot || null })
const saving = ref(false)
const configRef = ref<InstanceType<typeof ConfigForm> | null>(null)
const router = useRouter()

/**
 * 「账号登录态 → 去设置」单独开标签页：配置弹窗里还有没保存的凭证，
 * 当前页跳走会丢草稿；新标签页直接落到「网页版发布登录」区块。
 */
function openAccountSettings() {
  const href = router.resolve({ path: '/settings', hash: '#publish-login' }).href
  window.open(href, '_blank', 'noopener,noreferrer')
}

const basic = reactive({
  name: '',
  category: 'other',
  /** 二级分类：机器人级的兜底值（商品自己填了二级分类就以商品为准，见 productToCandidate） */
  cat2: '',
  /** 转化风格 key：空=跟随平台默认，由后端 stylePrompt() 翻译成完整提示词 */
  style: '',
})

/**
 * 二级分类下拉与商品库联动：只列商品库里真的出现过的值。
 * 某个二级分类下的商品全删了，它自然不再出现在这里（不维护独立分类表）。
 */
const subCategoryOptions = ref<string[]>([])
async function loadSubCategoryOptions() {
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
watch(visible, (v) => {
  if (v) void loadSubCategoryOptions()
}, { immediate: true })

/**
 * 弹窗标题按「任务名-流程X-一级分类-二级分类」拼，多个流程并存时一眼分得清。
 * 一级取用户选的品类显示名，二级取用户手填的原值；没填也保留四段，用「未填」占位。
 */
const dialogTitle = computed(() => {
  const name = basic.name.trim() || props.bot?.name || '新机器人'
  const flow = '商品库'
  const cat1 = (props.categories || []).find((c) => c.value === basic.category)?.label || basic.category || '未分类'
  const cat2 = basic.cat2.trim() || '未填二级分类'
  return `${name}-${flow}-${cat1}-${cat2}`
})

/** 单流程：固定商品库手动（保留字段兼容后端记录） */
const flowType = ref<BotFlowType>('auto')
/**
 * 机器人记录里的 productPool 继续原样读写：流程二不再有「商品来源」开关，
 * 但 tablePrefix（台账名前缀）和 cat2Value（二级分类兜底）还挂在这个对象上，
 * 老记录里的 appToken/tableId 也保留不动，免得用户在旧飞书表里留的数据被我们抹掉。
 */
const productPool = reactive<BotProductPool>({
  source: 'library',
  appToken: '', tableId: '', url: '',
  linkField: '商品链接',
  generatedField: '是否生成视频',
  videoLinkField: '视频链接',
  cat1Field: '产品一级分类', noteField: '备注',
  cat2Field: '产品二级分类',
  generatedAtField: '生成日期', platformField: '发布平台',
  cat2Value: '',
  tablePrefix: '带货任务',
  maxCount: 20,
})

/** 编辑时把机器人记录铺成 ConfigForm 认识的形状；新增时用全默认值 */
const formConfig = computed<FeishuBotConfig>(() => ({
  ...defaultFeishuConfig,
  ...((props.bot || {}) as unknown as Partial<FeishuBotConfig>),
}))

/** 切换机器人要重建表单，否则它会一直保留上一次的草稿 */
const formKey = computed(() => (props.bot ? `${props.bot.id}-${props.bot.updatedAt || ''}` : 'new'))

function reset() {
  const b = props.bot
  basic.name = b?.name || '新机器人'
  basic.category = b?.category || 'other'
  basic.cat2 = b?.productPool?.cat2Value || ''
  basic.style = b?.style || ''
  flowType.value = b?.flowType === 'manual' ? 'manual' : 'auto'
  const pool = b?.productPool
  // 先铺回默认值：切换机器人时不能把上一个的表格/分类留在表单里
  Object.assign(productPool, {
    source: pool?.source === 'feishu' || pool?.source === 'library'
      ? pool.source
      : (pool?.appToken && pool?.tableId ? 'feishu' : 'library'),
    appToken: '', tableId: '', url: '',
    linkField: '商品链接',
    generatedField: '是否生成视频',
    videoLinkField: '视频链接',
    cat1Field: '产品一级分类',
    cat2Field: '产品二级分类',
    noteField: '备注',
    generatedAtField: '生成日期',
    platformField: '发布平台',
    cat2Value: '',
    tablePrefix: '带货任务',
    maxCount: 20,
  })
  if (pool) Object.assign(productPool, pool)
}

watch(
  () => [props.modelValue, props.bot?.id] as const,
  ([open]) => {
    if (open) reset()
  },
  { immediate: true },
)

/**
 * 辅助操作一律不落库：编辑态按 botId 读机器人自己的凭证，新增态用表单里的临时凭证。
 * 以前点一下「自动获取」就偷偷 create 一条草稿，凭证一存进去长连接就重建、流程跟着启动。
 * 现在唯一落库点仍是 submit()。
 */

/**
 * 后台建「当天的台账」：只在配置里还没有台账时调用。
 * 成功/失败都只提示，不阻塞保存与跳转 —— 用户点完保存就该立刻看到结果。
 */
async function prepareLedger(bot: FeishuBotItem): Promise<void> {
  try {
    const ledger = await botsApi.prepareLedger(bot.id)
    ElMessage.success({ message: `台账「${ledger.name}」已建好（刷新页面即可看到），可在「写入台账」里打开`, duration: 6000 })
  } catch (e) {
    ElMessage.warning({
      message: `机器人已保存，台账没建成功（${e instanceof Error ? e.message : '未知错误'}）：到「编辑配置 → 写入台账」点「生成今天的台账」重试`,
      duration: 10000,
      showClose: true,
    })
  }
}

async function submit() {
  const name = basic.name.trim()
  if (!name) {
    ElMessage.warning('请填写机器人名称')
    return
  }
  // 唯一一次真正落库：这里必须校验凭证，避免建出一个跑不动的机器人
  if (configRef.value?.validateConfig && !configRef.value.validateConfig()) return
  const payload = (configRef.value?.getPayload?.() || {}) as FeishuBotConfig
  saving.value = true
  try {
    const body = {
      ...(payload as unknown as Partial<FeishuBotItem>),
      name,
      category: basic.category,
      style: basic.style,
      flowType: flowType.value,
      productPool: { ...productPool, cat2Value: basic.cat2.trim() },
      // 只有这一步才算「配置完成」；设为生效认这个标记
      setupComplete: true,
    }
    const saved = props.bot?.id
      ? await botsApi.update(props.bot.id, body)
      : await botsApi.create(body)
    emit('saved', saved, !props.bot?.id)
    visible.value = false
    ElMessage.success(isEdit.value ? '机器人配置已保存' : '机器人已创建，接着配自动化流程')
    // 台账文档在「创建」时就建好，但**不挡保存**：建表要连飞书新建文档 + 补 27 列，
    // 以前在这里 await，飞书慢一点按钮就一直转圈，用户以为保存卡死了。
    // 现在保存立即返回，台账在后台建，成败单独提示。
    if (!saved.bitableAppToken || !saved.bitableTableId) void prepareLedger(saved)
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '保存失败')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="dialogTitle"
    width="820px"
    append-to-body
    class="bot-cfg-dialog"
  >
    <div class="bc-body">
      <p v-if="!isEdit" class="bc-note bc-first-note">
        填完凭证后点「创建并继续配置」才会保存并连接。
      </p>

      <!-- 名称与品类：ConfigForm 里没有这两项 -->
      <div class="bc-sec">
        <div class="bc-title">基本信息</div>
        <div class="bc-grid bc-grid-basic">
          <div class="bc-field">
            <label>机器人名称</label>
            <el-input v-model="basic.name" maxlength="24" placeholder="例如：美妆·小美" />
          </div>
          <div class="bc-field">
            <label>一级分类（绑定品类）</label>
            <el-select v-model="basic.category" placeholder="选择品类">
              <el-option v-for="c in props.categories || []" :key="c.value" :label="c.label" :value="c.value" />
            </el-select>
          </div>
          <div class="bc-field">
            <label>二级分类</label>
            <!-- 与商品库联动：选项只来自商品库现有的二级分类，可搜索；也可直接输入新建 -->
            <el-select
              v-model="basic.cat2"
              filterable
              allow-create
              default-first-option
              clearable
              placeholder="搜索商品库的二级分类，或输入新的"
            >
              <el-option v-for="s in subCategoryOptions" :key="s" :label="s" :value="s" />
            </el-select>
          </div>
          <div class="bc-field">
            <label>转化风格</label>
            <ScriptStyleSelect v-model="basic.style" placeholder="不设置（可选）" style="width:100%" />
          </div>
        </div>
        <p class="bc-note">
          任务名由名称、流程与分类自动拼接。
        </p>
      </div>

      <!-- 商品库取货配置：数量（一级/二级分类取自上方基本信息） -->
      <div class="bc-sec">
        <div class="bc-title">商品库取货配置</div>
        <p class="bc-note bc-flow-note">
          只从平台商品库挑未生成商品，结果自动回写；分类取上方设置。
        </p>
        <div class="bc-grid bc-grid-basic">
          <div class="bc-field">
            <label>本轮处理数量（默认 20，1~100）</label>
            <el-input-number v-model="productPool.maxCount" :min="1" :max="100" :step="1" controls-position="right" />
          </div>
        </div>
      </div>

      <!-- 与「连接配置」完全同一套字段：凭证 / 接收人 / 会话 / 权限 / 表格 / 发布账号 / 运行参数 -->
      <ConfigForm
        :key="formKey"
        ref="configRef"
        :config="formConfig"
        :testing="false"
        embedded
        hide-actions
        :bot-id="props.bot?.id || ''"
        :active-app-id="props.activeAppId || ''"
        @open-settings="openAccountSettings"
      />

      <!-- 写入台账：台账文档由程序管理，创建机器人时就建好，配置只在这里放一处 -->
      <div class="bc-sec">
        <div class="bc-title">写入台账</div>
        <LedgerForm :bot="ledgerBot" @changed="(b: FeishuBotItem) => (ledgerBot = b)" />
      </div>
    </div>

    <template #footer>
      <el-button @click="visible = false">取消</el-button>
      <el-button type="primary" :loading="saving" @click="submit">
        {{ isEdit ? '保存' : '创建并继续配置' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

/* 弹窗内容自己滚动：字段多，整页滚会把底部按钮顶出屏幕 */
.bc-body {
  max-height: 68vh;
  overflow-y: auto;
  padding-right: 4px;
}

.bc-sec {
  padding: 12px 0;
  border-bottom: 1px solid $border-color;

  &:first-child {
    padding-top: 0;
  }
}

.bc-title {
  margin-bottom: 10px;
  font-size: 12px;
  font-weight: 600;
  color: $text-primary;
}

.bc-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.bc-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 16px;

  &.disabled {
    opacity: 0.55;
  }
}

/* 基本信息三项并列：任务名 / 一级分类 / 二级分类 */
.bc-grid-basic {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

/* 流程类型二选一：说明文字比 radio 本身重要，做成整块可点 */
.bc-flow-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}

.bc-flow-opt {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  margin: 0;
  padding: 9px 12px;
  border: 1px solid $border-color;
  border-radius: 6px;
  height: auto;
  white-space: normal;
}

.bc-flow-name {
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: $text-primary;
}

.bc-flow-desc {
  display: block;
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.5;
  color: $text-secondary;
}

/* 产品池插在「应用凭证」和「机器人会话」之间：上面刚填完凭证，下面立刻能解析表格 */
.bc-pool {
  margin: 4px 0 14px;
  padding-bottom: 12px;
  border-bottom: 1px dashed $border-color;
}

.bc-flow-note {
  margin-top: 10px;
}

.bc-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;

  label {
    font-size: 11px;
    color: $text-secondary;
  }

  :deep(.el-select),
  :deep(.el-time-editor),
  :deep(.el-input-number) {
    width: 100%;
  }
}

.bc-field-wide {
  grid-column: span 3;
}

.bc-note {
  margin: 8px 0 0;
  font-size: 11px;
  line-height: 1.55;
  color: $text-disabled;
}

.bc-first-note {
  margin: 0 0 12px;
  color: $primary-light;
}

@media (max-width: 760px) {
  .bc-grid,
  .bc-grid-basic {
    grid-template-columns: minmax(0, 1fr);
  }

  .bc-field-wide {
    grid-column: span 1;
  }
}
</style>
