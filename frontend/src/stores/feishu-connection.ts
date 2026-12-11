import { defineStore } from 'pinia'
import { ref } from 'vue'
import { feishuApi } from '@/utils/api'

export const useFeishuConnectionStore = defineStore('feishu-connection', () => {
  /** 飞书长连接真实状态（后端 /api/feishu/ws-status），卡片按钮回调靠它 */
  const ws = ref({ connected: false, appId: '', lastError: '' })

  /** 拉取飞书长连接真实状态；保存配置后 60s 内后端自动重建，这里轮询展示 */
  async function loadWsStatus() {
    try {
      const res: any = await feishuApi.wsStatus()
      ws.value = {
        connected: !!res?.connected,
        appId: String(res?.appId || ''),
        lastError: String(res?.lastError || ''),
      }
    } catch {
      ws.value = { connected: false, appId: '', lastError: '' }
    }
  }

  // 后端保存配置后约 60s 重建 WS 连接：防抖延迟刷新状态，连续保存也只排一次
  let wsStatusRefresh: ReturnType<typeof setTimeout> | undefined
  function scheduleWsStatusRefresh() {
    if (wsStatusRefresh) clearTimeout(wsStatusRefresh)
    wsStatusRefresh = setTimeout(() => {
      wsStatusRefresh = undefined
      void loadWsStatus()
    }, 65_000)
  }

  return { ws, loadWsStatus, scheduleWsStatusRefresh }
})
