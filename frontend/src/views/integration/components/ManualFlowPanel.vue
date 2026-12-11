<script setup lang="ts">
/**
 * 飞书机器人面板（只读观测）：
 * - 全平台登录态：货源/采集 + 发布，一眼看出哪些没登录
 * - 待处理会话：飞书发起的每轮任务卡在哪一步（登录预检 / 开始确认 / 生成中）
 *
 * 真正的交互都在飞书里完成（@ 机器人、点卡片按钮），这里只做只读观测，
 * 让管理员不用切到飞书也能知道「有没有任务卡住、卡在哪」。
 */
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Delete } from '@element-plus/icons-vue'
import { automationApi } from '@/utils/api'

interface LoginItem {
  id: string
  label: string
  group: 'source' | 'publish'
  loginKind: string
  platform?: string
}
interface LoginStatus {
  loggedIn: string[]
  missing: LoginItem[]
}
interface Session {
  id: string
  stage: string
  input: { kind: string; keyword?: string; productUrl?: string }
  missing: string[]
  createdAt: string
  expiresAt: string
  error?: string
}

const loading = ref(false)
const status = ref<LoginStatus>({ loggedIn: [], missing: [] })
const sessions = ref<Session[]>([])

const STAGE_LABEL: Record<string, string> = {
  await_login: '等待登录',
  await_confirm: '等待开始确认',
  running: '生成中',
  await_resume: '等待风控选择',
  rejected: '校验未通过',
  done: '已完成',
  timeout: '超时终止',
  aborted: '已放弃',
}
const stageLabel = (s: string) => STAGE_LABEL[s] || s
const FINISHED = ['done', 'timeout', 'aborted']
const finishedCount = computed(() => sessions.value.filter((s) => FINISHED.includes(s.stage)).length)
const removing = ref('')
const clearing = ref(false)

async function load() {
  loading.value = true
  try {
    const [st, ss] = await Promise.all([
      automationApi.manualLoginStatus(),
      automationApi.manualSessions(),
    ])
    status.value = st || status.value
    sessions.value = Array.isArray(ss?.items) ? (ss.items as Session[]) : []
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '加载失败')
  } finally {
    loading.value = false
  }
}

onMounted(load)

const activeSessions = () => sessions.value.filter((s) => !FINISHED.includes(s.stage))

/** 单条删除：进行中的会话也允许清，但先讲清楚飞书卡片上的按钮会随之失效 */
async function removeSession(s: Session) {
  if (removing.value) return
  const active = !FINISHED.includes(s.stage)
  try {
    await ElMessageBox.confirm(
      active
        ? `这条会话还在「${stageLabel(s.stage)}」，删掉后飞书里那张卡片上的按钮会失效（不会重新生成）。确定删除？`
        : '删除这条会话记录？飞书里的表格和已生成的视频不受影响。',
      '删除待处理会话',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消', confirmButtonClass: 'el-button--danger' },
    )
  } catch { return }
  removing.value = s.id
  try {
    await automationApi.manualSessionDelete(s.id)
    ElMessage.success('已删除')
    await load()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '删除失败')
  } finally {
    removing.value = ''
  }
}

/** 批量清理默认只动已完成/超时/放弃的会话，不让一键清理误伤正在等确认的任务 */
async function clearFinished() {
  if (clearing.value || !finishedCount.value) return
  try {
    await ElMessageBox.confirm(
      `清空 ${finishedCount.value} 条已完成 / 已终止的会话？进行中的会话保留。`,
      '清空已结束会话',
      { type: 'warning', confirmButtonText: '清空', cancelButtonText: '取消', confirmButtonClass: 'el-button--danger' },
    )
  } catch { return }
  clearing.value = true
  try {
    const res = await automationApi.manualSessionsClear(true)
    ElMessage.success(`已清空 ${res.removed} 条`)
    await load()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '清空失败')
  } finally {
    clearing.value = false
  }
}
</script>

<template>
  <div class="mf-panel">
    <div class="mf-toolbar">
      <div class="mf-hint">
        在飞书给机器人发消息触发（群聊需 @）；缺登录态会推二维码，10 分钟内有效。
      </div>
      <div class="mf-toolbar-acts">
        <el-button size="small" :loading="loading" @click="load">刷新</el-button>
        <el-button size="small" type="danger" plain :disabled="!finishedCount" :loading="clearing" @click="clearFinished">
          清空已结束（{{ finishedCount }}）
        </el-button>
      </div>
    </div>

    <div class="mf-section">
      <div class="mf-title">全平台登录状态</div>
      <div v-if="!status.missing.length" class="mf-all-ok">全部平台已登录，飞书触发后可直接进入开始确认。</div>
      <div v-else class="mf-login-grid">
        <div v-for="p in status.missing" :key="p.id" class="mf-login-item off">
          <span class="mf-dot" />
          {{ p.label }}
          <span class="mf-tag">{{ p.group === 'source' ? '货源/采集' : '发布' }}</span>
        </div>
        <div v-for="id in status.loggedIn" :key="id" class="mf-login-item on">
          <span class="mf-dot" />
          {{ id }}
          <span class="mf-tag">已登录</span>
        </div>
      </div>
    </div>

    <div class="mf-section">
      <div class="mf-title">
        待处理会话
        <span class="mf-count">{{ activeSessions().length }} 个进行中</span>
      </div>
      <div v-if="!sessions.length" class="mf-empty">暂无飞书发起的任务。去飞书给机器人发一条消息触发即可。</div>
      <div v-for="s in sessions" :key="s.id" class="mf-session">
        <div class="mf-row">
          <span :class="['mf-stage', s.stage]">{{ stageLabel(s.stage) }}</span>
          <span class="mf-input">飞书消息触发</span>
          <span class="mf-time">{{ String(s.createdAt).replace('T', ' ').slice(0, 19) }}</span>
          <el-button
            class="mf-del"
            size="small"
            text
            :icon="Delete"
            :loading="removing === s.id"
            @click="removeSession(s)"
          >删除</el-button>
        </div>
        <div v-if="s.missing?.length" class="mf-sub">未登录平台：{{ s.missing.join('、') }}</div>
        <div v-if="s.error" class="mf-sub mf-error">{{ s.error }}</div>
        <div v-if="s.stage === 'await_login'" class="mf-sub mf-deadline">
          逾期时间 {{ String(s.expiresAt).replace('T', ' ').slice(0, 19) }}
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.mf-panel { display: flex; flex-direction: column; gap: 20px; }
.mf-toolbar { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.mf-toolbar-acts { display: flex; gap: 8px; flex: none; }
.mf-hint { font-size: 13px; line-height: 1.7; color: var(--el-text-color-regular); max-width: 720px; }
.mf-hint strong { color: var(--el-text-color-primary); }
.mf-section { border: 1px solid var(--el-border-color-lighter); border-radius: 8px; padding: 16px; }
.mf-title { font-size: 14px; font-weight: 600; margin-bottom: 12px; display: flex; align-items: center; gap: 10px; }
.mf-count { font-size: 12px; font-weight: 400; color: var(--el-text-color-secondary); }
.mf-all-ok, .mf-empty { font-size: 13px; color: var(--el-text-color-secondary); padding: 8px 0; }
.mf-login-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 10px; }
.mf-login-item { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 8px 10px; border-radius: 6px; background: var(--el-fill-color-lighter); }
.mf-login-item.off .mf-dot { background: var(--el-color-danger); }
.mf-login-item.on .mf-dot { background: var(--el-color-success); }
.mf-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.mf-tag { margin-left: auto; font-size: 11px; color: var(--el-text-color-secondary); }
.mf-session { padding: 10px 0; border-top: 1px solid var(--el-border-color-lighter); }
.mf-session:first-of-type { border-top: 0; }
.mf-row { display: flex; align-items: center; gap: 12px; font-size: 13px; }
.mf-stage { padding: 2px 8px; border-radius: 4px; font-size: 12px; background: var(--el-fill-color); white-space: nowrap; }
.mf-stage.await_login, .mf-stage.await_confirm { background: var(--el-color-warning-light-9); color: var(--el-color-warning-dark-2); }
.mf-stage.running { background: var(--el-color-primary-light-9); color: var(--el-color-primary-dark-2); }
.mf-stage.done { background: var(--el-color-success-light-9); color: var(--el-color-success-dark-2); }
.mf-stage.rejected, .mf-stage.timeout, .mf-stage.aborted { background: var(--el-color-danger-light-9); color: var(--el-color-danger-dark-2); }
.mf-input { color: var(--el-text-color-primary); }
.mf-time { margin-left: auto; font-size: 12px; color: var(--el-text-color-secondary); }
.mf-del { margin-left: 4px; }
.mf-sub { font-size: 12px; color: var(--el-text-color-secondary); margin-top: 6px; padding-left: 4px; }
.mf-error { color: var(--el-color-danger); }
.mf-deadline { color: var(--el-color-warning-dark-2); }
</style>
