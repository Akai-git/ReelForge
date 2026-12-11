import { defineStore } from 'pinia'
import { storeToRefs } from 'pinia'
import { ElMessage } from 'element-plus'
import { useFeishuConnectionStore } from './feishu-connection'
import { useFeishuConfigStore } from './feishu-config'
import { useFeishuRunsStore } from './feishu-runs'
import { errorMessage } from './helpers'

// 兼容重导出：既有 `import { useFeishuXxxStore } from '@/stores/feishu'` 无需改动
export { useFeishuConnectionStore } from './feishu-connection'
export { useFeishuConfigStore } from './feishu-config'
export { useFeishuRunsStore } from './feishu-runs'

/**
 * 兼容层：原 feishu.ts god store 已按域拆分为
 * - useFeishuConnectionStore（飞书长连接 WS 状态）
 * - useFeishuConfigStore（配置 CRUD / 自动建表 / 日志）
 * - useFeishuRunsStore（审批与运行历史）
 * 本 store 透传三个子 store 的全部成员，并保留总入口 loadFromBackend / loadFromStorage，
 * 既有调用方（FeishuBot.vue / FeishuConnection.vue / App.vue / Sidebar.vue）无需任何改动。
 */
export const useFeishuStore = defineStore('feishu', () => {
  const conn = useFeishuConnectionStore()
  const configStore = useFeishuConfigStore()
  const runsStore = useFeishuRunsStore()

  // 子 store 的 state / getters（storeToRefs 保持响应式透传）
  const { ws } = storeToRefs(conn)
  const { config, logs, connection, namingPreview, tableFresh, creatingTable } = storeToRefs(configStore)
  const { runs, pending, activeCount, previewRun } = storeToRefs(runsStore)

  // 子 store 的 actions（setup store 的 action 是普通函数，解构安全）
  const { renderTableName, createTable, adoptTable, ensureTableForToday, saveConfig, testConnection, log } = configStore
  const {
    beginGenerate,
    approve,
    toggleTarget,
    reject,
    regenerate,
    reopenApproval,
    removeRun,
    cancel,
    markPublished,
    recheck,
    avatarPool,
    setAvatar,
    setAvatarBatch,
    autoBackfillRun,
    labelOf,
  } = runsStore
  const { loadWsStatus } = conn

  /** 后端为数据源：并行拉取配置 / 单据 / 日志 / WS 状态，单项失败统一提示 */
  async function loadFromBackend() {
    try {
      await Promise.all([configStore.loadConfig(), runsStore.loadRuns(), conn.loadWsStatus()])
    } catch (e) {
      console.error('[feishu] 从后端加载配置 / 单据 / 日志失败：', e)
      ElMessage.error(`飞书数据加载失败：${errorMessage(e)}`)
    }
  }

  /** 兼容 FeishuBot.vue / App.vue 的既有调用名 */
  function loadFromStorage() {
    void loadFromBackend()
  }

  return {
    config,
    runs,
    logs,
    ws,
    pending,
    activeCount,
    previewRun,
    connection,
    creatingTable,
    namingPreview,
    tableFresh,
    labelOf,
    beginGenerate,
    approve,
    toggleTarget,
    reject,
    regenerate,
    reopenApproval,
    removeRun,
    cancel,
    markPublished,
    recheck,
    renderTableName,
    avatarPool,
    setAvatar,
    setAvatarBatch,
    createTable,
    adoptTable,
    ensureTableForToday,
    autoBackfillRun,
    testConnection,
    saveConfig,
    loadFromStorage,
    loadFromBackend,
    loadWsStatus,
    log,
  }
})
