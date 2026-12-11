import { defineStore } from 'pinia'
import { storeToRefs } from 'pinia'
import { ref, computed } from 'vue'
import type {
  Material,
  GeneratedVideo,
  Product,
  TrendItem,
  ABTest,
  QueueJob,
  ModelConfig,
  AppSettings,
  PublishAccount,
  PublishRecord,
} from '@/types'
import {
  materialApi,
  videoApi,
  productsApi,
  growthApi,
  settingsApi,
  tasksApi,
} from '@/utils/api'
import { useAuthStore } from './auth'
import { useSettingsStore } from './settings'
import { usePlatformStore } from './platform'
import { useUserStore } from './user'
import { toList, warnSync } from './helpers'

// 兼容重导出：既有 `import { useSettingsStore } from '@/stores/app'` 无需改动
export { useSettingsStore } from './settings'
export { usePlatformStore } from './platform'
export { useUserStore } from './user'

/**
 * 兼容层：原 app.ts god store 已按域拆分为
 * - useSettingsStore（设置 / 模型配置）
 * - usePlatformStore（发布平台 / 账号 / 记录 / 批量任务 / 定时计划）
 * - useUserStore（通知）
 * 本 store 保留其余业务域（素材 / 视频 / 技能 / 商品 / 爆款 / 测款 / 任务队列）
 * 并透传三个子 store 的全部成员，既有调用方无需任何改动。
 */
export const useAppStore = defineStore('app', () => {
  const settingsStore = useSettingsStore()
  const platformStore = usePlatformStore()
  const userStore = useUserStore()

  // 子 store 的 state / getters（storeToRefs 保持响应式透传）
  const { settings, currentModelConfigs } = storeToRefs(settingsStore)
  const { publishAccounts, publishRecords } = storeToRefs(platformStore)
  const { notifications } = storeToRefs(userStore)

  // 子 store 的 actions（setup store 的 action 是普通函数，解构安全）
  const {
    updateSettings,
    addModel,
    updateModel,
    deleteModel,
    setDefaultModel,
    getDefaultModel,
  } = settingsStore
  const {
    toggleAccount,
    ensureAccount,
    accountOfPlatform,
    unbindAccountSession,
    toggleAccountAutoBackfill,
  } = platformStore
  const { addNotification, removeNotification } = userStore

  // 侧边栏状态
  const sidebarCollapsed = ref(false)
  const isMobile = ref(false)

  /** 后端数据加载错误，供页面提示；不影响 store 其它能力 */
  const loadError = ref('')
  const dataLoading = ref(false)

  // 素材库
  const materials = ref<Material[]>([])

  // 视频库
  const generatedVideos = ref<GeneratedVideo[]>([])

  // 商品库
  const products = ref<Product[]>([])

  // 爆款库（关键词搜索自动入库）
  const trends = ref<TrendItem[]>([])

  // 测款实验室
  const abTests = ref<ABTest[]>([])

  // 任务队列
  const queueJobs = ref<QueueJob[]>([])

  // Actions
  function setSidebarCollapsed(collapsed: boolean) {
    sidebarCollapsed.value = collapsed
  }

  function setMobile(mobile: boolean) {
    isMobile.value = mobile
    // 移动端抽屉默认收起；桌面端始终展开（已移除桌面折叠入口）
    sidebarCollapsed.value = mobile
  }

  /** 后端为唯一数据源：并行拉取全部业务数据，单项失败只记日志并保留空数组 */
  async function loadFromBackend() {
    // 未登录（向导/登录页）时不发业务请求，避免 401 风暴和无意义的跳转
    if (!useAuthStore().isLoggedIn) return
    if (dataLoading.value) return
    dataLoading.value = true
    loadError.value = ''
    const failed: string[] = []
    const fetchOne = async (label: string, fn: () => Promise<unknown>) => {
      try {
        return await fn()
      } catch (error) {
        console.error(`[app] 加载${label}失败：`, error)
        failed.push(label)
        return null
      }
    }

    try {
      const [m, v, p, ac, pr, ab, tr, qj, md, app] = await Promise.all([
        fetchOne('素材库', () => materialApi.getList({ page: 1, pageSize: 100 })),
        fetchOne('视频库', () => videoApi.getVideos({ page: 1, pageSize: 100 })),
        fetchOne('商品库', () => productsApi.list({ page: 1, pageSize: 100 })),
        fetchOne('发布账号', () => growthApi.publishAccounts.list({ page: 1, pageSize: 100 })),
        fetchOne('发布记录', () => growthApi.publishRecords.list({ page: 1, pageSize: 100 })),
        fetchOne('测款实验', () => growthApi.abTests.list({ page: 1, pageSize: 100 })),
        fetchOne('爆款', () => growthApi.trends.list({ page: 1, pageSize: 100 })),
        fetchOne('任务队列', () => tasksApi.list({ kind: 'queue', page: 1, pageSize: 100 })),
        fetchOne('模型配置', () => settingsApi.getModels()),
        fetchOne('应用设置', () => settingsApi.getAppSettings()),
      ])

      // fetchOne 失败返回 null；此时保留已有数据，不把已加载的业务数据清空。
      // 后端成功但为空会返回 { list: [], total: 0 }（truthy），仍会正常置空。
      if (m) materials.value = toList<Material>(m)
      if (v) generatedVideos.value = toList<GeneratedVideo>(v)
      if (p) products.value = toList<Product>(p)
      if (ac) publishAccounts.value = toList<PublishAccount>(ac)
      if (pr) publishRecords.value = toList<PublishRecord>(pr)
      if (ab) abTests.value = toList<ABTest>(ab)
      if (tr) trends.value = toList<TrendItem>(tr)
      // /tasks 返回的是统一任务记录（业务字段在 data 里），不能直接当 QueueJob 用，
      // 否则工作台队列的标题/来源会显示为空
      const SUPPORTED_SOURCES = ['clone', 'create', 'batch', 'schedule', 'abtest']
      if (qj) queueJobs.value = toList<any>(qj).map((t) => {
        const d = t?.data || {}
        return {
          id: String(t.id),
          name: d.name || d.title || `${t.kind || '后台'}任务`,
          source: SUPPORTED_SOURCES.includes(t.kind) ? t.kind : 'batch',
          status: ['queued', 'running', 'completed', 'failed', 'canceled'].includes(t.status) ? t.status : 'queued',
          priority: d.priority === 'high' ? 'high' : 'normal',
          progress: Number(t.progress) || 0,
          refId: d.refId,
          errorMessage: t.error || d.errorMessage,
          createdAt: t.createdAt || new Date().toISOString(),
          startedAt: t.startedAt,
          finishedAt: t.finishedAt,
        } as QueueJob
      })

      // 模型/应用设置加载失败（null）时沿用现有值，避免接口抖动导致模型配置被清空
      const models = Array.isArray(md) ? (md as ModelConfig[]) : settings.value.models
      const appSettings = app && typeof app === 'object' && !Array.isArray(app) ? (app as Partial<AppSettings>) : {}
      settings.value = { ...settings.value, ...appSettings, models }

      if (failed.length) {
        loadError.value = `部分数据加载失败：${failed.join('、')}`
        addNotification('error', loadError.value)
      }
    } finally {
      dataLoading.value = false
    }
  }

  /**
   * 兼容既有调用方（App.vue / 各页面 onMounted）：
   * 仅恢复 UI 偏好并触发后端加载，业务数据不再从 localStorage 读取。
   */
  function loadFromStorage() {
    void loadFromBackend().catch((e) => console.error('[app] 从后端加载数据失败：', e))
  }

  // 素材管理
  /**
   * 本地先乐观插入。调用方若持有 File，传入后由本函数负责 multipart 上传；
   * 不传 File 表示调用方自行上传（voiceLibrary.ts 等调用方自行上传时的现有行为），避免重复创建。
   */
  function addMaterial(material: Material, file?: File) {
    materials.value.unshift(material)
    if (file) {
      void materialApi.upload(file, material.type, material.tags)
        .then((saved: any) => {
          const idx = materials.value.findIndex((m) => m.id === material.id)
          if (idx !== -1) materials.value[idx] = { ...material, ...saved, id: saved?.id || material.id }
        })
        .catch((e) => warnSync('素材上传', e))
    }
  }

  function removeMaterial(id: string) {
    const removed = materials.value.find((m) => m.id === id)
    const index = materials.value.findIndex((m) => m.id === id)
    materials.value = materials.value.filter((m) => m.id !== id)
    if (removed?.type === 'voice') {
      // 默认标记交给声音库里的下一个音色，保证始终有一个默认可选
      if (removed.isDefault) {
        const next = materials.value.find((m) => m.type === 'voice')
        if (next) next.isDefault = true
      }
    }
    void materialApi.delete(id).catch((e) => {
      // 删除失败回滚：否则列表里残留后端已不存在的素材，引用会指向空气
      if (removed && index !== -1) materials.value.splice(index, 0, removed)
      warnSync('素材删除', e)
    })
  }

  function getMaterialsByType(type: Material['type']): Material[] {
    return materials.value.filter((m) => m.type === type)
  }

  /**
   * 只刷新素材库。
   * 角色参考库（iframe 子应用）会往 materials 里写人物图 / 一键生图结果 / 服装拆解图，
   * 视频创作、视频复刻这类页面进页面时拉一次，才能选到刚生成的东西。
   */
  async function refreshMaterials() {
    try {
      const result: any = await materialApi.getList({ page: 1, pageSize: 200 })
      materials.value = toList<Material>(result)
    } catch (e) {
      console.warn('[app] 刷新素材库失败：', e)
    }
  }

  /**
   * 设默认音色：只是本机音色库的预选标记（localStorage），不再写应用设置。
   * 出片时音色必须显式选，不能靠一个服务端默认值静默生效——那正是我们要下线的东西。
   */
  const DEFAULT_VOICE_KEY = 'app-default-voice-id'
  function setDefaultVoice(id: string) {
    materials.value.forEach((m) => {
      if (m.type === 'voice') m.isDefault = m.id === id
    })
    try {
      window.localStorage.setItem(DEFAULT_VOICE_KEY, id)
    } catch { /* 隐私模式写不进去：仅当次会话生效 */ }
  }

  /** 默认音色（仅本机预选）：命中 localStorage 里的 id，没有就返回空，交给页面强制手选 */
  function getDefaultVoice(): Material | undefined {
    let id = ''
    try {
      id = window.localStorage.getItem(DEFAULT_VOICE_KEY) || ''
    } catch { /* 忽略 */ }
    return materials.value.find((m) => m.type === 'voice' && (m.id === id || (!id && m.isDefault)))
  }

  function getMaterialTypeLabel(type: Material['type']): string {
    const labels: Record<Material['type'], string> = {
      avatar: '人物形象',
      voice: '音色',
      background: '背景',
      music: '背景音乐',
      template: '模板',
      costume: '服装拆解',
    }
    return labels[type]
  }

  // 视频库管理
  /** 视频由生成流水线写入后端，这里只做乐观登记 */
  function addGeneratedVideo(video: GeneratedVideo) {
    generatedVideos.value.unshift(video)
  }

  // ============ 商品库 ============
  function getProduct(id: string) {
    return products.value.find((p) => p.id === id)
  }

  // ============ 任务队列 ============
  function updateQueueJob(id: string, updates: Partial<QueueJob>) {
    const index = queueJobs.value.findIndex((j) => j.id === id)
    if (index !== -1) {
      queueJobs.value[index] = { ...queueJobs.value[index], ...updates }
    }
    void tasksApi.update(id, updates).catch((e) => warnSync('任务更新', e))
  }

  /** 只从本地队列移除，不发请求：任务删除统一由 taskStore 调后端，避免同一 id 删两次 */
  function removeQueueJobLocal(id: string) {
    queueJobs.value = queueJobs.value.filter((j) => j.id !== id)
  }

  function removeQueueJob(id: string) {
    const index = queueJobs.value.findIndex((j) => j.id === id)
    const removed = index === -1 ? null : queueJobs.value[index]
    queueJobs.value = queueJobs.value.filter((j) => j.id !== id)
    void tasksApi.remove(id).catch((e) => {
      // 后端已经没有这条记录 = 别处先删了，本地删掉就是正确结果，不必回滚
      if ((e as any)?.response?.status === 404) return
      if (removed && index !== -1) queueJobs.value.splice(index, 0, removed)
      warnSync('任务删除', e)
    })
  }

  function clearFinishedJobs() {
    const finished = queueJobs.value.filter((j) => ['completed', 'failed', 'canceled'].includes(j.status))
    const snapshot = [...queueJobs.value]
    queueJobs.value = queueJobs.value.filter((j) => !['completed', 'failed', 'canceled'].includes(j.status))
    void Promise.all(finished.map((j) => tasksApi.remove(j.id)))
      .then(() => { /* 全部清理成功 */ })
      .catch((e) => {
        // 任一失败回滚整批：否则部分记录后端已删、本地还挂着
        queueJobs.value = snapshot
        warnSync('已结束任务清理', e)
      })
  }

  // 派生统计
  const runningJobCount = computed(() => queueJobs.value.filter((j) => j.status === 'running').length)
  const queuedJobCount = computed(() => queueJobs.value.filter((j) => j.status === 'queued').length)

  return {
    // State
    sidebarCollapsed,
    isMobile,
    settings,
    currentModelConfigs,
    loadError,
    dataLoading,
    materials,
    generatedVideos,
    notifications,
    products,
    publishAccounts,
    publishRecords,
    trends,
    abTests,
    queueJobs,
    runningJobCount,
    queuedJobCount,

    // Actions
    setSidebarCollapsed,
    setMobile,
    updateSettings,
    loadFromStorage,
    loadFromBackend,
    addModel,
    updateModel,
    deleteModel,
    setDefaultModel,
    getDefaultModel,
    addMaterial,
    removeMaterial,
    getMaterialsByType,
    refreshMaterials,
    getMaterialTypeLabel,
    setDefaultVoice,
    getDefaultVoice,
    addGeneratedVideo,
    addNotification,
    removeNotification,
    getProduct,
    toggleAccount,
    ensureAccount,
    accountOfPlatform,
    unbindAccountSession,
    toggleAccountAutoBackfill,
    updateQueueJob,
    removeQueueJobLocal,
    removeQueueJob,
    clearFinishedJobs,
  }
})
