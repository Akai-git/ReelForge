<script setup lang="ts">
import { onMounted, onBeforeUnmount, watch } from 'vue'
import { RouterView } from 'vue-router'
import { ElConfigProvider } from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import { useAppStore, useTaskStore, useAuthStore } from '@/stores'
import { useFeishuStore } from '@/stores/feishu'

const taskStore = useTaskStore()

// 应用启动只从服务端拉取数据：浏览器不再保存业务数据或媒体二进制
const auth = useAuthStore()

/** 401 时清前端登录态并断开推送，避免守卫误判或空连接反复重连 */
function onUnauthorized() {
  auth.reset()
  taskStore.disconnectWebSocket()
}

/** 页面重新可见时用 force 重探登录态，复用 probe 内部的 in-flight Promise */
function onVisibilityChange() {
  if (document.visibilityState === 'visible') {
    void auth.probe(true)
  }
}

// 应用启动：先探测会话（Cookie 是 httpOnly，前端读不到），再拉数据
onMounted(async () => {
  window.addEventListener('auth:unauthorized', onUnauthorized)
  document.addEventListener('visibilitychange', onVisibilityChange)
  await auth.probe()
})

/**
 * 登录态变化时加载/清理业务数据。
 * 登录页只做 router.replace 不会重新挂载 App，若只在 onMounted 里加载，
 * 登录后工作台的商品/视频/任务会一直是空的，WebSocket 也不会连。
 */
watch(
  () => auth.user?.id,
  (id, prev) => {
    if (!id || id === prev) return
    void taskStore.loadTasks()
    void useAppStore().loadFromBackend()
    useFeishuStore().loadFromStorage()
    taskStore.connectWebSocket()
  },
)

onBeforeUnmount(() => {
  window.removeEventListener('auth:unauthorized', onUnauthorized)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  taskStore.disconnectWebSocket()
})
</script>

<template>
  <ElConfigProvider :locale="zhCn">
    <div class="app-container">
      <RouterView v-slot="{ Component }">
        <transition name="fade" mode="out-in">
          <component :is="Component" />
        </transition>
      </RouterView>
    </div>
  </ElConfigProvider>
</template>

<style scoped>
.app-container {
  min-height: 100vh;
  /* 必须透明：让 body 上的深空底色与极光层透上来，否则半透明卡面会叠在浅色底上发灰 */
  background: transparent;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>