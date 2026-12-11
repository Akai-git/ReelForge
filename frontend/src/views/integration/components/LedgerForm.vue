/**
 * 写入台账（飞书多维表格）配置 —— 放在「编辑配置」弹窗里。
 *
 * 以前这块在机器人详情页的 02 区块，要跑一次才建表，页面就一直写着「未建表（到点会自动建）」：
 * 人不知道商品最终会写进哪张表，也提前看不到字段。现在配置挪到这里，
 * 保存/创建机器人时就把台账文档建好，打开链接就能看到列。
 *
 * 两件事分开：
 * - 默认「程序自动建表」：点一下就建一张标准台账，字段由后端补齐；
 * - 高级「改用我自己建好的表」：选多维表格文件 → 选里面的数据表，接管后同样补齐字段。
 * 用这台机器人自己的凭证，未设为生效也能操作，不会把别人的台账换掉。
 */
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { botsApi, feishuApi, type FeishuBotItem } from '@/utils/api'
import { openSafeUrl } from '@/utils/helpers'

const props = defineProps<{
  /** 编辑已有机器人时传记录；新增态为空（创建保存时会自动建表） */
  bot?: FeishuBotItem | null
}>()
const emit = defineEmits<{
  (e: 'changed', bot: FeishuBotItem): void
}>()

const botId = computed(() => String(props.bot?.id || ''))
const hasTable = computed(() => !!(props.bot?.bitableAppToken && props.bot?.bitableTableId))
const tableName = computed(() => String(props.bot?.tableName || ''))
const creating = ref(false)
const checking = ref(false)
const fieldCheck = ref('')

watch(() => props.bot?.id, () => { fieldCheck.value = '' })

function openTable() {
  const b = props.bot
  if (!b) return
  const url = b.bitableAppToken && b.bitableTableId
    ? `https://feishu.cn/base/${b.bitableAppToken}?table=${b.bitableTableId}`
    : b.bitableUrl
  if (url) openSafeUrl(url)
}

/** 建台账文档：用这台机器人自己的凭证与文件夹，不写全局配置 */
async function createLedger() {
  if (!botId.value) {
    ElMessage.info('新增机器人时：点底部「创建并继续配置」会自动建好台账文档')
    return
  }
  creating.value = true
  try {
    const res = await botsApi.prepareLedger(botId.value)
    emit('changed', res.bot)
    ElMessage.success(`已备好今天的台账文档「${res.name}」，打开链接就能看到字段`)
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '生成台账文档失败')
  } finally {
    creating.value = false
  }
}

async function ensureFields() {
  if (!botId.value || !hasTable.value) {
    ElMessage.warning('还没有台账文档：先点「生成台账文档」')
    return
  }
  checking.value = true
  try {
    const res = await botsApi.ensureFields(botId.value)
    fieldCheck.value = res.added?.length ? `补齐 ${res.added.length} 列：${res.added.join('、')}` : `字段齐全（${res.total} 列）`
    ElMessage.success(fieldCheck.value)
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '校验字段失败')
  } finally {
    checking.value = false
  }
}

/* ---------- 高级：改用自己建好的表 ---------- */
const showAdopt = ref(false)
const bitables = ref<Array<{ name: string; token: string }>>([])
const loadingBitables = ref(false)
const pickedAppToken = ref('')
const sheets = ref<Array<{ tableId: string; name: string }>>([])
const loadingSheets = ref(false)
const pickedTableId = ref('')
const adopting = ref(false)
const adoptError = ref('')

/* 粘贴多维表格链接 → 解析出文件与数据表并直接回填 */
const tableLink = ref('')
const resolving = ref(false)

async function resolveLink() {
  const url = tableLink.value.trim()
  if (!url) return ElMessage.warning('请先粘贴多维表格链接')
  if (!botId.value) {
    adoptError.value = '先在飞书里建好多维表格：新增机器人保存后才能接管已有表'
    return
  }
  resolving.value = true
  adoptError.value = ''
  try {
    const res = await feishuApi.resolveBitable({ url, botId: botId.value })
    pickedAppToken.value = res.appToken
    pickedTableId.value = ''
    sheets.value = []
    if (!res.appToken) throw new Error('没能从链接解析出多维表格')
    await chooseBitable(res.appToken)
    if (res.tableId) await useSheet(res.tableId)
  } catch (e) {
    adoptError.value = e instanceof Error ? e.message : '解析链接失败'
  } finally {
    resolving.value = false
  }
}

async function loadBitables() {
  if (!botId.value) {
    adoptError.value = '先在飞书里建好多维表格：新增机器人保存后才能接管已有表'
    return
  }
  loadingBitables.value = true
  adoptError.value = ''
  try {
    const res = await feishuApi.listBitables(props.bot?.tableFolderToken, botId.value)
    bitables.value = res?.items || []
    if (!bitables.value.length) adoptError.value = '这个文件夹（或应用根目录）里没有多维表格，先在飞书里建一个'
  } catch (e) {
    adoptError.value = e instanceof Error ? e.message : '读取文件夹失败'
  } finally {
    loadingBitables.value = false
  }
}

async function chooseBitable(token: string) {
  pickedAppToken.value = token
  pickedTableId.value = ''
  sheets.value = []
  adoptError.value = ''
  if (!token) return
  loadingSheets.value = true
  try {
    const res = await feishuApi.listSheets(token, { botId: botId.value })
    sheets.value = res?.items || []
    if (!sheets.value.length) {
      adoptError.value = '这个多维表格里还没有数据表，先在飞书里给它加一张数据表'
      return
    }
    if (sheets.value.length === 1) await useSheet(sheets.value[0].tableId)
  } catch (e) {
    adoptError.value = e instanceof Error ? e.message : '读取数据表失败'
  } finally {
    loadingSheets.value = false
  }
}

async function useSheet(tableId: string) {
  if (!pickedAppToken.value) {
    adoptError.value = '先选一个多维表格文件'
    return
  }
  if (!tableId) return
  pickedTableId.value = tableId
  adopting.value = true
  adoptError.value = ''
  try {
    const res = await botsApi.adoptBitable(botId.value, pickedAppToken.value, tableId)
    emit('changed', res.bot)
    ElMessage.success(`已接管「${res.tableName}」${res.addedFields?.length ? `，补齐 ${res.addedFields.length} 列` : '，字段齐全'}`)
  } catch (e) {
    adoptError.value = e instanceof Error ? e.message : '接管表格失败'
  } finally {
    adopting.value = false
  }
}
</script>

<template>
  <div class="lf">
    <div class="lf-row">
      <div class="lf-current">
        <span class="lf-label">当前台账</span>
        <span class="lf-name">{{ hasTable ? tableName || '台账文档' : '还没有台账文档（保存时会自动生成）' }}</span>
        <a v-if="hasTable" class="lf-link" @click="openTable">打开</a>
      </div>
      <div class="lf-acts">
        <el-button size="small" type="primary" plain :loading="creating" @click="createLedger">
          生成今天的台账
        </el-button>
        <el-button size="small" :loading="checking" :disabled="!hasTable" @click="ensureFields">校验字段</el-button>
      </div>
    </div>

    <p class="lf-tip">
      一个商品一行，脚本、视频链接、发布结果自动回写。<b>一天一张、跨天新建</b>，日常不用维护。
    </p>
    <p v-if="fieldCheck" class="lf-ok">{{ fieldCheck }}</p>

    <a class="lf-link lf-adv" @click="showAdopt = !showAdopt">
      {{ showAdopt ? '收起' : '高级：改用我自己建好的飞书表' }}
    </a>
    <div v-if="showAdopt" class="lf-adopt">
      <div class="fetch-product-row">
        <el-input v-model="tableLink" placeholder="粘贴多维表格链接，自动识别文件与数据表" clearable />
        <el-button type="primary" plain :loading="resolving" @click="resolveLink">
          解析链接
        </el-button>
      </div>
      <el-select
        v-model="pickedAppToken"
        placeholder="① 选多维表格文件"
        clearable
        :loading="loadingBitables"
        @visible-change="(v: boolean) => v && loadBitables()"
        @change="chooseBitable"
      >
        <el-option v-for="t in bitables" :key="t.token" :label="t.name" :value="t.token" />
      </el-select>
      <el-select
        v-if="pickedAppToken"
        v-model="pickedTableId"
        placeholder="② 选里面的数据表"
        :loading="loadingSheets || adopting"
        @change="useSheet"
      >
        <el-option v-for="s in sheets" :key="s.tableId" :label="s.name" :value="s.tableId" />
      </el-select>
      <span class="lf-hint">自动补齐缺列，已有数据不动。</span>
      <p v-if="adoptError" class="lf-error">{{ adoptError }}</p>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.lf { display: flex; flex-direction: column; gap: 8px; }
.lf-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.lf-current { display: flex; align-items: center; gap: 8px; min-width: 0; }
.lf-label { font-size: 11px; color: $text-secondary; flex-shrink: 0; }
.lf-name {
  font-size: 12px;
  font-weight: 600;
  color: $text-primary;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lf-acts { display: flex; gap: 8px; flex-shrink: 0; }
.lf-link { font-size: 11px; color: $primary-light; cursor: pointer; }
.lf-tip { margin: 0; font-size: 11px; line-height: 1.6; color: $text-disabled; }
.lf-ok { margin: 0; font-size: 11px; color: $success-color; }
.lf-adv { align-self: flex-start; }
.lf-adopt { display: flex; flex-direction: column; gap: 8px; }
.fetch-product-row { display: flex; gap: 8px; }
.fetch-product-row :deep(.el-input) { flex: 1; }
.lf-adopt :deep(.el-select) { width: 100%; }
.lf-hint { font-size: 10px; color: $text-disabled; }
.lf-error { margin: 0; font-size: 10px; color: $warning-color; }
</style>
