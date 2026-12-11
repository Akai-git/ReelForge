import { defineStore } from 'pinia'
import { ref } from 'vue'
import type {
  PublishAccount,
  PublishPlatform,
  PublishRecord,
  AccountSession,
} from '@/types'
import { generateId } from '@/utils/helpers'
import { PLATFORM_NAMES } from '@/constants/platforms'
import { growthApi } from '@/utils/api'
import { warnSync } from './helpers'

/**
 * 分发域：发布平台账号、发布记录。
 * 平台登录态（session）由扫码接管流程维护，飞书机器人与分发中心共用。
 */
export const usePlatformStore = defineStore('platform', () => {
  // 分发中心
  const publishAccounts = ref<PublishAccount[]>([])
  const publishRecords = ref<PublishRecord[]>([])

  // ============ 分发中心 ============
  function toggleAccount(id: string, connected: boolean) {
    const index = publishAccounts.value.findIndex((a) => a.id === id)
    if (index === -1) return
    const previous = publishAccounts.value[index].connected
    publishAccounts.value[index] = { ...publishAccounts.value[index], connected }
    void growthApi.publishAccounts.update(id, { connected }).catch((e) => {
      const current = publishAccounts.value.findIndex((a) => a.id === id)
      if (current !== -1) publishAccounts.value[current] = { ...publishAccounts.value[current], connected: previous }
      warnSync('账号状态更新', e)
    })
  }

  /**
   * 用户主动添加账号时才创建记录。先本地乐观建条目并异步 POST，返回 id 供打开扫码弹窗。
   */
  function ensureAccount(platform: PublishPlatform): string {
    const exist = publishAccounts.value.find((a) => a.platform === platform)
    if (exist) return exist.id
    const acc: PublishAccount = {
      id: generateId('acc_'),
      platform,
      name: `${PLATFORM_NAMES[platform]}账号`,
      handle: '未登录',
      followers: 0,
      connected: false,
      autoBackfill: true,
    }
    publishAccounts.value.push(acc)
    void growthApi.publishAccounts.create(acc).catch((e) => {
      // 创建失败回滚：否则列表挂着后端不存在的幽灵账号，授权流程无从依附
      publishAccounts.value = publishAccounts.value.filter((a) => a.id !== acc.id)
      warnSync('发布账号创建', e)
    })
    return acc.id
  }

  // ============ 平台登录态（飞书机器人与分发中心共用） ============

  function accountOfPlatform(platform: PublishPlatform) {
    return publishAccounts.value.find((a) => a.platform === platform)
  }

  function patchSession(id: string, patch: Partial<AccountSession>) {
    const index = publishAccounts.value.findIndex((a) => a.id === id)
    if (index === -1) return
    const acc = publishAccounts.value[index]
    acc.session = { status: 'none', ...(acc.session || {}), ...patch }
    publishAccounts.value[index] = { ...acc }
  }

  function setAccountHandle(id: string, handle: string) {
    const index = publishAccounts.value.findIndex((a) => a.id === id)
    if (index === -1) return
    publishAccounts.value[index] = { ...publishAccounts.value[index], handle }
  }

  function unbindAccountSession(id: string) {
    patchSession(id, {
      status: 'none',
      boundAt: undefined,
      expiresAt: undefined,
      sessionRef: undefined,
      cookieCount: 0,
    })
    setAccountHandle(id, '未登录')
    toggleAccount(id, false)
  }

  function toggleAccountAutoBackfill(id: string, on: boolean) {
    const index = publishAccounts.value.findIndex((a) => a.id === id)
    if (index === -1) return
    const previous = publishAccounts.value[index].autoBackfill
    publishAccounts.value[index] = { ...publishAccounts.value[index], autoBackfill: on }
    void growthApi.publishAccounts.update(id, { autoBackfill: on }).catch((e) => {
      const current = publishAccounts.value.findIndex((a) => a.id === id)
      if (current !== -1) publishAccounts.value[current] = { ...publishAccounts.value[current], autoBackfill: previous }
      warnSync('自动回填开关', e)
    })
  }

  return {
    publishAccounts,
    publishRecords,
    toggleAccount,
    ensureAccount,
    accountOfPlatform,
    unbindAccountSession,
    toggleAccountAutoBackfill,
  }
})
