<script setup lang="ts">
/**
 * 机器人列表（嵌在飞书机器人页的「机器人管理」页签里）。
 *
 * 列表只做「挑一个机器人」和四个动作：开关 / 编辑配置 / 自动化 / 删除。
 * 连接、流程、人物、音色、发布平台都在自动化配置页里，列表不承担太多。
 */
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus, Refresh, Setting, Delete, Operation, VideoPlay, CopyDocument } from '@element-plus/icons-vue'
import { botsApi, type FeishuBotItem } from '@/utils/api'
import BotConfigDialog from './BotConfigDialog.vue'

const router = useRouter()
const runningId = ref('')
const copyingId = ref('')
const bots = ref<FeishuBotItem[]>([])
const categories = ref<Array<{ value: string; label: string }>>([])
const activeAppId = ref('')
/** 有凭证、但没有任何机器人记录：列表空着、飞书里机器人还在应答，就是这个 appId 在撑着 */
const orphanAppId = ref('')
const cleaning = ref(false)
/** 点过「停止机器人」：长连接被持久关闭（不再被 60s 定时同步重新拉起） */
const wsPaused = ref(false)
const loading = ref(false)

const dialogOpen = ref(false)
const editing = ref<FeishuBotItem | null>(null)

function catLabel(value: string): string {
  return categories.value.find((c) => c.value === value)?.label || value || '未分类'
}

function isActive(bot: FeishuBotItem): boolean {
  return !!bot.appId && bot.appId === activeAppId.value
}

/**
 * 状态是「一个」而不是「两个标签叠着」：
 * 以前生效中 + 已暂停会同时出现（一个是「连接生效」、一个是「启用开关」），
 * 看起来互相矛盾。合成三态后一眼一个结论，细节放 title 里。
 */
function stateOf(bot: FeishuBotItem): { label: string; cls: string; tip: string } {
  if (bot.setupComplete === false) {
    return { label: '草稿', cls: 'off', tip: '还没点「创建并继续配置 / 保存」：不占用飞书连接，不能接收消息或手动运行' }
  }
  if (!isActive(bot)) {
    return { label: '未生效', cls: 'off', tip: '没占用飞书连接：不会收消息、也不能手动运行' }
  }
  if (wsPaused.value) {
    return {
      label: '已停止',
      cls: 'paused',
      tip: '点过「停止机器人」：长连接已关闭，飞书里发消息不会再有反应。保存配置或「设为生效」可恢复',
    }
  }
  if (!bot.enabled) {
    return {
      label: '已暂停',
      cls: 'paused',
      tip: '飞书连接未开启：开启后才能接收飞书消息并手动运行',
    }
  }
  return { label: '生效中', cls: 'on', tip: '占用飞书连接，可接收飞书消息并手动运行' }
}

async function load() {
  loading.value = true
  try {
    const res = await botsApi.list()
    bots.value = res?.items || []
    categories.value = res?.categories || []
    activeAppId.value = res?.activeAppId || ''
    orphanAppId.value = res?.orphanAppId || ''
    wsPaused.value = res?.wsPaused === true
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '读取机器人列表失败')
  } finally {
    loading.value = false
  }
}

function openAutomation(bot: FeishuBotItem) {
  void router.push(`/feishu-bot/${bot.id}`)
}

function openCreate() {
  editing.value = null
  dialogOpen.value = true
}

function openEdit(bot: FeishuBotItem) {
  editing.value = bot
  dialogOpen.value = true
}

/** 新增后直接进自动化配置，省一次点击；编辑则留在列表 */
async function onSaved(bot: FeishuBotItem, isNew?: boolean) {
  const created = isNew ?? !bots.value.some((b) => b.id === bot.id)
  await load()
  if (created) openAutomation(bot)
}

/** 卡片开关：关掉后不再接收飞书消息（手动「运行一次」不受影响） */
async function toggleEnabled(bot: FeishuBotItem) {
  if (bot.setupComplete === false) {
    ElMessage.warning('这是未保存的草稿：先点「编辑配置」完成保存，再启用机器人')
    return
  }
  const next = !bot.enabled
  const backup = bot.enabled
  bot.enabled = next
  try {
    await botsApi.update(bot.id, { enabled: next })
    // 打开开关 = 明确要用这个机器人：后端会顺手解除「已停止」，这里同步过来
    if (next) wsPaused.value = false
    ElMessage.success(next ? `已开启「${bot.name}」的机器人` : `已暂停「${bot.name}」的机器人`)
  } catch (e) {
    bot.enabled = backup
    ElMessage.error(e instanceof Error ? e.message : '切换失败')
  }
}

/**
 * 手动运行：走后端统一链路（自检 → 每次新建台账表 → 写行 → 生成）。
 * 不再在前端拼一条本地 run —— 那样既不会建表，也不会触发发布。
 */
async function runBot(bot: FeishuBotItem) {
  if (bot.setupComplete === false) {
    ElMessage.warning('这是未保存的草稿：先点「编辑配置」完成保存，再运行')
    return
  }
  if (wsPaused.value) {
    ElMessage.warning('机器人已停止（长连接已关闭）：先打开下面的开关或保存一次配置，再手动运行')
    return
  }
  if (!isActive(bot)) {
    ElMessage.warning('先让这个机器人「生效」再手动运行：同一时间只有一个机器人占用飞书连接')
    return
  }
  runningId.value = bot.id
  try {
    const res = await botsApi.run(bot.id)
    if (res.skipped) {
      ElMessage.info({
        message: `${res.message || '没有待生成的商品，本轮已终止'}（已发飞书提醒）`,
        duration: 8000,
        showClose: true,
      })
      await load()
      return
    }
    const table = res.table?.name ? `，台账「${res.table.name}」` : ''
    const created = Number(res.created || 0)
    const pending = Number(res.pending || 0)
    if (created > 0) ElMessage.success(`已开始：新建 ${created} 条任务${table}`)
    else if (pending > 0) {
      ElMessage.warning(res.message || `有 ${pending} 个待生成，但这轮没有生成任何任务：检查商品一级/二级分类是否填了、商品链接是否可抓取、台账字段是否齐全`)
    } else ElMessage.warning(res.message || `流程跑完但没有可生成的行${table}：检查线索/商品是否命中`)
    await load()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '手动运行失败')
  } finally {
    runningId.value = ''
  }
}

/**
 * 复制机器人：凭证、接收人、台账、流程、人物音色、发布平台、定时发布时机、产品池整份照抄，
 * 复制出来默认未启用。常见的「再来一个同品类的小号」就不需要从头配一遍。
 */
async function copyBot(bot: FeishuBotItem) {
  copyingId.value = bot.id
  try {
    const res = await botsApi.copy(bot.id)
    bots.value = res.items || []
    activeAppId.value = res.activeAppId || activeAppId.value
    ElMessage.success(`已复制为「${res.bot?.name || '副本'}」，改完再设为生效`)
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '复制失败')
  } finally {
    copyingId.value = ''
  }
}

async function removeBot(bot: FeishuBotItem) {
  try {
    await ElMessageBox.confirm(
      `删除「${bot.name}」？它的凭证与台账记录会一起移除，飞书里的表格不受影响。`,
      '删除机器人',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    const res = await botsApi.remove(bot.id)
    // 删的是当前生效那个：后端已把凭证清掉、长连接断开，这里同步本页状态
    if (res?.stopped) {
      activeAppId.value = ''
      ElMessage({
        type: 'success',
        message: res.adminSameApp
          ? `已删除「${bot.name}」，客户端连接已断开。但管理端也配了同一个应用，机器人仍会在管理端应答 —— 到管理端把它停掉才彻底安静`
          : `已删除「${bot.name}」，同时停用了它的飞书连接：机器人不会再应答消息`,
        duration: res.adminSameApp ? 10000 : 3000,
        showClose: true,
      })
    } else {
      ElMessage.success('已删除')
    }
    await load()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '删除失败')
  }
}

/** 清掉「有凭证、没机器人」的残留接入：删记录以前不清配置留下的历史包袱 */
async function cleanupOrphan() {
  try {
    await ElMessageBox.confirm(
      `检测到一份没有被任何机器人使用的飞书接入（App ID ${orphanAppId.value}）：它会让机器人在飞书里继续应答消息。现在停用？`,
      '停用残留接入',
      { type: 'warning', confirmButtonText: '停用接入', cancelButtonText: '保留' },
    )
  } catch {
    return
  }
  cleaning.value = true
  try {
    const res = await botsApi.cleanupOrphan()
    if (res?.cleared) {
      ElMessage({
        type: 'success',
        message: res.adminSameApp
          ? '已停用客户端这份接入。管理端配着同一个应用，机器人仍会在管理端应答 —— 到管理端停掉才彻底安静'
          : '已停用这份残留接入，飞书里的机器人不会再应答',
        duration: res.adminSameApp ? 10000 : 3000,
        showClose: true,
      })
    }
    await load()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '停用失败')
  } finally {
    cleaning.value = false
  }
}

defineExpose({ load })
onMounted(load)
</script>

<template>
  <section class="bot-list-wrap">
    <div class="bl-head">
      <div>
        <div class="bl-title">机器人管理</div>
        <p class="bl-sub">一个品类一套自动化，由飞书消息或手动运行触发</p>
      </div>
      <div class="bl-acts">
        <el-button size="small" :icon="Refresh" :loading="loading" @click="load">刷新</el-button>
        <el-button size="small" type="primary" :icon="Plus" @click="openCreate">新增机器人</el-button>
      </div>
    </div>

    <!-- 残留接入提示：列表空着但飞书里机器人还在应答，就是这份没有被任何机器人使用的凭证在撑着 -->
    <div v-if="orphanAppId" class="bl-orphan">
      <div class="bl-orphan-main">
        <span class="bl-orphan-title">检测到残留的飞书接入</span>
        <span class="bl-orphan-sub">
          App ID <code>{{ orphanAppId }}</code> 仍在配置里，但没有对应机器人；停用后不再应答。
        </span>
      </div>
      <el-button size="small" type="warning" :loading="cleaning" @click="cleanupOrphan">
        停用这份接入
      </el-button>
    </div>

    <div v-loading="loading" class="bl-table">
      <div class="bl-row bl-row-head">
        <span>名称</span>
        <span>品类</span>
        <span>台账</span>
        <span>状态</span>
        <span class="bl-ops-head">操作</span>
      </div>

      <div v-for="bot in bots" :key="bot.id" class="bl-row">
        <span class="bl-name" @click="openAutomation(bot)">
          <span class="bl-name-text">{{ bot.name }}</span>
          <span class="bl-tag bl-flow-tag">商品库流程</span>
          <span v-if="bot.avatarName" class="bl-tag">{{ bot.avatarName }}</span>
        </span>
        <span><span class="bl-chip">{{ catLabel(bot.category) }}</span></span>
        <span class="bl-mono bl-ellipsis" :title="bot.tableName">{{ bot.tableName || '未建表' }}</span>
        <span>
          <span :class="['bl-state', stateOf(bot).cls]" :title="stateOf(bot).tip">
            {{ stateOf(bot).label }}
          </span>
        </span>
        <span class="bl-ops">
          <el-button
            size="small"
            text
            :icon="VideoPlay"
            :loading="runningId === bot.id"
            @click="runBot(bot)"
          >
            手动运行
          </el-button>
          <el-switch
            :model-value="bot.enabled"
            size="small"
            inline-prompt
            active-text="开"
            inactive-text="关"
            @change="toggleEnabled(bot)"
          />
          <el-button size="small" text :icon="Setting" @click="openEdit(bot)">编辑配置</el-button>
          <el-button size="small" text :icon="Operation" @click="openAutomation(bot)">自动化</el-button>
          <el-button
            size="small"
            text
            :icon="CopyDocument"
            :loading="copyingId === bot.id"
            @click="copyBot(bot)"
          >
            复制
          </el-button>
          <el-button size="small" text :icon="Delete" @click="removeBot(bot)" />
        </span>
      </div>

      <div v-if="!bots.length && !loading" class="bl-empty">
        <p>还没有机器人。一个品类配一个，互不干扰。</p>
        <el-button type="primary" :icon="Plus" @click="openCreate">新增第一个机器人</el-button>
      </div>
    </div>

    <BotConfigDialog
      v-model="dialogOpen"
      :bot="editing"
      :categories="categories"
      :active-app-id="activeAppId"
      @saved="onSaved"
    />
  </section>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.bot-list-wrap {
  margin-top: $spacing-md;
}

.bl-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: $spacing-md;
  margin-bottom: $spacing-md;
}

.bl-title {
  font-size: $font-size-sm;
  font-weight: 600;
  color: $text-primary;
}

.bl-sub {
  margin: 4px 0 0;
  font-size: 11px;
  color: $text-secondary;
}

.bl-acts {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.bl-orphan {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $spacing-md;
  margin-bottom: $spacing-sm;
  padding: 9px 12px;
  border-radius: 6px;
  border: 1px solid rgba(var(--app-warning-rgb), 0.35);
  background: rgba(var(--app-warning-rgb), 0.08);
}

.bl-orphan-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.bl-orphan-title {
  font-size: 11px;
  font-weight: 600;
  color: $warning-color;
}

.bl-orphan-sub {
  font-size: 10px;
  line-height: 1.6;
  color: $text-secondary;

  code {
    font-family: $font-mono;
    font-size: 10px;
    padding: 0 3px;
    border-radius: 3px;
    background: rgba(128, 140, 170, 0.14);
  }
}

.bl-table {
  border-top: 1px solid $border-color;
  min-height: 120px;
}

.bl-row {
  display: grid;
  grid-template-columns: minmax(130px, 1fr) 76px minmax(110px, 0.9fr) minmax(110px, 1fr) 118px 400px;
  align-items: center;
  gap: 10px;
  padding: 11px 4px;
  border-bottom: 1px solid $border-color;
  font-size: 12px;
  color: $text-secondary;
  transition: background $transition-fast;

  &:hover:not(.bl-row-head) {
    background: rgba(var(--app-primary-rgb), 0.04);
  }
}

.bl-row-head {
  padding: 8px 4px;
  font-size: 11px;
  color: $text-disabled;
}

.bl-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  cursor: pointer;
}

.bl-name-text {
  color: $text-primary;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;

  .bl-name:hover & {
    color: $primary-light;
  }
}

.bl-tag {
  flex-shrink: 0;
  font-size: 10px;
  padding: 0 5px;
  border-radius: 4px;
  color: $text-disabled;
  background: rgba(128, 140, 170, 0.12);
}

.bl-flow-tag {
  color: rgba(var(--app-primary-rgb), 0.95);
  background: rgba(var(--app-primary-rgb), 0.12);
}

.bl-chip {
  display: inline-block;
  padding: 1px 7px;
  font-size: 11px;
  border-radius: 4px;
  color: $text-secondary;
  background: rgba(var(--app-primary-rgb), 0.1);
}

.bl-mono {
  font-family: $font-mono;
  font-size: 11px;
  color: $text-disabled;
}

.bl-ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bl-state {
  display: inline-block;
  font-size: 10px;
  padding: 1px 7px;
  border-radius: 4px;
  margin-right: 4px;

  &.on {
    color: $success-color;
    background: rgba(var(--app-success-rgb), 0.12);
  }

  &.off {
    color: $text-disabled;
    background: rgba(128, 140, 170, 0.12);
  }

  &.paused {
    color: $warning-color;
    background: rgba(var(--app-warning-rgb), 0.12);
  }
}

.bl-ops {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
}

.bl-ops-head {
  text-align: right;
}

.bl-empty {
  padding: 40px 0;
  text-align: center;

  p {
    margin: 0 0 12px;
    font-size: 12px;
    color: $text-secondary;
  }
}

@media (max-width: 1200px) {
  .bl-row {
    grid-template-columns: minmax(120px, 1fr) 70px minmax(100px, 0.9fr) 108px 330px;

    // 窄屏先藏「台账」列
    > span:nth-child(4) {
      display: none;
    }
  }
}
</style>
