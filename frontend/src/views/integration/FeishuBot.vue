<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import PageHeader from '@/components/common/PageHeader.vue'
import { useFeishuStore } from '@/stores/feishu'
import { FEISHU_PLATFORM_NAMES } from '@/constants/feishu'
import { useRouter, useRoute } from 'vue-router'
import { automationApi } from '@/utils/api'
import type { AutomationRun, PublishPlatformId, FeishuBotConfig, Material } from '@/types'
import BotList from './components/BotList.vue'
import FeishuApproval from './FeishuApproval.vue'
import FeishuHistory from './FeishuHistory.vue'
import ManualFlowPanel from './components/ManualFlowPanel.vue'

const feishu = useFeishuStore()
const router = useRouter()
const route = useRoute()

/**
 * 页签：机器人管理 / 审批中心 / 历史记录。
 * 「连接状态」整页已删除 —— 凭证、表格、长连接状态都在「机器人管理 → 编辑配置」里，
 * 单独一页只是把同一份信息读第二遍。
 */
const activeTab = ref<'bots' | 'manual' | 'approval' | 'history'>(
  String(route.query.tab || '') === 'approval'
    ? 'approval'
    : String(route.query.tab || '') === 'history'
      ? 'history'
      : String(route.query.tab || '') === 'manual'
        ? 'manual'
        : 'bots',
)

const backfillingId = ref('')
const approvingIds = new Set<string>()

const avatarList = computed<Material[]>(() => feishu.avatarPool())
const reviewCount = computed(() => feishu.runs.filter((r) => r.status === 'review').length)
const platformName = FEISHU_PLATFORM_NAMES

/* ---------- 审批：确认 / 驳回 / 回填 ---------- */

async function onApprove(run: AutomationRun) {
  if (approvingIds.has(run.id)) return // 防重复提交：重复确认会写多条日志
  approvingIds.add(run.id)
  try {
    const res = await feishu.approve(run.id, run.version)
    if (res.ok) ElMessage.success('已保存为草稿：请到平台后台上传视频并挂小黄车')
    else ElMessage.warning(res.reason || '操作未生效')
  } finally {
    approvingIds.delete(run.id)
  }
}

function onReject(run: AutomationRun) {
  feishu.reject(run.id)
  ElMessage.info('已驳回，该任务终止')
}

/** 对成片不满意：按原脚本重新生成，完成后会再推一张审批卡 */
async function onRegenerate(run: AutomationRun) {
  const res = await feishu.regenerate(run.id)
  if (res.ok) ElMessage.success('已重新排队生成，完成后会重新推送审批卡')
  else ElMessage.warning(res.reason || '重新生成未生效')
}

/** 审批中心的「再次发送」= 成片保留、重开审批窗口再推一次卡片（超时 / 卡片没发出去 / 生成后失败都走这里） */
async function onReopenApproval(run: AutomationRun) {
  const res = await feishu.reopenApproval(run.id)
  if (res.ok) ElMessage.success('已再次发送审批卡')
  else ElMessage.warning(res.reason || '再次发送未生效')
}

/** 删除一条运行记录（连同日志）：跑错/验证性质的记录不必一直堆在审批中心 */
async function onRemoveRun(run: AutomationRun) {
  try {
    await ElMessageBox.confirm(
      `删除「${run.product?.title || run.id}」这条记录？它的运行日志会一起删掉；飞书里的表格和已发布的视频不受影响。`,
      '删除运行记录',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  const res = await feishu.removeRun(run.id)
  if (res.ok) ElMessage.success('已删除')
  else ElMessage.warning(res.reason || '删除未生效')
}

async function onPublish(run: AutomationRun, platform: PublishPlatformId) {
  try {
    const { value } = await ElMessageBox.prompt(
      `粘贴 ${platformName[platform]} 的发布链接`,
      '回填发布链接',
      {
        confirmButtonText: '确认已发布',
        cancelButtonText: '取消',
        inputPlaceholder: 'https://',
        inputPattern: /^https?:\/\/.+/,
        inputErrorMessage: '请输入以 http(s) 开头的链接',
      },
    )
    // 统一走 store 的回填：内含链接校验、状态迁移与后端提交，视图只按结果提示
    const ok = feishu.markPublished(run.id, platform, value)
    if (ok) ElMessage.success('已记录发布链接')
    else ElMessage.warning('回填未生效：任务状态或链接不符合要求')
  } catch {
    /* 用户取消 */
  }
}

async function onAutoBackfill(run: AutomationRun) {
  backfillingId.value = run.id
  const res = await feishu.autoBackfillRun(run.id)
  backfillingId.value = ''
  if (res.ok) {
    ElMessage.success(`已自动抓取 ${res.filled} 个平台的作品链接`)
  } else {
    ElMessage.warning(res.reason || '自动回填未执行')
    if (res.needBind?.length) {
      ElMessage.warning('请先到「设置 → 账号登录」里登录对应平台')
      goSettings()
    }
  }
}

async function onBackfillAll() {
  try {
    const res: any = await automationApi.feishuBackfill()
    ElMessage.success(`已提交批量回填，成功 ${res?.filled ?? 0} 条`)
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  }
}

async function onRecheck(runId: string, platform: PublishPlatformId) {
  const next = await feishu.recheck(runId, platform)
  if (next?.ok) ElMessage.success('校验通过，回执已推送飞书')
  else if (next) ElMessage.warning(next.reason || '校验未生效')
}

/* ---------- 任务操作 ---------- */

function onCancel(runId: string) {
  feishu.cancel(runId)
}

function onBeginGenerate(runId: string) {
  feishu.beginGenerate(runId)
}

function onToggleTarget(runId: string, platform: PublishPlatformId) {
  feishu.toggleTarget(runId, platform)
}

/* ---------- 人物形象 ---------- */

function onSetAvatar(runId: string, materialId: string) {
  feishu.setAvatar(runId, materialId)
  ElMessage.success('已更换人物形象')
}

function onSetAvatarBatch(runIds: string[], materialId: string) {
  const n = feishu.setAvatarBatch(runIds, materialId)
  ElMessage.success(`已应用到 ${n} 条任务`)
}

/* ---------- 配置 ---------- */

/** 历史记录页里改「触发状态」这类小字段用 */
function onSaveConfigPartial(payload: Partial<FeishuBotConfig>) {
  void feishu.saveConfig(payload)
}

/* ---------- 跳转 ---------- */

/** 设置页单独开标签页：飞书配置/审批页可能还有未保存的操作，别把人直接带离当前页 */
function goSettings() {
  const href = router.resolve({ path: '/settings', hash: '#publish-login' }).href
  window.open(href, '_blank', 'noopener,noreferrer')
}
</script>

<template>
  <div class="page feishu-page">
    <PageHeader
      title="飞书机器人"
      subtitle="自动选品生成，确认后发布并回收数据"
    >
      <template #meta>
        <span :class="['chip', feishu.connection.ready ? 'ok' : 'warn']">
          <span :class="['status-dot', feishu.connection.ready ? 'ok' : 'warn']" />
          {{ feishu.connection.ready ? '配置齐全' : '待补全配置' }}
        </span>
        <span class="text-xs text-secondary">
          {{ reviewCount }} 条待确认 · {{ feishu.activeCount }} 条执行中
        </span>
      </template>
    </PageHeader>
    <el-tabs v-model="activeTab" class="feishu-tabs">
      <el-tab-pane label="机器人管理" name="bots">
        <BotList />
      </el-tab-pane>

      <el-tab-pane label="手动流程" name="manual">
        <ManualFlowPanel />
      </el-tab-pane>

      <el-tab-pane label="审批中心" name="approval">
        <FeishuApproval
          :runs="feishu.runs"
          :preview-run="feishu.previewRun ?? null"
          :backfilling-id="backfillingId"
          :avatars="avatarList"
          @approve="onApprove"
          @reject="onReject"
          @regenerate="onRegenerate"
          @reopen-approval="onReopenApproval"
          @publish="onPublish"
          @auto-backfill="onAutoBackfill"
          @cancel="onCancel"
          @remove="onRemoveRun"
          @set-avatar="onSetAvatar"
          @set-avatar-batch="onSetAvatarBatch"
          @begin-generate="onBeginGenerate"
          @toggle-target="onToggleTarget"
        />
      </el-tab-pane>

      <el-tab-pane label="历史记录" name="history">
        <FeishuHistory
          :runs="feishu.runs"
          :logs="feishu.logs"
          :config="feishu.config"
          @recheck="onRecheck"
          @backfill-all="onBackfillAll"
          @go-settings="goSettings"
          @save-config="onSaveConfigPartial"
        />
      </el-tab-pane>
    </el-tabs>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.feishu-page {
  padding-bottom: $spacing-xl;
}

.feishu-tabs {
  margin-top: $spacing-sm;
}

/* 配置弹窗：内容高，交给内部滚动，操作条在 ConfigForm 里吸底 */
.cfg-dialog-body {
  max-height: 66vh;
  overflow-y: auto;
  padding-right: 4px;

  /* 面板自带 overflow:hidden 会让内部 sticky 失效，这里放开 */
  :deep(.config-form-panel) {
    overflow: visible;
  }
}
</style>
