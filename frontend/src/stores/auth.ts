import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { authApi } from '@/utils/api'

interface AuthUser {
  id: string
  username: string
  displayName: string
  role: string
  status: string
  expiresAt: number
  expired: boolean
  createdAt: string
}

export const useAuthStore = defineStore('auth', () => {
  const user = ref<AuthUser | null>(null)
  // 三态：null=未知（后端未连通）、false=未完成向导、true=已完成向导
  const initialized = ref<boolean | null>(null)
  // 是否已完成登录态探测：Cookie 是 httpOnly，前端只能靠 /auth/me 判断
  const checked = ref(false)
  // 正在进行的探测 Promise：守卫与 App.vue 复用同一个请求，避免重复探测
  let inflight: Promise<boolean> | null = null

  const isLoggedIn = computed(() => !!user.value)
  const isAdmin = computed(() => user.value?.role === 'owner' || user.value?.role === 'admin')

  /** 查询是否已完成首次向导（决定路由去 setup 还是 login） */
  async function checkInitialized(force = false): Promise<boolean | null> {
    if (initialized.value !== null && !force) return initialized.value
    try {
      const res = await authApi.setupStatus()
      initialized.value = res.initialized
    } catch (e) {
      // 网络失败时保持 null（未知），不钉死为 true/false，避免误判导致白屏
      console.warn('[auth] 查询初始化状态失败，保持未知态：', e)
    }
    return initialized.value
  }

  /**
   * 探测登录态：cookie 有效则拉用户信息，无效则清空。
   * 幂等，重复调用不会重复请求；force=true 用于 401 后重新判定。
   * 仅 401/403 才判定为未登录；网络/5xx 保留 user 且 checked 保持 false 以便重试。
   */
  async function probe(force = false): Promise<boolean> {
    if (checked.value && !force) return isLoggedIn.value
    if (inflight) return inflight
    inflight = (async () => {
      try {
        await fetchMe()
        checked.value = true
      } catch (e: any) {
        const status = e?.response?.status
        if (status === 401 || status === 403) {
          user.value = null
          checked.value = true
        } else {
          // 网络错误或 5xx：保留用户信息并允许下次重探
          checked.value = false
          console.warn('[auth] 登录态探测失败，保留当前状态以便重试：', e)
        }
      }
      return isLoggedIn.value
    })()
    try {
      return await inflight
    } finally {
      inflight = null
    }
  }

  /** 首次向导：创建管理员并直接登录（Cookie 由后端写入） */
  async function setup(displayName: string, password: string): Promise<void> {
    await authApi.setup({ password, displayName })
    await fetchMe()
    checked.value = true
    initialized.value = true
  }

  /** 登录：Cookie 由后端写入，前端只记录用户信息 */
  async function login(displayName: string, password: string): Promise<void> {
    await authApi.login({ displayName, password })
    await fetchMe()
    checked.value = true
  }

  /** 拉取当前用户信息（含到期状态） */
  async function fetchMe(): Promise<AuthUser> {
    const me = await authApi.me()
    user.value = {
      id: me.id,
      username: me.username,
      displayName: me.displayName,
      role: me.role,
      status: me.status,
      expiresAt: me.expiresAt,
      expired: me.expired,
      createdAt: me.createdAt,
    }
    return user.value
  }

  /** 修改密码：成功后其他设备被踢下线，当前会话保留 */
  async function changePassword(oldPassword: string, newPassword: string): Promise<void> {
    await authApi.changePassword({ oldPassword, newPassword })
  }

  async function logout(): Promise<void> {
    try { await authApi.logout() } catch { /* 网络失败也清前端状态 */ }
    reset()
  }

  function reset(): void {
    user.value = null
    checked.value = true
  }

  return {
    user, initialized, checked, isLoggedIn, isAdmin,
    checkInitialized, probe,
    setup, login, fetchMe, changePassword, logout, reset,
  }
})
