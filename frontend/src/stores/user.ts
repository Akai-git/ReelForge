import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { ElMessage } from 'element-plus'
import { generateId } from '@/utils/helpers'

export interface AppNotification {
  id: string
  type: 'success' | 'error' | 'warning' | 'info'
  message: string
  /** 毫秒时间戳：通知中心按时间倒序展示 */
  at: number
  read: boolean
}

/**
 * 用户域：用户资料、通知与鉴权相关状态。
 * 登录态本身由 useAuthStore 维护，这里只放通知中心队列。
 *
 * 通知不再 4 秒自动消失：后台任务失败时用户往往不在任务中心，
 * 只在右上角铃铛里留一条未读；错误类额外弹一次 toast，避免完全没注意到。
 */
export const useUserStore = defineStore('user', () => {
  const MAX_NOTIFICATIONS = 50
  const notifications = ref<AppNotification[]>([])

  const unreadCount = computed(() => notifications.value.filter((n) => !n.read).length)

  function addNotification(type: AppNotification['type'], message: string) {
    notifications.value.unshift({
      id: generateId('notify_'),
      type,
      message,
      at: Date.now(),
      read: false,
    })
    if (notifications.value.length > MAX_NOTIFICATIONS) {
      notifications.value = notifications.value.slice(0, MAX_NOTIFICATIONS)
    }
    // 任务失败/系统错误必须有即时反馈，不能只躺在铃铛里
    if (type === 'error') {
      ElMessage({ type: 'error', message, duration: 6000, showClose: true })
    }
  }

  function removeNotification(id: string) {
    notifications.value = notifications.value.filter((n) => n.id !== id)
  }

  function markRead(id: string) {
    const hit = notifications.value.find((n) => n.id === id)
    if (hit) hit.read = true
  }

  function markAllRead() {
    notifications.value.forEach((n) => { n.read = true })
  }

  function clearNotifications() {
    notifications.value = []
  }

  return {
    notifications,
    unreadCount,
    addNotification,
    removeNotification,
    markRead,
    markAllRead,
    clearNotifications,
  }
})
