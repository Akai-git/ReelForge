import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { ElMessage } from 'element-plus'
import type { VideoCloneTask, VideoCreateTask, TaskProgress } from '@/types'
import { useAppStore } from './app'
import { useAuthStore } from './auth'
import { tasksApi } from '@/utils/api'
import { toList } from './helpers'

export const useTaskStore = defineStore('task', () => {
  // 视频复刻任务
  const cloneTasks = ref<VideoCloneTask[]>([])

  // 视频创作任务
  const createTasks = ref<VideoCreateTask[]>([])

  // WebSocket连接
  let ws: WebSocket | null = null
  const wsStatus = ref<'idle' | 'connecting' | 'open' | 'closed'>('idle')
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectAttempts = 0
  let manualClose = false
  const MAX_RECONNECT_ATTEMPTS = 6
  const BASE_RECONNECT_DELAY = 2000

  /** 任务数据源是后端 /tasks（复刻/创作复用对应任务列表），本地缓存仅作离线展示 */
  async function loadTasks() {
    try {
      const [clones, creates] = await Promise.all([
        tasksApi.list({ kind: 'clone', page: 1, pageSize: 100 }),
        tasksApi.list({ kind: 'create', page: 1, pageSize: 100 }),
      ])
      cloneTasks.value = toList<VideoCloneTask>(clones)
      createTasks.value = toList<VideoCreateTask>(creates)
    } catch (e) {
      // 后端不可用时保留空列表，不用本地缓存伪造任务进度
      console.warn('[task] 从后端加载任务失败，任务列表暂为空：', e)
    }
  }

  // Computed
  const pendingTasks = computed(() => {
    return [
      ...cloneTasks.value.filter((t) => ['pending', 'parsing', 'analyzing', 'generating'].includes(t.status)),
      ...createTasks.value.filter((t) => ['pending', 'analyzing', 'scripting', 'generating'].includes(t.status)),
    ]
  })

  const completedTasks = computed(() => {
    return [
      ...cloneTasks.value.filter((t) => t.status === 'completed'),
      ...createTasks.value.filter((t) => t.status === 'completed'),
    ].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
  })

  /** 侧栏徽标：进行中任务数 */
  const activeTaskCount = computed(() => pendingTasks.value.length)

  /** 全量任务（任务中心统一视图） */
  const allTasks = computed(() => [
    ...cloneTasks.value.map((t) => ({
      id: t.id,
      name: t.title || '视频复刻任务',
      source: 'clone' as const,
      status: t.status,
      progress: t.progress,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      errorMessage: t.errorMessage,
      duration: t.duration,
      ratio: t.ratio,
      generatedVideo: t.generatedVideo,
    })),
    ...createTasks.value.map((t) => ({
      id: t.id,
      name: t.script?.title || '视频创作任务',
      source: 'create' as const,
      status: t.status,
      progress: t.progress,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      errorMessage: t.errorMessage,
      duration: t.duration,
      ratio: t.ratio,
      generatedVideo: t.generatedVideo,
    })),
  ])

  // Actions
  function addCloneTask(task: VideoCloneTask) {
    cloneTasks.value.unshift(task)
  }

  function addCreateTask(task: VideoCreateTask) {
    createTasks.value.unshift(task)
  }

  function updateCloneTask(id: string, updates: Partial<VideoCloneTask>) {
    const index = cloneTasks.value.findIndex((t) => t.id === id)
    if (index !== -1) {
      cloneTasks.value[index] = { ...cloneTasks.value[index], ...updates }
    }
  }

  function updateCreateTask(id: string, updates: Partial<VideoCreateTask>) {
    const index = createTasks.value.findIndex((t) => t.id === id)
    if (index !== -1) {
      createTasks.value[index] = { ...createTasks.value[index], ...updates }
    }
  }

/** 删除时后端说「任务不存在」= 记录本来就不在，按删除成功处理，别把卡片塞回来 */
function isMissingTask(error: unknown): boolean {
  const err = error as { response?: { status?: number }; message?: string }
  if (err?.response?.status === 404) return true
  return /任务不存在|资源不存在/.test(String(err?.message || ''))
}

/** 删除复刻任务：先调后端，失败时回滚本地列表并提示；后端已无此记录则视为删除成功 */
async function removeCloneTask(id: string): Promise<boolean> {
  const index = cloneTasks.value.findIndex((t) => t.id === id)
  if (index === -1) return true
  const backup = cloneTasks.value[index]
  cloneTasks.value = cloneTasks.value.filter((t) => t.id !== id)
  try {
    await tasksApi.remove(id)
    // 后端统一任务表：任务中心的队列视图必须同步移除，否则只删卡片、队列还留一条
    useAppStore().removeQueueJobLocal(id)
    return true
  } catch (e) {
    if (isMissingTask(e)) {
      useAppStore().removeQueueJobLocal(id)
      return true
    }
    cloneTasks.value.splice(index, 0, backup)
    ElMessage.error('删除任务失败，请重试')
    console.error('[task] 删除复刻任务失败：', e)
    return false
  }
}

/** 删除创作任务：同上，404 视为成功；返回是否真的删掉 */
async function removeCreateTask(id: string): Promise<boolean> {
  const index = createTasks.value.findIndex((t) => t.id === id)
  if (index === -1) return true
  const backup = createTasks.value[index]
  createTasks.value = createTasks.value.filter((t) => t.id !== id)
  try {
    await tasksApi.remove(id)
    useAppStore().removeQueueJobLocal(id)
    return true
  } catch (e) {
    if (isMissingTask(e)) {
      useAppStore().removeQueueJobLocal(id)
      return true
    }
    createTasks.value.splice(index, 0, backup)
    ElMessage.error('删除任务失败，请重试')
    console.error('[task] 删除创作任务失败：', e)
    return false
  }
}

/**
 * 任务中心删「任务队列」条目时也走这里：后端只有一张 tasks 表，
 * 只删 appStore.queueJobs 会让复刻/创作页的下一条还挂在内存里，刷新才消失。
 */
async function removeTaskById(id: string): Promise<boolean> {
  const cloneIndex = cloneTasks.value.findIndex((t) => t.id === id)
  const createIndex = createTasks.value.findIndex((t) => t.id === id)
  const cloneBackup = cloneIndex === -1 ? null : cloneTasks.value[cloneIndex]
  const createBackup = createIndex === -1 ? null : createTasks.value[createIndex]
  if (cloneIndex !== -1) cloneTasks.value = cloneTasks.value.filter((t) => t.id !== id)
  if (createIndex !== -1) createTasks.value = createTasks.value.filter((t) => t.id !== id)
  try {
    await tasksApi.remove(id)
    useAppStore().removeQueueJobLocal(id)
    return true
  } catch (e) {
    if (isMissingTask(e)) {
      useAppStore().removeQueueJobLocal(id)
      return true
    }
    if (cloneBackup && cloneIndex !== -1) cloneTasks.value.splice(cloneIndex, 0, cloneBackup)
    if (createBackup && createIndex !== -1) createTasks.value.splice(createIndex, 0, createBackup)
    ElMessage.error('删除任务失败，请重试')
    console.error('[task] 删除任务队列条目失败：', e)
    return false
  }
}

  /**
   * 后端统一任务表用 queued/running/completed/failed/canceled，
   * 前端任务卡用 pending/generating 等状态。终态走 task_complete/task_error，
   * 这里只处理进行中状态，故需映射，否则收到第一条进度后任务会从 pendingTasks 消失。
   * 与后端 pipeline.ts setupTaskSync 的 statusMap 保持一致。
   */
  const WS_STATUS_MAP: Record<string, string> = {
    queued: 'pending', running: 'generating', canceled: 'failed',
  }

  function handleTaskProgress(progress: TaskProgress) {
    if (progress.taskId) {
      emitTaskEvent({
        type: 'progress',
        taskId: progress.taskId,
        status: progress.status,
        progress: progress.progress,
      })
      const status = (WS_STATUS_MAP[progress.status] || progress.status) as VideoCloneTask['status'] & VideoCreateTask['status']
      // 先尝试更新复刻任务
      const cloneIndex = cloneTasks.value.findIndex((t) => t.id === progress.taskId)
      if (cloneIndex !== -1) {
        cloneTasks.value[cloneIndex] = {
          ...cloneTasks.value[cloneIndex],
          status,
          progress: progress.progress,
        }
        return
      }

      // 再尝试更新创作任务
      const createIndex = createTasks.value.findIndex((t) => t.id === progress.taskId)
      if (createIndex !== -1) {
        createTasks.value[createIndex] = {
          ...createTasks.value[createIndex],
          status,
          progress: progress.progress,
        }
        return
      }
    }
  }

  function handleTaskComplete(taskId: string, result: any) {
    emitTaskEvent({ type: 'complete', taskId, result })
    // WS 可能只带 taskId，result 为空；没有视频就只更新状态，不清空已有结果
    const video = result?.video
    const cloneIndex = cloneTasks.value.findIndex((t) => t.id === taskId)
    if (cloneIndex !== -1) {
      cloneTasks.value[cloneIndex] = {
        ...cloneTasks.value[cloneIndex],
        status: 'completed',
        progress: 100,
        ...(video ? { generatedVideo: video } : {}),
      }
      // 添加到视频库
      if (video) {
        useAppStore().addGeneratedVideo(video)
      }
      return
    }

    const createIndex = createTasks.value.findIndex((t) => t.id === taskId)
    if (createIndex !== -1) {
      createTasks.value[createIndex] = {
        ...createTasks.value[createIndex],
        status: 'completed',
        progress: 100,
        ...(video ? { generatedVideo: video } : {}),
      }
      if (video) {
        useAppStore().addGeneratedVideo(video)
      }
      return
    }
  }

  function handleTaskError(taskId: string, error: string) {
    emitTaskEvent({ type: 'error', taskId, error })
    const now = new Date().toISOString()
    const cloneIndex = cloneTasks.value.findIndex((t) => t.id === taskId)
    if (cloneIndex !== -1) {
      cloneTasks.value[cloneIndex] = {
        ...cloneTasks.value[cloneIndex],
        status: 'failed',
        progress: 0,
        errorMessage: error,
        updatedAt: now,
      }
      useAppStore().addNotification('error', `任务失败: ${error}`)
      return
    }

    const createIndex = createTasks.value.findIndex((t) => t.id === taskId)
    if (createIndex !== -1) {
      createTasks.value[createIndex] = {
        ...createTasks.value[createIndex],
        status: 'failed',
        progress: 0,
        errorMessage: error,
        updatedAt: now,
      }
      useAppStore().addNotification('error', `任务失败: ${error}`)
      return
    }
  }

  // WebSocket连接管理
  /**
   * 页面内任务事件总线：给「不在 taskStore 列表里」的消费方用（例如漫剧任务）。
   * 原来漫剧页自己每 4 秒轮询一次 /videos，和 WS 推送重复；改成订阅这里。
   */
  type TaskEventPayload = {
    type: 'progress' | 'complete' | 'error'
    taskId: string
    status?: string
    progress?: number
    result?: any
    error?: string
  }
  const taskEventListeners = new Set<(event: TaskEventPayload) => void>()
  function emitTaskEvent(event: TaskEventPayload) {
    taskEventListeners.forEach((fn) => {
      try { fn(event) } catch (error) { console.warn('[task] 事件回调异常：', error) }
    })
  }
  function onTaskEvent(listener: (event: TaskEventPayload) => void): () => void {
    taskEventListeners.add(listener)
    return () => taskEventListeners.delete(listener)
  }
  let visibilityBound = false

  function scheduleReconnect() {
    // 未登录（含 401 退出）不再重连，避免空连接循环
    if (!useAuthStore().isLoggedIn) {
      wsStatus.value = 'idle'
      return
    }
    if (manualClose || reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      wsStatus.value = 'closed'
      return
    }
    if (reconnectTimer) clearTimeout(reconnectTimer)
    const delay = Math.min(BASE_RECONNECT_DELAY * 2 ** reconnectAttempts, 30000)
    reconnectAttempts += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connectWebSocket()
    }, delay)
  }

  function connectWebSocket() {
    if (ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING) return
    manualClose = false
    wsStatus.value = 'connecting'
    // 页面长期在后台时 WS 可能被系统休眠；回到前台补拉一次任务状态
    if (!visibilityBound && typeof document !== 'undefined') {
      visibilityBound = true
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return
        if (!useAuthStore().isLoggedIn) return
        if (ws?.readyState !== WebSocket.OPEN) connectWebSocket()
        void loadTasks()
      })
    }

    // 优先使用显式配置的推送地址；未配置时按当前页面地址推导同源 /ws
    // （静态托管下 nginx 把 /ws 反代到 API，与页面同源即可，无需写死主机地址）
    const wsUrl = (import.meta.env.VITE_WS_URL as string | undefined)
      || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`
    if (!wsUrl) {
      wsStatus.value = 'idle'
      return
    }
    // 会话在 httpOnly Cookie 里，握手时浏览器自动带上；服务端按 Cookie 隔离推送。
    // 未登录不连，避免无效连接反复重连。
    if (!useAuthStore().isLoggedIn) {
      wsStatus.value = 'idle'
      return
    }
    try {
      ws = new WebSocket(wsUrl)
    } catch (e) {
      console.error('WebSocket init failed:', e)
      scheduleReconnect()
      return
    }

    ws.onopen = () => {
      wsStatus.value = 'open'
      reconnectAttempts = 0
      // 断线期间完成/新建的任务不会重放，连上后补拉一次，避免页面一直停在旧进度
      void loadTasks()
    }

    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data)
        handleWSMessage(message)
      } catch (e) {
        console.error('Failed to parse WS message:', e)
      }
    }

    ws.onclose = () => {
      wsStatus.value = 'closed'
      if (!manualClose) scheduleReconnect()
    }

    ws.onerror = (error) => {
      // 后端未启动时连不上是正常状态，不当成异常刷控制台
      console.warn('WebSocket 未连接：', (error as Event)?.type || error)
      ws?.close()
    }
  }

  function disconnectWebSocket() {
    manualClose = true
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (ws) {
      ws.onclose = null
      ws.close()
      ws = null
    }
    wsStatus.value = 'idle'
    reconnectAttempts = 0
  }

  function handleWSMessage(message: any) {
    // 后端可能推空消息或旧格式，入口先校验，避免 payload 取值时抛错
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') return
    const payload = message.payload
    switch (message.type) {
      case 'task_progress': {
        if (payload && typeof payload === 'object') handleTaskProgress(payload)
        break
      }
      case 'task_complete': {
        if (payload && typeof payload === 'object') handleTaskComplete(payload.taskId, payload.result)
        break
      }
      case 'task_error': {
        if (payload && typeof payload === 'object') handleTaskError(payload.taskId, payload.error)
        break
      }
      case 'notification': {
        if (payload && typeof payload === 'object') {
          useAppStore().addNotification(payload.type, payload.message)
        }
        break
      }
    }
  }

  return {
    // State
    cloneTasks,
    createTasks,
    wsStatus,

    // Computed
    pendingTasks,
    completedTasks,
    activeTaskCount,
    allTasks,

    // Actions
    loadTasks,
    addCloneTask,
    addCreateTask,
    updateCloneTask,
    updateCreateTask,
    removeCloneTask,
    removeCreateTask,
    removeTaskById,
    handleTaskProgress,
    handleTaskComplete,
    handleTaskError,
    onTaskEvent,
    connectWebSocket,
    disconnectWebSocket,
  }
})